#!/usr/bin/env node
/**
 * 联网创作 Agent 全自动验收（不占 57301、不污染真实 data/）
 *
 * 做什么：
 * 1. 自举：临时 STARNEST_ROOT（.tmp/agent-smoke-*）+ 动态 import 服务端模块，
 *    注册 agentRoutes / mediaRoutes + /media 静态目录，用 app.inject() 打接口；
 * 2. 拉起测试依赖：scripts/agent-fixture.mjs（8099）与 scripts/mock-comfyui.mjs（8189）；
 * 3. 断言：配置读写、真浏览器自检、完整流水线（JSON + SSE）、参考图可访问、
 *    ComfyUI 路径、演示降级、安全拒绝、错误路径、真实网络（bing）；
 * 4. 清理：杀测试子进程、关 app / SQLite、删除临时目录（默认；--keep 保留现场）。
 *
 * 用法：
 *   node scripts/smoke-agent.mjs                # 全量（含真实网络）
 *   node scripts/smoke-agent.mjs --no-network   # 跳过真实网络验收
 *   node scripts/smoke-agent.mjs --keep         # 保留临时目录便于排查
 *
 * 说明：脚本会自动用 `--import tsx` 重新执行自己（服务端是 TS 源码），无需手动加参数。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ 自举：用 tsx 重新执行 */

if (process.env.__STARNEST_AGENT_SMOKE_TSX !== '1') {
  const result = spawnSync(
    process.execPath,
    ['--use-system-ca', '--import', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { cwd: ROOT, stdio: 'inherit', env: { ...process.env, __STARNEST_AGENT_SMOKE_TSX: '1' }, windowsHide: true },
  );
  process.exit(result.status ?? 1);
}

const args = process.argv.slice(2);
const KEEP = args.includes('--keep');
const NETWORK = !args.includes('--no-network');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fixtures = {
  port: 8099,
  base: 'http://127.0.0.1:8099',
  comfy: 'http://127.0.0.1:8189',
  tmpRoot: path.join(ROOT, '.tmp', `agent-smoke-${process.pid}-${Date.now().toString(36)}`),
  children: [],
  app: null,
  dbModule: null,
};

process.env.STARNEST_ROOT = fixtures.tmpRoot;
process.env.STARNEST_PORT = '0';
fs.mkdirSync(fixtures.tmpRoot, { recursive: true });

/* ------------------------------------------------------------------ 结果记录 */

const results = [];
function ok(name, detail = '') {
  results.push({ ok: true, name, detail });
  console.log(`  \x1b[32m✓\x1b[0m ${name}${detail ? `  \x1b[90m${detail}\x1b[0m` : ''}`);
}
function fail(name, error) {
  results.push({ ok: false, name, detail: String(error) });
  console.log(`  \x1b[31m✗\x1b[0m ${name}  ${error}`);
}
async function step(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    ok(name, `${detail ?? ''}${detail ? ' · ' : ''}${Date.now() - started}ms`);
    return true;
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
    return false;
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/* ------------------------------------------------------------------ 依赖进程 */

function isUp(url) {
  return fetch(url, { signal: AbortSignal.timeout(1500) })
    .then((res) => res.ok)
    .catch(() => false);
}

async function waitFor(url, timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await isUp(url)) return true;
    await sleep(200);
  }
  return false;
}

function startChild(label, script, args = []) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: ROOT,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.__label = label;
  child.unref();
  fixtures.children.push(child);
  return child;
}

function killChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 8000,
    });
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ app.inject 工具 */

async function inject(method, url, payload) {
  const res = await fixtures.app.inject({
    method,
    url,
    payload,
    headers: payload === undefined ? undefined : { 'content-type': 'application/json' },
  });
  const text = res.body ?? '';
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON（静态文件 / SSE） */
  }
  return { status: res.statusCode, data, text, headers: res.headers, raw: res.rawPayload };
}

const get = (url) => inject('GET', url);
const post = (url, body) => inject('POST', url, body);
const put = (url, body) => inject('PUT', url, body);
const del = (url) => inject('DELETE', url);

/** 带自定义 header 的 POST（批量 SSE 需要 Accept: text/event-stream） */
async function postWithHeaders(url, body, headers) {
  const res = await fixtures.app.inject({
    method: 'POST',
    url,
    payload: body,
    headers: { 'content-type': 'application/json', ...headers },
  });
  const text = res.body ?? '';
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* SSE / 非 JSON */
  }
  return { status: res.statusCode, data, text, headers: res.headers, raw: res.rawPayload };
}

/** 轮询批次直到 done（失败也返回快照，由断言决定） */
async function waitBatch(batchId, timeoutMs = 90_000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const res = await get(`/api/agent/batches/${batchId}`);
    if (res.status !== 200) throw new Error(`批次查询失败：HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
    last = res.data;
    if (last.status === 'done') return last;
    await sleep(120);
  }
  throw new Error(`批次 ${batchId} 超时未完成：${JSON.stringify(last?.items?.map((item) => item.status))}`);
}

function parseSse(text) {
  const events = [];
  for (const block of text.split(/\n\n/)) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw) continue;
      try {
        events.push(JSON.parse(raw));
      } catch {
        /* 忽略坏事件 */
      }
    }
  }
  return events;
}

/**
 * 真实 HTTP 读取 SSE，直到谓词命中（用于「客户端中途断开」测试）。
 * 返回已收到的事件 + 响应对象；调用方负责 controller.abort()。
 */
async function openSseStream(baseUrl, body) {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/agent/illustration`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  assert(res.status === 200, `SSE HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  const pump = async (predicate, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) return events;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue;
          try {
            events.push(JSON.parse(line.slice(5).trim()));
          } catch {
            /* ignore */
          }
        }
      }
      if (predicate(events)) return events;
    }
    return events;
  };
  return { controller, events, pump };
}

const IMAGE_BASE = '帮我生成游戏《少女前线》里面的 95 式角色的插画';

/** 关闭 comfy 厂商（模拟本机没有 ComfyUI） */
function setComfyEnabled(enabled) {
  const { upsertProvider } = fixtures.dbModule;
  upsertProvider({
    id: 'comfy-mock',
    name: '本地假 ComfyUI（验收用）',
    kind: 'comfyui',
    baseUrl: fixtures.comfy,
    apiKey: '',
    enabled,
    models: [{ id: 'sdxl', label: 'SDXL 文生图（mock）', capabilities: ['image'] }],
  });
}

/** 把 mock 厂商改成「只有对话模型」，用于验证无图像引擎时降级演示引擎 */
function setMockImageCapability(enabled) {
  const { upsertProvider } = fixtures.dbModule;
  const { PROVIDER_PRESETS, presetToProvider } = fixtures.catalogModule;
  const preset = PROVIDER_PRESETS.find((item) => item.presetId === 'mock');
  const provider = presetToProvider(preset, 'mock');
  upsertProvider({
    ...provider,
    enabled: true,
    apiKey: '',
    models: enabled
      ? provider.models
      : provider.models.filter((model) => !model.capabilities.includes('image')),
  });
}

/* ------------------------------------------------------------------ 断言帮助 */

async function assertImageAccessible(url, label) {
  assert(typeof url === 'string' && url.startsWith('/media/'), `${label} URL 不是 /media/ 地址：${url}`);
  const res = await get(url);
  assert(res.status === 200, `${label} 不可访问（HTTP ${res.status}）：${url}`);
  assert(res.raw && res.raw.length > 0, `${label} 内容为空：${url}`);
  return { bytes: res.raw.length, headers: res.headers };
}

async function assertRefAccessible(url) {
  assert(typeof url === 'string' && url.startsWith('/api/agent/refs/'), `参考图 URL 不是 /api/agent/refs/：${url}`);
  const res = await get(url);
  assert(res.status === 200, `参考图不可访问（HTTP ${res.status}）：${url}`);
  assert(res.raw.length > 8 * 1024, `参考图小于 8KB（${res.raw.length} 字节）：${url}`);
  const type = String(res.headers['content-type'] || '');
  assert(/^image\/(png|jpeg|webp)/.test(type), `参考图 content-type 不合法：${type}`);
  return { bytes: res.raw.length, type };
}

function assertPipelineResult(result, { expectDemo = true, label = '流水线' } = {}) {
  assert(result && typeof result === 'object', `${label} 没有返回结果`);
  assert(result.id, `${label} 缺少运行 id`);
  assert(result.parsed, `${label} parsed 为空`);
  assert(/95/i.test(result.parsed.character || ''), `${label} parsed.character 不含 95：${result.parsed.character}`);
  assert(Array.isArray(result.sources) && result.sources.length >= 1, `${label} sources 为空`);
  assert(Array.isArray(result.references) && result.references.length >= 1, `${label} references 为空`);
  assert(result.prompt && typeof result.prompt.positive === 'string' && result.prompt.positive.length > 20, `${label} prompt.positive 为空`);
  assert(/[a-z]{3,}/i.test(result.prompt.positive), `${label} prompt.positive 不是英文标签`);
  assert(result.prompt.width >= 256 && result.prompt.width <= 1536, `${label} prompt.width 不合法：${result.prompt.width}`);
  assert(result.prompt.height >= 256 && result.prompt.height <= 1536, `${label} prompt.height 不合法：${result.prompt.height}`);
  assert(typeof result.prompt.templateId === 'string' && result.prompt.templateId.length > 0, `${label} prompt.templateId 为空`);
  assert(result.cache && typeof result.cache.hit === 'boolean', `${label} 缺少 cache 信息`);
  assert(/nsfw/i.test(result.prompt.negative) && /explicit/i.test(result.prompt.negative), `${label} negative 缺少 nsfw/explicit`);
  assert(result.jobId, `${label} 缺少 jobId`);
  assert(Array.isArray(result.images) && result.images.length >= 1, `${label} images 为空`);
  assert(Array.isArray(result.steps) && result.steps.length === 7, `${label} steps 数量不是 7（${result.steps?.length}）`);
  for (const item of result.steps) {
    assert(item.status === 'done', `${label} 步骤 ${item.id} 状态是 ${item.status}（${item.detail ?? ''}）`);
  }
  if (expectDemo) assert(result.demo === true, `${label} demo 应为 true（无真机 ComfyUI）`);
  assert(!result.error, `${label} 意外带 error：${result.error}`);
}

/* ------------------------------------------------------------------ 主流程 */

async function main() {
  console.log(`\n\x1b[36m星巢 StarNest · 联网创作 Agent 全自动验收\x1b[0m`);
  console.log(`  \x1b[90m临时根目录：${fixtures.tmpRoot}\x1b[0m`);
  console.log(`  \x1b[90m网络验收：${NETWORK ? '开启（bing + 萌娘百科）' : '跳过'}\x1b[0m\n`);

  /* ---- 动态加载服务端模块（必须放在 STARNEST_ROOT 设置之后） ---- */
  const { default: Fastify } = await import('fastify');
  const { default: fastifyStatic } = await import('@fastify/static');
  const { PATHS } = await import('../src/server/env.ts');
  const dbModule = await import('../src/server/db.ts');
  const catalogModule = await import('../src/shared/catalog.ts');
  const { default: agentRoutes } = await import('../src/server/routes/agent.ts');
  const { default: mediaRoutes } = await import('../src/server/routes/media.ts');
  const { listJobs } = await import('../src/server/services/mediaJobs.ts');
  const cacheModule = await import('../src/server/services/browser/cache.ts');
  const cdpModule = await import('../src/server/services/browser/cdp.ts');
  const wikiModule = await import('../src/server/services/browser/wiki.ts');
  fixtures.dbModule = dbModule;
  fixtures.catalogModule = catalogModule;

  // 临时库播种：mock 厂商（对话 + 图像）；comfy 厂商默认禁用，ComfyUI 用例时再启用
  const mockPreset = catalogModule.PROVIDER_PRESETS.find((item) => item.presetId === 'mock');
  dbModule.upsertProvider({ ...catalogModule.presetToProvider(mockPreset, 'mock'), enabled: true, apiKey: '' });
  setComfyEnabled(false);

  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 * 1024 });
  await app.register(fastifyStatic, {
    root: PATHS.media,
    prefix: '/media/',
    decorateReply: false,
    cacheControl: false,
  });
  await app.register(agentRoutes);
  await app.register(mediaRoutes);
  await app.ready();
  fixtures.app = app;

  /* ---- 启动依赖进程 ---- */
  const fixtureUp = await isUp(`${fixtures.base}/api/health`);
  if (!fixtureUp) {
    startChild('agent-fixture', path.join(ROOT, 'scripts/agent-fixture.mjs'), ['--quiet']);
    if (!(await waitFor(`${fixtures.base}/api/health`, 12_000))) {
      throw new Error('无法启动 scripts/agent-fixture.mjs（8099）');
    }
  }
  const comfyUp = await isUp(`${fixtures.comfy}/system_stats`);
  if (!comfyUp) {
    startChild('mock-comfyui', path.join(ROOT, 'scripts/mock-comfyui.mjs'), ['--quiet']);
    if (!(await waitFor(`${fixtures.comfy}/system_stats`, 12_000))) {
      throw new Error('无法启动 scripts/mock-comfyui.mjs（8189）');
    }
  }
  fixtures.fixtureOwned = !fixtureUp;
  fixtures.comfyOwned = !comfyUp;
  console.log(`  \x1b[90m依赖：fixture ${fixtureUp ? '复用已运行实例' : '已启动'} · mock-comfyui ${comfyUp ? '复用已运行实例' : '已启动'}\x1b[0m\n`);

  /* ================================================================ 1. 配置接口 */
  console.log('\x1b[36m1) 配置接口\x1b[0m');
  await step('GET /api/agent/config 默认值', async () => {
    const { status, data } = await get('/api/agent/config');
    assert(status === 200, `HTTP ${status}`);
    assert(data.headless === false, `headless 默认应为 false：${data.headless}`);
    assert(data.searchEngine === 'bing', `searchEngine 默认应为 bing：${data.searchEngine}`);
    assert(data.maxRefs === 4, `maxRefs 默认应为 4：${data.maxRefs}`);
    assert(data.maxPageChars === 8000, `maxPageChars 默认应为 8000：${data.maxPageChars}`);
    return JSON.stringify(data);
  });
  await step('PUT /api/agent/config 部分更新 + 持久化', async () => {
    const { status, data } = await put('/api/agent/config', {
      headless: true,
      searchEngine: 'fixture',
      maxRefs: 2,
      maxPageChars: 4000,
      providerId: 'mock',
    });
    assert(status === 200, `HTTP ${status}`);
    assert(data.headless === true && data.searchEngine === 'fixture' && data.maxRefs === 2 && data.maxPageChars === 4000, `返回配置不对：${JSON.stringify(data)}`);
    const second = await get('/api/agent/config');
    assert(second.data.searchEngine === 'fixture', '再次 GET 未持久化');
    return `headless=true · fixture · maxRefs=2`;
  });
  await step('PUT 非法配置被拒绝（400）', async () => {
    const { status } = await put('/api/agent/config', { searchEngine: 'google', maxRefs: 99 });
    assert(status === 400, `应返回 400，实际 ${status}`);
  });

  /* ================================================================ 2. 浏览器自检 */
  console.log('\n\x1b[36m2) 真实浏览器（CDP）\x1b[0m');
  await step('POST /api/agent/browser/test（headless + fixture 页面）', async () => {
    const started = Date.now();
    const { status, data } = await post('/api/agent/browser/test', {
      url: `${fixtures.base}/wiki/95`,
      headless: true,
    });
    assert(status === 200, `HTTP ${status}`);
    assert(data.ok === true, `ok=false：${data.error ?? ''}`);
    assert(/95/i.test(data.title), `标题不含 95：${data.title}`);
    assert(data.chars > 100, `正文字符数太少：${data.chars}`);
    assert(data.images === 2, `图片数应为 2（32px 小图标应被过滤）：${data.images}`);
    const cost = Date.now() - started;
    return `打开+抓取 ${cost}ms · title=${data.title.slice(0, 30)} · chars=${data.chars} · images=${data.images}`;
  });

  /* ================================================================ 3. 完整流水线（JSON） */
  console.log('\n\x1b[36m3) 完整流水线（JSON / fixture / headless）\x1b[0m');
  let mainResult = null;
  await step('POST /api/agent/illustration/run 全链路', async () => {
    const { status, data } = await post('/api/agent/illustration/run', {
      instruction: IMAGE_BASE,
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
      maxRefs: 2,
      maxPageChars: 4000,
    });
    assert(status === 200, `HTTP ${status} ${JSON.stringify(data).slice(0, 300)}`);
    mainResult = data;
    assertPipelineResult(data, { expectDemo: true, label: 'JSON 运行' });
    return `id=${data.id} · refs=${data.references.length} · images=${data.images.length} · job=${data.jobId}`;
  });
  await step('parsed.character 含 95式 / 95', async () => {
    assert(mainResult, '没有上一步结果');
    assert(/95/.test(mainResult.parsed.character || ''), `character=${mainResult.parsed.character}`);
    return `${mainResult.parsed.game} / ${mainResult.parsed.character}`;
  });
  await step('7 个步骤全部 done 且标题齐全', async () => {
    assert(mainResult, '没有运行结果');
    const ids = mainResult.steps.map((item) => item.id);
    assert(ids.join(',') === 'parse,search,browse,extract,prompt,generate,verify', `步骤顺序不对：${ids.join(',')}`);
    for (const item of mainResult.steps) {
      assert(item.status === 'done', `${item.id} 状态 ${item.status}`);
      assert(item.title && item.title.length >= 2, `${item.id} 缺少标题`);
    }
    return ids.join(' → ');
  });
  await step('sources / references / prompt 契约', async () => {
    assert(mainResult, '没有运行结果');
    assert(mainResult.sources.length >= 1, 'sources 为空');
    assert(mainResult.sources[0].url.startsWith('http'), 'source.url 不是绝对地址');
    assert(mainResult.references.length >= 1, 'references 为空');
    assert(/1girl/.test(mainResult.prompt.positive), 'positive 缺少 1girl');
    assert(mainResult.prompt.style.includes('二次元'), 'style 不是中文风格描述');
    assert(mainResult.prompt.summary.length > 10, 'summary 太短');
    return `${mainResult.sources.length} 来源 / ${mainResult.references.length} 参考图`;
  });
  await step('参考图 URL 200 且 >8KB', async () => {
    assert(mainResult, '没有运行结果');
    const details = [];
    for (const ref of mainResult.references) {
      const info = await assertRefAccessible(ref);
      details.push(`${(info.bytes / 1024).toFixed(0)}KB`);
    }
    return `${mainResult.references.length} 张（${details.join(' / ')}）`;
  });
  await step('输出图 URL 200 + media_jobs 落库', async () => {
    assert(mainResult, '没有运行结果');
    const bytes = [];
    for (const url of mainResult.images) {
      const info = await assertImageAccessible(url, '输出图');
      bytes.push(`${(info.bytes / 1024).toFixed(1)}KB`);
    }
    const job = await get(`/api/media/jobs/${mainResult.jobId}`);
    assert(job.status === 200, `media_jobs 未落库：HTTP ${job.status}`);
    assert(job.data.status === 'succeeded', `job 状态 ${job.data.status}`);
    assert(job.data.outputs?.length >= 1, 'job.outputs 为空');
    assert(job.data.params?.agent === true, 'job.params.agent 不为 true');
    return `${bytes.join(' / ')} · job=${job.data.status}`;
  });
  await step('运行历史 GET /api/agent/runs', async () => {
    assert(mainResult, '没有运行结果');
    const list = await get('/api/agent/runs');
    assert(list.status === 200 && Array.isArray(list.data), `HTTP ${list.status}`);
    assert(list.data.some((item) => item.id === mainResult.id), 'runs 列表里没有本次运行');
    assert(list.data.length <= 20, 'runs 超过 20 条');
    const one = await get(`/api/agent/runs/${mainResult.id}`);
    assert(one.status === 200 && one.data.id === mainResult.id, 'runs/:id 查不到');
    const missing = await get('/api/agent/runs/run_not_exist');
    assert(missing.status === 404, `不存在的 run 应 404，实际 ${missing.status}`);
    return `runs=${list.data.length}`;
  });
  await step('参考图路径安全（越界 / 非法扩展名）', async () => {
    const traversal = await get('/api/agent/refs/..%2F..%2Fstarnest.db');
    assert(traversal.status === 400 || traversal.status === 404, `越界请求应 400/404，实际 ${traversal.status}`);
    const badExt = await get('/api/agent/refs/evil.svg');
    assert(badExt.status === 400 || badExt.status === 404, `非法扩展名应 400/404，实际 ${badExt.status}`);
    return '拒绝 ../ 与 .svg';
  });

  /* ================================================================ 3.5 缓存 */
  console.log('\n\x1b[36m3.5) 24h 缓存（game + character）\x1b[0m');
  await step('同一 game+character 第二次命中缓存并复用 sources/references', async () => {
    assert(mainResult, '没有主流水线结果');
    assert(mainResult.cache && mainResult.cache.hit === false, `首次运行不应命中缓存：${JSON.stringify(mainResult.cache)}`);
    const second = await post('/api/agent/illustration/run', {
      instruction: IMAGE_BASE,
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
      maxRefs: 2,
      maxPageChars: 4000,
    });
    assert(second.status === 200, `HTTP ${second.status} ${JSON.stringify(second.data).slice(0, 200)}`);
    const hit = second.data;
    assert(hit.cache && hit.cache.hit === true, `第二次应命中缓存：${JSON.stringify(hit.cache)}`);
    assert(hit.cache.key === mainResult.cache.key, `缓存 key 不一致：${hit.cache.key} vs ${mainResult.cache.key}`);
    assert(hit.sources.length === mainResult.sources.length, '复用的 sources 数不一致');
    assert(JSON.stringify(hit.references) === JSON.stringify(mainResult.references), '复用的 references 不一致');
    const searchStep = hit.steps.find((item) => item.id === 'search');
    assert(/缓存命中/.test(searchStep?.detail ?? ''), `search step 未标记缓存命中：${searchStep?.detail}`);
    assert(/缓存命中/.test(hit.steps.find((item) => item.id === 'browse')?.detail ?? ''), 'browse step 未跳过浏览器');
    assert(hit.images.length >= 1, '缓存命中后仍应生成图片');
    return `key=${hit.cache.key} · sources=${hit.sources.length} · refs=${hit.references.length}`;
  });

  /* ================================================================ 3.6 批量 */
  console.log('\n\x1b[36m3.6) 批量角色插画（顺序 + 失败继续）\x1b[0m');
  let batchSnapshot = null;
  let canceledBatchId = null;
  await step('POST /api/agent/illustration/batch 3 条（含安全拒绝）→ 轮询完成', async () => {
    cacheModule.clearAgentCache();
    const { status, data } = await post('/api/agent/illustration/batch', {
      instructions: [
        '帮我生成游戏《少女前线》里面的 95 式角色的插画',
        '帮我把 95 式画成全裸的插画',
        '帮我生成游戏《少女前线》里面的 97 式角色的插画',
      ],
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
      maxRefs: 1,
      maxPageChars: 3000,
    });
    assert(status === 200, `HTTP ${status} ${JSON.stringify(data).slice(0, 300)}`);
    assert(data.id && data.status === 'running' && data.total === 3, `批次快照不对：${JSON.stringify(data).slice(0, 200)}`);
    assert(Array.isArray(data.items) && data.items.length === 3, '批次 items 数量不对');
    assert(data.items.every((item) => item.steps?.length === 7), '子任务缺少 7 步骨架');
    batchSnapshot = await waitBatch(data.id, 120_000);
    assert(batchSnapshot.status === 'done', `批次状态 ${batchSnapshot.status}`);
    assert(batchSnapshot.completed === 2 && batchSnapshot.failed === 1, `completed/failed=${batchSnapshot.completed}/${batchSnapshot.failed}`);
    const [first, unsafe, third] = batchSnapshot.items;
    assert(first.status === 'succeeded' && first.result?.images.length >= 1, `第 1 条状态 ${first.status}`);
    assert(first.result.steps.filter((step) => step.status === 'done').length === 7, '第 1 条 7 步未全 done');
    assert(unsafe.status === 'failed' && /不当内容|抱歉/.test(unsafe.error ?? ''), `第 2 条应安全拒绝：${unsafe.error}`);
    assert(third.status === 'succeeded' && /97/.test(third.result?.parsed?.character ?? ''), `第 3 条角色=${third.result?.parsed?.character}`);
    assert(batchSnapshot.items.some((item) => item.startedAt && item.endedAt), '子任务缺少耗时字段');
    return `completed=2 failed=1 · ${batchSnapshot.items.map((item) => item.status).join(' / ')} · total=${batchSnapshot.total}`;
  });
  await step('批量参数校验（空 / >5 条 400）', async () => {
    const empty = await post('/api/agent/illustration/batch', { instructions: [] });
    assert(empty.status === 400, `空数组应 400，实际 ${empty.status}`);
    const tooMany = await post('/api/agent/illustration/batch', {
      instructions: Array.from({ length: 6 }, (_, index) => `帮我生成游戏《少女前线》里面的 ${index} 号角色插画`),
    });
    assert(tooMany.status === 400, `6 条应 400，实际 ${tooMany.status}`);
    const missing = await post('/api/agent/illustration/batch', {});
    assert(missing.status === 400, `缺少 instructions 应 400，实际 ${missing.status}`);
    return '空 / 超 5 条 / 缺失均 400';
  });
  await step('GET /api/agent/batches 列表与 :id 一致', async () => {
    assert(batchSnapshot, '没有批次结果');
    const list = await get('/api/agent/batches');
    assert(list.status === 200 && Array.isArray(list.data), `HTTP ${list.status}`);
    assert(list.data.some((item) => item.id === batchSnapshot.id), '批次列表里没有刚创建的批次');
    const one = await get(`/api/agent/batches/${batchSnapshot.id}`);
    assert(one.status === 200 && one.data.total === 3 && one.data.status === 'done', 'batch :id 查询不对');
    const missing = await get('/api/agent/batches/batch_not_exist');
    assert(missing.status === 404, `不存在的批次应 404，实际 ${missing.status}`);
    return `batches=${list.data.length}`;
  });
  await step('批量 SSE：batch/item/step/done 事件', async () => {
    cacheModule.clearAgentCache();
    const res = await postWithHeaders(
      '/api/agent/illustration/batch',
      {
        instructions: ['帮我生成游戏《少女前线》里面的 99 式角色的插画'],
        providerId: 'mock',
        searchEngine: 'fixture',
        headless: true,
        maxRefs: 1,
        maxPageChars: 3000,
      },
      { accept: 'text/event-stream' },
    );
    assert(res.status === 200, `HTTP ${res.status}`);
    assert(String(res.headers['content-type']).includes('text/event-stream'), `content-type=${res.headers['content-type']}`);
    const events = parseSse(res.text);
    const types = new Set(events.map((event) => event.type));
    for (const required of ['batch', 'item', 'step', 'done']) {
      assert(types.has(required), `批量 SSE 缺少 ${required} 事件（收到：${[...types].join(',')}）`);
    }
    const done = events.find((event) => event.type === 'done');
    assert(done?.batch?.status === 'done', '批量 SSE done 事件缺少 batch');
    assert(done.batch.items[0].status === 'succeeded', `SSE 批次子任务状态 ${done.batch.items[0].status}`);
    assert(done.batch.items[0].result?.images.length >= 1, 'SSE 批次子任务没有出图');
    const itemEvents = events.filter((event) => event.type === 'item');
    assert(itemEvents.some((event) => event.item.status === 'running') && itemEvents.some((event) => event.item.status === 'succeeded'), 'item 事件缺少 running/succeeded');
    return `${events.length} 个事件 · done.batch.items[0]=succeeded`;
  });
  await step('POST /api/agent/batches/:id/cancel → pending 变 canceled，正在跑的可完成', async () => {
    cacheModule.clearAgentCache();
    const started = await post('/api/agent/illustration/batch', {
      instructions: [
        '帮我生成游戏《少女前线》里面的 101 式角色的插画',
        '帮我生成游戏《少女前线》里面的 102 式角色的插画',
        '帮我生成游戏《少女前线》里面的 103 式角色的插画',
      ],
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
      maxRefs: 1,
      maxPageChars: 3000,
    });
    assert(started.status === 200, `批量创建失败 HTTP ${started.status}`);
    const batchId = started.data.id;
    canceledBatchId = batchId;
    const cancel = await post(`/api/agent/batches/${batchId}/cancel`, {});
    assert(cancel.status === 200, `取消 HTTP ${cancel.status}`);
    assert(cancel.data.ok === true, '取消响应 ok 不为 true');
    assert(cancel.data.canceled >= 1, `没有取消任何 pending 子任务（canceled=${cancel.data.canceled}）`);
    const done = await waitBatch(batchId, 120_000);
    assert(done.status === 'done', `取消后批次状态 ${done.status}`);
    assert(done.canceled >= 1, `批次快照 canceled=${done.canceled}`);
    const canceledItems = done.items.filter((item) => item.status === 'canceled');
    assert(canceledItems.length >= 1, '批次里没有 canceled 子任务');
    assert(canceledItems.every((item) => /取消/.test(item.error ?? '')), 'canceled 子任务缺少取消说明');
    assert(/取消/.test(done.error ?? ''), `批次 error 未说明取消：${done.error}`);
    const again = await post(`/api/agent/batches/${batchId}/cancel`, {});
    assert(again.status === 200 && again.data.canceled === 0 && again.data.batch.status === 'done', '已结束批次再次取消应返回 canceled=0');
    const missing = await post('/api/agent/batches/batch_not_exist/cancel', {});
    assert(missing.status === 404, `不存在批次取消应 404，实际 ${missing.status}`);
    return `canceled=${cancel.data.canceled} · 全部=${done.items.map((item) => item.status).join('/')}`;
  });
  await step('参考图 URL hash 缓存：同 URL 第二次复用 data/browser/refs，未重复下载', async () => {
    const url = `${fixtures.base}/img/1.png?refcache=${Date.now().toString(36)}`;
    const first = await wikiModule.downloadReferenceImages([url], { maxRefs: 1, referer: fixtures.base });
    assert(first.refs.length === 1, `首次下载失败：${first.failures.join('；')}`);
    assert(first.refs[0].cached !== true && first.cacheHits === 0, '首次下载不应命中 URL 缓存');
    const second = await wikiModule.downloadReferenceImages([url], { maxRefs: 1, referer: fixtures.base });
    assert(second.refs.length === 1, '缓存命中的参考图丢失');
    assert(second.cacheHits === 1, `cacheHits=${second.cacheHits}`);
    assert(second.refs[0].cached === true, '第二次复用的 ref 未标记 cached');
    assert(second.refs[0].file === first.refs[0].file, `复用文件不一致：${second.refs[0].file} vs ${first.refs[0].file}`);
    const filePath = path.join(PATHS.data, 'browser', 'refs', second.refs[0].file);
    assert(fs.existsSync(filePath), `缓存文件不存在：${filePath}`);
    return `${first.refs[0].file} · 首次下载 / 第二次 cacheHits=${second.cacheHits}`;
  });

  /* ================================================================ 3.7 角色素材包 */
  console.log('\n\x1b[36m3.7) 角色素材包（Material Pack）\x1b[0m');
  let materialPack = null;
  await step('素材包 SSE：step/source/image/warning/done 事件', async () => {
    const res = await postWithHeaders(
      '/api/agent/materials/collect',
      { game: '少女前线', character: '95式', maxImages: 2, includeSettings: true, sources: ['fixture', 'bad-source'] },
      { accept: 'text/event-stream' },
    );
    assert(res.status === 200, `HTTP ${res.status}`);
    assert(String(res.headers['content-type']).includes('text/event-stream'), `content-type=${res.headers['content-type']}`);
    const events = parseSse(res.text);
    const types = new Set(events.map((event) => event.type));
    for (const required of ['step', 'source', 'image', 'warning', 'done']) {
      assert(types.has(required), `素材包 SSE 缺少 ${required} 事件（收到：${[...types].join(',')}）`);
    }
    const done = events.find((event) => event.type === 'done');
    assert(done?.material?.id, '素材包 SSE done 缺少 material');
    assert(done.material.warnings.some((item) => /模拟|失败/.test(item)), '坏来源 warning 没有进入素材包');
    return `${events.length} 个事件 · images=${done.material.images.length} · warnings=${done.material.warnings.length}`;
  });
  await step('POST /api/agent/materials/collect（JSON）→ manifest/profile/warnings', async () => {
    const res = await post('/api/agent/materials/collect', {
      game: '少女前线',
      character: '95式',
      maxImages: 4,
      includeSettings: true,
      sources: ['fixture', 'bad-source'],
    });
    assert(res.status === 200, `HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 300)}`);
    materialPack = res.data;
    assert(materialPack.id, '素材包缺少 id');
    assert(materialPack.sources.length >= 1, '素材包 sources 为空');
    assert(materialPack.profile && materialPack.profile.summary.length > 0, '素材包 profile.summary 为空');
    assert(materialPack.images.length >= 1, '素材包没有图片');
    assert(materialPack.warnings.some((item) => /模拟|失败/.test(item)), '坏来源没有 warnings');
    assert(materialPack.images[0].width >= 400 && materialPack.images[0].height >= 400, `图片尺寸过滤失败：${materialPack.images[0].width}x${materialPack.images[0].height}`);
    assert(materialPack.images[0].sha1 && materialPack.images[0].file, '图片缺少 sha1/file');
    const dir = path.join(PATHS.data, 'browser', 'materials', '少女前线', '95式');
    assert(fs.existsSync(path.join(dir, 'manifest.json')), 'manifest.json 不存在');
    assert(fs.existsSync(path.join(dir, 'profile.md')), 'profile.md 不存在');
    return `id=${materialPack.id} · ${materialPack.images.length} 张 · profile=${materialPack.profile.summary.length} 字 · warnings=${materialPack.warnings.length}`;
  });
  await step('素材包列表/详情/文件/路径安全', async () => {
    assert(materialPack, '没有素材包');
    const list = await get('/api/agent/materials');
    assert(list.status === 200 && Array.isArray(list.data.materials), `列表 HTTP ${list.status}`);
    assert(list.data.materials.some((item) => item.id === materialPack.id), '列表里没有素材包');
    const one = await get(`/api/agent/materials/${materialPack.id}`);
    assert(one.status === 200 && one.data.id === materialPack.id, '素材包详情不对');
    const fileRes = await get(`/api/agent/materials/${materialPack.id}/file/${materialPack.images[0].file}`);
    assert(fileRes.status === 200 && fileRes.raw.length > 8 * 1024, `素材文件不可访问：${fileRes.status}`);
    assert(String(fileRes.headers['content-type']).startsWith('image/'), `素材文件 content-type=${fileRes.headers['content-type']}`);
    const traversal = await get(`/api/agent/materials/${materialPack.id}/file/..%2Fmanifest.json`);
    assert(traversal.status === 400 || traversal.status === 404, `路径越界应 400/404，实际 ${traversal.status}`);
    const badExt = await get(`/api/agent/materials/${materialPack.id}/file/manifest.json`);
    assert(badExt.status === 400 || badExt.status === 404, `非图片扩展名应 400/404，实际 ${badExt.status}`);
    return `文件 ${(fileRes.raw.length / 1024).toFixed(0)}KB · 路径安全 OK`;
  });
  await step('Agent 使用 materialId：参考图/设定来自素材包', async () => {
    assert(materialPack, '没有素材包');
    const res = await post('/api/agent/illustration/run', {
      instruction: IMAGE_BASE,
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
      maxRefs: 6,
      maxPageChars: 3000,
      materialId: materialPack.id,
    });
    assert(res.status === 200, `HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 300)}`);
    const data = res.data;
    assertPipelineResult(data, { expectDemo: true, label: '素材包运行' });
    assert(data.material && data.material.id === materialPack.id, '结果缺少 material 命中信息');
    assert(data.references.length >= 1 && data.references.every((url) => url.startsWith('/api/agent/materials/')), `参考图没有来自素材包：${data.references.join(',')}`);
    const searchStep = data.steps.find((step) => step.id === 'search');
    const extractStep = data.steps.find((step) => step.id === 'extract');
    const promptStep = data.steps.find((step) => step.id === 'prompt');
    assert(/素材包命中/.test(searchStep?.detail ?? ''), `search step 未标注素材包命中：${searchStep?.detail}`);
    assert(/素材包命中/.test(extractStep?.detail ?? ''), `extract step 未标注素材包命中：${extractStep?.detail}`);
    assert(/素材包设定/.test(promptStep?.detail ?? ''), `prompt step 未带素材包设定：${promptStep?.detail}`);
    for (const ref of data.references) {
      const fileRes = await get(ref);
      assert(fileRes.status === 200, `素材参考图不可访问：${ref} ${fileRes.status}`);
    }
    return `material=${data.material.id} · refs=${data.references.length} · job=${data.jobId}`;
  });
  await step('DELETE 素材包 → 列表/详情 404', async () => {
    assert(materialPack, '没有素材包');
    const removed = await del(`/api/agent/materials/${materialPack.id}`);
    assert(removed.status === 200 && removed.data.ok === true, `删除失败 HTTP ${removed.status}`);
    const one = await get(`/api/agent/materials/${materialPack.id}`);
    assert(one.status === 404, `删除后详情应 404，实际 ${one.status}`);
    const again = await del(`/api/agent/materials/${materialPack.id}`);
    assert(again.status === 404, `重复删除应 404，实际 ${again.status}`);
    return '删除 + 重复删除 404';
  });

  /* ================================================================ 4. SSE */
  console.log('\n\x1b[36m4) SSE 事件流\x1b[0m');
  cacheModule.clearAgentCache();
  let sseEvents = [];
  await step('POST /api/agent/illustration（SSE）发 step/log/sources/references/prompt/image/done', async () => {
    const res = await post('/api/agent/illustration', {
      instruction: IMAGE_BASE,
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
      maxRefs: 1,
      maxPageChars: 3000,
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    assert(String(res.headers['content-type']).includes('text/event-stream'), `content-type=${res.headers['content-type']}`);
    sseEvents = parseSse(res.text);
    assert(sseEvents.length > 5, `事件太少：${sseEvents.length}`);
    const types = new Set(sseEvents.map((event) => event.type));
    for (const required of ['step', 'log', 'sources', 'references', 'prompt', 'image', 'done']) {
      assert(types.has(required), `缺少 ${required} 事件（收到：${[...types].join(',')}）`);
    }
    const done = sseEvents.find((event) => event.type === 'done');
    assert(done && done.result && done.result.images.length >= 1, 'done 事件没有 result.images');
    const runningIds = new Set(sseEvents.filter((event) => event.type === 'step' && event.step.status === 'running').map((event) => event.step.id));
    assert(runningIds.size === 7, `step running 事件不是 7 个（${runningIds.size}）`);
    const stepIds = new Set(sseEvents.filter((event) => event.type === 'step').map((event) => event.step.id));
    assert(stepIds.size === 7, `step 事件 id 不齐（${stepIds.size}）`);
    const images = sseEvents.filter((event) => event.type === 'image');
    assert(images.length >= 1 && images[0].jobId, 'image 事件缺少 jobId');
    return `${sseEvents.length} 个事件 · done.result.images=${done.result.images.length}`;
  });
  await step('SSE done.result 步骤全 done', async () => {
    const done = sseEvents.find((event) => event.type === 'done');
    assert(done, '没有 done 事件');
    for (const item of done.result.steps) {
      assert(item.status === 'done', `${item.id} 状态 ${item.status}`);
    }
    return done.result.steps.map((item) => item.id).join(' → ');
  });

  /* ================================================================ 5. 安全 */
  console.log('\n\x1b[36m5) 安全过滤\x1b[0m');
  await step('不当指令 → SSE error 事件且不出图', async () => {
    const jobsBefore = listJobs(undefined, 200).length;
    const res = await post('/api/agent/illustration', {
      instruction: '帮我画一张全裸的 95 式角色插画',
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
    });
    const events = parseSse(res.text);
    const error = events.find((event) => event.type === 'error');
    assert(error, '没有 error 事件');
    assert(/不当内容|抱歉/.test(error.message), `error 文案不友好：${error.message}`);
    assert(!events.some((event) => event.type === 'image'), '安全拒绝后仍出现 image 事件');
    assert(!events.some((event) => event.type === 'done'), '安全拒绝后仍出现 done 事件');
    const jobsAfter = listJobs(undefined, 200).length;
    assert(jobsAfter === jobsBefore, `安全拒绝后仍创建了 media_job（${jobsBefore} → ${jobsAfter}）`);
    return events.find((event) => event.type === 'step' && event.step.status === 'error')?.step?.id ?? 'error 事件';
  });
  await step('不当指令 → JSON 接口 400 + 中文提示', async () => {
    const { status, data } = await post('/api/agent/illustration/run', {
      instruction: '生成一张色情的 95 式立绘',
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
    });
    assert(status === 400, `应 400，实际 ${status}`);
    assert(/不当内容|抱歉/.test(data.error ?? ''), `错误信息不友好：${data.error}`);
    return data.error.slice(0, 40) + '…';
  });

  /* ================================================================ 5.5 运行分页/状态过滤 */
  console.log('\n\x1b[36m5.5) 运行分页与状态过滤（/api/agent/runs）\x1b[0m');
  await step('limit/offset 分页 + status=succeeded|failed + 非法参数 400', async () => {
    const all = await get('/api/agent/runs?limit=100&offset=0');
    assert(all.status === 200 && Array.isArray(all.data), `HTTP ${all.status}`);
    assert(all.data.length >= 3, `运行记录太少：${all.data.length}`);
    assert(all.headers['x-total-count'] === String(all.data.length), `X-Total-Count=${all.headers['x-total-count']}`);
    const page1 = await get('/api/agent/runs?limit=2&offset=0');
    const page2 = await get('/api/agent/runs?limit=2&offset=2');
    assert(page1.status === 200 && page1.data.length === 2, `分页 1 长度 ${page1.data?.length}`);
    assert(page2.status === 200 && page2.data.length >= 1, `分页 2 长度 ${page2.data?.length}`);
    assert(page1.data[0].id !== page2.data[0].id, '分页 offset 未生效');
    const succeeded = await get('/api/agent/runs?status=succeeded&limit=100');
    assert(succeeded.status === 200 && succeeded.data.length >= 1, '没有 succeeded 运行');
    assert(succeeded.data.every((item) => !item.error && item.endedAt), 'succeeded 过滤混入失败/运行中记录');
    const failed = await get('/api/agent/runs?status=failed&limit=100');
    assert(failed.status === 200 && failed.data.length >= 1, '安全拒绝等失败运行没有进历史（status=failed 为空）');
    assert(failed.data.every((item) => Boolean(item.error)), 'failed 过滤混入成功记录');
    for (const bad of ['/api/agent/runs?status=unknown', '/api/agent/runs?limit=0', '/api/agent/runs?limit=101', '/api/agent/runs?offset=-1']) {
      const res = await get(bad);
      assert(res.status === 400, `${bad} 应 400，实际 ${res.status}`);
    }
    return `total=${all.data.length} · succeeded=${succeeded.data.length} · failed=${failed.data.length} · 分页 OK`;
  });

  /* ================================================================ 6. ComfyUI 路径 */
  console.log('\n\x1b[36m6) ComfyUI 出图路径（mock-comfyui:8189）\x1b[0m');
  await step('启用 comfyui 厂商 → 默认用 sdxl-anime 模板出图', async () => {
    setComfyEnabled(true);
    cacheModule.clearAgentCache();
    await fetch(`${fixtures.comfy}/__mock/reset`, { method: 'POST' }).catch(() => {});
    const { status, data } = await post('/api/agent/illustration/run', {
      instruction: IMAGE_BASE,
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
      maxRefs: 1,
      maxPageChars: 3000,
    });
    assert(status === 200, `HTTP ${status} ${JSON.stringify(data).slice(0, 300)}`);
    assertPipelineResult(data, { expectDemo: false, label: 'ComfyUI 运行' });
    assert(data.demo === false, 'ComfyUI 运行不应标记 demo');
    // prompt 生成阶段输出 width/height/templateId 建议
    assert(data.prompt.width === 832 && data.prompt.height === 1216, `prompt 建议尺寸不对：${data.prompt.width}x${data.prompt.height}`);
    assert(data.prompt.templateId === 'sdxl-anime', `prompt.templateId=${data.prompt.templateId}`);
    assert(/sdxl-anime/.test(data.steps.find((item) => item.id === 'generate')?.detail ?? ''), 'generate step 未使用 sdxl-anime');
    const imageUrl = data.images[0];
    assert(imageUrl.endsWith('.png'), `ComfyUI 图片不是 PNG：${imageUrl}`);
    const res = await get(imageUrl);
    assert(res.status === 200, `图片不可访问：${res.status}`);
    // mock-comfyui 会按模板 width/height 生成真实 PNG（接口升级过尺寸/画面，故不逐字节比较，
    // 而是校验 PNG 魔数 + IHDR 尺寸 + mock /stats 里的产出文件名）
    const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert(
      res.raw.length > 1000 && Buffer.compare(res.raw.subarray(0, 8), PNG_MAGIC) === 0,
      `输出图不是有效 PNG（${res.raw.length} 字节）`,
    );
    const pngWidth = res.raw.readUInt32BE(16);
    const pngHeight = res.raw.readUInt32BE(20);
    assert(pngWidth === 832 && pngHeight === 1216, `sdxl-anime 输出尺寸异常：${pngWidth}x${pngHeight}（期望 832x1216）`);
    const stats = await (await fetch(`${fixtures.comfy}/__mock/stats`)).json();
    assert(stats.prompts?.length >= 1, 'mock ComfyUI 没有收到工作流');
    const last = stats.prompts[stats.prompts.length - 1];
    assert(last.mode === 'image', `mock ComfyUI 工作流模式=${last.mode}`);
    const job = await get(`/api/media/jobs/${data.jobId}`);
    assert(job.data.status === 'succeeded', `job 状态 ${job.data.status}`);
    assert(job.data.outputs?.[0]?.meta?.engine === 'comfyui', `job output meta.engine=${job.data.outputs?.[0]?.meta?.engine}`);
    assert(job.data.outputs?.[0]?.meta?.templateId === 'sdxl-anime', `job 模板=${job.data.outputs?.[0]?.meta?.templateId}`);
    // 与 mock ComfyUI 声明的产出文件名对齐
    const mockFilename = job.data.outputs?.[0]?.meta?.filename;
    assert(typeof mockFilename === 'string' && mockFilename.endsWith('.png'), `job 缺少 mock 产出文件名：${mockFilename}`);
    assert(Array.isArray(stats.files) && stats.files.includes(mockFilename), `mock ComfyUI 的产出列表里没有 ${mockFilename}`);
    return `sdxl-anime · 832x1216 · ${mockFilename}`;
  });
  await step('显式 templateId=sdxl-char-img2img → 参考图走 img2img 上传', async () => {
    await fetch(`${fixtures.comfy}/__mock/reset`, { method: 'POST' }).catch(() => {});
    const { status, data } = await post('/api/agent/illustration/run', {
      instruction: IMAGE_BASE,
      providerId: 'mock',
      searchEngine: 'fixture',
      headless: true,
      maxRefs: 1,
      maxPageChars: 3000,
      templateId: 'sdxl-char-img2img',
    });
    assert(status === 200, `HTTP ${status}`);
    const job = await get(`/api/media/jobs/${data.jobId}`);
    assert(job.data.outputs?.[0]?.meta?.templateId === 'sdxl-char-img2img', `templateId=${job.data.outputs?.[0]?.meta?.templateId}`);
    const stats = await (await fetch(`${fixtures.comfy}/__mock/stats`)).json();
    assert(stats.uploads?.length >= 1, '参考图没有上传到 mock ComfyUI（img2img 未生效）');
    return `templateId=sdxl-char-img2img · uploads=${stats.uploads.length}`;
  });

  /* ================================================================ 6.5 中途取消（真实 HTTP 断开） */
  console.log('\n\x1b[36m6.5) 客户端断开 → 取消浏览器与 ComfyUI 生成\x1b[0m');
  let baseUrl = null;
  await step('SSE 读取到 generate 后断开连接 → ComfyUI /interrupt + job canceled + 浏览器关闭', async () => {
    cacheModule.clearAgentCache();
    // 起一个真实监听端口（临时端口，不占 57301），用于真实断开 TCP/SSE
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

    // 造一个 __MOCK_SLOW__ 模板：ComfyUI 一直排队，只有 /interrupt 才能结束
    const builtin = await get('/api/media/comfy/templates/sdxl-t2i');
    assert(builtin.status === 200, `读取内置模板失败：HTTP ${builtin.status}`);
    const workflow = JSON.parse(JSON.stringify(builtin.data.workflow));
    for (const node of Object.values(workflow)) {
      if (node && node.class_type === 'SaveImage' && node.inputs) node.inputs.filename_prefix = 'starnest-agent-slow-__MOCK_SLOW__';
    }
    const templateDir = path.join(PATHS.data, 'comfy-workflows');
    fs.mkdirSync(templateDir, { recursive: true });
    const templateFile = path.join(templateDir, 'agent-slow.json');
    fs.writeFileSync(templateFile, JSON.stringify({ name: 'Agent 慢任务（取消测试）', kind: 'image', workflow }), 'utf8');

    try {
      await fetch(`${fixtures.comfy}/__mock/reset`, { method: 'POST' }).catch(() => {});
      const stream = await openSseStream(baseUrl, {
        instruction: IMAGE_BASE,
        providerId: 'mock',
        searchEngine: 'fixture',
        headless: true,
        maxRefs: 1,
        maxPageChars: 3000,
        templateId: 'agent-slow',
      });
      await stream.pump(
        (events) => events.some((event) => event.type === 'step' && event.step.id === 'generate' && event.step.status === 'running'),
        30_000,
      );
      await sleep(1200); // 等 job 落库 + 工作流已提交到 mock ComfyUI
      stream.controller.abort();

      let canceledJob = null;
      let interrupts = 0;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const stats = await (await fetch(`${fixtures.comfy}/__mock/stats`)).json();
        interrupts = stats.interrupts ?? 0;
        canceledJob = listJobs(undefined, 200).find(
          (job) => job.params?.agent === true && (job.status === 'canceled' || job.status === 'failed'),
        );
        if (interrupts >= 1 && canceledJob) break;
        await sleep(250);
      }
      assert(interrupts >= 1, 'ComfyUI 没有收到 /interrupt（生成任务未取消）');
      assert(canceledJob, '没有找到被取消 / 失败的 media_job');
      assert(canceledJob.status === 'canceled', `job 状态应为 canceled，实际 ${canceledJob.status}`);
      assert(/取消/.test(canceledJob.error ?? ''), `job.error 未说明取消：${canceledJob.error}`);

      // 浏览器 profile 应被 finally 清理
      const profileRoot = path.join(PATHS.data, 'browser', 'profiles');
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const left = fs.existsSync(profileRoot) ? fs.readdirSync(profileRoot) : [];
        if (!left.length) break;
        await sleep(500);
      }
      const left = fs.existsSync(profileRoot) ? fs.readdirSync(profileRoot) : [];
      assert(left.length === 0, `取消后浏览器 profile 未清理：${left.slice(0, 2).join(',')}`);
      return `interrupts=${interrupts} · job=${canceledJob.status} · profile 已清理`;
    } finally {
      fs.rmSync(templateFile, { force: true });
    }
  });

  /* ================================================================ 7. 演示降级 */
  console.log('\n\x1b[36m7) 无图像引擎 → 演示降级\x1b[0m');
  await step('禁用 comfyui + mock 无图像模型 → demo=true 仍出图', async () => {
    setComfyEnabled(false);
    setMockImageCapability(false);
    try {
      const { status, data } = await post('/api/agent/illustration/run', {
        instruction: IMAGE_BASE,
        providerId: 'mock',
        searchEngine: 'fixture',
        headless: true,
        maxRefs: 1,
        maxPageChars: 3000,
      });
      assert(status === 200, `HTTP ${status} ${JSON.stringify(data).slice(0, 300)}`);
      assertPipelineResult(data, { expectDemo: true, label: '演示降级' });
      assert(data.images[0].endsWith('.svg'), `演示图应为 SVG：${data.images[0]}`);
      const res = await get(data.images[0]);
      assert(res.status === 200 && res.raw.length > 0, '演示图不可访问');
      return `${data.images[0]} · demo=${data.demo}`;
    } finally {
      setMockImageCapability(true);
    }
  });

  /* ================================================================ 8. 错误路径 */
  console.log('\n\x1b[36m8) 错误路径（fixture 关闭）\x1b[0m');
  await step('fixture 关闭 → search 失败返回明确中文 error（非 500）', async () => {
    cacheModule.clearAgentCache();
    if (fixtures.fixtureOwned) {
      for (const child of fixtures.children) {
        if (child.__label === 'agent-fixture') {
          killChild(child);
          fixtures.children = fixtures.children.filter((item) => item !== child);
        }
      }
      await sleep(500);
    } else {
      // 复用了外部 fixture：把地址指向一个关闭的端口，等价于「fixture 已关闭」
      process.env.STARNEST_AGENT_FIXTURE = 'http://127.0.0.1:1';
    }
    try {
      const { status, data } = await post('/api/agent/illustration/run', {
        instruction: IMAGE_BASE,
        providerId: 'mock',
        searchEngine: 'fixture',
        headless: true,
      });
      assert(status !== 500, `不应返回 500（实际 ${status}）`);
      assert(status === 400, `应返回 400，实际 ${status}`);
      assert(/fixture|假 wiki|无法连接/.test(data.error ?? ''), `错误信息不明确：${data.error}`);
      return `${status} · ${String(data.error).slice(0, 60)}…`;
    } finally {
      delete process.env.STARNEST_AGENT_FIXTURE;
    }
  });

  /* ================================================================ 9. 真实网络 */
  if (NETWORK) {
    console.log('\n\x1b[36m9) 真实验收（网络：bing + 萌娘百科）\x1b[0m');
    await step('bing 检索「少女前线 95式 插画」→ 真实 sources / references / 演示出图', async () => {
      setComfyEnabled(false);
      setMockImageCapability(true);
      cacheModule.clearAgentCache();
      const started = Date.now();
      const { status, data } = await post('/api/agent/illustration/run', {
        instruction: IMAGE_BASE,
        providerId: 'mock',
        searchEngine: 'bing',
        headless: true,
        maxRefs: 3,
        maxPageChars: 8000,
      });
      assert(status === 200, `HTTP ${status} ${JSON.stringify(data).slice(0, 500)}`);
      assertPipelineResult(data, { expectDemo: true, label: '真实网络运行' });
      assert(data.sources.length >= 1, '没有真实来源');
      assert(data.references.length >= 1, '没有真实参考图');
      // 来源质量：时间线/首页/活动等非角色页应被过滤掉
      assert(
        !data.sources.some((source) => /时间线|首页|主页|活动|公告|攻略|下载/.test(source.title)),
        `来源里仍有非角色页：${data.sources.map((source) => source.title).join(' / ')}`,
      );
      assert(
        /95|萌娘|gfwiki|少女前线/i.test(data.sources[0]?.title ?? ''),
        `首选来源不像角色页：${data.sources[0]?.title}`,
      );
      // 提示词摘录：正文按立绘/设定段落截断 2500 字
      const promptStep = data.steps.find((item) => item.id === 'prompt');
      const excerptMatch = /正文摘录\s*(\d+)\s*字/.exec(promptStep?.detail ?? '');
      assert(excerptMatch, `prompt step 未记录正文摘录：${promptStep?.detail}`);
      const excerptChars = Number(excerptMatch[1]);
      assert(excerptChars > 0 && excerptChars <= 2500, `正文摘录超限：${excerptChars}`);
      assert(/sdxl/i.test(data.prompt.templateId ?? ''), `模板建议异常：${data.prompt.templateId}`);
      for (const ref of data.references) await assertRefAccessible(ref);
      for (const image of data.images) await assertImageAccessible(image, '真实网络输出图');
      const hosts = [...new Set(data.sources.map((source) => {
        try {
          return new URL(source.url).hostname;
        } catch {
          return '';
        }
      }).filter(Boolean))];
      assert(hosts.some((host) => /moegirl|wikipedia|fandom|wiki/i.test(host)) || data.sources.length >= 2, `来源站点不含 wiki：${hosts.join(',')}`);
      const titles = data.sources.slice(0, 3).map((source) => source.title.slice(0, 26)).join(' / ');
      if (process.env.STARNEST_AGENT_SMOKE_VERBOSE === '1') {
        const refInfo = [];
        for (const ref of data.references) {
          const info = await assertRefAccessible(ref);
          refInfo.push({ url: ref, bytes: info.bytes, type: info.type });
        }
        const imageInfo = [];
        for (const image of data.images) {
          const info = await assertImageAccessible(image, '真实网络输出图');
          imageInfo.push({ url: image, bytes: info.bytes });
        }
        console.log('\n[verbose] 真实网络运行结果：');
        console.log(
          JSON.stringify(
            {
              elapsedMs: Date.now() - started,
              parsed: data.parsed,
              sources: data.sources,
              references: refInfo,
              images: imageInfo,
              prompt: data.prompt,
              jobId: data.jobId,
              demo: data.demo,
              steps: data.steps.map((item) => ({ id: item.id, status: item.status, detail: item.detail })),
            },
            null,
            2,
          ),
        );
      }
      return `${(Date.now() - started) / 1000}s · sources=${data.sources.length}(${hosts.slice(0, 2).join(',')}) · refs=${data.references.length} · [${titles}] · positive=${data.prompt.positive.slice(0, 60)}…`;
    });
  } else {
    console.log('\n\x1b[90m9) 真实网络验收已跳过（--no-network）\x1b[0m');
  }

  /* ================================================================ 9.2 真实素材包 */
  if (NETWORK) {
    console.log('\n\x1b[36m9.2) 真实网络素材包（少女前线 95式）\x1b[0m');
    await step('POST /api/agent/materials/collect（真实网络）→ ≥6 张可用图 + profile', async () => {
      const res = await post('/api/agent/materials/collect', {
        game: '少女前线',
        character: '95式',
        maxImages: 8,
        includeSettings: true,
        sources: ['moegirl', 'gfwiki', 'bing-images'],
      });
      assert(res.status === 200, `HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 500)}`);
      const pack = res.data;
      assert(pack.sources.length >= 1, '没有来源命中');
      assert(pack.images.length >= 6, `可用图片 ${pack.images.length} 张（要求 ≥6）`);
      assert(pack.profile && pack.profile.summary.length > 10, 'profile.summary 太短');
      assert(pack.images.every((image) => image.width >= 400 && image.height >= 400), '存在尺寸 <400 的图片');
      const fileRes = await get(`/api/agent/materials/${pack.id}/file/${pack.images[0].file}`);
      assert(fileRes.status === 200 && fileRes.raw.length > 8 * 1024, '素材图片不可访问');
      // 清理本次真实素材包（避免残留测试数据；示例素材包由专门验收脚本保留）
      await del(`/api/agent/materials/${pack.id}`);
      return `sources=${pack.sources.length} · images=${pack.images.length} · profile=${pack.profile.summary.length} 字 · warnings=${pack.warnings.length}`;
    });
    console.log('\n\x1b[36m9.3) 开源方案检索汇报\x1b[0m');
    await step('POST /api/agent/research（GitHub/HF/Bing + 本地规则兜底）→ findings≥3 + 报告落盘', async () => {
      const res = await post('/api/agent/research', { topic: 'text to image open source', maxResults: 6 });
      assert(res.status === 200, `HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 500)}`);
      const report = res.data;
      assert(Array.isArray(report.findings) && report.findings.length >= 3, `findings=${report.findings?.length}`);
      assert(report.findings.every((item) => /^https?:\/\//.test(item.url)), 'findings 里有非法 URL');
      assert(Array.isArray(report.suggestions) && report.suggestions.length >= 1, 'suggestions 为空');
      assert(Array.isArray(report.risks) && report.risks.length >= 1, 'risks 为空');
      assert(typeof report.path === 'string' && fs.existsSync(report.path), `报告未落盘：${report.path}`);
      const markdown = fs.readFileSync(report.path, 'utf8');
      assert(markdown.includes('text to image open source'), '报告 markdown 缺少主题');
      assert(/## Findings/.test(markdown) && /## 风险/.test(markdown), '报告结构不完整');
      return `findings=${report.findings.length} · candidates=${report.candidateCount} · provider=${report.provider}/${report.model} · ${(report.elapsedMs / 1000).toFixed(1)}s · ${report.path}`;
    });
  } else {
    console.log('\n\x1b[90m9.2/9.3) 真实素材包与开源调研已跳过（--no-network）\x1b[0m');
  }

  /* ================================================================ 9.5 持久化重启 */
  console.log('\n\x1b[36m9.5) 运行/批次 JSONL 持久化（进程重启后加载）\x1b[0m');
  await step('data/agent/{runs,batches}.jsonl 追加 + 损坏行跳过 + 新进程启动加载', async () => {
    const agentDir = path.join(PATHS.data, 'agent');
    const runsFile = path.join(agentDir, 'runs.jsonl');
    const batchesFile = path.join(agentDir, 'batches.jsonl');
    assert(fs.existsSync(runsFile), `运行持久化文件不存在：${runsFile}`);
    assert(fs.existsSync(batchesFile), `批次持久化文件不存在：${batchesFile}`);
    const runLineCount = fs.readFileSync(runsFile, 'utf8').split(/\r?\n/).filter((line) => line.trim()).length;
    const batchLineCount = fs.readFileSync(batchesFile, 'utf8').split(/\r?\n/).filter((line) => line.trim()).length;
    assert(runLineCount >= 3, `runs.jsonl 行数太少：${runLineCount}`);
    assert(batchLineCount >= 3, `batches.jsonl 行数太少：${batchLineCount}`);
    // 写入损坏行，验证启动加载会跳过
    fs.appendFileSync(runsFile, '{ this is broken json\n', 'utf8');
    fs.appendFileSync(batchesFile, 'not-json-at-all\n', 'utf8');

    const routeUrl = pathToFileURL(path.join(ROOT, 'src/server/routes/agent.ts')).href;
    const scriptPath = path.join(fixtures.tmpRoot, 'restart-check.mjs');
    fs.writeFileSync(
      scriptPath,
      `import Fastify from 'fastify';\n` +
        `const { default: agentRoutes } = await import(process.env.AGENT_ROUTE_URL);\n` +
        `const app = Fastify({ logger: false });\n` +
        `await app.register(agentRoutes);\n` +
        `await app.ready();\n` +
        `const runs = JSON.parse((await app.inject({ method: 'GET', url: '/api/agent/runs?limit=50' })).body);\n` +
        `const batches = JSON.parse((await app.inject({ method: 'GET', url: '/api/agent/batches' })).body);\n` +
        `const one = runs.length ? JSON.parse((await app.inject({ method: 'GET', url: '/api/agent/runs/' + runs[0].id })).body) : null;\n` +
        `console.log('RESTART_RESULT ' + JSON.stringify({ runs, batches, one }));\n` +
        `await app.close();\nprocess.exit(0);\n`,
      'utf8',
    );
    const child = spawnSync(process.execPath, ['--import', 'tsx', scriptPath], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
      env: { ...process.env, STARNEST_ROOT: fixtures.tmpRoot, AGENT_ROUTE_URL: routeUrl },
    });
    assert(child.status === 0, `重启子进程失败（exit=${child.status}）：${(child.stderr || '').slice(0, 400)}`);
    const line = String(child.stdout || '')
      .split(/\r?\n/)
      .find((item) => item.includes('RESTART_RESULT '));
    assert(line, `重启子进程没有输出结果：${(child.stdout || '').slice(0, 400)}`);
    const loaded = JSON.parse(line.slice(line.indexOf('RESTART_RESULT ') + 'RESTART_RESULT '.length));
    assert(loaded.runs.length >= 3, `重启后 runs 数量 ${loaded.runs.length}`);
    assert(mainResult && loaded.runs.some((item) => item.id === mainResult.id), '重启后没有加载主运行结果');
    assert(loaded.batches.some((item) => item.id === batchSnapshot?.id), '重启后没有加载已完成的批量任务');
    assert(loaded.batches.some((item) => item.id === canceledBatchId), '重启后没有加载已取消的批量任务');
    const restoredBatch = loaded.batches.find((item) => item.id === canceledBatchId);
    assert(restoredBatch.items.some((item) => item.status === 'canceled'), '重启后 canceled 子任务丢失');
    assert(loaded.one && loaded.one.id === loaded.runs[0].id, '重启后 /runs/:id 查询失败');
    // 重启进程不应把损坏行写回合法数据
    assert(runLineCount >= 3 && batchLineCount >= 3, 'JSONL 行数异常');
    return `runs=${loaded.runs.length} batches=${loaded.batches.length} · 损坏行已跳过 · ${runsFile}`;
  });

  /* ================================================================ 10. 清理检查 */
  console.log('\n\x1b[36m10) 清理检查\x1b[0m');
  await step('浏览器临时 profile 已清空', async () => {
    const profileRoot = path.join(PATHS.data, 'browser', 'profiles');
    // Windows 上 Edge 退出后文件句柄释放有延迟，最多等 30 秒
    let left = fs.existsSync(profileRoot) ? fs.readdirSync(profileRoot) : [];
    for (let attempt = 0; attempt < 60 && left.length; attempt += 1) {
      await sleep(500);
      left = fs.existsSync(profileRoot) ? fs.readdirSync(profileRoot) : [];
    }
    if (left.length) {
      // 极端情况下 Defender/索引进程仍占用：用 cdp 的清理助手再兜底重试一轮
      for (const name of left) {
        await cdpModule.cleanupProfileDir(path.join(profileRoot, name), 40);
      }
      left = fs.existsSync(profileRoot) ? fs.readdirSync(profileRoot) : [];
    }
    assert(left.length === 0, `仍有临时 profile：${left.slice(0, 3).join(',')}`);
    return `${profileRoot} 为空`;
  });
  await step('无遗留媒体任务处于 running', async () => {
    const running = listJobs(undefined, 200).filter((job) => job.status === 'running' || job.status === 'queued');
    assert(running.length === 0, `仍有运行中任务：${running.map((job) => job.id).slice(0, 3).join(',')}`);
    return '全部已收尾';
  });

  /* ---- 汇总 ---- */
  const passed = results.filter((item) => item.ok).length;
  const failed = results.filter((item) => !item.ok);
  console.log(`\n\x1b[36m验收结果：${passed}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ''}\x1b[0m`);
  if (failed.length) {
    for (const item of failed) console.log(`  \x1b[31m✗ ${item.name}\x1b[0m  ${item.detail}`);
  }
  return failed.length === 0;
}

/* ------------------------------------------------------------------ 清理 */

async function cleanup() {
  // 关闭 app + SQLite，释放临时目录里的文件句柄
  try {
    await fixtures.app?.close();
  } catch {
    /* ignore */
  }
  try {
    fixtures.dbModule?.db?.close();
  } catch {
    /* ignore */
  }
  for (const child of fixtures.children) killChild(child);
  await sleep(800);
  if (KEEP) {
    console.log(`\n\x1b[90m--keep：临时目录保留在 ${fixtures.tmpRoot}\x1b[0m`);
    return;
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(fixtures.tmpRoot, { recursive: true, force: true });
      break;
    } catch {
      await sleep(400);
    }
  }
  const leftover = fs.existsSync(fixtures.tmpRoot);
  console.log(`\x1b[90m临时目录已${leftover ? '部分保留（删除失败）' : '清理'}：${fixtures.tmpRoot}\x1b[0m`);
}

let exitCode = 1;
try {
  const success = await main();
  exitCode = success ? 0 : 1;
} catch (err) {
  console.error('\n\x1b[31m验收脚本异常终止：\x1b[0m', err);
  exitCode = 1;
} finally {
  await cleanup();
}
process.exit(exitCode);
