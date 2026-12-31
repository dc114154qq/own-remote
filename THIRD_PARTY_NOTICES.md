# 第三方组件

- `virtual-display/` 中的微软虚拟显示驱动示例及其衍生代码遵循目录中的 [MS-PL](virtual-display/LICENSE)。
- Windows 便携包带有 Electron 的许可证和 Chromium 第三方声明，Node.js 运行时依赖的许可证存放在包内各依赖的目录中。构建所用的版本见 [Windows 锁文件](windows/package-lock.json)。
- Windows 开机服务使用 Pion WebRTC、Coder WebSocket 和 Go 标准库。依赖版本见 [开机服务 Go 模块](windows/boot-host/go.mod)。
- Android 依赖 WebRTC Android SDK（BSD 3-Clause）、OkHttp 与 Okio（Apache 2.0）、Kotlin 标准库（Apache 2.0）和 Bouncy Castle Provider（Bouncy Castle License）。版本见 [Android 构建配置](android/app/build.gradle.kts)。发行页的许可证归档包含所用组件的许可文本。
- 信令服务依赖 Go 标准库和 [Go 模块](signal/go.mod)。发行页的许可证归档包含随二进制分发的依赖许可文本。
- 部署脚本通过系统软件包管理器安装 coturn 和 Certbot，各自适用其发行许可证。

- 原生视频编码使用 NVIDIA NVENC API 头文件（nv-codec-headers n12.2.72.0）。许可文本随发行版许可证归档提供。
