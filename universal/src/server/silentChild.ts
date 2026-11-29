import { createRequire, syncBuiltinESMExports } from 'node:module';

/**
 * 全局静默子进程（Windows）
 *
 * 用户要求：星巢只露出一个主程序界面，**任何子进程都不许弹出终端窗口**
 * （ComfyUI / Blender / Ollama / aria2c / whisper / modelctl / taskkill … 全部后台跑）。
 *
 * 做法：在服务端启动最早期给 `node:child_process` 打补丁——
 * 所有 `spawn / exec / execFile / fork / spawnSync / execSync / execFileSync`
 * 在没有显式传 `windowsHide` 时，一律补成 `true`。
 *
 * 两个例外保持原样：
 * 1. 调用方**显式**写了 `windowsHide: false`（例如启动 Blender GUI —— GUI 程序需要自己的窗口，
 *    这里 false 只是"不隐藏"，并不会产生控制台）；
 * 2. 非 Windows 平台不动。
 *
 * 用 `syncBuiltinESMExports()` 把补丁同步到 ESM 的具名导入（`import { spawn } from 'node:child_process'`），
 * 否则各模块拿到的仍是未打补丁的原函数。
 */

const targets = ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync'] as const;

export function installSilentChildDefaults(): { patched: string[]; platform: string } {
  const patched: string[] = [];
  if (process.platform !== 'win32') return { patched, platform: process.platform };

  const require = createRequire(import.meta.url);
  const cp = require('node:child_process') as Record<string, unknown> & {
    __starnestSilent?: boolean;
  };
  if (cp.__starnestSilent) return { patched: ['(already installed)'], platform: process.platform };

  for (const name of targets) {
    const original = cp[name];
    if (typeof original !== 'function') continue;
    const wrapped = function (...args: unknown[]) {
      const last = args.length - 1;
      const tail = args[last];
      if (tail && typeof tail === 'object' && !Array.isArray(tail)) {
        const options = tail as Record<string, unknown>;
        // 只补「没写」的情况；显式 false 尊重调用方（Blender GUI）
        if (options.windowsHide === undefined) {
          args[last] = { ...options, windowsHide: true };
        }
      } else {
        // 没有 options 参数 → 追加一个
        args.push({ windowsHide: true });
      }
      return (original as (...a: unknown[]) => unknown).apply(cp, args);
    };
    Object.defineProperty(wrapped, 'name', { value: name });
    cp[name] = wrapped;
    patched.push(name);
  }

  cp.__starnestSilent = true;
  syncBuiltinESMExports();
  return { patched, platform: process.platform };
}
