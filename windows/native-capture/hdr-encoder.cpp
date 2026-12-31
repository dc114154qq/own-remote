#include "hdr-encoder.h"
#include "encoder-planes.h"
#include <d3d11_4.h>

#include <Windows.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#include <strmif.h>
#include <codecapi.h>
#include <winrt/base.h>
#include <cstring>

namespace {
using winrt::check_hresult;
using winrt::com_ptr;

com_ptr<IMFMediaType> videoType(REFGUID subtype, unsigned width, unsigned height, unsigned fps, bool hdr) {
    com_ptr<IMFMediaType> type;
    check_hresult(MFCreateMediaType(type.put()));
    check_hresult(type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video));
    check_hresult(type->SetGUID(MF_MT_SUBTYPE, subtype));
    check_hresult(MFSetAttributeSize(type.get(), MF_MT_FRAME_SIZE, width, height));
    check_hresult(MFSetAttributeRatio(type.get(), MF_MT_FRAME_RATE, fps, 1));
    check_hresult(MFSetAttributeRatio(type.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1));
    check_hresult(type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));
    check_hresult(type->SetUINT32(MF_MT_VIDEO_PRIMARIES, hdr ? MFVideoPrimaries_BT2020 : MFVideoPrimaries_BT709));
    check_hresult(type->SetUINT32(MF_MT_TRANSFER_FUNCTION, hdr ? MFVideoTransFunc_2084 : MFVideoTransFunc_709));
    check_hresult(type->SetUINT32(MF_MT_YUV_MATRIX, hdr ? MFVideoTransferMatrix_BT2020_10 : MFVideoTransferMatrix_BT709));
    check_hresult(type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235));
    return type;
}

struct MediaFoundation {
    MediaFoundation() { check_hresult(MFStartup(MF_VERSION, MFSTARTUP_LITE)); }
    ~MediaFoundation() { MFShutdown(); }
};

struct EncoderList {
    IMFActivate** data = nullptr;
    UINT32 count = 0;
    ~EncoderList() {
        for (UINT32 index = 0; index < count; ++index) data[index]->Release();
        CoTaskMemFree(data);
    }
};

struct LockedBuffer {
    explicit LockedBuffer(IMFMediaBuffer* buffer) : buffer(buffer) {
        check_hresult(buffer->Lock(&bytes, nullptr, &length));
    }
    ~LockedBuffer() { buffer->Unlock(); }
    IMFMediaBuffer* buffer;
    BYTE* bytes = nullptr;
    DWORD length = 0;
};

void setFlag(ICodecAPI* codec, REFGUID key) {
    if (!codec) return;
    VARIANT value{};
    value.vt = VT_BOOL;
    value.boolVal = VARIANT_TRUE;
    codec->SetValue(&key, &value);
}

void setNumber(ICodecAPI* codec, REFGUID key, ULONG number) {
    if (!codec) return;
    VARIANT value{};
    value.vt = VT_UI4;
    value.ulVal = number;
    codec->SetValue(&key, &value);
}
}

struct HdrEncoder::State {
    MediaFoundation media;
    com_ptr<IMFDXGIDeviceManager> manager;
    com_ptr<IMFVideoSampleAllocatorEx> allocator;
    EncoderPlanes planes;
    com_ptr<IMFActivate> activation;
    com_ptr<IMFTransform> transform;
    com_ptr<IMFMediaEventGenerator> events;
    com_ptr<ICodecAPI> codec;
    const unsigned lumaSamples;
    const unsigned fps;
    unsigned inputCredits = 0;
    unsigned outputCredits = 0;
    unsigned submitted = 0;

    State(unsigned width, unsigned height, unsigned fps, unsigned bitrate,
          ID3D11Device* device = nullptr, unsigned sourceWidth = 0, unsigned sourceHeight = 0, bool hdr = true)
        : lumaSamples(width * height), fps(fps) {
        const auto format = hdr ? MFVideoFormat_HEVC : MFVideoFormat_H264;
        const MFT_REGISTER_TYPE_INFO outputType{MFMediaType_Video, format};
        EncoderList list;
        const UINT flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER;
        auto output = videoType(format, width, height, fps, hdr);
        const UINT profile = hdr ? UINT(eAVEncH265VProfile_Main_420_10) : UINT(eAVEncH264VProfile_High);
        check_hresult(output->SetUINT32(MF_MT_MPEG2_PROFILE, profile));
        check_hresult(output->SetUINT32(MF_MT_AVG_BITRATE, bitrate));
        auto input = videoType(hdr ? MFVideoFormat_P010 : MFVideoFormat_NV12, width, height, fps, hdr);
        check_hresult(input->SetUINT32(MF_MT_DEFAULT_STRIDE, width * (hdr ? 2 : 1)));
        check_hresult(input->SetUINT32(MF_MT_SAMPLE_SIZE, hdr ? lumaSamples * 3 : lumaSamples * 3 / 2));
        if (device) {
            com_ptr<IDXGIAdapter> adapter;
            com_ptr<IDXGIDevice> dxgi;
            check_hresult(device->QueryInterface(__uuidof(IDXGIDevice), dxgi.put_void()));
            check_hresult(dxgi->GetAdapter(adapter.put()));
            DXGI_ADAPTER_DESC desc{};
            check_hresult(adapter->GetDesc(&desc));
            com_ptr<IMFAttributes> filter;
            check_hresult(MFCreateAttributes(filter.put(), 1));
            check_hresult(filter->SetBlob(MFT_ENUM_ADAPTER_LUID, reinterpret_cast<BYTE*>(&desc.AdapterLuid), sizeof(LUID)));
            check_hresult(MFTEnum2(MFT_CATEGORY_VIDEO_ENCODER, flags, nullptr, &outputType, filter.get(), &list.data, &list.count));
            UINT token = 0;
            check_hresult(MFCreateDXGIDeviceManager(&token, manager.put()));
            check_hresult(manager->ResetDevice(device, token));
            com_ptr<ID3D11Multithread> guard;
            check_hresult(device->QueryInterface(__uuidof(ID3D11Multithread), guard.put_void()));
            guard->SetMultithreadProtected(TRUE);
            planes.initialize(device, sourceWidth, sourceHeight, width, height, hdr);
            check_hresult(MFCreateVideoSampleAllocatorEx(__uuidof(IMFVideoSampleAllocatorEx), allocator.put_void()));
            check_hresult(allocator->SetDirectXManager(manager.get()));
            check_hresult(allocator->InitializeSampleAllocatorEx(2, 6, nullptr, input.get()));
        } else {
            check_hresult(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, nullptr, &outputType, &list.data, &list.count));
        }
        for (UINT32 index = 0; index < list.count; ++index) {
            auto* candidate = list.data[index];
            try {
                com_ptr<IMFTransform> encoder;
                check_hresult(candidate->ActivateObject(__uuidof(IMFTransform), encoder.put_void()));
                com_ptr<IMFAttributes> attributes;
                check_hresult(encoder->GetAttributes(attributes.put()));
                UINT32 asynchronous = 0;
                attributes->GetUINT32(MF_TRANSFORM_ASYNC, &asynchronous);
                if (asynchronous) check_hresult(attributes->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE));
                attributes->SetUINT32(MF_LOW_LATENCY, TRUE);
                if (manager) {
                    check_hresult(encoder->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER,
                        reinterpret_cast<ULONG_PTR>(manager.get())));
                }
                auto tuning = encoder.try_as<ICodecAPI>();
                setFlag(tuning.get(), CODECAPI_AVLowLatencyMode);
                setNumber(tuning.get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
                setNumber(tuning.get(), CODECAPI_AVEncMPVGOPSize, fps);
                check_hresult(encoder->SetOutputType(0, output.get(), 0));
                check_hresult(encoder->SetInputType(0, input.get(), 0));
                auto queue = asynchronous ? encoder.as<IMFMediaEventGenerator>() : nullptr;
                check_hresult(encoder->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0));
                check_hresult(encoder->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0));
                activation.copy_from(candidate);
                codec = std::move(tuning);
                events = std::move(queue);
                transform = std::move(encoder);
                return;
            } catch (const winrt::hresult_error&) {
                candidate->ShutdownObject();
            }
        }
        winrt::throw_hresult(MF_E_TOPO_CODEC_NOT_FOUND);
    }

    ~State() {
        transform->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        activation->ShutdownObject();
    }

    bool send(IMFSample* sample, int64_t timestampUs, bool requestKeyframe) {
        check_hresult(sample->SetSampleTime(timestampUs * 10));
        check_hresult(sample->SetSampleDuration(10000000LL / fps));
        if (requestKeyframe) setFlag(codec.get(), CODECAPI_AVEncVideoForceKeyFrame);
        const auto result = transform->ProcessInput(0, sample, 0);
        if (result == MF_E_NOTACCEPTING && !events) return false;
        check_hresult(result);
        if (events) --inputCredits;
        ++submitted;
        return true;
    }

    void pollEvents() {
        if (!events) return;
        for (;;) {
            com_ptr<IMFMediaEvent> event;
            const auto hr = events->GetEvent(MF_EVENT_FLAG_NO_WAIT, event.put());
            if (hr == MF_E_NO_EVENTS_AVAILABLE) return;
            check_hresult(hr);
            HRESULT status = S_OK;
            check_hresult(event->GetStatus(&status));
            check_hresult(status);
            MediaEventType type = MEUnknown;
            check_hresult(event->GetType(&type));
            if (type == METransformNeedInput) ++inputCredits;
            else if (type == METransformHaveOutput) ++outputCredits;
        }
    }
};

HdrEncoder::HdrEncoder(unsigned width, unsigned height, unsigned fps, unsigned bitrate) {
    if (width < 2 || height < 2 || width > 3840 || height > 3840 || width % 2 || height % 2 ||
        fps < 1 || fps > 144 || bitrate < 500000 || bitrate > 80000000) {
        winrt::throw_hresult(E_INVALIDARG);
    }
    state_ = std::make_unique<State>(width, height, fps, bitrate);
}

HdrEncoder::HdrEncoder(ID3D11Device* device, unsigned sourceWidth, unsigned sourceHeight,
                       unsigned width, unsigned height, unsigned fps, unsigned bitrate, bool hdr)
    : state_(std::make_unique<State>(width, height, fps, bitrate, device, sourceWidth, sourceHeight, hdr)) {}

HdrEncoder::~HdrEncoder() = default;

bool HdrEncoder::pending() const {
    return state_->submitted > 0;
}

bool HdrEncoder::submit(const std::vector<uint8_t>& pixels, int64_t timestampUs, bool requestKeyframe) {
    auto& state = *state_;
    const auto luma = state.lumaSamples;
    if (pixels.size() != luma * 3 || timestampUs < 0 || timestampUs > INT64_MAX / 10)
        winrt::throw_hresult(E_INVALIDARG);
    state.pollEvents();
    if (state.submitted >= 4 || (state.events && !state.inputCredits)) return false;
    com_ptr<IMFMediaBuffer> buffer;
    check_hresult(MFCreateMemoryBuffer(luma * 3, buffer.put()));
    {
        LockedBuffer locked(buffer.get());
        const auto source = [&pixels](unsigned index) {
            uint16_t value = 0;
            std::memcpy(&value, pixels.data() + index * sizeof(value), sizeof(value));
            return static_cast<uint16_t>(value << 6);
        };
        auto* p010 = reinterpret_cast<uint16_t*>(locked.bytes);
        for (unsigned index = 0; index < luma; ++index) p010[index] = source(index);
        for (unsigned index = 0; index < luma / 4; ++index) {
            p010[luma + 2 * index] = source(luma + index);
            p010[luma + 2 * index + 1] = source(luma + luma / 4 + index);
        }
    }
    check_hresult(buffer->SetCurrentLength(luma * 3));
    com_ptr<IMFSample> sample;
    check_hresult(MFCreateSample(sample.put()));
    check_hresult(sample->AddBuffer(buffer.get()));
    return state.send(sample.get(), timestampUs, requestKeyframe);
}

bool HdrEncoder::submitTexture(ID3D11DeviceContext* context, ID3D11Texture2D* source,
                               int64_t timestampUs, bool requestKeyframe) {
    auto& state = *state_;
    if (source) state.planes.convert(context, source);
    state.pollEvents();
    if (state.submitted >= 4 || (state.events && !state.inputCredits)) return false;
    com_ptr<IMFSample> sample;
    const auto available = state.allocator->AllocateSample(sample.put());
    if (available == MF_E_SAMPLEALLOCATOR_EMPTY) return false;
    check_hresult(available);
    com_ptr<IMFMediaBuffer> buffer;
    check_hresult(sample->GetBufferByIndex(0, buffer.put()));
    auto dxgi = buffer.as<IMFDXGIBuffer>();
    com_ptr<ID3D11Texture2D> surface;
    UINT subresource = 0;
    check_hresult(dxgi->GetResource(__uuidof(ID3D11Texture2D), surface.put_void()));
    check_hresult(dxgi->GetSubresourceIndex(&subresource));
    context->CopySubresourceRegion(surface.get(), subresource, 0, 0, 0, state.planes.texture(), 0, nullptr);
    return state.send(sample.get(), timestampUs, requestKeyframe);
}

HdrAccessUnit HdrEncoder::read() {
    auto& state = *state_;
    state.pollEvents();
    if (state.events && !state.outputCredits) return {};
    MFT_OUTPUT_STREAM_INFO info{};
    check_hresult(state.transform->GetOutputStreamInfo(0, &info));
    com_ptr<IMFSample> sample;
    if (!(info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES))) {
        com_ptr<IMFMediaBuffer> buffer;
        check_hresult(MFCreateAlignedMemoryBuffer(info.cbSize, info.cbAlignment ? info.cbAlignment - 1 : 0, buffer.put()));
        check_hresult(MFCreateSample(sample.put()));
        check_hresult(sample->AddBuffer(buffer.get()));
    }
    MFT_OUTPUT_DATA_BUFFER output{};
    output.pSample = sample.get();
    DWORD status = 0;
    const auto hr = state.transform->ProcessOutput(0, 1, &output, &status);
    if (output.pEvents) output.pEvents->Release();
    if (output.pSample != sample.get()) sample.attach(output.pSample);
    if (state.events) --state.outputCredits;
    if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return {};
    check_hresult(hr);
    if (!sample) return {};
    if (state.submitted) --state.submitted;
    LONGLONG time = 0;
    check_hresult(sample->GetSampleTime(&time));
    com_ptr<IMFMediaBuffer> buffer;
    check_hresult(sample->ConvertToContiguousBuffer(buffer.put()));
    LockedBuffer locked(buffer.get());
    return {time / 10, {locked.bytes, locked.bytes + locked.length}};
}
