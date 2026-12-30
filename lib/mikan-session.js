/**
 * Mikan authenticated session (beta4).
 *
 * The public site only accepts login on the canonical https://mikanani.me
 * origin. This client keeps the auth/antiforgery cookies in memory only;
 * credential persistence is the desktop shell's responsibility (safeStorage).
 */
import { fetchText } from './net.js';
import { MIKAN_OUTSIDE } from './constants.js';

export const MIKAN_LOGIN_PATH = '/Account/Login?ReturnUrl=%2FHome%2FMyBangumi';

/** Extract the hidden ASP.NET antiforgery token from the login page. */
export function extractMikanAntiForgeryToken(html) {
  const raw = String(html || '');
  const m = raw.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/)
    || raw.match(/value="([^"]+)"[^>]*name="__RequestVerificationToken"/);
  return m ? m[1] : '';
}

/**
 * Create an in-memory Mikan login session.
 * @param {{base?:string, proxy?:string, timeout?:number, fetchImpl?:Function}} [opts]
 */
export function createMikanSession({ base = MIKAN_OUTSIDE, proxy = '', timeout = 20000, fetchImpl = fetchText } = {}) {
  const root = String(base || MIKAN_OUTSIDE).replace(/\/+$/, '');
  const jar = new Map();
  let authenticated = false;
  let username = '';

  function absorbHeaders(headers = {}) {
    const raw = headers['set-cookie'] || headers['Set-Cookie'];
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    for (const line of list) {
      const pair = String(line).split(';')[0];
      const i = pair.indexOf('=');
      if (i <= 0) continue;
      const key = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (value) jar.set(key, value); else jar.delete(key);
    }
  }

  function cookieHeader() {
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async function request(pathname, opts = {}) {
    let currentUrl = /^https?:\/\//i.test(pathname) ? pathname : root + pathname;
    let method = opts.method || 'GET';
    let body = opts.body;
    const baseHeaders = { ...(opts.headers || {}) };
    for (let hop = 0; hop <= 5; hop += 1) {
      const headers = { ...baseHeaders };
      const cookie = cookieHeader();
      if (cookie) headers.Cookie = cookie;
      const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
      if (body !== undefined && !hasContentType) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      let res;
      let lastErr;
      for (let attempt = 0; attempt < 4 && !res; attempt += 1) {
        try {
          res = await fetchImpl(currentUrl, { proxy, timeout, method, body, headers, redirects: 0 });
        } catch (err) {
          lastErr = err;
          if (attempt < 3) await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
        }
      }
      if (!res) {
        throw new Error('无法连接蜜柑登录服务：' + String(lastErr && lastErr.message ? lastErr.message : lastErr).slice(0, 120));
      }
      absorbHeaders(res.headers || {});
      const status = Number(res.status) || 0;
      const loc = res.headers && (res.headers.location || res.headers.Location);
      if ([301, 302, 303, 307, 308].includes(status) && loc && hop < 5) {
        const nextUrl = new URL(String(loc), currentUrl);
        const rootUrl = new URL(root);
        if (nextUrl.origin !== rootUrl.origin) throw new Error('蜜柑登录跳转到了其他站点，已拒绝');
        currentUrl = nextUrl.href;
        if (status === 303 || (status === 302 && method === 'POST')) { method = 'GET'; body = undefined; }
        continue;
      }
      return { ...res, status, url: currentUrl };
    }
    throw new Error('蜜柑登录重定向次数过多');
  }

  return {
    base: root,
    get authenticated() { return authenticated; },
    get username() { return username; },
    getInfo() { return { base: root, authenticated, username }; },

    /** Log in with Mikan credentials; cookies stay in memory. */
    async login(user, pass) {
      const u = String(user === undefined || user === null ? '' : user).trim();
      const p = String(pass === undefined || pass === null ? '' : pass);
      if (!u || !p) throw new Error('请输入蜜柑用户名和密码');
      jar.clear();
      authenticated = false;
      username = '';
      const page = await request(MIKAN_LOGIN_PATH, { method: 'GET' });
      if (page.status !== 200) throw new Error(`蜜柑登录页异常：HTTP ${page.status}`);
      const token = extractMikanAntiForgeryToken(page.body);
      if (!token) throw new Error('未找到蜜柑登录防伪令牌（站点可能已改版）');
      const form = new URLSearchParams({
        UserName: u,
        Password: p,
        RememberMe: 'false',
        __RequestVerificationToken: token,
      }).toString();
      const res = await request(MIKAN_LOGIN_PATH, {
        method: 'POST',
        body: form,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: root + MIKAN_LOGIN_PATH,
          Origin: root,
        },
      });
      const loggedIn = res.status === 200
        && /Account\/Logout|退出/.test(res.body || '')
        && !/\/Account\/Login/i.test(res.url || '');
      if (!loggedIn) {
        authenticated = false;
        throw new Error('蜜柑登录失败：请检查用户名或密码（或稍后再试）');
      }
      authenticated = true;
      username = u;
      return { ok: true, username: u };
    },

    /** Authenticated GET; expiry redirect is detected and reported as relogin needed. */
    async get(pathname) {
      const res = await request(pathname, { method: 'GET' });
      if (res.status !== 200) throw new Error(`mikan ${pathname} => HTTP ${res.status}`);
      if (/\/Account\/Login/i.test(res.url || '')) {
        authenticated = false;
        throw new Error('蜜柑登录已失效，请重新登录');
      }
      return res.body;
    },

    /** Clear the in-memory session only (desktop clears persisted credentials separately). */
    logout() {
      authenticated = false;
      username = '';
      jar.clear();
      return { ok: true };
    },
  };
}
