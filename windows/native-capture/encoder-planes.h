#pragma once

#include <d3d11.h>
#include <winrt/base.h>
#include "yuv-readback-vertex.h"
#include "HdrLuma.h"
#include "HdrChroma.h"
#include "SdrLuma.h"
#include "SdrChroma.h"

// Render directly into the luma and chroma views of a single D3D11 surface.
class EncoderPlanes {
    unsigned width = 0, height = 0;
    winrt::com_ptr<ID3D11Texture2D> input, output;
    winrt::com_ptr<ID3D11ShaderResourceView> view;
    winrt::com_ptr<ID3D11VertexShader> vertex;
    winrt::com_ptr<ID3D11PixelShader> planes[2];
    winrt::com_ptr<ID3D11RenderTargetView> targets[2];
    winrt::com_ptr<ID3D11Buffer> constants;

public:
    ID3D11Texture2D* texture() const { return output.get(); }
    ID3D11Texture2D* source() const { return input.get(); }

    void initialize(ID3D11Device* device, unsigned sourceWidth, unsigned sourceHeight,
                    unsigned outputWidth, unsigned outputHeight, bool hdr) {
        width = outputWidth;
        height = outputHeight;
        D3D11_TEXTURE2D_DESC texture{};
        texture.Width = sourceWidth;
        texture.Height = sourceHeight;
        texture.MipLevels = texture.ArraySize = texture.SampleDesc.Count = 1;
        texture.Format = hdr ? DXGI_FORMAT_R16G16B16A16_FLOAT : DXGI_FORMAT_B8G8R8A8_UNORM;
        texture.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        if (!input) {
            winrt::check_hresult(device->CreateTexture2D(&texture, nullptr, input.put()));
            winrt::check_hresult(device->CreateShaderResourceView(input.get(), nullptr, view.put()));
        }
        texture.Width = width;
        texture.Height = height;
        texture.Format = hdr ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
        texture.BindFlags = D3D11_BIND_RENDER_TARGET;
        winrt::check_hresult(device->CreateTexture2D(&texture, nullptr, output.put()));
        struct Dimensions { UINT width, height; float sx, sy; } dims{
            texture.Width, texture.Height, float(sourceWidth) / texture.Width, float(sourceHeight) / texture.Height
        };
        D3D11_BUFFER_DESC desc{};
        desc.ByteWidth = sizeof(dims);
        desc.Usage = D3D11_USAGE_IMMUTABLE;
        desc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        D3D11_SUBRESOURCE_DATA data{};
        data.pSysMem = &dims;
        winrt::check_hresult(device->CreateBuffer(&desc, &data, constants.put()));
        winrt::check_hresult(device->CreateVertexShader(YuvVertexShader, sizeof(YuvVertexShader), nullptr, vertex.put()));
        winrt::check_hresult(device->CreatePixelShader(hdr ? HdrLumaShader : SdrLumaShader,
            hdr ? sizeof(HdrLumaShader) : sizeof(SdrLumaShader), nullptr, planes[0].put()));
        winrt::check_hresult(device->CreatePixelShader(hdr ? HdrChromaShader : SdrChromaShader,
            hdr ? sizeof(HdrChromaShader) : sizeof(SdrChromaShader), nullptr, planes[1].put()));
        D3D11_RENDER_TARGET_VIEW_DESC target{};
        target.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
        target.Format = hdr ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM;
        winrt::check_hresult(device->CreateRenderTargetView(output.get(), &target, targets[0].put()));
        target.Format = hdr ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM;
        winrt::check_hresult(device->CreateRenderTargetView(output.get(), &target, targets[1].put()));
    }

    void convert(ID3D11DeviceContext* context, ID3D11Texture2D* source) {
        if (source) context->CopyResource(input.get(), source);
        auto* srv = view.get();
        auto* size = constants.get();
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vertex.get(), nullptr, 0);
        context->PSSetConstantBuffers(0, 1, &size);
        context->PSSetShaderResources(0, 1, &srv);
        for (unsigned plane = 0; plane < 2; ++plane) {
            D3D11_VIEWPORT viewport{};
            viewport.Width = float(width >> plane);
            viewport.Height = float(height >> plane);
            viewport.MaxDepth = 1;
            auto* target = targets[plane].get();
            context->RSSetViewports(1, &viewport);
            context->OMSetRenderTargets(1, &target, nullptr);
            context->PSSetShader(planes[plane].get(), nullptr, 0);
            context->Draw(3, 0);
        }
        srv = nullptr;
        context->PSSetShaderResources(0, 1, &srv);
        context->OMSetRenderTargets(0, nullptr, nullptr);
    }
};
