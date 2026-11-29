#!/usr/bin/env node
/**
 * 星巢 StarNest — 本地假 ComfyUI（无 GPU 环境验证用）
 *
 * 只实现星巢适配器用到的 ComfyUI HTTP 子集：
 *   GET  /system_stats      → 伪造 AMD Radeon AI PRO R9700 / 32GB 显存
 *   GET  /object_info       → CheckpointLoaderSimple 的 ckpt_name 列表
 *   POST /prompt            → 记录工作流，返回 prompt_id
 *   GET  /history/{id}      → 第一次返回 {}，之后按模板类型返回 images / gifs / videos 产出
 *   GET  /view              → 回传生成的小文件（真 PNG / 假 mp4/webm/gif/webp 字节）
 *   POST /upload/image      → multipart 上传参考图，返回文件名
 *   POST /interrupt         → 记录中断次数；慢任务被中断后 /history 返回 execution_interrupted
 *   GET  /queue             → 空队列
 *   --- 仅测试用的调试接口 ---
 *   GET  /__mock/stats      → 查看收到的 prompt / uploads / interrupts（断言用）
 *   POST /__mock/reset      → 清空状态
 *
 * 工作流里只要包含这些标记就能模拟不同行为：
 *   __MOCK_SLOW__        第一次 /history 之后一直排队，直到 /interrupt（验证取消）
 *   __MOCK_EXEC_ERROR__  执行阶段报错（验证错误映射 / 节点错误摘要）
 *   SaveVideo / CreateVideo           → videos 产出（mp4）
 *   VHS_VideoCombine                  → gifs 产出（mp4）
 *   SaveAnimatedWEBP                  → images 产出（webp）
 *   其它                               → images 产出（png）
 *
 * 用法：
 *   node scripts/mock-comfyui.mjs                 # 监听 127.0.0.1:8189
 *   node scripts/mock-comfyui.mjs --port 8199     # 换端口
 *   MOCK_COMFY_PORT=8199 node scripts/mock-comfyui.mjs
 * 然后在星巢「设置 → 模型与厂商 → ComfyUI」把 Base URL 改成 http://127.0.0.1:8189。
 */

import http from 'node:http';
import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';

/* ------------------------------------------------------------------ 参数 */

const argv = process.argv.slice(2);
function argValue(name, fallback) {
  const withEquals = argv.find((item) => item.startsWith(`${name}=`));
  if (withEquals) return withEquals.slice(name.length + 1);
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('-')) return argv[index + 1];
  return fallback;
}

const PORT = Number(argValue('--port', process.env.MOCK_COMFY_PORT || 8189));
const HOST = argValue('--host', process.env.MOCK_COMFY_HOST || '127.0.0.1');
const QUIET = argv.includes('--quiet');

const CHECKPOINTS = [
  'sd_xl_base_1.0.safetensors',
  'sd_xl_refiner_1.0.safetensors',
  'flux1-dev-fp8.safetensors',
  'wan2.2_t2v_14B_fp8_scaled.safetensors',
];

/* ------------------------------------------------------------------ 假文件字节 */

/** 1x1 透明 PNG（兜底） */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

/** 从工作流里读生成尺寸（EmptyLatentImage / EmptySD3LatentImage / EmptyHunyuanLatentVideo） */
function canvasSizeOf(workflow) {
  for (const node of Object.values(workflow ?? {})) {
    if (!node || typeof node !== 'object') continue;
    if (!/^Empty(LatentImage|SD3LatentImage|HunyuanLatentVideo)$/.test(String(node.class_type ?? ''))) continue;
    const width = Number(node.inputs?.width);
    const height = Number(node.inputs?.height);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width: Math.min(1536, Math.max(64, Math.round(width))), height: Math.min(1536, Math.max(64, Math.round(height))) };
    }
  }
  return { width: 512, height: 512 };
}

/**
 * 生成一张有辨识度的占位 PNG（渐变天空 + 落日 + 山影 + 樱花点），尺寸跟随模板宽高。
 * 仅用于 mock 验收 / 文档截图，不代表真实模型出图。
 */
function makePlaceholderPng(width, height, seedText = '') {
  const w = Math.max(64, Math.min(1536, Math.round(width)));
  const h = Math.max(64, Math.min(1536, Math.round(height)));
  let hash = 2166136261;
  for (const ch of String(seedText)) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  const rand = () => {
    hash = (Math.imul(hash, 1664525) + 1013904223) >>> 0;
    return hash / 0xffffffff;
  };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  const sunX = w * (0.5 + (rand() - 0.5) * 0.2);
  const sunY = h * (0.3 + rand() * 0.12);
  const sunR = Math.min(w, h) * 0.16;
  const petals = Array.from({ length: 60 }, () => ({
    x: rand() * w,
    y: rand() * h,
    r: 1 + rand() * 3,
    a: 0.35 + rand() * 0.5,
  }));
  for (let y = 0; y < h; y += 1) {
    const row = y * (w * 3 + 1);
    raw[row] = 0; // filter: none
    const t = y / h;
    const bgR = 34 + t * 170;
    const bgG = 20 + t * 60;
    const bgB = 48 + t * 120;
    // 山影高度
    const hill = h * (0.72 + 0.05 * Math.sin((y / h) * 6.28));
    for (let x = 0; x < w; x += 1) {
      let r = bgR;
      let g = bgG;
      let b = bgB;
      const dx = x - sunX;
      const dy = y - sunY;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < sunR) {
        const k = 1 - dist / sunR;
        r = 255 - 30 * k;
        g = 190 - 90 * k;
        b = 140 - 60 * k;
      }
      if (y > hill) {
        const k = Math.min(1, (y - hill) / (h - hill));
        r = 28 + 20 * k;
        g = 22 + 16 * k;
        b = 46 + 30 * k;
      }
      for (const petal of petals) {
        const pdx = x - petal.x;
        const pdy = y - petal.y;
        if (pdx * pdx + pdy * pdy < petal.r * petal.r) {
          r = r + (255 - r) * petal.a;
          g = g + (182 - g) * petal.a;
          b = b + (193 - b) * petal.a;
        }
      }
      const idx = row + 1 + x * 3;
      raw[idx] = Math.max(0, Math.min(255, Math.round(r)));
      raw[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      raw[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 带 ftyp box 的假 mp4（够让嗅探逻辑识别成 mp4） */
function makeMp4() {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  ftyp.writeUInt32BE(512, 12);
  ftyp.write('isom', 16, 'ascii');
  ftyp.write('mp41', 20, 'ascii');
  return Buffer.concat([ftyp, Buffer.from('mock-comfyui video payload', 'utf8')]);
}

/** 假 webm（EBML 魔数） */
function makeWebm() {
  const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);
  return Buffer.concat([header, Buffer.from('mock-comfyui webm payload', 'utf8')]);
}

/** 假 gif */
function makeGif() {
  return Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from([1, 0, 1, 0, 0, 0, 0, 0]), Buffer.from(';', 'ascii')]);
}

/** 假 webp（RIFF....WEBP） */
function makeWebp() {
  const payload = Buffer.from('mock-comfyui webp payload', 'utf8');
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(payload.length + 4, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, Buffer.from('VP8 ', 'ascii'), payload]);
}

/* ------------------------------------------------------------------ 状态 */

function emptyState() {
  return {
    prompts: new Map(), // prompt_id → record
    order: [], // prompt_id 顺序
    files: new Map(), // filename → { buffer, mime }
    uploads: [], // [{ name, size, at }]
    interrupts: 0,
    nextNumber: 1,
    queueRunning: [], // prompt_id 列表（已开始执行）
    queuePending: [], // prompt_id 列表（排队中）
    queueDeleted: [], // 被 POST /queue {delete:[...]} 删掉的 prompt_id
  };
}

let state = emptyState();

/* ------------------------------------------------------------------ 工具 */

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function readBody(req, limit = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体太大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  return JSON.parse(raw.toString('utf8'));
}

function log(...args) {
  if (!QUIET) console.log('[mock-comfyui]', ...args);
}

function makePromptId() {
  return `mock-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 根据工作流 JSON 文本判断「输出类型」和特殊行为 */
function analyzeWorkflow(workflow) {
  const text = JSON.stringify(workflow ?? {});
  const slow = text.includes('__MOCK_SLOW__');
  const execError = text.includes('__MOCK_EXEC_ERROR__');
  const queued = text.includes('__MOCK_QUEUED__');
  const rateLimited = text.includes('__MOCK_429__');
  let mode = 'image';
  if (text.includes('"VHS_VideoCombine"')) mode = 'gif-mp4';
  else if (text.includes('"SaveAnimatedWEBP"')) mode = 'webp';
  else if (text.includes('"SaveVideo"') || text.includes('"CreateVideo"')) mode = 'video';
  const outputClass =
    mode === 'video'
      ? ['SaveVideo', 'CreateVideo', 'VHS_VideoCombine']
      : mode === 'gif-mp4'
        ? ['VHS_VideoCombine']
        : mode === 'webp'
          ? ['SaveAnimatedWEBP']
          : ['SaveImage', 'PreviewImage'];
  let outputNodeId = '';
  for (const [id, node] of Object.entries(workflow ?? {})) {
    if (node && typeof node === 'object' && typeof node.class_type === 'string' && outputClass.includes(node.class_type)) {
      outputNodeId = id;
      break;
    }
  }
  if (!outputNodeId) {
    const ids = Object.keys(workflow ?? {});
    outputNodeId = ids.length ? ids[ids.length - 1] : '9';
  }
  return { slow, execError, queued, rateLimited, mode, outputNodeId };
}

/** 校验 CheckpointLoaderSimple.ckpt_name（模拟 ComfyUI 400 + node_errors） */
function validateCheckpoints(workflow) {
  const nodeErrors = {};
  for (const [id, node] of Object.entries(workflow ?? {})) {
    if (!node || typeof node !== 'object') continue;
    if (node.class_type !== 'CheckpointLoaderSimple') continue;
    const ckpt = node.inputs?.ckpt_name;
    if (typeof ckpt !== 'string') continue;
    if (!CHECKPOINTS.includes(ckpt)) {
      nodeErrors[id] = {
        class_type: 'CheckpointLoaderSimple',
        errors: [
          {
            type: 'value_not_in_list',
            message: `Value not in list: ckpt_name: '${ckpt}' not in ${JSON.stringify(CHECKPOINTS)}`,
            details: 'checkpoint 文件不存在',
          },
        ],
      };
    }
  }
  return nodeErrors;
}

function makeOutput(record) {
  const { mode, outputNodeId } = record.analysis;
  const stamp = Date.now().toString(36);
  if (mode === 'video') {
    const filename = `starnest_mock_${record.number}_${stamp}.mp4`;
    state.files.set(filename, { buffer: makeMp4(), mime: 'video/mp4' });
    return { outputs: { [outputNodeId]: { videos: [{ filename, subfolder: '', type: 'output' }] } } };
  }
  if (mode === 'gif-mp4') {
    const filename = `starnest_mock_${record.number}_${stamp}.mp4`;
    state.files.set(filename, { buffer: makeMp4(), mime: 'video/mp4' });
    return { outputs: { [outputNodeId]: { gifs: [{ filename, subfolder: '', type: 'output', format: 'video/h264-mp4' }] } } };
  }
  if (mode === 'webp') {
    const filename = `starnest_mock_${record.number}_${stamp}.webp`;
    state.files.set(filename, { buffer: makeWebp(), mime: 'image/webp' });
    return { outputs: { [outputNodeId]: { images: [{ filename, subfolder: '', type: 'output' }] } } };
  }
  const filename = `starnest_mock_${record.number}_${stamp}.png`;
  const { width, height } = canvasSizeOf(record.workflow);
  state.files.set(filename, {
    buffer: makePlaceholderPng(width, height, `${record.promptId}:${JSON.stringify(record.workflow?.seed ?? '')}`),
    mime: 'image/png',
  });
  return { outputs: { [outputNodeId]: { images: [{ filename, subfolder: '', type: 'output' }] } } };
}

function makeHistoryEntry(record) {
  // 第一次查询总是返回空对象（模拟 ComfyUI 提交后异步执行）
  if (record.historyCalls < 2) return {};
  if (record.analysis.slow && !record.interrupted) return {};
  if (record.analysis.slow && record.interrupted) {
    return {
      status: {
        status_str: 'error',
        completed: true,
        messages: [
          [
            'execution_interrupted',
            { prompt_id: record.promptId, node_id: record.analysis.outputNodeId, node_type: 'KSampler' },
          ],
        ],
      },
      outputs: {},
    };
  }
  if (record.analysis.execError) {
    return {
      status: {
        status_str: 'error',
        completed: true,
        messages: [
          [
            'execution_error',
            {
              prompt_id: record.promptId,
              node_id: record.analysis.outputNodeId,
              node_type: 'KSampler',
              exception_message: '模拟执行错误：CUDA out of memory（mock）',
              exception_type: 'torch.OutOfMemoryError',
            },
          ],
        ],
      },
      outputs: {},
    };
  }
  const { outputs } = makeOutput(record);
  return {
    status: { status_str: 'success', completed: true, messages: [] },
    outputs,
  };
}

/** 解析 multipart/form-data 里 name="image" 的文件（够用即可） */
function parseMultipartImage(buffer, contentType) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]).trim() : '';
  if (!boundary) return null;
  const delimiter = Buffer.from(`--${boundary}`, 'utf8');
  let cursor = 0;
  while (cursor < buffer.length) {
    const start = buffer.indexOf(delimiter, cursor);
    if (start < 0) break;
    const partStart = start + delimiter.length;
    if (buffer.subarray(partStart, partStart + 2).toString() === '--') break;
    const next = buffer.indexOf(delimiter, partStart);
    if (next < 0) break;
    // 头部与 body 之间隔 \r\n\r\n；body 结束后是 \r\n
    const part = buffer.subarray(partStart + 2, next - 2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const nameMatch = /name="([^"]+)"/.exec(headers);
      const filenameMatch = /filename="([^"]*)"/.exec(headers);
      if (nameMatch && nameMatch[1] === 'image') {
        const filename = (filenameMatch && filenameMatch[1]) || 'upload.png';
        return { filename, content: part.subarray(headerEnd + 4) };
      }
    }
    cursor = next;
  }
  return null;
}

/* ------------------------------------------------------------------ 队列 */

/** 真实 ComfyUI /queue 每项是 [number, prompt_id, prompt, extra_data, outputs_to_execute] */
function queueEntryOf(record) {
  return [record.number, record.promptId, record.workflow, {}, Object.keys(record.workflow ?? {})];
}

function removeFromQueue(stateRef, promptId) {
  stateRef.queueRunning = stateRef.queueRunning.filter((id) => id !== promptId);
  stateRef.queuePending = stateRef.queuePending.filter((id) => id !== promptId);
}

function finalizeQueue(stateRef, promptId) {
  removeFromQueue(stateRef, promptId);
}

function queuePayload(stateRef) {
  const entries = (ids) => ids.map((id) => stateRef.prompts.get(id)).filter(Boolean).map(queueEntryOf);
  return {
    queue_running: entries(stateRef.queueRunning),
    queue_pending: entries(stateRef.queuePending),
  };
}

/* ------------------------------------------------------------------ HTTP 服务 */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = url.pathname;

  try {
    /* ---- 调试接口 ---- */
    if (pathname === '/__mock/stats' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        interrupts: state.interrupts,
        uploads: state.uploads,
        files: [...state.files.keys()],
        queue: {
          running: state.queueRunning,
          pending: state.queuePending,
          deleted: state.queueDeleted,
        },
        prompts: state.order.map((id) => {
          const record = state.prompts.get(id);
          return {
            prompt_id: record.promptId,
            number: record.number,
            historyCalls: record.historyCalls,
            mode: record.analysis.mode,
            slow: record.analysis.slow,
            execError: record.analysis.execError,
            queued: record.analysis.queued,
            rateLimited: record.analysis.rateLimited,
            rateLimitHits: record.rateLimitHits ?? 0,
            interrupted: record.interrupted,
            queueDeleted: Boolean(record.queueDeleted),
            prompt: record.workflow,
            body: record.body,
          };
        }),
      });
    }
    if (pathname === '/__mock/reset' && req.method === 'POST') {
      state = emptyState();
      return sendJson(res, 200, { ok: true });
    }

    /* ---- ComfyUI 兼容接口 ---- */
    if (pathname === '/system_stats' && req.method === 'GET') {
      return sendJson(res, 200, {
        system: {
          os: 'nt',
          ram_total: 68719476736,
          ram_free: 51539607552,
          comfyui_version: '0.3.45-mock',
          python_version: '3.12.7 (mock)',
          pytorch_version: '2.8.0+rocm-mock',
          embedded_python: false,
        },
        devices: [
          {
            name: 'AMD Radeon AI PRO R9700',
            type: 'cuda',
            index: 0,
            vram_total: 34359738368,
            vram_free: 30064771072,
            torch_vram_total: 34359738368,
            torch_vram_free: 30064771072,
          },
        ],
      });
    }

    if (pathname === '/object_info' && req.method === 'GET') {
      return sendJson(res, 200, {
        CheckpointLoaderSimple: {
          input: { required: { ckpt_name: [CHECKPOINTS, {}] } },
          output: ['MODEL', 'CLIP', 'VAE'],
          output_name: ['MODEL', 'CLIP', 'VAE'],
        },
        CheckpointLoader: {
          input: { required: { config_name: [['v1-inference.yaml'], {}], ckpt_name: [CHECKPOINTS, {}] } },
          output: ['MODEL', 'CLIP', 'VAE'],
        },
        UNETLoader: {
          input: {
            required: {
              unet_name: [
                [
                  'flux1-dev-fp8.safetensors',
                  'wan2.1_t2v_14B_fp8_e4m3fn.safetensors',
                  'wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors',
                  'wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors',
                ],
                {},
              ],
              weight_dtype: [['default', 'fp8_e4m3fn'], {}],
            },
          },
          output: ['MODEL'],
        },
        CLIPLoader: {
          input: {
            required: {
              clip_name: [['t5xxl_fp8_e4m3fn.safetensors', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', 'clip_l.safetensors'], {}],
              type: [['stable_diffusion', 'flux', 'wan'], {}],
            },
          },
          output: ['CLIP'],
        },
        DualCLIPLoader: {
          input: {
            required: {
              clip_name1: [['t5xxl_fp8_e4m3fn.safetensors', 'clip_l.safetensors'], {}],
              clip_name2: [['clip_l.safetensors', 't5xxl_fp8_e4m3fn.safetensors'], {}],
              type: [['flux', 'sdxl', 'sd3'], {}],
            },
          },
          output: ['CLIP'],
        },
        TripleCLIPLoader: {
          input: {
            required: {
              clip_name1: [['clip_l.safetensors'], {}],
              clip_name2: [['clip_g.safetensors'], {}],
              clip_name3: [['t5xxl_fp8_e4m3fn.safetensors'], {}],
            },
          },
          output: ['CLIP'],
        },
        VAELoader: {
          input: { required: { vae_name: [['ae.safetensors', 'wan_2.1_vae.safetensors', 'sdxl_vae.safetensors'], {}] } },
          output: ['VAE'],
        },
        LoraLoader: {
          input: {
            required: {
              lora_name: [
                ['detail_tweaker_xl.safetensors', 'film_grain.safetensors', 'wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors'],
                {},
              ],
              strength_model: [1, {}],
              strength_clip: [1, {}],
            },
          },
          output: ['MODEL', 'CLIP'],
        },
        LoraLoaderModelOnly: {
          input: { required: { lora_name: [['detail_tweaker_xl.safetensors'], {}], strength_model: [1, {}] } },
          output: ['MODEL'],
        },
        ControlNetLoader: {
          input: { required: { control_net_name: [['control_v11p_sd15_canny.pth', 'flux_controlnet_union.safetensors'], {}] } },
          output: ['CONTROL_NET'],
        },
        KSampler: { input: { required: {} }, output: ['LATENT'] },
        KSamplerAdvanced: { input: { required: {} }, output: ['LATENT'] },
        ModelSamplingSD3: { input: { required: { shift: [8, {}] } }, output: ['MODEL'] },
        EmptyHunyuanLatentVideo: { input: { required: {} }, output: ['LATENT'] },
        CreateVideo: { input: { required: {} }, output: [] },
        SaveImage: { input: { required: {} }, output: [] },
        SaveVideo: { input: { required: {} }, output: [] },
        VHS_VideoCombine: { input: { required: {} }, output: [] },
        SaveAnimatedWEBP: { input: { required: {} }, output: [] },
      });
    }

    if (pathname === '/prompt' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const workflow = body && body.prompt;
      if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) {
        return sendJson(res, 400, {
          error: { type: 'invalid_prompt', message: 'prompt 必须是「节点 id → 节点」对象' },
          node_errors: {},
        });
      }
      const nodeErrors = validateCheckpoints(workflow);
      if (Object.keys(nodeErrors).length) {
        return sendJson(res, 400, {
          error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation' },
          node_errors: nodeErrors,
        });
      }
      const promptId = makePromptId();
      const analysis = analyzeWorkflow(workflow);
      const record = {
        promptId,
        number: state.nextNumber++,
        workflow,
        body,
        analysis,
        historyCalls: 0,
        rateLimitHits: 0,
        interrupted: false,
        queueDeleted: false,
        submittedAt: Date.now(),
      };
      state.prompts.set(promptId, record);
      state.order.push(promptId);
      state.queuePending.push(promptId);
      log(
        `/prompt ${promptId} mode=${analysis.mode}${analysis.slow ? ' slow' : ''}${analysis.execError ? ' exec-error' : ''}` +
          `${analysis.queued ? ' queued' : ''}${analysis.rateLimited ? ' rate-limited' : ''}`,
      );
      return sendJson(res, 200, { prompt_id: promptId, number: record.number, node_errors: {} });
    }

    if (pathname.startsWith('/history/') && req.method === 'GET') {
      const promptId = decodeURIComponent(pathname.slice('/history/'.length));
      const record = state.prompts.get(promptId);
      if (!record) return sendJson(res, 200, {});
      record.historyCalls += 1;

      // 模拟 ComfyUI 被限流：第 2、3 次查询返回 429（星巢应指数退避后继续）
      if (record.analysis.rateLimited && record.historyCalls >= 2 && record.historyCalls <= 3) {
        record.rateLimitHits = (record.rateLimitHits ?? 0) + 1;
        return sendJson(res, 429, { error: 'mock rate limit', details: 'too many requests' });
      }

      // 排队标记：永远不执行（验证 /queue 删除 / 取消逻辑）
      if (record.analysis.queued) return sendJson(res, 200, {});

      // 第一次查询：从 pending 进入 running（和真实 ComfyUI 一致）
      if (record.historyCalls === 1 && state.queuePending.includes(promptId)) {
        state.queuePending = state.queuePending.filter((id) => id !== promptId);
        if (!state.queueRunning.includes(promptId)) state.queueRunning.push(promptId);
      }

      const entry = makeHistoryEntry(record);
      if (!Object.keys(entry).length) return sendJson(res, 200, {});
      finalizeQueue(state, promptId);
      return sendJson(res, 200, { [promptId]: entry });
    }

    if (pathname === '/view' && req.method === 'GET') {
      const filename = url.searchParams.get('filename') || '';
      const file = state.files.get(filename);
      if (!file) return sendJson(res, 404, { error: `文件不存在：${filename}` });
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Content-Length': file.buffer.length,
        'Cache-Control': 'no-store',
      });
      return res.end(file.buffer);
    }

    if (pathname === '/upload/image' && req.method === 'POST') {
      const contentType = req.headers['content-type'] || '';
      const raw = await readBody(req);
      const parsed = parseMultipartImage(raw, String(contentType));
      if (!parsed) return sendJson(res, 400, { error: '没有找到 image 文件字段' });
      const safeName = parsed.filename.replace(/[^\w.-]+/g, '_') || 'upload.png';
      const filename = safeName.startsWith('starnest-') ? safeName : `mock-upload-${Date.now().toString(36)}-${safeName}`;
      state.files.set(filename, { buffer: parsed.content, mime: 'image/png' });
      state.uploads.push({ name: filename, size: parsed.content.length, at: Date.now() });
      log(`/upload/image ${filename} (${parsed.content.length} bytes)`);
      return sendJson(res, 200, { name: filename, subfolder: '', type: 'input' });
    }

    if (pathname === '/interrupt' && req.method === 'POST') {
      state.interrupts += 1;
      for (const record of state.prompts.values()) {
        if (record.analysis.slow) record.interrupted = true;
      }
      log(`/interrupt #${state.interrupts}`);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/queue' && req.method === 'GET') {
      return sendJson(res, 200, queuePayload(state));
    }

    if (pathname === '/queue' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.delete) ? body.delete.filter((id) => typeof id === 'string') : [];
      for (const id of ids) {
        removeFromQueue(state, id);
        const record = state.prompts.get(id);
        if (record) {
          record.queueDeleted = true;
          record.interrupted = true;
        }
        if (!state.queueDeleted.includes(id)) state.queueDeleted.push(id);
      }
      if (body.clear === true) {
        for (const list of [state.queueRunning, state.queuePending]) {
          for (const id of list) {
            const record = state.prompts.get(id);
            if (record) record.queueDeleted = true;
            if (!state.queueDeleted.includes(id)) state.queueDeleted.push(id);
          }
        }
        state.queueRunning = [];
        state.queuePending = [];
      }
      log(`/queue delete ${ids.join(',') || (body.clear === true ? '(clear)' : '(none)')}`);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/ws' || pathname.startsWith('/ws')) {
      return sendJson(res, 404, { error: 'mock ComfyUI 不提供 WebSocket（适配器会自动退化为轮询）' });
    }

    return sendJson(res, 404, { error: `mock ComfyUI 不支持的路径：${req.method} ${pathname}` });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log('请求处理失败：', message);
    return sendJson(res, 500, { error: message });
  }
});

server.on('upgrade', (req, socket) => {
  socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  socket.destroy();
});

server.listen(PORT, HOST, () => {
  log(`ready at http://${HOST}:${PORT} (checkpoints: ${CHECKPOINTS.length})`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
