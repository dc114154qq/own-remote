# Own Remote Virtual Display Driver (IddCx UMDF 2)

This directory contains the user-mode indirect display driver (`UuVirtualDisplay`) powering:
- **B03**: Virtual monitors (up to 4 slots) and headless Windows host streaming.
- **B04**: Super Screen (high-spec virtual monitor up to 4K / 144 Hz with optional temporary physical monitor takeover and automatic crash-safe restoration).
- **B05**: Android Wireless Secondary Display (extended virtual monitor sized to the Android phone/tablet screen).

## Supported Modes
- Resolution: 640×480 up to 3840×2160 (landscape or portrait, even pixel bounds, ≤ 3840×2160 pixels).
- Refresh rate: 30, 60, 90, 120, 144 Hz.
- Up to 4 simultaneous virtual slots (`MaxSlots = 4`).

## Build & Install
1. Install Visual Studio 2022 + Windows 10/11 WDK (UMDF 2.25+, IddCx 1.4+).
2. Build `UuVirtualDisplay.vcxproj` in `Release|x64` configuration.
3. Test-sign (or production-sign) the `.cat` & `.dll`, then run from an elevated prompt:
   ```powershell
   .\install-virtual-display.ps1 -Action install
   ```
4. Check status anytime with `.\install-virtual-display.ps1 -Action status` or directly inside the Own Remote Windows app ("虚拟显示器").
