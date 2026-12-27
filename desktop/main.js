/**
 * 桌面端 Electron 入口（0.4.5-beta.1 起）：
 * - 普通模式：加载 app-main.js（壳子主逻辑由 appearance / app-update / tools / tray-float / ipc 等模块组成）
 * - `--dsh-update-helper=<config>`：安装期间的独立更新小窗（不加载主程序，不占主程序单实例锁）
 */
import { app } from 'electron';

const helperArg = process.argv.find((arg) => arg.startsWith('--dsh-update-helper='));

if (helperArg) {
  const configPath = helperArg.slice('--dsh-update-helper='.length);
  import('./update-helper.js')
    .then((mod) => mod.runUpdateHelper(configPath))
    .catch((err) => {
      console.error('[dsh-mikan] update helper failed:', err && err.message ? err.message : err);
      try { app.quit(); } catch { /* ignore */ }
    });
} else {
  import('./app-main.js').catch((err) => {
    console.error('[dsh-mikan] main failed to load:', err && err.stack ? err.stack : err);
    try { app.quit(); } catch { /* ignore */ }
  });
}
