#include "hdr-to-sdr.h"

#include <d3dcompiler.h>
#include <cwchar>
#include <vector>

namespace {
// scRGB is linear light with 1.0 equivalent to 80 nits. Normalize to the
// configured SDR white before applying the SDR transfer curve.
constexpr char Shader[] = R"(
Texture2D<float4> Capture : register(t0);
cbuffer Color : register(b0) { float WhiteScale; };

float4 Position(uint id : SV_VertexID) : SV_Position {
    const float2 corners[3] = { float2(-1, -1), float2(-1, 3), float2(3, -1) };
    return float4(corners[id], 0, 1);
}

float4 Convert(float4 position : SV_Position) : SV_Target {
    float3 color = saturate(Capture.Load(int3(int2(position.xy), 0)).rgb * WhiteScale);
    float3 encoded = lerp(color * 12.92, 1.055 * pow(color, 1.0 / 2.4) - 0.055,
                          step(0.0031308, color));
    return float4(encoded, 1);
}
)";

winrt::com_ptr<ID3DBlob> compile(const char* entry, const char* profile) {
    winrt::com_ptr<ID3DBlob> bytecode;
    winrt::check_hresult(D3DCompile(Shader, sizeof(Shader) - 1, nullptr, nullptr, nullptr,
                                   entry, profile, D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, bytecode.put(), nullptr));
    return bytecode;
}
}

void HdrToSdr::initialize(ID3D11Device* device, UINT width, UINT height, float whiteScale) {
    auto vertexCode = compile("Position", "vs_4_0");
    auto pixelCode = compile("Convert", "ps_4_0");
    winrt::check_hresult(device->CreateVertexShader(vertexCode->GetBufferPointer(), vertexCode->GetBufferSize(),
                                                    nullptr, vertex_.put()));
    winrt::check_hresult(device->CreatePixelShader(pixelCode->GetBufferPointer(), pixelCode->GetBufferSize(),
                                                   nullptr, pixel_.put()));
    D3D11_TEXTURE2D_DESC texture{};
    texture.Width = width;
    texture.Height = height;
    texture.MipLevels = texture.ArraySize = texture.SampleDesc.Count = 1;
    texture.Format = InputFormat;
    texture.Usage = D3D11_USAGE_DEFAULT;
    texture.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    winrt::check_hresult(device->CreateTexture2D(&texture, nullptr, captureCopy_.put()));
    winrt::check_hresult(device->CreateShaderResourceView(captureCopy_.get(), nullptr, captureView_.put()));

    const float color[4] = {whiteScale, 0.0f, 0.0f, 0.0f};
    D3D11_BUFFER_DESC buffer{};
    buffer.ByteWidth = sizeof(color);
    buffer.Usage = D3D11_USAGE_IMMUTABLE;
    buffer.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    D3D11_SUBRESOURCE_DATA initial{};
    initial.pSysMem = color;
    winrt::check_hresult(device->CreateBuffer(&buffer, &initial, constants_.put()));
    viewport_.Width = static_cast<float>(width);
    viewport_.Height = static_cast<float>(height);
    viewport_.MaxDepth = 1.0f;
}

void HdrToSdr::convert(ID3D11DeviceContext* context, ID3D11Texture2D* source,
                       ID3D11RenderTargetView* destination) const {
    context->CopyResource(captureCopy_.get(), source);
    context->RSSetViewports(1, &viewport_);
    context->OMSetRenderTargets(1, &destination, nullptr);
    context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    context->VSSetShader(vertex_.get(), nullptr, 0);
    context->PSSetShader(pixel_.get(), nullptr, 0);
    auto* view = captureView_.get();
    auto* constants = constants_.get();
    context->PSSetShaderResources(0, 1, &view);
    context->PSSetConstantBuffers(0, 1, &constants);
    context->Draw(3, 0);
    view = nullptr;
    context->PSSetShaderResources(0, 1, &view);
    context->OMSetRenderTargets(0, nullptr, nullptr);
}

float monitorSdrWhiteScale(HMONITOR monitor) {
    MONITORINFOEXW info{};
    info.cbSize = sizeof(info);
    if (!GetMonitorInfoW(monitor, &info)) return 1.0f;

    constexpr UINT32 flags = QDC_ONLY_ACTIVE_PATHS;
    for (int attempt = 0; attempt < 3; ++attempt) {
        UINT32 pathCount = 0;
        UINT32 modeCount = 0;
        if (GetDisplayConfigBufferSizes(flags, &pathCount, &modeCount) != ERROR_SUCCESS || !pathCount) return 1.0f;
        std::vector<DISPLAYCONFIG_PATH_INFO> paths(pathCount);
        std::vector<DISPLAYCONFIG_MODE_INFO> modes(modeCount);
        const LONG result = QueryDisplayConfig(flags, &pathCount, paths.data(), &modeCount, modes.data(), nullptr);
        if (result == ERROR_INSUFFICIENT_BUFFER) continue;
        if (result != ERROR_SUCCESS) return 1.0f;

        for (UINT32 index = 0; index < pathCount; ++index) {
            const auto& path = paths[index];
            DISPLAYCONFIG_SOURCE_DEVICE_NAME name{};
            name.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, sizeof(name),
                           path.sourceInfo.adapterId, path.sourceInfo.id};
            if (DisplayConfigGetDeviceInfo(&name.header) != ERROR_SUCCESS ||
                std::wcscmp(name.viewGdiDeviceName, info.szDevice) != 0) continue;

            DISPLAYCONFIG_SDR_WHITE_LEVEL level{};
            level.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL, sizeof(level),
                            path.targetInfo.adapterId, path.targetInfo.id};
            if (DisplayConfigGetDeviceInfo(&level.header) == ERROR_SUCCESS && level.SDRWhiteLevel > 0) {
                return 1000.0f / static_cast<float>(level.SDRWhiteLevel);
            }
        }
        break;
    }
    return 1.0f;
}
