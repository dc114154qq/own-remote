#include "yuv-readback.h"

#include "yuv-readback-vertex.h"
#include "yuv-readback-pixel.h"
#include <cstring>

void YuvReadback::initialize(ID3D11Device* device, UINT width, UINT height) {
    width_ = width;
    height_ = height;
    winrt::check_hresult(device->CreateVertexShader(YuvVertexShader, sizeof(YuvVertexShader), nullptr, vertex_.put()));
    winrt::check_hresult(device->CreatePixelShader(YuvPixelShader, sizeof(YuvPixelShader), nullptr, pixel_.put()));

    D3D11_TEXTURE2D_DESC texture{};
    texture.Width = width;
    texture.Height = height;
    texture.MipLevels = texture.ArraySize = texture.SampleDesc.Count = 1;
    texture.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    texture.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    winrt::check_hresult(device->CreateTexture2D(&texture, nullptr, input_.put()));
    winrt::check_hresult(device->CreateShaderResourceView(input_.get(), nullptr, inputView_.put()));

    texture.Height += height / 2;
    texture.Format = DXGI_FORMAT_R8_UNORM;
    texture.BindFlags = D3D11_BIND_RENDER_TARGET;
    winrt::check_hresult(device->CreateTexture2D(&texture, nullptr, output_.put()));
    winrt::check_hresult(device->CreateRenderTargetView(output_.get(), nullptr, outputView_.put()));

    texture.Usage = D3D11_USAGE_STAGING;
    texture.BindFlags = 0;
    texture.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    winrt::check_hresult(device->CreateTexture2D(&texture, nullptr, staging_.put()));
    viewport_.Width = static_cast<float>(width);
    viewport_.Height = static_cast<float>(texture.Height);
    viewport_.MaxDepth = 1.0f;
    pixels_.resize(static_cast<size_t>(width) * texture.Height);
}

void YuvReadback::copy(ID3D11DeviceContext* context, ID3D11Texture2D* source) {
    context->CopyResource(input_.get(), source);
    auto* view = inputView_.get();
    auto* target = outputView_.get();
    context->RSSetViewports(1, &viewport_);
    context->OMSetRenderTargets(1, &target, nullptr);
    context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    context->VSSetShader(vertex_.get(), nullptr, 0);
    context->PSSetShader(pixel_.get(), nullptr, 0);
    context->PSSetShaderResources(0, 1, &view);
    context->Draw(3, 0);
    view = nullptr;
    context->PSSetShaderResources(0, 1, &view);
    context->OMSetRenderTargets(0, nullptr, nullptr);
    context->CopyResource(staging_.get(), output_.get());

    D3D11_MAPPED_SUBRESOURCE mapped{};
    winrt::check_hresult(context->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped));
    const auto* row = static_cast<const uint8_t*>(mapped.pData);
    auto* y = pixels_.data();
    auto* u = y + static_cast<size_t>(width_) * height_;
    auto* v = u + static_cast<size_t>(width_) * height_ / 4;
    for (UINT line = 0; line < height_; ++line, row += mapped.RowPitch, y += width_) {
        std::memcpy(y, row, width_);
    }
    const UINT halfWidth = width_ / 2;
    for (UINT line = 0; line < height_ / 2; ++line, row += mapped.RowPitch, u += halfWidth, v += halfWidth) {
        std::memcpy(u, row, halfWidth);
        std::memcpy(v, row + halfWidth, halfWidth);
    }
    context->Unmap(staging_.get(), 0);
}
