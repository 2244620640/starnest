# 设置中心（Settings）模块交接文档

> owner：settings 模块
> 独占文件：`src/web/pages/Settings.tsx`、`src/server/routes/providers.ts`、`src/web/styles/settings.css`、本文档
> 最后更新：2026-11-24 · 第 8 轮自动迭代（小屋历史默认折叠 details / QA-VIS-L4 卡片高度 / 回归与截图）

## 1. 一句话说明

设置页统一管理「模型与厂商、默认模型、创作引擎、外观称呼、桌宠宿舍、数据目录、授权致谢」，几乎所有改动都通过 `PATCH /api/settings`（AppProvider 的 `updateSettings`）或 `/api/providers*` 真正落库，刷新后仍生效。

页面入口：侧边栏「设置」→ `#/settings`。支持深链切分区：`#/settings?s=providers|defaults|engines|appearance|pet|data|about`（`SettingsPage({ params })` 里读取 `params.get('s')`）。

## 2. 页面分区（左侧 `.settings-nav` + 右侧 `.settings-content`）

| 分区 | 内容 | 持久化 |
| --- | --- | --- |
| 模型与厂商 | 顶部提示条（可用模型数、演示引擎说明、密钥厂商数、本地模型数）；**厂商搜索框（名称/模型/地址）+ 本地引擎 / 云端 API 分组折叠（折叠状态 localStorage 持久化；本地分组置顶并标注「本地 · 免密钥」）**；厂商列表（名称 / kind / **本地 · 免密钥** 或云端 / baseUrl / 启用开关 / 密钥脱敏预览 / 模型数 / 测试 / **同步本地模型** / 编辑 / 删除）；**本地厂商（Ollama / LM Studio / 本机 OpenAI 兼容端点）行内「同步本地模型」**：`POST /api/providers/:id/test` 取实际模型 → 合并去重（保留已有自定义、label=模型名）→ `PATCH /api/providers/:id` → toast + `refreshModels()`；测试结果 chip 对本地引擎额外展示 `status.message`（版本/已安装模型数）；「测试全部」并发测试并逐个更新状态；「添加厂商」弹窗 | `POST/PATCH/DELETE /api/providers*`，成功后 `refreshModels()` 刷新全局模型 |
| 默认模型 | chat / image / video / doc 四类 `ModelPicker`；显示「当前生效」与「已固定 / 自动回退」；说明工作室仍可临时切换 | `PATCH /api/settings`（default*ProviderId / default*Model） |
| 创作引擎 | Blender 路径输入 + 「检测」（`GET /api/3d/status`）；**ComfyUI Base URL 快捷配置 +「保存地址」+「检测连接」**（`GET /api/media/comfy/status`，展示在线状态 / 版本 / 显卡名称 / 显存（总量+空闲）/ checkpoint 数量与前几个 / 队列 running·pending / 工作流模板数）；**推荐参数面板**：读取 `status.recommended`（8/16/24/32GB 分档，检测到显存时默认本机档），可切换档位并「复制 JSON」（`{vramGb,image,anime,flux,video,note}`）；工作流模板目录 `data/comfy-workflows/<id>.json` 说明、「打开目录」按钮（Electron 走 `window.starnestDesktop.openDataDir`，浏览器回落复制路径）；**内嵌「联网创作 Agent」小节（`components/agent/AgentSettings.tsx`，agent 模块实现）**：配置读写、后端 404 降级、浏览器自检结果（标题/字数/图片数/耗时）；SD WebUI `--api` 参数提示 | `blenderPath` 走 `PATCH /api/settings`；ComfyUI 地址走 `PATCH /api/providers/:id`（无 ComfyUI 厂商时自动 `POST {presetId:'comfyui'}` 创建） |
| 本地引擎 | **新增小节**：Ollama 状态卡（在线/离线、**版本 `v0.40.17`**、已安装模型数与模型 chips、`status.message`、`ollama serve` / `ollama pull` / GPU 提示、**重新检测**、**同步本地模型**）与 ComfyUI 状态卡（在线/离线、版本、模板数/checkpoint/队列、显卡显存、错误提示、重新检测）并列；进入小节自动检测一次 | Ollama 走 `POST /api/providers/:id/test`（含 `version`）；ComfyUI 走 `GET /api/media/comfy/status`；同步模型走 `PATCH /api/providers/:id` |
| 外观与称呼 | 称呼输入 + 保存（同时把 `onboarded` 置 true）；助手语气四选一（warm/concise/playful/professional）；主题四选一（aurora/midnight/sakura/forest，色块预览，点击立即生效），标签文案与 App 顶栏完全一致：**明亮 / 深色 / 暖光 / 青竹** | `PATCH /api/settings`；主题由 AppProvider 写 `document.documentElement.dataset.theme` |
| 桌宠与宿舍 | `petEnabled`、`petAlwaysOnTop` 开关；`petRoommateId` 下拉（直接 import `ROOMMATES`，9 位住客，不依赖 dorm 接口）；`petSize` s/m/l 三档 | `PATCH /api/settings` |
| 数据与目录 | `/api/system/info` 的 data / media / workspace / exports / ComfyUI 工作流路径（逐条复制；数据目录与 ComfyUI 工作流行带「打开」按钮，Electron 走 `window.starnestDesktop.openDataDir`，浏览器回落复制）；**「小屋运行时」诊断组**：`GET /api/house/stats?limit=&offset=`（主题/节点总数、当前主题与节点、cache hits/misses 与命中率、SSE clients、`loopEndAwait`、`pendingTarget`、**`returnTo`**、**节点历史分页（默认折叠 `<details>`：摘要「最近 N 条 · 展开」，每页 5/8/15 条 + 上一页/下一页/最新；折叠后诊断卡约 474px）**）；**「小鱼多久自己找事做」四档 chips（关闭/5/15/30 分钟）可写**：写 `PATCH /api/house/settings`（kv，热生效），展示 `effectiveMs`/`source`（default/kv/env），env 覆盖时 chips 禁用并提示「由环境变量控制」，可「清除（继承默认）」；「导出设置 JSON」（前端 Blob，**不含 API Key**）；**「导入设置 JSON」**（文件 → 白名单字段校验 → **字段差异预览 Modal（旧→新、覆盖/相同标记）** → `PATCH /api/settings`，不导入 Key/不创建厂商）；**「数据维护」**：按图像 / 视频 / 3D 渲染分别统计 + 分类清理，另可清空全部（逐个 `DELETE /api/media/jobs/:id`，连带删除生成物文件，均有确认弹窗）；「恢复默认设置」确认弹窗 | 导出/导入均为纯前端 + `PATCH /api/settings`；媒体清理与目录打开由 media 模块接口/桌面壳提供；小屋运行时 stats 只读、settings 可写（house 模块提供） |
| 授权与致谢 | aboutme-pets / crosspet / dsh-pet 来源链接、CC BY-NC-SA 4.0（禁止商用）、内置立绘由 `chibiSvg()` 代码生成、模型厂商商标归各自所有 | 纯展示 |

交互约定：所有异步操作都有 loading/disabled + toast；删除厂商、恢复默认、重置分享都用 `Modal` 二次确认（**没有使用 `window.alert/confirm`**）。API Key 输入框一律 `type=password`，且 placeholder 只展示后端返回的 `keyPreview`（脱敏）。

## 3. 厂商数据流（重点）

```
src/shared/catalog.ts  PROVIDER_PRESETS（16 个内置预设）
        │  GET /api/providers/presets
        ▼
Settings 添加弹窗（本地引擎 / 云端 API 分组，描述 + 能力标签 + 模型数，可跳过密钥）
        │  POST /api/providers { presetId, name?, baseUrl?, apiKey? }
        ▼
createProviderFromPreset()  ── presetToProvider() + uid('p') → db.upsertProvider()
        │  （重名时自动编号「Kimi 2」；undefined 字段会被过滤，避免 SQLite 绑定 undefined 报 500）
        ▼
SQLite providers 表（data/starnest.db，data 列是完整 ProviderConfig JSON）
        │  GET /api/providers → sanitizeProvider()：删掉 apiKey，补 hasKey / keyPreview
        ▼
前端只拿到脱敏对象；编辑弹窗保存时：
  · apiKey 留空（undefined）→ 后端保持原密钥不变
  · 输入新密钥 → 覆盖
  · 点「清除」→ 显式发送 apiKey:"" → 清空
        │  GET /api/models（扁平 ModelOption[]，按启用厂商 + 模型能力展开）
        ▼
AppProvider.models → 各工作室的 ModelPicker / 默认模型选择器
```

**密钥存储与安全边界**

- 密钥存放在本机 `data/starnest.db` 的 `providers.data` JSON 中，接口永远只返回 `hasKey` / `keyPreview`（`utils.maskKey`），前端不回显明文，导出设置也不包含密钥。
- **落盘已混淆（2026-11-24 更新）**：`db.ts` 在 `upsertProvider` 写库前用 `sealSecret()` 处理 `apiKey`（`v1:` 前缀 + XOR salt + base64，**混淆不是加密**），读库时用 `unsealSecret()` 还原给网关使用；历史存量明文会在启动迁移里补混淆。接口仍然只返回 `hasKey` / `keyPreview`，导出设置不含密钥。因此「明文存储」的旧限制已解除，但本机有 `data/starnest.db` 的人仍可解出密钥：不要把 `data/` 提交到公开仓库；演示/截图前建议不要填真密钥。
- 不做遥测、不上传；唯一外发请求是用户配置的厂商 API。

## 4. API 一览（本模块相关）

| 方法 & 路径 | 说明 | 备注 |
| --- | --- | --- |
| `GET /api/settings` | 完整 AppSettings | 现有，未改 |
| `PATCH /api/settings` | 局部更新，返回完整设置；`undefined` 字段会被跳过（无法「清空」为 undefined） | 现有，未改 |
| `GET /api/providers` | 脱敏厂商列表：`{id,name,kind,baseUrl,enabled,models,presetId?,note?,hasKey,keyPreview}` | 现有，未改 |
| `GET /api/providers/presets` | 16 个内置预设（`PROVIDER_PRESETS`） | 现有，未改 |
| `GET /api/models` | 扁平 `ModelOption[]` | 现有，未改 |
| `POST /api/providers` | `{presetId}` 或 `{name,kind,baseUrl,apiKey?,models?}` | **已修 bug**：不带 name 的 preset 创建曾因 `undefined` 绑定 SQLite 报 500（`ERR_INVALID_ARG_TYPE`），现在 `createProviderFromPreset` 会过滤 undefined 覆盖项 |
| `PATCH /api/providers/:id` | `{name?,baseUrl?,apiKey?,enabled?,models?,note?}`；`apiKey:""` 清空，不传不变 | 现有，未改 |
| `DELETE /api/providers/:id` | 删除厂商（含密钥） | 现有，未改；**前端删除后会检查 settings 里 `default*ProviderId`，指向被删厂商则自动回退 mock（首选 nest-pro / nest-pixel / nest-motion）或第一个可用模型，并 toast 提示** |
| `POST /api/providers/:id/test` | 返回 `ProviderStatus`；**Ollama 分支额外返回 `version`（`/api/version`，失败静默）** | **已增强**：远程 `openai` 厂商未填密钥时直接返回 `ok:false` + 可读提示（不再发起必然 401 的网络请求）；本地端点（127.0.0.1/localhost/local/mock）仍允许无密钥测试。新增 `isLocalEndpoint()` 导出 |
| `GET /api/3d/status` | Blender 检测（引擎分区「检测」按钮） | 现有，仅调用 |
| `GET /api/media/comfy/status?baseUrl=` | ComfyUI 在线状态 / 版本 / 显卡与显存 / checkpoint 列表 / 队列 / 模板数 / **`recommended`（8·16·24·32GB 分档参数 + `detectedVramGb` + `tiers`）**；未启动时 `online:false` + 中文 error（不 500） | media 模块提供，设置页「检测连接」调用 |
| `GET /api/media/comfy/templates` | ComfyUI 工作流模板列表（内置 6 个，含动漫/图生图/视频） | media 模块提供，模板数展示 |
| `GET /api/media/jobs?limit=` | 媒体任务列表（最多 200 条），数据维护统计/清理用 | 现有，媒体模块提供 |
| `DELETE /api/media/jobs/:id` | 删除单条媒体任务并清理其生成物文件（返回 `{ok,removed}`） | **数据维护「清空媒体任务」逐个调用**；有确认弹窗，不可恢复 |
| `GET /api/agent/config` / `PUT /api/agent/config` | 联网创作 Agent 配置读写（`AgentSettings.tsx` 使用，404 时降级本机缓存） | agent 模块提供，设置页内嵌小节调用 |
| `POST /api/agent/browser/test` | 浏览器自检：返回 `{ok,title,url,chars,images,ms,error?}`，失败也 200 | agent 模块提供，「测试浏览器」展示标题/字数/图片数/耗时 |
| `GET /api/house/stats` | 小屋诊断：主题/节点总数、当前主题与运行时节点（含 `returnTo`）、cache（list/theme hits-misses、entries、invalidations）、`runtime.{loopEndAwait,pendingTarget,clients,autoActivity}`、历史分页 `history/historyTotal/historyLimit/historyOffset`（`?limit=&offset=`） | house 模块提供，设置页「小屋运行时」展示 |
| `GET /api/house/settings` | `{autoActivityMs,effectiveMs,enabled,source(default/kv/env),envMs,updatedAt,presets}` | house 模块提供，设置页四档 chips 读取 |
| `PATCH /api/house/settings` | `{autoActivityMs: 0\|300000\|900000\|1800000\|null}`（0=关闭，null=清除继承）；写 kv 并热生效；env 覆盖时返回 env 状态 | house 模块提供，设置页保存 + toast + 刷新 stats |
| `GET /api/system/info` | 数据/媒体/工作区/导出目录 | 现有，仅调用 |

**HTTP 注意**：`POST /api/providers/:id/test` 必须带 JSON body（前端已发送 `{}`），否则 Fastify 对没有 Content-Type 的 POST 返回 415。

前端复用（未修改）：`get/post/patch/del`、`useAsync`、`useToast`、`Button/Card/Chip/Field/Switch/Segmented/Empty/Modal/copyText`、`ModelPicker`、`useApp()`。

## 5. 如何新增一个厂商预设

1. 在 `src/shared/catalog.ts` 的 `PROVIDER_PRESETS` 追加一项（字段见 `ProviderPreset`）：`presetId`、`name`、`kind`、`baseUrl`、`docs?`、`keyHint?`、`local?`、`description`、`models: ModelDef[]`、`capabilities: Capability[]`。
2. 若是新协议类型，才需要动 `ProviderKind` + `gateway.ts`；绝大多数 OpenAI 兼容厂商只填 `kind:'openai'` 即可。
3. 设置页会自动读取 `/api/providers/presets` 展示（本地/云端分组、能力标签、密钥格式提示），不需要改前端。
4. 若是本地引擎，记得 `local:true` 且 baseUrl 用 `127.0.0.1`，测试连接会走本地检测逻辑。
5. 首次启动播种名单在 `src/server/index.ts` 的 `seedProviders()`（举例：mock/deepseek/qwen/openai/ollama/comfyui）；新增预设不会自动出现，需要用户手动添加，或把它加进 seed 数组（**shared/index.ts 属于核心壳 owner，改动需协商**）。

## 6. 验证记录（2026-11-23）

- `tsc --noEmit`：设置相关文件无错误（当时仅剩 `src/web/pages/Dorm.tsx` 由 companion 模块并行修改产生的 5 条错误，非本模块）。
- `vite build`：通过。
- 真实接口验证（运行中的 57301）：`POST /api/providers {presetId:'kimi'}`（带 name/baseUrl）→ `PATCH` 改名 → `POST .../test` 无 key 返回 `ok:false / "鉴权失败（401），请检查 API Key"` → `DELETE`；自建厂商验证 `hasKey/keyPreview` 脱敏（`sk-t••••3456`）与 `apiKey:""` 清空；结束后厂商数回到 6，无测试数据残留。
- 修复后 `createProviderFromPreset` + `isLocalEndpoint` 用临时脚本在进程内直接 import 验证通过（含 UTF-8 名称、重名编号、显式覆盖、8 个本地/远程地址 case），验证后已清理。
- 无头浏览器截图：`settings-providers / defaults / engines / appearance / pet / data / about` 七个分区均无白屏、无布局崩坏。

## 7. 已知限制 / 下一步

1. 后端进程已重启并验证：裸 `POST /api/providers {presetId:'kimi'}` 现在可用（返回预设名称 / baseUrl / 3 个模型，UTF-8 正常）。设置页创建时仍显式带 `name/baseUrl`，是为了重名编号与兼容旧进程。
2. `apiKey` 已由 `db.ts` 用 `sealSecret()` 混淆落盘（`v1:` + XOR salt + base64，**不是加密**），读取时 `unsealSecret()` 还原；接口与导出仍不回显明文。后如需真正加密需引入系统密钥/DPAPI，属跨模块改造。
3. `PATCH /api/settings` 会跳过 `undefined`，因此「清空默认模型」只能写空字符串；UI 用「自动回退」提示兜底（保存的默认模型不可用时自动选第一个可用模型，并显示「自动回退」chip）。
4. 删除厂商现在会联动回退 settings 里的 `default*ProviderId`（mock 优先，选不到 mock 才取第一个可用模型）；若被删厂商同时是多个类别的默认，会一次全部回退。
5. 恢复默认设置会写一版固定默认值（不删厂商/文件/密钥，也不会把 `workspacePath` 之外的文件搬走）；若用户自定义过主题，恢复后回到 aurora。
6. 测试全部会真的并发请求所有厂商（远程无 key 会被后端短路），网络差时可能等几秒；按钮已有 loading 态。
7. 设置导入只接受白名单字段（称呼 / 语气 / 主题 / 默认模型 / 引擎路径 / 桌宠偏好），**不支持导入厂商与密钥**；导出文件里的 `providers` 只统计数量并在确认弹窗提示。导入前会弹确认框，导入后 `refreshModels()`。
8. 桌宠的「桌面置顶」目前只是持久化偏好，浏览器内是浮层；真正置顶要等桌面壳（Electron/Tauri）。ComfyUI「打开目录」在桌面壳可用 `window.starnestDesktop.openDataDir('comfy-workflows')`，浏览器版回落为复制路径。
9. ComfyUI 的 checkpoint / 显存依赖 ComfyUI `/system_stats`、`/object_info`、`/queue`；ComfyUI 未启动时只显示离线 + 中文错误，不阻塞其它设置。

## 8. 2026-11-23 自动迭代记录（第 2 轮）

> 依据 lead 的写作用域与验收：`tsc --noEmit` + `vite build` + `node scripts/verify-ui.mjs --only=settings` + 接口断言；不截图。

**本轮改动（只动 4 个独占文件）**

1. **ComfyUI 厂商体验**（`Settings.tsx` 创作引擎分区 + `settings.css`）：
   - 新增 ComfyUI Base URL 快捷配置（默认 `http://127.0.0.1:8188`，保存时 PATCH 现有 ComfyUI 厂商；没有则自动用 `presetId:'comfyui'` 创建）；
   - 新增「检测连接」：`GET /api/media/comfy/status?baseUrl=…`，展示在线/离线、ComfyUI 版本、**显卡名称 + 显存总量/空闲（AMD R9700 32G 场景）**、checkpoint 数量与前 4 个名称、队列、工作流模板数；未启动时展示中文降级错误；
   - 工作流模板目录改为 `data/comfy-workflows/<id>.json`，「打开目录」按钮在桌面壳调用 `window.starnestDesktop.openDataDir('comfy-workflows')`，浏览器回落复制路径；说明内置 4 个模板、`PUT /api/media/comfy/templates/<id>` 导入、旧版 `data/comfy-workflow.json` 兼容。
2. **设置导入**（数据与目录分区）：`<input type=file>` 读取 JSON → `readImportPayload()` 白名单校验（支持导出文件的 `{settings}` 包装或裸 AppSettings）→ 确认弹窗（列出字段中文名 + 厂商不导入提示）→ `updateSettings()` + `refreshModels()`；导出/导入均不含 API Key。
3. **删除厂商联动默认回退**：删除成功后检查 `default*ProviderId`，指向被删厂商的类别自动 PATCH 回 mock（首选 `nest-pro` / `nest-pixel` / `nest-motion`），mock 不可用时取第一个可用模型；toast 显示回退明细，删除确认弹窗同步说明。
4. **主题文案对齐**：`THEME_LABELS` 与 App.tsx 顶栏一致（明亮 / 深色 / 暖光 / 青竹），四张主题卡即时生效并持久化。
5. **无障碍**：图标按钮补 `aria-label`（删除厂商/删除模型/显示密钥/复制路径等）+ `title`；弹窗仍由 ui.tsx 的 Modal 支持 Esc 关闭。

**验证（真实命令输出）**

- `tsc --noEmit` → **exit 0**（全项目 0 error）。
- `vite build` → **exit 0**（59 modules，CSS 90.85KB / JS 567.34KB）。
- `node scripts/verify-ui.mjs --only=settings` → **1/1 通过**（DOM 文本断言，dom≈1055 chars）。
- 接口断言（`Invoke-RestMethod`）：ComfyUI status（online 降级 + baseUrl 回显 + templateCount=4 + devices/checkpoints 字段）、templates（4 个含 video）、裸 `POST {presetId:'kimi'}`（名称/baseUrl/3 模型自动填充）、PATCH 改名、无 key 测试 **1ms** 短路返回 `ok:false`+中文提示、DELETE 清理、厂商数回到 6、`PATCH /api/settings` 返回完整设置且 telemetry=false → **全部通过**。
- 深度 DOM/交互断言（临时 CDP 脚本，验证后删除）：厂商列表 6 行 + 图标按钮均有 aria-label/title、ComfyUI 输入/检测（未装 → 离线降级 + 中文提示）、主题 4 文案 + 切换持久化 + 恢复、文件导入（构造 File → 确认弹窗 → `已导入 3 项设置；1 个厂商配置未自动创建`）、删除厂商回退（toast + settings 回退到 `mock/nest-pro`）→ **5/5 通过**；脚本清理后 `theme=aurora defaultChat=mock/nest-pro`、厂商 6 个、无测试数据。
- 说明：本轮中途曾因根目录 `package.json` 被写入 UTF-8 BOM 导致 `vite build` 的 PostCSS 配置加载失败；已由 lead 以 UTF-8 无 BOM 修复，复跑通过。

**下一轮建议**：ComfyUI 模板的可视化选择/导入（前端）；设置导入的厂商合并（需后端）；密钥 `sealSecret` 混淆跨模块改造；桌面壳下补「打开数据目录」的 Electron IPC 实测。

## 9. 2026-11-23 自动迭代记录（第 3 轮：ComfyUI 深配 · 数据维护 · 成果截图）

> 依据 lead 的本轮任务与验收：可运行代码 + `progress/pages/settings.png` 成果图 + 模块文档；命令 = `tsc` / `vite build` / `verify-ui --only=settings` / 接口与 DOM 断言；截图自查最多 2 张。

**本轮改动（写作用域内）**

1. **ComfyUI 深度配置区**（`Settings.tsx` 创作引擎分区 + `settings.css`）：
   - 检测结果保持「显卡名 + 显存总量/空闲（如 AMD Radeon … / 32 GB）+ 队列 running/pending + 模板数 + checkpoint 列表」；
   - 新增 **推荐参数面板**：读取 `GET /api/media/comfy/status` 的 `recommended`（8/16/24/32GB 分档、`detectedVramGb`、`profile/tiers`），显示「图像 / 动漫 / FLUX / 视频」四类默认参数（尺寸·步数·CFG·batch·sampler·时长/fps），支持切换档位、复制 JSON（`{vramGb,image,anime,flux,video,note}`）；未检测到显卡时按最低档展示并明确提示，检测到 32G（R9700）自动落 32GB 档。
   - 新增 `.comfy-rec` / `.comfy-tier` 等样式（沿用 v2 设计 token，深浅色都可用）。
2. **「联网创作 Agent」小节核验**：该小节由 agent 模块的 `components/agent/AgentSettings.tsx` 实现并已被设置页引入；本轮确认其已具备「后端 404/405/501/503 → 本机缓存降级 + 中文提示」、`POST /api/agent/browser/test` 结果展示（标题 / 字数 / 图片数 / 耗时）、保存失败中文 toast。设置页侧只做引入与位置（创作引擎分区底部），未改他人文件。
3. **数据维护**（数据与目录分区）：
   - 「媒体任务与生成物」：`GET /api/media/jobs?limit=200` 统计数量与图像/视频/3D 分布；「清空媒体任务」确认弹窗（明确不可恢复），确认后逐个 `DELETE /api/media/jobs/:id`（最多 10 批 × 200 条，进度 `done/total`，结束 toast 成功/失败数），随后刷新统计；
   - 「ComfyUI 工作流目录」：显示 `data/comfy-workflows` 绝对路径 + 复制 + 「打开 data/comfy-workflows」按钮（Electron `window.starnestDesktop.openDataDir('comfy-workflows')`，浏览器回落复制路径）；
   - 目录列表新增「ComfyUI 工作流」行，`renderDataSection` 改为带局部计算的函数组件写法。
4. **成果截图**：按新约定写入 `progress/pages/settings.png`（1600×1000，164KB）；另存 `.tmp/settings-engines.png` 自查 ComfyUI 推荐参数渲染（已读 2 张图确认无白屏/错位，临时图已清理）。

**验证（真实输出）**

- `tsc --noEmit` → **exit 0**（0 error）。
- `vite build` → **exit 0**（CSS 128.89KB / JS 684.35KB）。
- `node scripts/verify-ui.mjs --only=settings` → **1/1 通过**。
- 接口断言：`GET /api/media/comfy/status` 返回 `recommended.tier/tiers[4]/profile`（离线时 `detectedVramGb:null→8GB` 档，`templateCount=6`）；`GET /api/agent/browser/test`（headless）→ `ok:true, title:"搜索 - Microsoft 必应", chars=371, images=1, ms=1127`；`GET /api/media/jobs` 返回 8 条；`GET /api/media/comfy/templates` 6 个（含 video）→ **全部通过**。
- 临时 CDP 验收（脚本已删）**3/3**：① ComfyUI 检测 → 推荐参数面板出现（4 档 + 复制 JSON + 图像/视频参数行）；② Agent「测试浏览器」结果 chips（`浏览器可用 · 标题：搜索 - Microsoft 必应 · 422 字 · 2 张图 · 1.5s`）；③ 数据维护「清空媒体任务」弹窗（含不可恢复警告 + DELETE 接口说明，只打开未确认，避免删用户数据）与「打开 data/comfy-workflows」按钮。Agent 配置（headless）测试后已恢复，未留下测试数据。

**风险 / 说明**

- 清空媒体任务是破坏性操作：确认弹窗已写明「生成物文件一并删除、不可恢复」；自动化只验证弹窗流程，未真的删数据。
- 浏览器自检会真实启动 Edge（`headless` 取决于 Agent 配置）；设置页测试按钮沿用组件默认配置，未擅自改动。
- 截图目录约定变更为 `progress/<分类>/`（旧 `docs/screenshots/` 废弃）；本轮未改 `progress/README.md` 索引（不在写作用域），`progress/pages/settings.png` 已由截图脚本生成。
- 下一轮：厂商分组折叠 + 厂商搜索筛选；导入/导出体验（导出含 `providers` 预览、导入差异提示）；ComfyUI 模板可视化选择。

## 10. 2026-11-23 自动迭代记录（第 4 轮：厂商分组折叠 · 导入导出体验）

**本轮改动（写作用域内）**

1. **厂商分组折叠 + 搜索**（`Settings.tsx` 模型与厂商分区 + `settings.css`）：
   - 新增搜索框（`.provider-search`），按厂商名 / kind / baseUrl / note / 模型 id+显示名 过滤，实时显示 `命中数/总数` chip，一键清空；
   - 列表按 `isLocalProvider` 自动分为「本地引擎 / 云端 API」两组，组头显示数量与提示，点击可收起/展开（`aria-expanded`），搜索时无结果的组自动隐藏；空结果用 Empty 占位并给「清空搜索」；
   - 新增 `.provider-toolbar` / `.provider-groups` / `.provider-group-head` 样式，沿用 v2 设计 token。
2. **导入导出体验**：抽出 `buildExportPayload()`（导出与复制共用），导出块新增「复制 JSON」按钮（`copyToClipboard` + toast），与「下载设置 JSON」并列；导出内容仍不含 API Key，导入路径不变（白名单校验 + 确认弹窗）。
3. **成果截图**：重新生成 `progress/pages/settings.png`（1600×1000，160KB），可看到搜索框、`6/6` 计数、本地引擎 3 个 / 云端 API 3 个两组折叠头。

**验证（真实输出）**

- `tsc --noEmit` → **exit 0**；`vite build` → **exit 0**（CSS 131.86KB / JS 695.96KB）；`node scripts/verify-ui.mjs --only=settings` → **1/1 通过**。
- 临时 CDP 验收（脚本已删）**3/3**：
  ① 分组折叠：6 行 → 收起本地组剩 3 行 → 再展开恢复 6 行；
  ② 搜索 `comfy`：过滤到 1 行（计数 `1/6`）且包含 ComfyUI，清空后恢复 6 行；
  ③ 数据分区「复制 JSON」按钮存在、点击后 toast `设置 JSON已复制`。
- 截图自查 1 张（本轮图片预算内）：布局正常、搜索/分组/折叠头渲染正确，无白屏与错位。

**下一轮候选**：ComfyUI 模板可视化选择/导入到 `data/comfy-workflows`（前端 + PUT 接口）；导入时预览「将覆盖的字段」差异；厂商分组折叠状态持久化到 localStorage；数据维护增加按类别（图像/视频/3D）清理。

## 11. 2026-11-24 自动迭代记录（第 5 轮：小屋运行时诊断 · 分类清理 · 导入差异）

**本轮改动（写作用域内）**

1. **「小屋运行时」诊断组**（数据与目录分区新增 Card，只读）：`GET /api/house/stats` 展示主题总数/内置/精灵图/视频/节点数、当前主题、当前节点（label/id/role/loop/seq）、cache list/theme hits-misses 与命中率、SSE clients、`loopEndAwait`、`pendingTarget`、最近节点历史（最新 8 条，含 seq/节点/role/source/时间）；`house.autoActivityMs` 以**只读下拉**展示（关闭/5/15/30 分钟，当前不在列表时追加自定义值），明确标注「只读」并说明后端目前只读 kv / `STARNEST_HOUSE_AUTO_ACTIVITY_MS`、暂无写接口（house.ts 无 PATCH，环境变量优先于 kv，修改需重启）。
2. **设置导入增强**：确认弹窗升级为**字段差异预览**——按白名单 key 逐行显示中文名、旧值 → 新值、`覆盖/相同` chip，标题统计「将覆盖 N 项」，确认按钮显示覆盖数量；取消不落库。厂商分组折叠状态改为 `localStorage`（key `starnest.settings.providerGroups`）持久化，刷新后恢复。
3. **数据维护按类别清理**：图像 / 视频 / 3D 渲染分别统计数量并有独立「清理图像 / 清理视频 / 清理3D 渲染」按钮（各自确认弹窗，只删该类别）；保留「清空全部媒体任务」。清理逻辑支持 `GET /api/media/jobs?kind=…` 分批循环，进度 `done/total`，结束 toast 成功/失败数。
4. **打开数据目录 IPC 兜底**：抽 `openDataDir(subdir?)` —— 有 `window.starnestDesktop.openDataDir` 时调用桌面壳（数据根目录 / `comfy-workflows`），否则复制绝对路径并 toast；「本机目录」里数据目录与 ComfyUI 工作流行均带「打开」按钮。
5. **样式**：新增 `.house-runtime-grid/-block`、`.house-history*`、`.media-scope*`、`.import-diff*`、`.path-actions`；路径列宽 112→132px，修复「ComfyUI 工作流」换行。
6. **文档安全说明**：确认 `db.ts` 已接入 `sealSecret/unsealSecret`（`v1:` 前缀 XOR+base64 混淆，非加密；启动迁移补混淆存量），更新第 3 节与第 7 节「密钥明文」旧结论，并注明接口/导出仍不回显明文。

**验证（真实输出）**

- `tsc --noEmit` → **exit 0**；`vite build` → **exit 0**（CSS 148.37KB / JS 751.08KB）；`node scripts/verify-ui.mjs --only=settings` → **1/1 通过**。
- API：`GET /api/house/stats` 200 → 主题 10（内置 10 / sprite 9 / video 1 / 节点 70）、当前节点 `rest`（seq 158，loop true）、cache `317 hits/20 misses`、`autoActivity.enabled=false`、history 1 条。
- 临时 CDP 验收（脚本已删）：主脚本首轮在库里有媒体任务时 **5/5** 通过；随后其它模块的 smoke 把媒体任务清空，复跑为 4/5（分类按钮因 0 任务而禁用，属预期），另用「创建 1 条临时 mock 图像任务 → 打开清理弹窗 → 取消 → 删除任务」补验分类清理弹窗通过。逐项结论：
  ① 小屋诊断组全字段 + `aria-label` 只读 select（4 档）+ 节点历史；
  ② 数据维护 3 个分类行与计数（首轮 图像 3 / 视频 2 / 3D 0；后补验 图像 2 / 视频 1 / 3D 1），「清理图像」弹窗含「仅 图像 类别」与 `DELETE /api/media/jobs/:id` 说明，取消不删；
  ③ 无 `starnestDesktop` 时点「打开」→ toast `数据目录路径已复制`（浏览器兜底）；
  ④ 导入差异：3 行差异、1 行「覆盖」、2 行「相同」，取消后 `userName` 未变化；
  ⑤ 折叠本地组后行数 6→3，`localStorage={"local":true}`，刷新后仍 3 行。
- 成果截图：`progress/pages/settings.png`（1600×1000，157KB，数据分区含小屋诊断组）；读图 2 张内自查：布局正常、只读下拉与历史列表无错位、`ComfyUI 工作流` 行不再换行。

**说明 / 下一轮候选**：`house.autoActivityMs` 写入需 house 模块补接口（当前只读是符合任务约定的降级）；下一步可做 ComfyUI 模板可视化导入、导入差异里显示默认模型对应厂商名、数据维护加「按类别 + 预览文件数」；桌面壳内再实测两次「打开目录」IPC。

## 12. 2026-11-24 自动迭代记录（第 6 轮：小屋 autoActivity 可写 · returnTo · 历史分页）

**本轮改动（写作用域内）**

1. **autoActivity 从只读改可写**（数据与目录 → 小屋运行时）：读取 `GET /api/house/settings`（`{autoActivityMs,effectiveMs,enabled,source,envMs,updatedAt,presets}`），四档 chips「关闭 / 5 分钟 / 15 分钟 / 30 分钟」点击即 `PATCH /api/house/settings {autoActivityMs: 0|300000|900000|1800000}`，保存后 toast + 同时刷新 settings 与 `GET /api/house/stats`（自动活动块即时显示 `enabled/intervalMs/nextAtIso/count`）。
   - 展示「来源：默认（未设置）/ 设置页（kv） / 环境变量 STARNEST_HOUSE_AUTO_ACTIVITY_MS」与「生效：每 X 分钟/关闭」；`source==='env'` 时四档 chips 禁用 + 警告提示「由环境变量控制」，并显示 `envMs`；
   - 有 kv 值时提供「清除（继承默认）」按钮（`autoActivityMs:null`），清除后回到 default/env 继承。
2. **诊断组增强**：新增 `runtime.returnTo` chip；最近节点历史改为**服务端分页**（`GET /api/house/stats?limit=&offset=`，使用 `historyTotal/historyLimit/historyOffset`），新增「每页 5/8/15 条」选择 + 「← 上一页 / 下一页 → / 最新」按钮与「第 X/Y 页 · 共 N 条」信息；自动活动块优先展示 `nextAtIso`。
3. **回归**：导入字段差异预览（3 行/1 覆盖）、数据维护分类清理弹窗均复测通过（无图像任务时按钮禁用属预期）。
4. **文档**：更新分区表、API 表（新增 `GET/PATCH /api/house/settings`、stats 分页参数），新增本节迭代记录。
5. **截图**：`progress/pages/settings.png`（1600×1000，154KB，数据分区含可写四档 chips、returnTo、分页控件）；读图 2 张内自查：chips 选中态、来源/生效 chip、分页禁用态、提示文案均正常。

**验证（真实输出）**

- `tsc --noEmit` → **exit 0**；`vite build` → **exit 0**（最后一版 JS 793.54KB）；`node scripts/verify-ui.mjs --only=settings` → **1/1 通过**。
- 临时 CDP 验收（脚本已删）**5/5**：
  ① 四档 chips 写入：5 分钟 → API `autoActivityMs=300000/source=kv/effectiveMs=300000`、stats `autoActivity.enabled=true&intervalMs=300000`、UI 来源变「设置页（kv）」；关闭 → `0/enabled=false`；清除 → `null/source=default`（每条均有 toast）；
  ② `runtime.returnTo` chip 存在；历史分页：切「每页 5 条」→ 共 7 条 2 页，第 1 页 5 行 →「下一页」第 2 页 2 行（后端 `offset=5` 生效）→「上一页」恢复 5 行，并已切回每页 8 条；
  ③ 导入差异回归（3 行差异/1 覆盖，取消不落库）；
  ④ 分类清理回归（3 个分类行，无任务时清理按钮禁用）；
  ⑤ 成果截图写入 `progress/pages/settings.png`。
- 收尾：测试把 `house.autoActivityMs` 恢复原值 `null`（source=default），未留下测试数据。
- 过程说明：本轮中途 `src/web/components/gallery/types.ts`（gallery 模块 WIP）模板字符串断裂导致一次 build 失败；等 gallery owner 修复后复跑通过，未改动他人文件。

**说明 / 下一轮候选**：`source='env'` 的禁用分支逻辑已实现并展示提示，但本轮未在不重启后端的前提下实测（需以 `STARNEST_HOUSE_AUTO_ACTIVITY_MS` 启动一次服务复测）；可继续做 ComfyUI 模板可视化导入、导入差异展示默认模型厂商名、历史分页支持跳页。

## 13. 2026-11-24 自动迭代记录（第 7 轮：本地厂商同步模型 · 本地引擎小节）

**本轮改动（写作用域内）**

1. **本地厂商行新增「同步本地模型」**（`Settings.tsx`）：仅对 Ollama 与「本机 OpenAI 兼容端点（LM Studio / vLLM）」显示。点击 → `POST /api/providers/:id/test`（Ollama 分支返回实际已安装模型与版本）→ 读取 `status.models` → 合并进现有 `models`：**按 id 去重、保留已有自定义项、label 用模型名**（能力按模型名推断 chat/vision/reasoning/code/embed）→ `PATCH /api/providers/:id` → toast「已同步 N 个本地模型（新增 x / 更新 y，保留已有自定义 z）」+ `refreshModels()`。
2. **测试结果 chip 增强**：本地厂商测试成功后，除「连接正常 · Nms」外再显示一个 chip 展示 `status.message`（如「Ollama 在线，已安装 2 个模型」）；失败仍显示错误信息。
3. **本地分组置顶 + 「本地 · 免密钥」**：分组顺序保持本地引擎优先，组头 hint 改为「本地 · 免密钥（Ollama / LM Studio / 自建端点）」，厂商行本地 chip 同步改为「本地 · 免密钥」。
4. **新增「本地引擎」小节**（左侧导航第 4 项）：Ollama 状态卡（在线/离线、`version`、已安装模型数与 chips、`serve`/`pull` 提示、重新检测、同步模型）与 ComfyUI 状态卡（在线/离线、版本、模板/checkpoint/队列、显存、重新检测）并列，进入小节自动检测一次。
5. **后端增强**（`routes/providers.ts`，本模块独占）：Ollama `POST test` 成功时附带 `version`（读 `/api/version`，3s 超时、失败静默），仅新增字段、不破坏契约。
6. **文档**：本节 + 分区表 / API 表更新；`docs/modules/local-models.md` 追加「设置页联动」说明。

**验证（真实输出，Ollama 0.40.17 在线）**

- `tsc --noEmit` → **exit 0**；`vite build` → **exit 0**（JS 856.49KB）；`verify-ui --only=settings` → **1/1 通过**。
- 真实 API：`POST /api/providers/ollama/test` → `ok:true, latencyMs:20, models:["qwen3:8b","qwen3:0.6b"], version:"0.40.17"`（版本增强生效）。
- 真实 UI 同步（CDP，无 mock）：点击 Ollama「同步本地模型」→ toast「已同步 2 个本地模型（新增 0 / 更新 2，保留已有自定义 2 个）」；`GET /api/providers` 模型仍为 4 个（`qwen3:0.6b, qwen3:8b, llama3.2:3b, deepseek-r1:7b`），已有模型未丢失。
- 合并逻辑另用 fetch mock 精确断言（脚本已删）：远端 5 个模型（含新增 gemma3:4b）→ 拦截 `PATCH` body 校验 `models.length=5`、id 唯一、label=`gemma3:4b`、保留 `deepseek-r1:7b`、新模型 capabilities 含 chat；toast 同步计数正确。
- 「本地引擎」小节：真实显示 Ollama `v0.40.17` / 2 个模型 / `qwen3:8b`+`qwen3:0.6b` / serve 提示 / 同步按钮；ComfyUI 状态卡正常（检测时进程被其它模块停掉 → 离线 + 中文错误提示，属降级正确）；两个「重新检测」按钮均存在。
- 截图：`progress/pages/settings.png`（1600×1000，127KB，本地引擎小节真实状态 + 同步成功 toast）；读图 2 张内自查：卡片/模型 chips/版本 chips/提示与 toast 正常。
- 说明：本轮第一次截图使用 mock 数据（含假模型 gemma3:4b），已改为真实状态重拍覆盖，交付图为真实 Ollama 结果。

**说明 / 下一轮候选**：同步只增不删（远端已删除的模型仍留在配置里，避免误删自定义项）——如需要可加「预览将删除项」确认；Ollama 厂商测试已返回版本，可继续把 GPU/tok/s 指标接入对话页；ComfyUI 与 Ollama 同时占用显存时的排队策略待做。

## 14. 2026-11-24 自动迭代记录（第 8 轮：QA-VIS-L4 收口 · 历史折叠 · 回归）

**本轮改动（写作用域内）**

1. **QA-VIS-L4：小屋诊断卡降密度**（`Settings.tsx` + `settings.css`）：把「最近节点历史」从常驻区块改为**默认折叠的 `<details>`**——摘要显示「最近 N 条 · 展开」+ 当前页/总数，展开后才显示每页条数选择与分页按钮、历史列表；折叠箭头用 CSS `::before` 旋转（`▸`），无第三方组件。
2. **卡片高度**：折叠后「小屋运行时」卡片实测 **474px**（目标 ~480px 内），展开时 734px；鼠标点击摘要可展开/再次折叠，行内容与分页行为不变。
3. **回归**：本地引擎小节（Ollama 状态/ComfyUI 卡/同步本地模型按钮）、导入字段差异预览（3 行，1 覆盖）、分类清理弹窗（有图像任务时正常打开、取消不删）均复测通过。
4. **破坏性按钮二次确认**：已有「删除厂商 / 清空媒体任务（含按类别）/ 恢复默认设置」确认弹窗，本轮检查文案与按钮（「确认删除 / 确认清理 / 确认恢复」）均一致，未再改动。
5. **截图**：`progress/pages/settings.png`（1600×1000，159KB，浅色 aurora，数据分区含折叠后的历史摘要）；读图 1 张自查：折叠箭头、摘要与分页信息正常，卡片高度符合预期。

**验证（真实输出）**

- `tsc --noEmit` → **exit 0**；`vite build` → **exit 0**（JS 862.29KB）；`verify-ui --only=settings` → **1/1 通过**。
- 临时 CDP 验收（脚本已删）**5/5**：
  ① history `details.open=false` 默认折叠、摘要匹配 `最近 \d+ 条 · 展开`、卡片 474px（≤540）；点击展开显示 8 行/734px，再次点击折叠；
  ② 本地引擎小节：Ollama 状态 + ComfyUI 卡 + 同步按钮存在；
  ③ 导入差异：3 行差异、1 行覆盖，取消不落库；
  ④ 分类清理：3 个分类行，清理图像弹窗正常（取消）；
  ⑤ 截图：`theme=aurora`、卡片 474px、写入成功。
- 收尾：截图脚本只做了折叠 UI 操作与取消，无测试数据/设置变更；临时脚本已删除。

**说明 / 下一轮候选**：可继续把「诊断卡」顶部 chips 收敛为两行（小屏更友好）、把历史折叠状态记忆到 localStorage；QA 视口回归建议加 `progress/qa/` 对照图。
