# Own Remote Virtual Display Driver (IddCx UMDF 2)

## 防窥屏驱动安装

1. 在 Windows 被控端安装 UU 远程正式版。防窥屏复用其安装的 `GameViewer Virtual Display Adapter`。本项目的安装包不包含 UU 驱动。[UU 远程官方下载](https://uuyc.163.com/download/)
2. 在被控端的「设置 → 网络」点「授权防窥驱动」并确认 Windows 提示。授权持续到退出 Own Remote。同页开启「允许已信任设备管理虚拟屏、超级屏与无线副屏」。
3. 使用已配对且有操控权限的设备连接，在会话中开启防窥屏。关闭防窥或结束连接后，被控端恢复物理屏输出。

会话串流的分辨率和帧率可通过控制端的「画质」调整。下文的 Own Remote 驱动用于手动创建额外虚拟屏、超级屏和无线扩展屏。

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
