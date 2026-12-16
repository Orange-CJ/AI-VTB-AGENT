#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <vector>
#include <nlohmann/json.hpp>

inline void cosy_declick(const float* pcm, uint32_t count, std::vector<float>& out, nlohmann::json* events = nullptr, size_t offset = 0) {
    constexpr uint32_t sample_rate = 24000;
    constexpr uint32_t bin = sample_rate / 1000, context = sample_rate / 10, slope = sample_rate / 500;
    const uint32_t bins = count / bin;
    std::vector<bool> active(bins);
    for (uint32_t b = 0; b < bins; ++b) {
        double energy = 0;
        for (uint32_t i = b * bin; i < (b + 1) * bin; ++i) energy += double(pcm[i]) * pcm[i];
        active[b] = energy / bin > 0.01 * 0.01;
    }
    for (uint32_t b = 0; b < bins;) {
        if (!active[b]) { ++b; continue; }
        const uint32_t first = b;
        while (b < bins && active[b]) ++b;
        const uint32_t start = first * bin, end = b * bin;
        if (b - first > 20 || start < context + slope || end + slope + context > count) continue;
        double delta = 0, left = 0, right = 0, peak = 0;
        for (uint32_t i = start; i < end; ++i) {
            peak = std::max(peak, std::abs(double(pcm[i])));
            if (i > start) delta = std::max(delta, std::abs(double(pcm[i]) - pcm[i - 1]));
        }
        if (delta < 1.0) continue;
        for (uint32_t i = 0; i < context; ++i) {
            left += double(pcm[start - slope - context + i]) * pcm[start - slope - context + i];
            right += double(pcm[end + slope + i]) * pcm[end + slope + i];
        }
        if (left / context > 0.005 * 0.005 || right / context > 0.005 * 0.005) continue;
        const uint32_t from = start - slope, to = end + slope;
        for (uint32_t i = from; i < to; ++i) {
            double gain = 0.01;
            if (i < start) gain = 1 - 0.99 * (1 - std::cos(3.141592653589793 * (i - from) / slope)) / 2;
            else if (i >= end) gain = 0.01 + 0.99 * (1 - std::cos(3.141592653589793 * (i - end) / slope)) / 2;
            out[i] = float(pcm[i] * gain);
        }
        if (!events) continue;
        double after_peak = 0, after_delta = 0;
        for (uint32_t i = from; i < to; ++i) {
            after_peak = std::max(after_peak, std::abs(double(out[i])));
            if (i > from) after_delta = std::max(after_delta, std::abs(double(out[i]) - out[i - 1]));
        }
        events->push_back({{"startSample", offset + start}, {"endSample", offset + end},
            {"changedFrom", offset + from}, {"changedToExclusive", offset + to},
            {"beforePeak", peak}, {"beforeMaxDelta", delta}, {"afterPeak", after_peak}, {"afterMaxDelta", after_delta},
            {"leftRms", std::sqrt(left / context)}, {"rightRms", std::sqrt(right / context)}});
    }
}

inline void cosy_declick(const float* pcm, uint32_t count, std::vector<float>& out, nlohmann::json& events, size_t offset) {
    cosy_declick(pcm, count, out, &events, offset);
}
