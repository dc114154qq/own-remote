#include "hdr-to-sdr.h"

#include <array>
#include <cstdint>
#include <cstdio>

int main() try {
    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    winrt::check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                          nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()));

    // scRGB values on a display whose SDR white is set to 160 nits.
    constexpr uint16_t pixels[] = {
        0xb800, 0x3800, 0x4000, 0x3c00,  // -0.5, 0.5, 2
        0x3c00, 0x4000, 0x4400, 0x3c00,  // 1, 2, 4
        0x0000, 0x0000, 0x0000, 0x3c00,
        0x4000, 0x3c00, 0x3800, 0x3c00,  // 2, 1, 0.5
    };
    D3D11_TEXTURE2D_DESC description{};
    description.Width = description.Height = 2;
    description.MipLevels = description.ArraySize = description.SampleDesc.Count = 1;
    description.Format = HdrToSdr::InputFormat;
    description.Usage = D3D11_USAGE_DEFAULT;
    D3D11_SUBRESOURCE_DATA initial{};
    initial.pSysMem = pixels;
    initial.SysMemPitch = 2 * 4 * sizeof(uint16_t);
    winrt::com_ptr<ID3D11Texture2D> capture;
    winrt::check_hresult(device->CreateTexture2D(&description, &initial, capture.put()));

    description.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    description.BindFlags = D3D11_BIND_RENDER_TARGET;
    winrt::com_ptr<ID3D11Texture2D> output;
    winrt::check_hresult(device->CreateTexture2D(&description, nullptr, output.put()));
    winrt::com_ptr<ID3D11RenderTargetView> target;
    winrt::check_hresult(device->CreateRenderTargetView(output.get(), nullptr, target.put()));

    HdrToSdr convert;
    convert.initialize(device.get(), 2, 2, 0.5f);
    convert.convert(context.get(), capture.get(), target.get());

    description.BindFlags = 0;
    description.Usage = D3D11_USAGE_STAGING;
    description.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    winrt::com_ptr<ID3D11Texture2D> result;
    winrt::check_hresult(device->CreateTexture2D(&description, nullptr, result.put()));
    context->CopyResource(result.get(), output.get());

    D3D11_MAPPED_SUBRESOURCE mapped{};
    winrt::check_hresult(context->Map(result.get(), 0, D3D11_MAP_READ, 0, &mapped));
    const std::array<std::array<int, 8>, 2> expected{{
        {{255, 137, 0, 255, 255, 255, 188, 255}},
        {{0, 0, 0, 255, 137, 188, 255, 255}}
    }};
    bool success = true;
    for (size_t y = 0; y < expected.size(); ++y) {
        const auto* row = static_cast<const uint8_t*>(mapped.pData) + y * mapped.RowPitch;
        for (size_t x = 0; x < expected[y].size(); ++x) {
            const int delta = static_cast<int>(row[x]) - expected[y][x];
            if (delta >= -1 && delta <= 1) continue;
            std::fprintf(stderr, "BGRA byte %zu,%zu: expected %d; got %u\n",
                         x, y, expected[y][x], static_cast<unsigned>(row[x]));
            success = false;
        }
    }
    context->Unmap(result.get(), 0);
    return success ? 0 : 1;
} catch (const winrt::hresult_error& error) {
    std::fprintf(stderr, "HDR conversion error 0x%08lx: %ls\n",
                 static_cast<unsigned long>(error.code().value), error.message().c_str());
    return 1;
}
