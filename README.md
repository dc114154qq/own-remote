# Own Remote — 模仿 UU 远程体验的自托管 P2P 远程桌面（Windows / Android）

用 Windows 或 Android 控制自己的 Windows 电脑。你自行部署信令服务器和设备登记库。桌面会话优先通过 WebRTC UDP 在两台设备间直连，可选用自托管 TURN 中继。项目借鉴 UU 远程的操作方式。UU 远程是网易的产品。

## 开始使用

1. **准备服务器。** 使用一台配置了公网 IPv4 的 Debian 或 Ubuntu amd64 服务器和自己的域名。按[部署手册](deploy/README.md)配置 DNS、防火墙和证书，安装信令和 coturn。
2. **下载客户端。** 在 GitHub 的 Releases 页面下载 Windows x64 便携 ZIP 和 Android ARM64 APK。Windows 解压后打开 `Own Remote.exe`，Android 安装签名版 APK。Android 需要 8.0 或更新版本。
3. **登记电脑和手机。** 在部署服务器执行下方命令。每运行一次生成一枚新令牌，有效期 15 分钟、只能用一次。两端都填自己的服务器地址，例如 `https://signal.example.com:9443`，分别填写设备名和各自的令牌。Windows 点「登记设备」，Android 点「添加本机」。
4. **添加远端设备。** 在被控 Windows 的「设置 → 常规 → 本机被控」复制本机设备 ID。到控制端的设备列表点「添加设备」，填入这个 ID 和一个方便辨认的名称。Android 的设备 ID 在「服务器与本机登记」里查看。
5. **配对。** 在被控 Windows 开启被控并生成配对码。控制端点刚添加的设备，填入配对码，由被控电脑确认权限。勾选长期信任后，可从控制端列表一键连接。

```bash
sudo -u uu-signal /usr/local/lib/uu-remote/uu-signal invite -owner my-devices -ttl 15m -db /var/lib/uu-signal/signaling.sqlite3
```

## 连接选项

- **直连失败后允许服务器中继**默认关闭。Windows 在「设置 → 网络」，Android 在「服务器与本机登记」。控制端和被控 Windows 都开启，且信令服务配置了 TURN，桌面会话才会在直连失败后申请中继。独立文件传输、独立端口映射和 Android 屏幕共享使用 UDP 直连。
- **画质和输入**可在会话内调整。Windows 与 Android 均可使用画质预设，Android 支持自定义分辨率、帧率和码率。Android 在悬浮工具栏点「键盘」可使用系统输入法，也可发送电脑按键和组合键。
- **会话权限**在被控端确认。观看、操控、剪贴板和文件传输按授权开放。连接诊断显示实际链路及延迟，便于区分局域网直连、公网直连和中继。
- **锁屏时允许已配对设备连接**适用于已登录 Windows 且 Own Remote 正在运行的电脑。控制端连接后显示锁屏等待画面，Windows 解锁后在同一个远控会话中恢复桌面、声音和操控。可在 Windows 常规设置中关闭。
- **删除设备**会从当前客户端的列表移除设备并清除配对授权。Android 在设备「更多」里删除，Windows 可从设备详情或列表删除。服务器登记继续有效。从「已删除设备」恢复显示后，需要重新配对。丢失设备时可在服务器上[撤销登记](deploy/README.md#设备登记与撤销)。

## 开机被控与一键解锁

在被控 Windows 上，先登录日常使用的 Windows 账户，完成设备登记和长期操控配对。升级信令服务和控制端，再用管理员 PowerShell 安装 Windows 服务：

```powershell
.\install-service.ps1 -Action install -EnableBootHosting
```

已有旧版服务的电脑先用 `-Action uninstall` 移除旧服务。如果 PowerShell 使用另一管理员账户运行，用 `-OwnerSid` 指定被控 Windows 账户的 SID。安装后用被控账户打开一次 Own Remote，使客户端向开机服务同步设备身份和当前配对授权，并确认常规设置中已启用开机启动、恢复被控和锁屏连接。

- 开机未登录期间，已配对设备可通过 UDP 直连看到等待画面。控制端用「一键解锁」提交 Windows 账户密码，Windows 登录后客户端自动重连到桌面。
- Windows 已登录后锁屏时，解锁后会在原会话里恢复桌面。只需要这个功能时，安装服务可改用 `-EnableWindowsSignIn`。
- 使用安装时指定账户的 Windows 密码。选择「在此设备上记住密码」后，控制端用本机 DPAPI 或 Android Keystore 加密保存。删除设备配对也会删除记住的密码。
- 开机阶段使用系统网络和 UDP 直连。文件、剪贴板和桌面操控在进入 Windows 桌面后开放。

## 更新客户端

Windows 窗口右上角和 Android「我的设备」旁有「检查更新」。发现 GitHub 正式发行的新版本后，点「下载并更新」。应用会校验安装包的 SHA-256。Windows 把新版解压到本机应用数据目录并重启，Android 交给系统安装器确认。Android 首次可能需要允许 Own Remote 安装应用，升级沿用现有设备资料并要求相同的 APK 签名。Windows 手动创建的快捷方式仍指向创建时的可执行文件，可以从新版重新创建。

## 按平台阅读

- [Windows 客户端](windows/README.md)包含连接设置、多屏、独立文件传输和命令行。
- [Android 客户端](android/README.md)包含触控手势、系统键盘、画质、文件传输和签名构建。
- 防窥屏会让 Windows 仅向虚拟显示器输出，控制端继续使用原连接。需要在被控端安装已签名的虚拟显示驱动、以管理员身份运行 Own Remote，并在设置中打开「允许远程虚拟屏操作」。控制端关闭防窥或结束会话时恢复本机显示。[虚拟显示驱动安装说明](virtual-display/README.md)

## 从源码构建

- **Windows**需要 Windows x64、Node.js 22 LTS 或更新版本、.NET Framework 4.x 编译器。在 `windows` 执行 `npm ci`、`npm run check`、`npm start`。打包另需 Visual Studio 2022 的 C++ 桌面开发工具、Windows SDK、CMake 和 Go。执行 `npm run package:portable` 生成 `windows/out` 下的 ZIP。
- **Android**需要 JDK 17、Android SDK Platform 36 和 Build Tools 35.0.0。设置 `JAVA_HOME`、`ANDROID_HOME` 后，在 `android` 执行 `./gradlew :app:testDebugUnitTest :app:assembleRelease`，Windows 用 `.\gradlew.bat`。Windows 上可运行 `.\Sign-PersonalApk.ps1` 生成用自己密钥签名的 APK。Android 升级要求包名和签名一致。
- **信令**需要 Go 1.26 或更新版本。在 `signal` 执行 `go test ./...`。构建 Linux amd64 版本可执行 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=false -o uu-signal ./cmd/uu-signal`。

## 数据与授权

设备名单、自定义名称、收藏和配对授权保存在各自客户端。共用信令服务器时，为每位使用者的设备使用同一个 `-owner`，不同使用者使用不同的 `-owner`。信令只按已知设备 ID 查询同组设备的在线状态，并拒绝跨组发起连接。服务器保存设备公钥标识、分组、登记令牌摘要和运行审计，用于认证、路由和撤销。

Windows 用 DPAPI 保护本机设备身份和配置，Android 用 Keystore 保护设备私钥。信令使用 HTTPS/WSS，客户端校验双方签名和 WebRTC 证书指纹，音视频与数据通过 WebRTC 加密。启用 TURN 时，中继可以看到网络地址、时间和流量大小。请把部署配置、设备数据库、证书和密钥留在各自设备或部署服务器上。

## 许可证

Own Remote 的项目代码采用 [MIT](LICENSE)。虚拟显示驱动保留 [Microsoft Public License](virtual-display/LICENSE)。第三方组件适用各自的许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
