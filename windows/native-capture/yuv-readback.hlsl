Texture2D<float4> Capture : register(t0);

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
        return (16.0 + dot(rgb, float3(46.5594, 156.6288, 15.8118))) / 255.0;
    }
    uint halfWidth = width / 2;
    uint2 base = uint2(xy.x % halfWidth, xy.y - height) * 2;
    float3 rgb = (Capture.Load(int3(base, 0)).rgb + Capture.Load(int3(base + uint2(1, 0), 0)).rgb +
                  Capture.Load(int3(base + uint2(0, 1), 0)).rgb + Capture.Load(int3(base + uint2(1, 1), 0)).rgb) * 0.25;
    float3 weights = xy.x < halfWidth ? float3(-25.6642, -86.3358, 112) : float3(112, -101.7303, -10.2697);
    return (128.0 + dot(rgb, weights)) / 255.0;
}
