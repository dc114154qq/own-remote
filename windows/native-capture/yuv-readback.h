#pragma once

#include <d3d11.h>
#include <winrt/base.h>
#include <cstdint>
#include <vector>

class YuvReadback {
public:
    void initialize(ID3D11Device* device, UINT sourceWidth, UINT sourceHeight,
                    UINT width, UINT height, bool hdr);
    void copy(ID3D11DeviceContext* context, ID3D11Texture2D* source);
    const std::vector<uint8_t>& pixels() const { return pixels_; }

private:
    winrt::com_ptr<ID3D11Texture2D> input_, output_, staging_;
    winrt::com_ptr<ID3D11ShaderResourceView> inputView_;
    winrt::com_ptr<ID3D11RenderTargetView> outputView_;
    winrt::com_ptr<ID3D11VertexShader> vertex_;
    winrt::com_ptr<ID3D11PixelShader> pixel_;
    winrt::com_ptr<ID3D11Buffer> constants_;
    D3D11_VIEWPORT viewport_{};
    std::vector<uint8_t> pixels_;
    UINT width_ = 0;
    UINT height_ = 0;
    UINT bytesPerSample_ = 1;
};
