import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../env.ts';
import { errorMessage, now } from '../../utils.ts';
import { printDir } from './blenderStl.ts';

/**
 * CAD → STL（打印链路的“建模侧”，面向 SolidWorks 等 CAD）
 *
 * SolidWorks 是闭源 Windows 软件，没有官方 CLI，但提供 **COM 自动化接口**：
 *   New-Object -ComObject SldWorks.Application
 *   → OpenDoc6(.SLDPRT/.SLDASM) → Extension.SaveAs(..., .stl)
 * 所以这里通过 PowerShell COM 脚本导出 STL；没装 SW 时给出明确中文原因（含 FreeCAD 备选方案）。
 *
 * 同时支持 FreeCAD（开源 CAD）作为无 SW 时的备选：freecadcmd 跑脚本 Import.export。
 */

export type CadId = 'solidworks' | 'freecad';

export interface CadDef {
  id: CadId;
  name: string;
  license: string;
  homepage: string;
  /** 常见安装路径 */
  candidates: string[];
  /** PATH 里的可执行文件名 */
  pathNames: string[];
  /** 自定义路径环境变量 */
  envKey: string;
  /** 能导出 STL 的输入扩展名 */
  inputExtensions: string[];
}

export const CAD_DEFS: CadDef[] = [
  {
    id: 'solidworks',
    name: 'SolidWorks',
    license: '商业软件（需授权）',
    homepage: 'https://www.solidworks.com/',
    candidates: [
      'C:\\Program Files\\SOLIDWORKS Corp\\SOLIDWORKS\\SLDWORKS.exe',
      'C:\\Program Files\\SolidWorks Corp\\SolidWorks\\SLDWORKS.exe',
      'D:\\Program Files\\SOLIDWORKS Corp\\SOLIDWORKS\\SLDWORKS.exe',
      'C:\\Program Files\\SOLIDWORKS Corp\\SOLIDWORKS (2)\\SLDWORKS.exe',
    ],
    pathNames: ['SLDWORKS'],
    envKey: 'STARNEST_CAD_SOLIDWORKS',
    inputExtensions: ['.sldprt', '.sldasm'],
  },
  {
    id: 'freecad',
    name: 'FreeCAD',
    license: 'LGPL-2.1（开源）',
    homepage: 'https://www.freecad.org/downloads.php',
    candidates: [
      'C:\\Program Files\\FreeCAD 1.0\\bin\\freecadcmd.exe',
      'C:\\Program Files\\FreeCAD 0.21\\bin\\freecadcmd.exe',
      'C:\\Program Files\\FreeCAD\\bin\\freecadcmd.exe',
    ],
    pathNames: ['freecadcmd'],
    envKey: 'STARNEST_CAD_FREECAD',
    inputExtensions: ['.fcstd', '.step', '.stp', '.iges', '.igs'],
  },
];

export interface CadInfo {
  id: CadId;
  name: string;
  available: boolean;
  exe?: string;
  version?: string;
  license: string;
  homepage: string;
  inputExtensions: string[];
  note?: string;
}

interface CadCache {
  at: number;
  list: CadInfo[];
}

let cache: CadCache | null = null;
const CACHE_MS = 60_000;

function firstExisting(candidates: string[]): string | null {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function findInPath(names: string[]): string | null {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, `${name}.exe`);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/** SolidWorks 版本号：优先读注册表（Release 年份），读不到用文件版本 */
async function solidWorksVersion(): Promise<string | undefined> {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$ver = $null
foreach ($key in @('HKLM:\\SOFTWARE\\SolidWorks', 'HKLM:\\SOFTWARE\\WOW6432Node\\SolidWorks')) {
  if (Test-Path $key) {
    $props = Get-ItemProperty $key
    foreach ($name in @('Release', 'CurrentVersion', 'Version')) {
      if ($props.$name) { $ver = [string]$props.$name; break }
    }
    if (-not $ver) {
      $sub = Get-ChildItem $key | Select-Object -First 1
      if ($sub) {
        $p2 = Get-ItemProperty $sub.PSPath
        foreach ($name in @('Release', 'CurrentVersion')) { if ($p2.$name) { $ver = [string]$p2.$name; break } }
      }
    }
  }
  if ($ver) { break }
}
Write-Output ([string]$ver)
`;
  const out = await runPowerShell(script, 10_000);
  const value = out.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  return value || undefined;
}

function runPowerShell(script: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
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
      resolve(out);
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += String(chunk);
    });
    child.once('error', () => {
      clearTimeout(timer);
      resolve(out);
    });
    child.once('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

/** 检测本机 CAD（磁盘缓存 60s） */
export async function detectCad(force = false): Promise<CadInfo[]> {
  if (!force && cache && now() - cache.at < CACHE_MS) return cache.list;
  const list: CadInfo[] = [];
  for (const def of CAD_DEFS) {
    const override = process.env[def.envKey]?.trim();
    const exe = (override && fs.existsSync(override) ? override : null) ?? firstExisting(def.candidates) ?? findInPath(def.pathNames);
    if (!exe) {
      list.push({
        id: def.id,
        name: def.name,
        available: false,
        license: def.license,
        homepage: def.homepage,
        inputExtensions: def.inputExtensions,
        note:
          def.id === 'solidworks'
            ? `未检测到 SolidWorks。装了的话请在设置里指定 SLDWORKS.exe 路径（或设环境变量 ${def.envKey}）；没有 SW 也可以用 FreeCAD 导出 STL，或直接从 SW「另存为 → STL」再上传`
            : `未检测到 FreeCAD。可从 ${def.homepage} 安装（免费开源），或用 SolidWorks 直接导出 STL`,
      });
      continue;
    }
    let version: string | undefined;
    if (def.id === 'solidworks') version = await solidWorksVersion();
    list.push({
      id: def.id,
      name: def.name,
      available: true,
      exe,
      version,
      license: def.license,
      homepage: def.homepage,
      inputExtensions: def.inputExtensions,
      note: def.id === 'solidworks' ? '通过 COM 自动化导出 STL（会启动一个隐藏的 SW 进程，首次可能较慢）' : undefined,
    });
  }
  cache = { at: now(), list };
  return list;
}

export interface CadExportResult {
  ok: boolean;
  stlFile?: string;
  stlName?: string;
  sizeBytes?: number;
  tookMs: number;
  cad?: string;
  error?: string;
  logTail?: string;
}

/** SolidWorks 的 COM 导出脚本（PowerShell） */
function solidWorksExportScript(inputFile: string, outStl: string): string {
  const partType = /\.sldasm$/i.test(inputFile) ? 2 : 1; // 1=part, 2=assembly
  return `
$ErrorActionPreference = 'Stop'
$input = '${inputFile.replace(/'/g, "''")}'
$out = '${outStl.replace(/'/g, "''")}'
try {
  $sw = New-Object -ComObject SldWorks.Application
  $sw.Visible = $false
  $errors = 0; $warnings = 0
  # docType: 1=零件 2=装配体
  $doc = $sw.OpenDoc6($input, ${partType}, 1, '', [ref]$errors, [ref]$warnings)
  if (-not $doc) { Write-Output 'SW_OPEN_FAILED'; exit 2 }
  # SaveAs3(Name, Version=0, Options=1(silent), ExportData, Errors, Warnings)
  $err2 = 0; $warn2 = 0
  $ok = $doc.Extension.SaveAs($out, 0, 1, $null, [ref]$err2, [ref]$warn2)
  if (-not $ok) { Write-Output ('SW_SAVE_FAILED err=' + $err2); exit 3 }
  $sw.CloseDoc($doc.GetTitle())
  Write-Output 'SW_EXPORTED'
} catch {
  Write-Output ('SW_EXCEPTION: ' + $_.Exception.Message)
  exit 4
}
`;
}

function freeCadExportScript(inputFile: string, outStl: string): string {
  return `
import sys
import FreeCAD
import Import
out = r"${outStl}"
inp = r"${inputFile}"
try:
    Import.open(inp)
    objs = [o for o in FreeCAD.ActiveDocument.Objects if hasattr(o, 'Shape')]
    if not objs:
        print('FREECAD_NO_SHAPE')
        sys.exit(3)
    Import.export(objs, out)
    print('FREECAD_EXPORTED')
except Exception as err:
    print('FREECAD_EXCEPTION: ' + str(err))
    sys.exit(4)
`;
}

function runProcess(exe: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; log: string; timedOut?: boolean; code?: number }> {
  return new Promise((resolve) => {
    let log = '';
    let settled = false;
    const finish = (ok: boolean, timedOut = false, code?: number) => {
      if (settled) return;
      settled = true;
      resolve({ ok, log, timedOut, code });
    };
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      log += errorMessage(err);
      finish(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish(false, true);
    }, timeoutMs);
    const collect = (chunk: unknown) => {
      log += String(chunk);
      if (log.length > 40_000) log = log.slice(-40_000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('error', (err) => {
      clearTimeout(timer);
      log += `\n${errorMessage(err)}`;
      finish(false);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      finish(Boolean(code === 0), false, code ?? undefined);
    });
  });
}

/** 从 CAD 文件导出 STL（SolidWorks COM / FreeCAD 脚本） */
export async function exportStlFromCad(cadId: CadId, inputFile: string): Promise<CadExportResult> {
  const started = now();
  const def = CAD_DEFS.find((item) => item.id === cadId);
  if (!def) return { ok: false, tookMs: 0, error: '未知 CAD' };
  // 先查软件是否可用：没装软件时给出“去装/指定路径”的原因，比“找不到文件”更有用
  const list = await detectCad();
  const info = list.find((item) => item.id === cadId);
  if (!info?.available || !info.exe) {
    return { ok: false, tookMs: now() - started, error: info?.note ?? `未检测到 ${def.name}`, cad: def.name };
  }
  if (!fs.existsSync(inputFile)) return { ok: false, tookMs: now() - started, error: `找不到文件：${inputFile}`, cad: def.name };
  const ext = path.extname(inputFile).toLowerCase();
  if (!def.inputExtensions.includes(ext)) {
    return {
      ok: false,
      tookMs: now() - started,
      error: `${def.name} 不支持 ${ext} 输入；支持：${def.inputExtensions.join(' / ')}`,
      cad: def.name,
    };
  }

  const dir = printDir();
  const base = path.basename(inputFile).replace(/\.[^.]+$/, '');
  const outStl = path.join(dir, `${base}.stl`);

  let result: { ok: boolean; log: string; timedOut?: boolean; code?: number };
  if (cadId === 'solidworks') {
    const script = solidWorksExportScript(inputFile, outStl);
    result = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } catch (err) {
        resolve({ ok: false, log: errorMessage(err) });
        return;
      }
      let log = '';
      let settled = false;
      const finish = (ok: boolean, timedOut = false) => {
        if (settled) return;
        settled = true;
        resolve({ ok, log, timedOut });
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        finish(false, true);
      }, 300_000);
      const collect = (chunk: unknown) => {
        log += String(chunk);
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      child.once('error', (err) => {
        clearTimeout(timer);
        log += errorMessage(err);
        finish(false);
      });
      child.once('close', () => {
        clearTimeout(timer);
        finish(log.includes('SW_EXPORTED'));
      });
    });
  } else {
    // FreeCAD：脚本落 data/scripts/_run 再执行
    const runDir = path.join(PATHS.scripts, '_run');
    fs.mkdirSync(runDir, { recursive: true });
    const scriptFile = path.join(runDir, `cad-${Date.now().toString(36)}.py`);
    fs.writeFileSync(scriptFile, freeCadExportScript(inputFile, outStl), 'utf8');
    result = await runProcess(info.exe, [scriptFile], 300_000);
    try {
      fs.unlinkSync(scriptFile);
    } catch {
      /* ignore */
    }
    result.ok = result.ok && fs.existsSync(outStl);
  }

  if (!result.ok || !fs.existsSync(outStl)) {
    return {
      ok: false,
      tookMs: now() - started,
      cad: def.name,
      error: result.timedOut
        ? `${def.name} 导出 STL 超时（>300s）`
        : `${def.name} 导出失败：${result.log.trim().split(/\r?\n/).slice(-6).join(' | ') || '无输出'}`,
      logTail: result.log.slice(-2000),
    };
  }
  return {
    ok: true,
    stlFile: outStl,
    stlName: path.basename(outStl),
    sizeBytes: fs.statSync(outStl).size,
    tookMs: now() - started,
    cad: def.name,
    logTail: result.log.slice(-800),
  };
}
