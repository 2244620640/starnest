# 3D 打印链路（CAD → STL → 切片 → gcode）

> 模块负责人：3D 模块 ｜ 最后更新：2026-11-29 ｜ 状态：**API 已通，UI 未接**
> 相关：`src/server/services/print/{slicers,cad,blenderStl}.ts`、`src/server/routes/print.ts`

## 1. 一句话

把「建模（SolidWorks / FreeCAD / Blender）」和「切片打印（Orca / Prusa / Cura / 创想 / 纵维立方 / 拓竹）」接成一条链：
**CAD 文件 → STL → 切片 → gcode（含耗材与时长估算）**；没装软件时给出**明确中文原因 + 安装地址**，不静默失败。

## 2. 支持的软件矩阵

### 2.1 CAD（导出 STL）

| 软件 | 检测方式 | 导出方式 | 输入格式 | 许可 |
| --- | --- | --- | --- | --- |
| **SolidWorks** | 常见安装路径 / `STARNEST_CAD_SOLIDWORKS` / PATH | **COM 自动化**：`New-Object -ComObject SldWorks.Application` → `OpenDoc6` → `Extension.SaveAs(.stl)` | `.sldprt` `.sldasm` | 商业（需授权） |
| FreeCAD | 常见路径 / `STARNEST_CAD_FREECAD` | `freecadcmd script.py` → `Import.export([obj], out)` | `.fcstd` `.step` `.stp` `.iges` `.igs` | LGPL-2.1 |

> SolidWorks 没有官方 CLI，只能用 COM；导出时会起一个**隐藏**的 SW 进程，首次较慢。
> 若机器上没装 SW，也可以直接在 SW 里「另存为 → STL」再上传（链路后半段照样能用）。

### 2.2 切片器（STL/3MF → gcode）

| 软件 | 命令行 | 备注 |
| --- | --- | --- |
| OrcaSlicer | `--slice <in> --outputdir <dir> --layer-height <mm>` | 首选，开源 AGPL-3.0，参数最全 |
| PrusaSlicer | `--export-gcode <in> --output <out.gcode> --layer-height <mm>` | 开源 AGPL-3.0，CLI 稳定 |
| CuraEngine | `slice -j <profile.json> -l <in> -o <out>` | **必须**提供 profile json（否则明确报缺文件） |
| 创想三维 Creality Print | `--slice ... --outputdir ... --layer-height ...` | 基于 Orca 内核，参数与 Orca 一致 |
| 纵维立方 AnycubicSlicer | 同上 | 基于 Orca 内核 |
| 拓竹 Bambu Studio | —（`cliOk:false`） | CLI 不可靠，界面切片；提示改用 Orca |

安装地址（不可用时 API 直接返回）：

- OrcaSlicer: https://github.com/SoftFever/OrcaSlicer/releases
- PrusaSlicer: https://www.prusa3d.com/page/prusaslicer_424/
- Cura: https://github.com/Ultimaker/Cura/releases
- Creality: https://www.creality.com/download
- Anycubic: https://www.anycubic.com/pages/firmware-software
- Bambu Studio: https://github.com/bambulab/BambuStudio/releases

## 3. 打印档案（层高）

| id | 名称 | 层高 |
| --- | --- | --- |
| `fast` | 快速草稿 | 0.28mm |
| `standard` | 标准（默认） | 0.20mm |
| `fine` | 精细 | 0.12mm |

## 4. API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/print/status` | 切片器 + CAD + Blender 检测、打印档案、已有文件、缺失安装提示（`?refresh=1` 强刷） |
| GET | `/api/print/slicers` | 仅切片器 |
| GET | `/api/print/cad` | 仅 CAD |
| POST | `/api/print/export-stl` | `{demo:true}` 用 Blender 生成 20mm 立方体 STL；或 `{blendFile}` 导出已有 .blend |
| POST | `/api/print/cad/export` | `{cadId:'solidworks'|'freecad', input}` → CAD 文件导出 STL |
| POST | `/api/print/plan` | `{input, slicerId, profileId?}` → dry-run 命令行（不执行） |
| POST | `/api/print/slice` | `{input, slicerId, profileId?}` → 真切片，返回 gcode + 耗材/时长估算 |
| GET | `/api/print/files` | 打印目录里的 STL / gcode |
| GET | `/api/print/file/:name` / `/api/print/gcode/:name` | 下载（文件名白名单防穿越） |
| PUT | `/api/print/slicer-path` | 临时指定某切片器 exe（本次进程有效），成功后重新检测 |

产物目录：`data/prints/`（STL 与 gcode 都在这里）。

### 4.1 错误语义（都是中文）

| 情况 | 返回 |
| --- | --- |
| 没装切片器 | `400` + `未检测到 OrcaSlicer：可从 … 安装，或在设置里指定可执行文件路径` + `installUrl` |
| Bambu CLI 不靠谱 | `400` + `拓竹 Bambu Studio 的命令行切片不可靠：请在软件界面里切片，或用 OrcaSlicer / PrusaSlicer` |
| Cura 缺 profile | `400` + `CuraEngine 需要打印参数文件（profile json）…` |
| 没装 SolidWorks | `503` + `未检测到 SolidWorks。装了的话请在设置里指定 SLDWORKS.exe 路径…；没有 SW 也可以用 FreeCAD…` |
| 切片失败 | `503` + 切片器退出码 + 最后 6 行输出 |
| 切片成功但产物为空 | 视为失败（有些版本成功也返回非 0，以产物是否存在为准） |

## 5. 本机实测（2026-11-29）

本机**只装了 Blender 4.2.23**（`G:\Blender\blender-4.2.23-windows-x64`），没有 CAD 与切片器，因此验证结论是：

| 环节 | 结果 |
| --- | --- |
| Blender → STL | ✅ **真跑通**：`POST /api/print/export-stl {demo:true}` → `demo-cube-*.stl`，684 字节（12 三角形二进制 STL 正好 84+12×50），0.4s |
| 切片器检测 | ✅ 6 个全部识别为「未装」，并各自返回安装地址 |
| 切片计划（dry-run） | ✅ 每个都返回对应中文原因（Orca/Prusa/Creality/Anycubic 提示安装；Bambu 提示 CLI 不可靠） |
| 真切片 | ✅ `400` 带原因 + `installUrl`（未装软件时不假装成功） |
| CAD 检测 | ✅ SolidWorks / FreeCAD 均「未装」+ 中文指引 |
| CAD 导出 | ✅ `503` + `未检测到 SolidWorks…`（先判软件可用性，再判文件） |
| gcode 估算解析 | 已实现（`Filament used: / total filament used [g] / TIME: / estimated printing time`），本机无切片器故未实测 |

## 6. 下一步

1. **3D 页加「打印」页签**：显示检测结果（可用/未装 + 安装链接）、Blender 演示 STL 按钮、STL 列表、切片按钮与进度、gcode 下载 + 耗材/时长。
2. **装一个真实切片器**（OrcaSlicer 或 PrusaSlicer）后跑一次真切片，验证 gcode 估算解析。
3. SolidWorks COM 导出在装了 SW 的机器上验证（当前只能验证「明确缺失原因」）。
4. 可选：接 OctoPrint / Moonraker / Klipper 只读查询打印机状态（**不做**上传打印任务，避免安全风险）。

## 7. UI（建模页「3D 打印」面板）

位置：`#/3d` 页面底部 `<PrintPanel />`（`src/web/components/PrintPanel.tsx` + `studio3d.css` 的 `.print-*`）。

包含四块：
1. **环境**：切片器 6 家逐条显示（绿点=可用 / 「去安装」链接 + 截断的中文原因）；CAD 两家 + CAD 导出输入框与按钮；
2. **第一步得到 STL**：「用 Blender 生成演示 STL」按钮（20mm 立方体自检）+ STL 文件列表（点击选中作为切片输入）；
3. **第二步切片**：切片器下拉（未装会标「（未装）」）+ 层高档位下拉 + 「开始切片」；
   成功显示「切片成功 + 下载 gcode + 耗材/时长/层数」，失败显示红框中文原因 + 安装地址；
   没有可用切片器时额外显示「手动指定切片器路径」输入框（调 `PUT /api/print/slicer-path`）；
4. **已生成的 gcode 列表** + 产物目录。

实测（headless Edge，本机无切片器）：面板渲染 6 家切片器与 2 家 CAD、`切片器 0/6 可用`、`Blender ready 4.2.23`；
点「生成演示 STL」→ 出现 `demo-cube-*.stl · 684B`；点「开始切片」→ 红框
「未检测到 OrcaSlicer：可从 … 安装，或在设置里指定 OrcaSlicer 的可执行文件路径」。
截图：`progress/pages/print-panel.png`。