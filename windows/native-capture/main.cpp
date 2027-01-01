#include <Windows.h>
#include <mmsystem.h>
#include <TlHelp32.h>
#include <d3d11_4.h>
#include <dxgi1_2.h>
#include <dxgi1_6.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <winrt/Windows.Graphics.DirectX.h>

#include "frame-pacer.h"
#include "hdr-encoder.h"
#include "nv-encoder.h"
#include "hdr-to-sdr.h"
#include "yuv-readback.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <fcntl.h>
#include <io.h>
#include <deque>
#include <functional>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <system_error>
#include <thread>
#include <unordered_set>
#include <vector>

namespace {
using namespace winrt;
using namespace winrt::Windows::Graphics;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;
constexpr size_t FrameSlots = 3;
constexpr int64_t MaxJsInteger = 9'007'199'254'740'991;
constexpr DXGI_FORMAT TextureFormat = DXGI_FORMAT_B8G8R8A8_UNORM;
constexpr auto CursorInterval = std::chrono::nanoseconds(1'000'000'000 / 120);
constexpr auto IdleFrameInterval = std::chrono::milliseconds(500);

struct Options {
    DWORD parentId = 0;
    int monitorX = 0;
    int monitorY = 0;
    unsigned maxFps = 60;
    bool readback = false;
    bool hdrReadback = false;
    bool readbackOnHdr = false;
    bool waitForStart = false;
    bool standby = false;
    bool avc = false;
    unsigned hdrBitrate = 0;
    unsigned hdrHeight = 1080;
};

template <typename T>
bool parseNumber(std::string_view value, T& destination) {
    auto result = std::from_chars(value.data(), value.data() + value.size(), destination);
    return result.ec == std::errc{} && result.ptr == value.data() + value.size();
}

bool parseOptions(int argc, char** argv, Options& options) {
    unsigned supplied = 0;
    const bool deferredDesktop = argc == 11 && std::string_view(argv[9]) == "--readback-on-hdr";
    options.avc = argc >= 11 && std::string_view(argv[9]) == "--sdr-h264";
    const bool encoded = options.avc || (argc >= 11 && std::string_view(argv[9]) == "--hdr-hevc");
    const bool deferredHdr = argc == 14 && encoded &&
        std::string_view(argv[11]) == "--hdr-height";
    options.standby = deferredDesktop && std::string_view(argv[argc - 1]) == "--standby";
    if (options.standby || ((deferredDesktop || deferredHdr) && std::string_view(argv[argc - 1]) == "--wait-start")) {
        options.waitForStart = true;
        argc--;
    }
    if (argc == 13 && encoded && std::string_view(argv[11]) == "--hdr-height") {
        if (!parseNumber(argv[12], options.hdrHeight) ||
            (options.hdrHeight != 720 && options.hdrHeight != 1080 && options.hdrHeight != 1440 && options.hdrHeight != 2160)) return false;
        argc -= 2;
    }
    if (argc == 11 && encoded) {
        if (!parseNumber(argv[10], options.hdrBitrate) ||
            options.hdrBitrate < 500000 || options.hdrBitrate > 80000000) return false;
        options.readback = true;
        options.hdrReadback = !options.avc;
        argc -= 2;
    }
    if (argc == 10) {
        const std::string_view mode(argv[9]);
        if (mode != "--readback" && mode != "--hdr-readback" && mode != "--readback-on-hdr") return false;
        options.readbackOnHdr = mode == "--readback-on-hdr";
        options.readback = !options.readbackOnHdr;
        options.hdrReadback = mode == "--hdr-readback";
        argc--;
    }
    if (argc != 9) return false;
    for (int index = 1; index < argc; index += 2) {
        std::string_view flag(argv[index]);
        std::string_view value(argv[index + 1]);
        unsigned bit = 0;
        if (flag == "--parent" && parseNumber(value, options.parentId)) bit = 1;
        else if (flag == "--monitor-x" && parseNumber(value, options.monitorX)) bit = 2;
        else if (flag == "--monitor-y" && parseNumber(value, options.monitorY)) bit = 4;
        else if (flag == "--max-fps" && parseNumber(value, options.maxFps)) bit = 8;
        if (!bit || (supplied & bit)) return false;
        supplied |= bit;
    }
    return supplied == 15 && options.parentId != 0 && options.maxFps >= 1 && options.maxFps <= 144;
}

struct CaptureError {
    const char* code;
};

class Handle {
public:
    explicit Handle(HANDLE value = nullptr) : value_(value) {}
    ~Handle() { if (value_) CloseHandle(value_); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    HANDLE get() const { return value_; }
    HANDLE* put() { return &value_; }
private:
    HANDLE value_;
};

class GdiObject {
public:
    explicit GdiObject(HGDIOBJ value = nullptr) : value_(value) {}
    ~GdiObject() { if (value_) DeleteObject(value_); }
    GdiObject(const GdiObject&) = delete;
    GdiObject& operator=(const GdiObject&) = delete;
private:
    HGDIOBJ value_;
};

class ScreenDc {
public:
    ScreenDc() : dc_(GetDC(nullptr)) {}
    ~ScreenDc() { if (dc_) ReleaseDC(nullptr, dc_); }
    ScreenDc(const ScreenDc&) = delete;
    ScreenDc& operator=(const ScreenDc&) = delete;
    HDC get() const { return dc_; }
private:
    HDC dc_;
};

struct CursorBitmap {
    std::string id;
    int width = 0;
    int height = 0;
    int hotspotX = 0;
    int hotspotY = 0;
    std::vector<uint8_t> rgba;
};

std::string base64Encode(const std::vector<uint8_t>& bytes) {
    static constexpr char Alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((bytes.size() + 2) / 3) * 4);
    for (size_t i = 0; i < bytes.size(); i += 3) {
        const uint32_t b0 = bytes[i];
        const uint32_t b1 = i + 1 < bytes.size() ? bytes[i + 1] : 0;
        const uint32_t b2 = i + 2 < bytes.size() ? bytes[i + 2] : 0;
        const uint32_t triple = (b0 << 16) | (b1 << 8) | b2;
        out.push_back(Alphabet[(triple >> 18) & 0x3f]);
        out.push_back(Alphabet[(triple >> 12) & 0x3f]);
        out.push_back(i + 1 < bytes.size() ? Alphabet[(triple >> 6) & 0x3f] : '=');
        out.push_back(i + 2 < bytes.size() ? Alphabet[triple & 0x3f] : '=');
    }
    return out;
}

uint64_t hashCursorBitmap(int width, int height, int hotspotX, int hotspotY, const std::vector<uint8_t>& rgba) {
    uint64_t hash = 14695981039346656037ULL;
    const auto mix = [&hash](uint8_t byte) {
        hash ^= byte;
        hash *= 1099511628211ULL;
    };
    const std::array<int, 4> meta{width, height, hotspotX, hotspotY};
    for (int value : meta) {
        for (int shift = 0; shift < 32; shift += 8) mix(static_cast<uint8_t>((value >> shift) & 0xff));
    }
    for (uint8_t byte : rgba) mix(byte);
    return hash;
}

bool extractCursorBitmap(HCURSOR cursorHandle, CursorBitmap& out) {
    if (!cursorHandle) return false;
    ICONINFO info{};
    if (!GetIconInfo(cursorHandle, &info)) return false;
    GdiObject colorGuard(info.hbmColor);
    GdiObject maskGuard(info.hbmMask);
    if (!info.hbmMask) return false;

    BITMAP bmMask{};
    if (!GetObjectW(info.hbmMask, sizeof(bmMask), &bmMask) || bmMask.bmWidth <= 0 || bmMask.bmHeight <= 0) return false;
    ScreenDc dc;
    if (!dc.get()) return false;

    int srcW = 0;
    int srcH = 0;
    std::vector<uint8_t> rgba;
    if (info.hbmColor) {
        BITMAP bmColor{};
        if (!GetObjectW(info.hbmColor, sizeof(bmColor), &bmColor) ||
            bmColor.bmWidth <= 0 || bmColor.bmHeight <= 0 || bmColor.bmWidth > 256 || bmColor.bmHeight > 256) return false;
        srcW = bmColor.bmWidth;
        srcH = bmColor.bmHeight;
        BITMAPINFO bi{};
        bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bi.bmiHeader.biWidth = srcW;
        bi.bmiHeader.biHeight = -srcH;
        bi.bmiHeader.biPlanes = 1;
        bi.bmiHeader.biBitCount = 32;
        bi.bmiHeader.biCompression = BI_RGB;
        std::vector<uint8_t> bgra(static_cast<size_t>(srcW) * static_cast<size_t>(srcH) * 4);
        if (GetDIBits(dc.get(), info.hbmColor, 0, static_cast<UINT>(srcH), bgra.data(), &bi, DIB_RGB_COLORS) != srcH) return false;

        bool hasAlpha = false;
        const size_t pixelCount = static_cast<size_t>(srcW) * static_cast<size_t>(srcH);
        for (size_t i = 0; i < pixelCount; ++i) {
            if (bgra[i * 4 + 3] != 0) {
                hasAlpha = true;
                break;
            }
        }
        std::vector<uint8_t> maskBgra;
        if (!hasAlpha && bmMask.bmWidth == srcW && bmMask.bmHeight >= srcH) {
            maskBgra.resize(pixelCount * 4);
            if (GetDIBits(dc.get(), info.hbmMask, 0, static_cast<UINT>(srcH), maskBgra.data(), &bi, DIB_RGB_COLORS) != srcH) {
                maskBgra.clear();
            }
        }
        rgba.resize(pixelCount * 4);
        for (size_t i = 0; i < pixelCount; ++i) {
            uint8_t b = bgra[i * 4];
            uint8_t g = bgra[i * 4 + 1];
            uint8_t r = bgra[i * 4 + 2];
            uint8_t a = bgra[i * 4 + 3];
            if (!hasAlpha && !maskBgra.empty()) {
                const bool masked = maskBgra[i * 4] != 0;
                if (!masked) a = 255;
                else if ((r | g | b) != 0) a = 255;
                else r = g = b = a = 0;
            }
            rgba[i * 4] = r;
            rgba[i * 4 + 1] = g;
            rgba[i * 4 + 2] = b;
            rgba[i * 4 + 3] = a;
        }
    } else {
        if (bmMask.bmWidth > 256 || bmMask.bmHeight < 2 || bmMask.bmHeight > 512 || (bmMask.bmHeight % 2) != 0) return false;
        srcW = bmMask.bmWidth;
        srcH = bmMask.bmHeight / 2;
        BITMAPINFO bi{};
        bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        bi.bmiHeader.biWidth = srcW;
        bi.bmiHeader.biHeight = -bmMask.bmHeight;
        bi.bmiHeader.biPlanes = 1;
        bi.bmiHeader.biBitCount = 32;
        bi.bmiHeader.biCompression = BI_RGB;
        std::vector<uint8_t> maskBgra(static_cast<size_t>(srcW) * static_cast<size_t>(bmMask.bmHeight) * 4);
        if (GetDIBits(dc.get(), info.hbmMask, 0, static_cast<UINT>(bmMask.bmHeight), maskBgra.data(), &bi, DIB_RGB_COLORS) != bmMask.bmHeight) {
            return false;
        }
        rgba.resize(static_cast<size_t>(srcW) * static_cast<size_t>(srcH) * 4);
        for (int y = 0; y < srcH; ++y) {
            for (int x = 0; x < srcW; ++x) {
                const size_t dstIdx = (static_cast<size_t>(y) * static_cast<size_t>(srcW) + static_cast<size_t>(x)) * 4;
                const size_t xorIdx = (static_cast<size_t>(y + srcH) * static_cast<size_t>(srcW) + static_cast<size_t>(x)) * 4;
                const bool andBit = maskBgra[dstIdx] != 0;
                const bool xorBit = maskBgra[xorIdx] != 0;
                if (!andBit && !xorBit) {
                    rgba[dstIdx] = 0; rgba[dstIdx + 1] = 0; rgba[dstIdx + 2] = 0; rgba[dstIdx + 3] = 255;
                } else if (!andBit && xorBit) {
                    rgba[dstIdx] = 255; rgba[dstIdx + 1] = 255; rgba[dstIdx + 2] = 255; rgba[dstIdx + 3] = 255;
                } else if (andBit && xorBit) {
                    rgba[dstIdx] = 16; rgba[dstIdx + 1] = 16; rgba[dstIdx + 2] = 16; rgba[dstIdx + 3] = 230;
                }
            }
        }
    }

    int dstW = srcW;
    int dstH = srcH;
    std::vector<uint8_t> finalRgba;
    if (srcW > 64 || srcH > 64) {
        const double scale = std::min(64.0 / static_cast<double>(srcW), 64.0 / static_cast<double>(srcH));
        dstW = std::clamp(static_cast<int>(std::lround(srcW * scale)), 1, 64);
        dstH = std::clamp(static_cast<int>(std::lround(srcH * scale)), 1, 64);
        finalRgba.resize(static_cast<size_t>(dstW) * static_cast<size_t>(dstH) * 4);
        for (int dy = 0; dy < dstH; ++dy) {
            const int y0 = (dy * srcH) / dstH;
            const int y1 = std::max(y0 + 1, ((dy + 1) * srcH) / dstH);
            for (int dx = 0; dx < dstW; ++dx) {
                const int x0 = (dx * srcW) / dstW;
                const int x1 = std::max(x0 + 1, ((dx + 1) * srcW) / dstW);
                double sumR = 0.0, sumG = 0.0, sumB = 0.0, sumA = 0.0;
                int count = 0;
                for (int sy = y0; sy < y1; ++sy) {
                    for (int sx = x0; sx < x1; ++sx) {
                        const size_t si = (static_cast<size_t>(sy) * static_cast<size_t>(srcW) + static_cast<size_t>(sx)) * 4;
                        const double a = rgba[si + 3] / 255.0;
                        sumR += rgba[si] * a;
                        sumG += rgba[si + 1] * a;
                        sumB += rgba[si + 2] * a;
                        sumA += a;
                        ++count;
                    }
                }
                const size_t di = (static_cast<size_t>(dy) * static_cast<size_t>(dstW) + static_cast<size_t>(dx)) * 4;
                if (count > 0 && sumA > 0.001) {
                    finalRgba[di] = static_cast<uint8_t>(std::clamp(std::lround(sumR / sumA), 0L, 255L));
                    finalRgba[di + 1] = static_cast<uint8_t>(std::clamp(std::lround(sumG / sumA), 0L, 255L));
                    finalRgba[di + 2] = static_cast<uint8_t>(std::clamp(std::lround(sumB / sumA), 0L, 255L));
                    finalRgba[di + 3] = static_cast<uint8_t>(std::clamp(std::lround((sumA / count) * 255.0), 0L, 255L));
                }
            }
        }
    } else {
        finalRgba = std::move(rgba);
    }

    bool anyOpaque = false;
    for (size_t i = 3; i < finalRgba.size(); i += 4) {
        if (finalRgba[i] > 0) {
            anyOpaque = true;
            break;
        }
    }
    if (!anyOpaque) return false;

    const int hotspotX = std::clamp(static_cast<int>(std::lround(static_cast<double>(info.xHotspot) * dstW / srcW)), 0, dstW - 1);
    const int hotspotY = std::clamp(static_cast<int>(std::lround(static_cast<double>(info.yHotspot) * dstH / srcH)), 0, dstH - 1);
    char idHex[17]{};
    snprintf(idHex, sizeof(idHex), "%016llx",
             static_cast<unsigned long long>(hashCursorBitmap(dstW, dstH, hotspotX, hotspotY, finalRgba)));
    out.id.assign(idHex, 16);
    out.width = dstW;
    out.height = dstH;
    out.hotspotX = hotspotX;
    out.hotspotY = hotspotY;
    out.rgba = std::move(finalRgba);
    return true;
}

struct Slot {
    com_ptr<ID3D11Texture2D> texture;
    com_ptr<ID3D11RenderTargetView> sdrTarget;
    HANDLE parentHandle = nullptr;
    int64_t sequence = 0;
};

struct CaptureEvents {
    Handle stop{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    Handle frame{CreateEventW(nullptr, FALSE, FALSE, nullptr)};
    std::atomic<bool> itemClosed{false};
};

class TimerResolution {
public:
    TimerResolution() : active_(timeBeginPeriod(1) == TIMERR_NOERROR) {}
    ~TimerResolution() { if (active_) timeEndPeriod(1); }
private:
    bool active_;
};

class MonitorCapture {
public:
    explicit MonitorCapture(const Options& options) : options_(options), maxFps_(options.maxFps) {
        const DWORD parentId = getParentProcessId();
        if (parentId == 0 || parentId != options_.parentId) throw CaptureError{"invalid-parent"};
        *parent_.put() = OpenProcess(PROCESS_DUP_HANDLE | SYNCHRONIZE, FALSE, parentId);
        if (!parent_.get()) throw CaptureError{"parent-open"};
        if (!stopEvent() || !events_->frame.get() || !gpuDone_.get() || !updateEvent_.get()) throw CaptureError{"event-create"};
    }

    void closeSource() {
        try { if (pool_ && frameSubscribed_) pool_.FrameArrived(frameToken_); } catch (...) {}
        try { if (item_ && closeSubscribed_) item_.Closed(closeToken_); } catch (...) {}
        try { if (session_) session_.Close(); } catch (...) {}
        try { if (pool_) pool_.Close(); } catch (...) {}
        frameSubscribed_ = closeSubscribed_ = false;
        session_ = nullptr;
        pool_ = nullptr;
        item_ = nullptr;
    }

    ~MonitorCapture() {
        closeSource();
        for (auto& slot : slots_) {
            if (slot.parentHandle) {
                Handle duplicate;
                DuplicateHandle(parent_.get(), slot.parentHandle, GetCurrentProcess(), duplicate.put(), 0, FALSE,
                                DUPLICATE_SAME_ACCESS | DUPLICATE_CLOSE_SOURCE);
            }
        }
    }

    void run() {
        setup();
        if (options_.waitForStart) {
            // Prepare the GPU during negotiation, but capture only after route validation.
            std::array<HANDLE, 3> signals{stopEvent(), parent_.get(), start_.get()};
            if (!options_.hdrBitrate && !emit("{\"type\":\"prepared\"}\n")) return;
            const DWORD timeout = options_.standby ? INFINITE : (options_.hdrBitrate ? 32000 : 60000);
            if (!start_.get() || WaitForMultipleObjects(3, signals.data(), FALSE, timeout) != WAIT_OBJECT_0 + 2) return;
            {
                // Topology and SDR/HDR mode may have changed while the controller was idle.
                bool hdr = false;
                unsigned bits = 0;
                MONITORINFO current{};
                current.cbSize = sizeof(current);
                if (MonitorFromPoint({options_.monitorX, options_.monitorY}, MONITOR_DEFAULTTONULL) != monitor_ ||
                    !GetMonitorInfoW(monitor_, &current) || !EqualRect(&current.rcMonitor, &bounds_)) {
                    throw CaptureError{"display-changed"};
                }
                findMonitorAdapter(monitor_, hdr, bits);
                if (hdr != hdrDisplay_ || bits != bitsPerColor_) throw CaptureError{"display-changed"};
            }
        }
        TimerResolution timerResolution;
        if (!startDuplication()) session_.StartCapture();
        char ready[256]{};
        snprintf(ready, sizeof(ready),
                 "{\"type\":\"ready\",\"x\":%ld,\"y\":%ld,\"width\":%d,\"height\":%d,\"hdrDisplay\":%s,\"bitsPerColor\":%u,\"hdrWidth\":%d,\"hdrHeight\":%d,\"readback\":%s,\"dxgi\":%s,\"nvenc\":%s,\"mftTexture\":%s}\n",
                 bounds_.left, bounds_.top, size_.Width, size_.Height,
                 hdrDisplay_ ? "true" : "false", bitsPerColor_, hdrSize_.Width, hdrSize_.Height, readbackEnabled_ ? "true" : "false",
                 duplication_ ? "true" : "false", nvEncoder_ ? "true" : "false", textureEncoder_ ? "true" : "false");
        if (!emit(ready)) return;
        // Native video uses the independent cursor channel of the main track.
        if (options_.hdrBitrate) {
            runFrames();
            return;
        }
        std::thread cursor([this]() { runCursor(); });
        try {
            runFrames();
        } catch (...) {
            stop();
            cursor.join();
            throw;
        }
        stop();
        cursor.join();
        if (events_->itemClosed) throw CaptureError{"capture-closed"};
    }

    struct VideoUpdate {
        int x, y;
        unsigned height, fps, bitrate;
        uint64_t revision;
    };

    void updateVideo(const VideoUpdate& value) {
        if (value.height != 720 && value.height != 1080 && value.height != 1440 && value.height != 2160) return;
        if (!value.fps || value.fps > 144 || value.bitrate < 500000 || value.bitrate > 80000000) return;
        std::lock_guard<std::mutex> lock(updateLock_);
        pendingUpdate_ = value;
        SetEvent(updateEvent_.get());
    }

    // Preparation creates an item only. The host must commit the exact monitor
    // before a WGC session is started, even on a previously visited display.
    static GraphicsCaptureItem createItem(HMONITOR monitor) {
        GraphicsCaptureItem item{nullptr};
        auto factory = get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        check_hresult(factory->CreateForMonitor(monitor, guid_of<GraphicsCaptureItem>(), put_abi(item)));
        return item;
    }

    void prepareDisplay(int x, int y) {
        if (!options_.readback) return;
        std::lock_guard<std::mutex> lock(updateLock_);
        preparePoint_ = POINT{x, y};
        SetEvent(updateEvent_.get());
    }

    void prepareItem(POINT point) {
        const auto monitor = MonitorFromPoint(point, MONITOR_DEFAULTTONULL);
        if (!monitor || monitor == monitor_ || monitor == previousMonitor_ || monitor == preparingMonitor_) return;
        if (preparing_.valid() && preparing_.wait_for(std::chrono::milliseconds(0)) != std::future_status::ready) return;
        preparingMonitor_ = monitor;
        preparing_ = std::async(std::launch::async, [monitor] {
            init_apartment(apartment_type::multi_threaded);
            GraphicsCaptureItem result{nullptr};
            try { result = createItem(monitor); } catch (const hresult_error&) {}
            uninit_apartment();
            return result;
        });
    }

    void applyVideoUpdate() {
        std::optional<VideoUpdate> update;
        std::optional<POINT> prepare;
        {
            std::lock_guard<std::mutex> lock(updateLock_);
            update.swap(pendingUpdate_);
            prepare.swap(preparePoint_);
        }
        if (!nvEncoder_) return;
        if (prepare && !update) prepareItem(*prepare);
        if (!update) return;
        const auto& v = *update;
        const bool switched = options_.monitorX != v.x || options_.monitorY != v.y;
        const bool changed = switched || options_.hdrHeight != v.height || options_.maxFps != v.fps;
        options_.monitorX = v.x;
        options_.monitorY = v.y;
        options_.hdrHeight = v.height;
        options_.maxFps = v.fps;
        currentBitrate_ = v.bitrate;
        setFrameRate(v.fps);
        if (switched) {
            auto lastItem = item_;
            const auto lastMonitor = monitor_;
            closeSource();
            hdrToSdr_ = HdrToSdr{};
            toneMappedView_ = nullptr;
            toneMapped_ = nullptr;
            haveEncoderSource_ = false;
            framePacer_ = {};
            setup();
            previousItem_ = std::move(lastItem);
            previousMonitor_ = lastMonitor;
            session_.StartCapture();
        } else {
            hdrSize_ = encodedSize(v.height);
            configureNvEncoder();
        }
        if (changed || revision_ != v.revision) requestKeyframe();
        revision_ = v.revision;
    }

    void runFrames() {
        // A static desktop may produce a single frame before the sender is attached.
        auto wgcDeadline = std::chrono::steady_clock::time_point{};
        const auto start = std::chrono::steady_clock::now();
        const auto startupUntil = start + std::chrono::milliseconds(650);
        std::array<HANDLE, 4> events{stopEvent(), parent_.get(), updateEvent_.get(), events_->frame.get()};
        while (true) {
            // A prepared texture can arrive before WebRTC attaches the sender. Keep
            // feeding the latest desktop at stream cadence for the first few frames.
            const bool starting = options_.waitForStart && !readbackEnabled_ && sequence_ &&
                std::chrono::steady_clock::now() - start < std::chrono::milliseconds(250);
            const auto fps = std::min(60u, maxFps_.load(std::memory_order_relaxed));
            const auto cadence = std::chrono::microseconds(1'000'000 / fps);
            DWORD pollInterval = hdrEncoder_ && hdrEncoder_->pending() ? 3 : 50;
            if (duplication_) pollInterval = 0;
            else if (starting) pollInterval = std::min<DWORD>(50, (1000 + fps - 1) / fps);
            switch (WaitForMultipleObjects(static_cast<DWORD>(events.size()), events.data(), FALSE, pollInterval)) {
                case WAIT_OBJECT_0:
                case WAIT_OBJECT_0 + 1:
                    return;
                case WAIT_OBJECT_0 + 2:
                    applyVideoUpdate();
                    break;
                case WAIT_OBJECT_0 + 3:
                    if (!duplication_) {
                        const auto previous = sequence_;
                        publishLatestFrame();
                        if (wgcDeadline != std::chrono::steady_clock::time_point{} && sequence_ != previous) {
                            wgcDeadline = {};
                            if (!emit("{\"type\":\"wgc-active\"}\n")) return;
                        }
                    }
                    break;
                case WAIT_TIMEOUT:
                    break;
                default:
                    check_hresult(HRESULT_FROM_WIN32(GetLastError()));
                    throw CaptureError{"wait"};
            }
            if (duplication_ && (!preferDuplication_.load() || !readDuplicate(starting))) {
                duplication_ = nullptr;
                session_.StartCapture();
                wgcDeadline = std::chrono::steady_clock::now() + std::chrono::seconds(1);
            }
            // Do not replay stale duplication frames while waiting for WGC.
            if (wgcDeadline != std::chrono::steady_clock::time_point{}) {
                if (std::chrono::steady_clock::now() >= wgcDeadline) throw CaptureError{"wgc-timeout"};
                continue;
            }
            if (hdrEncoder_ || nvEncoder_) {
                const auto now = std::chrono::steady_clock::now();
                if (now >= nextHdrCheck_) {
                    bool stillHdr = false;
                    unsigned bits = 0;
                    findMonitorAdapter(monitor_, stillHdr, bits);
                    if (stillHdr != hdrDisplay_) throw CaptureError{"display-changed"};
                    nextHdrCheck_ = now + std::chrono::seconds(1);
                }
                if (hdrEncoder_) publishHdrOutput();
            }
            const auto now = std::chrono::steady_clock::now();
            const auto idleInterval = !options_.hdrBitrate && options_.waitForStart && now < startupUntil
                ? std::chrono::milliseconds(50) : IdleFrameInterval;
            if (sequence_ > 0 && ((nvEncoder_ && haveEncoderSource_ && keyframeRequested_.load()) ||
                now - lastPublishedAt_ >= (starting ? cadence : idleInterval))) {
                publishIdleFrame();
            } else if (hdrEncoder_ && !sequence_ && haveEncoderSource_ &&
                now - lastHdrInputAt_ >= std::chrono::milliseconds(50)) {
                // The first WGC frame may arrive before the asynchronous MFT
                // grants an input credit. Reuse its converted surface on an idle screen.
                if (now - start > std::chrono::seconds(4)) throw CaptureError{"encoder-start-timeout"};
                publishIdleFrame();
            }
        }
    }

    void runCursor() {
        SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        auto next = std::chrono::steady_clock::now();
        try {
            while (true) {
                const auto delay = std::chrono::ceil<std::chrono::milliseconds>(next - std::chrono::steady_clock::now()).count();
                if (WaitForSingleObject(stopEvent(), delay > 0 ? static_cast<DWORD>(delay) : 0) != WAIT_TIMEOUT) return;
                publishCursor();
                next = std::max(next + CursorInterval, std::chrono::steady_clock::now());
            }
        } catch (...) {
            events_->itemClosed = true;
            stop();
        }
    }

    HANDLE stopEvent() const { return events_->stop.get(); }
    void stop() { SetEvent(stopEvent()); }

    void setFrameRate(unsigned fps) {
        if (fps >= 1 && fps <= 144) maxFps_.store(fps, std::memory_order_relaxed);
    }

    DWORD commandWaitMs() const {
        return options_.standby && WaitForSingleObject(start_.get(), 0) == WAIT_TIMEOUT ? 25 : 1;
    }

    void startCapture(bool dxgi) {
        preferDuplication_.store(dxgi);
        SetEvent(start_.get());
    }
    void useWindowCapture() { preferDuplication_.store(false); }
    SizeInt32 encodedSize(unsigned height) const {
        const auto landscape = size_.Width >= size_.Height;
        const auto shortSide = height;
        const auto longSide = shortSide * 16 / 9;
        const auto scale = std::max({1.0, static_cast<double>(size_.Width) / (landscape ? longSide : shortSide),
                           static_cast<double>(size_.Height) / (landscape ? shortSide : longSide)});
        return {static_cast<int>(size_.Width / scale) & ~1, static_cast<int>(size_.Height / scale) & ~1};
    }
    void requestKeyframe() {
        keyframeRequested_.store(true);
        SetEvent(updateEvent_.get());
    }

    void acknowledge(size_t slot, int64_t sequence) {
        if (options_.hdrBitrate && slot == 0 && sequence > 0) {
            // Ordered pipe acknowledgements release compressed units cumulatively.
            if (sequence <= encodedSent_.load() && sequence > encodedAck_.load()) {
                encodedAck_.store(sequence);
                if (keyframeRequested_.load()) SetEvent(updateEvent_.get());
            }
            return;
        }
        if (readbackEnabled_) {
            auto expected = sequence;
            if (slot == 0) pendingReadback_.compare_exchange_strong(expected, 0);
            return;
        }
        if (slot >= slots_.size() || sequence <= 0) return;
        std::lock_guard<std::mutex> lock(slotLock_);
        if (slots_[slot].sequence == sequence) slots_[slot].sequence = 0;
    }

private:
    static DWORD getParentProcessId();

    void configureNvEncoder() {
        if (nvEncoder_) {
            try {
                nvEncoder_->reconfigure(device_.get(), size_.Width, size_.Height, hdrSize_.Width,
                    hdrSize_.Height, options_.maxFps, currentBitrate_);
                return;
            } catch (const hresult_error&) {
                // Orientation changes can exceed the original NVENC session's bounds.
                nvEncoder_.reset();
            }
        }
        nvEncoder_ = std::make_unique<NvEncoder>(device_.get(), size_.Width, size_.Height,
            hdrSize_.Width, hdrSize_.Height, options_.maxFps, currentBitrate_, !options_.avc);
    }

    void setup() {
        if (!device_ && !GraphicsCaptureSession::IsSupported()) throw CaptureError{"wgc-unavailable"};
        HMONITOR monitor = MonitorFromPoint({options_.monitorX, options_.monitorY}, MONITOR_DEFAULTTONULL);
        if (!monitor) throw CaptureError{"monitor-not-found"};
        MONITORINFO monitorInfo{};
        monitorInfo.cbSize = sizeof(monitorInfo);
        check_bool(GetMonitorInfoW(monitor, &monitorInfo));
        bounds_ = monitorInfo.rcMonitor;
        monitor_ = monitor;
        if (!options_.hdrBitrate) initializeCursorShapes();
        if (previousMonitor_ == monitor) item_ = std::move(previousItem_);
        else if (preparingMonitor_ == monitor && preparing_.valid()) {
            preparingMonitor_ = nullptr;
            item_ = preparing_.get();
        }
        if (item_) {
            try {
                const auto cached = item_.Size();
                if (cached.Width != bounds_.right - bounds_.left || cached.Height != bounds_.bottom - bounds_.top)
                    item_ = nullptr;
            } catch (const hresult_error&) { item_ = nullptr; }
        }
        if (!item_) item_ = createItem(monitor);
        size_ = item_.Size();
        if (size_.Width <= 0 || size_.Height <= 0 || size_.Width > 8192 || size_.Height > 8192) {
            throw CaptureError{"unsupported-size"};
        }

        auto monitorAdapter = findMonitorAdapter(monitor, hdrDisplay_, bitsPerColor_);
        if (options_.hdrReadback && !hdrDisplay_) throw CaptureError{"source-sdr"};
        readbackEnabled_ = options_.readback || (options_.readbackOnHdr && hdrDisplay_ &&
            size_.Width % 2 == 0 && size_.Height % 2 == 0);
        if (!device_) {
            // Create the WGC D3D11 device on the default hardware adapter first so shared NT textures
            // match Electron's GPU on hybrid-GPU laptops even when capturing a monitor on the secondary GPU.
            HRESULT deviceResult = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
                                                     D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                                     nullptr, 0, D3D11_SDK_VERSION, device_.put(), nullptr, context_.put());
            if (FAILED(deviceResult)) {
                check_hresult(D3D11CreateDevice(monitorAdapter.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                                                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                                nullptr, 0, D3D11_SDK_VERSION, device_.put(), nullptr, context_.put()));
            }
            context4_ = context_.as<ID3D11DeviceContext4>();
            check_hresult(device_.as<ID3D11Device5>()->CreateFence(0, D3D11_FENCE_FLAG_NONE, __uuidof(ID3D11Fence), fence_.put_void()));
        }
        if (hdrDisplay_ && !options_.hdrReadback) {
            hdrToSdr_.initialize(device_.get(), static_cast<UINT>(size_.Width), static_cast<UINT>(size_.Height),
                                monitorSdrWhiteScale(monitor));
        }
        if (readbackEnabled_) {
            if (size_.Width % 2 || size_.Height % 2) throw CaptureError{"readback-size"};
            if (options_.hdrReadback || options_.avc) {
                hdrSize_ = encodedSize(options_.hdrHeight);
                if (hdrSize_.Width < 2 || hdrSize_.Height < 2) throw CaptureError{"readback-size"};
            }
            const auto output = (options_.hdrReadback || options_.avc) ? hdrSize_ : size_;
            if (options_.hdrBitrate) {
                try {
                    configureNvEncoder();
                } catch (const hresult_error&) {
                    try {
                        hdrEncoder_ = std::make_unique<HdrEncoder>(device_.get(), size_.Width, size_.Height,
                            output.Width, output.Height, options_.maxFps, currentBitrate_, !options_.avc);
                        textureEncoder_ = true;
                    } catch (const hresult_error&) {
                        if (options_.avc) throw CaptureError{"avc-unavailable"};
                    }
                }
            }
            if (!nvEncoder_ && !textureEncoder_) {
                readback_.initialize(device_.get(), size_.Width, size_.Height, output.Width, output.Height, options_.hdrReadback);
            }
            if (options_.hdrBitrate && !nvEncoder_ && !textureEncoder_) {
                try {
                    hdrEncoder_ = std::make_unique<HdrEncoder>(output.Width, output.Height, options_.maxFps, currentBitrate_);
                } catch (const hresult_error&) {
                    throw CaptureError{"hdr-encoder-unavailable"};
                }
            }
            if (hdrDisplay_ && !options_.hdrReadback) {
                D3D11_TEXTURE2D_DESC texture{};
                texture.Width = size_.Width;
                texture.Height = size_.Height;
                texture.MipLevels = texture.ArraySize = texture.SampleDesc.Count = 1;
                texture.Format = TextureFormat;
                texture.BindFlags = D3D11_BIND_RENDER_TARGET;
                check_hresult(device_->CreateTexture2D(&texture, nullptr, toneMapped_.put()));
                check_hresult(device_->CreateRenderTargetView(toneMapped_.get(), nullptr, toneMappedView_.put()));
            }
        } else for (auto& slot : slots_) initializeSlot(slot);

        com_ptr<::IInspectable> inspectable;
        check_hresult(CreateDirect3D11DeviceFromDXGIDevice(device_.as<IDXGIDevice>().get(), inspectable.put()));
        auto graphicsDevice = inspectable.as<IDirect3DDevice>();
        const auto format = hdrDisplay_ ? DirectXPixelFormat::R16G16B16A16Float : DirectXPixelFormat::B8G8R8A8UIntNormalized;
        pool_ = Direct3D11CaptureFramePool::CreateFreeThreaded(graphicsDevice, format, 2, size_);
        session_ = pool_.CreateCaptureSession(item_);
        if (options_.hdrBitrate) {
            if (auto frequency = session_.try_as<IGraphicsCaptureSession5>()) {
                try { frequency.MinUpdateInterval(std::chrono::milliseconds(0)); }
                catch (const hresult_error&) { /* Older drivers retain the compositor cadence. */ }
            }
        }
        auto cursorControl = session_.try_as<IGraphicsCaptureSession2>();
        if (!cursorControl) throw CaptureError{"cursorless-unavailable"};
        cursorControl.IsCursorCaptureEnabled(false);
        if (cursorControl.IsCursorCaptureEnabled()) throw CaptureError{"cursorless-unavailable"};
        frameToken_ = pool_.FrameArrived([events = events_](auto&&, auto&&) { SetEvent(events->frame.get()); });
        frameSubscribed_ = true;
        closeToken_ = item_.Closed([events = events_](auto&&, auto&&) {
            events->itemClosed = true;
            SetEvent(events->stop.get());
        });
        closeSubscribed_ = true;
    }

    void initializeCursorShapes() {
        struct Shape {
            LPCWSTR identifier;
            const char* name;
        };
        const std::array<Shape, 10> systemShapes{{
            {IDC_ARROW, "arrow"}, {IDC_IBEAM, "ibeam"}, {IDC_HAND, "hand"}, {IDC_WAIT, "wait"},
            {IDC_CROSS, "crosshair"}, {IDC_SIZENS, "size-ns"}, {IDC_SIZEWE, "size-ew"},
            {IDC_SIZENESW, "size-nesw"}, {IDC_SIZENWSE, "size-nwse"}, {IDC_NO, "forbidden"}
        }};
        for (size_t index = 0; index < systemShapes.size(); ++index) {
            const auto& shape = systemShapes[index];
            cursorShapes_[index] = {LoadCursorW(nullptr, shape.identifier), shape.name};
        }
        cursorShapes_.back() = {LoadCursorW(nullptr, IDC_SIZEALL), "move"};
    }

    void publishCursor() {
        // A stationary screen can produce no capture frames while the cursor still moves.
        MONITORINFO monitorInfo{};
        monitorInfo.cbSize = sizeof(monitorInfo);
        if (!GetMonitorInfoW(monitor_, &monitorInfo)) throw CaptureError{"display-removed"};
        const RECT& currentBounds = monitorInfo.rcMonitor;
        if (currentBounds.right - currentBounds.left != bounds_.right - bounds_.left ||
            currentBounds.bottom - currentBounds.top != bounds_.bottom - bounds_.top) {
            throw CaptureError{"display-resized"};
        }
        CURSORINFO cursor{};
        cursor.cbSize = sizeof(cursor);
        if (!GetCursorInfo(&cursor) || (cursor.flags & CURSOR_SHOWING) == 0 ||
            (cursor.flags & CURSOR_SUPPRESSED) != 0) {
            if (!emitCursor("{\"type\":\"cursor\",\"visible\":false}\n")) stop();
            return;
        }
        const char* shape = "arrow";
        for (const auto& known : cursorShapes_) {
            if (known.handle && known.handle == cursor.hCursor) {
                shape = known.name;
                break;
            }
        }
        // Always extract the actual Windows cursor bitmap (including customized/Ease-of-Access system cursors),
        // cached per handle and deduplicated by content hash, matching UU CursorShapeHelper.
        std::string_view bitmapId;
        if (cursor.hCursor == lastCustomHandle_ && !lastCustomId_.empty() && ++lastCustomPolls_ < 30) {
            bitmapId = lastCustomId_;
        } else {
            CursorBitmap bitmap;
            if (extractCursorBitmap(cursor.hCursor, bitmap)) {
                lastCustomHandle_ = cursor.hCursor;
                lastCustomId_ = bitmap.id;
                lastCustomPolls_ = 0;
                if (sentBitmapIds_.find(bitmap.id) == sentBitmapIds_.end()) {
                    if (sentBitmapOrder_.size() >= 32) {
                        sentBitmapIds_.erase(sentBitmapOrder_.front());
                        sentBitmapOrder_.pop_front();
                    }
                    sentBitmapIds_.insert(bitmap.id);
                    sentBitmapOrder_.push_back(bitmap.id);
                    const std::string encoded = base64Encode(bitmap.rgba);
                    std::string payload;
                    payload.reserve(160 + encoded.size());
                    char header[160]{};
                    snprintf(header, sizeof(header),
                             "{\"type\":\"cursor-bitmap\",\"id\":\"%s\",\"width\":%d,\"height\":%d,"
                             "\"hotspotX\":%d,\"hotspotY\":%d,\"rgba\":\"",
                             bitmap.id.c_str(), bitmap.width, bitmap.height, bitmap.hotspotX, bitmap.hotspotY);
                    payload.append(header);
                    payload.append(encoded);
                    payload.append("\"}\n");
                    if (!emitCursor(payload.c_str())) {
                        stop();
                        return;
                    }
                }
                bitmapId = lastCustomId_;
            } else {
                lastCustomHandle_ = nullptr;
                lastCustomId_.clear();
                lastCustomPolls_ = 0;
            }
        }
        if (!PtInRect(&currentBounds, cursor.ptScreenPos)) {
            char offscreen[200]{};
            if (!bitmapId.empty()) {
                snprintf(offscreen, sizeof(offscreen),
                         "{\"type\":\"cursor\",\"visible\":false,\"offScreen\":true,\"shape\":\"%s\",\"bitmapId\":\"%.*s\"}\n",
                         shape, static_cast<int>(bitmapId.size()), bitmapId.data());
            } else {
                snprintf(offscreen, sizeof(offscreen),
                         "{\"type\":\"cursor\",\"visible\":false,\"offScreen\":true,\"shape\":\"%s\"}\n",
                         shape);
            }
            if (!emitCursor(offscreen)) stop();
            return;
        }
        const LONG rangeX = std::max(1L, currentBounds.right - currentBounds.left - 1);
        const LONG rangeY = std::max(1L, currentBounds.bottom - currentBounds.top - 1);
        const double x = static_cast<double>(cursor.ptScreenPos.x - currentBounds.left) / rangeX;
        const double y = static_cast<double>(cursor.ptScreenPos.y - currentBounds.top) / rangeY;
        char message[200]{};
        if (!bitmapId.empty()) {
            snprintf(message, sizeof(message),
                     "{\"type\":\"cursor\",\"visible\":true,\"x\":%.7f,\"y\":%.7f,\"shape\":\"%s\",\"bitmapId\":\"%.*s\"}\n",
                     x, y, shape, static_cast<int>(bitmapId.size()), bitmapId.data());
        } else {
            snprintf(message, sizeof(message),
                     "{\"type\":\"cursor\",\"visible\":true,\"x\":%.7f,\"y\":%.7f,\"shape\":\"%s\"}\n",
                     x, y, shape);
        }
        if (!emitCursor(message)) stop();
    }

    static com_ptr<IDXGIAdapter1> findMonitorAdapter(HMONITOR monitor, bool& hdrDisplay, unsigned& bitsPerColor) {
        hdrDisplay = false;
        bitsPerColor = 8;
        com_ptr<IDXGIFactory1> factory;
        check_hresult(CreateDXGIFactory1(__uuidof(IDXGIFactory1), factory.put_void()));
        for (UINT adapterIndex = 0;; ++adapterIndex) {
            com_ptr<IDXGIAdapter1> adapter;
            auto adapterResult = factory->EnumAdapters1(adapterIndex, adapter.put());
            if (adapterResult == DXGI_ERROR_NOT_FOUND) break;
            check_hresult(adapterResult);
            for (UINT outputIndex = 0;; ++outputIndex) {
                com_ptr<IDXGIOutput> output;
                auto outputResult = adapter->EnumOutputs(outputIndex, output.put());
                if (outputResult == DXGI_ERROR_NOT_FOUND) break;
                check_hresult(outputResult);
                DXGI_OUTPUT_DESC description{};
                check_hresult(output->GetDesc(&description));
                if (description.Monitor == monitor) {
                    if (auto output6 = output.try_as<IDXGIOutput6>()) {
                        DXGI_OUTPUT_DESC1 desc1{};
                        if (SUCCEEDED(output6->GetDesc1(&desc1))) {
                            if (desc1.BitsPerColor >= 6 && desc1.BitsPerColor <= 16) bitsPerColor = desc1.BitsPerColor;
                            hdrDisplay = desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
                        }
                    }
                    return adapter;
                }
            }
        }
        throw CaptureError{"monitor-adapter"};
    }

    void initializeSlot(Slot& slot) {
        D3D11_TEXTURE2D_DESC description{};
        description.Width = static_cast<UINT>(size_.Width);
        description.Height = static_cast<UINT>(size_.Height);
        description.MipLevels = 1;
        description.ArraySize = 1;
        description.Format = TextureFormat;
        description.SampleDesc.Count = 1;
        description.Usage = D3D11_USAGE_DEFAULT;
        description.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
        // Electron's BGRA shared-image import uses a non-keyed NT handle.
        description.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED;
        check_hresult(device_->CreateTexture2D(&description, nullptr, slot.texture.put()));
        if (hdrDisplay_) {
            check_hresult(device_->CreateRenderTargetView(slot.texture.get(), nullptr, slot.sdrTarget.put()));
        }
        Handle local;
        check_hresult(slot.texture.as<IDXGIResource1>()->CreateSharedHandle(
            nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, local.put()));
        check_bool(DuplicateHandle(GetCurrentProcess(), local.get(), parent_.get(), &slot.parentHandle, 0, FALSE,
                                   DUPLICATE_SAME_ACCESS));
    }

    // DuplicateOutput starts acquiring desktop content. Only call it after the
    // authorized start command, and only on the adapter that owns our textures.
    bool startDuplication() {
        if (!preferDuplication_.load() || hdrDisplay_ || readbackEnabled_) return false;
        com_ptr<IDXGIAdapter> adapter;
        if (FAILED(device_.as<IDXGIDevice>()->GetAdapter(adapter.put()))) return false;
        for (UINT i = 0; ; ++i) {
            com_ptr<IDXGIOutput> output;
            if (FAILED(adapter->EnumOutputs(i, output.put()))) return false;
            DXGI_OUTPUT_DESC desc{};
            if (FAILED(output->GetDesc(&desc)) || desc.Monitor != monitor_) continue;
            if (desc.Rotation != DXGI_MODE_ROTATION_IDENTITY || !EqualRect(&desc.DesktopCoordinates, &bounds_)) return false;
            const auto source = output.try_as<IDXGIOutput1>();
            return source && SUCCEEDED(source->DuplicateOutput(device_.get(), duplication_.put()));
        }
    }

    bool readDuplicate(bool starting) {
        // Pace before acquiring so a change followed by a static desktop is not dropped.
        const auto fps = maxFps_.load(std::memory_order_relaxed);
        const auto interval = std::chrono::microseconds(1'000'000 / fps);
        const auto remaining = lastPublishedAt_ + interval - std::chrono::steady_clock::now();
        if (sequence_ && remaining > std::chrono::milliseconds(1)) {
            const auto delay = starting ? std::chrono::ceil<std::chrono::milliseconds>(remaining).count()
                                        : std::chrono::duration_cast<std::chrono::milliseconds>(remaining).count();
            if (WaitForSingleObject(stopEvent(), static_cast<DWORD>(delay)) != WAIT_TIMEOUT) return true;
        }
        DXGI_OUTDUPL_FRAME_INFO info{};
        com_ptr<IDXGIResource> resource;
        const auto result = duplication_->AcquireNextFrame(starting ? 1 : 25, &info, resource.put());
        if (result == DXGI_ERROR_WAIT_TIMEOUT) return sequence_ > 0;
        if (FAILED(result)) return false;
        // Keep the duplication frame owned until the GPU copy fence completes.
        struct FrameLease {
            IDXGIOutputDuplication* output;
            ~FrameLease() { output->ReleaseFrame(); }
        } lease{duplication_.get()};
        // The first notification can be pointer-only, before the initial desktop present.
        if (!info.LastPresentTime.QuadPart) return sequence_ > 0 || ++initialPointerEvents_ <= 2;
        auto texture = resource.try_as<ID3D11Texture2D>();
        if (!texture) return false;
        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        if (desc.Width != static_cast<UINT>(size_.Width) || desc.Height != static_cast<UINT>(size_.Height) ||
            desc.Format != TextureFormat) return false;
        const auto timestamp = clockUs();
        if (timestamp > lastTimestampUs_) publishFrame(texture.get(), timestamp, true);
        return true;
    }

    bool outputBusy() const {
        // At 144 Hz waiting for an ACK after each frame loses the next WGC
        // notification. Allow one unit in transit and one being encoded.
        if (options_.hdrBitrate) return sequence_ - encodedAck_.load() >= 2;
        return pendingReadback_.load() != 0;
    }

    void publishLatestFrame() {
        Direct3D11CaptureFrame latest{nullptr};
        // The WGC pool has two slots. Copy only the newest available frame without building a FIFO.
        for (size_t attempt = 0; attempt < 2; ++attempt) {
            auto next = pool_.TryGetNextFrame();
            if (!next) break;
            latest = std::move(next);
        }
        if (!latest) return;
        if (readbackEnabled_ && outputBusy()) return;
        auto size = latest.ContentSize();
        if (size.Width != size_.Width || size.Height != size_.Height) throw CaptureError{"display-resized"};
        const int64_t timestampUs = std::chrono::duration_cast<std::chrono::microseconds>(
            latest.SystemRelativeTime()).count();
        if (timestampUs <= lastTimestampUs_ || timestampUs > MaxJsInteger) return;
        const auto fps = maxFps_.load(std::memory_order_relaxed);
        if (!framePacer_.due(timestampUs, fps)) return;

        auto surface = latest.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
        com_ptr<ID3D11Texture2D> source;
        check_hresult(surface->GetInterface(__uuidof(ID3D11Texture2D), source.put_void()));
        D3D11_TEXTURE2D_DESC description{};
        source->GetDesc(&description);
        const DXGI_FORMAT expectedFormat = hdrDisplay_ ? HdrToSdr::InputFormat : TextureFormat;
        if (description.Width != static_cast<UINT>(size_.Width) || description.Height != static_cast<UINT>(size_.Height) ||
            description.Format != expectedFormat) throw CaptureError{"capture-format"};
        const bool published = readbackEnabled_ ? publishReadback(source.get(), timestampUs) :
            publishFrame(source.get(), timestampUs, true);
        if (published) framePacer_.published(timestampUs, fps);
    }

    static int64_t clockUs() {
        LARGE_INTEGER frequency{}, counter{};
        if (!QueryPerformanceFrequency(&frequency) || !QueryPerformanceCounter(&counter)) throw CaptureError{"capture-clock"};
        const auto seconds = counter.QuadPart / frequency.QuadPart;
        const auto remainder = counter.QuadPart % frequency.QuadPart;
        return seconds * 1'000'000 + remainder * 1'000'000 / frequency.QuadPart;
    }

    void publishIdleFrame() {
        const auto timestampUs = clockUs();
        if (timestampUs <= lastTimestampUs_ || timestampUs > MaxJsInteger) return;
        if (readbackEnabled_) publishReadback(nullptr, timestampUs);
        else publishFrame(slots_[lastSlot_].texture.get(), timestampUs, false);
    }

    bool publishReadback(ID3D11Texture2D* source, int64_t timestampUs) {
        if (outputBusy()) return false;
        if (source) {
            if (hdrDisplay_ && !options_.hdrReadback) {
                hdrToSdr_.convert(context_.get(), source, toneMappedView_.get());
                source = toneMapped_.get();
            }
            if (!nvEncoder_ && !textureEncoder_) readback_.copy(context_.get(), source);
        }
        if (nvEncoder_) {
            if (source) haveEncoderSource_ = true;
            if (!haveEncoderSource_) return false;
            auto bytes = nvEncoder_->encode(context_.get(), source, timestampUs, keyframeRequested_.exchange(false));
            publishEncoded({timestampUs, std::move(bytes)});
            return true;
        }
        if (hdrEncoder_) {
            if (source) haveEncoderSource_ = true;
            if (timestampUs <= lastHdrInputUs_) return false;
            const auto now = std::chrono::steady_clock::now();
            const bool hadPendingInput = hdrEncoder_->pending();
            if (hadPendingInput && now - lastHdrOutputAt_ >= std::chrono::seconds(2)) {
                throw CaptureError{"hdr-encoder-timeout"};
            }
            const auto keyframe = keyframeRequested_.exchange(false);
            const bool submitted = textureEncoder_ ? hdrEncoder_->submitTexture(context_.get(), source, timestampUs, keyframe) :
                hdrEncoder_->submit(readback_.pixels(), timestampUs, keyframe);
            if (!submitted) {
                if (keyframe) keyframeRequested_.store(true);
                return false;
            }
            if (!hadPendingInput) lastHdrOutputAt_ = now;
            lastHdrInputUs_ = timestampUs;
            lastHdrInputAt_ = now;
            return true;
        }
        if (++sequence_ > MaxJsInteger) throw CaptureError{"sequence-overflow"};
        pendingReadback_.store(sequence_);
        lastTimestampUs_ = timestampUs;
        lastPublishedAt_ = std::chrono::steady_clock::now();
        char message[176]{};
        snprintf(message, sizeof(message), "{\"type\":\"readback\",\"sequence\":%lld,\"timestampUs\":%lld}\n",
                 static_cast<long long>(sequence_), static_cast<long long>(timestampUs));
        const auto& pixels = readback_.pixels();
        if (emit(message, pixels.data(), pixels.size())) return true;
        stop();
        return false;
    }

    void publishHdrOutput() {
        if (!hdrEncoder_->pending() || outputBusy()) return;
        auto unit = hdrEncoder_->read();
        if (!unit.bytes.empty()) publishEncoded(std::move(unit));
    }

    void publishEncoded(HdrAccessUnit unit) {
        if (unit.timestampUs <= lastTimestampUs_ || unit.bytes.empty() || unit.bytes.size() > 4 * 1024 * 1024) {
            throw CaptureError{"hdr-encoder-output"};
        }
        if (++sequence_ > MaxJsInteger) throw CaptureError{"sequence-overflow"};
        encodedSent_.store(sequence_);
        lastTimestampUs_ = unit.timestampUs;
        lastHdrOutputAt_ = lastPublishedAt_ = std::chrono::steady_clock::now();
        char message[192]{};
        snprintf(message, sizeof(message),
                 "{\"type\":\"%s\",\"sequence\":%lld,\"timestampUs\":%lld,\"bytes\":%zu,\"revision\":%llu}\n",
                 options_.avc ? "h264" : "hevc", static_cast<long long>(sequence_), static_cast<long long>(unit.timestampUs), unit.bytes.size(),
                 static_cast<unsigned long long>(revision_));
        if (!emit(message, unit.bytes.data(), unit.bytes.size())) stop();
    }

    bool publishFrame(ID3D11Texture2D* source, int64_t timestampUs, bool fresh) {
        size_t index = slots_.size();
        {
            std::lock_guard<std::mutex> lock(slotLock_);
            for (size_t candidate = 0; candidate < slots_.size(); ++candidate) {
                if (candidate != lastSlot_ && slots_[candidate].sequence == 0) {
                    index = candidate;
                    slots_[index].sequence = ++sequence_;
                    break;
                }
            }
        }
        if (index == slots_.size()) return false;
        if (sequence_ > MaxJsInteger) throw CaptureError{"sequence-overflow"};
        auto& slot = slots_[index];
        if (fresh && hdrDisplay_) hdrToSdr_.convert(context_.get(), source, slot.sdrTarget.get());
        else context_->CopyResource(slot.texture.get(), source);
        const UINT64 fenceValue = static_cast<UINT64>(sequence_);
        check_hresult(context4_->Signal(fence_.get(), fenceValue));
        context_->Flush();
        check_hresult(fence_->SetEventOnCompletion(fenceValue, gpuDone_.get()));
        std::array<HANDLE, 3> completed{stopEvent(), parent_.get(), gpuDone_.get()};
        DWORD wait = WaitForMultipleObjects(static_cast<DWORD>(completed.size()), completed.data(), FALSE, 1000);
        if (wait == WAIT_OBJECT_0 || wait == WAIT_OBJECT_0 + 1) return false;
        if (wait != WAIT_OBJECT_0 + 2) throw CaptureError{"gpu-copy-timeout"};
        if (fence_->GetCompletedValue() == UINT64_MAX) throw CaptureError{"device-removed"};
        lastTimestampUs_ = timestampUs;
        lastPublishedAt_ = std::chrono::steady_clock::now();
        if (fresh) lastSlot_ = index;

        char message[256]{};
        snprintf(message, sizeof(message),
                 "{\"type\":\"frame\",\"slot\":%zu,\"sequence\":%lld,\"width\":%d,\"height\":%d,"
                 "\"timestampUs\":%lld,\"ntHandle\":\"%016llx\"}\n",
                 index, static_cast<long long>(sequence_), size_.Width, size_.Height,
                 static_cast<long long>(timestampUs),
                 static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(slot.parentHandle)));
        if (emit(message)) return true;
        stop();
        return false;
    }

    bool emitCursor(const char* message) const {
        if (!readbackEnabled_) return emit(message);
        // Do not wait for the video pipe to finish writing a full I420 frame.
        return fputs(message, stderr) >= 0 && fflush(stderr) == 0;
    }

    static bool emit(const char* message, const uint8_t* data = nullptr, size_t bytes = 0) {
        static std::mutex output;
        std::lock_guard<std::mutex> lock(output);
        return fputs(message, stdout) >= 0 && (!bytes || fwrite(data, 1, bytes, stdout) == bytes) && fflush(stdout) == 0;
    }

    Options options_;
    unsigned currentBitrate_ = options_.hdrBitrate;
    std::atomic<bool> readbackEnabled_{false};
    std::atomic<unsigned> maxFps_;
    FramePacer framePacer_;
    Handle parent_;
    std::shared_ptr<CaptureEvents> events_ = std::make_shared<CaptureEvents>();
    std::atomic<bool> preferDuplication_{false};
    com_ptr<IDXGIOutputDuplication> duplication_;
    unsigned initialPointerEvents_ = 0;
    Handle start_{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    Handle gpuDone_{CreateEventW(nullptr, FALSE, FALSE, nullptr)};
    std::array<Slot, FrameSlots> slots_;
    std::mutex slotLock_;
    std::atomic<int64_t> pendingReadback_{0};
    std::atomic<int64_t> encodedSent_{0}, encodedAck_{0};
    YuvReadback readback_;
    std::unique_ptr<NvEncoder> nvEncoder_;
    Handle updateEvent_{CreateEventW(nullptr, FALSE, FALSE, nullptr)};
    std::mutex updateLock_;
    std::optional<VideoUpdate> pendingUpdate_;
    std::optional<POINT> preparePoint_;
    std::future<GraphicsCaptureItem> preparing_;
    HMONITOR preparingMonitor_ = nullptr;
    HMONITOR previousMonitor_ = nullptr;
    GraphicsCaptureItem previousItem_{nullptr};
    uint64_t revision_ = 0;
    bool haveEncoderSource_ = false;
    bool textureEncoder_ = false;
    std::unique_ptr<HdrEncoder> hdrEncoder_;
    std::atomic<bool> keyframeRequested_{false};
    int64_t lastHdrInputUs_ = 0;
    std::chrono::steady_clock::time_point lastHdrInputAt_;
    std::chrono::steady_clock::time_point lastHdrOutputAt_;
    std::chrono::steady_clock::time_point nextHdrCheck_;
    com_ptr<ID3D11Texture2D> toneMapped_;
    com_ptr<ID3D11RenderTargetView> toneMappedView_;
    struct CursorShape {
        HCURSOR handle = nullptr;
        const char* name = nullptr;
    };
    std::array<CursorShape, 11> cursorShapes_;
    HCURSOR lastCustomHandle_ = nullptr;
    std::string lastCustomId_;
    unsigned lastCustomPolls_ = 0;
    std::unordered_set<std::string> sentBitmapIds_;
    std::deque<std::string> sentBitmapOrder_;
    HMONITOR monitor_ = nullptr;
    RECT bounds_{};
    SizeInt32 size_{};
    SizeInt32 hdrSize_{};
    bool hdrDisplay_ = false;
    unsigned bitsPerColor_ = 8;
    com_ptr<ID3D11Device> device_;
    com_ptr<ID3D11DeviceContext> context_;
    com_ptr<ID3D11DeviceContext4> context4_;
    com_ptr<ID3D11Fence> fence_;
    HdrToSdr hdrToSdr_;
    GraphicsCaptureItem item_{nullptr};
    Direct3D11CaptureFramePool pool_{nullptr};
    GraphicsCaptureSession session_{nullptr};
    event_token frameToken_{};
    event_token closeToken_{};
    bool frameSubscribed_ = false;
    bool closeSubscribed_ = false;
    int64_t sequence_ = 0;
    int64_t lastTimestampUs_ = 0;
    size_t lastSlot_ = FrameSlots;
    std::chrono::steady_clock::time_point lastPublishedAt_;
};

DWORD MonitorCapture::getParentProcessId() {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return 0;
    Handle processList(snapshot);
    PROCESSENTRY32W process{};
    process.dwSize = sizeof(process);
    if (!Process32FirstW(processList.get(), &process)) return 0;
    do {
        if (process.th32ProcessID == GetCurrentProcessId()) return process.th32ParentProcessID;
    } while (Process32NextW(processList.get(), &process));
    return 0;
}

void handleLine(MonitorCapture& capture, std::string_view line) {
    if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
    if (line == "stop") {
        capture.stop();
        return;
    }
    if (line == "start" || line == "start-dxgi") {
        capture.startCapture(line == "start-dxgi");
        return;
    }
    if (line == "use-wgc") {
        capture.useWindowCapture();
        return;
    }
    if (line == "keyframe") {
        capture.requestKeyframe();
        return;
    }
    if (line.substr(0, 8) == "prepare ") {
        std::istringstream fields{std::string(line.substr(8))};
        int x, y;
        if (fields >> x >> y) capture.prepareDisplay(x, y);
        return;
    }
    if (line.substr(0, 7) == "encode ") {
        MonitorCapture::VideoUpdate update{};
        std::istringstream fields{std::string(line.substr(7))};
        if (fields >> update.x >> update.y >> update.height >> update.fps >> update.bitrate >> update.revision) {
            capture.updateVideo(update);
        }
        return;
    }
    if (line.substr(0, 4) == "fps ") {
        unsigned fps = 0;
        if (parseNumber(line.substr(4), fps)) capture.setFrameRate(fps);
        return;
    }
    if (line.substr(0, 4) != "ack ") return;
    line.remove_prefix(4);
    size_t separator = line.find(' ');
    size_t slot = 0;
    int64_t sequence = 0;
    if (separator != std::string_view::npos && parseNumber(line.substr(0, separator), slot) &&
        parseNumber(line.substr(separator + 1), sequence)) capture.acknowledge(slot, sequence);
}

void readCommands(MonitorCapture& capture) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    if (input == INVALID_HANDLE_VALUE || !input || GetFileType(input) != FILE_TYPE_PIPE) {
        capture.stop();
        return;
    }
    std::array<char, 128> chunk{};
    std::array<char, 64> line{};
    size_t length = 0;
    bool discard = false;
    while (WaitForSingleObject(capture.stopEvent(), 0) == WAIT_TIMEOUT) {
        DWORD available = 0;
        if (!PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr)) break;
        if (!available) {
            WaitForSingleObject(capture.stopEvent(), capture.commandWaitMs());
            continue;
        }
        DWORD read = 0;
        if (!ReadFile(input, chunk.data(), std::min(available, static_cast<DWORD>(chunk.size())), &read, nullptr) ||
            read == 0) break;
        for (DWORD index = 0; index < read; ++index) {
            char current = chunk[index];
            if (current == '\n') {
                if (!discard) handleLine(capture, {line.data(), length});
                length = 0;
                discard = false;
            } else if (length == line.size()) {
                discard = true;
            } else {
                line[length++] = current;
            }
        }
    }
    capture.stop();
}

void fault(const char* code) {
    fprintf(stdout, "{\"type\":\"error\",\"code\":\"%s\"}\n", code);
    fflush(stdout);
}
}

int main(int argc, char** argv) {
    Options options;
    if (!parseOptions(argc, argv, options)) {
        fault("arguments");
        return 2;
    }
    if ((options.readback || options.readbackOnHdr) && _setmode(_fileno(stdout), _O_BINARY) == -1) return 1;
    if (!SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) &&
        !AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(), DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
        fault("dpi-awareness");
        return 1;
    }
    try {
        init_apartment(apartment_type::multi_threaded);
        MonitorCapture capture(options);
        std::thread commands(readCommands, std::ref(capture));
        try {
            capture.run();
        } catch (...) {
            capture.stop();
            commands.join();
            throw;
        }
        capture.stop();
        commands.join();
        return 0;
    } catch (const CaptureError& error) {
        fault(error.code);
    } catch (const hresult_error& error) {
        if (!options.readback && !options.readbackOnHdr)
            fprintf(stderr, "Native Windows capture failed with HRESULT 0x%08lx.\n", static_cast<unsigned long>(error.code().value));
        fault("windows-api");
    } catch (...) {
        fault("internal");
    }
    return 1;
}
