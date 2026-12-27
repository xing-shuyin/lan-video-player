/**
 * 访问门判定：没设访问密码 = 开放模式（全都放行）；设了密码 = 全站锁。
 * 纯函数，不读磁盘；调用方把 auth.hasPin() 的当前值传进来。
 */

/** 静态页面与前端资源：全站锁也放行，否则解锁框本身都加载不出来
 * @param {string} pathname
 */
function isStatic(pathname) {
  return !(
    pathname.startsWith('/api/') ||
    pathname.startsWith('/media/') ||
    pathname.startsWith('/thumb/') ||
    pathname.startsWith('/preview/') ||
    pathname.startsWith('/rendition/') ||
    pathname.startsWith('/hls/')
  );
}

/**
 * @param {string} method
 * @param {string} pathname
 * @param {boolean} locked 是否已设置访问密码
 */
export function needsAuth(method, pathname, locked) {
  // 没设密码就是开放模式：同一局域网里的设备都能浏览、导入、删除
  if (!locked) return false;
  if (isStatic(pathname)) return false;
  if (pathname === '/api/health') return false;
  if (pathname === '/api/auth/status' || pathname === '/api/auth/login' || pathname === '/api/auth/logout') return false;
  return true;
}
