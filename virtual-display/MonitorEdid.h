#pragma once

#include <algorithm>
#include <array>

#include "VirtualDisplayControl.h"

namespace UuVirtualDisplay
{
    using Edid = std::array<uint8_t, 128>;
    inline constexpr uint32_t HorizontalBlanking = 160;
    inline constexpr uint32_t VerticalBlanking = 32;

    inline Edid MakeEdid(const Monitor& monitor)
    {
        const auto [slot, width, height, hz] = monitor;
        Edid bytes = {
            0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00,
            0x56, 0xb7, static_cast<uint8_t>(slot), 0x10, static_cast<uint8_t>(slot + 1), 0, 0, 0,
            1, 36, 1, 4, 0xa0, 0, 0, 120, 0x06,
            0xee, 0x91, 0xa3, 0x54, 0x4c, 0x99, 0x26, 0x0f, 0x50, 0x54,
            0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1
        };
        const uint32_t scale = (std::max)(width, height);
        const uint32_t widthMm = 350 * width / scale;
        const uint32_t heightMm = 350 * height / scale;
        bytes[21] = static_cast<uint8_t>((widthMm + 5) / 10);
        bytes[22] = static_cast<uint8_t>((heightMm + 5) / 10);

        // One progressive detailed timing with fixed blanking. For high-refresh modes above 655.35 MHz
        // legacy EDID pixel clock limit, clamp timing clock and store exact Hz in descriptor byte 94.
        const uint64_t rawClock = (static_cast<uint64_t>(width + HorizontalBlanking) * (height + VerticalBlanking) * hz + 5000ULL) / 10000ULL;
        const uint32_t clock = static_cast<uint32_t>((std::min)(rawClock, 65535ULL));
        auto* timing = bytes.data() + 54;
        timing[0] = static_cast<uint8_t>(clock);
        timing[1] = static_cast<uint8_t>(clock >> 8);
        timing[2] = static_cast<uint8_t>(width);
        timing[3] = HorizontalBlanking;
        timing[4] = static_cast<uint8_t>((width >> 8) << 4);
        timing[5] = static_cast<uint8_t>(height);
        timing[6] = VerticalBlanking;
        timing[7] = static_cast<uint8_t>((height >> 8) << 4);
        timing[8] = 48;
        timing[9] = 32;
        timing[10] = (3 << 4) | 5;
        timing[12] = static_cast<uint8_t>(widthMm);
        timing[13] = static_cast<uint8_t>(heightMm);
        timing[14] = static_cast<uint8_t>(((widthMm >> 8) << 4) | (heightMm >> 8));
        timing[17] = 0x1a;

        bytes[75] = 0xfc;
        const char name[] = "UU Virtual 1\n";
        std::copy_n(name, sizeof(name) - 1, bytes.begin() + 77);
        bytes[88] = static_cast<uint8_t>('1' + slot);
        bytes[93] = 0x10;
        bytes[94] = static_cast<uint8_t>(hz);
        bytes[111] = 0x10;
        uint32_t sum = 0;
        for (uint8_t byte : bytes) sum += byte;
        bytes[127] = static_cast<uint8_t>(0 - sum);
        return bytes;
    }

    inline bool ReadEdid(const Edid& bytes, Monitor& monitor)
    {
        const auto* timing = bytes.data() + 54;
        const uint32_t slot = bytes[10];
        const uint32_t width = timing[2] | ((timing[4] & 0xf0U) << 4);
        const uint32_t height = timing[5] | ((timing[7] & 0xf0U) << 4);
        const uint32_t pixels = (width + HorizontalBlanking) * (height + VerticalBlanking);
        const uint32_t clock = (timing[0] | (timing[1] << 8)) * 10000;
        const uint32_t hz = bytes[94] != 0 ? static_cast<uint32_t>(bytes[94]) : (clock + pixels / 2) / pixels;
        const Monitor candidate = {slot, width, height, hz};
        if (!ValidMonitor(candidate) || bytes != MakeEdid(candidate)) return false;
        monitor = candidate;
        return true;
    }
}
