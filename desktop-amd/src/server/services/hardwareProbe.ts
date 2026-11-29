import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

/**
 * 硬件与系统信息探测（不依赖 ComfyUI）
 *
 * 之前的问题：显存/显卡名只从 ComfyUI `/system_stats` 读 —— ComfyUI 没启动就全是 null，
 * 而且**系统/CPU/平台信息压根没做**。
 *
 * 现在的探测链路：
 *   1. 系统：OS 名称+版本、主机名、CPU 型号/核心、内存、运行时长 —— PowerShell CIM（一次调用，60s 缓存）；
 *   2. 显卡：注册表 `...\Control\Class\{4d36e968-...}\NNNN`（DriverDesc + HardwareInformation.qwMemorySize），
 *      这是 Windows 上拿「真实显存」最可靠的办法（WMI 的 AdapterRAM 对 >4GB 会被截断）；
 *      过滤虚拟/远程显示器适配器（Parsec / GameViewer / JZFS 等）；
 *   3. 空闲显存：nvidia-smi → rocm-smi → amd-smi → ComfyUI `/system_stats` → null（都没有就显示「引擎启动后可见」）。
 */

export interface GpuInfo {
  name: string;
  /** 显存（GB），拿不到为 null */
  vramGb: number | null;
  driver?: string;
  vendor: 'nvidia' | 'amd' | 'intel' | 'other';
}

export interface SystemInfo {
  platform: string;
  osLabel: string;
  hostName: string;
  cpuModel: string;
  cpuCores: number;
  cpuThreads: number;
  ramTotalGb: number;
  ramFreeGb: number;
  uptimeMinutes: number;
  arch: string;
  nodeVersion: string;
}

export interface VramFreeInfo {
  freeGb: number | null;
  totalGb: number | null;
  /** nvidia-smi / rocm-smi / amd-smi / comfyui / null */
  source: 'nvidia-smi' | 'rocm-smi' | 'amd-smi' | 'comfyui' | 'unknown';
}

interface ProbeCache {
  at: number;
  system: SystemInfo;
  gpus: GpuInfo[];
}

let cache: ProbeCache | null = null;
const CACHE_MS = 60_000;

/** 虚拟/远程显示器适配器：不当作真显卡 */
const VIRTUAL_GPU = /virtual|parsec|gameviewer|jzfs|remote|basic display|microsoft basic|idd|displaylink|todesk|sunlogin|anydesk/i;

function pickVendor(name: string): GpuInfo['vendor'] {
  if (/nvidia|geforce|rtx|quadro|tesla/i.test(name)) return 'nvidia';
  if (/amd|radeon|firepro|instinct/i.test(name)) return 'amd';
  if (/intel|arc|iris|uhd/i.test(name)) return 'intel';
  return 'other';
}

/** Powershell 用 -EncodedCommand 传脚本，避免任何引号/中文转义问题 */
function runPowerShell(script: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve('');
      return;
    }
    let out = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += String(chunk);
    });
    child.stderr?.on('data', () => {
      /* 忽略：脚本内部容错 */
    });
    child.once('error', () => {
      clearTimeout(timer);
      resolve('');
    });
    child.once('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

const PROBE_SCRIPT = `
# 中文 Windows 上 PowerShell 默认按 GBK 输出，必须强制 UTF-8，否则 osCaption 会乱码
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$ErrorActionPreference = 'SilentlyContinue'
$out = [ordered]@{}
try {
  $os = Get-CimInstance Win32_OperatingSystem
  $out.osCaption = $os.Caption
  $out.osBuild = $os.BuildNumber
  $out.osVersion = $os.Version
  $out.ramTotalBytes = [double]$os.TotalVisibleMemorySize * 1024
  $out.ramFreeBytes = [double]$os.FreePhysicalMemory * 1024
  $out.uptimeMinutes = [int](((Get-Date) - $os.LastBootUpTime).TotalMinutes)
} catch {}
try {
  $cs = Get-CimInstance Win32_ComputerSystem
  $out.hostName = $cs.Name
} catch {}
try {
  $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
  $out.cpuModel = $cpu.Name
  $out.cpuCores = [int]$cpu.NumberOfCores
  $out.cpuThreads = [int]$cpu.NumberOfLogicalProcessors
} catch {}
$gpus = @()
try {
  $base = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}'
  Get-ChildItem $base | Where-Object { $_.PSChildName -match '^[0-9]{4}$' } | ForEach-Object {
    $props = Get-ItemProperty $_.PSPath
    if ($props.DriverDesc) {
      $mem = $props.'HardwareInformation.qwMemorySize'
      $gpus += [ordered]@{
        name = [string]$props.DriverDesc
        vramGb = $(if ($mem) { [math]::Round([double]$mem / 1GB, 1) } else { $null })
        driver = [string]$props.DriverVersion
      }
    }
  }
} catch {}
$out.gpus = $gpus
# 空闲显存：nvidia-smi 优先
$nvsmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($nvsmi) {
  try {
    $line = (& $nvsmi.Source --query-gpu=memory.total,memory.used --format=csv,noheader,nounits) | Select-Object -First 1
    if ($line) {
      $parts = $line -split ','
      $out.nvTotalMb = [double]($parts[0].Trim())
      $out.nvUsedMb = [double]($parts[1].Trim())
    }
  } catch {}
}
if (-not $out.nvTotalMb) {
  foreach ($tool in @('rocm-smi', 'amd-smi')) {
    $cmd = Get-Command $tool -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    try {
      if ($tool -eq 'rocm-smi') {
        $json = (& $cmd.Source --showmeminfo vram --json) | Out-String
        if ($json -match '"VRAM Total Memory \\(B\\)":\\s*(\\d+)') { $out.amdTotalBytes = [double]$Matches[1] }
        if ($json -match '"VRAM Total Used Memory \\(B\\)":\\s*(\\d+)') { $out.amdUsedBytes = [double]$Matches[1] }
      } else {
        $json = (& $cmd.Source --showmeminfo vram --json) | Out-String
        if ($json -match '"total":\\s*(\\d+)') { $out.amdTotalBytes = [double]$Matches[1] }
        if ($json -match '"used":\\s*(\\d+)') { $out.amdUsedBytes = [double]$Matches[1] }
      }
      if ($out.amdTotalBytes) { $out.amdTool = $tool; break }
    } catch {}
  }
}
$out | ConvertTo-Json -Compress -Depth 5
`;

interface RawProbe {
  osCaption?: string;
  osBuild?: string;
  osVersion?: string;
  ramTotalBytes?: number;
  ramFreeBytes?: number;
  uptimeMinutes?: number;
  hostName?: string;
  cpuModel?: string;
  cpuCores?: number;
  cpuThreads?: number;
  gpus?: Array<{ name?: string; vramGb?: number | null; driver?: string }>;
  nvTotalMb?: number;
  nvUsedMb?: number;
  amdTotalBytes?: number;
  amdUsedBytes?: number;
  amdTool?: string;
}

function platformLabel(): string {
  if (process.platform === 'win32') return `Windows (${os.arch()})`;
  if (process.platform === 'darwin') return `macOS (${os.arch()})`;
  return `${process.platform} (${os.arch()})`;
}

function osLabelOf(raw: RawProbe): string {
  const caption = (raw.osCaption ?? '').replace(/^Microsoft\s+/i, '').trim();
  const build = raw.osBuild ? ` build ${raw.osBuild}` : '';
  if (caption) return `${caption}${build}`;
  // 兜底：node 自带信息
  return `${process.platform} ${os.release()}`;
}

function buildSystem(raw: RawProbe): SystemInfo {
  const ramTotal = raw.ramTotalBytes && raw.ramTotalBytes > 0 ? raw.ramTotalBytes / 1024 ** 3 : os.totalmem() / 1024 ** 3;
  const ramFree = typeof raw.ramFreeBytes === 'number' ? raw.ramFreeBytes / 1024 ** 3 : os.freemem() / 1024 ** 3;
  return {
    platform: platformLabel(),
    osLabel: osLabelOf(raw),
    hostName: raw.hostName?.trim() || os.hostname(),
    cpuModel: (raw.cpuModel ?? '').replace(/\s+/g, ' ').trim() || '未识别 CPU',
    cpuCores: raw.cpuCores || os.cpus().length,
    cpuThreads: raw.cpuThreads || os.cpus().length,
    ramTotalGb: Math.round(ramTotal * 10) / 10,
    ramFreeGb: Math.round(ramFree * 10) / 10,
    uptimeMinutes: raw.uptimeMinutes ?? Math.round(os.uptime() / 60),
    arch: os.arch(),
    nodeVersion: process.version,
  };
}

function buildGpus(raw: RawProbe): GpuInfo[] {
  const list = (raw.gpus ?? [])
    .filter((gpu) => typeof gpu?.name === 'string' && gpu.name.trim())
    .filter((gpu) => !VIRTUAL_GPU.test(gpu.name ?? ''))
    .map((gpu) => ({
      name: (gpu.name ?? '').trim(),
      vramGb: typeof gpu.vramGb === 'number' && gpu.vramGb > 0 ? gpu.vramGb : null,
      driver: gpu.driver?.trim() || undefined,
      vendor: pickVendor(gpu.name ?? ''),
    }));
  // 显存大的排前面（独显在前，核显在后）
  list.sort((a, b) => (b.vramGb ?? 0) - (a.vramGb ?? 0));
  return list;
}

/** 探测系统 + 显卡（60s 缓存；force=true 强制刷新） */
export async function probeSystemAndGpus(force = false): Promise<ProbeCache> {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache;
  if (process.platform !== 'win32') {
    const fallback: ProbeCache = {
      at: Date.now(),
      system: buildSystem({}),
      gpus: [],
    };
    cache = fallback;
    return fallback;
  }
  const output = await runPowerShell(PROBE_SCRIPT);
  let raw: RawProbe = {};
  const jsonText = output.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  if (jsonText.startsWith('{')) {
    try {
      raw = JSON.parse(jsonText) as RawProbe;
    } catch {
      raw = {};
    }
  }
  const result: ProbeCache = { at: Date.now(), system: buildSystem(raw), gpus: buildGpus(raw) };
  cache = result;
  // 把厂商工具读到的空闲显存也带上（供 detectHardware 使用）
  (result as ProbeCache & { vram?: VramFreeInfo }).vram = readVramFreeFromRaw(raw, result.gpus);
  cache = result;
  return result;
}

function readVramFreeFromRaw(raw: RawProbe, gpus: GpuInfo[]): VramFreeInfo {
  const totalFromProbe = gpus.reduce((max, gpu) => Math.max(max, gpu.vramGb ?? 0), 0) || null;
  if (typeof raw.nvTotalMb === 'number' && raw.nvTotalMb > 0) {
    const totalGb = Math.round((raw.nvTotalMb / 1024) * 10) / 10;
    const usedGb = typeof raw.nvUsedMb === 'number' ? raw.nvUsedMb / 1024 : 0;
    return { totalGb, freeGb: Math.round(Math.max(0, totalGb - usedGb) * 10) / 10, source: 'nvidia-smi' };
  }
  if (typeof raw.amdTotalBytes === 'number' && raw.amdTotalBytes > 0) {
    const totalGb = Math.round((raw.amdTotalBytes / 1024 ** 3) * 10) / 10;
    const usedGb = typeof raw.amdUsedBytes === 'number' ? raw.amdUsedBytes / 1024 ** 3 : 0;
    return {
      totalGb,
      freeGb: Math.round(Math.max(0, totalGb - usedGb) * 10) / 10,
      source: raw.amdTool === 'amd-smi' ? 'amd-smi' : 'rocm-smi',
    };
  }
  return { totalGb: totalFromProbe, freeGb: null, source: 'unknown' };
}

/** 取探测结果里的空闲显存（detectHardware 用） */
export function vramFromProbe(probe: ProbeCache): VramFreeInfo {
  const withVram = probe as ProbeCache & { vram?: VramFreeInfo };
  return withVram.vram ?? { totalGb: null, freeGb: null, source: 'unknown' };
}

/** 生成一段中文摘要（给 UI/日志用） */
export function describeSystem(probe: ProbeCache): string {
  const { system, gpus } = probe;
  const gpuText = gpus.length
    ? gpus.map((gpu) => `${gpu.name}${gpu.vramGb ? ` ${gpu.vramGb}GB` : ''}`).join(' + ')
    : '未识别显卡';
  const ramFree = system.ramFreeGb;
  return `${system.osLabel} ｜ ${system.cpuModel}（${system.cpuCores}核${system.cpuThreads}线程）｜ ${gpuText} ｜ 内存 ${system.ramTotalGb}GB（空闲 ${ramFree}GB）`;
}

export function clearProbeCache(): void {
  cache = null;
}

export function probeCacheAgeMs(): number | null {
  return cache ? Date.now() - cache.at : null;
}

export function gpuDiskInfo(): { diskFreeGb: number | null } {
  return { diskFreeGb: null };
}
