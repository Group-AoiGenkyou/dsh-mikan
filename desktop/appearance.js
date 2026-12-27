/**
 * 0.4.5-beta.1：从 app-main.js 抽出的外观偏好（主题 / 背景 / ui-prefs）与对应 IPC。
 * 只属于桌面端壳子；不改共享 core / 插件端。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { zhError } from '../lib/zh.js';

const UI_THEMES = ['default', 'midnight', 'sakura', 'mint', 'paper'];
const UI_DEFAULTS = {
  theme: 'default', accent: '', background: '', bgFit: 'cover', bgBlur: 0, bgDim: 35, cardOpacity: 92,
  // 悬浮窗对话框外观（背景默认关闭；默认不跟随主窗口，可单独上传图片，跟随主窗口需要手动勾选）
  floatBgEnabled: false, floatBgSource: 'custom', floatBackground: '',
  floatBgCrop: { x: 0, y: 0, w: 1, h: 1 }, floatBgBlur: 6, floatBgDim: 35, floatCardOpacity: 92,
};
const UI_BG_RE = /^ui-background\.(png|jpe?g|webp|gif|bmp)$/i;
const FLOAT_BG_RE = /^float-background\.(png|jpe?g|webp|gif|bmp)$/i;

function clampNum(v, min, max, def) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.round(n)));
}
function sanitizeCrop(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  let x = Number(r.x); let y = Number(r.y); let w = Number(r.w); let h = Number(r.h);
  if (![x, y, w, h].every(Number.isFinite)) return { x: 0, y: 0, w: 1, h: 1 };
  w = Math.max(0.05, Math.min(1, w));
  h = Math.max(0.05, Math.min(1, h));
  x = Math.max(0, Math.min(1 - w, x));
  y = Math.max(0, Math.min(1 - h, y));
  const r4 = (n) => Math.round(n * 10000) / 10000;
  return { x: r4(x), y: r4(y), w: r4(w), h: r4(h) };
}
function sanitizeUiPrefs(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    theme: UI_THEMES.includes(r.theme) ? r.theme : 'default',
    accent: /^#[0-9a-fA-F]{6}$/.test(String(r.accent || '')) ? String(r.accent).toLowerCase() : '',
    background: typeof r.background === 'string' && UI_BG_RE.test(r.background) ? r.background : '',
    bgFit: ['cover', 'contain', 'tile'].includes(r.bgFit) ? r.bgFit : 'cover',
    bgBlur: clampNum(r.bgBlur, 0, 24, 0),
    bgDim: clampNum(r.bgDim, 0, 80, 35),
    cardOpacity: clampNum(r.cardOpacity, 40, 100, 92),
    floatBgEnabled: r.floatBgEnabled === true,
    floatBgSource: ['main', 'custom'].includes(r.floatBgSource) ? r.floatBgSource : 'custom',
    floatBackground: typeof r.floatBackground === 'string' && FLOAT_BG_RE.test(r.floatBackground) ? r.floatBackground : '',
    floatBgCrop: sanitizeCrop(r.floatBgCrop),
    floatBgBlur: clampNum(r.floatBgBlur, 0, 24, 6),
    floatBgDim: clampNum(r.floatBgDim, 0, 80, 35),
    floatCardOpacity: clampNum(r.floatCardOpacity, 40, 100, 92),
  };
}

export function createAppearance({ baseDir, dialog, getMainWindow }) {
  const prefFile = path.join(baseDir, 'ui-prefs.json');
  let uiPrefs = { ...UI_DEFAULTS, floatBgCrop: { ...UI_DEFAULTS.floatBgCrop } };

  function load() {
    try { uiPrefs = sanitizeUiPrefs(JSON.parse(fs.readFileSync(prefFile, 'utf8'))); }
    catch { uiPrefs = { ...UI_DEFAULTS, floatBgCrop: { ...UI_DEFAULTS.floatBgCrop } }; }
    if (uiPrefs.background && !fs.existsSync(path.join(baseDir, uiPrefs.background))) uiPrefs.background = '';
    if (uiPrefs.floatBackground && !fs.existsSync(path.join(baseDir, uiPrefs.floatBackground))) uiPrefs.floatBackground = '';
  }
  function persist() {
    try { fs.mkdirSync(baseDir, { recursive: true }); fs.writeFileSync(prefFile, JSON.stringify(uiPrefs, null, 2), 'utf8'); } catch { /* ignore */ }
  }
  function payload() {
    const bg = uiPrefs.background && fs.existsSync(path.join(baseDir, uiPrefs.background))
      ? pathToFileURL(path.join(baseDir, uiPrefs.background)).href : '';
    const fbg = uiPrefs.floatBackground && fs.existsSync(path.join(baseDir, uiPrefs.floatBackground))
      ? pathToFileURL(path.join(baseDir, uiPrefs.floatBackground)).href : '';
    return { ...uiPrefs, backgroundUrl: bg, floatBackgroundUrl: fbg };
  }
  function removeUiBackgroundFiles() {
    try {
      for (const f of fs.readdirSync(baseDir)) {
        if (UI_BG_RE.test(f)) { try { fs.unlinkSync(path.join(baseDir, f)); } catch { /* ignore */ } }
      }
    } catch { /* ignore */ }
  }
  function removeFloatBackgroundFiles() {
    try {
      for (const f of fs.readdirSync(baseDir)) {
        if (FLOAT_BG_RE.test(f)) { try { fs.unlinkSync(path.join(baseDir, f)); } catch { /* ignore */ } }
      }
    } catch { /* ignore */ }
  }
  function getPrefs() { return uiPrefs; }
  function replacePrefs(next) { uiPrefs = sanitizeUiPrefs(next); return uiPrefs; }

  function registerIpc(handle) {
    handle('ui:get', () => ({ ok: true, prefs: payload() }));
    handle('ui:set', async (_event, patch = {}) => {
      const clean = patch && typeof patch === 'object' ? { ...patch } : {};
      delete clean.background; delete clean.backgroundUrl; delete clean.floatBackground; delete clean.floatBackgroundUrl;
      const sourceChanged = Object.prototype.hasOwnProperty.call(clean, 'floatBgSource') && clean.floatBgSource !== uiPrefs.floatBgSource;
      const next = { ...uiPrefs, ...clean, background: uiPrefs.background, floatBackground: uiPrefs.floatBackground };
      if (sourceChanged) next.floatBgCrop = { x: 0, y: 0, w: 1, h: 1 };
      uiPrefs = sanitizeUiPrefs(next);
      persist();
      return { ok: true, prefs: payload() };
    });
    const pickImage = async (title, prefix, removeFiles, afterPick) => {
      try {
        const r = await dialog.showOpenDialog(getMainWindow(), {
          title, properties: ['openFile'],
          filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
        });
        if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: true, canceled: true, prefs: payload() };
        const src = r.filePaths[0];
        const ext = path.extname(src).toLowerCase();
        if (!['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(ext)) return { ok: false, reason: '只支持 png / jpg / webp / gif / bmp 图片' };
        const st = fs.statSync(src);
        if (st.size > 30 * 1024 * 1024) return { ok: false, reason: '图片太大（最大 30 MB），请换一张小一点的图片' };
        fs.mkdirSync(baseDir, { recursive: true });
        removeFiles();
        const name = prefix + ext;
        fs.copyFileSync(src, path.join(baseDir, name));
        afterPick(name);
        persist();
        return { ok: true, prefs: payload() };
      } catch (err) {
        return { ok: false, reason: title + '失败：' + zhError(err) };
      }
    };
    handle('ui:pickBackground', () => pickImage('选择背景图片', 'ui-background', removeUiBackgroundFiles, (name) => {
      uiPrefs.background = name;
      if (uiPrefs.floatBgSource === 'main') uiPrefs.floatBgCrop = { x: 0, y: 0, w: 1, h: 1 };
    }));
    handle('ui:clearBackground', () => {
      removeUiBackgroundFiles();
      uiPrefs.background = '';
      if (uiPrefs.floatBgSource === 'main') uiPrefs.floatBgCrop = { x: 0, y: 0, w: 1, h: 1 };
      persist();
      return { ok: true, prefs: payload() };
    });
    handle('ui:pickFloatBackground', () => pickImage('选择悬浮窗背景图片', 'float-background', removeFloatBackgroundFiles, (name) => {
      uiPrefs.floatBackground = name;
      uiPrefs.floatBgSource = 'custom';
      uiPrefs.floatBgCrop = { x: 0, y: 0, w: 1, h: 1 };
    }));
    handle('ui:clearFloatBackground', () => {
      removeFloatBackgroundFiles();
      uiPrefs.floatBackground = '';
      uiPrefs.floatBgCrop = { x: 0, y: 0, w: 1, h: 1 };
      persist();
      return { ok: true, prefs: payload() };
    });
    handle('ui:reset', () => {
      removeUiBackgroundFiles();
      removeFloatBackgroundFiles();
      uiPrefs = { ...UI_DEFAULTS, floatBgCrop: { ...UI_DEFAULTS.floatBgCrop } };
      persist();
      return { ok: true, prefs: payload() };
    });
  }

  return {
    load, persist, payload, getPrefs, replacePrefs, sanitize: sanitizeUiPrefs, loadUiPrefs: load, persistUiPrefs: persist,
    uiPrefsPayload: payload, registerIpc, defaults: UI_DEFAULTS,
  };
}
