Texture2D<float4> Capture : register(t0);
cbuffer OutputSize : register(b0) { uint2 Output; float2 SourcePerPixel; };

float4 Position(uint id : SV_VertexID) : SV_Position {
    const float2 corners[3] = { float2(-1, -1), float2(-1, 3), float2(3, -1) };
    return float4(corners[id], 0, 1);
}

float Convert(float4 position : SV_Position) : SV_Target {
    uint width, height;
    Capture.GetDimensions(width, height);
    uint2 xy = uint2(position.xy);
    if (xy.y < height) {
        float3 rgb = Capture.Load(int3(xy, 0)).rgb;
        // Match the limited-range BT.601 matrix used by WebRTC's I420 renderer.
        return (16.0 + dot(rgb, float3(65.481, 128.553, 24.966))) / 255.0;
    }
    uint halfWidth = width / 2;
    uint2 base = uint2(xy.x % halfWidth, xy.y - height) * 2;
    float3 rgb = (Capture.Load(int3(base, 0)).rgb + Capture.Load(int3(base + uint2(1, 0), 0)).rgb +
                  Capture.Load(int3(base + uint2(0, 1), 0)).rgb + Capture.Load(int3(base + uint2(1, 1), 0)).rgb) * 0.25;
    float3 weights = xy.x < halfWidth ? float3(-37.797, -74.203, 112) : float3(112, -93.786, -18.214);
    return (128.0 + dot(rgb, weights)) / 255.0;
}

float3 HdrPixel(uint2 xy) {
    const float3x3 toBt2020 = float3x3(
        0.627404, 0.329283, 0.043313,
        0.069097, 0.919540, 0.011362,
        0.016391, 0.088013, 0.895595);
    uint2 source = uint2((float2(xy) + 0.5) * SourcePerPixel);
    float3 scRgb = Capture.Load(int3(source, 0)).rgb;
    // WGC scRGB maps 1.0 to 80 nits. PQ encodes absolute luminance up to 10,000 nits.
    float3 luminance = saturate(mul(toBt2020, scRgb) * (80.0 / 10000.0));
    float3 base = pow(luminance, 2610.0 / 16384.0);
    return pow((3424.0 / 4096.0 + 2413.0 / 128.0 * base) /
               (1.0 + 2392.0 / 128.0 * base), 2523.0 / 32.0);
}

uint ConvertHdr(float4 position : SV_Position) : SV_Target {
    const float3 yWeights = float3(0.2627, 0.6780, 0.0593);
    uint2 xy = uint2(position.xy);
    if (xy.y < Output.y) return uint(round(64.0 + 876.0 * dot(HdrPixel(xy), yWeights)));
    uint halfWidth = Output.x / 2;
    uint2 base = uint2(xy.x % halfWidth, xy.y - Output.y) * 2;
    float3 pq = (HdrPixel(base) + HdrPixel(base + uint2(1, 0)) +
                 HdrPixel(base + uint2(0, 1)) + HdrPixel(base + uint2(1, 1))) * 0.25;
    float y = dot(pq, yWeights);
    float chroma = xy.x < halfWidth ? (pq.b - y) / 1.8814 : (pq.r - y) / 1.4746;
    return uint(round(clamp(512.0 + 896.0 * chroma, 64.0, 960.0)));
}

// NVENC consumes P010/NV12 directly. Render the two planes in GPU memory.
float HdrLuma(float4 position : SV_Position) : SV_Target {
    float y = dot(HdrPixel(uint2(position.xy)), float3(0.2627, 0.6780, 0.0593));
    return round(64.0 + 876.0 * y) * (64.0 / 65535.0);
}

float2 HdrChroma(float4 position : SV_Position) : SV_Target {
    uint2 xy = uint2(position.xy) * 2;
    float3 pq = (HdrPixel(xy) + HdrPixel(xy + uint2(1,0)) +
                 HdrPixel(xy + uint2(0,1)) + HdrPixel(xy + uint2(1,1))) * 0.25;
    float y = dot(pq, float3(0.2627, 0.6780, 0.0593));
    float2 uv = (pq.br - y) / float2(1.8814, 1.4746);
    return round(clamp(512.0 + 896.0 * uv, 64.0, 960.0)) * (64.0 / 65535.0);
}

float3 SdrPixel(uint2 xy) {
    return Capture.Load(int3(uint2((float2(xy) + 0.5) * SourcePerPixel), 0)).rgb;
}

float SdrLuma(float4 position : SV_Position) : SV_Target {
    return (16.0 + 219.0 * dot(SdrPixel(uint2(position.xy)), float3(0.2126, 0.7152, 0.0722))) / 255.0;
}

float2 SdrChroma(float4 position : SV_Position) : SV_Target {
    uint2 xy = uint2(position.xy) * 2;
    float3 rgb = (SdrPixel(xy) + SdrPixel(xy + uint2(1,0)) +
                  SdrPixel(xy + uint2(0,1)) + SdrPixel(xy + uint2(1,1))) * 0.25;
    float y = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    return (128.0 + 224.0 * (rgb.br - y) / float2(1.8556, 1.5748)) / 255.0;
}
