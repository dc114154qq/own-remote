# 本机 Windows 屏幕采集

此辅助进程用 Windows Graphics Capture 采集指定显示器，以 D3D11 共享纹理向父进程交付 BGRA8 画面。它关闭 WGC 的光标合成，另外发送光标位置和常见系统形状。辅助进程以内置管道收发消息，使用 Electron 主进程的既有会话授权和显示器选择。

HDR 显示器使用 FP16 采集。转换在 GPU 中按该屏的 Windows SDR 白位归一化，再以带明确色彩标记的限幅 I420 交给编码器。普通 SDR 显示器继续共享 BGRA8 纹理。更改屏幕的 HDR 模式或 SDR 内容亮度后，重新发起连接可刷新采集配置。

开启 Windows HDR 的目标显示器可将 FP16 scRGB 转换为限幅 BT.2020/PQ 的 10 位画面。Android 请求 HDR 时，`uu-hdr-media` 通过已授权的远控通道完成视频协商，使用 `--hdr-hevc <bps> --hdr-height <720|1080|1440|2160>` 启动采集并由 Windows Media Foundation 硬件编码器输出 HEVC Main 10。分辨率由画质设置、源尺寸和手机解码能力共同限制，视频保持源比例，经 WebRTC SRTP 发送。1080p 及以下使用 Main Tier Level 4.1，较高分辨率用 Main Tier Level 5.1，码率受对应级别限制。手机呈现 HDR 后，SDR 视频保持待命供回退。防窥使用全屏色彩变换遮黑本机输出，Windows Graphics Capture 仍可取得原始帧。

开发模式 `--hdr-readback` 输出 I420P10。`ready.width/height` 是源尺寸，`ready.hdrWidth/hdrHeight` 是帧尺寸。读完每帧的 `hdrWidth × hdrHeight × 3` 字节后发送 `ack 0 <sequence>`。`--hdr-hevc` 模式每帧的 JSON 头含 `bytes`，后接对应长度的 Annex B 码流，沿用同一个帧确认命令。

## 构建

需要 CMake 3.20 或更新版本、Visual Studio 2022 的 MSVC x64 工具链，以及含 C++/WinRT 的 Windows SDK 10.0.26100.0。从项目根目录运行以下命令。

```powershell
cmake -S windows/native-capture -B windows/build/native-capture -G "Visual Studio 17 2022" -A x64
cmake --build windows/build/native-capture --config Release
```

产物位于 `windows/build/native-capture/Release/uu-native-capture.exe`。运行时需要 Windows 的无光标 WGC 采集和 D3D11 fence 接口。若连接期间显示器的尺寸、格式或位置变化，进程会结束该次采集，由宿主恢复既有捕获路径。

## 父进程协议

Electron 主进程通过 `spawn` 提供 `--parent <PID> --monitor-x <x> --monitor-y <y> --max-fps <1..144>`。`x` 与 `y` 是授权显示器中心的物理像素坐标。首个帧率上限来自会话画质，自动档为 60 fps。标准输入和标准输出均通过管道传输，宿主可使用 `windowsHide: true`。

标准输出逐行发送 JSON。

```json
{"type":"ready","x":0,"y":0,"width":1920,"height":1080}
{"type":"frame","slot":0,"sequence":1,"width":1920,"height":1080,"timestampUs":123456789,"ntHandle":"000000000000012c"}
{"type":"cursor","visible":true,"x":0.5,"y":0.5,"shape":"arrow"}
{"type":"cursor","visible":false}
{"type":"error","code":"display-resized"}
```

父进程把 `ntHandle` 的 16 位十六进制整数编码成 8 字节小端 `Buffer`。导入纹理时用 `pixelFormat: 'bgra'`，`codedSize` 与 `visibleRect` 均为完整的像素宽高。Electron 会复制这个 NT HANDLE。辅助进程会在退出时关闭原来的父进程副本。

每个 GPU 槽位等到收到 `ack <slot> <sequence>\n` 才能写入下一帧。通过 Electron `allReferencesReleased` 确认纹理已释放后发送 ACK。丢弃尚未导入的帧时可以直接 ACK。可用槽位耗尽时跳过新帧。静止桌面每 500 ms 重送最近画面，便于接收端在切换或重连后重新显示光标。通过 `stop\n` 或关闭标准输入结束捕获。

父进程发送 `fps <1..144>\n` 可更新后续画面的拷贝频率。采集进程保留小数帧周期的累计进度。帧率变化或长间隔会重建时间基准，光标继续独立采样。

可独立测试帧率逻辑和 HDR 画面转换。

```powershell
cmake --build windows/build/native-capture --config Release --target capture-frame-pacer-test capture-hdr-to-sdr-test capture-hdr-readback-test
ctest --test-dir windows/build/native-capture -C Release --output-on-failure
```

`timestampUs` 是 WGC 的单调时钟时间戳。可见光标坐标为显示器上 0–1 的归一化物理坐标。形状支持 `arrow`、`ibeam`、`hand`、`wait`、`crosshair`、`size-ns`、`size-ew`、`size-nesw`、`size-nwse`、`forbidden` 和 `move`，其它光标当前显示为箭头。显示器外和本机隐藏的光标报告为不可见。
