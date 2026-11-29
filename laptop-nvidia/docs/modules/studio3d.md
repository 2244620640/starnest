# 3D 建模渲染工作室（Studio3D · Blender 无头渲染）

> owner：`studio3d` 模块。独占文件：`src/server/routes/three.ts`、`src/server/services/blender.ts`、`src/web/pages/Studio3D.tsx`、`src/web/styles/studio3d.css`。
> 本机**未安装 Blender**，所以设计原则是：**没有 Blender 也能完整跑通「构思 → 脚本 → 渲染 → 归档」演示流程**，所有演示产物都明确标注「演示模式」。

---

## 1. 5 分钟接手

| 想做什么 | 看哪里 |
| --- | --- |
| 改接口 / 状态缓存 / 演示兜底 | `src/server/routes/three.ts` |
| 改 Blender 探测 / 无头执行 / 默认模板 | `src/server/services/blender.ts` |
| 改页面布局 / 交互 | `src/web/pages/Studio3D.tsx` + `src/web/styles/studio3d.css` |
| 看渲染任务数据 | SQLite 表 `media_jobs`（`kind='mesh'`），产物在 `data/media/renders/` |
| 看用户保存的脚本 | `data/scripts/*.py`（执行用的临时脚本在 `data/scripts/_run/`，跑完即删） |

页面路由是 **`#/3d`**（`src/web/lib/router.ts` 的 `studio3d`）。入口文件由 `src/server/index.ts` 注册为 `threeRoutes`。

### 本地验证命令

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'

# 1) 类型检查（允许忽略其它 owner 正在改的文件的报错）
& $node node_modules/typescript/bin/tsc --noEmit

# 2) 前端构建
& $node node_modules/vite/bin/vite.js build

# 3) 后端（默认 57301，勿占用已有服务；若已在跑直接请求即可）
Invoke-RestMethod http://127.0.0.1:57301/api/3d/status
```

### 用 curl 跑一遍核心链路（Windows）

```powershell
curl.exe -s http://127.0.0.1:57301/api/3d/status
curl.exe -s http://127.0.0.1:57301/api/3d/template

# 生成脚本（mock 演示引擎，返回含 ```python 代码块的脚本）
curl.exe -s -X POST http://127.0.0.1:57301/api/3d/script `
  -H "Content-Type: application/json" `
  --data-binary "{\"prompt\":\"蓝色玻璃星环\",\"providerId\":\"mock\",\"model\":\"nest-pro\"}"

# 渲染（无 Blender 时返回演示 SVG；outputUrl 应返回 200）
curl.exe -s -X POST http://127.0.0.1:57301/api/3d/render `
  -H "Content-Type: application/json" `
  --data-binary "{\"prompt\":\"蓝色玻璃星环\",\"engine\":\"EEVEE\",\"resolution\":[1024,1024],\"samples\":32}"
```

> PowerShell 里 `curl` 是 `Invoke-WebRequest` 别名，请用 `curl.exe`；JSON 引号建议用 `--data-binary "@file.json"` 方式避免转义问题。

---

## 2. 架构：脚本生成 → 渲染 → 入库

```
┌────────────── 前端 Studio3D.tsx ──────────────┐
│ 状态条（/api/3d/status）                        │
│ 构思：prompt + 风格预设 + ModelPicker(chat)     │
│   └─ POST /api/3d/script ─────────────┐        │
│ 脚本编辑器（可手改，含 {{OUTPUT}}）     │        │
│ 参数：EEVEE/CYCLES、分辨率、采样        │        │
│   └─ POST /api/3d/render ─────────────┼──┐     │
│ 结果 stage / 日志 / 历史（/api/3d/jobs）│  │     │
└───────────────────────────────────────┘  │     │
                                           ▼     ▼
                         ┌──────────────────────────────────┐
                         │ routes/three.ts                  │
                         │ 1. 选厂商/模型（设置默认 doc 模型）│
                         │ 2. complete() 生成 → 提取 ```python │
                         │ 3. 校验 {{OUTPUT}} / 渲染语句      │
                         │ 4. prepareScript 注入 NEST_* 参数  │
                         └──────────────┬───────────────────┘
                                        │
                     ┌──────────────────┴──────────────────┐
                     │ 有 Blender：runBlenderScript        │
                     │  blender -b --python-exit-code 1    │
                     │    --python data/scripts/_run/x.py  │
                     │  → data/media/renders/<job>.png     │
                     │ 无 Blender：writePlaceholderImage   │
                     │  → data/media/renders/rnd_*.svg     │
                     └──────────────────┬──────────────────┘
                                        ▼
                   media_jobs（kind='mesh'，params 里存 script/log）
                   GET /api/3d/jobs（瘦身列表）+ /jobs/:id（完整详情）
                   activities 记一条 mesh 动态；成功后自请求 /api/dorm/progress
```

### 关键数据结构

任务记录复用 `src/server/services/mediaJobs.ts`（表 `media_jobs`）：

- `kind: 'mesh'`，`providerId` / `model`：真实渲染为 `blender/bpy`，演示为 `mock/nest-mesh`（或前端所选模型）。
- `params.engine / resolution / samples / demo`：渲染参数。
- `params.script`：**最终注入参数后的完整 bpy 脚本**（历史回看时恢复编辑器）。
- `params.log`：运行日志（截断 5000 字符，历史回看时可展开）。
- `params.tookMs`：耗时。
- `outputs[0].url`：`/media/renders/<file>`，mime 为 `image/png`（真实）或 `image/svg+xml`（演示）。
- 列表接口会剔除 `params.script` / `params.log` 并返回 `hasScript` / `hasLog` / `demo`，避免一次拉几十份脚本；点击历史再请求 `/api/3d/jobs/:id`。

### 脚本参数注入规则（`prepareScript`）

1. 每个脚本头部注入 Python 变量：`NEST_ENGINE`、`NEST_RESOLUTION_X/Y`、`NEST_SAMPLES`、`NEST_EEVEE_ENGINE`（自动选择 `BLENDER_EEVEE_NEXT` / `BLENDER_EEVEE`）。
2. 如果脚本已经读取 `NEST_*`（内置模板就是），**不再改写正文**，避免破坏模板里的 CYCLES 分支。
3. 外部 / AI 脚本里常见的写死参数会被文本改写：`render.resolution_x/y`、`eevee.taa_render_samples`、`cycles.samples`、`render.engine = 'BLENDER_EEVEE…'`。
4. 脚本缺少 `{{OUTPUT}}` 或没有 `bpy.ops.render.render` 时，追加「兜底渲染」收尾（设置引擎/分辨率/采样 → 检查相机 → 写 `{{OUTPUT}}` → 渲染）。
5. `runBlenderScript` 只负责把 `{{OUTPUT}}` 替换成真实路径（以及 `{{OUTPUT_DIR}}`），并清理临时脚本。

### 2.1 内置风格模板库（4 套 + 安全哨兵替换）

`services/blender.ts` 里维护一个 `SCRIPT_TEMPLATE_BASE`（完整、经过验证的 bpy 场景：星环 + 卫星 + 相机 TRACK_TO + 三点布光 + 世界背景 + 渲染收尾），所有风格差异位都写成 **`__NEST_TPL_*__` 哨兵**：

- `__NEST_TPL_STYLE_ID__` / `__NEST_TPL_STYLE_NAME__` / `__NEST_TPL_STYLE_BLURB__`（模板头注释 + `print("NEST_TEMPLATE", ...)`）
- 材质：`CORE_COLOR / CORE_METALLIC / CORE_ROUGHNESS`、`GROUND_*`、`SAT_HUE / SAT_METALLIC / SAT_ROUGHNESS / SAT_EMISSION / SAT_COUNT / SAT_RADIUS`
- 几何/相机：`TORUS_MAJOR / TORUS_MINOR / CAMERA_LENS`
- 灯光/世界：`KEY_ENERGY / FILL_ENERGY / FILL_COLOR / RIM_ENERGY / RIM_COLOR / WORLD_COLOR / WORLD_STRENGTH`

`fillTemplateSentinels(base, values, templateId)` 的安全策略：

1. 只替换已知哨兵；某个哨兵在基底里不存在 → 直接抛错（防止改坏基底后静默生成半成品）。
2. 替换值不能为空；替换用 `split(token).join(value)` 而不是 `String.replace`，避免值里的 `$&` / `$1` 被当成替换模式。
3. 替换后再次全局匹配 `__NEST_TPL_[A-Z0-9_]+__`，**任何残留哨兵都会抛错**。
4. 生成后再校验必须含 `{{OUTPUT}}` 与 `NEST_ENGINE`；启动时构造 4 套模板，任何一套不合格会直接失败（fail fast，而不是把坏模板交给 Blender）。

4 套模板（`SCRIPT_TEMPLATES`，id/中文名与前端风格预设一一对应）：

| id | 名称 | 差异要点 |
| --- | --- | --- |
| `product` | 产品渲染 | 128/32 环面、蓝色金属 0.95/0.16、深色世界、冷白主光 + 青补光 + 粉轮廓光，默认模板 |
| `clay` | 黏土风格 | 72/20 环面、粉彩哑光（metallic=0 / roughness≈0.82）、亮暖世界、低能量柔光、无自发光 |
| `neon` | 霓虹夜景 | 9 颗高自发光卫星（3.2）、青环 + 湿润低粗糙地面、蓝/品红轮廓光、暗世界 |
| `lowpoly` | 低多边形 | 18/6 环面、扁平绿/橙色块、沙色背景、70mm 等距感相机、低面数 |

`getScriptTemplate(idOrName)` 依次按 **id → 中文名 → 关键词包含** 解析，未知值回落 `product`；因此旧前端只传 `style='黏土风格'` 也能命中。`GET /api/3d/templates` 返回 4 套全文；前端在**脚本未手改**时切换风格自动套用，手改后切换风格不会覆盖（按钮「用内置模板」可强制重置为当前风格模板）。

### 2.2 GLB 导出（真实渲染附带）

- 模板末尾附加 GLB 导出收尾：`_glb_path = "{{GLB_OUTPUT}}"`，非空时 `bpy.ops.export_scene.gltf(filepath=_glb_path, export_format="GLB")`，打印 `NEST_GLB_DONE` / 失败打印 `NEST_GLB_FAILED`（**导出失败不影响 PNG 渲染**）。
- `runBlenderScript(script, outputName, timeoutMs, glbOutputName?)`：服务端把 `{{GLB_OUTPUT}}` 哨兵替换成 `data/media/renders/<jobId>.glb`（未开启时替换为空串，脚本自动跳过），执行后检查 GLB 文件存在且非空才返回 `glbOutputUrl`。
- 外部 / AI 脚本若没有 `{{GLB_OUTPUT}}`，`prepareScript` 会自动追加同样的导出收尾，因此「任何走 Blender 的真实渲染」都会尝试导出 GLB。
- 单个渲染和批量渲染任务都会：`outputs` 增加一条 GLB 产物（`kind:'mesh'`、`mime:'model/gltf-binary'`、`meta.format='glb'`、额外 `type:'model'`——`MediaOutput` 共享类型没有 `model` kind，故用 mesh+meta 兼容），`params.glbUrl` 持久化，响应体带 `glbUrl`。
- 前端结果区出现「含 GLB」chip、「模型预览」按钮（把 GLB 载入下方模型预览卡）和 GLB 下载按钮；`GET /api/3d/models` 也会把 `.glb` 扫进模型列表。

---

## 3. Blender 安装与配置

1. 下载：<https://www.blender.org/download/>（建议 4.2 LTS+；Windows 安装包约 300MB，无需登录）。
2. 安装后任选一种让星巢找到它：
   - **设置页填写**（推荐）：设置 → 创作引擎 → `Blender 可执行文件路径` 填 `C:\Program Files\Blender Foundation\Blender 4.x\blender.exe`（写入 `settings.blenderPath`）。
   - 加入系统 `PATH`（`resolveBlender` 会先 `where.exe blender`）。
   - 放进常见目录（`C:\Program Files\Blender Foundation`、`D:\Blender`、`G:\Blender` 等，自动扫描 `*/blender.exe`，新版本优先）。
3. 本页点「重新检测」→ `GET /api/3d/status?refresh=1`（服务端缓存 30s，`refresh=1` 强制重探）。
4. 验证：状态条出现「Blender x.x 已就绪」，随便跑一次渲染，产物是 PNG 而不是 SVG。

> 无头渲染命令：`blender -b --python-exit-code 1 --python <script>`。Python 异常会让进程非 0 退出，路由据此区分「脚本报错」和「没写文件」。

### 3.1 真机验收记录（2026-11-24，真实 Blender 4.2.23 LTS）

| 项 | 结果 |
| --- | --- |
| 安装包 | 便携版 `blender-4.2.23-windows-x64.zip`（365.4MB，download.blender.org 官方源，10.8s 下载） |
| 解压路径 | `G:\Blender\blender-4.2.23-windows-x64\blender.exe`（解压后约 886MB，zip 已清理；不进项目目录） |
| 版本 | `Blender 4.2.23 LTS`（`--version` 正常，仅有无害 TBBmalloc 警告） |
| 设置 | `PATCH /api/settings { blenderPath }` 成功；`GET /api/3d/status` → `state=ready`、`version=4.2.23`、`source=settings`、`configuredPath` 正确回显 |
| 单个真实渲染 | `POST /api/3d/render` EEVEE / 1280×1280 / 32 采样 → `demo=false`、`status=succeeded`、**tookMs=14709（14.7s）**、输出 `data/media/renders/j_07a6e4dcf2b346e5.png`（1,863,229 bytes，`image/png`，1280×1280）；日志含 `NEST_TEMPLATE product`、`NEST_RENDER_START BLENDER_EEVEE_NEXT 1280 1280 32`、`NEST_RENDER_DONE` |
| 批量 2 条 | `POST /api/3d/render/batch` EEVEE / 1280² / 32 采样 ×2 → 顺序执行，2/2 `succeeded`，单条 tookMs **4455 / 3872**，整批墙钟 **14.5s**；产物均为 `image/png`（1.86MB） |
| GLB 导出（Round 9） | 同一模板真实渲染 EEVEE / 1280² / 32 → **tookMs=5412**、PNG + **GLB 1,057,124 bytes**（`magic='glTF'`、`content-type: model/gltf-binary`）；`outputs[]` 两条（PNG + GLB `kind:'mesh'/type:'model'`），响应 `glbUrl` 可访问 200；前端「模型预览」载入 canvas 1240×418 |
| GPU | `nvidia-smi` 不可用（无 NVIDIA GPU），EEVEE 仍成功无头出图；CYCLES 回退未触发 |
| 保留产物 | `data/media/renders/j_07a6e4dcf2b346e5.png`（单张）、`j_bf3bbb42d8a44e55.png`（批量第 1 张）；多余第 2 张及其任务记录已清理；本模块 DB 保留 2 条真实渲染任务（另有一条其他 owner 的「冒烟测试渲染」真实任务与产物，非本模块清理范围） |
| 截图 | `progress/pages/studio3d-real.png`（状态条 Blender 4.2.23 + 真实 PNG 结果）、`progress/pages/studio3d-real-batch.png`（批量 2/2 真实渲染） |

> 结论：Blender 检测 → bpy 脚本 → 无头 EEVEE 出图 → 任务归档 → 批量队列全链路在真机跑通；后续 GLB 导出、CYCLES 耗时基线可在此环境继续验证。

---

## 4. API 一览

所有接口前缀 `/api/3d`，错误统一 `{ error: '中文说明' }`。

| 方法 | 路径 | 请求 | 返回 / 说明 |
| --- | --- | --- | --- |
| GET | `/status` | `?refresh=1` 可强制刷新 | `{ installed, state, source, minSupportedVersion, canExportGlb, path, version, message, gpu, gpuHint, defaultModel, configuredPath, downloadUrl, checkedAt, cached, ageMs }`；结果缓存 30s（缓存键含 configuredPath，改设置后立即失效；`refresh=1` 强制重探）。`state` = `ready / not-installed / path-unrecognized / launch-failed / version-too-old`；`installed` 语义是「可用于真实渲染」（仅 `ready` 为 true）；`canExportGlb` = ready 且 Blender >= 3.0。`gpu` 来自 `nvidia-smi`（失败为 null，仅提示，不影响流程）。 |
| GET | `/templates` | — | `{ templates: [{ id, name, description, script }], defaultId }`：4 套内置风格模板（`product` / `clay` / `neon` / `lowpoly`），脚本全文可直接套用；`defaultId='product'`。 |
| GET | `/models` | — | `{ models: [{ name, url, ext, size, updatedAt }] }`：扫描 `data/media/renders` 下的 `.glb/.gltf/.obj`（最多 20 个，按修改时间倒序），供 three.js 预览。 |
| GET | `/template` | `?style=clay`（也接受 `styleId`） | `{ template, id, name }`：按 id / 中文名取单套模板；无参数返回产品渲染，**兼容旧前端**。 |
| POST | `/script` | `{ prompt, style?, styleId?, providerId?, model? }` | `{ script, source, note, raw, demo, fallback?, providerId?, modelId?, style?, templateId?, error? }`。mock → 按 `styleId`（或旧 `style` 中文名）返回对应风格模板并注明「演示模式」；模型失败 / 脚本没有 `{{OUTPUT}}` → 回落当前风格模板 + `note` 说明。`script` 为可直接执行的代码，`raw` 为带 ```python 围栏的完整回复。 |
| POST | `/render` | `{ prompt, script?, engine?: 'EEVEE'\|'CYCLES', resolution?: [x,y], samples?: 8..512, providerId?, model?, templateId?, rerunOf? }` | `Render3DResult + { demo, note, tookMs, engine, resolution, samples, paramsNote, templateId, rerunOf, glbUrl? }`。真实渲染时若 GLB 导出成功，`outputs` 额外包含一条 GLB 产物（`kind:'mesh'`、`mime:'model/gltf-binary'`、`meta.format='glb'`、`type:'model'`），响应 `glbUrl` 指向 `/media/renders/<jobId>.glb`。`templateId` 会持久化到任务 params（未知值回落 `product`）；`rerunOf` 记录「用此脚本重跑」的来源任务 id。同步等待渲染（EEVEE 超时 5 分钟 / CYCLES 10 分钟）；失败返回 502 `{ error, log, job, jobId, script, note, diagnosis }`，其中 `diagnosis: [{ code, title, advice }]` 由 `diagnoseBlenderFailure()` 从日志映射（找不到 Blender / 权限 / GPU-OpenGL / Python 模块缺失 / Traceback / 引擎不可用 / 没出图 / 空文件 / 超时，最多 4 条）。 |
| POST | `/render/batch` | `{ items: [{ prompt, script?, engine?, resolution?, samples?, templateId?, providerId?, model? }] }`（1–8 条） | `{ batchId, demo, jobs: [{ jobId, prompt, status:'queued', demo }], note }`：**顺序执行**（模块级串行队列，避免多个 Blender 抢 CPU），立即返回 queued 任务；演示模式逐个出 SVG，有 Blender 时逐个真实渲染。用 `GET /api/3d/jobs?ids=` 轮询。 |
| POST | `/render/batch/:batchId/cancel` | — | `{ ok, batchId, canceled }`：取消该批次仍处于 `queued` 的任务；正在渲染的那条会继续完成。 |
| GET | `/batches` | — | `{ batches: [{ batchId, demo, createdAt, canceled, jobs: [{ jobId, prompt, status, outputUrl?, error? }] }] }`：**内存保留最近 10 批 + TTL 2 小时**（读写时清理过期记录，服务重启清空），状态实时从任务表读取，供前端「最近批次」查看/取消。 |
| DELETE | `/batches/:batchId` | — | `{ ok, batchId, removed }`：手动删除一条批次历史（只删内存记录，`media_jobs` 任务保留）；batchId 不合法返回 400，不存在返回 404。 |
| GET | `/jobs` | `?limit=1..60` 或 `?ids=id1,id2,...` | 最近 `kind='mesh'` 任务（瘦身列表，含 `hasScript/hasLog/demo`）。`ids` 模式按请求顺序返回、忽略不存在的 id，供批量队列轮询。 |
| GET | `/jobs/:id` | — | 单条任务完整详情（含 `params.script` / `params.log`）。 |
| POST | `/script/save` | `{ name?, script, prompt? }` | 保存到 `data/scripts/<safeName>.py`，同名自动加序号不覆盖；返回 `{ ok, name, size, updatedAt, hasOutputPlaceholder }`。 |
| GET | `/scripts` | — | `[{ name, size, updatedAt }]`，按修改时间倒序，最多 50 个（读取 `PATHS.scripts`，不含 `_run/` 临时目录）。 |
| GET | `/scripts/:name` | — | `{ name, script, size, updatedAt }`，经 `safeName + resolveInside` 防路径穿越。 |

### 状态返回示例

```json
{
  "installed": false,
  "message": "未检测到 Blender。安装后可在「设置 → 创作引擎」里指定 blender.exe 路径；未安装时仍可用演示模式跑通整条流程。",
  "gpu": null,
  "gpuHint": "未检测到 NVIDIA GPU（nvidia-smi 不可用）。EEVEE 无头渲染依赖显卡/OpenGL 驱动，可能失败；建议优先使用 CYCLES（CPU）并适当降低分辨率与采样。",
  "defaultModel": { "providerId": "p_xxx", "providerName": "星巢演示引擎", "modelId": "nest-pro", "modelLabel": "Nest Pro · 长文本推理", "kind": "mock", "demo": true },
  "downloadUrl": "https://www.blender.org/download/",
  "cached": false,
  "ageMs": 0
}
```

---

## 5. 演示模式（本机默认状态）

**触发条件**：`checkBlender().state !== 'ready'`，即未安装 / 设置了不存在路径 / 启动失败 / 版本过低（<3.0）都走演示模式。这是当前本机的真实状态，不是异常。

| 环节 | 演示行为 |
| --- | --- |
| 生成脚本 | `provider.kind === 'mock'` 时**不调用模型**，按 `styleId`（或 `style` 中文名）返回对应风格的 `SCRIPT_TEMPLATES` 模板，`note` 带「演示模式」与模板名。 |
| 渲染 | 不执行 Blender，调用 `writePlaceholderImage(prompt, w, h, seed, 'mesh')` 生成 SVG 预览图到 `data/media/renders/`，任务 `status='succeeded'`、`params.demo=true`、`outputs[0].meta.demo=true`，`note`/日志明确说明「不是真实 3D 渲染」。 |
| 界面 | 顶部状态条 chip「Blender 未安装 · 演示模式」+ 引导卡片（下载地址、设置路径、重新检测）；结果区黄色「演示模式」提示。 |
| 历史 | 演示任务同样进历史，带「演示」徽章；点击可回看提示词 / 脚本 / 参数 / 预览图。 |

> 演示产物 URL 与真实渲染一致（`/media/renders/...`），因此**前端不需要分支逻辑**；安装 Blender 后立即切换为真实 PNG。

---

## 6. 已实现的前端能力（Studio3D.tsx）

- 顶部状态条：Blender chip（按检测状态：已就绪 / 演示模式 / 路径未识别 / 启动失败 / 版本过低）/ 版本 / 路径、GPU chip、默认脚本模型、`去设置`（`navigate('/settings')`）、`重新检测`（`refresh=1` 强制重探；状态提示里会显示缓存了多少秒前的检测结果）。
- 未就绪引导卡片：按检测状态分支（未安装 / 路径未识别 / 启动失败 / 版本过低）显示不同 1/2/3 步骤与文案；**QA-3DH-01 后整卡压缩到 ≤200px**（实测 196px），「安装后如何验证（4 步）」checklist 默认收起为一行标题，点击展开；操作区含下载页、去设置、重新检测。
- 状态细条：路径 `.s3d-path` 省略（max-width + ellipsis + title），刷新/历史按钮均有 title 提示；**QA-3DH-17**：状态请求 8s 超时 + 自动重试 1 次；失败时显示「状态检测失败」说明条 +「重试检测」按钮；命中 30s 缓存时显示「缓存 · Ns 前」；Blender ready 且 `canExportGlb` 时显示「GLB 导出可用」。
- GLB 结果：真实渲染返回 `glbUrl` 时结果显示「含 GLB」chip，并提供「模型预览」（把 GLB 载入下方模型预览卡并滚动过去）、GLB 下载按钮；历史回看时从 `outputs` 里识别 `mime: model/gltf-binary` / `meta.format='glb'` / `type='model'` 恢复 GLB。
- 模型预览（GLB / GLTF / OBJ）：自动扫描 `data/media/renders` 并自动选中第一个，也可上传本地文件（blob URL，仅浏览器预览不上传）；three.js **按需动态 import**（three/GLTFLoader/OBJLoader/OrbitControls 独立 chunk，不进首屏包），支持拖拽旋转 / 滚轮缩放 / 右键平移 / 重置视角；加载或 WebGL 失败时显示错误遮罩 +「下载查看」兜底。**QA-3DH-21**：loader 选择优先用模型条目记录的 `ext`（上传时保留原文件名后缀），不再从 `blob:` URL 猜扩展名；`ext` 变化会重建预览 effect。
- 批量渲染：脚本与渲染卡「批量」→ Modal 每行一个 prompt（最多 8 条）→ `POST /api/3d/render/batch` 入队 → `GET /api/3d/jobs?ids=` 每 1.5s 轮询队列列表（缩略图/状态/错误）→ 全部完成 toast + 「全部完成」按钮；可「取消后续」；每行可勾选，选中后「作为参考图」（1 张直接跳 `/image?ref=`，多张复制全部 URL 并打开第一张）；Modal 下方「最近批次（内存 10 批 + 2h TTL）」列表，可查看历史批次、取消仍在跑的批次、或手动删除单条历史记录。
- 历史支持「批量选择」：进入选择模式后勾选有结果的任务，一键作为参考图（同上单/多张策略）；每行新增「复制脚本」（读取 `params.script` 写剪贴板）与「下载渲染」（直接下载 outputs[0]）。
- 左侧构思：prompt textarea、风格预设 segmented（产品渲染 / 黏土风格 / 霓虹夜景 / 低多边形）**与内置模板绑定**、模板条展示当前模板名与描述、`ModelPicker capability="chat"`、生成脚本 / 用内置模板（套用当前风格模板）/ 脚本库。
- 模板自动套用规则：脚本**未手改**时，切换风格会自动把对应内置模板写入编辑器；一旦生成/手改/载入历史脚本，切换风格只影响提示词与下次生成，不覆盖当前脚本（头部 chip 显示「脚本已手改」，风格提示会说明）；点「用内置模板」可强制重置为当前风格模板。
- 右侧脚本与渲染：`textarea.code-editor`（可手改）、模板/手改 chip、`{{OUTPUT}}` 检查 chip、复制、引擎 / 分辨率（1024² / 1280² / 1920²）/ 采样（8–512）、开始渲染（带秒级计时）、保存脚本。
- 结果区：`stage` 展示图片（最大 62vh）、状态 / 引擎 / 分辨率 / 采样 / 耗时 chips、演示说明、失败错误 + **结构化诊断**（`diagnosis` 中文「可能原因与建议」，无诊断时回落 4 条通用建议）+ `重试渲染`、可折叠 `terminal-out` 运行日志；结果存在时提供「打开原图」与「**作为参考图**」（跳 `#/image?ref=<outputUrl>`）。
- 历史：行式任务列表（缩略图 + prompt + 相对时间 + 状态 + 演示/含脚本徽章）；点击整行回看（恢复 prompt / 脚本 / 参数 / 结果 / 日志）；每行右侧「**重跑脚本**」按钮用该任务 `params.script` + 引擎/分辨率/采样直接再渲染（`rerunOf` 记录来源任务，非阻塞、有 loading）。
- 弹窗：保存脚本（名称清理 + 自动序号）、脚本库（列表 / 载入 / 刷新）。
- 全部异步操作有 loading / disabled / toast；页面支持 `#/3d?job=<id>` 深链接回看某次任务。
- 样式：`src/web/styles/studio3d.css`（只用 app.css 的设计变量与基础类，含 1180px / 720px 响应式）。

### 宿舍日常联动

渲染成功（含演示）后，路由自己 `fetch http://127.0.0.1:<PORT>/api/dorm/progress`（`{kind:'mesh', amount:1}`）推进「渲染一次 3D」日常，失败忽略，避免 `routes/companion.ts` 反向依赖。自请求有 4s 超时；环境变量 `STARNEST_DISABLE_DORM_NOTIFY=1` 可关闭（自检脚本用）。

---

## 7. 已知限制 / 注意事项

1. **EEVEE 版本差异**：Blender 3.x 的引擎标识是 `BLENDER_EEVEE`，4.2+ 是 `BLENDER_EEVEE_NEXT`。模板用 `enum_items` 自动选择；自定义脚本请沿用这套判断。4.2+ 的 EEVEE Next 在无 GPU / 旧驱动的无头环境可能直接失败（日志里通常是 OpenGL/EGL 报错）。
2. **无 GPU 时耗时**：本机无 NVIDIA GPU，但真实 Blender 4.2.23 EEVEE 无头渲染实测成功：1280² / 32 采样单张约 **3.9–14.7s**（首帧含编译较慢，批量后续约 4s）。CYCLES 默认 `device='CPU'`，1920² + 256 采样可能十几分钟（尚未实测基线）；EEVEE 若在其它机器报 OpenGL/EGL 错误，请改用 CYCLES。路由超时：EEVEE 5 分钟 / CYCLES 10 分钟；超时错误会提示降分辨率/采样。当前请求**同步等待**，没有取消接口，前端只用计时器安抚。
3. **参数注入是文本级 best-effort**：AI 脚本若通过变量/函数动态设置引擎或分辨率，文本改写可能不生效（头部 `NEST_*` 变量仍然可用）。`paramsNote` 会告诉用户改写了多少处。
4. **状态缓存 30s**：改完设置里的 `blenderPath` 后，状态条最多滞后 30s（点「重新检测」传 `refresh=1` 可立即刷新）。
5. **GPU 探测只是提示**：`nvidia-smi` 不存在或失败时 `gpu=null`，不影响渲染；CYCLES 的 GPU 计算需要在 Blender 偏好里自行开启，当前模板固定 CPU。
6. **演示预览不是 3D 渲染**：SVG 是按提示词哈希生成的抽象图，只用于验证链路；UI/任务记录已明确标注，不要把它当真实产物对外。
7. **未做 GLB/贴图导入**：`three` 依赖已装但本页未引入（按约定先做 2D 预览），没有模型上传、场景资产库、多视角或动画。
8. **跨模块小问题**：`src/web/pages/Dashboard.tsx` 的快捷入口写的是 `/studio3d`，而真实路由是 `/3d`（会落到默认首页）。这属于核心壳 owner 的文件，本模块未改，已在交接时记录。
9. 本模块没有新增依赖；没有修改 `package.json` / `index.ts` / `db.ts` / `gateway.ts` / `shared/**`。
10. **`/image?ref=` 需要图像页消费**：本模块结果区「作为参考图」已把 `outputUrl` 编码进 `#/image?ref=...` 并完成跳转（CDP 实测 hash 正确），但 `src/web/pages/Image.tsx`（media owner）目前尚未读取该参数，所以参考图不会自动填入；需 media owner 补一段 `_props.params.get('ref')` 预填逻辑。
11. **模板库接口需重启后端生效**：57301 当前进程无 `--watch`；未重启时前端 `/api/3d/templates` 404 会回落到旧 `/api/3d/template`（只显示产品模板、不再自动切换 4 套），页面不会白屏。重启后 `GET /api/3d/templates` 生效。
12. **模板自动套用依赖「未手改」判定**：手改判定是编辑器 `onChange` 触发的本地状态，不从内容 diff 推断；如果用户把脚本改回与模板完全一致，仍会视为「已手改」（切风格不覆盖），需点「用内置模板」重置。这是有意为之，避免误覆盖用户编辑。
13. **批量队列是进程内队列**：批次串行执行（`batchChain`）+ 取消标记（`canceledBatches`）都在内存；服务重启后，已入队但未执行的 `queued` 任务不会自动续跑（会在库里一直 queued）。下一轮需加启动恢复（扫描 queued 任务重新入队）或把批次状态落库。
14. **批量取消只取消 queued**：正在渲染的那一条会继续跑完；响应里 `canceled` 是实际取消条数（并发测试中 6 条取消 5 条是正常现象）。
15. **历史/批量「作为参考图」多张时只打开第一张**：`/image?ref=` 仅支持单张参考图；多选时会把全部 URL 换行复制到剪贴板并打开第一张，等 Image 页支持多参考图后再升级。
16. **GLB/OBJ 预览依赖 WebGL**：无 GPU / 远程桌面的 headless 环境可能拿不到 WebGL context，此时会显示「预览失败」遮罩并保留「下载查看」；`.gltf` 若引用外部纹理/套件文件，需把资源一起放进 `data/media/renders`（本功能不做资源打包）。
17. **预览目前只扫渲染目录 + 本地临时文件**：`GET /api/3d/models` 只看 `data/media/renders`；上传走浏览器 blob URL 不落盘（刷新即失效）。Blender 模板尚未默认导出 GLB（下轮加 `bpy.ops.export_scene.gltf`）。
18. **批次历史是内存态**：`GET /api/3d/batches` 只保留最近 10 批 + **TTL 2 小时**（读写时自动清理），也可 `DELETE /api/3d/batches/:id` 手动删除；服务重启清空。任务本身仍在 `media_jobs` 里可回看。
19. **GLB 导出依赖 Blender 的 glTF 插件**：Blender 4.2 自带并默认启用；若用户环境禁用了插件或版本 <3.0，`NEST_GLB_FAILED` 只会写日志，**不影响 PNG 渲染**（`glbUrl` 缺失）。导出的是当前场景网格/相机/材质；程序化材质不会烘焙成贴图，外部贴图未打包时 GLB 可能缺纹理。
20. **GLB 预览画面偏暗**：模型预览没有环境贴图，金属度高的材质（模板 Metallic 0.95）在没有 environment map 时会接近黑色；下一步加 `RoomEnvironment/PMREM` 环境光照。当前用方向光 + 半球光保证能看清轮廓，模型旋转/缩放/重置均正常。

---

## 8. 下一步建议（按优先级）

1. **GLB 导出（已完成基础版）**：模板会自动导出 GLB 并随结果返回（见 §2.2 / §3.1）；下一步加模型预览环境光照（RoomEnvironment/PMREM）、贴图/材质烘焙选项、批量任务 GLB 打包下载。
2. **批量队列增强（基础版已落地）**：下一步加服务重启后的 `queued` 任务恢复、批次历史落库（当前内存 10 批）、并发上限可配（当前固定串行）、`GET /api/3d/batches` 分页；真实 Blender 下的批次耗时/超时策略需装机回归。
3. **多视角渲染**：一次任务渲染 4 个相机角度（或旋转相机 90°×4），产出 `outputs[]` 多张图，前端用 `Tabs`/缩略图切换；`params.views` 记录角度。
4. **动画渲染**：`scene.frame_start/end` + `image_settings.file_format='FFMPEG'` 输出 mp4（或 PNG 序列 + `fflate` 打包），任务 `kind='video'` 或 mesh 内 `outputs[].kind='video'`，前端 `<video>` 预览。
5. **真实 Blender 回归**：EEVEE 已在 Blender 4.2.23 真机完成（1280²/32 采样 4–15s，见 §3.1）；下一步补 CYCLES（CPU）耗时基线、1920² 分辨率基线，并把数据写回本文档。
6. **失败诊断增强**：从日志提取常见错误（缺相机、引擎不可用、输出路径无权限）映射成结构化 `hint` 字段，前端直接展示对应建议。
7. **设置页联动**：设置页（settings owner）增加「检测 Blender」按钮，调用 `/api/3d/status?refresh=1`；当前只能在本页检测。
8. **图像页消费 `/image?ref=`**：media owner 在 Image.tsx 读取 `ref` 参数并预填参考图（本模块已完成跳转与 URL 编码）。
9. **脚本库增强**：重命名 / 删除 / 预览语法高亮（可用轻量 `<pre>` + 现有 token 样式，不引依赖）。

---

## 9. 自主优化轮次记录（2026-11-23）

> 每轮固定验证：`tsc --noEmit` → `vite build` → `node scripts/verify-ui.mjs --only=studio3d` → 3D 接口断言 → 截图 `progress/pages/studio3d.png`（Edge+CDP，可用 `node scripts/capture-screenshots.mjs --only=studio3d`）。
> 注意：**57301 后端进程是普通 `tsx` 启动、没有 --watch**，改 `three.ts` / `blender.ts` 后需重启才会在 57301 生效；
> 服务端逻辑用 `.tmp` 下临时脚本（单元断言 / 临时 Fastify 随机端口）验证，前端改动用 `vite build` 后立即生效。
> `.tmp/*` 均为一次性验收脚本，收尾删除，不进仓库。

### Round 0 — 视觉重做基线（已完成）
- 页面按 v2「Studio」设计系统重排：状态细条 → Blender 引导卡（1/2/3 细线步骤）→ 构思/脚本双栏 → 结果卡（surface-2 舞台 + 折叠日志）→ 行式历史卡。
- `tsc --noEmit` 通过、`vite build` 成功；浅色/深色（`PATCH /api/settings` midnight→aurora）截图自检通过。
- 历史记录：端到端临时 Fastify 自检 21/21、57301 curl 实测 7/7；测试任务/activities/SVG 已清理。

### Round 1 — 结果/历史「有内容」态 DOM 验收（已完成）
- 改动：无源码改动，仅一次性验收脚本 `.tmp/verify-studio3d.mjs`（跑完即弃）。
- 手段：真实 `POST /api/3d/render`（mock 演示引擎，EEVEE / 1024² / 32 采样）产出一条任务 → CDP 深链 `#/3d?job=<id>` 做 DOM 断言 → `DELETE /api/media/jobs/:id` 清理。
- 结果：**32/32 通过**。覆盖：
  - 空态：无启动错误、状态细条（含「演示模式」）、引导卡 1/2/3、舞台空态、历史空态、5 张卡片、风格 segmented 4 项且「产品渲染」选中；
  - 演示渲染：200 / `status=succeeded` / `demo=true` / SVG `outputUrl` 可访问 200；
  - 详情接口：`params.script` 含 `NEST_*` 与 `{{OUTPUT}}`、`params.log`/`demo` 存在、`outputs[0].url` 一致；
  - 有内容态：舞台 `<img>` naturalWidth=1024、chips「已成功 / 演示渲染 / EEVEE / 1024×1024 / 32 采样 / job id」、历史 `.job-row` 含提示词与「演示」、prompt 与脚本回填、来源＝演示渲染脚本、点击「运行日志」后 `.terminal-out` 有内容。
- 清理：`DELETE` 返回 `{ok:true, removed:1}`，另删除 activities 2 条（渲染动态 + 删除系统日志）；`GET /api/3d/jobs` 恢复 `[]`，`data/media/renders` 无残留。
- 验证：`tsc --noEmit` 通过、`vite build` 通过、`verify-ui --only=studio3d` 通过（dom=1167 chars, card=5）。
- 结论：有内容态与空态结构均正确；宿舍日常 mesh 当日已完成，演示渲染不会推进/发奖。

### Round 2 — Blender 失败日志 → 中文建议（已完成）
- 改动：
  - `services/blender.ts`：新增 `BlenderFailureHint` + `FAILURE_HINT_RULES` + `diagnoseBlenderFailure(log, { error, timedOut })`。覆盖「找不到 Blender / 无执行权限 / GPU-OpenGL-Vulkan 环境不可用 / Python 模块缺失 / Python Traceback / 引擎不可用 / 没有写出渲染文件 / 渲染文件为空」+ 超时优先；去重、最多 4 条，未命中返回空数组（前端回落通用建议）。
  - `routes/three.ts`：渲染失败 502 响应新增 `diagnosis` 字段，`note` 在命中诊断时改为「已根据日志列出原因」；`Render3DResponse` 类型同步。
  - `Studio3D.tsx` + `studio3d.css`：错误块新增「可能原因与建议」，每条展示 `title + advice`；无 `diagnosis` 时保持原 4 条通用建议。
- 验证：
  - `tsc --noEmit` 通过、`vite build` 通过、`verify-ui --only=studio3d` 通过（dom=1167 chars, card=5）。
  - 单元断言（`.tmp/test-blender-hints.mjs`，`node --import tsx`）：**10/10 通过**，含超时优先、模块缺失同时命中 Traceback、去重≤4、未知日志不瞎猜。
  - 57301 API 断言 **14/14 通过**：status 字段 / `refresh=1` 强制重探（`cached=false`）/ 30s 内命中缓存（`cached=true, ageMs>=0`）/ template 占位符 / script(mock) 演示说明 / render 演示 200 + SVG 200 + 详情 script/log/demo / DELETE 清理。
- 结论：失败诊断链路服务端+前端就位；演示模式不会触发 502，真实失败路径需安装 Blender 后才能端到端复现（函数级已单测）。
- 遗留风险：`diagnosis` 只在「检测到 Blender 但渲染失败」时出现；Blender 启动失败当前仍按未安装走演示（Round 3 修正）。
- 下轮计划：Blender 检测分支（路径未识别 / 版本过低 / 启动失败）+ 状态缓存刷新行为。

### Round 3 — Blender 检测分支 + 缓存语义（已完成代码 / 待后端重启生效）
- 改动：
  - `services/blender.ts`：新增 `BlenderState`、`BlenderCheckResult`、`MIN_SUPPORTED_BLENDER='3.0'`、`classifyBlenderVersion()`、`blenderVersionWeight` 语义的 `versionWeightOf()`、`resolveBlenderDetailed()`；`checkBlender()` 现在区分 5 种状态：
    `ready`（正常）/ `not-installed`（未安装）/ `path-unrecognized`（设置里填的路径不存在，仍继续 PATH+常见目录扫描）/ `launch-failed`（找到文件但 `--version` 执行失败）/ `version-too-old`（<3.0，按「不可用于真实渲染」处理继续演示模式）。
    另外新增 `readableErrorText()`，丢弃 Windows 本地编码 stderr 乱码，避免把 `��Ϣ` 之类的乱码写进用户提示。
  - `routes/three.ts`：`ThreeStatus` 增加 `state` / `source` / `minSupportedVersion`，`buildStatus` 透传；缓存逻辑不变（30s TTL、键含 configuredPath、`refresh=1` 强制重探）。
  - `Studio3D.tsx`：旧后端没有 `state` 字段时按 installed / message / configuredPath 推断，保证后端未重启时页面照常工作；状态 chip 与引导卡按 4 种非 ready 状态分支；引导卡新增「重新检测」按钮；状态条 tooltip 显示缓存年龄。
- 验证：
  - `.tmp/verify-three-api.mjs`（fastify.inject，不监听端口、不产生任务）：**28/28 通过**。覆盖版本比较（2.93→too-old、3.0/3.6.5/4.2.1→ready、空→unknown）、`path-unrecognized`（填写不存在路径）、`launch-failed`（用 `where.exe` 冒充非 Blender 可执行文件，顺带验证提示无乱码）、恢复到 `not-installed`、`/status` 首次 cached=false → 30s 内 cached=true → `refresh=1` cached=false 且 checkedAt 前进、配置路径变化时缓存立即失效、template/script(mock)/400 校验、jobs 不产生测试任务、测试后 `settings.blenderPath` 已还原（当前为 absent）。
  - `tsc --noEmit`：**整仓 0 error（含本模块 4 个文件）**；`vite build`：成功；`verify-ui --only=studio3d`：通过（dom=1172 chars, card=5）。
  - `studio3d.css` 深色/token 审计：`#hex / rgba( / hsl( / gradient / backdrop-filter` **0 命中**。
  - 57301 运行中接口回归：status（含 refresh=1）、template、script(mock) 均符合预期；任务列表在并发验收期间曾出现 1 条其他 owner 的临时任务，复查时已为空，本模块测试数据 0 残留（jobs/renders/scripts/activities/blenderPath 均干净）。
- 结论：检测分支、缓存语义、前端分支文案与类型全部就位；**服务端改动需重启 57301 后才会生效**（当前进程 16:57 启动、无 --watch）。
- 遗留：
  1. **脚本模板库（候选 #3）未开始**：受收尾时间限制。设计已定：`blender.ts` 用 `buildBpyTemplate(styleId, prompt?)` 拆分 产品级/黏土/霓虹/低多边形 四套模板，保留共同 builder 与 `{{OUTPUT}}`；模板含 `# {{NEST_PROMPT}}` 哨兵行，服务端用「单行化 + 去 `#`/`{{` + 截断 200 字符」安全替换；`GET /api/3d/template?style=&prompt=` 返回 `{ template, style, styles }`；`POST /api/3d/script` 的 mock/回落分支按 style 选模板；前端风格切换在脚本未被手改时自动套用对应模板，手改后不覆盖并提示。
  2. **后端未重启**：`state/source/minSupportedVersion`、引导分支、错误诊断在 57301 上尚未生效，当前页面走旧字段回退逻辑；重启后应复测 status 状态分支与引导卡 DOM。
  3. **版本过低分支**只用 `classifyBlenderVersion` 单测（2.93→too-old），未在真实旧版 Blender 上跑；`path-unrecognized` 的前端引导卡也只在注入式 harness 中验证了后端状态，未在运行中后端做 DOM 断言。
  4. **真实 502 失败路径**（脚本报错/空文件/模块缺失）需安装 Blender 后复现；`diagnoseBlenderFailure` 已 10/10 单测，路由字段已类型化。
  5. 并发编辑期间 `package.json` 曾被另一个 owner 写成带 UTF-8 BOM，导致一次 `vite build` 因 PostCSS JSON 解析失败（非本模块文件）；对方修复后最终 build 通过，仅记录不追责。
- 下轮计划（建议优先级）：模板库 → 重启后复测状态分支 → 安装真实 Blender 做 EEVEE/CYCLES 回归。

### Round 4 — 模板库 + 历史重跑 + 参考图 + 安装验证清单（2026-11-24 00:0x，已完成代码 / 待后端重启生效）

- 改动（写作用域：`services/blender.ts`、`routes/three.ts`、`pages/Studio3D.tsx`、`styles/studio3d.css`、本文件）：
  - `blender.ts`：删除旧的单套 `DEFAULT_BPY_TEMPLATE` 字面量，改为 `SCRIPT_TEMPLATE_BASE` + `__NEST_TPL_*__` 哨兵 + `fillTemplateSentinels()` 安全替换 + `TEMPLATE_SPECS` 4 套风格（product/clay/neon/lowpoly）+ `SCRIPT_TEMPLATES` + `DEFAULT_TEMPLATE_ID` + `getScriptTemplate(idOrName)`（id→中文名→关键词，未知回落 product）。哨兵替换使用 split/join、空值/缺失/残留哨兵均抛错，生成后再校验 `{{OUTPUT}}` 与 `NEST_ENGINE`。
  - `three.ts`：新增 `GET /api/3d/templates`；`GET /api/3d/template` 支持 `?style=`/`?styleId=` 并回 `{ template, id, name }`；`POST /api/3d/script` 接受 `styleId`，mock/回落按风格选模板并在响应加 `templateId`；`POST /api/3d/render` 接受 `templateId`/`rerunOf`，持久化到任务 `params` 并在成功/失败/演示响应回显；默认脚本也改用 `getScriptTemplate(DEFAULT_TEMPLATE_ID)`。
  - `Studio3D.tsx`：`/templates` 加载失败自动回落旧 `/template`（旧后端不白屏）；`activeTemplate = 当前风格模板`；脚本未手改时切换风格自动套用、手改后不覆盖（chip「脚本已手改」+ 风格 hint 提示 + 「用内置模板」强制重置）；编辑器头显示当前模板 chip；`executeRender(payload, { rerunOf })` 抽出，历史行新增「重跑脚本」按钮（读取任务 `params.script/engine/resolution/samples/templateId` 并提交，记录 rerunOf）；结果区新增「作为参考图」→ `navigate('/image?ref=' + encodeURIComponent(outputUrl))`；未装 Blender 引导卡新增「安装后如何验证（4 步）」checklist；`loadJobDetail` 回显 templateId/rerunOf。
  - `studio3d.css`：新增引导 checklist、模板条/风格块、历史行操作区样式与 <780px 折行规则。
- 验证（真实输出）：
  - `.tmp/verify-3d-round2.ts`（临时 Fastify 随机端口 + 真实 HTTP）：**15/15 通过** —— 4 套模板齐全、每套含 `{{OUTPUT}}`/`NEST_*`、无 `__NEST_TPL_` 残留、四套配色/面数确实不同、模板含 `NEST_TEMPLATE` 标识、`/template?style=clay` 命中、mock `styleId=neon` 命中霓虹模板、旧中文 `style=黏土风格` 命中、render 回显并持久化 `templateId/rerunOf`、未知 templateId 回落 product、jobs `hasScript=true`。
  - CDP 交互探针（Edge + CDP，`.tmp/probe-rerun-ref.mjs`）：**8/8 通过** —— 模板 UI/checklist/历史可见、`重跑脚本` 按钮可用并真实创建 `rerunOf` 关联任务、重跑任务复用脚本/参数、点「作为参考图」后 hash=`#/image?ref=%2Fmedia%2Frenders%2F...`。
  - `tsc --noEmit` **整仓 0 error**；`vite build` 成功（80 modules，JS 690.35KB / CSS 131.13KB）。
  - 截图：`progress/pages/studio3d.png`（1600×1900，Edge+CDP 深链 `#/3d?job=<id>`），自查可见状态条/引导 checklist/4 风格+模板条/脚本模板头/演示渲染结果/「打开原图 + 作为参考图」/历史区；无白屏、无横向溢出。
  - 清理：本轮演示任务（原始 + 重跑）与 SVG、activities 已删除；`data/media/renders` 仅剩其他 owner 冒烟测试产物；`.tmp` 一次性脚本收尾删除。
- 结论：本轮 4 项前端能力 + 模板库后端全部落地并实测；模板库属服务端改动，**57301 需重启后 `/api/3d/templates` 才生效**，未重启期间前端走旧 `/template` 回退（只显示产品模板）。
- 遗留：
  1. `/image?ref=` 仅完成跳转，Image 页尚未消费（media owner 待接，见 §7.10）。
  2. 真实 Blender 仍未安装，4 套模板只在演示模式下验证了「生成/替换/前端套用」，真实渲染效果需装机回归。
  3. 批量渲染队列未开始（下一轮候选）。
- 下轮计划：批量渲染队列（`POST /api/3d/batch` + 前端队列 UI）→ GLB 预览 → 重启后复测模板库与状态分支。

### Round 5 — QA-3DH-01 引导卡压缩 + 批量渲染队列 + 批量参考图（2026-11-24 02:1x，已完成代码 / 待后端重启生效）

- 改动（写作用域：`routes/three.ts`、`pages/Studio3D.tsx`、`styles/studio3d.css`、本文件；`services/blender.ts` 本轮未改）：
  - **QA-3DH-01**：未装 Blender 引导卡整体收紧（padding 10/14、title 6px、step 文案 11.5px/1.55、actions/checklist 间距 6px），「安装后如何验证（4 步）」默认收起为一行标题（`aria-expanded` + 展开/收起），`s3d-page` gap 14→12。CDP 实测 **引导卡 196px（目标 ≤200）、舞台 stageTop 989px < 1000px 首屏可见**。
  - **批量渲染队列**：`POST /api/3d/render/batch`（items 1–8，逐条 prepareScript/建 queued 任务，模块级 `batchChain` 串行执行，演示模式逐条出 SVG、真实模式逐条调 Blender）；`POST /api/3d/render/batch/:batchId/cancel` 取消剩余 queued；`GET /api/3d/jobs?ids=` 按请求顺序轮询（忽略未知 id）。前端「批量」Modal：多行 prompt → 队列列表（缩略图/状态/错误）→ 1.5s 轮询 → 全部完成 toast + 汇总；「取消后续」；每条可勾选「作为参考图」。
  - **批量参考图**：批量结果与历史（新增「批量选择」模式）支持勾选；1 张直接 `#/image?ref=`，多张复制全部 URL 换行到剪贴板并打开第一张。
  - 状态条路径省略加 `min-width:0`/`flex`，历史/刷新/打开原图按钮补 title。
- 验证（真实输出）：
  - `.tmp/verify-3d-batch.ts`（临时 Fastify 随机端口 + 真实 HTTP）：**10/10 通过** —— batch 提交返回 batchId + 3 个 queued、`jobs?ids=` 保序且全部 succeeded、params.batchId/hasScript/详情脚本一致、产物 URL 200 SVG、未知 id 忽略、空 items/超 8 条 400、非法 batchId 400、取消接口 ok（**实测 6 条取消 5 条**，串行语义正确）。
  - `.tmp/verify-ui-round3.mjs`（Edge+CDP）：**9/9 通过** —— 引导卡 196px/checklist 默认收起且可展开/舞台首屏可见、批量 Modal 打开+填写+提交 3 条、队列 3/3 全成功、每条状态 chip、勾选后出现「作为参考图（1）」。
  - 截图：`progress/pages/studio3d.png`（1600×1000 收起后首屏）+ `progress/pages/studio3d-batch.png`（1600×1100 批量 Modal 3/3 完成 + 两条 toast）；均已读图自查。
  - `tsc --noEmit`：本模块 **0 error**（当轮全仓剩余 2 个错误位于 `src/server/services/house/engine.ts`，属 house-engine owner 正在改的文件，非本模块）；`vite build` **成功**（82 modules，JS 751.18KB / CSS 147.68KB）。
  - `verify-ui --only=studio3d`：**1/1 通过**（对未重启的 57301，批量 API 404 时页面仍正常渲染）。
  - 清理：CDP/API 验收共 6 条批量任务、SVG、批量 activities 已删除；`data/media/renders` 空、`mesh` 任务为空；`.tmp` 一次性脚本收尾删除。
- 结论：QA-3DH-01 修复达标；批量队列基础版（提交/轮询/取消/批量参考图）端到端可用；**服务端批量路由需重启 57301 后生效**（未重启时「批量」按钮点开会 404 并 toast 报错，不影响单张渲染）。
- 遗留：
  1. 批量队列为进程内状态：重启后 queued 任务不会自动续跑（见 §7.13）；取消只针对 queued（§7.14）。
  2. 多张参考图目前只打开第一张 + 复制其余 URL，等 Image 页支持多参考图（§7.15）。
  3. 真实 Blender 下的批量串行耗时/超时/失败继续策略未装机验证。
- 下轮计划：GLB 预览（模板输出 GLB + three.js 预览）→ 批量队列启动恢复/批次历史 → 重启后批量路由真实回归。

### Round 6 — QA-3DH-17 状态超时重试 + GLB/OBJ 预览 + 批次历史 + 历史行快捷操作（2026-11-24 03:0x，已完成代码 / 待后端重启生效）

- 改动（写作用域：`routes/three.ts`、`pages/Studio3D.tsx`、`styles/studio3d.css`、本文件；`services/blender.ts` 本轮未改）：
  - **QA-3DH-17**：`fetchJsonWithTimeout`（AbortController 8s）包裹 `/api/3d/status`，失败后延迟 0.5s **自动重试 1 次**；失败显示状态条红色说明「已自动重试一次」+「重试检测」按钮；成功命中服务端 30s 缓存时状态条显示「缓存 · Ns 前」。
  - **GLB/OBJ 预览**：后端 `GET /api/3d/models` 扫描 `data/media/renders` 的 `.glb/.gltf/.obj`；前端新增「模型预览」卡：自动选中首个模型 + 本地文件上传（blob URL）+ 下拉选择 + 重置视角 + 下载查看；three / GLTFLoader / OBJLoader / OrbitControls **全部动态 import**（构建产物拆成独立 chunk），OrbitControls 提供旋转/缩放/平移，相机按包围盒自适应；加载或 WebGL 失败显示错误遮罩 + 下载兜底。
  - **批次历史**：后端内存保留最近 10 批 `batchHistory` + `GET /api/3d/batches`（实时读任务状态）；`POST /batch/:id/cancel` 同步标记历史 `canceled`；前端批量 Modal 下方「最近批次」列表（时间/演示/成功数/完成数 + 查看 + 取消）。
  - **历史行快捷操作**：每行新增「复制脚本」（读 `params.script` 写剪贴板，带 loading/禁用）与「下载渲染」（直接下载 `outputs[0].url`，图标按钮 + aria-label/title）。
  - `studio3d.css`：状态失败条/缓存提示、模型预览舞台与遮罩、上传按钮、批次历史行、历史行图标按钮样式。
- 验证（真实输出）：
  - `.tmp/verify-3d-round4.ts`（临时 Fastify + 真实 HTTP）：**6/6 通过** —— `/models` 扫到 `.obj` 夹具且 URL 200、batch 提交后 `/batches` 返回 2 条 succeeded + 产物、canceled 标记、最多 10 批。
  - `.tmp/verify-ui-round4.mjs`（Edge+CDP）：**9/9 通过** —— 正常加载无卡检测；屏蔽 status 后出现错误说明+「重试检测」、**statusRequests=2（自动重试一次）**、解除屏蔽点重试恢复；`.obj` 自动预览出 canvas（1240×418）+ 旋转提示且无错误遮罩；历史行 aria-label 含「复制脚本/下载渲染」；批量 2 条全成 +「最近批次」出现。
  - 截图：`progress/pages/studio3d.png`（1600×2300，模型预览 + 历史快捷操作）+ `progress/pages/studio3d-batch.png`（1600×1250，批量队列 2/2 + 最近批次历史）；均已读图自查。
  - `tsc --noEmit` **0 error**；`vite build` **成功**（89 modules；three.module 704.69KB / GLTFLoader 45.63KB / OrbitControls 19.18KB / OBJLoader 8.89KB 均为独立按需 chunk，主包 768.36KB）。
  - 清理：4 条 ROUND4 演示任务/SVG/activities + OBJ 夹具已删除；`data/media/renders` 仅剩其他 owner 冒烟产物；`.tmp` 一次性脚本收尾删除。
- 结论：QA-3DH-17 修复完成（超时+重试+失败 UI 实测）；GLB/OBJ 预览、批次历史、历史行复制/下载全部落地并端到端验证；**新后端路由（/models、/batches）需重启 57301 后生效**，未重启时前端 `/models` 静默为空、`/batches` 静默为空，页面不报错。
- 遗留：
  1. Blender 模板尚未导出 GLB（详见 §8.1），当前预览对象需手动放入渲染目录或本地加载。
  2. `.gltf` 外部纹理/资源不打包；WebGL 不可用环境只能「下载查看」（§7.16）。
  3. 批次历史内存态 10 批（§7.18），重启清空。
- 下轮计划：模板导出 GLB（真实 Blender 回归时一起）→ 批量队列持久化/启动恢复 → 真实 Blender 渲染回归。

### Round 7 — QA-3DH-21 上传 OBJ 预览修复 + QA-3DH-22 窄屏引导卡 + 批次历史 TTL/DELETE（2026-11-24 04:0x，已完成代码 / 待后端重启生效）

- 改动（写作用域：`routes/three.ts`、`pages/Studio3D.tsx`、`styles/studio3d.css`、本文件）：
  - **QA-3DH-21（P2）**：预览 effect 不再从 `previewUrl` 猜扩展名（`blob:` URL 没有后缀会误用 GLTFLoader），改为 `(previewModel?.ext || extFromUrl)` 优先取模型条目里记录的扩展名；上传时从原文件名保留 `ext`；`previewModel?.ext` 加入 effect 依赖，避免切换本地/服务端模型时 loader 错配。未知格式给出明确中文错误并回退「下载查看」。
  - **QA-3DH-22（P3）**：≤1240px 时 3 步引导改为**并排 3 列 + 正文 2 行截断**（不再竖排撑高），≤640px 只留 3 个步骤标题；窄屏 checklist 默认收起。900px 实测引导卡从 300.5px 降到 **174px**，3 列各 258px，无横向溢出。
  - **批次历史清理**：`batchHistory` 增加 **TTL 2h**（`purgeBatchHistory()` 在写入与 `GET /api/3d/batches` 时清理过期记录），新增 `DELETE /api/3d/batches/:batchId`（只删内存记录，任务保留）；前端「最近批次」每行新增删除按钮（trash 图标 + aria-label），删除后自动刷新列表。
- 验证（真实输出）：
  - Edge+CDP（`.tmp/verify-ui-round5.mjs`）：**10/10 通过** —— 通过 `DOM.setFileInputFiles` 真实上传 `.obj`（原文件名 upload-preview.obj 保留），canvas 1240×418、无错误遮罩、拖拽提示出现（证明走 OBJLoader）；900px 引导卡 174px/3 列/checklist 收起/无溢出；深色 `documentElement.dataset.theme=midnight`；`DELETE /api/3d/batches/:id` 前后记录 1→0、非法 id 400。
  - 截图：`progress/pages/studio3d.png`（1600×2300 浅色，含**本地上传 OBJ 预览**成功）+ `progress/pages/studio3d-dark.png`（1600×1200 midnight，缓存提示可见）；已读图自查；深色截图后主题已恢复 `aurora`。
  - `tsc --noEmit`：本模块 **0 error**（当轮全仓唯一错误在 `src/web/pages/Gallery.tsx`，属 media owner 文件）；`vite build` **成功**。
  - 清理：ROUND5 演示任务/SVG/activities 已删除，上传夹具删除，`data/media/renders` 空、`mesh` 任务空，`.tmp` 一次性脚本收尾删除。
- 结论：QA-3DH-21 / QA-3DH-22 修复达标并实测；批次历史新增 TTL 与删除接口，不再堆积空批次；**新 DELETE 路由需重启 57301 后生效**，未重启时前端删除按钮会收到 404 并 toast（其余功能不受影响）。
- 遗留：
  1. `/api/3d/models`、`/api/3d/batches` 及本轮 DELETE 需后端重启后生效（当前 57301 仍是 Round5 进程）。
  2. 深色截图首屏未包含模型预览（在 1600×2300 浅色图里验证），深色回归仍以浅色同结构为准。
  3. Blender 模板尚未导出 GLB、批次历史仍为内存态（§7.18）。
- 下轮计划：模板导出 GLB + 真实 Blender 回归 → 批次历史落库/启动恢复 → `/image?ref=` 跨模块消费。

### Round 8 — 真实 Blender 真机验收（2026-11-24 05:4x-06:3x，已完成）

- 目标：本机安装真实 Blender 并跑通「检测 → 脚本 → EEVEE 渲染 → 归档 → 批量」全链路。
- 执行：
  1. 从 download.blender.org 下载便携版 `blender-4.2.23-windows-x64.zip`（365.4MB，10.8s）→ 解压到 `G:\Blender\blender-4.2.23-windows-x64\`（不进项目目录），`blender.exe --version` → `Blender 4.2.23 LTS`。
  2. `PATCH /api/settings { blenderPath }` → `GET /api/3d/status?refresh=1` → `state=ready / version=4.2.23 / source=settings`。
  3. `POST /api/3d/script`（mock 返回 product 模板）→ `POST /api/3d/render` EEVEE / 1280×1280 / 32 采样：**真实 PNG** `j_07a6e4dcf2b346e5.png`，`demo=false`、**14.7s**、1.86MB、日志 `BLENDER_EEVEE_NEXT` + `NEST_RENDER_DONE`。
  4. `POST /api/3d/render/batch` 2 条 EEVEE / 1280² / 32：**2/2 succeeded**，单条 4455ms / 3872ms，整批墙钟 14.5s，产物均 PNG；批量队列与历史查看在 UI 实测。
- 验证：CDP 深链 `#/3d?job=j_07a6…` → 状态条「Blender 4.2.23 已就绪」、结果 `<img>` naturalWidth=1280、chip「真实渲染」；批量 Modal「最近批次」查看 → 2/2 已成功（**5/5 CDP 断言通过**）。
- 截图：`progress/pages/studio3d-real.png`（1600×1800，状态条版本 + 真实渲染结果）、`progress/pages/studio3d-real-batch.png`（1600×1250，批量 2/2 真实渲染）。
- 清理：临时脚本删除；保留 2 张真实渲染 PNG（单张 + 批量第 1 张，对应两张成果图），多余第 2 张 PNG + 任务记录删除；Blender zip 删除、保留解压目录；`blenderPath` 设置保留（后续可直接真实渲染）。另有一条其他 owner 的「冒烟测试渲染」真实任务/产物，未动。
- 结论：**真实 Blender 链路验收通过**；EEVEE 在无 NVIDIA GPU 的本机也能无头出图，`gpuHint` 文案已按实测更新；CYCLES 基线、GLB 导出仍未验证。
- 遗留：CYCLES 真机耗时基线未测；Blender 模板尚未导出 GLB；批量历史仍是内存态；`/image?ref=` 仍待 media owner 消费。

### Round 9 — GLB 导出 + 结果区模型预览 + canExportGlb（2026-11-24 08:0x-09:2x，已完成代码 / 待后端重启生效）

- 改动（写作用域：`services/blender.ts`、`routes/three.ts`、`pages/Studio3D.tsx`、`docs/modules/studio3d.md`；CSS 无需改）：
  - `blender.ts`：模板末尾追加 GLB 导出块（`{{GLB_OUTPUT}}` 哨兵 + try/except，失败只打印 `NEST_GLB_FAILED` 不影响 PNG）；`runBlenderScript` 新增第 4 参 `glbOutputName`，替换哨兵（未开启替换空串跳过），返回 `glbOutputUrl/glbOutputFile`（文件存在且非空才算）。
  - `three.ts`：`prepareScript` 对没有 GLB 哨兵的外部脚本自动追加导出收尾；真实渲染与批量渲染都传 `<jobId>.glb`，`outputs` 增加 GLB 产物（`kind:'mesh'`、`mime:'model/gltf-binary'`、`meta.format='glb'`、`type:'model'`）并持久化 `params.glbUrl`，响应带 `glbUrl`；`GET /api/3d/status` 新增 `canExportGlb`（ready 且版本 >= 3.0）。
  - `Studio3D.tsx`：状态条显示「GLB 导出可用」；结果区「含 GLB」chip、「模型预览」按钮（载入下方预览卡并滚动）、GLB 下载；历史回看从 outputs/meta/type 恢复 `glbUrl`。
- 验证（真实 Blender 4.2.23，临时 Fastify 新代码 + 真实渲染）：
  - `/status?refresh=1` → `state=ready`、`version=4.2.23`、**`canExportGlb=true`**。
  - `POST /script`（product 模板）→ `POST /render` EEVEE 1280²/32 → 200/succeeded、**tookMs=5412（5.4s）**；`outputs` 两条：PNG（1.86MB）+ **GLB 1,057,124 bytes**（magic `glTF`、content-type `model/gltf-binary`、`kind=mesh/type=model`）；GLB URL 200。
  - CDP **4/4**：状态条 Blender 4.2.23 + GLB 导出可用、结果真实 PNG（1280）+「含 GLB」、点「模型预览」后 GLB 载入 canvas（1240×418，无错误遮罩）、预览下拉选中 `<jobId>.glb`。
  - 截图：`progress/pages/studio3d-glb.png`（1600×2300：真实渲染结果 + 含 GLB + 模型预览 GLB canvas + 状态条）。
  - `tsc --noEmit`：本模块 0 error（当轮全仓 1 个其他 owner 错误）；`vite build` 成功（GLTFLoader/three 仍为独立 chunk）。
  - 清理：临时脚本删除；保留 **1 个 GLB**（`j_d43dcf5e289946f3.glb`）及对应 PNG/截图，无多余 GLB；旧轮成果 PNG 保留。
- 结论：GLB 导出 + 结果区模型预览全链路真机跑通；**新后端（GLB 导出/canExportGlb）需重启 57301 生效**，未重启时前端状态条不显示「GLB 导出可用」、真实渲染不会带 GLB。
- 遗留：预览无环境贴图，金属材质偏暗（§7.20）；GLB 纹理/材质烘焙未做；批量任务也会导出 GLB，但暂无批量下载入口；CYCLES 基线未测。






