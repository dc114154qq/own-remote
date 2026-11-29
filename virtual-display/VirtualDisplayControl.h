#pragma once

#include <stdint.h>
#include <windows.h>
#include <winioctl.h>

namespace UuVirtualDisplay
{
    inline constexpr GUID InterfaceId = {0x88434b0b, 0x76bb, 0x4c03, {0xb7, 0x86, 0x29, 0xce, 0x78, 0x68, 0x91, 0xcc}};
    inline constexpr wchar_t HardwareId[] = L"UURemoteVirtualDisplay";
    inline constexpr wchar_t SoftwareEnumerator[] = L"UURemote";
    inline constexpr wchar_t SoftwareInstance[] = L"VirtualDisplay";
    inline constexpr uint32_t Version = 1;
    inline constexpr uint32_t MaxSlots = 4;

    inline constexpr DWORD Query = CTL_CODE(FILE_DEVICE_UNKNOWN, 0x800, METHOD_BUFFERED, FILE_READ_ACCESS);
    inline constexpr DWORD Create = CTL_CODE(FILE_DEVICE_UNKNOWN, 0x801, METHOD_BUFFERED, FILE_WRITE_ACCESS);
    inline constexpr DWORD Remove = CTL_CODE(FILE_DEVICE_UNKNOWN, 0x802, METHOD_BUFFERED, FILE_WRITE_ACCESS);

    struct Monitor
    {
        uint32_t slot;
        uint32_t width;
        uint32_t height;
        uint32_t hz;
    };

    struct QueryResult
    {
        uint32_t version;
        uint32_t maxSlots;
        uint32_t activeCount;
        Monitor monitors[MaxSlots];
    };

    struct CreateRequest
    {
        uint32_t version;
        Monitor monitor;
    };

    struct RemoveRequest
    {
        uint32_t version;
        uint32_t slot;
    };

    static_assert(sizeof(QueryResult) == 76 && sizeof(CreateRequest) == 20 && sizeof(RemoveRequest) == 8);

    inline bool ValidMonitor(const Monitor& monitor)
    {
        const auto [slot, width, height, hz] = monitor;
        const bool validHz = hz == 30 || hz == 60 || hz == 90 || hz == 120 || hz == 144;
        return slot < MaxSlots && width >= 640 && width <= 3840 && height >= 480 && height <= 3840 &&
            width % 2 == 0 && height % 2 == 0 && width * height <= 3840 * 2160 && validHz;
    }
}
