import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../env.ts';
import { errorMessage, now, uid } from '../../utils.ts';
import { resolveBlender } from '../blender.ts';

/**
 * Blender → STL：3D 打印链路的“建模侧”
 *
 * 两个入口：
 *  1. `demo`：让 Blender 生成一个 20mm 立方体并导出 STL —— 用于自检链路是否通（不需要用户素材）；
 *  2. `blendFile`：打开用户已有的 .blend，把可见网格导出成一个 STL。
 *
 * 注意 Blender 4.x 的导出算子变了：优先 `bpy.ops.wm.stl_export`，失败回退 `bpy.ops.export_mesh.stl`。
 */

export interface StlExportResult {
  ok: boolean;
  stlFile?: string;
  stlName?: string;
  sizeBytes?: number;
  tookMs: number;
  logTail?: string;
  error?: string;
  blender?: string;
}

export function printDir(): string {
  const dir = path.join(PATHS.data, 'prints');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function demoScript(outStl: string): string {
  return `
import bpy
# 清空默认场景
bpy.ops.wm.read_factory_settings(use_empty=True)
# 20mm 立方体（便于肉眼判断尺寸）
bpy.ops.mesh.primitive_cube_add(size=20.0, location=(0, 0, 10))
obj = bpy.context.active_object
obj.name = "StarNest_DemoCube"
# 选中所有网格并导出 STL
bpy.ops.object.select_all(action='DESELECT')
obj.select_set(True)
bpy.context.view_layer.objects.active = obj
out = r"${outStl}"
exported = False
try:
    bpy.ops.wm.stl_export(filepath=out, export_selected_objects=True)
    exported = True
except Exception as err:
    print("wm.stl_export 失败:", err)
if not exported:
    try:
        bpy.ops.export_mesh.stl(filepath=out, use_selection=True)
        exported = True
    except Exception as err:
        print("export_mesh.stl 失败:", err)
print("STL_EXPORTED" if exported else "STL_EXPORT_FAILED")
`;
}

function blendToStlScript(blendFile: string, outStl: string): string {
  return `
import bpy
bpy.ops.wm.open_mainfile(filepath=r"${blendFile}")
out = r"${outStl}"
# 只导出可见网格对象
meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH' and not o.hide_get()]
if not meshes:
    print("STL_EXPORT_FAILED: 场景里没有可见网格对象")
else:
    bpy.ops.object.select_all(action='DESELECT')
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    exported = False
    try:
        bpy.ops.wm.stl_export(filepath=out, export_selected_objects=True)
        exported = True
    except Exception as err:
        print("wm.stl_export 失败:", err)
    if not exported:
        try:
            bpy.ops.export_mesh.stl(filepath=out, use_selection=True)
            exported = True
        except Exception as err:
            print("export_mesh.stl 失败:", err)
    print("STL_EXPORTED" if exported else "STL_EXPORT_FAILED")
`;
}

function runBlenderPython(exe: string, script: string, timeoutMs: number): Promise<{ ok: boolean; log: string; timedOut?: boolean }> {
  return new Promise((resolve) => {
    const runDir = path.join(PATHS.scripts, '_run');
    fs.mkdirSync(runDir, { recursive: true });
    const scriptFile = path.join(runDir, `stl-${uid('bpy')}.py`);
    fs.writeFileSync(scriptFile, script, 'utf8');
    let log = '';
    let settled = false;
    const finish = (ok: boolean, timedOut = false) => {
      if (settled) return;
      settled = true;
      try {
        fs.unlinkSync(scriptFile);
      } catch {
        /* ignore */
      }
      resolve({ ok, log, timedOut });
    };
    let child;
    try {
      child = spawn(exe, ['-b', '--python', scriptFile], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
      if (log.length > 60_000) log = log.slice(-60_000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('error', (err) => {
      clearTimeout(timer);
      log += `\n${errorMessage(err)}`;
      finish(false);
    });
    child.once('close', () => {
      clearTimeout(timer);
      finish(log.includes('STL_EXPORTED'));
    });
  });
}

/** 导出 STL：demo=生成内置立方体；否则用 blendFile */
export async function exportStl(input: { demo?: boolean; blendFile?: string } = {}): Promise<StlExportResult> {
  const started = now();
  const exe = await resolveBlender();
  if (!exe) {
    return {
      ok: false,
      tookMs: 0,
      error: '未找到 Blender 可执行文件：请先在「本地引擎」里填写 blender.exe 路径，或安装 Blender 4.2+',
    };
  }
  const dir = printDir();
  const base = input.demo || !input.blendFile ? `demo-cube-${Date.now().toString(36)}` : path.basename(input.blendFile).replace(/\.blend$/i, '');
  const stlFile = path.join(dir, `${base}.stl`);

  if (!input.demo && input.blendFile) {
    if (!fs.existsSync(input.blendFile)) {
      return { ok: false, tookMs: now() - started, error: `找不到 .blend 文件：${input.blendFile}`, blender: exe };
    }
    const result = await runBlenderPython(exe, blendToStlScript(input.blendFile, stlFile), 300_000);
    if (!result.ok || !fs.existsSync(stlFile)) {
      return {
        ok: false,
        tookMs: now() - started,
        error: result.timedOut
          ? 'Blender 导出 STL 超时（>300s）'
          : `Blender 导出失败：${result.log.trim().split(/\r?\n/).slice(-6).join(' | ') || '无输出'}`,
        logTail: result.log.slice(-2000),
        blender: exe,
      };
    }
    return {
      ok: true,
      stlFile,
      stlName: path.basename(stlFile),
      sizeBytes: fs.statSync(stlFile).size,
      tookMs: now() - started,
      logTail: result.log.slice(-800),
      blender: exe,
    };
  }

  const result = await runBlenderPython(exe, demoScript(stlFile), 180_000);
  if (!result.ok || !fs.existsSync(stlFile)) {
    return {
      ok: false,
      tookMs: now() - started,
      error: result.timedOut
        ? 'Blender 生成示例 STL 超时（>180s）'
        : `Blender 生成示例 STL 失败：${result.log.trim().split(/\r?\n/).slice(-6).join(' | ') || '无输出'}`,
      logTail: result.log.slice(-2000),
      blender: exe,
    };
  }
  return {
    ok: true,
    stlFile,
    stlName: path.basename(stlFile),
    sizeBytes: fs.statSync(stlFile).size,
    tookMs: now() - started,
    logTail: result.log.slice(-800),
    blender: exe,
  };
}

/** 列出打印目录里的 STL / gcode（给前端选择输入用） */
export function listPrintFiles(): Array<{ name: string; kind: 'stl' | 'gcode'; sizeBytes: number; modifiedAt: number }> {
  const dir = printDir();
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /\.(stl|gcode)$/i.test(name))
      .map((name) => {
        const stat = fs.statSync(path.join(dir, name));
        return {
          name,
          kind: /\.gcode$/i.test(name) ? ('gcode' as const) : ('stl' as const),
          sizeBytes: stat.size,
          modifiedAt: stat.mtimeMs,
        };
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt)
      .slice(0, 50);
  } catch {
    return [];
  }
}
