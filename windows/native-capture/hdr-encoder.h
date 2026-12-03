#pragma once

#include <cstdint>
#include <memory>
#include <vector>

struct HdrAccessUnit {
    int64_t timestampUs = 0;
    std::vector<uint8_t> bytes;
};

class HdrEncoder {
public:
    HdrEncoder(unsigned width, unsigned height, unsigned fps, unsigned bitrate);
    ~HdrEncoder();
    HdrEncoder(const HdrEncoder&) = delete;
    HdrEncoder& operator=(const HdrEncoder&) = delete;

    // Input is little-endian I420 with ten bits per sample in the low bits.
    bool submit(const std::vector<uint8_t>& pixels, int64_t timestampUs, bool requestKeyframe);
    bool pending() const;
    HdrAccessUnit read();

private:
    struct State;
    std::unique_ptr<State> state_;
};
