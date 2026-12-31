#include "frame-pacer.h"

#include <algorithm>
#include <cstdio>

bool keepsCadence(unsigned inputRate, unsigned sessionRate) {
    FramePacer pacer;
    unsigned published = 0;
    constexpr unsigned Seconds = 10;
    for (unsigned frame = 0; frame < inputRate * Seconds; ++frame) {
        const int64_t timestamp = 80'000'000 + int64_t{frame} * 1'000'000 / inputRate;
        if (pacer.due(timestamp, sessionRate)) {
            pacer.published(timestamp, sessionRate);
            ++published;
        }
    }
    const unsigned expected = std::min(inputRate, sessionRate) * Seconds;
    if (published + 1 >= expected && published <= expected + 1) return true;
    std::fprintf(stderr, "%u Hz input with limit %u: expected %u frames, got %u\n",
                 inputRate, sessionRate, expected, published);
    return false;
}

int main() {
    if (!keepsCadence(144, 60) || !keepsCadence(75, 60) || !keepsCadence(144, 30) ||
        !keepsCadence(120, 90) || !keepsCadence(165, 120) || !keepsCadence(240, 144) ||
        !keepsCadence(60, 60) || !keepsCadence(50, 120)) return 1;

    FramePacer jitter;
    jitter.published(0, 144);
    jitter.published(15000, 144);
    if (!jitter.due(20000, 144)) return 7;
    jitter.published(20000, 144);
    jitter.published(100000, 144);
    if (jitter.due(101000, 144)) return 8;

    FramePacer pacer;
    if (!pacer.due(1'000'000, 30)) return 2;
    pacer.published(1'000'000, 30);
    if (pacer.due(1'005'000, 30) || !pacer.due(1'005'000, 120)) return 3;
    pacer.published(1'005'000, 120);
    if (pacer.due(1'006'000, 120) || !pacer.due(1'500'000, 120)) return 4;
    // An unavailable texture slot does not spend the next frame's turn.
    if (!pacer.due(1'501'000, 120)) return 5;
    pacer.published(1'501'000, 120);
    if (pacer.due(1'502'000, 120) || !pacer.due(1'510'000, 120)) return 6;
}
