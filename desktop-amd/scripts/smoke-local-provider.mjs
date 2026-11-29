#!/usr/bin/env node
/**
 * 星巢 · 本地大模型 provider 自动同步验收（不启动真实模型，使用 mock OpenAI 端点）
 *
 * 作用：验证「引擎工作台启动本地模型 → 自动 upsert qwen-local / swift-local provider →
 * 提示词润色走该 provider」这条链路，而不需要真机加载 Qwen/Swift（避免 32GB 内存机器 OOM）。
 *
 * 原理：引擎 start 会先探测 `http://127.0.0.1:<port>/v1/models`；若已在线则走幂等路径直接同步
 * provider，不会调用 modelctl 拉起模型。脚本在 8000 起一个极轻量 mock，验证完后关闭。
 *
 * 用法：
 *   node scripts/smoke-local-provider.mjs                 # 默认验证 Qwen（8000）
 *   node scripts/smoke-local-provider.mjs --port 8080 --id swift15
 */
import http from 'node:http';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const BASE = arg('base', 'http://127.0.0.1:57301').replace(/\/+$/, '');
const PORT = Number(arg('port', '8000'));
const ENGINE_ID = arg('id', 'qwen27b');
const MODEL_ID = arg('model', ENGINE_ID === 'swift15' ? 'swift-1.5-iq3_xxs' : 'qwen3.8-27b');
const PROVIDER_ID = ENGINE_ID === 'swift15' ? 'swift-local' : 'qwen-local';
const CONTEXT = ENGINE_ID === 'swift15' ? 262144 : 196608;

let passed = 0;
let failed = 0;
const ok = (name, detail = '') => {
  passed += 1;
  console.log(`  \x1b[32m✓\x1b[0m ${name}${detail ? `  \x1b[90m${detail}\x1b[0m` : ''}`);
};
const bad = (name, detail = '') => {
  failed += 1;
  console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  \x1b[90m${detail}\x1b[0m` : ''}`);
};

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** 极简 OpenAI 兼容 mock：/health、/v1/models、/v1/chat/completions */
function startMock() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/health')) return json(res, 200, { status: 'ok', loaded: true });
      if (url.startsWith('/v1/models')) {
        return json(res, 200, {
          object: 'list',
          data: [{ id: MODEL_ID, object: 'model', max_model_len: CONTEXT, owned_by: 'mock' }],
        });
      }
      if (url.startsWith('/v1/chat/completions') && req.method === 'POST') {
        let raw = '';
        req.on('data', (chunk) => {
          raw += chunk;
        });
        req.on('end', () => {
          let body = {};
          try {
            body = JSON.parse(raw || '{}');
          } catch {
            body = {};
          }
          const content = JSON.stringify({
            prompt: 'mock-local-prompt, masterpiece, best quality, 1girl, solo, black long straight hair, golden eyes, white dress',
            negative: 'lowres, worst quality, bad anatomy',
          });
          if (body.stream) {
            res.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
            });
            const chunk = { id: 'mock-chunk', object: 'chat.completion.chunk', model: MODEL_ID, choices: [{ index: 0, delta: { content }, finish_reason: null }] };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          json(res, 200, {
            id: 'mock-completion',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: MODEL_ID,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          });
        });
        return;
      }
      json(res, 404, { error: 'not found' });
    });
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

async function api(path, init) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function main() {
  console.log(`\n\x1b[36m星巢 StarNest · 本地模型 provider 同步验收\x1b[0m  ${BASE}  mock:${PORT} (${ENGINE_ID})`);

  let server;
  try {
    server = await startMock();
  } catch (err) {
    console.error(`  端口 ${PORT} 已被占用或无法监听：${err.message}`);
    console.error('  请先停止该端口上的真实模型，或换 --port 验证。');
    process.exit(2);
  }

  try {
    // 0) mock 就绪
    const models = await fetch(`http://127.0.0.1:${PORT}/v1/models`).then((r) => r.json());
    if (Array.isArray(models.data) && models.data[0]?.id === MODEL_ID) ok('mock OpenAI 端点就绪', `${MODEL_ID} @ ${PORT}`);
    else bad('mock OpenAI 端点就绪');

    // 1) 引擎状态探测：应当识别为 running（HTTP 交叉验证）
    const before = await api(`/api/engines/${ENGINE_ID}/status?refresh=1`);
    if (before.status === 200 && before.data?.running === true) ok('引擎状态探测为 running', `pid=${before.data?.pid ?? '—'}`);
    else bad('引擎状态探测为 running', `HTTP ${before.status}`);

    // 2) start 幂等路径：不调用 modelctl，直接同步 provider
    const started = await api(`/api/engines/${ENGINE_ID}/start`, { method: 'POST', body: '{}' });
    if (started.status === 200 && started.data?.ok === true && started.data?.already === true) {
      ok('start 幂等（未拉起真实模型）', 'already=true');
    } else {
      bad('start 幂等（未拉起真实模型）', `HTTP ${started.status} ${JSON.stringify(started.data).slice(0, 160)}`);
    }
    const providerSync = started.data?.provider;
    if (providerSync?.id === PROVIDER_ID) ok('start 返回 provider 同步信息', `${providerSync.id} created=${providerSync.created} updated=${providerSync.updated}`);
    else bad('start 返回 provider 同步信息', JSON.stringify(providerSync));

    // 3) 厂商列表出现 qwen-local / swift-local
    const providers = await api('/api/providers');
    const provider = Array.isArray(providers.data) ? providers.data.find((item) => item.id === PROVIDER_ID) : null;
    if (provider) {
      const urlOk = String(provider.baseUrl || '').includes(`:${PORT}`);
      const modelOk = JSON.stringify(provider.models ?? []).includes(MODEL_ID);
      if (urlOk && modelOk) ok('provider 已同步 baseUrl + 模型', `${provider.id} → ${provider.baseUrl}`);
      else bad('provider 已同步 baseUrl + 模型', `baseUrl=${provider.baseUrl} models=${JSON.stringify(provider.models)}`);
    } else {
      bad('provider 已同步 baseUrl + 模型', '厂商列表里没有该 provider');
    }

    // 4) 提示词润色走本地 provider（mock 返回严格 JSON）
    const enhanced = await api('/api/ai/prompt-enhance', {
      method: 'POST',
      body: JSON.stringify({ prompt: `黑长直少女，金瞳，白裙，樱花（smoke-${Date.now()}`, mode: 'anime', providerId: ENGINE_ID }),
    });
    const data = enhanced.data ?? {};
    if (enhanced.status === 200 && typeof data.prompt === 'string' && data.prompt.toLowerCase().includes('mock-local-prompt') && data.source === 'model') {
      ok('prompt-enhance 走本地端点', `model=${data.model} source=${data.source} providerId=${data.providerId}`);
    } else {
      bad('prompt-enhance 走本地端点（期望 mock 模型返回）', `HTTP ${enhanced.status} source=${data.source} providerId=${data.providerId} prompt=${String(data.prompt ?? '').slice(0, 120)} note=${String(data.note ?? '').slice(0, 80)}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  if (failed) {
    console.log(`\n\x1b[31m${failed} 项失败\x1b[0m · ${passed} 项通过\n`);
    process.exit(1);
  }
  console.log(`\n\x1b[32m全部通过\x1b[0m · ${passed}/${passed}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
