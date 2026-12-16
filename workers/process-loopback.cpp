// Isolated WASAPI process loopback. The device worker still renders to the
// actual default endpoint; capture excludes unrelated desktop applications.
#include <windows.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <mmdeviceapi.h>
#include <wrl.h>
#include <atomic>
#include <algorithm>
#include <cstdint>
#include <cmath>
#include <fstream>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>
using namespace Microsoft::WRL;
std::atomic<bool> stopping = false;
void check(HRESULT hr) { if (FAILED(hr)) throw std::runtime_error("WASAPI HRESULT=" + std::to_string(static_cast<unsigned long>(hr))); }
class Completion final : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase, IActivateAudioInterfaceCompletionHandler> {
public:
    HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    HRESULT result = E_PENDING;
    ComPtr<IAudioClient> client;
    ~Completion() { CloseHandle(done); }
    STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* operation) override {
        ComPtr<IUnknown> audio;
        HRESULT activated = E_FAIL;
        result = operation->GetActivateResult(&activated, &audio);
        if (SUCCEEDED(result)) result = activated;
        if (SUCCEEDED(result)) result = audio.As(&client);
        SetEvent(done);
        return S_OK;
    }
};
#pragma pack(push, 1)
struct Header {
    char riff[4] = {'R','I','F','F'}; uint32_t size = 36;
    char wave[8] = {'W','A','V','E','f','m','t',' '}; uint32_t fmt = 16;
    uint16_t format = 1, channels = 2; uint32_t rate = 48000, bytesPerSec = 192000;
    uint16_t align = 4, bits = 16; char data[4] = {'d','a','t','a'}; uint32_t bytes = 0;
};
#pragma pack(pop)
int main(int argc, char** argv) {
    // Keep the wake handle alive even if a blocked ReadFile outlives the join budget.
    struct StdinWatcher {
        std::thread worker;
        explicit StdinWatcher(const std::shared_ptr<void>& wake)
            : worker([wake] {
                  HANDLE hStdin = GetStdHandle(STD_INPUT_HANDLE);
                  if (hStdin != nullptr && hStdin != INVALID_HANDLE_VALUE) {
                      char buf[256];
                      DWORD read_bytes = 0;
                      while (!stopping.load() && ReadFile(hStdin, buf, sizeof(buf), &read_bytes, nullptr) && read_bytes > 0) {}
                  }
                  stopping = true;
                  SetEvent(wake.get());
              }) {}
        ~StdinWatcher() {
            stopping = true;
            if (worker.joinable()) {
                HANDLE native = reinterpret_cast<HANDLE>(worker.native_handle());
                for (int attempt = 0; attempt < 50; ++attempt) {
                    CancelSynchronousIo(native);
                    if (WaitForSingleObject(native, 10) == WAIT_OBJECT_0) {
                        worker.join();
                        return;
                    }
                }
                worker.detach();
            }
        }
    };
    struct ComGuard {
        bool active = false;
        ~ComGuard() { if (active) CoUninitialize(); }
    };
    ComGuard com_guard;
    try {
        if (argc != 3) throw std::runtime_error("process-loopback PID OUTPUT.wav");
        check(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
        com_guard.active = true;
        const DWORD pid = std::stoul(argv[1]);
        AUDIOCLIENT_ACTIVATION_PARAMS activation{};
        activation.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
        activation.ProcessLoopbackParams.TargetProcessId = pid;
        activation.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
        PROPVARIANT parameters{};
        parameters.vt = VT_BLOB;
        parameters.blob.cbSize = sizeof(activation);
        parameters.blob.pBlobData = reinterpret_cast<BYTE*>(&activation);
        auto completion = Make<Completion>();
        ComPtr<IActivateAudioInterfaceAsyncOperation> operation;
        check(ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &parameters, completion.Get(), &operation));
        if (WaitForSingleObject(completion->done, 15000) != WAIT_OBJECT_0) throw std::runtime_error("process loopback activation timeout");
        check(completion->result);
        auto client = completion->client;
        WAVEFORMATEX format{WAVE_FORMAT_PCM, 2, 48000, 192000, 4, 16, 0};
        check(client->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, 0, 0, &format, nullptr));
        HANDLE available = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (available == nullptr) throw std::runtime_error("CreateEventW failed");
        const std::shared_ptr<void> available_guard(available, CloseHandle);
        check(client->SetEventHandle(available));
        ComPtr<IAudioCaptureClient> capture;
        check(client->GetService(IID_PPV_ARGS(&capture)));
        std::ofstream output(argv[2], std::ios::binary | std::ios::trunc);
        if (!output) throw std::runtime_error("loopback output could not be opened");
        output.exceptions(std::ios::failbit | std::ios::badbit);
        Header header;
        output.write(reinterpret_cast<char*>(&header), sizeof(header));
        LARGE_INTEGER frequency, calibrated;
        QueryPerformanceFrequency(&frequency); QueryPerformanceCounter(&calibrated);
        FILETIME wall; GetSystemTimePreciseAsFileTime(&wall);
        ULARGE_INTEGER filetime; filetime.LowPart = wall.dwLowDateTime; filetime.HighPart = wall.dwHighDateTime;
        const double wall_ms = (filetime.QuadPart - 116444736000000000ULL) / 10000.0;
        const double qpc_hns = static_cast<double>(calibrated.QuadPart) * 10000000.0 / frequency.QuadPart;
        check(client->Start());
        std::cout.precision(17);
        std::cout << "{\"type\":\"ready\",\"scope\":\"WASAPI process loopback\",\"pid\":" << pid << ",\"sampleRate\":48000,\"channels\":2,\"startedAt\":" << wall_ms << "}" << std::endl;
        StdinWatcher stdin_watcher(available_guard);
        uint64_t frames_written = 0, packets = 0, discontinuities = 0, inserted = 0, first_qpc = 0;
        bool clock_sent = false;
        constexpr uint64_t zero_block_frames = 48000;
        constexpr uint64_t max_gap_frames = 10 * 48000;
        constexpr uint64_t max_wav_frames = (UINT32_MAX - 36) / 4;
        const std::vector<char> zeros(zero_block_frames * 4, 0);
        const auto write_silence = [&](uint64_t frames) {
            while (frames) {
                const auto block = std::min<uint64_t>(frames, zero_block_frames);
                output.write(zeros.data(), static_cast<std::streamsize>(block * 4));
                frames -= block;
            }
        };
        const char* capture_error = nullptr;
        while (!stopping && capture_error == nullptr) {
            WaitForSingleObject(available, 100);
            UINT32 count;
            check(capture->GetNextPacketSize(&count));
            while (count) {
                BYTE* data; UINT32 frames; DWORD flags; UINT64 position, qpc;
                const auto status = capture->GetBuffer(&data, &frames, &flags, &position, &qpc);
                check(status);
                if (status == AUDCLNT_S_BUFFER_EMPTY || frames == 0) break;
                if (flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) {
                    capture_error = "capture QPC timestamp invalid";
                } else if (clock_sent && qpc < first_qpc) {
                    capture_error = "capture QPC moved backwards";
                }
                if (capture_error != nullptr) {
                    check(capture->ReleaseBuffer(frames));
                    break;
                }
                if (packets < 3) std::cerr << "capture packet=" << packets << " position=" << position << " frames=" << frames << " flags=" << flags << " qpc=" << qpc << std::endl;
                if (!clock_sent) {
                    first_qpc = qpc;
                    double start = wall_ms + (qpc - qpc_hns) / 10000.0;
                    std::cout << "{\"type\":\"clock\",\"startedAt\":" << start << ",\"firstPosition\":" << position << ",\"qpc100ns\":" << qpc << "}" << std::endl;
                    clock_sent = true;
                }
                if (packets > 0 && (flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY)) ++discontinuities;
                // The virtual process endpoint reports devicePosition=0 on this
                // Windows build. QPC advances per packet and defines the timeline.
                const auto expected = static_cast<uint64_t>(std::llround((qpc - first_qpc) * 48000.0 / 10000000.0));
                // Ignore sub-packet timestamp rounding; preserve whole missing
                // packet intervals explicitly instead of compressing silence.
                const auto gap = expected > frames_written ? (expected - frames_written) / frames * frames : 0;
                if (expected + frames < frames_written) {
                    capture_error = "capture QPC moved backwards";
                } else if (gap > max_gap_frames) {
                    capture_error = "capture gap exceeds 10 seconds";
                } else if (gap + frames > max_wav_frames - frames_written) {
                    capture_error = "capture exceeds RIFF WAV size limit";
                }
                if (capture_error != nullptr) {
                    check(capture->ReleaseBuffer(frames));
                    break;
                }
                if (gap) {
                    std::cout << "{\"type\":\"capture_gap\",\"atSample\":" << frames_written << ",\"samples\":" << gap << "}" << std::endl;
                    write_silence(gap);
                    inserted += gap;
                }
                if (flags & AUDCLNT_BUFFERFLAGS_SILENT) write_silence(frames);
                else output.write(reinterpret_cast<const char*>(data), static_cast<std::streamsize>(uint64_t{frames} * 4));
                frames_written += gap + frames; ++packets;
                check(capture->ReleaseBuffer(frames));
                check(capture->GetNextPacketSize(&count));
            }
        }
        check(client->Stop());
        header.bytes = static_cast<uint32_t>(frames_written * 4); header.size = 36 + header.bytes;
        output.seekp(0); output.write(reinterpret_cast<char*>(&header), sizeof(header)); output.close();
        if (capture_error != nullptr) {
            std::cerr << capture_error << std::endl;
            std::cout << "{\"type\":\"error\",\"message\":\"" << capture_error << "\",\"samples\":" << frames_written << "}" << std::endl;
            return 1;
        }
        std::cout << "{\"type\":\"captured\",\"samples\":" << frames_written << ",\"sampleRate\":48000,\"durationSec\":" << frames_written / 48000.0 << ",\"packets\":" << packets << ",\"discontinuities\":" << discontinuities << ",\"insertedSilenceSamples\":" << inserted << "}" << std::endl;
        return 0;
    } catch (const std::exception& error) { std::cerr << error.what() << std::endl; return 1; }
}
