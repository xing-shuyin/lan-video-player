// 播放器公共 UI：toast、手势 HUD、剪贴板降级。
// 只放「多个页面/多个功能都会用到」的东西，避免 watch.js 继续膨胀。
import { esc } from './common.js';

/**
 * 在指定容器里弹一条短提示
 * @param {HTMLElement} host
 */
export function createToast(host) {
  /** @param {string} message */
  return function toast(message) {
    const node = document.createElement('div');
    node.className = 'toast';
    node.textContent = message;
    host.appendChild(node);
    window.setTimeout(() => {
      node.style.transition = 'opacity .25s, transform .25s';
      node.style.opacity = '0';
      node.style.transform = 'translateY(-6px)';
      window.setTimeout(() => node.remove(), 260);
    }, 2000);
  };
}

/**
 * 屏幕中央的手势反馈浮层（快进 / 音量 / 亮度 / 倍速）
 * @param {HTMLElement} host
 */
export function createHud(host) {
  const node = document.createElement('div');
  node.className = 'hud';
  node.hidden = true;
  node.setAttribute('aria-hidden', 'true');
  host.appendChild(node);

  /** @type {number|undefined} */
  let hideTimer;
  /** @type {number|undefined} */
  let removeTimer;

  /**
   * @param {{ icon?: string, text: string, sub?: string }} view icon 必须是本地生成的受信任 SVG
   * @param {number} [ms]
   */
  function show(view, ms = 900) {
    node.innerHTML =
      (view.icon ? `<div class="hud-icon">${view.icon}</div>` : '') +
      `<div class="hud-text">${esc(view.text)}</div>` +
      (view.sub ? `<div class="hud-sub">${esc(view.sub)}</div>` : '');
    node.hidden = false;
    // 强制回流，保证连续两次手势的淡入动画都会重放
    void node.offsetWidth;
    node.classList.add('is-visible');
    if (hideTimer) window.clearTimeout(hideTimer);
    if (removeTimer) window.clearTimeout(removeTimer);
    hideTimer = window.setTimeout(() => {
      node.classList.remove('is-visible');
      removeTimer = window.setTimeout(() => {
        node.hidden = true;
      }, 220);
    }, ms);
  }

  function hide() {
    if (hideTimer) window.clearTimeout(hideTimer);
    if (removeTimer) window.clearTimeout(removeTimer);
    node.classList.remove('is-visible');
    node.hidden = true;
  }

  return { show, hide };
}

/**
 * 复制文本。HTTP 局域网不是安全上下文，navigator.clipboard 不可用，
 * 这时交给调用方决定怎么展示（返回 false）。
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyText(text) {
  if (!text) return false;
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 用户拒绝授权 / 浏览器策略，走降级 */
    }
  }
  return false;
}
