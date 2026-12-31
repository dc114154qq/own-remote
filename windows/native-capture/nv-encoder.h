#pragma once

#include <d3d11.h>
#include <cstdint>
#include <memory>
#include <vector>

class NvEncoder {
public:
    NvEncoder(ID3D11Device* device, unsigned sourceWidth, unsigned sourceHeight, unsigned width,
              unsigned height, unsigned fps, unsigned bitrate, bool hdr);
    ~NvEncoder();
    std::vector<uint8_t> encode(ID3D11DeviceContext* context, ID3D11Texture2D* source,
                                int64_t timestamp, bool keyframe);
    void reconfigure(ID3D11Device* device, unsigned sourceWidth, unsigned sourceHeight,
                     unsigned width, unsigned height, unsigned fps, unsigned bitrate);

private:
    struct State;
    std::unique_ptr<State> state_;
};
