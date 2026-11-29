#!/usr/bin/env node
/**
 * 本地模型提示词增强 · 全自动验收（不占 57301、不污染真实 data/）
 *
 * 做什么：
 * 1. 自举：临时 STARNEST_ROOT（.tmp/prompt-smoke-*）+ 动态 import 服务端模块，注册 aiRoutes，用 app.inject() 打接口；
 * 2. 内联假依赖（不落盘）：
 *    - 假 OpenAI 兼容服务：GET /v1/models + POST /v1/chat/completions（SSE 流式；一个模型回「代码块包住的 JSON」，
 *      另一个回中文散文）→ 验证 JSON 清洗、缓存命中、模型选择优先级；
 *    - 假 ComfyUI + WD14：/upload/image、/prompt、/history/:id（返回带下划线/nsfw/blurry 的标签）→ 验证参考图链路；
 * 3. 断言：规则兜底（中文→英文 tag）、JSON 清洗、5 分钟缓存（含 mode 参与 key）、标签整理、参考图→提示词、
 *    WD14 离线 503、参数 400；
 * 4. 真实本地模型（可选）：若本机 8000 / 8080 / Ollama 11434 在线，用真实模型跑 1 次并打印耗时；
 * 5. 清理：关 app / SQLite / 假服务，删除临时目录（--keep 保留现场）。
 *
 * 用法：
 *   node scripts/smoke-prompt.mjs            # 全量（含可选的真实本地模型测试）
 *   node scripts/smoke-prompt.mjs --no-real  # 只跑确定性用例，不碰真实本地模型
 *   node scripts/smoke-prompt.mjs --keep     # 保留临时目录便于排查
 *
 * 说明：脚本会自动用 `--import tsx` 重新执行自己（服务端是 TS 源码），无需手动加参数。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ 自举：用 tsx 重新执行 */

if (process.env.__STARNEST_PROMPT_SMOKE_TSX !== '1') {
  const result = spawnSync(
    process.execPath,
    ['--use-system-ca', '--import', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { cwd: ROOT, stdio: 'inherit', env: { ...process.env, __STARNEST_PROMPT_SMOKE_TSX: '1' }, windowsHide: true },
  );
  process.exit(result.status ?? 1);
}

const args = process.argv.slice(2);
const KEEP = args.includes('--keep');
const NO_REAL = args.includes('--no-real');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fixtures = {
  tmpRoot: path.join(ROOT, '.tmp', `prompt-smoke-${process.pid}-${Date.now().toString(36)}`),
  app: null,
  dbModule: null,
  openai: null,
  swift: null,
  comfy: null,
};

process.env.STARNEST_ROOT = fixtures.tmpRoot;
process.env.STARNEST_PORT = '0';
// 假模型是瞬间返回的，压短超时能更快暴露「超时降级」问题
process.env.STARNEST_PROMPT_ENHANCE_TIMEOUT_MS = '15000';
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
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/* ------------------------------------------------------------------ 假 OpenAI 兼容服务 */

const GOOD_JSON = [
  'masterpiece, best quality, 1girl, solo, long hair, night, city, neon lights, ' +
    'cinematic lighting, anime illustration',
].join('');

function startFakeOpenAI(preferredPort, label) {
  const state = { label, requests: [], fixedPort: false, port: 0 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const sendJson = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/v1/models' && req.method === 'GET') {
        return sendJson(200, { data: [{ id: 'json-good' }, { id: 'json-garbage' }] });
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        let payload = {};
        try {
          payload = JSON.parse(body || '{}');
        } catch {
          /* ignore */
        }
        const model = String(payload.model ?? '');
        state.requests.push({ model, at: Date.now() });
        const content =
          model === 'json-garbage'
            ? '好的，我帮你把提示词扩写得更完整：夜晚的少女站在霓虹街头，画面有电影感。'
            : '```json\n' +
              JSON.stringify({
                prompt: GOOD_JSON,
                negative: 'worst quality, low quality, watermark',
                tags: ['masterpiece', '1girl', 'solo', 'neon lights'],
              }) +
              '\n```\n以上是润色结果。';
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        // 分段推 SSE，顺便验证网关的流式聚合
        const chars = Array.from(content);
        for (let index = 0; index < chars.length; index += 24) {
          const piece = chars.slice(index, index + 24).join('');
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
        }
        res.write(
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":80,"total_tokens":200}}\n\n',
        );
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      return sendJson(404, { error: 'not found' });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (preferredPort && err.code === 'EADDRINUSE') {
        server.listen(0, '127.0.0.1', () => {
          state.port = server.address().port;
          resolve({ server, state });
        });
        return;
      }
      reject(err);
    });
    server.listen(preferredPort || 0, '127.0.0.1', () => {
      state.port = server.address().port;
      state.fixedPort = Boolean(preferredPort) && state.port === preferredPort;
      resolve({ server, state });
    });
  });
}

/* ------------------------------------------------------------------ 假 ComfyUI + WD14 反推 */

const FAKE_TAG_TEXT =
  '1girl, blue_hair, school_uniform, smile, looking_at_viewer, long_hair, white_dress, outdoors, nsfw, blurry';

function startFakeComfy() {
  const state = { uploads: 0, prompts: 0 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const sendJson = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/upload/image' && req.method === 'POST') {
        state.uploads += 1;
        return sendJson(200, { name: 'starnest-tag-input.png', subfolder: '' });
      }
      if (req.url === '/prompt' && req.method === 'POST') {
        state.prompts += 1;
        return sendJson(200, { prompt_id: 'prompt-smoke-1' });
      }
      if (req.url === '/history/prompt-smoke-1' && req.method === 'GET') {
        return sendJson(200, {
          'prompt-smoke-1': {
            status: { completed: true, status_str: 'success' },
            outputs: { 2: { tags: FAKE_TAG_TEXT } },
          },
        });
      }
      if (req.url === '/system_stats' && req.method === 'GET') {
        return sendJson(200, { system: { comfyui_version: 'smoke' } });
      }
      return sendJson(404, { error: 'not found' });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, state });
    });
  });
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
    /* 非 JSON */
  }
  return { status: res.statusCode, data, text };
}

const get = (url) => inject('GET', url);
const post = (url, body) => inject('POST', url, body);

/* ------------------------------------------------------------------ 断言小工具 */

function assertTagsClean(tags, label) {
  assert(Array.isArray(tags) && tags.length > 0, `${label}：tags 为空`);
  for (const tag of tags) {
    assert(typeof tag === 'string' && tag.length > 0, `${label}：非法 tag ${JSON.stringify(tag)}`);
    assert(!tag.includes('_'), `${label}：tag 里还有下划线（${tag}）`);
    assert(!/nsfw|nude|loli|underage/i.test(tag), `${label}：tag 里还有不安全词（${tag}）`);
  }
}

function assertQualityFirst(tags, label) {
  const first = String(tags[0] ?? '');
  assert(/masterpiece|best quality|score_\d+/i.test(first), `${label}：质量词不在最前（首 tag=${first}）`);
}

function assertSafeNegative(negative, label) {
  assert(typeof negative === 'string' && negative.length > 0, `${label}：negative 为空`);
  assert(/nsfw/i.test(negative), `${label}：negative 缺少 nsfw`);
  assert(/underage|child/i.test(negative), `${label}：negative 缺少 child/underage`);
  assert(/worst quality|low quality/i.test(negative), `${label}：negative 缺少质量词`);
}

/* ------------------------------------------------------------------ 主流程 */

async function main() {
  console.log(`\n\x1b[36m星巢 StarNest · 本地模型提示词增强验收\x1b[0m`);
  console.log(`  \x1b[90m临时根目录：${fixtures.tmpRoot}\x1b[0m`);
  console.log(`  \x1b[90m真实本地模型测试：${NO_REAL ? '跳过（--no-real）' : '开启'}\x1b[0m\n`);

  /* ---- 假依赖 ---- */
  // 优先占用 8000 / 8080：这样能真实覆盖「本机正在运行的本地模型」优先级逻辑
  fixtures.openai = await startFakeOpenAI(8000, 'fake-local-8000');
  fixtures.swift = await startFakeOpenAI(8080, 'fake-swift-8080');
  fixtures.comfy = await startFakeComfy();
  console.log(
    `  \x1b[90m假依赖：OpenAI ${fixtures.openai.state.port}${fixtures.openai.state.fixedPort ? '（8000）' : ''} · ` +
      `Swift ${fixtures.swift.state.port}${fixtures.swift.state.fixedPort ? '（8080）' : ''} · ComfyUI ${fixtures.comfy.port}\x1b[0m\n`,
  );

  /* ---- 动态加载服务端模块（必须在 STARNEST_ROOT 设置之后） ---- */
  const { default: Fastify } = await import('fastify');
  const dbModule = await import('../src/server/db.ts');
  const catalogModule = await import('../src/shared/catalog.ts');
  const { default: aiRoutes } = await import('../src/server/routes/ai.ts');
  fixtures.dbModule = dbModule;

  // 临时库播种：mock（默认聊天厂商，验证「演示引擎 → 规则兜底」）+ 两个假模型入口
  const mockPreset = catalogModule.PROVIDER_PRESETS.find((preset) => preset.presetId === 'mock');
  if (mockPreset) {
    dbModule.upsertProvider({ ...catalogModule.presetToProvider(mockPreset, 'mock'), enabled: true, apiKey: '' });
  }
  dbModule.upsertProvider({
    id: 'fake-local',
    name: '测试本地模型（8000）',
    kind: 'openai',
    baseUrl: `http://127.0.0.1:${fixtures.openai.state.port}/v1`,
    enabled: true,
    apiKey: '',
    models: [
      { id: 'json-good', label: 'JSON 正常模型', capabilities: ['chat'] },
      { id: 'json-garbage', label: '非 JSON 模型', capabilities: ['chat'] },
    ],
  });
  dbModule.upsertProvider({
    id: 'comfyui',
    name: 'ComfyUI（测试）',
    kind: 'comfyui',
    baseUrl: `http://127.0.0.1:${fixtures.comfy.port}`,
    enabled: true,
    apiKey: '',
    models: [{ id: 'sdxl', label: 'SDXL', capabilities: ['image'] }],
  });

  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 * 1024 });
  await app.register(aiRoutes);
  await app.ready();
  fixtures.app = app;

  /* ================================================================ 1. 基础探测 */
  console.log('\x1b[36m1) 基础探测\x1b[0m');

  await step('GET /api/ai/ping', async () => {
    const res = await get('/api/ai/ping');
    assert(res.status === 200, `HTTP ${res.status}`);
    assert(res.data?.implemented === true, 'implemented != true');
    assert(Array.isArray(res.data?.modes) && res.data.modes.includes('anime'), 'modes 缺少 anime');
    return `${res.data.modes.join('/')} · ${res.data.endpoints?.length ?? 0} 个接口`;
  });

  await step('GET /api/ai/status（本地模型探测）', async () => {
    const res = await get('/api/ai/status');
    assert(res.status === 200, `HTTP ${res.status}`);
    const data = res.data;
    assert(data?.implemented === true, 'implemented != true');
    assert(data.local?.qwen27b && data.local?.swift15, '缺少 qwen27b / swift15 探测结果');
    assert(typeof data.local.qwen27b.online === 'boolean', 'qwen27b.online 不是布尔');
    assert(typeof data.cache?.size === 'number', '缺少 cache.size');
    assert(typeof data.ready === 'boolean', '缺少 ready');
    return `ready=${data.ready} · qwen27b=${data.local.qwen27b.online ? '在线' : '离线'} · swift15=${data.local.swift15.online ? '在线' : '离线'}`;
  });

  /* ================================================================ 2. 模型路径：JSON 清洗 */
  console.log('\x1b[36m2) 模型路径 + JSON 清洗 + 缓存\x1b[0m');

  const cachePrompt = '霓虹灯下的赛博朋克少女，电影感';
  let firstResult = null;

  await step('指定 providerId + 模型（代码块 JSON 清洗）', async () => {
    const before = fixtures.openai.state.requests.filter((item) => item.model === 'json-good').length;
    const res = await post('/api/ai/prompt-enhance', {
      prompt: cachePrompt,
      mode: 'anime',
      providerId: 'fake-local',
      model: 'json-good',
    });
    assert(res.status === 200, `HTTP ${res.status} ${res.text.slice(0, 160)}`);
    const data = res.data;
    assert(data.source === 'model', `source=${data.source}（期望 model，note=${data.note ?? ''}）`);
    assert(data.providerId === 'fake-local', `providerId=${data.providerId}`);
    assert(data.model === 'json-good', `model=${data.model}`);
    assert(data.cached === false, '首次请求不应命中缓存');
    assert(!data.prompt.includes('```'), 'prompt 里还有 Markdown 代码块');
    assert(!/以上是润色结果/.test(data.prompt), 'prompt 里混进了模型解释文字');
    assert(/neon lights/i.test(data.prompt), 'prompt 缺少模型返回的 neon lights');
    assert(/masterpiece/i.test(data.prompt), 'prompt 缺少质量词');
    assertTagsClean(data.tags, 'prompt-enhance');
    assertQualityFirst(data.tags, 'prompt-enhance');
    assertSafeNegative(data.negative, 'prompt-enhance');
    assert(typeof data.elapsedMs === 'number' && data.elapsedMs >= 0, 'elapsedMs 非法');
    const after = fixtures.openai.state.requests.filter((item) => item.model === 'json-good').length;
    assert(after === before + 1, `假模型调用次数异常：${before} → ${after}`);
    firstResult = data;
    return `${data.tags.length} tags · ${data.elapsedMs}ms · ${data.usage?.totalTokens ?? '?'} tokens`;
  });

  await step('同 prompt+mode 命中缓存（5 分钟内复用）', async () => {
    if (!firstResult) throw new Error('上一步没有拿到结果');
    const before = fixtures.openai.state.requests.length;
    const res = await post('/api/ai/prompt-enhance', {
      prompt: cachePrompt,
      mode: 'anime',
      providerId: 'fake-local',
      model: 'json-good',
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    assert(res.data.cached === true, 'cached 应为 true');
    assert(res.data.source === 'cache', `source=${res.data.source}（期望 cache）`);
    assert(res.data.prompt === firstResult.prompt, '缓存结果与首次不一致');
    const after = fixtures.openai.state.requests.length;
    assert(after === before, `缓存命中时不应再调模型：${before} → ${after}`);
    return '命中缓存且未重复调用模型';
  });

  await step('缓存 key 含 mode（换模式会重新调用）', async () => {
    const before = fixtures.openai.state.requests.length;
    const res = await post('/api/ai/prompt-enhance', {
      prompt: cachePrompt,
      mode: 'general',
      providerId: 'fake-local',
      model: 'json-good',
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    assert(res.data.cached === false, '不同 mode 不应命中同一缓存');
    const after = fixtures.openai.state.requests.length;
    assert(after === before + 1, `换 mode 后应重新调用模型：${before} → ${after}`);
    return `mode=${res.data.mode}`;
  });

  /* ================================================================ 3. 规则兜底 */
  console.log('\x1b[36m3) 规则兜底（模型回非 JSON / 中文扩写）\x1b[0m');

  await step('模型返回非 JSON → 本地规则兜底', async () => {
    const res = await post('/api/ai/prompt-enhance', {
      prompt: '雨后的霓虹街道，赛博朋克夜景',
      mode: 'scene',
      providerId: 'fake-local',
      model: 'json-garbage',
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const data = res.data;
    assert(data.source === 'rule', `source=${data.source}（期望 rule）`);
    assert(data.providerId === 'rule', `providerId=${data.providerId}`);
    assert(data.model === 'starnest-heuristic', `model=${data.model}`);
    assert(Boolean(data.note), '规则兜底应带 note');
    assert(/不是可解析的 JSON/.test(data.note), `note 未说明 JSON 解析失败：${data.note}`);
    assert(/rain|wet/i.test(data.prompt), `规则兜底没翻译「雨后」：${data.prompt}`);
    assert(/neon/i.test(data.prompt), `规则兜底没翻译「霓虹」：${data.prompt}`);
    assert(/no humans|scenery/i.test(data.prompt), `场景模式缺少 no humans/scenery：${data.prompt}`);
    assertTagsClean(data.tags, 'scene');
    assertSafeNegative(data.negative, 'scene');
    return `${data.tags.length} tags · ${data.elapsedMs}ms`;
  });

  await step('sheet 模式规则兜底（三视图关键词）', async () => {
    const res = await post('/api/ai/prompt-enhance', {
      prompt: '少女三视图，白发红瞳，白色连衣裙，白底',
      mode: 'sheet',
      providerId: 'fake-local',
      model: 'json-garbage',
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const data = res.data;
    assert(data.mode === 'sheet', `mode=${data.mode}`);
    assert(data.source === 'rule', `source=${data.source}`);
    for (const keyword of ['character design sheet', 'turnaround', 'white background']) {
      assert(data.prompt.includes(keyword), `sheet 模板缺少 ${keyword}：${data.prompt}`);
    }
    assert(/1girl|1other/.test(data.prompt), `没有识别出人物：${data.prompt}`);
    assert(/white hair/.test(data.prompt), '没有翻译白发');
    assert(/red eyes/.test(data.prompt), '没有翻译红瞳');
    assertTagsClean(data.tags, 'sheet');
    assertSafeNegative(data.negative, 'sheet');
    return `${data.tags.length} tags`;
  });

  await step('指定不存在的厂商 → 自动降级 + note 说明', async () => {
    const res = await post('/api/ai/prompt-enhance', {
      prompt: '森林里的小屋，清晨薄雾',
      mode: 'scene',
      providerId: 'provider-not-exist',
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const data = res.data;
    // 指定厂商不存在时不报错：自动降级到「正在运行的本机端点」；本用例里 8000 是假模型 → 走模型，
    // 若本机 8000 没被假模型占用则会继续降级到规则兜底，两种都算合格，只要 note 说明原因。
    assert(data.providerId !== 'provider-not-exist', '不应把不存在的厂商原样返回');
    assert(/不存在/.test(data.note ?? ''), `note 未说明厂商不存在：${data.note}`);
    assert(data.prompt.length > 0, 'prompt 为空');
    assertSafeNegative(data.negative, 'fallback-provider');
    return `${data.providerId}/${data.model} · ${data.elapsedMs}ms`;
  });

  await step('空 prompt → 400 中文错误', async () => {
    const res = await post('/api/ai/prompt-enhance', { prompt: '   ' });
    assert(res.status === 400, `HTTP ${res.status}（期望 400）`);
    assert(
      typeof res.data?.error === 'string' && /prompt|提示词/.test(res.data.error),
      `error 不友好：${res.text.slice(0, 120)}`,
    );
    return res.data.error.slice(0, 40);
  });

  /* ================================================================ 4. 本地模型选择优先级 */
  console.log('\x1b[36m4) 本地模型选择优先级\x1b[0m');

  await step('不指定 provider → 自动选中正在运行的本机端点', async () => {
    if (!fixtures.openai.state.fixedPort) {
      return '跳过：8000 被占用（本机已有真实模型在跑，属于更好情况）';
    }
    const res = await post('/api/ai/prompt-enhance', {
      prompt: '海边的灯塔，黄昏，长焦',
      mode: 'general',
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const data = res.data;
    assert(data.source === 'model', `source=${data.source}（期望 model）`);
    assert(data.providerId === 'fake-local', `providerId=${data.providerId}（期望 fake-local）`);
    return `自动选中 ${data.providerId}/${data.model} · ${data.elapsedMs}ms`;
  });

  await step('providerId=qwen27b 别名（8000）', async () => {
    if (!fixtures.openai.state.fixedPort) return '跳过：8000 被占用';
    const res = await post('/api/ai/prompt-enhance', {
      prompt: '图书馆里的银发少女，暖光',
      mode: 'anime',
      providerId: 'qwen27b',
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const data = res.data;
    assert(data.source === 'model', `source=${data.source}`);
    assert(data.providerId === 'qwen27b', `providerId=${data.providerId}`);
    assert(data.model === 'json-good', `model=${data.model}（应取 /v1/models 探测到的第一个）`);
    return `${data.providerId}/${data.model} · ${data.elapsedMs}ms`;
  });

  await step('providerId=swift15 别名（8080）', async () => {
    if (!fixtures.swift.state.fixedPort) return '跳过：8080 被占用';
    const res = await post('/api/ai/prompt-enhance', {
      prompt: '水彩风格的云海，日出',
      mode: 'scene',
      providerId: 'swift15',
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const data = res.data;
    assert(data.source === 'model', `source=${data.source}`);
    assert(data.providerId === 'swift15', `providerId=${data.providerId}`);
    return `${data.providerId}/${data.model} · ${data.elapsedMs}ms`;
  });

  /* ================================================================ 5. WD14 标签整理 */
  console.log('\x1b[36m5) WD14 标签整理（prompt-refine-tags）\x1b[0m');

  await step('去重 / 下划线转空格 / 排序 / 补质量词 / 过滤不安全词', async () => {
    const res = await post('/api/ai/prompt-refine-tags', {
      tags: [
        '1girl',
        'blue_hair',
        'blue hair',
        'score_9',
        'masterpiece',
        'smile',
        'long_hair',
        'score_8_up',
        'nsfw',
        'blurry',
        'watermark',
        'outdoors',
      ],
    });
    assert(res.status === 200, `HTTP ${res.status}`);
    const data = res.data;
    assertTagsClean(data.tags, 'refine');
    assertQualityFirst(data.tags, 'refine');
    const blueHair = data.tags.filter((tag) => tag === 'blue hair').length;
    assert(blueHair === 1, `blue hair 没有去重（出现 ${blueHair} 次）`);
    assert(data.tags.includes('1girl'), '缺少 1girl');
    assert(data.tags.includes('smile'), '缺少 smile');
    assert(data.tags.includes('outdoors'), '缺少 outdoors');
    assert(data.tags.indexOf('1girl') > data.tags.indexOf('score_9'), '人数 tag 应排在质量词之后');
    for (const removedTag of ['nsfw', 'blurry', 'watermark']) {
      assert(data.removed.includes(removedTag), `removed 里缺少 ${removedTag}`);
      assert(!data.tags.includes(removedTag), `tags 里不应再有 ${removedTag}`);
    }
    for (const addedTag of ['best quality', 'very aesthetic']) {
      assert(data.added.includes(addedTag), `added 里缺少 ${addedTag}`);
      assert(data.tags.includes(addedTag), `tags 里缺少补的质量词 ${addedTag}`);
    }
    assertSafeNegative(data.negative, 'refine');
    return `${data.count} tags（补 ${data.added.length} / 删 ${data.removed.length}）`;
  });

  /* ================================================================ 6. 参考图 → 提示词 */
  console.log('\x1b[36m6) 参考图 → 反推 → 润色（prompt-from-image）\x1b[0m');

  const PNG_1X1 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  await step('data URL 参考图 → WD14 反推 → 标签整理 → 模型润色', async () => {
    const res = await post('/api/ai/prompt-from-image', {
      ref: `data:image/png;base64,${PNG_1X1}`,
      mode: 'anime',
      providerId: 'fake-local',
      model: 'json-good',
    });
    assert(res.status === 200, `HTTP ${res.status} ${res.text.slice(0, 200)}`);
    const data = res.data;
    assert(Array.isArray(data.tags) && data.tags.length >= 6, `反推标签过少：${data.tags?.length}`);
    assert(data.tags.includes('school uniform'), '标签里没有 school uniform（下划线没转空格）');
    assert(!data.tags.some((tag) => tag.includes('_')), '标签里还有下划线');
    assert(!data.tags.includes('nsfw'), 'nsfw 没被过滤');
    assert(data.refine.removed.includes('nsfw'), 'refine.removed 缺少 nsfw');
    assert(data.refine.removed.includes('blurry'), 'refine.removed 缺少 blurry');
    assert(data.model === 'json-good', `model=${data.model}`);
    assert(data.providerId === 'fake-local', `providerId=${data.providerId}`);
    assert(data.tagModel === 'wd-v1-4-moat-tagger-v2', `tagModel=${data.tagModel}`);
    assert(typeof data.tagElapsedMs === 'number' && data.tagElapsedMs >= 0, 'tagElapsedMs 非法');
    assert(/neon lights/i.test(data.prompt), '润色结果缺少模型输出内容');
    assertSafeNegative(data.negative, 'from-image');
    return `${data.tags.length} 标签 · 反推 ${data.tagElapsedMs}ms · 总 ${data.elapsedMs}ms`;
  });

  await step('WD14 / ComfyUI 离线 → 503 + 中文 hint', async () => {
    dbModule.upsertProvider({
      id: 'comfyui',
      name: 'ComfyUI（测试）',
      kind: 'comfyui',
      baseUrl: 'http://127.0.0.1:9',
      enabled: true,
      apiKey: '',
      models: [{ id: 'sdxl', label: 'SDXL', capabilities: ['image'] }],
    });
    const res = await post('/api/ai/prompt-from-image', {
      ref: `data:image/png;base64,${PNG_1X1}`,
      mode: 'anime',
    });
    assert(res.status === 503, `HTTP ${res.status}（期望 503）`);
    assert(/反推失败/.test(res.data?.error ?? ''), `error 不友好：${res.text.slice(0, 160)}`);
    assert(/ComfyUI/.test(res.data?.hint ?? ''), 'hint 没提示 ComfyUI');
    return res.data.error.slice(0, 60);
  });

  await step('非法参考图 ref → 400', async () => {
    const res = await post('/api/ai/prompt-from-image', { ref: '/etc/passwd' });
    assert(res.status === 400, `HTTP ${res.status}（期望 400）`);
    assert(/无法读取/.test(res.data?.error ?? ''), `error 不友好：${res.text.slice(0, 160)}`);
    return res.data.error.slice(0, 40);
  });

  /* ================================================================ 7. 真实本地模型（可选） */
  console.log('\x1b[36m7) 真实本地模型（可选）\x1b[0m');

  if (NO_REAL) {
    ok('真实本地模型测试', '跳过（--no-real）');
  } else {
    await step('真实本地模型调用（8000 / 8080 / Ollama，在线才跑）', async () => {
      const realPrompt = '夜晚的赛博朋克少女站在雨后的霓虹街头，电影感';

      // 8000 / 8080：被假服务占用时说明本机没有真实模型，跳过
      const candidates = [];
      if (!fixtures.openai.state.fixedPort) candidates.push({ providerId: 'qwen27b', label: 'Qwen3.8-27B vLLM（8000）' });
      if (!fixtures.swift.state.fixedPort) candidates.push({ providerId: 'swift15', label: 'Swift-1.5（8080）' });

      const ollamaOnline = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(2000) })
        .then(async (res) => (res.ok ? await res.json() : null))
        .catch(() => null);
      if (ollamaOnline?.models?.length) {
        const installed = ollamaOnline.models.map((item) => item.name);
        const model =
          installed.find((name) => /qwen3:8b/.test(name)) ??
          installed.find((name) => !/embed/i.test(name)) ??
          installed[0];
        dbModule.upsertProvider({
          id: 'ollama',
          name: 'Ollama（本地）',
          kind: 'ollama',
          baseUrl: 'http://127.0.0.1:11434',
          enabled: true,
          apiKey: '',
          models: [{ id: model, label: `Ollama ${model}`, capabilities: ['chat'] }],
        });
        candidates.push({ providerId: 'ollama', model, label: `Ollama ${model}（11434）` });
      }

      if (!candidates.length) {
        return '本地模型未启动（8000 / 8080 / 11434 都不可用），已跳过真实模型测试';
      }

      const previousTimeout = process.env.STARNEST_PROMPT_ENHANCE_TIMEOUT_MS;
      process.env.STARNEST_PROMPT_ENHANCE_TIMEOUT_MS = '180000';
      const startedAt = Date.now();
      try {
        let lastError = '';
        for (const candidate of candidates) {
          const res = await post('/api/ai/prompt-enhance', {
            prompt: realPrompt,
            mode: 'anime',
            providerId: candidate.providerId,
            ...(candidate.model ? { model: candidate.model } : {}),
          });
          if (res.status !== 200) {
            lastError = `HTTP ${res.status}`;
            continue;
          }
          const data = res.data;
          const wallMs = Date.now() - startedAt;
          if (data.source !== 'model') {
            lastError = `source=${data.source}（note：${String(data.note ?? '').slice(0, 120)}）`;
            continue;
          }
          assertSafeNegative(data.negative, candidate.label);
          assert(/masterpiece/i.test(data.prompt), `${candidate.label}：prompt 缺少质量词`);
          assert(data.prompt.length > 40, `${candidate.label}：prompt 太短`);
          console.log(`  \x1b[90m真实模型：${candidate.label} → ${data.model} · 接口 ${data.elapsedMs}ms · 实际 ${wallMs}ms\x1b[0m`);
          console.log(`  \x1b[90mprompt：${data.prompt.slice(0, 240)}\x1b[0m`);
          return `${candidate.label} · ${data.model} · ${data.elapsedMs}ms（实际 ${wallMs}ms）`;
        }
        throw new Error(`本地模型在线但调用失败：${lastError}`);
      } finally {
        if (previousTimeout === undefined) delete process.env.STARNEST_PROMPT_ENHANCE_TIMEOUT_MS;
        else process.env.STARNEST_PROMPT_ENHANCE_TIMEOUT_MS = previousTimeout;
      }
    });
  }

  /* ---- 汇总 ---- */
  const passed = results.filter((item) => item.ok).length;
  const failed = results.filter((item) => !item.ok);
  console.log(
    `\n\x1b[36m验收结果：${passed}/${results.length} 通过${failed.length ? `，${failed.length} 失败` : ''}\x1b[0m`,
  );
  if (failed.length) {
    for (const item of failed) console.log(`  \x1b[31m✗ ${item.name}\x1b[0m  ${item.detail}`);
  }
  return failed.length === 0;
}

/* ------------------------------------------------------------------ 清理 */

async function cleanup() {
  try {
    await fixtures.app?.close();
  } catch {
    /* ignore */
  }
  try {
    await fixtures.dbModule?.db?.close();
  } catch {
    /* ignore */
  }
  for (const key of ['openai', 'swift', 'comfy']) {
    const item = fixtures[key];
    if (!item?.server) continue;
    try {
      item.server.closeAllConnections?.();
      await new Promise((resolve) => item.server.close(resolve));
    } catch {
      /* ignore */
    }
  }
  await sleep(500);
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
  console.error('\x1b[31m验收脚本异常：\x1b[0m', err);
  exitCode = 1;
} finally {
  await cleanup();
}
process.exit(exitCode);
