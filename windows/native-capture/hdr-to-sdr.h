#pragma once

#include <Windows.h>
#include <d3d11.h>
#include <winrt/base.h>

class HdrToSdr {
public:
    static constexpr DXGI_FORMAT InputFormat = DXGI_FORMAT_R16G16B16A16_FLOAT;

    void initialize(ID3D11Device* device, UINT width, UINT height, float whiteScale);
    void convert(ID3D11DeviceContext* context, ID3D11Texture2D* source, ID3D11RenderTargetView* destination) const;

private:
    winrt::com_ptr<ID3D11Texture2D> captureCopy_;
    winrt::com_ptr<ID3D11ShaderResourceView> captureView_;
    winrt::com_ptr<ID3D11VertexShader> vertex_;
    winrt::com_ptr<ID3D11PixelShader> pixel_;
    winrt::com_ptr<ID3D11Buffer> constants_;
    D3D11_VIEWPORT viewport_{};
};

float monitorSdrWhiteScale(HMONITOR monitor);
