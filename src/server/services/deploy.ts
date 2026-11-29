import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db } from '../db.ts';
import { errorMessage, now, uid } from '../utils.ts';
import { getEngineConfig } from './engines/config.ts';
import { loadCatalogFile } from './deployCatalog.ts';
import { probeSystemAndGpus, vramFromProbe } from './hardwareProbe.ts';
import { deviceProfileSync, resolveDeviceProfile } from './deviceProfile.ts';
import { PATHS } from '../env.ts';
import type {
  DeployBudget,
  DeployItem,
  DeployJob,
  DeployKind,
  DeployPlan,
  DeployRole,
  DeployScheme,
  DeployState,
  HardwareReport,
} from '../../shared/types.ts';

/**
 * 硬件预算与部署（deploy 模块）
 *
 * 目标：让用户先划一条线（例：星巢最多只占 12GB 显存 / 16GB 内存），
 * 然后从「可部署清单」里挑模型 / 工作流 / 语音件下载并启用，保证**同时常驻的总量不超线**。
 *
 * 三条硬规则：
 * 1. 只用真实可下载的地址（hf-mirror / GitHub releases），大小来自官方文件清单；
 * 2. 每个条目都带许可证，非商用许可会明确标注；
 * 3. 下载走 aria2c（有则用），无则回退 fetch；进度按落盘文件大小轮询，不伪造。
 */

const KV_BUDGET = 'deploy.budget';
const JOBS = new Map<string, { job: DeployJob; child?: ChildProcess; canceled?: boolean }>();

const GB = 1024 ** 3;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

/* ------------------------------------------------------------------ 硬件探测 */

/** ComfyUI 模型根目录（可移植：env → 引擎配置 → 常见路径 → 数据目录兜底） */
export function modelRoot(): string {
  const explicit = process.env.STARNEST_MODELS_ROOT?.trim();
  if (explicit) return explicit;
  const config = getEngineConfig();
  // 用户指定的「模型存放目录」优先于 ComfyUI 目录推导（设置 → 引擎工作台 → 模型存放目录）
  const custom = typeof config.modelRoot === 'string' ? config.modelRoot.trim() : '';
  if (custom) return custom;
  const dir = typeof config.comfyDir === 'string' ? config.comfyDir.trim() : '';
  if (dir) return path.join(dir, 'models');
  const candidates = [
    'G:\\ComfyUI-ROCm\\ComfyUI\\models',
    'G:\\ComfyUI-CPU\\ComfyUI\\models',
    path.join(PATHS.data, 'models'),
    'C:\\ComfyUI\\models',
    'D:\\ComfyUI\\models',
    'E:\\ComfyUI\\models',
    path.join(process.env.USERPROFILE ?? '', 'ComfyUI', 'models'),
  ];
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return path.join(PATHS.data, 'models');
}

/** 数据盘剩余空间（模型所在盘） */
function diskFreeGb(dir: string): number | null {
  // 往上找到已存在的目录再取空间
  let probe = dir;
  for (let i = 0; i < 6; i += 1) {
    try {
      const stat = fs.statfsSync(probe);
      return Math.round(((stat.bavail * stat.bsize) / GB) * 10) / 10;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return null;
}

function aria2cPath(): string | null {
  const explicit = process.env.STARNEST_ARIA2C?.trim();
  const candidates = [
    explicit ?? '',
    path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'aria2c.exe'),
    'C:\\aria2\\aria2c.exe',
    'C:\\Program Files\\aria2\\aria2c.exe',
  ];
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, 'aria2c.exe'));
  }
  for (const item of candidates) {
    if (!item) continue;
    try {
      if (fs.existsSync(item)) return item;
    } catch {
      /* ignore */
    }
  }
  return null;
}

interface ComfyStatsDevice {
  name?: string;
  vram_total?: number;
  vram_free?: number;
}

/** 从 ComfyUI /system_stats 读显存（GPU 实例未启动时为 null） */
async function comfyVram(): Promise<{ gpu: string; totalGb: number; freeGb: number } | null> {
  const config = getEngineConfig();
  const port = typeof config.comfyPort === 'number' ? config.comfyPort : 8188;
  for (const candidate of [...new Set([port, 8192, 8191, 8188])]) {
    try {
      const res = await fetch(`http://127.0.0.1:${candidate}/system_stats`, {
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as { devices?: ComfyStatsDevice[] };
      const device = data.devices?.[0];
      if (!device?.vram_total) continue;
      return {
        gpu: (device.name ?? 'GPU').replace(/^cuda:\d+\s*/, ''),
        totalGb: Math.round((device.vram_total / GB) * 10) / 10,
        freeGb: Math.round(((device.vram_free ?? 0) / GB) * 10) / 10,
      };
    } catch {
      /* 端口没起，继续试下一个 */
    }
  }
  return null;
}

export async function detectHardware(force = false): Promise<HardwareReport> {
  const root = modelRoot();
  // 1) 系统 + 显卡（不依赖 ComfyUI；ComfyUI 只用来补充「空闲显存」）
  await resolveDeviceProfile(force);
  const probe = await probeSystemAndGpus(force);
  const probeVram = vramFromProbe(probe);
  // 2) ComfyUI 在跑时能读到更精确的空闲显存
  const comfy = await comfyVram();
  const primaryGpu = probe.gpus[0];
  const vramTotalGb = probeVram.totalGb ?? primaryGpu?.vramGb ?? comfy?.totalGb ?? null;
  const vramFreeGb = probeVram.freeGb ?? comfy?.freeGb ?? null;
  const gpuName = primaryGpu?.name ?? comfy?.gpu ?? null;
  const vramSource: HardwareReport['vramSource'] =
    probeVram.source !== 'unknown'
      ? probeVram.source
      : comfy
        ? 'comfyui'
        : primaryGpu?.vramGb
          ? 'wmi'
          : 'unknown';

  return {
    vramTotalGb,
    vramFreeGb,
    gpuName,
    vramSource,
    platform: probe.system.platform,
    osLabel: probe.system.osLabel,
    hostName: probe.system.hostName,
    cpuModel: probe.system.cpuModel,
    cpuCores: probe.system.cpuCores,
    cpuThreads: probe.system.cpuThreads,
    gpus: probe.gpus,
    uptimeMinutes: probe.system.uptimeMinutes,
    nodeVersion: probe.system.nodeVersion,
    ramTotalGb: probe.system.ramTotalGb,
    ramFreeGb: probe.system.ramFreeGb,
    diskFreeGb: diskFreeGb(root),
    modelRoot: root,
    aria2c: Boolean(aria2cPath()),
    detectedAt: now(),
  };
}

/* ------------------------------------------------------------------ 预算 */

export const DEFAULT_BUDGET: DeployBudget = {
  vramGb: 12,
  ramGb: 16,
  profile: 'balanced',
  concurrentEngines: 1,
};

export function readBudget(): DeployBudget {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_BUDGET) as { value: string } | undefined;
  if (!row) {
    // 首次启动：按设备档案给默认预算（台式机 24G/双引擎，笔记本 12G/单引擎）
    const profile = deviceProfileSync();
    return {
      ...DEFAULT_BUDGET,
      vramGb: profile.budget.vramGb,
      ramGb: profile.budget.ramGb,
      concurrentEngines: profile.budget.concurrentEngines,
      profile: profile.budget.vramGb <= 8 ? 'light' : profile.budget.vramGb >= 24 ? 'max' : 'balanced',
    };
  }
  try {
    const parsed = JSON.parse(row.value) as Partial<DeployBudget>;
    const vramGb = clampInt(parsed.vramGb, 2, 512, DEFAULT_BUDGET.vramGb);
    const ramGb = clampInt(parsed.ramGb, 2, 512, DEFAULT_BUDGET.ramGb);
    const profile =
      parsed.profile === 'light' || parsed.profile === 'balanced' || parsed.profile === 'max'
        ? parsed.profile
        : vramGb <= 8
          ? 'light'
          : vramGb >= 24
            ? 'max'
            : 'balanced';
    return {
      vramGb,
      ramGb,
      profile,
      concurrentEngines: clampInt(parsed.concurrentEngines, 1, 3, 1),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : undefined,
    };
  } catch {
    return { ...DEFAULT_BUDGET };
  }
}

export function writeBudget(patch: Partial<DeployBudget>): DeployBudget {
  const current = readBudget();
  const vramGb = clampInt(patch.vramGb ?? current.vramGb, 2, 512, current.vramGb);
  const ramGb = clampInt(patch.ramGb ?? current.ramGb, 2, 512, current.ramGb);
  const next: DeployBudget = {
    vramGb,
    ramGb,
    profile: patch.profile ?? (vramGb <= 8 ? 'light' : vramGb >= 24 ? 'max' : 'balanced'),
    concurrentEngines: clampInt(patch.concurrentEngines ?? current.concurrentEngines, 1, 3, 1),
    updatedAt: now(),
  };
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(KV_BUDGET, JSON.stringify(next), now());
  return next;
}

/** 按硬件给一个建议预算 */
export function suggestBudget(hardware: HardwareReport): { budget: DeployBudget; reason: string } {
  const vramTotal = hardware.vramTotalGb ?? 8;
  // 留 1/4 给系统与桌面，至少 4GB
  const usable = Math.max(4, Math.floor(vramTotal * 0.75));
  const ramUsable = Math.max(8, Math.floor(hardware.ramTotalGb * 0.55));
  const budget: DeployBudget = {
    vramGb: usable,
    ramGb: ramUsable,
    profile: usable <= 8 ? 'light' : usable >= 24 ? 'max' : 'balanced',
    concurrentEngines: usable >= 24 ? 2 : 1,
  };
  const reason =
    hardware.vramTotalGb === null
      ? `没探测到显卡显存（ComfyUI 未启动？），先按保守的 ${usable}GB 给预算；启动 GPU 版 ComfyUI 后可重新探测。`
      : `显卡 ${hardware.gpuName ?? ''} 共 ${hardware.vramTotalGb}GB，留出 25% 给系统与桌面，建议星巢最多用 ${usable}GB；内存同理取 ${ramUsable}GB。`;
  return { budget, reason };
}

/* ------------------------------------------------------------------ 可部署清单 */

interface CatalogEntry {
  id: string;
  name: string;
  kind: DeployKind;
  description: string;
  vramGb: number;
  ramGb: number;
  sizeMb: number;
  license: string;
  homepage?: string;
  files: Array<{ url: string; target: string; sizeMb?: number; mirrors?: string[] }>;
  requires?: string[];
  /** 互斥项 id：同时选中直接报错 */
  conflicts?: string[];
  /** 角色（不填则按 kind 推导） */
  role?: DeployRole;
  priority: number;
  /** 内置标记：不需要下载（模板类） */
  builtin?: boolean;
  /** 落盘根：models（ComfyUI 模型目录）| engine（data/tts-engine） */
  root?: 'models' | 'engine';
}

const BUILTIN_CATALOG: CatalogEntry[] = [
  /* ---------------- 图像基础（几乎必装） ---------------- */
  {
    id: 'ckpt-animagine',
    name: 'Animagine XL 3.1（SDXL 动漫底模）',
    kind: 'checkpoint',
    description: '二次元出图的主力底模，星巢所有动漫模板的默认 checkpoint。',
    vramGb: 8,
    ramGb: 6,
    sizeMb: 6617,
    license: 'CreativeML Open RAIL++-M',
    homepage: 'https://huggingface.co/cagliostrolab/animagine-xl-3.1',
    files: [
      {
        url: 'https://hf-mirror.com/cagliostrolab/animagine-xl-3.1/resolve/main/animagine-xl-3.1.safetensors',
        target: 'checkpoints/animagine-xl-3.1.safetensors',
        sizeMb: 6617,
      },
    ],
    priority: 10,
  },
  {
    id: 'upscale-4x-ultrasharp',
    name: '4x-UltraSharp（超分放大）',
    kind: 'upscale',
    description: '4 倍超分模型，配合「超分放大」模板把小图放大到 2 倍输出。',
    vramGb: 2,
    ramGb: 2,
    sizeMb: 64,
    license: 'CC BY-NC-SA 4.0（禁止商用）',
    homepage: 'https://huggingface.co/Kim2091/UltraSharp',
    files: [
      {
        url: 'https://hf-mirror.com/Kim2091/UltraSharp/resolve/main/4x-UltraSharp.safetensors',
        target: 'upscale_models/4x-UltraSharp.safetensors',
        sizeMb: 64,
      },
    ],
    priority: 20,
  },
  {
    id: 'controlnet-union-sdxl',
    name: 'ControlNet Union SDXL（姿态/线稿控制）',
    kind: 'controlnet',
    description: '一张控制图约束构图：姿态骨架、深度、线稿上色、局部重绘/扩图。',
    vramGb: 4,
    ramGb: 4,
    sizeMb: 2396,
    license: 'Apache-2.0',
    homepage: 'https://huggingface.co/xinsir/controlnet-union-sdxl-1.0',
    files: [
      {
        url: 'https://hf-mirror.com/xinsir/controlnet-union-sdxl-1.0/resolve/main/diffusion_pytorch_model.safetensors',
        target: 'controlnet/controlnet-union-sdxl-1.0.safetensors',
        sizeMb: 2396,
      },
    ],
    priority: 40,
  },
  {
    id: 'lora-charturn',
    name: 'charturn 多视图 LoRA（三视图/四视图）',
    kind: 'lora',
    description: '触发 "charturn"，一次排出正面/侧面/背面，做角色设定稿最省事。',
    vramGb: 1,
    ramGb: 1,
    sizeMb: 435,
    license: '以模型卡为准',
    homepage: 'https://huggingface.co/Muapi/il-xl-charturn-merged-multi-view-turnaround-model-sheet-character-design',
    files: [
      {
        url: 'https://hf-mirror.com/Muapi/il-xl-charturn-merged-multi-view-turnaround-model-sheet-character-design/resolve/main/il-xl-charturn-multiview.safetensors',
        target: 'loras/il-xl-charturn-multiview.safetensors',
        sizeMb: 435,
      },
    ],
    priority: 50,
  },
  {
    id: 'lora-gfl2',
    name: 'GirlsFrontline2 SDXL LoRA（角色一致性）',
    kind: 'lora',
    description: '触发词 QBZ95；权重 0.6–0.7 最稳，用于少女前线角色一致性。',
    vramGb: 1,
    ramGb: 1,
    sizeMb: 218,
    license: 'Apache-2.0',
    homepage: 'https://huggingface.co/TfiyuenLau/GirlsFrontline2_SDXL_LoRA',
    files: [
      {
        url: 'https://hf-mirror.com/TfiyuenLau/GirlsFrontline2_SDXL_LoRA/resolve/main/GirlsFrontline2_SDXL_LoRA.safetensors',
        target: 'loras/GirlsFrontline2_SDXL_LoRA.safetensors',
        sizeMb: 218,
      },
    ],
    priority: 55,
  },

  /* ---------------- 视频（吃显存，默认不选） ---------------- */
  {
    id: 'wan22-5b',
    name: 'Wan2.2 TI2V-5B（本地文生/图生视频）',
    kind: 'video',
    description: '本地视频生成三件套（扩散 + 文本编码 + VAE）；832×480/49 帧约 2 分半出一条 mp4。',
    vramGb: 16,
    ramGb: 20,
    sizeMb: 17304,
    license: 'Apache-2.0',
    homepage: 'https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged',
    files: [
      {
        url: 'https://hf-mirror.com/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors',
        target: 'diffusion_models/wan2.2_ti2v_5B_fp16.safetensors',
        sizeMb: 9536,
      },
      {
        url: 'https://hf-mirror.com/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        target: 'text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        sizeMb: 6424,
      },
      {
        url: 'https://hf-mirror.com/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/main/split_files/vae/wan2.2_vae.safetensors',
        target: 'vae/wan2.2_vae.safetensors',
        sizeMb: 1344,
      },
    ],
    priority: 80,
  },

  /* ---------------- 语音闭环（本次重点） ---------------- */
  {
    id: 'tts-indextts2',
    name: 'IndexTTS-2（B站 · 零样本克隆 · 情感控制）',
    kind: 'tts',
    description:
      'B站 Index 团队开源：给一段 5–15 秒真人样本就能用那个音色说话，可指定情绪、可精确控时长。' +
      'NVIDIA（CUDA）与 AMD（ROCm）都支持，显存约 6GB，RTF≈1.0；16GB 笔记本上建议与 ComfyUI 二选一。' +
      '辅助权重（w2v-bert / BigVGAN / CAMPPlus）首次加载时自动下载。',
    vramGb: 6,
    ramGb: 10,
    sizeMb: 5850,
    license: 'bilibili Model Use License（个人可用；商用需按条款确认）',
    homepage: 'https://github.com/index-tts/index-tts',
    root: 'engine',
    files: [
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/gpt.pth',
        target: 'checkpoints_2/gpt.pth',
        sizeMb: 3323,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/s2mel.pth',
        target: 'checkpoints_2/s2mel.pth',
        sizeMb: 1147,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/qwen0.6bemo4-merge/model.safetensors',
        target: 'checkpoints_2/qwen0.6bemo4-merge/model.safetensors',
        sizeMb: 1137,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/config.yaml',
        target: 'checkpoints_2/config.yaml',
        sizeMb: 1,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/bpe.model',
        target: 'checkpoints_2/bpe.model',
        sizeMb: 1,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/wav2vec2bert_stats.pt',
        target: 'checkpoints_2/wav2vec2bert_stats.pt',
        sizeMb: 1,
      },
      // 下面这批是「少一个就报错」的配套文件（2026-11-29 在 RTX 5080 上逐个补出来的）：
      // feat1/feat2 缺 → FileNotFoundError；qwen 目录缺 config/tokenizer → Unrecognized model。
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/feat1.pt',
        target: 'checkpoints_2/feat1.pt',
        sizeMb: 0.06,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/feat2.pt',
        target: 'checkpoints_2/feat2.pt',
        sizeMb: 0.37,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/qwen0.6bemo4-merge/config.json',
        target: 'checkpoints_2/qwen0.6bemo4-merge/config.json',
        sizeMb: 0.01,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/qwen0.6bemo4-merge/generation_config.json',
        target: 'checkpoints_2/qwen0.6bemo4-merge/generation_config.json',
        sizeMb: 0.01,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/qwen0.6bemo4-merge/tokenizer.json',
        target: 'checkpoints_2/qwen0.6bemo4-merge/tokenizer.json',
        sizeMb: 10.89,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/qwen0.6bemo4-merge/tokenizer_config.json',
        target: 'checkpoints_2/qwen0.6bemo4-merge/tokenizer_config.json',
        sizeMb: 0.01,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/qwen0.6bemo4-merge/vocab.json',
        target: 'checkpoints_2/qwen0.6bemo4-merge/vocab.json',
        sizeMb: 2.65,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/qwen0.6bemo4-merge/merges.txt',
        target: 'checkpoints_2/qwen0.6bemo4-merge/merges.txt',
        sizeMb: 1.6,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/qwen0.6bemo4-merge/special_tokens_map.json',
        target: 'checkpoints_2/qwen0.6bemo4-merge/special_tokens_map.json',
        sizeMb: 0.01,
      },
      {
        url: 'https://hf-mirror.com/IndexTeam/IndexTTS-2/resolve/main/qwen0.6bemo4-merge/added_tokens.json',
        target: 'checkpoints_2/qwen0.6bemo4-merge/added_tokens.json',
        sizeMb: 0.01,
      },
    ],
    priority: 28,
  },
  {
    id: 'tts-kokoro',
    name: 'Kokoro TTS v1.0（本地语音合成）',
    kind: 'tts',
    description: '82M 小模型的离线 TTS（ONNX），星巢用它把回复读出来；约 1GB 显存/内存。',
    vramGb: 1,
    ramGb: 2,
    sizeMb: 356,
    license: 'Apache-2.0（模型）/ MIT（kokoro-onnx）',
    homepage: 'https://github.com/thewh1teagle/kokoro-onnx',
    files: [
      {
        url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx',
        target: 'tts/kokoro-v1.0.onnx',
        sizeMb: 310,
      },
      {
        url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin',
        target: 'tts/voices-v1.0.bin',
        sizeMb: 27,
      },
    ],
    priority: 30,
  },
  {
    id: 'asr-whisper-base',
    name: 'Whisper.cpp base（本地语音识别）',
    kind: 'asr',
    description: 'ggml-base 模型（约 142MB），配 whisper-cli 做离线语音输入；中文够用。',
    vramGb: 0,
    ramGb: 2,
    sizeMb: 142,
    license: 'MIT（whisper.cpp）/ MIT（OpenAI Whisper 权重）',
    homepage: 'https://github.com/ggerganov/whisper.cpp',
    files: [
      {
        url: 'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-base.bin',
        target: 'asr/ggml-base.bin',
        sizeMb: 142,
      },
    ],
    priority: 25,
  },
  {
    id: 'asr-wd14-tagger',
    name: 'WD14 Tagger（图像反推提示词）',
    kind: 'asr',
    description: '给 ComfyUI 的 WD14 节点用；图片 → Danbooru 标签 → 整理成提示词。',
    vramGb: 1,
    ramGb: 1,
    sizeMb: 311,
    license: '以仓库 LICENSE 为准',
    homepage: 'https://github.com/pythongosssss/ComfyUI-WD14-Tagger',
    files: [
      {
        url: 'https://hf-mirror.com/SmilingWolf/wd-v1-4-moat-tagger-v2/resolve/main/model.onnx',
        target: 'custom_nodes/ComfyUI-WD14-Tagger/models/wd-v1-4-moat-tagger-v2.onnx',
        sizeMb: 311,
      },
    ],
    priority: 26,
  },

  /* ---------------- 内置工作流（无需下载） ---------------- */
  {
    id: 'wf-sdxl-core',
    name: 'SDXL 基础工作流包（内置：文生图/图生图/动漫/超分/扩图）',
    kind: 'workflow',
    description: 'sdxl-t2i、sdxl-img2img、sdxl-anime、sdxl-upscale、sdxl-outpaint 等内置模板，随程序自带。',
    vramGb: 0,
    ramGb: 0,
    sizeMb: 0,
    license: '随星巢',
    files: [],
    priority: 5,
    builtin: true,
  },
  {
    id: 'wf-char-suite',
    name: '角色一致性工作流包（内置：复刻/换场景/三视图/表情差分）',
    kind: 'workflow',
    description: 'sdxl-char-repro、sdxl-char-scene、sdxl-char-sheet、sdxl-char-expression、charturn 四视图。',
    vramGb: 0,
    ramGb: 0,
    sizeMb: 0,
    license: '随星巢',
    files: [],
    priority: 6,
    builtin: true,
  },
  {
    id: 'wf-controlnet',
    name: 'ControlNet 工作流包（内置：姿态/线稿上色）',
    kind: 'workflow',
    description: 'sdxl-controlnet-union、sdxl-controlnet-lineart；需先装 ControlNet Union 模型。',
    vramGb: 0,
    ramGb: 0,
    sizeMb: 0,
    license: '随星巢',
    files: [],
    requires: ['controlnet-union-sdxl'],
    priority: 45,
    builtin: true,
  },
  {
    id: 'wf-video',
    name: '视频工作流包（内置：Wan2.2 文生/图生视频）',
    kind: 'workflow',
    description: 'wan22-5b-t2v、wan22-5b-i2v；需先装 Wan2.2 5B 三件套。',
    vramGb: 0,
    ramGb: 0,
    sizeMb: 0,
    license: '随星巢',
    files: [],
    requires: ['wan22-5b'],
    priority: 81,
    builtin: true,
  },
];

/* ------------------------------------------------------------------ 安装检测 */

function itemRoot(root: 'models' | 'engine' | undefined, modelDir: string): string {
  if (root === 'engine') return path.join(PATHS.data, 'tts-engine');
  return modelDir;
}

function fileInstalled(targetPath: string, expectedMb?: number): { ok: boolean; detail?: string } {
  try {
    const stat = fs.statSync(targetPath);
    if (!stat.isFile()) return { ok: false };
    // 清单里声明为「小文件」（<0.1MB）的配套文件本来只有几百字节（如 qwen 的 generation_config.json 117B），
    // 用 1KB 底噪会把整项误判成未安装 → 小文件按「非空」判定即可。
    const floor = expectedMb !== undefined && expectedMb > 0 && expectedMb < 0.1 ? 1 : 1024;
    if (stat.size < floor) return { ok: false };
    return { ok: true, detail: `${Math.round(stat.size / 1024 / 1024)}MB` };
  } catch {
    return { ok: false };
  }
}

/** 当前生效的清单：来自 assets/catalog/deploy-items.json（可热改），失败回退内置 */
let catalogWarnings: string[] = [];
export function catalogStatus(): { path: string; source: 'file' | 'builtin'; count: number; warnings: string[] } {
  const loaded = loadCatalogFile(BUILTIN_CATALOG as never);
  return { path: loaded.path, source: loaded.source, count: loaded.items.length, warnings: catalogWarnings };
}
function activeCatalog(): CatalogEntry[] {
  const loaded = loadCatalogFile(BUILTIN_CATALOG as never);
  catalogWarnings = loaded.warnings;
  return loaded.items as unknown as CatalogEntry[];
}

/** kind → 角色（清单项没显式声明 role 时用） */
function roleOfKind(kind: DeployKind): DeployRole {
  switch (kind) {
    case 'video':
      return 'video';
    case 'tts':
      return 'tts';
    case 'asr':
      return 'asr';
    case 'llm':
      return 'agent';
    case 'workflow':
      return 'workflow';
    case 'upscale':
    case 'vae':
      return 'tool';
    default:
      return 'image';
  }
}

export function buildItems(budget: DeployBudget, hardware: HardwareReport): DeployItem[] {
  const root = hardware.modelRoot;
  return activeCatalog().map((entry) => {
    const base = itemRoot(entry.root, root);
    const checks = entry.files.map((file) =>
      fileInstalled(path.join(base, file.target.replace(/\//g, path.sep)), file.sizeMb),
    );
    const installed = entry.builtin
      ? true
      : entry.files.length > 0 && checks.every((c) => c.ok);
    let installedDetail: string | undefined;
    if (entry.builtin) installedDetail = '内置模板';
    else if (installed) installedDetail = checks.map((c) => c.detail).filter(Boolean).join(' + ');

    // 阻塞原因：预算不够 / 依赖未装 / 磁盘不足
    let blocked: string | null = null;
    if (entry.vramGb > budget.vramGb) {
      blocked = `需要 ${entry.vramGb}GB 显存，超过你设的 ${budget.vramGb}GB 预算`;
    } else if (entry.ramGb > budget.ramGb) {
      blocked = `需要 ${entry.ramGb}GB 内存，超过你设的 ${budget.ramGb}GB 预算`;
    } else if (!installed && hardware.diskFreeGb !== null && entry.sizeMb / 1024 > hardware.diskFreeGb) {
      blocked = `磁盘只剩 ${hardware.diskFreeGb}GB，装不下 ${(entry.sizeMb / 1024).toFixed(1)}GB`;
    }

    return {
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      description: entry.description,
      vramGb: entry.vramGb,
      ramGb: entry.ramGb,
      sizeMb: entry.sizeMb,
      license: entry.license,
      homepage: entry.homepage,
      files: entry.files,
      requires: entry.requires,
      conflicts: entry.conflicts,
      role: entry.role ?? roleOfKind(entry.kind),
      priority: entry.priority,
      installed,
      installedDetail,
      blocked,
      builtin: Boolean(entry.builtin),
    };
  });
}

/* ------------------------------------------------------------------ 配额方案 */

export function buildPlan(budget: DeployBudget, hardware: HardwareReport, items: DeployItem[]): DeployPlan {
  const byId = new Map(items.map((item) => [item.id, item]));
  const selected: DeployItem[] = [];
  let usedVram = 0;
  let usedRam = 0;
  let usedSize = 0;
  const notes: string[] = [];

  // 按优先级挑：先装「轻且必需」的，重件（视频/大模型）最后，装不下就不选
  const sorted = [...items].sort((a, b) => a.priority - b.priority);
  const picked = new Set<string>();
  for (const item of sorted) {
    if (item.blocked || picked.has(item.id)) continue;
    // 把「依赖闭包」当成整体一起算账：这样推荐不会出现「有工作流包却没它的模型」
    const closure: DeployItem[] = [];
    let closureOk = true;
    const visit = (target: DeployItem, depth: number): void => {
      if (!closureOk || depth > 5) return;
      for (const req of target.requires ?? []) {
        const dep = byId.get(req);
        if (!dep || dep.blocked) {
          closureOk = false;
          return;
        }
        if (picked.has(dep.id) || closure.some((entry) => entry.id === dep.id)) continue;
        closure.push(dep);
        visit(dep, depth + 1);
      }
    };
    visit(item, 0);
    if (!closureOk) continue;

    const unit = [item, ...closure];
    const addVram = unit.reduce((sum, entry) => sum + entry.vramGb, 0);
    const addRam = unit.reduce((sum, entry) => sum + entry.ramGb, 0);
    if (usedVram + addVram > budget.vramGb || usedRam + addRam > budget.ramGb) continue;

    for (const entry of unit) {
      if (picked.has(entry.id)) continue;
      picked.add(entry.id);
      usedVram += entry.vramGb;
      usedRam += entry.ramGb;
      usedSize += entry.installed ? 0 : entry.sizeMb;
      selected.push(entry);
    }
  }

  const oversized = items.filter((item) => item.blocked);
  if (oversized.length) {
    notes.push(`有 ${oversized.length} 项超出预算或磁盘不足，已排除：${oversized.slice(0, 3).map((i) => i.name).join('、')}${oversized.length > 3 ? ' 等' : ''}。`);
  }
  if (budget.concurrentEngines === 1) {
    notes.push('当前设置「同一时间只常驻 1 个重引擎」：用 ComfyUI 出图时不要同时开 Qwen/Swift 大模型，切换前先停。');
  }
  if (usedVram > budget.vramGb * 0.85) {
    notes.push(`方案已用掉 ${usedVram}/${budget.vramGb}GB 显存（>85%），再想加东西需要先调高预算或卸载不用的模型。`);
  }
  if (hardware.vramTotalGb === null) {
    notes.push('没探测到显存：启动 GPU 版 ComfyUI 后点「重新探测」，预算建议会更准。');
  } else if (budget.vramGb > (hardware.vramTotalGb ?? 0)) {
    notes.push(`预算 ${budget.vramGb}GB 超过实际显存 ${hardware.vramTotalGb}GB，实际会占用系统内存交换，可能变慢。`);
  }

  return {
    budget,
    hardware,
    selectedIds: selected.map((item) => item.id),
    mode: 'auto',
    autoAddedIds: [],
    totalVramGb: usedVram,
    totalRamGb: usedRam,
    totalSizeMb: usedSize,
    remainingVramGb: Math.max(0, budget.vramGb - usedVram),
    remainingRamGb: Math.max(0, budget.ramGb - usedRam),
    notes,
    errors: [],
    warnings: [],
    overBudget: usedVram > budget.vramGb || usedRam > budget.ramGb,
  };
}

/* ------------------------------------------------------------------ 自由组合方案 */

const KV_SCHEMES = 'deploy.schemes';
/** 旧版单方案键，读取时自动迁移 */
const KV_SCHEME_LEGACY = 'deploy.scheme';

export interface SchemeStore {
  activeId: string | null;
  schemes: DeployScheme[];
}

function normalizeIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is string => typeof id === 'string'))].slice(0, 64);
}

function readStore(): SchemeStore {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_SCHEMES) as { value: string } | undefined;
  if (row) {
    try {
      const parsed = JSON.parse(row.value) as { activeId?: unknown; schemes?: unknown };
      const schemes: DeployScheme[] = Array.isArray(parsed.schemes)
        ? (parsed.schemes as Array<Partial<DeployScheme>>)
            .filter((item) => typeof item?.id === 'string')
            .map((item) => ({
              id: String(item.id),
              name: (typeof item.name === 'string' && item.name.trim() ? item.name : '未命名方案').slice(0, 40),
              selectedIds: normalizeIds(item.selectedIds),
              updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : now(),
            }))
            .slice(0, 20)
        : [];
      const activeId = typeof parsed.activeId === 'string' && schemes.some((item) => item.id === parsed.activeId)
        ? parsed.activeId
        : null;
      return { activeId, schemes };
    } catch {
      /* 落到迁移分支 */
    }
  }

  // 迁移旧版单方案
  const legacy = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_SCHEME_LEGACY) as { value: string } | undefined;
  if (legacy) {
    try {
      const parsed = JSON.parse(legacy.value) as Partial<DeployScheme>;
      const ids = normalizeIds(parsed.selectedIds);
      if (ids.length) {
        const scheme: DeployScheme = {
          id: `sch_${Date.now().toString(36)}`,
          name: (typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : '我的方案').slice(0, 40),
          selectedIds: ids,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : now(),
        };
        const store: SchemeStore = { activeId: scheme.id, schemes: [scheme] };
        writeStore(store);
        db.prepare('DELETE FROM kv WHERE key = ?').run(KV_SCHEME_LEGACY);
        return store;
      }
    } catch {
      /* 忽略坏数据 */
    }
  }
  return { activeId: null, schemes: [] };
}

function writeStore(store: SchemeStore): void {
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(KV_SCHEMES, JSON.stringify(store), now());
}

export function listSchemes(): SchemeStore {
  return readStore();
}

/** 当前激活的方案（没有返回 null） */
export function readScheme(): DeployScheme | null {
  const store = readStore();
  if (!store.activeId) return null;
  return store.schemes.find((item) => item.id === store.activeId) ?? null;
}

/** 新建或更新一套方案；id 存在则更新，否则新建并激活 */
export function saveSchemeEntry(input: { id?: string; name?: string; selectedIds: string[] }): {
  store: SchemeStore;
  scheme: DeployScheme;
} {
  const store = readStore();
  const ids = normalizeIds(input.selectedIds);
  const existing = input.id ? store.schemes.find((item) => item.id === input.id) : undefined;
  if (existing) {
    existing.selectedIds = ids;
    if (input.name?.trim()) existing.name = input.name.trim().slice(0, 40);
    existing.updatedAt = now();
    store.activeId = existing.id;
    writeStore(store);
    return { store, scheme: existing };
  }
  const scheme: DeployScheme = {
    id: `sch_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
    name: (input.name?.trim() || `方案 ${store.schemes.length + 1}`).slice(0, 40),
    selectedIds: ids,
    updatedAt: now(),
  };
  store.schemes = [scheme, ...store.schemes].slice(0, 20);
  store.activeId = scheme.id;
  writeStore(store);
  return { store, scheme };
}

/** 切换激活方案；传 null 表示回到「系统推荐」 */
export function activateScheme(id: string | null): SchemeStore {
  const store = readStore();
  if (id === null) {
    store.activeId = null;
    writeStore(store);
    return store;
  }
  if (!store.schemes.some((item) => item.id === id)) throw new Error('方案不存在');
  store.activeId = id;
  writeStore(store);
  return store;
}

export function renameScheme(id: string, name: string): SchemeStore {
  const store = readStore();
  const scheme = store.schemes.find((item) => item.id === id);
  if (!scheme) throw new Error('方案不存在');
  const trimmed = name.trim();
  if (!trimmed) throw new Error('方案名不能为空');
  scheme.name = trimmed.slice(0, 40);
  scheme.updatedAt = now();
  writeStore(store);
  return store;
}

export function deleteSchemeById(id: string): SchemeStore {
  const store = readStore();
  if (!store.schemes.some((item) => item.id === id)) throw new Error('方案不存在');
  store.schemes = store.schemes.filter((item) => item.id !== id);
  if (store.activeId === id) store.activeId = store.schemes[0]?.id ?? null;
  writeStore(store);
  return store;
}

/** 兼容旧接口：保存到当前激活方案（没有就新建） */
export function writeScheme(input: { selectedIds: string[]; name?: string } | null): DeployScheme | null {
  if (!input) {
    activateScheme(null);
    return null;
  }
  const active = readScheme();
  return saveSchemeEntry({ id: active?.id, name: input.name ?? active?.name, selectedIds: input.selectedIds }).scheme;
}

export interface SchemeResolution {
  /** 最终生效的 id（用户勾选 + 自动补齐的依赖） */
  selectedIds: string[];
  /** 自动补齐的依赖 */
  autoAddedIds: string[];
  /** 未知 / 无效 id（前端传错时给出反馈） */
  unknownIds: string[];
  totalVramGb: number;
  totalRamGb: number;
  totalSizeMb: number;
  remainingVramGb: number;
  remainingRamGb: number;
  overBudget: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * 把「用户勾选」解析成可执行方案：
 *  1. 过滤未知 id；
 *  2. 依赖闭包：缺依赖就自动补进来（记在 autoAddedIds）；依赖本身被阻塞则报错；
 *  3. 互斥检查（item.conflicts）；
 *  4. 汇总显存/内存/下载体积，超预算/磁盘不够给硬错误；
 *  5. 接近上限、并发引擎冲突给软提醒。
 */
export function resolveScheme(
  budget: DeployBudget,
  hardware: HardwareReport,
  items: DeployItem[],
  requestedIds: string[],
): SchemeResolution {
  const byId = new Map(items.map((item) => [item.id, item]));
  const errors: string[] = [];
  const warnings: string[] = [];
  const unknownIds = requestedIds.filter((id) => !byId.has(id));

  const selected = new Set<string>();
  for (const id of requestedIds) {
    if (byId.has(id)) selected.add(id);
  }
  // 兼容：内置工作流包默认随程序自带，用户没勾也算可用，但不计入占用
  const autoAdded = new Set<string>();

  // 依赖闭包（最多迭代 8 轮，避免脏数据死循环）
  for (let pass = 0; pass < 8; pass += 1) {
    let grew = false;
    for (const id of [...selected]) {
      const item = byId.get(id);
      if (!item) continue;
      for (const req of item.requires ?? []) {
        if (selected.has(req)) continue;
        const dep = byId.get(req);
        if (!dep) {
          errors.push(`「${item.name}」依赖的 ${req} 不在清单里`);
          continue;
        }
        if (dep.blocked) {
          errors.push(`「${item.name}」缺少依赖「${dep.name}」：${dep.blocked}`);
          continue;
        }
        selected.add(req);
        autoAdded.add(req);
        grew = true;
      }
    }
    if (!grew) break;
  }

  // 互斥检查
  for (const id of selected) {
    const item = byId.get(id);
    if (!item?.conflicts?.length) continue;
    for (const other of item.conflicts) {
      if (selected.has(other)) {
        const otherItem = byId.get(other);
        errors.push(`「${item.name}」与「${otherItem?.name ?? other}」互斥，不能同时启用`);
      }
    }
  }

  // 汇总
  let totalVramGb = 0;
  let totalRamGb = 0;
  let totalSizeMb = 0;
  for (const id of selected) {
    const item = byId.get(id);
    if (!item) continue;
    totalVramGb += item.vramGb;
    totalRamGb += item.ramGb;
    if (!item.installed) totalSizeMb += item.sizeMb;
  }

  if (totalVramGb > budget.vramGb) {
    errors.push(`显存超限：已选合计 ${totalVramGb}GB，超过预算 ${budget.vramGb}GB（需取消部分项或调高预算）`);
  }
  if (totalRamGb > budget.ramGb) {
    errors.push(`内存超限：已选合计 ${totalRamGb}GB，超过预算 ${budget.ramGb}GB`);
  }
  if (hardware.diskFreeGb !== null && totalSizeMb / 1024 > hardware.diskFreeGb) {
    errors.push(`磁盘不足：还需下载 ${(totalSizeMb / 1024).toFixed(1)}GB，剩余 ${hardware.diskFreeGb}GB`);
  }

  const pct = budget.vramGb > 0 ? totalVramGb / budget.vramGb : 0;
  if (pct > 0.85 && totalVramGb <= budget.vramGb) {
    warnings.push(`显存已用到 ${totalVramGb}/${budget.vramGb}GB（>85%），建议留一点余量给桌面与远程控制`);
  }
  if (budget.concurrentEngines === 1) {
    const roles = new Set([...selected].map((id) => byId.get(id)?.role).filter(Boolean));
    if (roles.has('image') && (roles.has('tts') || roles.has('agent'))) {
      warnings.push('同一时间只常驻 1 个重引擎：出图时语音/大模型会争显存，切换前先停对头');
    }
  }
  if (hardware.vramTotalGb !== null && budget.vramGb > hardware.vramTotalGb) {
    warnings.push(`预算 ${budget.vramGb}GB 超过实际显存 ${hardware.vramTotalGb}GB，实际会占用系统内存交换`);
  }

  const dedupe = (list: string[]) => [...new Set(list)];
  return {
    selectedIds: [...selected],
    autoAddedIds: [...autoAdded],
    unknownIds,
    totalVramGb,
    totalRamGb,
    totalSizeMb,
    remainingVramGb: Math.max(0, budget.vramGb - totalVramGb),
    remainingRamGb: Math.max(0, budget.ramGb - totalRamGb),
    overBudget: totalVramGb > budget.vramGb || totalRamGb > budget.ramGb,
    errors: dedupe(errors),
    warnings: dedupe(warnings),
  };
}

/** 用「用户自选方案」生成完整 DeployPlan */
export function buildSchemePlan(
  budget: DeployBudget,
  hardware: HardwareReport,
  items: DeployItem[],
  selectedIds: string[],
): DeployPlan {
  const resolution = resolveScheme(budget, hardware, items, selectedIds);
  const notes = [...resolution.errors, ...resolution.warnings];
  if (resolution.autoAddedIds.length) {
    const names = resolution.autoAddedIds.map((id) => items.find((item) => item.id === id)?.name ?? id);
    notes.unshift(`已自动补齐依赖：${names.join('、')}`);
  }
  return {
    budget,
    hardware,
    selectedIds: resolution.selectedIds,
    mode: 'scheme',
    autoAddedIds: resolution.autoAddedIds,
    totalVramGb: resolution.totalVramGb,
    totalRamGb: resolution.totalRamGb,
    totalSizeMb: resolution.totalSizeMb,
    remainingVramGb: resolution.remainingVramGb,
    remainingRamGb: resolution.remainingRamGb,
    notes,
    errors: resolution.errors,
    warnings: resolution.warnings,
    overBudget: resolution.overBudget,
  };
}

export async function deployState(): Promise<DeployState> {
  const hardware = await detectHardware();
  const device = await resolveDeviceProfile();
  const budget = readBudget();
  const items = buildItems(budget, hardware).map((item) => ({
    ...item,
    selected: false,
  }));
  // 有用户自选方案 → 按方案解析；否则用系统推荐（auto）
  const schemeStore = readStore();
  const scheme = schemeStore.activeId
    ? schemeStore.schemes.find((item) => item.id === schemeStore.activeId) ?? null
    : null;
  const plan = scheme && scheme.selectedIds.length
    ? buildSchemePlan(budget, hardware, items, scheme.selectedIds)
    : buildPlan(budget, hardware, items);
  const selectedSet = new Set(plan.selectedIds);
  return {
    hardware,
    budget,
    scheme: scheme ?? undefined,
    schemes: { activeId: schemeStore.activeId, list: schemeStore.schemes },
    catalog: catalogStatus(),
    device: {
      id: device.profile.id,
      version: device.version,
      label: device.profile.label,
      source: device.source,
      reason: device.reason,
      notes: device.profile.notes,
    },
    items: items.map((item) => ({ ...item, selected: selectedSet.has(item.id) })),
    plan,
    jobs: listJobs(),
  };
}

/* ------------------------------------------------------------------ 下载任务（队列 / 并发 / 续传 / 重试 / 镜像回退 / 持久化） */

interface JobEntry {
  job: DeployJob;
  child?: ChildProcess;
  canceled?: boolean;
  /** 最近一次写库时间（节流） */
  persistedAt?: number;
}

let JOBS_LOADED = false;

const KV_DOWNLOAD_CONFIG = 'deploy.downloads';

export interface DownloadConfig {
  /** 同时下载的条目数（1–4） */
  concurrency: number;
}

export function readDownloadConfig(): DownloadConfig {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV_DOWNLOAD_CONFIG) as { value: string } | undefined;
  let stored = 0;
  if (row) {
    try {
      const parsed = JSON.parse(row.value) as Partial<DownloadConfig>;
      if (typeof parsed.concurrency === 'number') stored = parsed.concurrency;
    } catch {
      /* 忽略坏值 */
    }
  }
  const envRaw = Number(process.env.STARNEST_DOWNLOAD_CONCURRENCY);
  const fallback = stored || (Number.isFinite(envRaw) ? envRaw : 2);
  return { concurrency: Math.min(4, Math.max(1, Math.round(fallback || 2))) };
}

export function writeDownloadConfig(patch: Partial<DownloadConfig>): DownloadConfig {
  const current = readDownloadConfig();
  const next: DownloadConfig = {
    concurrency: Math.min(4, Math.max(1, Math.round(patch.concurrency ?? current.concurrency))),
  };
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(KV_DOWNLOAD_CONFIG, JSON.stringify(next), now());
  return next;
}

/** 同时下载的条目上限（每个条目内部仍可多线程） */
function maxConcurrent(): number {
  return readDownloadConfig().concurrency;
}

/** 每个 URL 的重试次数 */
function maxTries(): number {
  const raw = Number(process.env.STARNEST_DOWNLOAD_RETRIES);
  return Number.isFinite(raw) && raw >= 1 && raw <= 6 ? Math.floor(raw) : 3;
}

function ensureJobsTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deploy_jobs (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      progress INTEGER NOT NULL DEFAULT 0,
      downloaded_mb INTEGER NOT NULL DEFAULT 0,
      size_mb INTEGER NOT NULL DEFAULT 0,
      speed_mbps REAL,
      current_file TEXT,
      error TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    )
  `);
}

function persistJob(job: DeployJob, force = false): void {
  const entry = JOBS.get(job.id);
  if (entry && !force) {
    const since = job.endedAt ?? 0;
    if (job.status === 'running' && job.progress % 5 !== 0 && since === 0) return;
  }
  try {
    ensureJobsTable();
    db.prepare(
      `INSERT INTO deploy_jobs (id, item_id, name, status, progress, downloaded_mb, size_mb, speed_mbps, current_file, error, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         progress = excluded.progress,
         downloaded_mb = excluded.downloaded_mb,
         speed_mbps = excluded.speed_mbps,
         current_file = excluded.current_file,
         error = excluded.error,
         ended_at = excluded.ended_at`,
    ).run(
      job.id,
      job.itemId,
      job.name,
      job.status,
      job.progress,
      Math.round(job.downloadedMb),
      Math.round(job.sizeMb),
      job.speedMbps ?? null,
      job.currentFile ?? null,
      job.error ?? null,
      job.startedAt,
      job.endedAt ?? null,
    );
  } catch {
    /* 持久化失败不影响下载本身 */
  }
}

/** 中断任务自愈：文件其实已经完整就标 done，否则按真实已下载量估算进度 */
function selfHealJob(job: DeployJob): void {
  const item = activeCatalog().find((candidate) => candidate.id === job.itemId);
  if (!item || !item.files.length) {
    job.status = 'failed';
    job.error = '后端重启，下载已中断（清单项已不存在）';
    job.endedAt = now();
    return;
  }
  const root = modelRoot();
  let needMb = 0;
  let haveMb = 0;
  for (const file of item.files) {
    const target = path.join(itemRoot(item.root, root), file.target.replace(/\//g, path.sep));
    const expected = file.sizeMb ?? 0;
    const actual = dirSizeMb(target);
    haveMb += Math.min(actual, expected || actual);
    needMb += expected;
  }
  const complete = needMb > 0 && haveMb >= needMb * 0.97;
  if (complete) {
    job.status = 'done';
    job.progress = 100;
    job.downloadedMb = haveMb;
    job.error = undefined;
    job.endedAt = now();
    return;
  }
  const pct = needMb > 0 ? Math.min(99, Math.round((haveMb / needMb) * 100)) : 0;
  job.status = 'failed';
  job.progress = pct;
  job.downloadedMb = haveMb;
  job.error = `后端重启，下载已中断（已完成 ${pct}%，${haveMb}MB / ${needMb}MB）；重新点击下载会断点续传`;
  job.endedAt = now();
}

/** 冷启动时把上次的任务读回来；未完成的标记为「已中断」，保留进度供续传 */
function loadJobsOnce(): void {
  if (JOBS_LOADED) return;
  JOBS_LOADED = true;
  try {
    ensureJobsTable();
    const rows = db
      .prepare('SELECT * FROM deploy_jobs ORDER BY started_at DESC LIMIT 40')
      .all() as Array<{
      id: string;
      item_id: string;
      name: string;
      status: string;
      progress: number;
      downloaded_mb: number;
      size_mb: number;
      speed_mbps: number | null;
      current_file: string | null;
      error: string | null;
      started_at: number;
      ended_at: number | null;
    }>;
    for (const row of rows) {
      const interrupted = row.status === 'running' || row.status === 'queued';
      const job: DeployJob = {
        id: row.id,
        itemId: row.item_id,
        name: row.name,
        status: interrupted ? 'failed' : (row.status as DeployJob['status']),
        progress: row.progress,
        downloadedMb: row.downloaded_mb,
        sizeMb: row.size_mb,
        speedMbps: row.speed_mbps ?? undefined,
        currentFile: row.current_file ?? undefined,
        error: interrupted
          ? `后端重启，下载已中断（已完成 ${row.progress}%）；重新点击下载会断点续传`
          : (row.error ?? undefined),
        startedAt: row.started_at,
        endedAt: row.ended_at ?? undefined,
      };
      if (interrupted) selfHealJob(job);
      JOBS.set(job.id, { job });
      persistJob(job, true);
    }
  } catch {
    /* 首次启动没有表是正常的 */
  }
}

function jobView(entry: { job: DeployJob }): DeployJob {
  return { ...entry.job };
}

export function listJobs(): DeployJob[] {
  loadJobsOnce();
  return [...JOBS.values()].map(jobView).sort((a, b) => b.startedAt - a.startedAt);
}

export function getJob(id: string): DeployJob | undefined {
  loadJobsOnce();
  const entry = JOBS.get(id);
  return entry ? jobView(entry) : undefined;
}

function dirSizeMb(target: string): number {
  try {
    const stat = fs.statSync(target);
    return Math.round(stat.size / 1024 / 1024);
  } catch {
    return 0;
  }
}

/** 镜像候选：显式 mirrors 优先，再自动在 hf-mirror / huggingface 之间切换 */
function candidateUrls(file: { url: string; mirrors?: string[] }): string[] {
  const urls = [file.url, ...(file.mirrors ?? [])];
  const primary = file.url;
  if (primary.includes('hf-mirror.com')) urls.push(primary.replace('hf-mirror.com', 'huggingface.co'));
  else if (primary.includes('huggingface.co')) urls.push(primary.replace('huggingface.co', 'hf-mirror.com'));
  return [...new Set(urls.filter(Boolean))];
}

/** 单个文件下载：aria2c 优先（带续传），缺了回退 fetch（Range 续传） */
async function downloadFile(
  file: { url: string; mirrors?: string[] },
  target: string,
  job: DeployJob,
  entry: JobEntry,
  expectedMb: number,
  baseMb = 0,
): Promise<void> {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const aria2 = aria2cPath() ?? '';
  const tick = () => {
    const got = dirSizeMb(target);
    job.downloadedMb = baseMb + got;
    job.currentFile = path.basename(target);
    const total = job.sizeMb > 0 ? job.sizeMb : Math.max(job.downloadedMb, 1);
    job.progress = Math.min(99, Math.round((job.downloadedMb / total) * 100));
    if (job.startedAt) {
      const elapsedSec = (Date.now() - job.startedAt) / 1000;
      if (elapsedSec > 1 && job.downloadedMb > 0) {
        job.speedMbps = Math.round((job.downloadedMb / elapsedSec) * 10) / 10;
      }
    }
  };

  const tryAria = (url: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(
        aria2,
        [
          '-c', // 断点续传
          '-x', '8', '-s', '8', '-k', '1M',
          '--max-tries=2',
          '--retry-wait=2',
          '--check-certificate=false',
          '--console-log-level=error',
          '--summary-interval=0',
          '--allow-overwrite=true',
          '--auto-file-renaming=false',
          '-d', path.dirname(target),
          '-o', path.basename(target),
          url,
        ],
        { windowsHide: true },
      );
      entry.child = child;
      const timer = setInterval(tick, 500);
      child.once('error', (err) => {
        clearInterval(timer);
        entry.child = undefined;
        reject(new Error(`aria2c 启动失败：${errorMessage(err)}`));
      });
      child.once('close', (code) => {
        clearInterval(timer);
        entry.child = undefined;
        tick();
        if (entry.canceled) {
          reject(new Error('已取消'));
          return;
        }
        if (code === 0 && dirSizeMb(target) > 0) resolve();
        else reject(new Error(`aria2c 退出码 ${code}`));
      });
    });

  /** fetch 流式写盘；有半成品就带 Range 续传 */
  const tryFetch = async (url: string) => {
    const existing = fs.existsSync(target) ? fs.statSync(target).size : 0;
    const headers: Record<string, string> = {};
    if (existing > 0) headers.range = `bytes=${existing}-`;
    const res = await fetch(url, { redirect: 'follow', headers });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const append = existing > 0 && res.status === 206;
    const writer = fs.createWriteStream(target, { flags: append ? 'a' : 'w' });
    const reader = res.body.getReader();
    const timer = setInterval(tick, 500);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (entry.canceled) throw new Error('已取消');
        writer.write(Buffer.from(value));
        tick();
      }
    } finally {
      clearInterval(timer);
      await new Promise<void>((resolve) => writer.end(resolve));
      tick();
    }
  };

  const urls = candidateUrls(file);
  const attemptsPerUrl = maxTries();
  const failures: string[] = [];
  for (let index = 0; index < urls.length; index += 1) {
    const url = urls[index];
    for (let attempt = 1; attempt <= attemptsPerUrl; attempt += 1) {
      if (entry.canceled) throw new Error('已取消');
      try {
        job.attempts = attempt;
        if (aria2) await tryAria(url);
        else await tryFetch(url);
        return;
      } catch (err) {
        const message = errorMessage(err);
        if (entry.canceled) throw err;
        failures.push(`${new URL(url).hostname} 第 ${attempt} 次：${message.slice(0, 80)}`);
        // 同一 URL 连续失败就换镜像；已经试满也换
        if (attempt < attemptsPerUrl) await new Promise((resolve) => setTimeout(resolve, 1200 * attempt));
      }
    }
    if (index < urls.length - 1) {
      job.currentFile = `${path.basename(target)}（切换镜像 ${new URL(urls[index + 1]).hostname}）`;
    }
  }
  throw new Error(`下载失败（已尝试 ${urls.length} 个镜像）：${failures.slice(-3).join('；')}`);
}

/** 磁盘预检：算「还没装的文件」总量，要求剩余空间 ≥ 需求 × 1.05 + 512MB */
/** 当前可用空间（GB）：正常取真实值；QA 可用 STARNEST_DISK_FREE_OVERRIDE_GB 注入以验证预检逻辑 */
function effectiveDiskFreeGb(dir: string): number | null {
  const override = Number(process.env.STARNEST_DISK_FREE_OVERRIDE_GB);
  if (Number.isFinite(override) && override >= 0) return override;
  return diskFreeGb(dir);
}

function precheckDisk(item: CatalogEntry, modelDir: string): void {
  const needMb = item.files
    .filter((file) => {
      const target = path.join(itemRoot(item.root, modelDir), file.target.replace(/\//g, path.sep));
      return dirSizeMb(target) < (file.sizeMb ?? 0) * 0.98;
    })
    .reduce((sum, file) => sum + (file.sizeMb ?? 0), 0);
  if (needMb <= 0) return;
  const free = effectiveDiskFreeGb(path.dirname(itemRoot(item.root, modelDir)));
  if (free === null) return;
  const needGb = (needMb / 1024) * 1.05 + 0.5;
  if (needGb > free) {
    throw new Error(
      `磁盘空间不足：还需约 ${needGb.toFixed(1)}GB，剩余 ${free.toFixed(1)}GB（先清理或换模型目录）`,
    );
  }
}

/** 队列泵：有空位就把 queued 的任务拉起来 */
let pumping = false;
function pumpQueue(): void {
  if (pumping) return;
  pumping = true;
  try {
    const active = [...JOBS.values()].filter((entry) => entry.job.status === 'running').length;
    const slots = maxConcurrent() - active;
    if (slots <= 0) return;
    const queued = [...JOBS.values()]
      .filter((entry) => entry.job.status === 'queued')
      .sort((a, b) => a.job.startedAt - b.job.startedAt)
      .slice(0, slots);
    for (const entry of queued) {
      void runJob(entry);
    }
  } finally {
    pumping = false;
  }
}

/** 真正执行一个任务（由队列泵调用） */
async function runJob(entry: JobEntry): Promise<void> {
  const job = entry.job;
  const item = activeCatalog().find((candidate) => candidate.id === job.itemId);
  if (!item) {
    job.status = 'failed';
    job.error = '清单里已经没有这项了';
    job.endedAt = now();
    persistJob(job, true);
    pumpQueue();
    return;
  }
  job.status = 'running';
  job.error = undefined;
  job.startedAt = now();
  persistJob(job, true);
  const persistTimer = setInterval(() => persistJob(job, true), 2000);

  try {
    const root = modelRoot();
    let doneMb = 0;
    for (const file of item.files) {
      if (entry.canceled) break;
      const target = path.join(itemRoot(item.root, root), file.target.replace(/\//g, path.sep));
      const before = dirSizeMb(target);
      await downloadFile(file, target, job, entry, file.sizeMb ?? 0, doneMb);
      const expectedMb = file.sizeMb ?? 0;
      const actualMb = dirSizeMb(target);
      if (expectedMb > 0 && actualMb < expectedMb * 0.97) {
        throw new Error(`文件不完整：${path.basename(target)} 只有 ${actualMb}MB / 期望 ${expectedMb}MB，请重试（会断点续传）`);
      }
      doneMb += Math.max(actualMb - before, 0);
      persistJob(job);
    }
    job.status = entry.canceled ? 'canceled' : 'done';
    job.progress = entry.canceled ? job.progress : 100;
    job.endedAt = now();
  } catch (err) {
    job.status = entry.canceled ? 'canceled' : 'failed';
    job.error = errorMessage(err);
    job.endedAt = now();
  } finally {
    clearInterval(persistTimer);
    entry.child = undefined;
    persistJob(job, true);
    pumpQueue();
  }
}

export function startDownload(itemId: string): DeployJob {
  loadJobsOnce();
  const item = activeCatalog().find((entry) => entry.id === itemId);
  if (!item) throw new Error('没有这个部署项');
  if (item.builtin || !item.files.length) throw new Error('内置项不需要下载');
  const running = [...JOBS.values()].find(
    (entry) => entry.job.itemId === itemId && (entry.job.status === 'running' || entry.job.status === 'queued'),
  );
  if (running) return jobView(running);

  // 磁盘预检（不通过直接抛中文原因，不产生任务）
  precheckDisk(item, modelRoot());

  const job: DeployJob = {
    id: uid('dl'),
    itemId: item.id,
    name: item.name,
    status: 'queued',
    progress: 0,
    downloadedMb: 0,
    sizeMb: item.sizeMb,
    startedAt: now(),
    attempts: 0,
  };
  const entry: JobEntry = { job };
  JOBS.set(job.id, entry);
  persistJob(job, true);
  pumpQueue();
  return jobView(entry);
}

export function cancelDownload(jobId: string): boolean {
  loadJobsOnce();
  const entry = JOBS.get(jobId);
  if (!entry) return false;
  entry.canceled = true;
  try {
    entry.child?.kill();
  } catch {
    /* ignore */
  }
  if (entry.job.status === 'running' || entry.job.status === 'queued') {
    entry.job.status = 'canceled';
    entry.job.endedAt = now();
    persistJob(entry.job, true);
  }
  pumpQueue();
  return true;
}

export function clearFinishedJobs(): number {
  loadJobsOnce();
  let removed = 0;
  for (const [id, entry] of JOBS) {
    if (entry.job.status !== 'running' && entry.job.status !== 'queued') {
      JOBS.delete(id);
      removed += 1;
    }
  }
  try {
    ensureJobsTable();
    db.prepare("DELETE FROM deploy_jobs WHERE status NOT IN ('running','queued')").run();
  } catch {
    /* ignore */
  }
  return removed;
}

/** 当前队列概览（给 UI 显示排队位次） */
export function downloadQueueState(): { active: number; queued: number; concurrency: number } {
  loadJobsOnce();
  const entries = [...JOBS.values()];
  return {
    active: entries.filter((entry) => entry.job.status === 'running').length,
    queued: entries.filter((entry) => entry.job.status === 'queued').length,
    concurrency: maxConcurrent(),
  };
}
