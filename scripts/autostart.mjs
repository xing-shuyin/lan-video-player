/**
 * 生成 Windows 自启产物（隐藏启动器 VBS + 任务计划 XML）并回读校验。
 * 纯函数、不落盘、不执行命令；写文件与注册任务由 lan-setup.mjs 负责。
 * 边界：只管 Windows 任务计划，Linux/macOS 自启见 docs/autostart.md 的手工模板。
 */
import path from 'node:path';

export const TASK_NAME = 'WebPlayer';
const LAUNCHER_NAME = 'autostart.vbs';
const TASK_XML_NAME = 'autostart-task.xml';

/** 启动器落在 .data（已 gitignore）：生成物带本机绝对路径，绝不能入库 */
export function launcherPath(root) {
  return path.join(root, '.data', LAUNCHER_NAME);
}

export function taskXmlPath(root) {
  return path.join(root, '.data', TASK_XML_NAME);
}

function vbsStr(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]);
}

/**
 * 隐藏启动器：Web 服务必起；只有配了固定域名才额外拉起局域网 DNS（否则服务只靠 IP 访问）。
 * 不传 --ip 给 DNS：启动时自检本机地址，换 IP 后不用重装自启。
 * node 路径三级回退：安装时路径 → fnm 稳定别名（升级会删旧版本目录）→ 系统安装 → PATH。
 */
export function buildLauncherVbs({ root, nodeExe, domain = '' }) {
  const lines = [
    `' web-player 自启启动器（由 lan-setup.mjs --install 生成，要改配置请重跑）`,
    `Set sh = CreateObject("WScript.Shell")`,
    `Set fso = CreateObject("Scripting.FileSystemObject")`,
    `sh.CurrentDirectory = ${vbsStr(root)}`,
    `Q = Chr(34)`,
    `nodeExe = ${vbsStr(nodeExe)}`,
    `If Not fso.FileExists(nodeExe) Then nodeExe = sh.ExpandEnvironmentStrings("%APPDATA%") & "\\fnm\\aliases\\default\\node.exe"`,
    `If Not fso.FileExists(nodeExe) Then nodeExe = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\\nodejs\\node.exe"`,
    `If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"`,
    `sh.Run Q & nodeExe & Q & " " & Q & "server\\index.mjs" & Q, 0, False`,
  ];
  if (domain) {
    lines.push(`sh.Run Q & nodeExe & Q & " " & Q & "scripts\\lan-dns.mjs" & Q & ${vbsStr(` --domain ${domain}`)}, 0, False`);
  }
  return lines.join('\r\n') + '\r\n';
}

/**
 * 任务定义：登录后 30 秒触发（InteractiveToken 保留用户环境）。
 * 用普通权限：Windows 不限制 53 端口，DNS 不需要管理员；提权反而会让普通终端停不掉服务。
 * 电池设置必须显式关掉，否则 schtasks 默认“用电池就不启动 / 转电池就停”。
 * ExecutionTimeLimit=PT0S 关掉默认 72 小时强杀；StartWhenAvailable 补跑错过的触发。
 */
export function buildTaskXml({ launcher, sid, description = 'web-player 局域网视频播放器（Web + 局域网 DNS）' }) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xmlEscape(description)}</Description>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(sid)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <Delay>PT30S</Delay>
    </LogonTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>${xmlEscape(`"${launcher}"`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function xmlUnescape(value) {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name]);
}

/** PT30S / PT0S → 秒；解析不了返回 null */
function parseDuration(value) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value ?? '');
  if (!m) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

/** 回读已注册任务的 XML，用于 --status 判断自启是否真的可用（而不是只看任务名存在） */
export function parseTaskXml(xml) {
  const text = String(xml ?? '').replace(/\0/g, '');
  const args = text.match(/<Arguments>([\s\S]*?)<\/Arguments>/)?.[1]?.trim() ?? '';
  return {
    launcher: xmlUnescape(args).replace(/^"|"$/g, ''),
    logonTrigger: /<LogonTrigger>/.test(text),
    delaySeconds: parseDuration(text.match(/<Delay>(.*?)<\/Delay>/)?.[1]),
    runLevel: text.match(/<RunLevel>(.*?)<\/RunLevel>/)?.[1] ?? '',
    stopOnBatteries: /<StopIfGoingOnBatteries>true<\/StopIfGoingOnBatteries>/.test(text),
    executionTimeLimit: text.match(/<ExecutionTimeLimit>(.*?)<\/ExecutionTimeLimit>/)?.[1] ?? '',
  };
}
