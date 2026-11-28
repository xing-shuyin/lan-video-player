# 固定域名 + 开机自启

一键配置（Windows 管理员终端跑一次）：

```powershell
node scripts/lan-setup.mjs --domain player.home --install
```

它做三件事：写本机 hosts、写 `config.json` 的 `lanDomain`、建任务计划 `WebPlayer`
（装完立即拉起服务，不用等下次登录）

日常启停（普通终端就行，不用管理员）：

```powershell
npm run lan-setup -- --stop     # 关服务（Web + DNS 一起停）
npm run lan-setup -- --start    # 开服务
npm run lan-setup -- --restart  # 重启
```

`--uninstall` 只删自启任务和 hosts 记录，正在跑的服务不受影响（重启后不再自启）。
（登录后 30 秒静默启动，无黑窗口）。之后：

- 本机直接打开 `http://player.home:8080`
- 手机/电视/平板：在路由器 DNS 里加一条 `player.home → 192.168.0.111`
  （以 `node scripts/lan-setup.mjs --status` 打印的 IP 为准），全网生效
- 建议路由器里把本机 MAC 绑定固定 IP，否则 IP 变了域名就飘了

HTTPS 用户注意：域名要进证书 SAN，没覆盖就重签
`npm run cert -- --host player.home`（换 CA 后手机要重装一次 `ca.pem`）。

## 不想碰路由器（方案 B）

本机跑个轻量 DNS（`scripts/lan-dns.mjs`，零依赖，只解析自家域名、其余转发路由器），
手机 WiFi 里把 DNS 改成这台电脑的 IP（`--status` 会打印具体步骤）。自启任务里已经把它带上了，
开机自己跑；防火墙弹窗选“专用网络”允许即可。

## Linux（systemd --user）

```ini
# ~/.config/systemd/user/web-player.service
[Unit]
Description=web-player
After=network-online.target

[Service]
WorkingDirectory=/path/to/web-player
ExecStart=/usr/bin/node server/index.mjs
Restart=on-failure

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now web-player
```

hosts 段手工加到 `/etc/hosts`：

```
127.0.0.1 player.home
192.168.0.111 player.home
```

## macOS（launchd）

```xml
<!-- ~/Library/LaunchAgents/com.web-player.plist -->
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>com.web-player</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/path/to/web-player/server/index.mjs</string>
  </array>
  <key>WorkingDirectory</key><string>/path/to/web-player</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.web-player.plist
```
