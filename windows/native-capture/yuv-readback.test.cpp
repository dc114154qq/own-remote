#include "yuv-readback.h"

#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>

namespace {
int pqLuma(float nits) {
    const double power = std::pow(nits / 10000.0, 2610.0 / 16384.0);
    const double fraction = (3424.0 / 4096.0 + 2413.0 / 128.0 * power) / (1 + 2392.0 / 128.0 * power);
    return static_cast<int>(std::lround(64 + 876 * std::pow(fraction, 2523.0 / 32.0)));
}
}

int main() try {
    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    winrt::check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, 0, nullptr, 0,
        D3D11_SDK_VERSION, device.put(), nullptr, context.put()));
    constexpr UINT width = 6, height = 2;
    constexpr std::array<uint16_t, 3> intensity{0x0000, 0x3c00, 0x4a40}; // 0, 80 and 1000 nits in scRGB
    std::array<uint16_t, width * height * 4> rgba{};
    for (UINT y = 0; y < height; ++y) {
        for (UINT x = 0; x < width; ++x) {
            const auto offset = (y * width + x) * 4;
            for (UINT c = 0; c < 3; ++c) rgba[offset + c] = intensity[x / 2];
            rgba[offset + 3] = 0x3c00;
        }
    }

    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
    desc.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
    desc.Usage = D3D11_USAGE_DEFAULT;
    D3D11_SUBRESOURCE_DATA initial{};
    initial.pSysMem = rgba.data();
    initial.SysMemPitch = width * 4 * sizeof(uint16_t);
    winrt::com_ptr<ID3D11Texture2D> source;
    winrt::check_hresult(device->CreateTexture2D(&desc, &initial, source.put()));

    YuvReadback readback;
    readback.initialize(device.get(), width, height, width, height, true);
    readback.copy(context.get(), source.get());
    std::array<uint16_t, width * height * 3 / 2> planar{};
    if (readback.pixels().size() != sizeof(planar)) return 1;
    std::memcpy(planar.data(), readback.pixels().data(), sizeof(planar));
    const std::array<int, 3> luminance{pqLuma(0), pqLuma(80), pqLuma(1000)};
    for (size_t index = 0; index < planar.size(); ++index) {
        const int expected = index < width * height ? luminance[(index % width) / 2] : 512;
        if (std::abs(static_cast<int>(planar[index]) - expected) > 1) {
            std::fprintf(stderr, "sample %zu: got %u, expected %d\n", index, static_cast<unsigned>(planar[index]), expected);
            return 1;
        }
    }
    return 0;
} catch (const winrt::hresult_error& error) {
    std::fprintf(stderr, "HDR readback error 0x%08lx\n", static_cast<unsigned long>(error.code().value));
    return 1;
}
