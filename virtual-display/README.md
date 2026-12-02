# Own Remote Virtual Display Driver (IddCx UMDF 2)

## 防窥屏驱动安装

在 Windows 被控端打开「设置 → 网络 → 下载防窥驱动」，运行下载的 Parsec 官方安装程序，
并在 Windows 安装确认中核对发布者 **Parsec Cloud, Inc.**。安装后打开同页的
「允许已信任设备管理虚拟屏、超级屏与无线副屏」。
已配对设备连接后点「开启防窥屏」即可尝试关闭物理屏输出。
安装器 SHA-256 为
`e23332448fdaf5aa017cb308db5ef6855fac526a7ded05d80c039404126d5362`。
[Parsec 官方安装程序](https://builds.parsec.app/vdd/parsec-vdd-0.45.0.0.exe)

下文的自建驱动用于手动创建虚拟屏、超级屏与无线扩展功能，也可供防窥屏使用。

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
