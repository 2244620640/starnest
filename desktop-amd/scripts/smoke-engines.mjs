#!/usr/bin/env node
/**
 * 星巢 StarNest — 本地引擎启动器冒烟测试（app.inject + 临时 STARNEST_ROOT + 临时端口）
 *
 * 覆盖：
 *   1. GET /api/engines（配置 + comfyui/blender/qwen27b/swift15 四个状态，本地模型带 contextTokens/vramGb）
 *   2. 配置读写与校验（端口 1024–65535、路径存在、ComfyUI 目录必须有 main.py、
 *      参数不允许 --listen/--port、本地模型地址 URL 校验、kv engine.config 持久化）
 *   3. POST /api/engines/detect（配置/env/常见路径候选 + 推荐值）
 *   4. 假 ComfyUI（临时 main.py 用 Node 直接跑一个 /system_stats 服务，python 用 node.exe 代打）：
 *      启动 → 状态 → 日志 → 重复启动幂等 → 停止 → 端口释放 → 再次 stop 幂等
 *   5. 外部实例：端口已有 ComfyUI 时 start 返回 ok=true/owned:false；stop 默认 409，force:true 才杀
 *   6. 端口被其它程序占用 → 409 中文错误
 *   7. 启动失败（假引擎故意退出）→ 5xx 中文原因 + status.logTail
 *   8. Blender 生命周期（用 node.exe 假替身测 start/status/logs/stop 与幂等）+ 错误校验
 *   9. 假 modelctl 控制台 + 假 OpenAI 后端：qwen27b/swift15 的 start/stop/switch/status/logs、
 *      modelctl 缺失（installed=false + 中文提示）、status --json 表格回退解析、
 *      GET /api/engines/conflicts、ComfyUI ↔ 本地模型互斥（409 / force 自动停）、
 *      启动成功自动 upsert qwen-local / swift-local 厂商
 *
 * 用法：
 *   node scripts/smoke-engines.mjs                 # 只跑假引擎（无副作用，临时目录自动清理）
 *   node scripts/smoke-engines.mjs --real          # 追加真实引擎验收：
 *                                                  #   ComfyUI: G:\ComfyUI-CPU（8195，不动 8190/8188）
 *                                                  #   Blender: G:\Blender\blender-4.2.23-windows-x64（GUI）
 *                                                  #   真实 modelctl.cmd status --json 只读解析（不 start/stop 任何大模型）
 *                                                  #   Qwen/Swift 的真实启动由 ops 同学单独执行，本脚本只读探测
 *
 * 说明：
 * - 脚本自己会 re-exec 一个带 tsx 的子进程来 import .ts 路由；对使用者的命令仍然是普通的 node。
 * - 临时 STARNEST_ROOT 由父进程创建、子进程退出后删除；真实引擎的日志也写在这个临时目录里。
 * - 退出码 0=全部通过，1=有失败。
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SCRIPT), '..');
const ARGV = process.argv.slice(2);
const CHILD = ARGV.includes('--child');
const REAL = ARGV.includes('--real');

/** 假 ComfyUI 默认版本号（断言用；不影响真实引擎） */
const FAKE_VERSION = '0.46.0-fake';

/** 真实引擎固定路径（本机实测；缺失时 --real 会明确报错） */
const REAL_COMFY_DIR = 'G:\\ComfyUI-CPU\\ComfyUI';
const REAL_COMFY_PYTHON = 'G:\\ComfyUI-CPU\\venv\\Scripts\\python.exe';
const REAL_COMFY_PORT = 8195;
const REAL_BLENDER = 'G:\\Blender\\blender-4.2.23-windows-x64\\blender.exe';
/** 真实模型控制台（只读 status；绝不在这里 start/stop 本地大模型） */
const REAL_MODELCTL = 'C:\\DSH_prj\\R9700_model\\控制台\\tools\\modelctl.cmd';
const REAL_QWEN_BASE = 'http://127.0.0.1:8000/v1';
const REAL_SWIFT_BASE = 'http://127.0.0.1:8080/v1';

/** 子进程里 import 的模块 / 清理句柄（失败时也要收干净） */
const cleanup = {
  servers: [],
  children: [],
  app: null,
  db: null,
};

if (!CHILD) {
  await mainParent();
} else {
  await runChild();
}

/* ================================================================== 父进程 */

/** 拿一个空闲端口（父进程给假 OpenAI 后端分配，写入假控制台配置） */
function freePortParent() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/**
 * 造假控制台：<root>\fake-console\{tools\modelctl.cmd, tools\fake-modelctl.mjs, tools\fake-backend.mjs,
 * config\models.json, config\ports.json, logs\}
 * 子进程里通过 STARNEST_MODELCTL 指向它，父进程退出后随临时目录一起清理。
 */
async function prepareFakeConsole(root) {
  const fakeCtlRoot = path.join(root, 'fake-console');
  const toolsDir = path.join(fakeCtlRoot, 'tools');
  const configDir = path.join(fakeCtlRoot, 'config');
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(path.join(fakeCtlRoot, 'logs'), { recursive: true });

  const qwenPort = await freePortParent();
  const swiftPort = await freePortParent();
  fs.writeFileSync(
    path.join(configDir, 'ports.json'),
    JSON.stringify({ qwen: qwenPort, swift: swiftPort }, null, 2),
    'utf8',
  );
  const models = [
    {
      id: 'qwen38-27b-vllm',
      label: 'Qwen3.8-27B MXFP4',
      sub: 'vLLM + radiance · WSL2 Docker · 192K 上下文（fake）',
      driver: 'vllm',
      enabled: true,
      host: '127.0.0.1',
      port: qwenPort,
      modelId: 'qwen3.8-27b',
      contextTokens: 196608,
      residentVramGb: 28,
      projectRoot: path.join(root, 'fake-qwen-project'),
      driverConfig: { wslDistro: 'QwenUbuntu', containerName: 'radiance' },
    },
    {
      id: 'strata-swift-15',
      label: 'Swift-1.5 IQ3_XXS',
      sub: 'Strata 引擎 · 原生 Windows · 256K 上下文（fake）',
      driver: 'strata',
      enabled: true,
      host: '127.0.0.1',
      port: swiftPort,
      modelId: 'swift-1.5-iq3_xxs',
      contextTokens: 262144,
      residentVramGb: 29,
      projectRoot: path.join(root, 'fake-swift-project'),
      driverConfig: { profilePath: '%LOCALAPPDATA%\\Strata\\install\\strata-swift-iq3_xxs.json' },
    },
  ];
  fs.writeFileSync(
    path.join(configDir, 'models.json'),
    JSON.stringify({ version: 2, note: 'smoke fake console', models }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(toolsDir, 'modelctl.cmd'),
    [
      '@echo off',
      `"${process.execPath}" "%~dp0fake-modelctl.mjs" %*`,
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(toolsDir, 'fake-modelctl.mjs'), fakeModelctlSource(), 'utf8');
  fs.writeFileSync(path.join(toolsDir, 'fake-backend.mjs'), fakeBackendSource(), 'utf8');
  return { fakeCtl: path.join(toolsDir, 'modelctl.cmd'), qwenPort, swiftPort };
}

/** 父进程：建临时 root + 假控制台 → 用 tsx 拉起子进程 → 清理临时目录与假后端进程 */
async function mainParent() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'starnest-engines-smoke-'));
  const fake = await prepareFakeConsole(root);
  console.log('\n\x1b[36m星巢 StarNest · 本地引擎启动器冒烟\x1b[0m');
  console.log(`  临时 STARNEST_ROOT：${root}`);
  console.log(`  假模型控制台：${fake.fakeCtl}`);
  console.log(`  假后端端口：qwen=${fake.qwenPort} swift=${fake.swiftPort}`);
  console.log(`  模式：${REAL ? '假引擎 + 真实 ComfyUI(8195)/Blender + 真实 modelctl 只读' : '假引擎（app.inject）'}\n`);

  const childArgs = ['--import', 'tsx', SCRIPT, '--child'];
  if (REAL) childArgs.push('--real');
  const child = spawn(process.execPath, childArgs, {
    cwd: REPO,
    stdio: 'inherit',
    env: {
      ...process.env,
      STARNEST_ROOT: root,
      STARNEST_LOG_LEVEL: 'silent',
      STARNEST_MODELCTL: fake.fakeCtl,
      FAKE_QWEN_PORT: String(fake.qwenPort),
      FAKE_SWIFT_PORT: String(fake.swiftPort),
    },
  });
  child.on('error', (err) => {
    console.error('无法启动冒烟子进程：', err.message);
    cleanupRoot(root);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    cleanupRoot(root);
    if (typeof code === 'number') process.exit(code);
    process.exit(signal ? 1 : 0);
  });
}

/** 清理假后端进程（假控制台启动的 detached Node 进程），再删临时 root */
function cleanupRoot(root) {
  try {
    const stateDir = path.join(root, 'fake-console', 'state');
    for (const name of fs.existsSync(stateDir) ? fs.readdirSync(stateDir) : []) {
      if (!name.endsWith('.pid')) continue;
      const pid = Number(fs.readFileSync(path.join(stateDir, name), 'utf8').trim());
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try {
        process.kill(pid);
      } catch {
        /* 已经退出 */
      }
    }
  } catch {
    /* 临时目录结构异常时忽略 */
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      console.log(`\n  临时目录已清理：${root}`);
      return;
    } catch (err) {
      if (attempt === 7) console.warn(`  临时目录清理失败（可手动删除）：${root} — ${err.message}`);
    }
  }
}

/* ================================================================== 子进程 */

async function runChild() {
  const root = process.env.STARNEST_ROOT;
  if (!root || !fs.existsSync(root)) {
    console.error('子进程缺少可用的 STARNEST_ROOT');
    process.exit(1);
  }
  const Fastify = (await import('fastify')).default;
  const routeModule = await import(new URL('../src/server/routes/engines.ts', import.meta.url).href);
  const dbModule = await import(new URL('../src/server/db.ts', import.meta.url).href);
  cleanup.db = dbModule.db;

  const app = Fastify({ logger: false });
  cleanup.app = app;
  await app.register(routeModule.default);
  await app.ready();

  const results = [];
  const fakeDir = path.join(root, 'fake-comfy');
  fs.mkdirSync(fakeDir, { recursive: true });
  const fakeMain = path.join(fakeDir, 'main.py');
  fs.writeFileSync(fakeMain, fakeComfyMainSource(), 'utf8');
  const fakeBlender = process.execPath;

  /** 假控制台分配的端口（父进程通过环境变量传入；假 modelctl 读 fake-console\config\ports.json） */
  const fakeQwenPort = Number(process.env.FAKE_QWEN_PORT);
  const fakeSwiftPort = Number(process.env.FAKE_SWIFT_PORT);
  if (!fakeQwenPort || !fakeSwiftPort) {
    console.error('缺少 FAKE_QWEN_PORT / FAKE_SWIFT_PORT（父进程没有准备假控制台）');
    process.exit(1);
  }
  const fakeQwenBase = `http://127.0.0.1:${fakeQwenPort}`;
  const fakeSwiftBase = `http://127.0.0.1:${fakeSwiftPort}`;
  const fakeConsoleLogDir = path.join(root, 'fake-console', 'logs');
  const fakeModelLog = (consoleId) => path.join(fakeConsoleLogDir, `model-${consoleId}.log`);
  const listProvidersDb = () => {
    try {
      return dbModule.listProviders();
    } catch {
      return [];
    }
  };

  /* ---------------------------------------------------------------- HTTP 小工具 */
  async function call(method, url, body) {
    const res = await app.inject({
      method,
      url,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    if (res.body) {
      try {
        data = JSON.parse(res.body);
      } catch {
        data = res.body;
      }
    }
    return { status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, data, text: res.body };
  }
  const get = (url) => call('GET', url);
  const post = (url, body) => call('POST', url, body ?? {});
  const put = (url, body) => call('PUT', url, body);

  /* ---------------------------------------------------------------- 断言 */
  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }
  const hasChinese = (text) => /[\u4e00-\u9fff]/.test(String(text ?? ''));
  function assertChineseError(res, expectedStatus, contains) {
    assert(
      res.status === expectedStatus,
      `预期 HTTP ${expectedStatus}，实际 ${res.status}：${String(res.text).slice(0, 300)}`,
    );
    assert(res.data && typeof res.data.error === 'string', `响应缺少 error 字段：${String(res.text).slice(0, 300)}`);
    assert(hasChinese(res.data.error), `error 不是中文：${res.data.error}`);
    if (contains) assert(res.data.error.includes(contains), `error 未包含「${contains}」：${res.data.error}`);
  }

  async function check(name, fn) {
    const startedAt = Date.now();
    try {
      const detail = await fn();
      results.push({ ok: true, name, ms: Date.now() - startedAt });
      console.log(`  \x1b[32m✓\x1b[0m ${name}  \x1b[90m${Date.now() - startedAt}ms\x1b[0m${detail ? `  ${detail}` : ''}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({ ok: false, name, ms: Date.now() - startedAt, error: message });
      console.log(`  \x1b[31m✗\x1b[0m ${name}\n      ${message}`);
    }
  }

  /* ---------------------------------------------------------------- 网络/进程小工具 */
  function freePort() {
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        server.close(() => resolve(port));
      });
    });
  }

  function listenServer(server, port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server));
    });
  }

  function closeServer(server) {
    return new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  function portListening(port) {
    return new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(600, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });
  }

  function pidAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code === 'EPERM';
    }
  }

  async function waitFor(fn, timeoutMs, intervalMs = 250) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      try {
        if (await fn()) return true;
      } catch {
        /* retry */
      }
      await sleep(intervalMs);
    }
    return false;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitHttpOk(url, timeoutMs) {
    return waitFor(
      async () => {
        const res = await fetch(url, { signal: AbortSignal.timeout(1200) });
        return res.ok;
      },
      timeoutMs,
      300,
    );
  }

  /** 统计临时 root 下某个引擎的日志文件数量 */
  function logFileCount(engine) {
    const dir = path.join(root, 'data', 'engines', 'logs');
    try {
      return fs.readdirSync(dir).filter((name) => name.startsWith(engine) && name.endsWith('.log')).length;
    } catch {
      return 0;
    }
  }

  /** 启动假 ComfyUI（独立进程），返回 child */
  function spawnFakeComfy(port, extraArgs = []) {
    const child = spawn(process.execPath, [fakeMain, '--port', String(port), ...extraArgs], {
      cwd: fakeDir,
      stdio: 'ignore',
      windowsHide: true,
    });
    cleanup.children.push(child);
    return child;
  }

  async function stopChild(child) {
    if (!child || child.exitCode !== null) return;
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await waitFor(() => child.exitCode !== null, 5_000, 100);
  }

  const fakeBase = (port) => `http://127.0.0.1:${port}`;

  /* ================================================================ 假引擎测试 */
  const fake = {};
  try {
    await check('GET /api/engines：默认配置 + comfyui/blender/qwen27b/swift15 四个状态', async () => {
      const res = await get('/api/engines');
      assert(res.ok, `HTTP ${res.status}`);
      assert(res.data.config && typeof res.data.config === 'object', '缺少 config');
      assert(res.data.config.comfyPort === 8190, `默认 comfyPort 应为 8190，实际 ${res.data.config.comfyPort}`);
      assert(Array.isArray(res.data.engines) && res.data.engines.length === 4, 'engines 应包含 4 项');
      const ids = res.data.engines.map((item) => item.id).sort();
      assert(ids.join(',') === 'blender,comfyui,qwen27b,swift15', `engines id 异常：${ids.join(',')}`);
      const comfy = res.data.engines.find((item) => item.id === 'comfyui');
      assert(comfy.port === 8190 && comfy.baseUrl === 'http://127.0.0.1:8190', 'comfyui 默认端口/地址异常');
      assert(comfy.title === 'ComfyUI', 'comfyui title 异常');
      const blender = res.data.engines.find((item) => item.id === 'blender');
      assert(blender.title === 'Blender', 'blender title 异常');
      const qwen = res.data.engines.find((item) => item.id === 'qwen27b');
      assert(qwen, '缺少 qwen27b');
      assert(qwen.title === 'Qwen3.8-27B MXFP4', `qwen27b title 异常：${qwen.title}`);
      assert(qwen.port === 8000 && qwen.baseUrl === 'http://127.0.0.1:8000/v1', `qwen27b 默认地址异常：${qwen.baseUrl}`);
      assert(qwen.modelId === 'qwen3.8-27b', `qwen27b modelId 异常：${qwen.modelId}`);
      assert(qwen.consoleId === 'qwen38-27b-vllm', `qwen27b consoleId 异常：${qwen.consoleId}`);
      assert(qwen.driver === 'vllm', `qwen27b driver 异常：${qwen.driver}`);
      assert(qwen.contextTokens === 196608, `qwen27b contextTokens 异常：${qwen.contextTokens}`);
      assert(qwen.vramGb === 28, `qwen27b vramGb 异常：${qwen.vramGb}`);
      const swift = res.data.engines.find((item) => item.id === 'swift15');
      assert(swift, '缺少 swift15');
      assert(swift.title === 'Swift-1.5 IQ3_XXS', `swift15 title 异常：${swift.title}`);
      assert(swift.port === 8080 && swift.baseUrl === 'http://127.0.0.1:8080/v1', `swift15 默认地址异常：${swift.baseUrl}`);
      assert(swift.modelId === 'swift-1.5-iq3_xxs', `swift15 modelId 异常：${swift.modelId}`);
      assert(swift.consoleId === 'strata-swift-15', `swift15 consoleId 异常：${swift.consoleId}`);
      assert(swift.contextTokens === 262144, `swift15 contextTokens 异常：${swift.contextTokens}`);
      assert(swift.vramGb === 29, `swift15 vramGb 异常：${swift.vramGb}`);
      return `config.comfyPort=${res.data.config.comfyPort} · ${ids.join(' + ')}`;
    });

    await check('配置校验：非法端口 400 中文错误', async () => {
      assertChineseError(await put('/api/engines/config', { comfyPort: 80 }), 400, '端口');
      assertChineseError(await put('/api/engines/config', { comfyPort: 70000 }), 400, '端口');
      assertChineseError(await put('/api/engines/config', { comfyPort: 'abc' }), 400, '端口');
      return '80 / 70000 / abc 均被拒绝';
    });

    await check('配置校验：不存在的目录 / Python / Blender 路径 400', async () => {
      assertChineseError(await put('/api/engines/config', { comfyDir: path.join(root, 'nope-comfy') }), 400, '不存在');
      assertChineseError(
        await put('/api/engines/config', { comfyPython: path.join(root, 'nope-python.exe') }),
        400,
        '不存在',
      );
      assertChineseError(
        await put('/api/engines/config', { blenderPath: path.join(root, 'nope-blender.exe') }),
        400,
        '不存在',
      );
      return '三类路径都做了存在性校验';
    });

    await check('配置校验：目录缺 main.py / 参数含 --port 或 --listen 被拒绝', async () => {
      const emptyDir = path.join(root, 'empty-comfy');
      fs.mkdirSync(emptyDir, { recursive: true });
      assertChineseError(await put('/api/engines/config', { comfyDir: emptyDir }), 400, 'main.py');
      assertChineseError(await put('/api/engines/config', { comfyArgs: '--port 8199' }), 400, '--port');
      assertChineseError(await put('/api/engines/config', { comfyArgs: '--listen 0.0.0.0' }), 400, '--listen');
      return '缺 main.py / --port / --listen 均被拒绝';
    });

    await check('配置校验：本地模型地址 / 控制台路径（非法 URL 与不存在的 modelctl 400）', async () => {
      assertChineseError(await put('/api/engines/config', { qwenBaseUrl: 'ftp://127.0.0.1/v1' }), 400, '地址');
      assertChineseError(await put('/api/engines/config', { swiftBaseUrl: 'not-a-url' }), 400, '地址');
      assertChineseError(
        await put('/api/engines/config', { localModelCtl: path.join(root, 'nope-modelctl.cmd') }),
        400,
        '不存在',
      );
      return 'qwenBaseUrl / swiftBaseUrl / localModelCtl 三类校验通过';
    });

    fake.port = await freePort();
    fake.occupiedPort = await freePort();
    fake.externalPort = await freePort();
    fake.crashPort = await freePort();

    await check('配置写入：comfy + Blender + 本地模型地址 持久化到 kv（URL 规范化）', async () => {
      const res = await put('/api/engines/config', {
        comfyDir: fakeDir,
        comfyPython: process.execPath,
        comfyArgs: '--cpu',
        comfyPort: fake.port,
        blenderPath: fakeBlender,
        qwenBaseUrl: fakeQwenBase,
        swiftBaseUrl: `${fakeSwiftBase}/v1/`,
      });
      assert(res.ok, `HTTP ${res.status}：${res.text.slice(0, 300)}`);
      assert(res.data.comfyDir === path.resolve(fakeDir), `comfyDir 未规范化：${res.data.comfyDir}`);
      assert(res.data.comfyPython === path.resolve(process.execPath), 'comfyPython 未保存');
      assert(res.data.comfyArgs === '--cpu', `comfyArgs 异常：${res.data.comfyArgs}`);
      assert(res.data.comfyPort === fake.port, `comfyPort 异常：${res.data.comfyPort}`);
      assert(res.data.qwenBaseUrl === `${fakeQwenBase}/v1`, `qwenBaseUrl 自动补 /v1 失败：${res.data.qwenBaseUrl}`);
      assert(res.data.swiftBaseUrl === `${fakeSwiftBase}/v1`, `swiftBaseUrl 去尾斜杠失败：${res.data.swiftBaseUrl}`);
      const read = await get('/api/engines/config');
      assert(read.data.comfyPort === fake.port && read.data.comfyDir === path.resolve(fakeDir), 'GET config 与写入不一致');
      assert(read.data.qwenBaseUrl === `${fakeQwenBase}/v1`, 'GET config 的 qwenBaseUrl 不一致');
      const row = cleanup.db.prepare("SELECT value FROM kv WHERE key = 'engine.config'").get();
      assert(row && typeof row.value === 'string', 'kv engine.config 没有写入');
      assert(row.value.includes('comfyDir') && row.value.includes('qwenBaseUrl'), 'kv engine.config 内容异常');
      return `port=${fake.port} · qwen=${read.data.qwenBaseUrl} · kv engine.config 已落库`;
    });

    await check('自动探测 detect：候选 + 推荐值 + { config, engines }（前端契约）', async () => {
      const res = await post('/api/engines/detect');
      assert(res.ok, `HTTP ${res.status}：${res.text.slice(0, 300)}`);
      const comfy = res.data.comfyui;
      assert(Array.isArray(comfy.dirs) && comfy.dirs.length > 0, 'comfyui.dirs 为空');
      const configuredDir = comfy.dirs.find((item) => item.source === 'config');
      assert(configuredDir && configuredDir.value === path.resolve(fakeDir), '候选里缺少配置的 ComfyUI 目录');
      assert(configuredDir.valid === true, '配置的 ComfyUI 目录应判定为 valid');
      assert(comfy.recommended.dir === path.resolve(fakeDir), `推荐目录异常：${comfy.recommended.dir}`);
      assert(comfy.recommended.python === path.resolve(process.execPath), `推荐 Python 异常：${comfy.recommended.python}`);
      assert(comfy.recommended.port === fake.port, '推荐端口异常');
      const blender = res.data.blender;
      assert(Array.isArray(blender.candidates) && blender.candidates.length > 0, 'blender.candidates 为空');
      assert(blender.recommended === path.resolve(process.execPath), `Blender 推荐值异常：${blender.recommended}`);
      // 前端 engineApi.detectEngines() 读的是 { config, engines }
      assert(res.data.config && res.data.config.comfyDir === path.resolve(fakeDir), 'detect 缺少推荐 config.comfyDir');
      assert(res.data.config.comfyPython === path.resolve(process.execPath), 'detect 缺少推荐 config.comfyPython');
      assert(res.data.config.blenderPath === path.resolve(process.execPath), 'detect 缺少推荐 config.blenderPath');
      assert(Array.isArray(res.data.engines) && res.data.engines.length === 4, 'detect.engines 应包含 4 项');
      const hi = res.data.engines.map((item) => item.id).sort().join(',');
      assert(hi === 'blender,comfyui,qwen27b,swift15', `detect.engines id 异常：${hi}`);
      return `comfyui ${comfy.dirs.length} 目录 / ${comfy.pythons.length} python · blender ${blender.candidates.length} 候选`;
    });

    await check('启动假 ComfyUI：ok/status.running/pid/port/version', async () => {
      const startedAt = Date.now();
      const res = await post('/api/engines/comfyui/start', {});
      const tookMs = Date.now() - startedAt;
      assert(res.ok, `启动失败 HTTP ${res.status}：${res.text.slice(0, 500)}`);
      assert(res.data.ok === true, `ok 应为 true：${res.text.slice(0, 300)}`);
      const status = res.data.status;
      assert(status.running === true, 'status.running 应为 true');
      assert(Number.isInteger(status.pid) && status.pid > 0, `status.pid 异常：${status.pid}`);
      assert(status.port === fake.port, `status.port 异常：${status.port}`);
      assert(status.baseUrl === fakeBase(fake.port), `status.baseUrl 异常：${status.baseUrl}`);
      assert(status.version === FAKE_VERSION, `status.version 应为 ${FAKE_VERSION}，实际 ${status.version}`);
      assert(status.owned === true, '自己启动的实例 owned 应为 true');
      assert(Array.isArray(status.logTail) && status.logTail.length > 0, 'status.logTail 为空');
      assert(status.logTail.length <= 40, `status.logTail 超过 40 行：${status.logTail.length}`);
      assert(await waitHttpOk(`${fakeBase(fake.port)}/system_stats`, 3_000), '端口上的假 ComfyUI 没有响应');
      fake.pid = status.pid;
      return `pid=${status.pid} · 启动耗时 ${tookMs}ms · version=${status.version}`;
    });

    await check('状态查询 status?refresh=1：running/version/pid 一致', async () => {
      const res = await get('/api/engines/comfyui/status?refresh=1');
      assert(res.ok, `HTTP ${res.status}`);
      assert(res.data.running === true, 'refresh 后 running 应为 true');
      assert(res.data.pid === fake.pid, `pid 不一致：${res.data.pid} != ${fake.pid}`);
      assert(res.data.version === FAKE_VERSION, `version 异常：${res.data.version}`);
      assert(res.data.owned === true, 'owned 应为 true');
      return `running=true · pid=${res.data.pid}`;
    });

    await check('日志接口：/logs?lines=50 有内容（含启动横幅与假引擎输出）', async () => {
      const res = await get('/api/engines/comfyui/logs?lines=50');
      assert(res.ok, `HTTP ${res.status}`);
      assert(Array.isArray(res.data.lines) && res.data.lines.length > 0, 'lines 为空');
      assert(res.data.count === res.data.lines.length, 'count 与 lines 长度不一致');
      assert(typeof res.data.file === 'string' && res.data.file.endsWith('.log'), `file 异常：${res.data.file}`);
      const text = res.data.lines.join('\n');
      assert(text.includes('星巢 StarNest') && text.includes('ComfyUI'), '日志缺少启动横幅');
      assert(text.includes('[fake-comfy]'), '日志缺少假引擎 stdout/stderr');
      return `${res.data.lines.length} 行 · ${path.basename(res.data.file)}`;
    });

    await check('重复启动幂等：不重复 spawn、pid 不变、日志文件不新增', async () => {
      const filesBefore = logFileCount('comfyui');
      const startedAt = Date.now();
      const res = await post('/api/engines/comfyui/start', {});
      const tookMs = Date.now() - startedAt;
      assert(res.ok && res.data.ok, `重复启动失败：${res.text.slice(0, 300)}`);
      assert(res.data.status.pid === fake.pid, `pid 变了：${res.data.status.pid} != ${fake.pid}`);
      assert(res.data.status.running === true, '重复启动后 running 应为 true');
      assert(logFileCount('comfyui') === filesBefore, '重复启动不应产生新日志文件（说明又 spawn 了）');
      const joined = (res.data.status.logTail ?? []).join('\n');
      assert(joined.includes('已在运行') || joined.includes('忽略'), '重复启动没有留下幂等提示');
      return `pid 保持 ${fake.pid} · ${tookMs}ms`;
    });

    await check('停止自己启动的 ComfyUI：进程结束 + 端口释放 + 幂等', async () => {
      const res = await post('/api/engines/comfyui/stop', {});
      assert(res.ok, `停止失败 HTTP ${res.status}：${res.text.slice(0, 300)}`);
      assert(res.data.ok === true, 'ok 应为 true');
      assert(res.data.status.running === false, '停止后 running 应为 false');
      assert(!pidAlive(fake.pid), `进程 ${fake.pid} 仍在运行`);
      assert(!(await portListening(fake.port)), `端口 ${fake.port} 仍在监听`);
      const again = await post('/api/engines/comfyui/stop', {});
      assert(again.ok && again.data.status.running === false, '重复 stop 应幂等成功');
      return `pid ${fake.pid} 已结束 · 端口 ${fake.port} 已释放`;
    });

    await check('端口被其它程序占用：启动返回 409 中文错误（不盲目 spawn）', async () => {
      const plain = http.createServer((_req, res) => {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not comfyui');
      });
      cleanup.servers.push(plain);
      await listenServer(plain, fake.occupiedPort);
      try {
        const putRes = await put('/api/engines/config', { comfyPort: fake.occupiedPort });
        assert(putRes.ok, '切换端口失败');
        const res = await post('/api/engines/comfyui/start', {});
        assertChineseError(res, 409, '占用');
        return `端口 ${fake.occupiedPort} 被占用 → 409`;
      } finally {
        await closeServer(plain);
      }
    });

    await check('外部实例：start 复用 owned:false；stop 默认 409；force:true 才停', async () => {
      const externalChild = spawnFakeComfy(fake.externalPort);
      assert(await waitHttpOk(`${fakeBase(fake.externalPort)}/system_stats`, 15_000), '外部假 ComfyUI 没起来');
      const putRes = await put('/api/engines/config', { comfyPort: fake.externalPort });
      assert(putRes.ok, '切换端口失败');
      try {
        const start = await post('/api/engines/comfyui/start', {});
        assert(start.ok && start.data.ok, `外部实例 start 应 ok=true：${start.text.slice(0, 400)}`);
        const status = start.data.status;
        assert(status.running === true, '外部实例 running 应为 true');
        assert(status.owned === false, `外部实例 owned 应为 false，实际 ${status.owned}`);
        assert(status.version === FAKE_VERSION, `外部实例 version 异常：${status.version}`);
        assert(status.pid === externalChild.pid, `外部实例 pid 应为 ${externalChild.pid}，实际 ${status.pid}`);
        const joined = (status.logTail ?? []).join('\n');
        assert(joined.includes('外部'), '外部实例的 logTail 缺少中文说明');

        const refused = await post('/api/engines/comfyui/stop', {});
        assertChineseError(refused, 409, '外部');
        assert(await portListening(fake.externalPort), '默认拒绝时外部实例不应被停掉');

        const forced = await post('/api/engines/comfyui/stop', { force: true });
        assert(forced.ok && forced.data.ok, `force 停止失败：${forced.text.slice(0, 400)}`);
        assert(forced.data.forced === true, 'forced 标记缺失');
        assert(forced.data.status.running === false, 'force 停止后 running 应为 false');
        assert(await waitFor(() => !pidAlive(externalChild.pid), 8_000), '外部假 ComfyUI 进程未被结束');
        assert(await waitFor(async () => !(await portListening(fake.externalPort)), 8_000), '外部实例停止后端口未释放');
        return `外部 pid=${externalChild.pid} · owned=false → force 停止成功`;
      } finally {
        await stopChild(externalChild);
      }
    });

    await check('启动失败（假引擎故意退出）：5xx + 中文原因 + status.logTail', async () => {
      const putRes = await put('/api/engines/config', { comfyPort: fake.crashPort });
      assert(putRes.ok, '切换端口失败');
      process.env.FAKE_COMFY_CRASH = '1';
      let res;
      try {
        res = await post('/api/engines/comfyui/start', {});
      } finally {
        delete process.env.FAKE_COMFY_CRASH;
      }
      assert(res.status >= 500, `预期 5xx，实际 ${res.status}：${res.text.slice(0, 400)}`);
      assert(res.data && res.data.ok === false, '失败响应 ok 应为 false');
      assert(typeof res.data.error === 'string' && hasChinese(res.data.error), `错误原因不是中文：${res.data?.error}`);
      assert(/退出|失败/.test(res.data.error), `错误原因未说明进程退出：${res.data.error}`);
      assert(Array.isArray(res.data.status?.logTail) && res.data.status.logTail.length > 0, '失败响应缺少 status.logTail');
      assert(res.data.status.logTail.length <= 40, '失败响应 logTail 超过 40 行');
      assert(!(await portListening(fake.crashPort)), '启动失败后端口不应被占用');
      return `HTTP ${res.status} · logTail ${res.data.status.logTail.length} 行`;
    });

    await check('启动接口参数校验：不存在的目录 / 非法端口 400 中文', async () => {
      assertChineseError(await post('/api/engines/comfyui/start', { dir: path.join(root, 'nope-dir') }), 400, '不存在');
      assertChineseError(await post('/api/engines/comfyui/start', { port: 80 }), 400, '端口');
      assertChineseError(await post('/api/engines/comfyui/start', { args: '--port 9000' }), 400, '--port');
      return '目录 / 端口 / 参数三类校验通过';
    });

    await check('Blender：启动假 GUI / 状态 / 日志 / 重复启动幂等 / 停止', async () => {
      const putRes = await put('/api/engines/config', { blenderPath: fakeBlender });
      assert(putRes.ok, 'Blender 路径配置失败');
      const startedAt = Date.now();
      const started = await post('/api/engines/blender/start', {
        args: ['-e', 'setInterval(() => {}, 1000)'],
      });
      const tookMs = Date.now() - startedAt;
      assert(started.ok, `Blender 启动失败 HTTP ${started.status}：${started.text.slice(0, 400)}`);
      assert(started.data.id === 'blender', 'id 应为 blender');
      assert(started.data.running === true, 'running 应为 true');
      assert(Number.isInteger(started.data.pid) && started.data.pid > 0, `pid 异常：${started.data.pid}`);
      assert(started.data.path === path.resolve(process.execPath), `path 异常：${started.data.path}`);
      const blenderPid = started.data.pid;

      const status = await get('/api/engines/blender/status');
      assert(status.data.running === true && status.data.pid === blenderPid, 'status 与启动结果不一致');

      const logs = await get('/api/engines/blender/logs?lines=20');
      assert(Array.isArray(logs.data.lines) && logs.data.lines.length > 0, 'Blender 日志为空');
      assert(logs.data.lines.join('\n').includes('Blender'), 'Blender 日志缺少启动信息');

      const again = await post('/api/engines/blender/start', {});
      assert(again.ok && again.data.pid === blenderPid, '重复启动应幂等（pid 不变）');

      const stopped = await post('/api/engines/blender/stop', {});
      assert(stopped.ok && stopped.data.status.running === false, `停止失败：${stopped.text.slice(0, 300)}`);
      assert(!pidAlive(blenderPid), `Blender 假进程 ${blenderPid} 仍在运行`);
      const againStop = await post('/api/engines/blender/stop', {});
      assert(againStop.ok && againStop.data.status.running === false, '重复 stop 应幂等');
      assertChineseError(await post('/api/engines/blender/start', { path: path.join(root, 'nope.exe') }), 400, '不存在');
      return `pid=${blenderPid} · 启动 ${tookMs}ms · 幂等/停止/错误校验通过`;
    });

    await check('全部停止后的 /api/engines 快照：四个引擎 running=false', async () => {
      const res = await get('/api/engines');
      assert(res.ok, `HTTP ${res.status}`);
      for (const engine of res.data.engines) {
        assert(engine.running === false, `${engine.id} 仍在运行`);
      }
      return 'comfyui + blender + qwen27b + swift15 均已停止';
    });

    /* ================================================================ 本地大模型（假 modelctl + 假 OpenAI 后端） */

    await check('厂商同步：预置 qwen-local 的用户自定义字段被保留（apiKey/name/note）', async () => {
      dbModule.upsertProvider({
        id: 'qwen-local',
        name: '我的 Qwen（手写）',
        kind: 'openai',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'sk-custom-keep-me',
        enabled: false,
        note: '用户手写备注，不应被覆盖',
        models: [{ id: 'qwen3.8-27b', label: '我的模型名', capabilities: ['chat'], contextWindow: 32768 }],
      });
      const startedAt = Date.now();
      const res = await post('/api/engines/qwen27b/start', {});
      const tookMs = Date.now() - startedAt;
      assert(res.ok && res.data.ok, `qwen27b 启动失败 HTTP ${res.status}：${res.text.slice(0, 600)}`);
      const status = res.data.status;
      assert(status.running === true, 'status.running 应为 true');
      assert(status.port === fakeQwenPort, `status.port 异常：${status.port}`);
      assert(status.baseUrl === `${fakeQwenBase}/v1`, `status.baseUrl 异常：${status.baseUrl}`);
      assert(status.modelId === 'qwen3.8-27b', `status.modelId 异常：${status.modelId}`);
      assert(status.contextTokens === 196608 && status.vramGb === 28, 'contextTokens/vramGb 异常');
      assert(Number.isInteger(status.pid) && status.pid > 0, `status.pid 异常：${status.pid}`);
      assert(Array.isArray(status.models) && status.models.includes('qwen3.8-27b'), '/v1/models 未返回 qwen3.8-27b');
      assert(Array.isArray(status.logTail) && status.logTail.length > 0, 'status.logTail 为空');
      assert(res.data.provider && res.data.provider.id === 'qwen-local', '返回体缺少 provider 同步信息');
      assert(await waitHttpOk(`${fakeQwenBase}/v1/models`, 3_000), '假 OpenAI 后端未就绪');

      const provider = listProvidersDb().find((item) => item.id === 'qwen-local');
      assert(provider, '自动同步后仍缺少 qwen-local 厂商');
      assert(provider.apiKey === 'sk-custom-keep-me', `用户 apiKey 被覆盖：${provider.apiKey}`);
      assert(provider.name === '我的 Qwen（手写）', `用户 name 被覆盖：${provider.name}`);
      assert(provider.note === '用户手写备注，不应被覆盖', `用户 note 被覆盖：${provider.note}`);
      assert(provider.kind === 'openai', 'kind 不是 openai');
      assert(provider.enabled === true, 'enabled 未置为 true');
      assert(provider.baseUrl === `${fakeQwenBase}/v1`, `provider.baseUrl 未同步：${provider.baseUrl}`);
      const model = provider.models.find((item) => item.id === 'qwen3.8-27b');
      assert(model, 'provider 里缺少 qwen3.8-27b');
      assert(model.contextWindow === 196608, `contextWindow 异常：${model.contextWindow}`);
      assert(model.capabilities.includes('chat'), 'capabilities 丢失 chat');
      return `启动 ${tookMs}ms · pid=${status.pid} · 用户 apiKey/name/note 保留 · provider.baseUrl 已同步`;
    });

    await check('Qwen27B：重复 start 幂等（不重复拉起，already=true）', async () => {
      const filesBefore = fs.readdirSync(path.join(root, 'fake-console', 'state')).length;
      const res = await post('/api/engines/qwen27b/start', {});
      assert(res.ok && res.data.ok, `重复启动失败：${res.text.slice(0, 300)}`);
      assert(res.data.already === true, '重复启动应返回 already=true');
      assert(res.data.status.running === true, '重复启动后 running 应为 true');
      const filesAfter = fs.readdirSync(path.join(root, 'fake-console', 'state')).length;
      assert(filesAfter === filesBefore, '重复启动不应新增假后端进程（state 目录文件数变化）');
      return 'already=true · 没有重复拉起进程';
    });

    await check('Qwen27B：status?refresh=1 走 modelctl + /health + /v1/models 交叉验证', async () => {
      const res = await get('/api/engines/qwen27b/status?refresh=1');
      assert(res.ok, `HTTP ${res.status}`);
      assert(res.data.installed === true, 'installed 应为 true');
      assert(res.data.running === true, 'refresh 后 running 应为 true');
      assert(res.data.consoleOk === true, 'consoleOk 应为 true（控制台 models.json 里有该模型）');
      assert(String(res.data.statusSource).includes('modelctl'), `statusSource 异常：${res.data.statusSource}`);
      assert(String(res.data.statusSource).includes('http'), `statusSource 应含 http：${res.data.statusSource}`);
      assert(res.data.maxContext === 196608, `maxContext 异常：${res.data.maxContext}`);
      assert(Number.isInteger(res.data.pid) && res.data.pid > 0, `pid 应为正整数：${res.data.pid}`);
      return `source=${res.data.statusSource} · pid=${res.data.pid} · maxContext=${res.data.maxContext}`;
    });

    await check('Qwen27B：logs 返回控制台模型日志 + 星巢操作日志（sources）', async () => {
      const res = await get('/api/engines/qwen27b/logs?lines=80');
      assert(res.ok, `HTTP ${res.status}`);
      assert(res.data.id === 'qwen27b', 'id 异常');
      assert(Array.isArray(res.data.lines) && res.data.lines.length > 0, 'lines 为空');
      assert(res.data.count === res.data.lines.length, 'count 与 lines 长度不一致');
      assert(Array.isArray(res.data.sources) && res.data.sources.length >= 2, 'sources 应至少包含 2 个来源');
      const labels = res.data.sources.map((item) => item.label).join(',');
      assert(labels.includes('星巢操作日志') && labels.includes('控制台模型日志'), `来源标签异常：${labels}`);
      const modelLogText = res.data.sources
        .filter((item) => item.label === '控制台模型日志')
        .flatMap((item) => item.lines)
        .join('\n');
      assert(modelLogText.includes('[fake-modelctl]'), '控制台模型日志缺少假 modelctl 标记');
      return `${res.data.lines.length} 行 / ${res.data.sources.length} 个来源`;
    });

    await check('GET /api/engines/conflicts：qwen 占卡、canStart.comfyui=false、中文提示', async () => {
      const res = await get('/api/engines/conflicts');
      assert(res.ok, `HTTP ${res.status}`);
      assert(res.data.gpuOwner === 'qwen27b', `gpuOwner 异常：${res.data.gpuOwner}`);
      assert(Array.isArray(res.data.occupants) && res.data.occupants.length === 1, 'occupants 应只有 qwen27b');
      assert(res.data.occupants[0].vramGb === 28, 'occupants.vramGb 异常');
      assert(res.data.canStart.comfyui === false, 'canStart.comfyui 应为 false');
      assert(res.data.canStart.qwen27b === true && res.data.canStart.swift15 === true, 'canStart 本地模型应为 true');
      assert(Array.isArray(res.data.hints) && res.data.hints.length > 0, 'hints 为空');
      assert(res.data.hints.some((item) => hasChinese(item)), 'hints 应为中文');
      assert(res.data.modelctlInstalled === true, 'modelctlInstalled 应为 true');
      return `gpuOwner=${res.data.gpuOwner} · hints=${res.data.hints.length} 条`;
    });

    await check('ComfyUI 启动守卫：本地模型在跑 409；force=true 先停模型再启动', async () => {
      const putRes = await put('/api/engines/config', {
        comfyDir: fakeDir,
        comfyPython: process.execPath,
        comfyArgs: '--cpu',
        comfyPort: fake.port,
      });
      assert(putRes.ok, `配置假 ComfyUI 失败：${putRes.text.slice(0, 300)}`);
      const refused = await post('/api/engines/comfyui/start', {});
      assertChineseError(refused, 409, '本地大模型');
      const forced = await post('/api/engines/comfyui/start', { force: true });
      assert(forced.ok && forced.data.ok, `force 启动失败：${forced.text.slice(0, 600)}`);
      assert(Array.isArray(forced.data.stopped) && forced.data.stopped.includes('qwen27b'), 'stopped 应包含 qwen27b');
      assert(forced.data.status.running === true, 'ComfyUI 应已启动');
      const qwen = await get('/api/engines/qwen27b/status');
      assert(qwen.data.running === false, 'qwen27b 应已被停止');
      const stopComfyRes = await post('/api/engines/comfyui/stop', {});
      assert(stopComfyRes.ok && stopComfyRes.data.status.running === false, '停止假 ComfyUI 失败');
      return '409 中文拒绝 → force 停 qwen27b → ComfyUI 启动成功';
    });

    await check('单卡互斥：ComfyUI 在跑时启动 Qwen 自动先停 ComfyUI', async () => {
      const comfyStart = await post('/api/engines/comfyui/start', {});
      assert(comfyStart.ok && comfyStart.data.status.running === true, `ComfyUI 启动失败：${comfyStart.text.slice(0, 300)}`);
      const res = await post('/api/engines/qwen27b/start', {});
      assert(res.ok && res.data.ok, `Qwen 启动失败：${res.text.slice(0, 600)}`);
      assert(Array.isArray(res.data.stopped) && res.data.stopped.includes('comfyui'), 'stopped 应包含 comfyui');
      assert(res.data.status.running === true, 'Qwen 应已启动');
      const comfy = await get('/api/engines/comfyui/status');
      assert(comfy.data.running === false, 'ComfyUI 应已被停止');
      return '自动 stop comfyui（force）→ qwen27b 启动成功';
    });

    await check('Swift-1.5：switch 先停另一个本地模型，自动同步 swift-local（vision/262144）', async () => {
      const res = await post('/api/engines/swift15/switch', {});
      assert(res.ok && res.data.ok, `swift15 切换失败 HTTP ${res.status}：${res.text.slice(0, 800)}`);
      const status = res.data.status;
      assert(status.running === true, 'swift15 running 应为 true');
      assert(status.port === fakeSwiftPort, `端口异常：${status.port}`);
      assert(status.baseUrl === `${fakeSwiftBase}/v1`, `baseUrl 异常：${status.baseUrl}`);
      assert(status.modelId === 'swift-1.5-iq3_xxs', `modelId 异常：${status.modelId}`);
      assert(status.contextTokens === 262144 && status.vramGb === 29, 'contextTokens/vramGb 异常');
      assert(Array.isArray(res.data.stopped) && res.data.stopped.includes('qwen27b'), 'stopped 应包含 qwen27b');
      const qwen = await get('/api/engines/qwen27b/status');
      assert(qwen.data.running === false, 'qwen27b 应已被停止');

      const provider = listProvidersDb().find((item) => item.id === 'swift-local');
      assert(provider, '自动同步后缺少 swift-local 厂商');
      assert(provider.kind === 'openai' && provider.enabled === true, 'swift-local kind/enabled 异常');
      assert(provider.baseUrl === `${fakeSwiftBase}/v1`, `swift-local baseUrl 异常：${provider.baseUrl}`);
      const model = provider.models.find((item) => item.id === 'swift-1.5-iq3_xxs');
      assert(model, 'swift-local 缺少 swift-1.5-iq3_xxs 模型定义');
      assert(model.capabilities.includes('vision'), 'swift 模型能力缺少 vision');
      assert(model.contextWindow === 262144, `swift contextWindow 异常：${model.contextWindow}`);
      return `stopped=${JSON.stringify(res.data.stopped)} · swift-local vision+262144`;
    });

    await check('switch 抢占型：force 停 Swift 起 ComfyUI，再 switch Qwen 自动停 ComfyUI', async () => {
      const forced = await post('/api/engines/comfyui/start', { force: true });
      assert(forced.ok && forced.data.ok, `force 启动 ComfyUI 失败：${forced.text.slice(0, 600)}`);
      assert(forced.data.stopped.includes('swift15'), 'ComfyUI force 启动应先停 swift15');
      const switched = await post('/api/engines/qwen27b/switch', {});
      assert(switched.ok && switched.data.ok, `qwen27b switch 失败：${switched.text.slice(0, 800)}`);
      assert(Array.isArray(switched.data.stopped) && switched.data.stopped.includes('comfyui'), 'switch 应先停 comfyui');
      assert(switched.data.status.running === true, 'qwen27b 应已启动');
      return `stopped=${JSON.stringify(switched.data.stopped)}`;
    });

    await check('Qwen27B：stop 成功 + 端口释放 + 重复 stop 幂等 + 冲突清空', async () => {
      const res = await post('/api/engines/qwen27b/stop', {});
      assert(res.ok && res.data.ok, `停止失败：${res.text.slice(0, 400)}`);
      assert(res.data.status.running === false, '停止后 running 应为 false');
      assert(await waitFor(async () => !(await portListening(fakeQwenPort)), 8_000), `端口 ${fakeQwenPort} 未释放`);
      assert(!(await portListening(fakeQwenPort)), `端口 ${fakeQwenPort} 仍在监听`);
      const again = await post('/api/engines/qwen27b/stop', {});
      assert(again.ok && again.data.status.running === false, '重复 stop 应幂等成功');
      const conflicts = await get('/api/engines/conflicts');
      assert(conflicts.data.gpuOwner === null && conflicts.data.occupants.length === 0, '全部停止后不应有占用方');
      return `已停止 · 端口 ${fakeQwenPort} 已释放 · 冲突清空`;
    });

    await check('本地模型启动失败：500 + 中文原因 + status.logTail（假 modelctl 故意失败）', async () => {
      process.env.FAKE_MODELCTL_FAIL = '1';
      let res;
      try {
        res = await post('/api/engines/swift15/start', {});
      } finally {
        delete process.env.FAKE_MODELCTL_FAIL;
      }
      assert(res.status >= 500, `预期 5xx，实际 ${res.status}：${res.text.slice(0, 500)}`);
      assert(res.data && res.data.ok === false, '失败响应 ok 应为 false');
      assert(typeof res.data.error === 'string' && hasChinese(res.data.error), `错误原因不是中文：${res.data?.error}`);
      assert(/失败|错误/.test(res.data.error), `错误原因未说明失败：${res.data.error}`);
      assert(Array.isArray(res.data.status?.logTail) && res.data.status.logTail.length > 0, '失败响应缺少 status.logTail');
      return `HTTP ${res.status} · logTail ${res.data.status.logTail.length} 行`;
    });

    await check('控制台 status --json 无 JSON 时的表格回退解析（模拟控制台 v1.7.1）', async () => {
      process.env.FAKE_MODELCTL_NO_JSON = '1';
      try {
        const res = await get('/api/engines/qwen27b/status?refresh=1');
        assert(res.ok, `HTTP ${res.status}`);
        assert(res.data.installed === true, 'installed 应为 true');
        assert(res.data.running === false, '此时 qwen27b 应未运行');
        assert(String(res.data.statusSource).includes('modelctl-table'), `未走表格回退：${res.data.statusSource}`);
        const logTail = (res.data.logTail ?? []).join('\n');
        assert(logTail.includes('status --json') || logTail.includes('表格'), 'logTail 缺少回退说明');
        return `statusSource=${res.data.statusSource}`;
      } finally {
        delete process.env.FAKE_MODELCTL_NO_JSON;
      }
    });

    /* ================================================================ 真实引擎（--real） */
    if (REAL) {
      await check('真实 ComfyUI（8195）：启动 → status=running/version=0.46.0 → 停止 → 端口释放', async () => {
        assert(fs.existsSync(REAL_COMFY_DIR), `缺少真实 ComfyUI 目录：${REAL_COMFY_DIR}`);
        assert(fs.existsSync(REAL_COMFY_PYTHON), `缺少真实 ComfyUI Python：${REAL_COMFY_PYTHON}`);
        assert(!(await portListening(REAL_COMFY_PORT)), `端口 ${REAL_COMFY_PORT} 已被占用（需求要求不动 8190/8188）`);
        // 真实大模型在跑时不能抢占显存（ComfyUI 启动守卫会 409），只读跳过并记录
        const conflict = await get('/api/engines/conflicts');
        const localBusy = (conflict.data?.occupants ?? []).filter((item) => item.id === 'qwen27b' || item.id === 'swift15');
        if (localBusy.length) {
          return `跳过：显卡被 ${localBusy.map((item) => item.title).join('、')} 占用（不抢显存，避免影响 ops 实验）；只读 conflicts 通过`;
        }
        const putRes = await put('/api/engines/config', {
          comfyDir: REAL_COMFY_DIR,
          comfyPython: REAL_COMFY_PYTHON,
          comfyPort: REAL_COMFY_PORT,
          comfyArgs: '--cpu --disable-auto-launch',
        });
        assert(putRes.ok, `配置真实 ComfyUI 失败：${putRes.text.slice(0, 300)}`);

        const startAt = Date.now();
        const start = await post('/api/engines/comfyui/start', {});
        const startMs = Date.now() - startAt;
        assert(start.ok && start.data.ok, `真实 ComfyUI 启动失败：${start.text.slice(0, 1200)}`);
        const status = start.data.status;
        assert(status.running === true, '真实 ComfyUI running 应为 true');
        assert(status.port === REAL_COMFY_PORT, `端口异常：${status.port}`);
        assert(status.version === '0.46.0', `版本应为 0.46.0，实际 ${status.version}`);
        assert(Number.isInteger(status.pid) && status.pid > 0, `pid 异常：${status.pid}`);

        const refresh = await get('/api/engines/comfyui/status?refresh=1');
        assert(refresh.data.running === true && refresh.data.version === '0.46.0', 'refresh 后状态不一致');

        const logs = await get('/api/engines/comfyui/logs?lines=60');
        assert(Array.isArray(logs.data.lines) && logs.data.lines.length > 0, '真实 ComfyUI 日志为空');

        const stopAt = Date.now();
        const stop = await post('/api/engines/comfyui/stop', {});
        const stopMs = Date.now() - stopAt;
        assert(stop.ok && stop.data.ok, `真实 ComfyUI 停止失败：${stop.text.slice(0, 500)}`);
        assert(stop.data.status.running === false, '停止后 running 应为 false');
        assert(await waitFor(async () => !(await portListening(REAL_COMFY_PORT)), 8_000), `停止后端口 ${REAL_COMFY_PORT} 未释放`);
        return `启动 ${(startMs / 1000).toFixed(1)}s · 停止 ${(stopMs / 1000).toFixed(1)}s · version=0.46.0`;
      });

      await check('真实 Blender：GUI 启动 → running/pid/version → 停止（无桌面则 --background --version 兜底验证）', async () => {
        assert(fs.existsSync(REAL_BLENDER), `缺少 Blender 可执行文件：${REAL_BLENDER}`);
        const putRes = await put('/api/engines/config', { blenderPath: REAL_BLENDER });
        assert(putRes.ok, `配置真实 Blender 失败：${putRes.text.slice(0, 300)}`);
        const startAt = Date.now();
        const started = await post('/api/engines/blender/start', {});
        const startMs = Date.now() - startAt;
        if (!started.ok) {
          // 无桌面会话时 GUI 可能起不来：按需求用 --background --version 验证路径可用并记录原因
          const { stdout } = await execFileAsync(REAL_BLENDER, ['--background', '--version'], {
            timeout: 60_000,
            windowsHide: true,
            maxBuffer: 2 * 1024 * 1024,
          });
          assert(/Blender\s+4\.2/.test(`${stdout}`), `--background --version 输出异常：${String(stdout).slice(0, 300)}`);
          const reason = started.data?.error ?? started.text.slice(0, 300);
          await post('/api/engines/blender/stop', {}).catch(() => {});
          return `GUI 启动失败（已用 --background --version 验证路径可用）：${reason}`;
        }
        const status = started.data;
        assert(status.running === true, '真实 Blender running 应为 true');
        assert(Number.isInteger(status.pid) && status.pid > 0, `pid 异常：${status.pid}`);
        assert(status.path === path.resolve(REAL_BLENDER), `path 异常：${status.path}`);
        assert(String(status.version ?? '').startsWith('4.2'), `版本异常：${status.version}`);
        const refresh = await get('/api/engines/blender/status?refresh=1');
        assert(refresh.data.running === true && refresh.data.pid === status.pid, 'refresh 后状态不一致');
        const stop = await post('/api/engines/blender/stop', {});
        assert(stop.ok && stop.data.status.running === false, `停止真实 Blender 失败：${stop.text.slice(0, 300)}`);
        assert(await waitFor(() => !pidAlive(status.pid), 8_000), `Blender 进程 ${status.pid} 未结束`);
        return `pid=${status.pid} · version=${status.version} · 启动 ${startMs}ms`;
      });

      await check('真实 modelctl：status --json 只读解析 + Qwen/Swift 只读状态（不 start/stop 大模型）', async () => {
        if (!fs.existsSync(REAL_MODELCTL)) {
          return `跳过：本机没有真实模型控制台（${REAL_MODELCTL}）`;
        }
        // 真实控制台：清掉 STARNEST_MODELCTL 覆盖，并把配置指回真实控制台与默认地址
        delete process.env.STARNEST_MODELCTL;
        const cfg = await put('/api/engines/config', {
          localModelCtl: REAL_MODELCTL,
          qwenBaseUrl: REAL_QWEN_BASE,
          swiftBaseUrl: REAL_SWIFT_BASE,
        });
        assert(cfg.ok, `配置真实控制台失败：${cfg.text.slice(0, 400)}`);
        assert(cfg.data.localModelCtl === path.resolve(REAL_MODELCTL), 'localModelCtl 未生效');
        assert(cfg.data.qwenBaseUrl === REAL_QWEN_BASE, `qwenBaseUrl 未生效：${cfg.data.qwenBaseUrl}`);
        assert(cfg.data.swiftBaseUrl === REAL_SWIFT_BASE, `swiftBaseUrl 未生效：${cfg.data.swiftBaseUrl}`);

        const qwen = await get('/api/engines/qwen27b/status?refresh=1');
        assert(qwen.ok, `qwen27b status HTTP ${qwen.status}：${qwen.text.slice(0, 400)}`);
        assert(qwen.data.installed === true, `qwen27b 应识别为已安装：lastError=${qwen.data.lastError}`);
        assert(qwen.data.port === 8000, `qwen27b 端口异常：${qwen.data.port}`);
        assert(qwen.data.baseUrl === REAL_QWEN_BASE, `qwen27b baseUrl 异常：${qwen.data.baseUrl}`);
        assert(qwen.data.contextTokens === 196608, `qwen27b contextTokens 异常：${qwen.data.contextTokens}`);
        assert(
          String(qwen.data.statusSource).includes('modelctl'),
          `qwen27b 未走控制台状态解析：statusSource=${qwen.data.statusSource}`,
        );

        const swift = await get('/api/engines/swift15/status?refresh=1');
        assert(swift.ok, `swift15 status HTTP ${swift.status}：${swift.text.slice(0, 400)}`);
        assert(swift.data.installed === true, `swift15 应识别为已安装：lastError=${swift.data.lastError}`);
        assert(swift.data.port === 8080, `swift15 端口异常：${swift.data.port}`);
        assert(swift.data.baseUrl === REAL_SWIFT_BASE, `swift15 baseUrl 异常：${swift.data.baseUrl}`);
        assert(swift.data.contextTokens === 262144, `swift15 contextTokens 异常：${swift.data.contextTokens}`);
        assert(
          String(swift.data.statusSource).includes('modelctl'),
          `swift15 未走控制台状态解析：statusSource=${swift.data.statusSource}`,
        );

        const conflicts = await get('/api/engines/conflicts');
        assert(conflicts.ok, `conflicts HTTP ${conflicts.status}`);
        assert(conflicts.data.modelctlInstalled === true, 'conflicts.modelctlInstalled 应为 true');
        assert(Array.isArray(conflicts.data.hints) && conflicts.data.hints.length > 0, 'conflicts.hints 为空');
        return (
          `qwen installed=${qwen.data.installed} running=${qwen.data.running} source=${qwen.data.statusSource} · ` +
          `swift installed=${swift.data.installed} running=${swift.data.running} source=${swift.data.statusSource} · ` +
          `gpuOwner=${conflicts.data.gpuOwner}`
        );
      });
    }
  } finally {
    /* ---------------------------------------------------------------- 收尾 */
    try {
      await app.close();
    } catch {
      /* ignore */
    }
    for (const server of cleanup.servers) {
      try {
        await closeServer(server);
      } catch {
        /* ignore */
      }
    }
    for (const child of cleanup.children) {
      await stopChild(child);
    }
    try {
      cleanup.db?.close();
    } catch {
      /* ignore */
    }
  }

  const failed = results.filter((item) => !item.ok);
  console.log(
    `\n${failed.length ? `\x1b[31m${failed.length} 项失败\x1b[0m` : '\x1b[32m全部通过\x1b[0m'}  ·  ` +
      `${results.length - failed.length}/${results.length}\n`,
  );
  if (failed.length) {
    for (const item of failed) console.log(` - 失败：${item.name}\n   ${item.error}`);
  }
  process.exit(failed.length ? 1 : 0);
}

/* ================================================================== 假 ComfyUI 源码 */

/**
 * 假 ComfyUI：Node 直接执行 main.py（Node 不校验扩展名），
 * 解析 `--port` 后监听 /system_stats 与 /interrupt，其余 404。
 * 只用于冒烟测试，不代表真实 ComfyUI 行为。
 */
function fakeComfyMainSource() {
  return `#!/usr/bin/env node
// 星巢冒烟测试专用假 ComfyUI（Node 执行；仅实现 /system_stats 与 /interrupt）
const http = require("node:http");

const args = process.argv.slice(2);
const portIndex = args.indexOf("--port");
const port = Number(portIndex >= 0 ? args[portIndex + 1] : (process.env.FAKE_COMFY_PORT || 0));
if (!port) {
  console.error("[fake-comfy] 缺少 --port 参数");
  process.exit(2);
}
if (process.env.FAKE_COMFY_CRASH === "1") {
  console.error("[fake-comfy] 故意崩溃：FAKE_COMFY_CRASH=1");
  process.exit(3);
}
const version = process.env.FAKE_COMFY_VERSION || "${FAKE_VERSION}";
const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/system_stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ system: { comfyui_version: version, python_version: "3.12.7-fake" }, devices: [{ name: "Fake CPU (StarNest smoke)", type: "cpu" }] }));
    return;
  }
  if (req.method === "POST" && req.url === "/interrupt") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"ok":true}');
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("fake comfy: not found");
});
server.listen(port, "127.0.0.1", () => {
  console.log("[fake-comfy] ready at http://127.0.0.1:" + port + " version " + version);
});
setInterval(() => {}, 1000);
`;
}

/* ================================================================== 假模型控制台源码 */

/**
 * 假 modelctl（模拟 R9700 模型控制台的命令行契约）：
 * - `status [-Json|--json]`：输出 PascalCase 的 ModelState JSON（字段与真实控制台一致）；
 *   FAKE_MODELCTL_NO_JSON=1 时退化成 v1.7.1 的人读表格（用于验证星巢的表格回退解析）。
 * - `start <id> [-NoWait]`：拉起 fake-backend.mjs（detached），写 pid 文件与控制台模型日志；
 *   FAKE_MODELCTL_FAIL=1 时故意失败（验证星巢的 5xx + 中文原因 + logTail）。
 * - `stop <id>`：结束 fake-backend 进程。
 */
function fakeModelctlSource() {
  return `#!/usr/bin/env node
// 星巢冒烟测试专用假模型控制台（模拟控制台 v1.7.1 的输出格式与单卡互斥行为）
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const consoleRoot = path.resolve(here, "..");
const ports = JSON.parse(fs.readFileSync(path.join(consoleRoot, "config", "ports.json"), "utf8"));
const stateDir = path.join(consoleRoot, "state");
const logsDir = path.join(consoleRoot, "logs");
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true });

const MODELS = [
  { id: "qwen38-27b-vllm", label: "Qwen3.8-27B MXFP4", modelId: "qwen3.8-27b", port: Number(ports.qwen), context: 196608, driver: "vllm", vram: 28 },
  { id: "strata-swift-15", label: "Swift-1.5 IQ3_XXS", modelId: "swift-1.5-iq3_xxs", port: Number(ports.swift), context: 262144, driver: "strata", vram: 29 },
];
const args = process.argv.slice(2);
const command = args[0] || "status";
const pidFile = (id) => path.join(stateDir, id + ".pid");

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
}
function readPid(id) {
  try {
    const n = Number(fs.readFileSync(pidFile(id), "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch { return 0; }
}
function appendModelLog(id, text) {
  try { fs.appendFileSync(path.join(logsDir, "model-" + id + ".log"), "[fake-modelctl] " + text + "\\n", "utf8"); } catch {}
}
function probeModels(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/v1/models", timeout: 800 }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          const ids = Array.isArray(json.data) ? json.data.map((item) => item.id).filter(Boolean) : [];
          resolve({ ok: true, ids });
        } catch { resolve({ ok: false, ids: [] }); }
      });
    });
    req.on("error", () => resolve({ ok: false, ids: [] }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, ids: [] }); });
  });
}
function emit(lines, code) {
  process.stdout.write(lines.join("\\n") + "\\n");
  process.exit(code === undefined ? 0 : code);
}

if (command === "status") {
  const rows = [];
  for (const model of MODELS) {
    const pid = readPid(model.id);
    const api = pid > 0 && pidAlive(pid) ? await probeModels(model.port) : { ok: false, ids: [] };
    rows.push({
      Id: model.id, Label: model.label, Driver: model.driver, Port: model.port,
      BaseUrl: "http://127.0.0.1:" + model.port, Context: model.context, MaxContext: model.context,
      MaxContextSource: "registry", Sub: "", Enabled: true,
      Up: api.ok, PortOpen: api.ok, ApiOk: api.ok, Loaded: api.ok, ModelIds: api.ids, Health: null,
      Pids: pid > 0 && pidAlive(pid) ? [pid] : [], MainPid: pid > 0 && pidAlive(pid) ? pid : 0,
      RssBytes: 0, Since: null, UptimeSec: 0, VramGb: model.vram, WebUi: false, Error: "",
      CheckedAt: new Date().toISOString(), Detail: true,
    });
  }
  const wantsJson = args.includes("-Json") || args.includes("--json");
  if (wantsJson && process.env.FAKE_MODELCTL_NO_JSON !== "1") {
    emit([JSON.stringify(rows.length === 1 ? rows[0] : rows, null, 2)]);
  }
  // 人读表格（模拟控制台 v1.7.1：--json 也会走到这里）
  const lines = ["", "  模型控制台 v1.7.1-fake   " + new Date().toLocaleString("zh-CN"), "── 后端 ─────────────────────────────────────────"];
  for (const model of MODELS) {
    const pid = readPid(model.id);
    const api = pid > 0 && pidAlive(pid) ? await probeModels(model.port) : { ok: false, ids: [] };
    const ctxText = model.context >= 262144 ? "256K" : "192K";
    lines.push("  " + (api.ok ? "●" : "○") + " " + model.id + "    " + model.label + "          :" + model.port + "  ctx " + ctxText + "    " + (api.ok ? model.modelId : "—"));
  }
  lines.push("", "  常驻：无 —— 显卡显存空闲", "", "");
  emit(lines);
}

if (command === "start") {
  if (process.env.FAKE_MODELCTL_FAIL === "1") {
    process.stderr.write("[fake-modelctl] 启动失败：FAKE_MODELCTL_FAIL=1\\n");
    process.exit(1);
  }
  const id = args[1];
  const model = MODELS.find((item) => item.id === id);
  if (!model) { process.stderr.write("[fake-modelctl] 没有这个模型：" + id + "\\n"); process.exit(2); }
  const existing = readPid(id);
  if (existing && pidAlive(existing)) {
    appendModelLog(id, "已在运行，忽略重复启动（pid " + existing + "）");
    emit(["  ✓ 启动 " + id + " 成功（本来就在运行）"]);
  }
  const child = spawn(process.execPath, [path.join(here, "fake-backend.mjs"), String(model.port), model.modelId, String(model.context)], {
    cwd: here, detached: true, stdio: "ignore", windowsHide: true,
  });
  child.unref();
  fs.writeFileSync(pidFile(id), String(child.pid));
  appendModelLog(id, "启动 " + id + "：pid=" + child.pid + " 端口 " + model.port + "（fake）");
  emit(["  ✓ 启动 " + id + " 成功（port " + model.port + "）"]);
}

if (command === "stop") {
  const id = args[1];
  const model = MODELS.find((item) => item.id === id);
  if (!model) { process.stderr.write("[fake-modelctl] 没有这个模型：" + id + "\\n"); process.exit(2); }
  const pid = readPid(id);
  if (pid && pidAlive(pid)) {
    try { process.kill(pid); } catch {}
    appendModelLog(id, "停止 " + id + "（pid " + pid + "）");
  } else {
    appendModelLog(id, "本来就没在运行：" + id);
  }
  try { fs.unlinkSync(pidFile(id)); } catch {}
  emit(["  ✓ 停止 " + id + " 成功"]);
}

process.stderr.write("[fake-modelctl] 未知命令：" + command + "\\n");
process.exit(2);
`;
}

/**
 * 假 OpenAI 后端：提供 /health（loaded + max_context）、/v1/models（max_model_len）与
 * /v1/chat/completions（非流式），供星巢的交叉验证与后续厂商探活使用。
 */
function fakeBackendSource() {
  return `#!/usr/bin/env node
// 星巢冒烟测试专用假 OpenAI 后端（/health + /v1/models + /v1/chat/completions）
import http from "node:http";

const port = Number(process.argv[2]);
const modelId = process.argv[3] || "fake-model";
const context = Number(process.argv[4]) || 8192;
if (!port) { console.error("[fake-backend] 缺少端口参数"); process.exit(2); }

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", loaded: true, max_context: context }));
    return;
  }
  if (req.method === "GET" && req.url === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: modelId, object: "model", max_model_len: context }] }));
    return;
  }
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "fake reply from " + modelId }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    }));
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("fake backend: not found");
});
server.listen(port, "127.0.0.1", () => console.log("[fake-backend] " + modelId + " ready at http://127.0.0.1:" + port));
`;
}
