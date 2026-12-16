#ifdef _WIN32
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <filesystem>
#endif
#include "cosyvoice.h"
#include "cosyvoice-lowlevel.h"
#include "cosy-declick.h"
#include <ggml.h>
#include <ggml-backend.h>
#include <ggml-cpp.h>
#include <algorithm>
#include <chrono>
#include <climits>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <deque>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <unordered_map>
#include <unordered_set>

#define VT_STRING_RAW(value) #value
#define VT_STRING(value) VT_STRING_RAW(value)

using json = nlohmann::json;
using Clock = std::chrono::steady_clock;

namespace {
std::mutex state_mutex;
std::mutex output_mutex;
std::condition_variable state_changed;
std::unordered_set<std::string> cancelled_keys;
std::deque<std::string> cancelled_order;
bool stopping = false;
bool stopping_model = false;

#ifdef _WIN32
// A PATH launch and the loaded DLL can resolve to different directories.
json module_path(const wchar_t* name) {
    const auto module = GetModuleHandleW(name);
    std::wstring path(32768, L'\0');
    const auto size = module ? GetModuleFileNameW(module, path.data(), static_cast<DWORD>(path.size())) : 0;
    if (!size || size >= path.size()) {
        std::fputs(name ? "Cannot resolve loaded cosyvoice.dll\n" : "Cannot resolve worker executable\n", stderr);
        return nullptr;
    }
    path.resize(size);
    const auto utf8 = std::filesystem::path(path).u8string();
    return std::string(utf8.begin(), utf8.end());
}
#endif

std::string job_key(const std::string& id, int index) {
    return id + "#" + std::to_string(index);
}

void record_cancelled(const std::string& key) {
    if (cancelled_keys.insert(key).second) {
        cancelled_order.push_back(key);
        while (cancelled_order.size() > 128) {
            cancelled_keys.erase(cancelled_order.front());
            cancelled_order.pop_front();
        }
    }
}

void emit(const json& message) {
    std::lock_guard<std::mutex> guard(output_mutex);
    std::cout << message.dump() << std::endl;
}

void emit_cancelled(const std::string& id, int index) {
    emit({{"type", "end"}, {"id", id}, {"index", index}, {"cancelled", true},
          {"samples", 0}, {"activeGenerationMs", 0.0}, {"wallGenerationMs", 0.0}, {"message", ""}});
}
} // namespace

struct Job {
    Clock::time_point started;
    Clock::duration credit_wait{};
    uint64_t samples = 0;
    std::string failure;
    std::string id;
    std::string text;
    std::string prompt_path;
    std::string instruction;
    int index = 0;
    int credits = 4;
    bool cancelled = false;
};

std::string base64(const unsigned char* data, size_t size) {
    static constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve((size + 2) / 3 * 4);
    for (size_t i = 0; i < size; i += 3) {
        uint32_t v = uint32_t(data[i]) << 16;
        if (i + 1 < size) v |= uint32_t(data[i + 1]) << 8;
        if (i + 2 < size) v |= data[i + 2];
        out += alphabet[(v >> 18) & 63]; out += alphabet[(v >> 12) & 63];
        out += i + 1 < size ? alphabet[(v >> 6) & 63] : '=';
        out += i + 2 < size ? alphabet[v & 63] : '=';
    }
    return out;
}

bool emit_pcm(const float* pcm, uint32_t count, void* opaque) {
    auto& job = *static_cast<Job*>(opaque);
    {
        std::lock_guard<std::mutex> lock(state_mutex);
        if (stopping || job.cancelled) return false;
    }
    if (job.samples + count > 24000 * 60) { job.failure = "sentence exceeds 60 seconds"; return false; }
    for (uint32_t i = 0; i < count; ++i) if (!std::isfinite(pcm[i])) { job.failure = "nonfinite PCM"; return false; }
    std::vector<float> filtered(pcm, pcm + count);
    cosy_declick(pcm, count, filtered);
    emit({{"type", "callback"}, {"id", job.id}, {"index", job.index}, {"samples", count}, {"ts", std::chrono::duration<double, std::milli>(Clock::now().time_since_epoch()).count()}});
    constexpr uint32_t kMaxPcmChunkSamples = 2400;
    for (uint32_t pos = 0; pos < count; pos += kMaxPcmChunkSamples) {
        {
            std::unique_lock<std::mutex> lock(state_mutex);
            if (!job.credits) {
                const auto waiting_since = Clock::now();
                state_changed.wait(lock, [&] { return stopping || job.cancelled || job.credits > 0; });
                job.credit_wait += Clock::now() - waiting_since;
            }
            if (stopping || job.cancelled) return false;
            --job.credits;
        }
        const auto n = std::min(kMaxPcmChunkSamples, count - pos);
        const auto* bytes = reinterpret_cast<const unsigned char*>(filtered.data() + pos);
        emit({{"type", "pcm"}, {"id", job.id}, {"index", job.index}, {"sampleCount", n}, {"data", base64(bytes, n * sizeof(float))}});
        job.samples += n;
    }
    return true;
}

using Prompt = std::unique_ptr<cosyvoice_prompt, decltype(&cosyvoice_prompt_free)>;

Prompt load_prompt(cosyvoice_context_t model, const std::string& path) {
    const std::unique_ptr<cosyvoice_prompt_speech, decltype(&cosyvoice_prompt_speech_free)> speech(
        cosyvoice_prompt_speech_load_from_file(path.c_str()), cosyvoice_prompt_speech_free);
    if (!speech) throw std::runtime_error("prompt load failed: " + path);
    Prompt prompt(cosyvoice_prompt_init_from_prompt_speech(model, speech.get()), cosyvoice_prompt_free);
    if (!prompt) throw std::runtime_error("prompt init failed: " + path);
    return prompt;
}

class PromptCache {
public:
    static constexpr size_t kMaxEntries = 16;

    cosyvoice_prompt_t get_or_load(cosyvoice_context_t model, const std::string& path) {
        const auto found = entries_.find(path);
        if (found != entries_.end()) {
            return found->second.get();
        }
        Prompt loaded = load_prompt(model, path);
        cosyvoice_prompt_t raw = loaded.get();
        if (entries_.size() >= kMaxEntries && !order_.empty()) {
            entries_.erase(order_.front());
            order_.pop_front();
        }
        order_.push_back(path);
        entries_.emplace(path, std::move(loaded));
        return raw;
    }

    void clear() noexcept {
        entries_.clear();
        order_.clear();
    }

private:
    std::unordered_map<std::string, Prompt> entries_;
    std::deque<std::string> order_;
};

// A single utterance misses CUDA kernels needed by other text lengths.
// First use can delay the first PCM or stall a later callback until the device drains.
static void warm_stream_kernels(ggml_backend_t backend) {
    if (std::strncmp(ggml_backend_name(backend), "CUDA", 4) != 0) return;
    constexpr size_t capacity = 48; // shared weights and 19 input/output pairs
    ggml_context_ptr ctx(ggml_init({
        capacity * ggml_tensor_overhead() + ggml_graph_overhead_custom(capacity, false), nullptr, true
    }));
    if (!ctx) throw std::runtime_error("cannot allocate CUDA warmup context");
    auto* graph = ggml_new_graph_custom(ctx.get(), capacity, false);
    auto* kv = ggml_new_tensor_2d(ctx.get(), GGML_TYPE_F16, 64, 256);
    // ggml-cuda selects a different MMA kernel for each query tile size.
    for (int width : {8, 16, 32, 64}) {
        auto* q = ggml_new_tensor_2d(ctx.get(), GGML_TYPE_F32, 64, width);
        auto* out = ggml_flash_attn_ext(ctx.get(), q, kv, kv, nullptr, 0.125f, 0.f, 0.f);
        if (!ggml_backend_supports_op(backend, out)) {
            std::fputs("CUDA flash attention warmup unsupported, skipping\n", stderr);
            return;
        }
        ggml_build_forward_expand(graph, out);
    }
    // GGML dispatches a separate matrix kernel per small column count.
    // Reuse the aligned F16 tensor as weights. One column uses the vector path.
    for (int width = 2; width <= 16; ++width) {
        auto* input = ggml_new_tensor_2d(ctx.get(), GGML_TYPE_F32, 64, width);
        auto* out = ggml_mul_mat(ctx.get(), kv, input);
        if (!ggml_backend_supports_op(backend, out)) {
            std::fputs("CUDA matrix warmup unsupported, skipping remaining widths\n", stderr);
            break;
        }
        ggml_build_forward_expand(graph, out);
    }
    ggml_backend_buffer_ptr buf(ggml_backend_alloc_ctx_tensors(ctx.get(), backend));
    if (!buf) throw std::runtime_error("cannot allocate CUDA warmup buffer");
    ggml_backend_buffer_clear(buf.get(), 0);
    if (ggml_backend_graph_compute(backend, graph) != GGML_STATUS_SUCCESS)
        throw std::runtime_error("CUDA warmup failed");
}

int main(int argc, char** argv) {
    cosyvoice_context_t model = nullptr;
    cosyvoice_tts_context_t tts = nullptr;
    PromptCache prompt_cache;
    try {
        if (argc < 3) throw std::invalid_argument("model and prompt required");
        const std::string model_path = argv[1];
        const std::string default_prompt = argv[2];
        std::string backend_name = "CUDA0";
        int diffusion_steps = 10;
        int threads = 4;
        int chunk_tokens = 25;

        auto parse_int = [](const std::string& flag, const char* raw, int min_val, int max_val) -> int {
            if (!raw || *raw == '\0') throw std::invalid_argument(flag + " requires an integer");
            size_t parsed_len = 0;
            int value = 0;
            try {
                value = std::stoi(raw, &parsed_len, 10);
            } catch (const std::exception&) {
                throw std::invalid_argument("invalid integer for " + flag + ": " + raw);
            }
            if (parsed_len != std::strlen(raw) || value < min_val || value > max_val) {
                throw std::invalid_argument(flag + " out of range [" + std::to_string(min_val) + ", " + std::to_string(max_val) + "]");
            }
            return value;
        };

        for (int i = 3; i < argc; i += 2) {
            const std::string flag = argv[i];
            if (i + 1 >= argc) throw std::invalid_argument("missing value for flag: " + flag);
            const char* value = argv[i + 1];
            if (flag == "--backend") {
                if (!value || *value == '\0' || std::strlen(value) > 32) {
                    throw std::invalid_argument("invalid --backend");
                }
                backend_name = value;
            } else if (flag == "--diffusion-steps") {
                diffusion_steps = parse_int(flag, value, 1, 50);
            } else if (flag == "--threads") {
                threads = parse_int(flag, value, 0, 64);
            } else if (flag == "--chunk-tokens") {
                chunk_tokens = parse_int(flag, value, 5, 100);
            } else {
                throw std::invalid_argument("unknown flag: " + flag);
            }
        }

        auto phase_start = Clock::now();
        auto phase_ms = [&]() {
            const auto now = Clock::now();
            const auto ms = std::chrono::duration<double, std::milli>(now - phase_start).count();
            phase_start = now;
            return ms;
        };
        cosyvoice_init_backend_from_path(nullptr);
        ggml_log_set([](ggml_log_level level, const char* text, void*) {
            if (text && (level == GGML_LOG_LEVEL_WARN || level == GGML_LOG_LEVEL_ERROR)) {
                std::fputs(text, stderr);
                std::fflush(stderr);
            }
        }, nullptr);
        auto backend = ggml_backend_init_by_name(backend_name.c_str(), nullptr);
        if (!backend) throw std::runtime_error(backend_name + " unavailable");
        const auto backend_ms = phase_ms();
        cosyvoice_context_params_v4_cpp params = {};
        cosyvoice_init_default_context_params(&params);
        params.llm_kv_cache_type = COSYVOICE_KV_CACHE_TYPE_F16;
        params.llm_allow_kv_cache_fallback = false;
        params.llm_use_flash_attn = params.flow_use_flash_attn = true;
        params.inference_buffer_policy = COSYVOICE_INFERENCE_BUFFER_POLICY_DEDICATED;
        params.n_workers = 1;
        params.dit_kv_fixed_slots = params.dit_kv_offloadable_slots = 0;
        params.dit_kv_actual_fixed_slots = params.dit_kv_actual_offloadable_slots = 0;
        params.dit_kv_cache_type = COSYVOICE_KV_CACHE_TYPE_F16;
        params.dit_allow_kv_cache_fallback = false;
        params.dit_kv_cache_length = 4096;
        params.diffusion_steps = diffusion_steps; params.strict_seed_mode = true; params.seed = 20261113;
        model = cosyvoice_load_from_file_ext(model_path.c_str(), &params, backend, static_cast<uint32_t>(threads));
        if (!model) throw std::runtime_error("model load failed");
        const auto load_ms = phase_ms();
        cosyvoice_set_chunk_tokens(model, static_cast<uint32_t>(chunk_tokens));
        std::string active_prompt = default_prompt;
        tts = cosyvoice_tts_context_new(model, prompt_cache.get_or_load(model, default_prompt));
        if (!tts) throw std::runtime_error("TTS init failed");
        cosyvoice_tts_context_set_flags(tts, COSYVOICE_TTS_FLAG_TEXT_NORMALIZATION | COSYVOICE_TTS_FLAG_FADE_IN);
        const auto prompt_ms = phase_ms();
        if (!cosyvoice_set_sampler_seed(model, 20261113) || !cosyvoice_tts_zero_shot_stream(tts, "你好，我们开始吧。", 1.f, [](const float*, uint32_t, void*) { return true; }, nullptr)) throw std::runtime_error("warmup failed");
        warm_stream_kernels(backend);
        emit({
            {"type", "ready"},
#ifdef _WIN32
            {"executablePath", module_path(nullptr)},
            {"cosyLibraryPath", module_path(L"cosyvoice.dll")},
#endif
#ifdef VT_WORKER_SOURCE
            {"sourceSha256", VT_STRING(VT_WORKER_SOURCE)},
#endif
#ifdef VT_WORKER_BASE
            {"baseRevision", VT_STRING(VT_WORKER_BASE)},
#endif
            {"startupMs", {{"backend", backend_ms}, {"model", load_ms},
                           {"prompt", prompt_ms}, {"warmup", phase_ms()}}},
            {"sampleRate", 24000},
            {"channels", 1},
            {"backend", backend_name},
            {"diffusionSteps", cosyvoice_get_diffusion_steps(model)},
            {"threads", threads},
            {"chunkTokens", cosyvoice_get_chunk_tokens(model)},
        });

        std::deque<std::shared_ptr<Job>> requests;
        std::shared_ptr<Job> active_job;
        auto cancel_active = [&](std::unique_lock<std::mutex>& lock) {
            active_job->cancelled = true;
            state_changed.notify_all();
            if (active_job->started == Clock::time_point{}) return;

            // request_stop returns immediately during tokenization, before the library
            // enters its use_count guard. Retry only while this call still owns the model.
            // The next job cannot start until the final stop has returned.
            stopping_model = true;
            do {
                lock.unlock();
                cosyvoice_request_stop(model);
                lock.lock();
            } while (!state_changed.wait_for(lock, std::chrono::milliseconds(2), [&] { return !active_job; }));
            stopping_model = false;
            state_changed.notify_all();
        };
        std::thread control([&] {
            std::string line;
            try {
                while (std::getline(std::cin, line)) {
                    if (line.size() > 65536) {
                        emit({{"type", "error"}, {"message", "oversized command"}});
                        continue;
                    }
                    const auto msg = json::parse(line, nullptr, false);
                    const auto valid_string = [&](const char* key) {
                        return msg.contains(key) && msg[key].is_string() &&
                            msg[key].get_ref<const std::string&>().find('\0') == std::string::npos;
                    };
                    if (!valid_string("type") || !valid_string("id") || msg["id"] == "" ||
                        !msg.contains("index") || !msg["index"].is_number_integer() ||
                        msg["index"] < 0 || msg["index"] > INT_MAX) {
                        emit({{"type", "error"}, {"message", "invalid cosy command"}});
                        continue;
                    }
                    const auto& type = msg["type"].get_ref<const std::string&>();
                    const auto& id = msg["id"].get_ref<const std::string&>();
                    const int index = msg["index"];
                    if (type == "synth") {
                        if (!valid_string("text") || msg["text"] == "" ||
                            (msg.contains("promptPath") && (!valid_string("promptPath") || msg["promptPath"] == "")) ||
                            (msg.contains("instruction") && !valid_string("instruction"))) {
                            emit({{"type", "error"}, {"id", id}, {"index", index}, {"message", "invalid synth fields"}});
                            continue;
                        }
                        auto job = std::make_shared<Job>();
                        job->id = id;
                        job->index = index;
                        job->text = msg["text"].get<std::string>();
                        job->prompt_path = msg.value("promptPath", default_prompt);
                        job->instruction = msg.value("instruction", std::string{});
                        std::unique_lock<std::mutex> lock(state_mutex);
                        if (cancelled_keys.count(job_key(id, index))) {
                            lock.unlock();
                            emit_cancelled(id, index);
                        } else if (requests.size() >= 4) {
                            lock.unlock();
                            emit({{"type", "error"}, {"id", id}, {"index", index}, {"message", "synth queue exceeded"}});
                        } else {
                            requests.push_back(std::move(job));
                            state_changed.notify_all();
                        }
                    } else if (type == "cancel") {
                        std::unique_lock<std::mutex> lock(state_mutex);
                        record_cancelled(job_key(id, index));
                        const auto matches = [&](const auto& job) { return job->id == id && job->index == index; };
                        const auto removed = std::erase_if(requests, matches);
                        if (active_job && matches(active_job) && !active_job->cancelled) cancel_active(lock);
                        lock.unlock();
                        for (size_t i = 0; i < removed; ++i) emit_cancelled(id, index);
                    } else if (type == "credit") {
                        std::lock_guard<std::mutex> lock(state_mutex);
                        if (active_job && active_job->id == id && active_job->index == index && active_job->credits < 4) {
                            ++active_job->credits;
                            state_changed.notify_all();
                        }
                    } else {
                        emit({{"type", "error"}, {"message", "unknown cosy command"}});
                    }
                }
            } catch (const std::exception& error) {
                std::cerr << error.what() << std::endl;
            }
            std::unique_lock<std::mutex> lock(state_mutex);
            stopping = true;
            if (active_job && !active_job->cancelled) cancel_active(lock);
            state_changed.notify_all();
        });

        while (true) {
            std::shared_ptr<Job> current;
            {
                std::unique_lock<std::mutex> lock(state_mutex);
                state_changed.wait(lock, [&] { return stopping || (!stopping_model && !requests.empty()); });
                if (stopping) break;
                current = std::move(requests.front());
                requests.pop_front();
                active_job = current;
            }
            try {
                const auto& text = current->text;
                const auto& prompt_path = current->prompt_path;
                const auto& instruction = current->instruction;
                if (prompt_path != active_prompt) {
                    cosyvoice_tts_context_set_prompt(tts, prompt_cache.get_or_load(model, prompt_path));
                    active_prompt = prompt_path;
                }
                if (!cosyvoice_set_sampler_seed(model, 20261113)) throw std::runtime_error("seed failed");
                bool ok = false;
                {
                    std::unique_lock<std::mutex> lock(state_mutex);
                    if (stopping || current->cancelled) {
                        active_job.reset();
                        lock.unlock();
                        emit_cancelled(current->id, current->index);
                        continue;
                    }
                    current->started = Clock::now();
                }
                if (instruction.empty()) {
                    ok = cosyvoice_tts_zero_shot_stream(tts, text.c_str(), 1.f, emit_pcm, current.get());
                } else {
                    ok = cosyvoice_tts_instruct_stream(tts, text.c_str(), instruction.c_str(), 1.f, emit_pcm, current.get());
                }
                const auto elapsed = Clock::now() - current->started;
                const auto wall_ms = std::chrono::duration<double, std::milli>(elapsed).count();
                const auto ms = std::chrono::duration<double, std::milli>(elapsed - current->credit_wait).count();
                bool is_cancelled = false;
                {
                    std::lock_guard<std::mutex> lock(state_mutex);
                    is_cancelled = current->cancelled;
                    active_job.reset();
                }
                state_changed.notify_all();
                emit({{"type", ok || is_cancelled ? "end" : "error"}, {"id", current->id}, {"index", current->index}, {"cancelled", is_cancelled}, {"samples", current->samples}, {"activeGenerationMs", ms}, {"wallGenerationMs", wall_ms}, {"message", current->failure}});
            } catch (const std::exception& error) {
                {
                    std::lock_guard<std::mutex> lock(state_mutex);
                    active_job.reset();
                }
                state_changed.notify_all();
                const auto wall_ms = current->started == Clock::time_point{} ? 0.0 :
                    std::chrono::duration<double, std::milli>(Clock::now() - current->started).count();
                emit({{"type", "error"}, {"id", current->id}, {"index", current->index}, {"cancelled", false}, {"samples", current->samples}, {"activeGenerationMs", 0.0}, {"wallGenerationMs", wall_ms}, {"message", error.what()}});
            }
        }
        control.join();
        prompt_cache.clear();
        cosyvoice_tts_context_free(tts);
        cosyvoice_free(model);
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << std::endl;
        prompt_cache.clear();
        if (tts) cosyvoice_tts_context_free(tts);
        if (model) cosyvoice_free(model);
        return 1;
    }
}
