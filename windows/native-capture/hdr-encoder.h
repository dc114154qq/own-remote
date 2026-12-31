#pragma once

#include <cstdint>
#include <d3d11.h>
#include <memory>
#include <vector>

struct HdrAccessUnit {
    int64_t timestampUs = 0;
    std::vector<uint8_t> bytes;
};

class HdrEncoder {
public:
    HdrEncoder(unsigned width, unsigned height, unsigned fps, unsigned bitrate);
    HdrEncoder(ID3D11Device* device, unsigned sourceWidth, unsigned sourceHeight, unsigned width,
               unsigned height, unsigned fps, unsigned bitrate, bool hdr);
    ~HdrEncoder();
    HdrEncoder(const HdrEncoder&) = delete;
    HdrEncoder& operator=(const HdrEncoder&) = delete;

    // Input is little-endian I420 with ten bits per sample in the low bits.
    bool submit(const std::vector<uint8_t>& pixels, int64_t timestampUs, bool requestKeyframe);
    bool submitTexture(ID3D11DeviceContext* context, ID3D11Texture2D* source, int64_t timestampUs, bool requestKeyframe);
    bool pending() const;
    HdrAccessUnit read();

private:
    struct State;
    std::unique_ptr<State> state_;
};
