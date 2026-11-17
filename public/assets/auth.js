// 管理权限的前端部分：顶栏锁图标、解锁提示、401 自动拦截。
// 服务端才是最终防线；这里只负责把"需要解锁"变成一次可完成的交互。
import { getJSON, postJSON, icon } from './common.js';

/** @type {{admin: boolean, pin: boolean}|null} */
let cached = null;
let prompting = false;

export async function authStatus(force = false) {
  if (cached && !force) return cached;
  try {
    cached = /** @type {any} */ (await getJSON('/api/auth/status'));
  } catch {
    cached = { admin: false, pin: false };
  }
  return /** @type {{admin: boolean, pin: boolean}} */ (cached);
}

/** @returns {Promise<boolean>} */
export async function unlock() {
  if (prompting) return false;
  prompting = true;
  try {
    const status = await authStatus(true);
    if (status.admin) return true;
    const hint = status.pin ? '输入管理 PIN' : '输入管理令牌（启动终端里那串）';
    const value = window.prompt(hint);
    if (value == null || !value.trim()) return false;
    try {
      await postJSON('/api/auth/login', { pin: value.trim() });
      location.reload();
      return true;
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
      return false;
    }
  } finally {
    prompting = false;
  }
}

async function lock() {
  try {
    await postJSON('/api/auth/logout', {});
  } finally {
    location.reload();
  }
}

async function manage() {
  const change = window.confirm('点「确定」修改管理 PIN；点「取消」立即锁定这台设备。');
  if (!change) {
    await lock();
    return;
  }
  const next = window.prompt('设置管理 PIN（4–32 位；留空表示关闭 PIN）', '');
  if (next == null) return;
  const pin = next.trim();
  if (pin && (pin.length < 4 || pin.length > 32)) {
    window.alert('PIN 长度需要 4–32 位');
    return;
  }
  try {
    await postJSON('/api/auth/pin', { pin });
    window.alert(pin ? '已设置 PIN，其他设备可用 PIN 解锁' : '已关闭 PIN');
    location.reload();
  } catch (err) {
    window.alert(err instanceof Error ? err.message : String(err));
  }
}

export async function mountAuthButton() {
  const status = await authStatus(true);
  document.body.dataset.admin = status.admin ? '1' : '0';
  document.body.classList.toggle('is-guest', !status.admin);

  const host = document.querySelector('.topbar-actions');
  if (!(host instanceof HTMLElement)) return;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ghost-btn auth-btn';
  btn.title = status.admin ? '已解锁：管理 PIN / 锁定此设备' : '需要解锁管理权限';
  btn.innerHTML = `${icon(status.admin ? 'unlock' : 'lock')}<span class="hide-xs">${status.admin ? '管理' : '解锁'}</span>`;
  btn.addEventListener('click', () => {
    if (status.admin) void manage();
    else void unlock();
  });
  host.append(btn);
}

window.addEventListener('auth:required', () => {
  void unlock();
});

if (document.querySelector('.topbar-actions')) {
  void mountAuthButton();
}
