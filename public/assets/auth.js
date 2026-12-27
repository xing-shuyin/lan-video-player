// 管理权限的前端部分：顶栏锁图标、解锁提示、401 自动拦截。
// 服务端才是最终防线；这里只负责把"需要解锁"变成一次可完成的交互。
import { getJSON, postJSON, icon, store, savedAdminToken, saveAdminToken } from './common.js';

/** 上次确认过的解锁状态：只用来决定顶栏按钮先画成「管理」还是「解锁」，不是凭据 */
const SEEN_KEY = 'lanplay:admin-seen';

/** @type {{admin: boolean, pin: boolean}|null} */
let cached = null;
let prompting = false;

/**
 * 顶栏那个按钮：先在 HTML 里占好位置，这里只换图标和文字。
 * 以前是拿到状态后 append 一个，可它比页面晚一步冒出来，右边一排按钮会跟着跳一下。
 * @param {boolean} admin
 * @param {boolean} pin 是否已设置访问密码（没设时按钮就是「设密码」入口）
 */
function paintAuthButton(admin, pin) {
  const btn = document.getElementById('authBtn');
  if (!(btn instanceof HTMLButtonElement)) return;
  // 没设密码时站点完全开放，按钮只负责「设密码」，不画成已解锁的管理菜单
  const next = !pin ? 'setup' : admin ? 'admin' : 'guest';
  if (btn.dataset.state === next) return; // 状态没变就别重画，避免无谓的 DOM 替换
  btn.dataset.state = next;
  if (!pin) {
    btn.title = '设置访问密码（当前无密码）';
    btn.setAttribute('aria-label', '设置访问密码');
  } else if (admin) {
    btn.title = '已解锁：访问密码 / 锁定此设备';
    btn.setAttribute('aria-label', '管理权限：已解锁');
  } else {
    btn.title = '需要输入访问密码';
    btn.setAttribute('aria-label', '输入访问密码');
  }
  const label = !pin ? '设密码' : admin ? '管理' : '解锁';
  btn.innerHTML = `${icon(admin ? 'unlock' : 'lock')}<span class="hide-xs">${label}</span>`;
}

/**
 * 这个值能不能直接当 Bearer 用？访问密码不行，只有真令牌值得记下来
 * @param {string} value
 */
async function worksAsToken(value) {
  try {
    const res = await fetch('/api/auth/status', {
      headers: { Authorization: `Bearer ${value}` },
      cache: 'no-store',
    });
    const data = /** @type {any} */ (await res.json().catch(() => ({})));
    return data?.admin === true;
  } catch {
    return false;
  }
}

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
    const hint = status.pin ? '输入访问密码（或管理令牌）' : '输入管理令牌（启动终端里那串，会记在这台设备上）';
    const value = window.prompt(hint);
    if (value == null || !value.trim()) return false;
    const typed = value.trim();
    try {
      await postJSON('/api/auth/login', { pin: typed });
      // 令牌记在 localStorage 里，每个请求都带上：
      // 这样即使浏览器把 cookie 清掉（无痕、换端口、第三方拦截）也不用再填一次
      if (await worksAsToken(typed)) saveAdminToken(typed);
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
  // 先忘掉记住的令牌与上次的解锁状态，否则 Bearer / 预画会把刚锁上的设备顶回去
  saveAdminToken('');
  store.set(SEEN_KEY, false);
  try {
    await postJSON('/api/auth/logout', {});
  } finally {
    location.reload();
  }
}

/** 修改管理令牌：换掉后旧令牌、旧分享链接同时失效，当前设备自动记住新的 */
async function setToken() {
  const next = window.prompt('设置管理令牌（4–128 位，不能含空格；留空表示不改）', '');
  if (next == null) return;
  const token = next.trim();
  if (!token) return;
  if (token.length < 4 || token.length > 128) {
    window.alert('管理令牌长度需要 4–128 位');
    return;
  }
  if (/\s/.test(token)) {
    window.alert('管理令牌不能包含空格或换行');
    return;
  }
  try {
    await postJSON('/api/auth/token', { token });
    saveAdminToken(token);
    window.alert('已更换管理令牌，旧令牌和旧分享链接已失效');
    location.reload();
  } catch (err) {
    window.alert(err instanceof Error ? err.message : String(err));
  }
}

/** 设置 / 关闭访问密码（设了就是全站锁；只在菜单里显式点开，不会顺手把人锁在外面） */
async function setPin() {
  const next = window.prompt('设置访问密码（4–32 位，全站生效；留空表示关闭）', '');
  if (next == null) return;
  const pin = next.trim();
  if (pin && (pin.length < 4 || pin.length > 32)) {
    window.alert('访问密码长度需要 4–32 位');
    return;
  }
  try {
    await postJSON('/api/auth/pin', { pin });
    window.alert(pin ? '已设置访问密码：之后打开页面需要先输入（这台设备已登录）' : '已关闭访问密码，页面恢复公开');
    location.reload();
  } catch (err) {
    window.alert(err instanceof Error ? err.message : String(err));
  }
}

/**
 * 已解锁时点按钮不是直接弹窗，而是开一个小菜单：改 PIN / 锁定两个动作分开。
 * 以前是「确定=改 PIN，取消=锁定」，手滑取消一下就把自己锁在外面，只能再填令牌。
 * @param {HTMLButtonElement} btn
 */
function attachAuthMenu(btn) {
  const wrap = document.createElement('div');
  wrap.className = 'auth-wrap';
  btn.replaceWith(wrap);
  wrap.append(btn);

  const menu = document.createElement('div');
  menu.className = 'menu menu--pop';
  menu.id = 'authMenu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  menu.innerHTML = `
    <button class="menu-item" type="button" role="menuitem" data-act="token">${icon('key')}<span>修改管理令牌</span></button>
    <button class="menu-item" type="button" role="menuitem" data-act="pin">${icon('lock')}<span>设置 / 修改访问密码</span></button>
    <div class="menu-sep"></div>
    <button class="menu-item menu-item--danger" type="button" role="menuitem" data-act="lock">${icon('unlock')}<span>锁定这台设备</span></button>`;
  wrap.append(menu);

  const close = () => {
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  };
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const status = await authStatus(true);
    if (!status.pin) {
      void setPin();
      return;
    }
    if (!status.admin) {
      void unlock();
      return;
    }
    menu.hidden = !menu.hidden;
    btn.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
  });
  btn.setAttribute('aria-haspopup', 'menu');
  btn.setAttribute('aria-controls', 'authMenu');

  menu.addEventListener('click', (e) => {
    const item = e.target instanceof Element ? e.target.closest('[data-act]') : null;
    if (!(item instanceof HTMLElement)) return;
    close();
    if (item.dataset.act === 'pin') void setPin();
    else if (item.dataset.act === 'token') void setToken();
    else void lock();
  });
  document.addEventListener('click', close);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
}

export async function mountAuthButton() {
  const btn = document.getElementById('authBtn');
  const button = btn instanceof HTMLButtonElement ? btn : null;
  // 只要这台设备曾经验过管理员，就按已解锁画：
  // 凭据是令牌或「上次确实生效」，两者都只影响画法，服务端照样每次校验
  const unlockedBefore = Boolean(savedAdminToken()) || store.get(SEEN_KEY, false) === true;
  if (unlockedBefore) {
    document.body.dataset.admin = '1';
    document.body.classList.remove('is-guest');
  }
  if (button) {
    paintAuthButton(unlockedBefore, true);
    attachAuthMenu(button);
  }

  const status = await authStatus(true);
  document.body.dataset.admin = status.admin ? '1' : '0';
  document.body.classList.toggle('is-guest', !status.admin);
  paintAuthButton(status.admin, status.pin);
  store.set(SEEN_KEY, status.admin);
  // 令牌被换掉（.data/auth.json 改过）就别留着反复试错
  if (!status.admin && savedAdminToken()) saveAdminToken('');
}

window.addEventListener('auth:required', () => {
  void unlock();
});

// 访客状态下顶栏工具不隐藏（按钮数量固定），点一下就去解锁，而不是弹 401
// 用捕获阶段：抢在页面自己的 click 处理（重扫 / 上传 / 档案）之前拦住
document.addEventListener(
  'click',
  (e) => {
    if (!document.body.classList.contains('is-guest')) return;
    const hit = e.target instanceof Element ? e.target.closest('[data-admin-only]') : null;
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    void unlock();
  },
  true,
);

// 没顶栏的页面（播放页）也要拿到登录态：改名 / 删除这些菜单项靠 body.is-guest 藏
void mountAuthButton();
