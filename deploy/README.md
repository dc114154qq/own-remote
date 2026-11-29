# 部署信令与 TURN（Debian / Ubuntu amd64）

部署后，客户端使用信令地址登记、查询已知设备的在线状态并协商连接。设备名单和名称由各客户端保存。客户端从设备间直连传输，或在双方启用回退时通过同一服务器上的 coturn 中继流量。

## 1. 配置域名与端口

准备一台运行 systemd 的 Debian 或 Ubuntu amd64 服务器。脚本要求公网 IPv4 配置在服务器网卡上。给两个主机名各添加一条 A 记录，指向该地址，可使用任意 DNS 服务。使用带代理的 DNS 服务时将这两条记录设为仅 DNS 解析。

| 示例 DNS 记录 | 同一台服务器的用途 |
| --- | --- |
| `signal.example.com` | HTTPS/WSS 信令和客户端 STUN |
| `turn.example.com` | TURN UDP 和 TURN over TLS |

在云防火墙和系统防火墙上允许以下入站端口，并确认它们尚未被其他服务占用。本安装脚本使用 Certbot standalone 短暂监听 80，需要在签发及续期时从公网可达。若已有网站占用 TCP 80，需要先规划证书验证方式，再使用此安装方式。

| 协议和端口 | 用途 |
| --- | --- |
| TCP 80 | Let’s Encrypt HTTP-01 签发和续期 |
| TCP 9443 | HTTPS/WSS 信令 |
| UDP 3478 | STUN 和 TURN |
| TCP 5349 | TURN over TLS |
| UDP 49160–49259 | TURN 分配给会话的媒体中继端口 |

可从外部运行 `dig +short signal.example.com A` 和 `dig +short turn.example.com A` 检查 DNS。两条应返回部署服务器的 IPv4。信令和 TURN 使用的端口需要在对应客户端的网络上可达。只允许出站 TCP 443 的网络需要另外部署相应的入口。

## 2. 安装服务

从同一个发行版本取得源码归档中的 `deploy/` 目录与 Linux amd64 信令二进制。也可以在源码的 `signal/` 目录构建二进制。

```bash
go test ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=false -o uu-signal ./cmd/uu-signal
```

将 `deploy/` 与信令二进制上传到服务器上的同一个部署目录。下方以二进制名 `uu-signal` 为例。命令里的公网 IP 和域名都要换成真实部署值。可选用 `sudo ACME_EMAIL=you@example.com bash ...` 指定证书联系邮箱。

```bash
sudo bash deploy/install-linux.sh ./uu-signal 203.0.113.10 signal.example.com turn.example.com
```

脚本安装 coturn 和 Certbot，创建独立的低权限服务账户，生成 TURN 共享密钥，签发证书，并启用信令、中继、自动续期和证书检查。系统需有 `curl`、`openssl`、`iproute2` 与可访问的软件包仓库。脚本发现端口冲突或软件包计划会升级、删除既有依赖时会停止，终端会显示原因。

从另一台设备验证信令和 TURN TLS。信令健康检查应返回 `{"ok":true}`。TURN TLS 的证书校验结果应是 `0 (ok)`。

```bash
curl --fail https://signal.example.com:9443/healthz
openssl s_client -connect turn.example.com:5349 -servername turn.example.com -verify_hostname turn.example.com -verify_return_error </dev/null
```

证书检查只覆盖 TLS。要验证实际流量，先用两台设备建立 UDP 直连，再在直连不可达而 TURN 可达的网络上打开双方的中继开关，确认会话诊断显示「服务器中继」。

## 3. 设备登记与撤销

在部署服务器上运行下方命令。每台设备使用单独的登记令牌。同一使用者的手机和电脑使用同一个 `-owner`。不同使用者各用一个独立值，例如 `family-a` 与 `family-b`。信令只转发同组设备之间的连接请求。客户端的信令地址填实际信令域名。登记后按[配对步骤](../README.md#开始使用)添加远端设备并在 Windows 确认配对。

```bash
sudo -u uu-signal /usr/local/lib/uu-remote/uu-signal invite -owner my-devices -ttl 15m -db /var/lib/uu-signal/signaling.sqlite3
sudo -u uu-signal /usr/local/lib/uu-remote/uu-signal devices -db /var/lib/uu-signal/signaling.sqlite3
sudo -u uu-signal /usr/local/lib/uu-remote/uu-signal revoke -db /var/lib/uu-signal/signaling.sqlite3 -id DEVICE_ID
```

`devices` 供服务器管理员核对登记的公钥 ID 和分组。丢失设备时，把 `DEVICE_ID` 换成完整 ID 再执行 `revoke`。信令服务器会拒绝该设备再次认证，并结束它的活动会话。只想在一台客户端移除列表条目时，在该客户端点「删除设备」。

## 4. 维护与升级

- 数据库在 `/var/lib/uu-signal/signaling.sqlite3`。证书、续期配置和 TURN 密钥在 `/etc/uu-remote`，由部署脚本设置访问权限。TURN 按会话签发短期凭据，默认配置限制带宽和分配数，并阻止向私网、链路本地和多播地址转发。
- 证书续期和检查由 `uu-remote-renew.timer`、`uu-remote-cert-check.timer` 执行。可用 `systemctl list-timers 'uu-remote-*'` 查看调度，用 `sudo journalctl -u uu-signal -u uu-coturn -n 100 --no-pager` 检查服务。
- 安装 `sqlite3` 和 `age` 后，可运行 `sudo /usr/local/lib/uu-remote/backup.sh AGE_X25519_RECIPIENT /path/to/signaling-backup.age`。将接收方替换成你自己的 age 公钥，保存加密快照到独立备份位置。
- 启用本地设备名单时，先升级所有客户端，再备份 SQLite 并停信令。新版保留已登记设备 ID，把旧登记和仍有效的旧令牌归到 `default` 组，删除服务器数据库中的旧设备名称。旧客户端无法从新版信令取得设备名单。已配对设备保留授权，未配对设备可按 ID 添加。保留原二进制及升级前的数据库备份。
- 如果此前已多人共用，在停服期间用新版二进制给每位使用者的已有设备分组。例如，下方将两台设备移到 `family-a`。把 ID 换成同一使用者的设备。之后用同组发放新令牌。

```bash
sudo cp -p /usr/local/lib/uu-remote/uu-signal /usr/local/lib/uu-remote/uu-signal.previous
sudo systemctl stop uu-signal
sudo install -m 0755 ./uu-signal /usr/local/lib/uu-remote/uu-signal.next
sudo -u uu-signal /usr/local/lib/uu-remote/uu-signal.next assign-owner -db /var/lib/uu-signal/signaling.sqlite3 -owner family-a DEVICE_ID_1 DEVICE_ID_2
sudo mv -f /usr/local/lib/uu-remote/uu-signal.next /usr/local/lib/uu-remote/uu-signal
sudo systemctl start uu-signal
curl --fail https://signal.example.com:9443/healthz
```

单人部署可跳过 `assign-owner`，继续使用 `default` 组。需回退到全局目录版时，先停服，从 `uu-signal.previous` 恢复原二进制并恢复升级前的 SQLite 备份，再启动服务。备份之后发生的服务器登记或撤销需要重新处理。
