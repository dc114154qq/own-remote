#pragma once

#include <cstdint>

class FramePacer {
public:
    bool due(int64_t timestampUs, unsigned fps) const {
        return fps != fps_ || (timestampUs + EarlyToleranceUs) * fps >= nextTick_;
    }

    void published(int64_t timestampUs, unsigned fps) {
        // Measure timestamps in fps-scaled microseconds so fractional periods do not drift.
        const int64_t tick = timestampUs * fps;
        // Preserve phase across brief compositor stalls. Only new frames are
        // accepted, and longer pauses reset the clock instead of building debt.
        if (fps != fps_ || tick - nextTick_ >= 3 * Period) nextTick_ = tick + Period;
        else nextTick_ += Period;
        fps_ = fps;
    }

private:
    static constexpr int64_t Period = 1'000'000;
    static constexpr int64_t EarlyToleranceUs = 1'000;
    unsigned fps_ = 0;
    int64_t nextTick_ = 0;
};
