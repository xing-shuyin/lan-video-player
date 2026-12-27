// 开机自启产物：启动器 VBS 与任务计划 XML 的生成/回读。
// 只测纯函数（不落盘、不注册任务），真实注册由 --install 在管理员终端完成。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { TASK_NAME, launcherPath, buildLauncherVbs, buildTaskXml, parseTaskXml } from '../scripts/autostart.mjs';

const ROOT = 'D:\\归档\\lan-video-player';
const NODE = 'C:\\Users\\c\\AppData\\Roaming\\fnm\\node-versions\\v26.13.1\\installation\\node.exe';

test('启动器：隐藏启动 Web + DNS，DNS 不写死 IP', () => {
  const vbs = buildLauncherVbs({ root: ROOT, nodeExe: NODE, domain: 'player.home' });
  assert.ok(vbs.includes('server\\index.mjs'));
  assert.ok(vbs.includes('scripts\\lan-dns.mjs'));
  assert.ok(vbs.includes('--domain player.home'));
  assert.ok(vbs.includes('0, False'), '必须无窗口、不等待返回');
  assert.ok(!vbs.includes('--ip'), 'IP 由 lan-dns 启动时自检，换 IP 不用重装');
  assert.ok(vbs.includes('fnm\\aliases\\default'), 'node 升级后旧版本目录会消失，需要稳定别名兜底');
  assert.ok(vbs.includes('Chr(34)'), 'VBS 引号必须用 Chr(34) 拼，相邻双引号会配错对');
  assert.ok(vbs.endsWith('\r\n'));
});

test('启动器：不配域名时只起 Web，不拉 DNS', () => {
  const vbs = buildLauncherVbs({ root: ROOT, nodeExe: NODE });
  assert.ok(vbs.includes('server\\index.mjs'));
  assert.ok(!vbs.includes('lan-dns.mjs'), '不传 --domain 时不应启动局域网 DNS');
  assert.ok(!vbs.includes('--domain'));
});

test('启动器：路径里的双引号被转义，不会截断 VBS 字符串', () => {
  const vbs = buildLauncherVbs({ root: 'D:\\a"b', nodeExe: NODE, domain: 'player.home' });
  assert.ok(vbs.includes('"D:\\a""b"'));
});

test('任务 XML：登录延迟 30s、普通权限、电池不拦、无超时、单实例', () => {
  const xml = buildTaskXml({ launcher: launcherPath(ROOT), sid: 'S-1-5-21-1-2-3-1001' });
  const info = parseTaskXml(xml);
  assert.equal(info.logonTrigger, true);
  assert.equal(info.delaySeconds, 30);
  assert.equal(info.runLevel, 'LeastPrivilege');
  assert.equal(info.stopOnBatteries, false);
  assert.equal(info.executionTimeLimit, 'PT0S');
  assert.equal(info.launcher, launcherPath(ROOT));
  assert.ok(xml.includes('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>'));
  assert.ok(xml.includes('<LogonType>InteractiveToken</LogonType>'), '登录启动要保留用户环境（ffmpeg/PATH）');
  assert.ok(!xml.includes('HighestAvailable'), '提权运行会让普通终端停不掉服务');
  assert.ok(xml.includes('S-1-5-21-1-2-3-1001'));
});

test('任务 XML：路径含 & < > 时正确转义，回读还原', () => {
  const launcher = 'D:\\a&b<c>\\autostart.vbs';
  const xml = buildTaskXml({ launcher, sid: 'S-1-5-21-1' });
  assert.ok(xml.includes('a&amp;b&lt;c&gt;'));
  assert.equal(parseTaskXml(xml).launcher, launcher);
});

test('回读：缺省/异常设置如实暴露，--status 才能报警', () => {
  const broken = `<Task><Settings><StopIfGoingOnBatteries>true</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT72H</ExecutionTimeLimit></Settings>
    <Actions><Exec><Command>wscript.exe</Command><Arguments>"D:\\old\\autostart.vbs"</Arguments></Exec></Actions></Task>`;
  const info = parseTaskXml(broken);
  assert.equal(info.logonTrigger, false);
  assert.equal(info.delaySeconds, null);
  assert.equal(info.stopOnBatteries, true);
  assert.equal(info.executionTimeLimit, 'PT72H');
  assert.equal(path.basename(info.launcher), 'autostart.vbs');
});

test('任务名与产物路径固定（升级/迁移时外部脚本依赖）', () => {
  assert.equal(TASK_NAME, 'WebPlayer');
  assert.equal(launcherPath(ROOT), 'D:\\归档\\lan-video-player\\.data\\autostart.vbs');
});
