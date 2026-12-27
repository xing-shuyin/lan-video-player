# 开机自启（Windows）

## 只要自启（默认，不需要域名）

管理员终端跑一次：

```powershell
node scripts/lan-setup.mjs --install
```

- 登录后 30 秒静默启动 Web 服务（无窗口、不弹 UAC），手机/电视直接开 `http://本机IP:8080`
- 不写 hosts、不设域名、不起局域网 DNS；服务默认无密码（此时完全开放），需要时在网页顶栏设置访问密码
  （设置后全站生效；管理令牌首次启动自动生成，见 README）
- 移动/重命名项目目录后任务会指向旧路径，`--status` 会标红，重跑一次 `--install` 即可修复

**为什么是“登录后”而不是 SYSTEM 开机启动**：转码/缩略图依赖用户环境里的 ffmpeg
（WinGet 装在用户目录），SYSTEM 的 PATH 里没有；媒体目录/移动硬盘也常是登录后才挂载的。

任务设置写在 `scripts/autostart.mjs` 生成的 XML 里，不受 schtasks 默认值影响：

- 登录延迟 30 秒（等网络和磁盘就绪）
- 普通权限启动（Windows 不限制 53 端口；提权跑反而会让普通终端停不掉服务）
- 电池供电也启动，拔电源不停
- 无 72 小时运行上限，错过的触发会补跑
- 单实例（`IgnoreNew`）

自启产物都在 `.data/`，**不入库、别手改**，重跑 `--install` 会覆盖：

```
.data/autostart.vbs        隐藏启动器（node 路径三级回退）
.data/autostart-task.xml   任务计划定义（登录延迟、权限、电池、超时）
```

日常启停（普通终端就行）：

```powershell
npm run lan-setup -- --stop     # 关服务
npm run lan-setup -- --start    # 开服务
npm run lan-setup -- --restart  # 重启
```

`--uninstall` 删任务计划、hosts 记录和 `.data/` 里的自启产物；正在跑的服务不受影响
（重启后不再自启）。

## 顺便固定域名（可选）

想用 `http://player.home:8080` 这类固定地址再跑：

```powershell
node scripts/lan-setup.mjs --domain player.home --install
```

在自启之外额外做：写本机 hosts、写 `config.json` 的 `lanDomain`、让启动器同时拉起局域网 DNS。

- 本机直接打开 `http://player.home:8080`
- 手机/电视/平板：在路由器 DNS 里加一条 `player.home → 192.168.0.111`
  （以 `node scripts/lan-setup.mjs --status` 打印的 IP 为准），全网生效
- 不想碰路由器：手机 WiFi 里把 DNS 改成这台电脑的 IP（`--status` 会打印步骤），
  自启任务已经把本机 DNS 带上了
- 建议路由器里把本机 MAC 绑定固定 IP，否则 IP 变了域名就飘了
- IP 变了：hosts 和路由器记录要同步改（`--status` 会提示 hosts 里记的 IP 与当前不一致）；
  局域网 DNS 不用重装，它启动时自检本机 IP

HTTPS 用户注意：域名要进证书 SAN，没覆盖就重签
`npm run cert -- --host player.home`（换 CA 后手机要重装一次 `ca.pem`）。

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

要用固定域名再加 hosts 段：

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
