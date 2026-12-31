#include "nv-encoder.h"

#include <algorithm>
#include <winrt/base.h>
#include <nvEncodeAPI.h>
#include "encoder-planes.h"

namespace {
using winrt::check_hresult;
using winrt::com_ptr;

void check(NVENCSTATUS status) {
    if (status != NV_ENC_SUCCESS) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_NOT_SUPPORTED));
}

void configureRate(NV_ENC_CONFIG& config, unsigned bitrate, unsigned fps) {
    auto& rate = config.rcParams;
    rate.rateControlMode = NV_ENC_PARAMS_RC_CBR;
    rate.maxBitRate = rate.averageBitRate = bitrate;
    rate.vbvInitialDelay = rate.vbvBufferSize = 2 * bitrate / fps;
    rate.enableLookahead = 0;
    rate.lookaheadDepth = 0;
    rate.zeroReorderDelay = 1;
}
}

struct NvEncoder::State {
    HMODULE library = nullptr;
    NV_ENCODE_API_FUNCTION_LIST api{};
    void* encoder = nullptr;
    NV_ENC_INITIALIZE_PARAMS init{};
    NV_ENC_CONFIG config{};
    NV_ENC_REGISTERED_PTR resource = nullptr;
    NV_ENC_OUTPUT_PTR bitstream = nullptr;
    NV_ENC_INPUT_PTR mapped = nullptr;
    bool locked = false;
    unsigned frames = 0;
    EncoderPlanes planes;

    ~State() {
        if (locked) api.nvEncUnlockBitstream(encoder, bitstream);
        if (mapped) api.nvEncUnmapInputResource(encoder, mapped);
        if (resource) api.nvEncUnregisterResource(encoder, resource);
        if (bitstream) api.nvEncDestroyBitstreamBuffer(encoder, bitstream);
        if (encoder) api.nvEncDestroyEncoder(encoder);
        if (library) FreeLibrary(library);
    }

    void open(ID3D11Device* device, unsigned width, unsigned height, unsigned fps, unsigned bitrate, bool hdr) {
        library = LoadLibraryExW(L"nvEncodeAPI64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!library) winrt::throw_hresult(E_NOINTERFACE);
        auto create = reinterpret_cast<decltype(&NvEncodeAPICreateInstance)>(
            GetProcAddress(library, "NvEncodeAPICreateInstance"));
        if (!create) winrt::throw_hresult(E_NOINTERFACE);
        api.version = NV_ENCODE_API_FUNCTION_LIST_VER;
        check(create(&api));
        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS session{};
        session.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        session.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
        session.device = device;
        session.apiVersion = NVENCAPI_VERSION;
        check(api.nvEncOpenEncodeSessionEx(&session, &encoder));

        init.version = NV_ENC_INITIALIZE_PARAMS_VER;
        init.encodeGUID = hdr ? NV_ENC_CODEC_HEVC_GUID : NV_ENC_CODEC_H264_GUID;
        init.presetGUID = NV_ENC_PRESET_P2_GUID;
        init.tuningInfo = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
        // A 16:10 to 16:9 switch at the same quality should fit the same session.
        init.maxEncodeWidth = width >= height ? std::max(width, height * 16 / 9) : width;
        init.maxEncodeHeight = height >= width ? std::max(height, width * 16 / 9) : height;
        init.encodeWidth = init.darWidth = width;
        init.encodeHeight = init.darHeight = height;
        init.frameRateNum = fps;
        init.frameRateDen = 1;
        init.enablePTD = 1;
        NV_ENC_PRESET_CONFIG preset{};
        preset.version = NV_ENC_PRESET_CONFIG_VER;
        preset.presetCfg.version = NV_ENC_CONFIG_VER;
        check(api.nvEncGetEncodePresetConfigEx(encoder, init.encodeGUID, init.presetGUID, init.tuningInfo, &preset));
        config = preset.presetCfg;
        config.profileGUID = hdr ? NV_ENC_HEVC_PROFILE_MAIN10_GUID : NV_ENC_H264_PROFILE_HIGH_GUID;
        config.gopLength = fps;
        config.frameIntervalP = 1;
        configureRate(config, bitrate, fps);
        if (hdr) {
            auto& hevc = config.encodeCodecConfig.hevcConfig;
            hevc.inputBitDepth = hevc.outputBitDepth = NV_ENC_BIT_DEPTH_10;
            hevc.idrPeriod = fps;
            hevc.repeatSPSPPS = 1;
            auto& vui = hevc.hevcVUIParameters;
            vui.videoSignalTypePresentFlag = vui.colourDescriptionPresentFlag = 1;
            vui.videoFullRangeFlag = 0;
            vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT2020;
            vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_SMPTE2084;
            vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT2020_NCL;
        } else {
            auto& avc = config.encodeCodecConfig.h264Config;
            avc.idrPeriod = fps;
            avc.repeatSPSPPS = 1;
            auto& vui = avc.h264VUIParameters;
            vui.videoSignalTypePresentFlag = vui.colourDescriptionPresentFlag = 1;
            vui.videoFullRangeFlag = 0;
            vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
            vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
            vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
        }
        init.encodeConfig = &config;
        check(api.nvEncInitializeEncoder(encoder, &init));
        NV_ENC_CREATE_BITSTREAM_BUFFER buffer{};
        buffer.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        check(api.nvEncCreateBitstreamBuffer(encoder, &buffer));
        bitstream = buffer.bitstreamBuffer;
    }

    void createPlanes(ID3D11Device* device, unsigned sourceWidth, unsigned sourceHeight, bool hdr) {
        planes.initialize(device, sourceWidth, sourceHeight, init.encodeWidth, init.encodeHeight, hdr);
        NV_ENC_REGISTER_RESOURCE reg{};
        reg.version = NV_ENC_REGISTER_RESOURCE_VER;
        reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
        reg.resourceToRegister = planes.texture();
        reg.width = init.encodeWidth;
        reg.height = init.encodeHeight;
        reg.bufferFormat = hdr ? NV_ENC_BUFFER_FORMAT_YUV420_10BIT : NV_ENC_BUFFER_FORMAT_NV12;
        check(api.nvEncRegisterResource(encoder, &reg));
        resource = reg.registeredResource;
    }

};

NvEncoder::NvEncoder(ID3D11Device* device, unsigned sourceWidth, unsigned sourceHeight, unsigned width,
                     unsigned height, unsigned fps, unsigned bitrate, bool hdr) : state_(std::make_unique<State>()) {
    state_->open(device, width, height, fps, bitrate, hdr);
    state_->createPlanes(device, sourceWidth, sourceHeight, hdr);
}

NvEncoder::~NvEncoder() = default;

void NvEncoder::reconfigure(ID3D11Device* device, unsigned sourceWidth, unsigned sourceHeight,
                            unsigned width, unsigned height, unsigned fps, unsigned bitrate) {
    auto& s = *state_;
    D3D11_TEXTURE2D_DESC desc{};
    s.planes.source()->GetDesc(&desc);
    const bool sourceChanged = sourceWidth != desc.Width || sourceHeight != desc.Height;
    const bool resize = width != s.init.encodeWidth || height != s.init.encodeHeight;
    if (!sourceChanged && !resize && s.config.rcParams.averageBitRate == bitrate && fps == s.init.frameRateNum) return;
    if (width > s.init.maxEncodeWidth || height > s.init.maxEncodeHeight) winrt::throw_hresult(E_INVALIDARG);
    auto config = s.config;
    configureRate(config, bitrate, fps);
    NV_ENC_RECONFIGURE_PARAMS change{};
    change.version = NV_ENC_RECONFIGURE_PARAMS_VER;
    change.reInitEncodeParams = s.init;
    change.reInitEncodeParams.encodeConfig = &config;
    change.reInitEncodeParams.frameRateNum = fps;
    if (resize) {
        change.resetEncoder = change.forceIDR = 1;
        change.reInitEncodeParams.encodeWidth = change.reInitEncodeParams.darWidth = width;
        change.reInitEncodeParams.encodeHeight = change.reInitEncodeParams.darHeight = height;
    }
    check(s.api.nvEncReconfigureEncoder(s.encoder, &change));
    s.config = config;
    s.init = change.reInitEncodeParams;
    s.init.encodeConfig = &s.config;
    if (!resize && !sourceChanged) return;
    check(s.api.nvEncUnregisterResource(s.encoder, s.resource));
    s.resource = nullptr;
    if (sourceChanged) s.planes = EncoderPlanes{};
    s.createPlanes(device, sourceWidth, sourceHeight, desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT);
    s.frames = 0;
}

std::vector<uint8_t> NvEncoder::encode(ID3D11DeviceContext* context, ID3D11Texture2D* source,
                                       int64_t timestamp, bool keyframe) {
    auto& s = *state_;
    if (source || !s.frames) s.planes.convert(context, source);
    NV_ENC_MAP_INPUT_RESOURCE map{};
    map.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
    map.registeredResource = s.resource;
    check(s.api.nvEncMapInputResource(s.encoder, &map));
    s.mapped = map.mappedResource;
    NV_ENC_PIC_PARAMS picture{};
    picture.version = NV_ENC_PIC_PARAMS_VER;
    picture.inputBuffer = s.mapped;
    picture.bufferFmt = map.mappedBufferFmt;
    picture.inputWidth = s.init.encodeWidth;
    picture.inputHeight = s.init.encodeHeight;
    picture.outputBitstream = s.bitstream;
    picture.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
    picture.inputTimeStamp = timestamp;
    picture.frameIdx = s.frames++;
    if (keyframe || !picture.frameIdx) picture.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
    check(s.api.nvEncEncodePicture(s.encoder, &picture));
    NV_ENC_LOCK_BITSTREAM lock{};
    lock.version = NV_ENC_LOCK_BITSTREAM_VER;
    lock.outputBitstream = s.bitstream;
    check(s.api.nvEncLockBitstream(s.encoder, &lock));
    s.locked = true;
    auto* begin = static_cast<const uint8_t*>(lock.bitstreamBufferPtr);
    std::vector<uint8_t> bytes(begin, begin + lock.bitstreamSizeInBytes);
    check(s.api.nvEncUnlockBitstream(s.encoder, s.bitstream));
    s.locked = false;
    check(s.api.nvEncUnmapInputResource(s.encoder, s.mapped));
    s.mapped = nullptr;
    return bytes;
}
