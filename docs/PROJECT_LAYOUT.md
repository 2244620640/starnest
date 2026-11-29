# 目录与数据流说明（PROJECT_LAYOUT）

本文解释「每个目录为什么存在、什么文件该放哪、运行时数据怎么流转」。新增目录或改变约定时，**必须同步更新本文和 `AGENTS.md` 第 3 节**。

## 一、总体分层

```
浏览器 (React SPA, hash 路由)
        │  fetch /api/*  (JSON、SSE、multipart)
        ▼
Fastify (src/server)
  ├─ routes/*          领域 HTTP 接口
  ├─ gateway.ts        模型网关（流式协议适配）
  ├─ services/*        可复用能力（无 HTTP 知识）
  └─ db.ts             node:sqlite（单文件数据库）
        │
        ▼
磁盘：data/（运行时数据） workspace/（代码沙箱） assets/pets/（桌宠素材）
```

前端构建产物在 `dist/web/`，由 Fastify 以静态站点方式托管（`/`、`/assets/*`）。开发时用 Vite dev server（5173）反向代理 `/api`、`/media`、`/pet-assets` 到 57301。

## 二、`src/` 内部

| 目录 | 放什么 | 不该放什么 |
| --- | --- | --- |
| `src/shared/` | 纯 TS：领域类型、厂商预设、住客设定、SVG 立绘生成、每日任务定义 | React 组件、Node API、`fs`、`fetch` 调用 |
| `src/server/` | HTTP 路由、网关、SQLite、服务层 | React、DOM、浏览器 API |
| `src/server/services/` | 不依赖 `req/reply` 的能力：文件资产、媒体任务、占位美术、Blender、文档解析 | 直接注册路由 |
| `src/server/routes/` | 一个领域一个文件、一个默认导出函数 | 跨领域 import 另一个 route（要复用就下沉到 services） |
| `src/web/lib/` | 无 UI：请求封装、hash 路由、全局上下文、桌宠素材 | JSX 组件（`pets.tsx` 里有播放器属特例） |
| `src/web/components/` | 跨页面复用组件 | 只被单个页面用的东西（放 `pages/` 或模块组件） |
| `src/web/pages/` | 每个路由一个页面组件 | 共享业务逻辑 |
| `src/web/styles/` | `app.css` 是设计系统，其余为模块级 CSS | 行内大段样式、第三方 CSS |

## 三、磁盘目录（运行时）

### `data/` —— 运行时数据，随时可重建但**默认不删**

| 路径 | 内容 | 谁写 | 说明 |
| --- | --- | --- | --- |
| `data/starnest.db` | SQLite 主库 | `db.ts` | 会话/消息/文档/媒体任务/住客/设置/动态 |
| `data/uploads/` | 用户上传原文件 | `services/assets.ts` | 通过 `/api/assets/:id` 读取 |
| `data/media/images/` | 生成图片 | 图像工作室 | 对外 `/media/images/...` |
| `data/media/videos/` | 生成视频（演示模式为动画 SVG） | 视频工作室 | 对外 `/media/videos/...` |
| `data/media/renders/` | 3D 渲染图 | 3D 工作室 | 对外 `/media/renders/...` |
| `data/exports/` | 导出的 Markdown 等 | 文档工作室 | 对外 `/api/exports/...` |
| `data/scripts/` | 生成的 bpy 脚本 | 3D 工作室 | 便于复用/排错 |
| `data/backup/code/` | 代码工作区写入前备份 | 代码工作室 | 防误删 |
| `data/comfy-workflow.json` | ComfyUI 工作流模板（用户自备） | 用户/图像工作室 | 不存在时 ComfyUI 适配器返回 501 |
| `data/independent-input/shots/` | 智能陪伴读屏截图 | `services/independentInput.ts` | 对外 `/api/companion/shots/<file>`，no-store，仅本机 |

**重置数据**：停服 → 删除 `data/starnest.db*`（会重建并播种）→ 需要清生成物再删对应子目录。**不要删 `data/` 根**（会一起删掉用户素材）。

### `workspace/` —— 代码工作室沙箱

用户可见、可自由编辑的代码目录，所有文件操作都限制在此（`resolveInside` 校验）。不属于项目源码，**不要在这里写工作台自身代码**。

### `assets/pets/` —— 桌宠素材包（外部授权素材）

由 `scripts/fetch-pets.mjs` 按需下载，来源 [hunmer/aboutme-pets](https://github.com/hunmer/aboutme-pets)（基础立绘来自 lokicorvus/crosspet）。授权为 **CC BY-NC-SA 4.0：禁止商用、署名、相同方式共享**。

```
assets/pets/
├─ index.json                 ← 生成的素材包索引（后端 GET /api/pets 读取）
├─ <packId>/
│  ├─ avatar.webp
│  ├─ idle.webp
│  └─ spritesheet/<动作名>.webp  ← 640×360、8 列网格、12fps 精灵图
└─ (下载是幂等的：已存在的文件会跳过)
```

静态访问前缀 `/pet-assets/`。索引不存在时接口返回空包并附授权提示，界面自动回落到代码绘制的 SVG 立绘 —— **没下载素材也能正常使用**。

### `.tmp/` —— 临时目录（已 gitignore）

截图、调试导出、临时抓取全部放这里，验证完删除。禁止在仓库其它位置产生临时文件。

### `backups/` —— 发布包备份（已 gitignore）

按日期时间建子目录存放发布 zip（如 `backups/2026-11-27_2256/StarNest-0.2.0-Windows-x64.zip`），与 `dist-desktop/` 的构建产物分离，便于长期归档又不会被 git 跟踪。

## 四、请求与数据流

1. **对话**：`POST /api/chat/stream`（SSE）→ 服务端落库用户消息 → `gateway.streamChat()` 按 provider.kind 适配 → 逐块 `delta` 推给前端 → 结束落库助手消息。
2. **文档**：上传 → `assets` 落盘 → `extract` 抽正文 → 入库 → `POST /api/docs/:id/transform` 调 `gateway.complete()` → 结果可导出。
3. **媒体任务**：`POST /api/media/image|video` → `mediaJobs.createJob` → 适配器产出文件到 `data/media/**` → `updateJob` 写 outputs → 前端轮询 `/api/media/jobs` 与 `/api/media/gallery`。
4. **3D**：prompt → `gateway.complete` 生成 bpy 脚本 → `services/blender.runBlenderScript`（无 Blender 时用占位预览）→ 渲染图入 `media/renders`，任务记在 `media_jobs(kind='mesh')`。
5. **宿舍**：`roommates` 表存 JSON 状态 → `companion.ts` 计算好感/精力/心情/等级 → 任务进度由各工作室调用 `POST /api/dorm/progress` 推进。
6. **桌宠**：前端 `lib/pets.tsx` 读 `/api/pets`，有素材包用 `<canvas>` 逐帧播放精灵图，无素材包用 `chibiSvg()`；位置/显隐存 localStorage。

## 五、端口与环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `STARNEST_PORT` | `57301` | 后端端口 |
| `STARNEST_HOST` | `127.0.0.1` | 仅本机可访问；要局域网访问改成 `0.0.0.0` |
| `STARNEST_LOG_LEVEL` | `info` | Fastify 日志级别 |

前端开发端口固定 `5173`（见 `vite.config.ts`）。

## 六、新增文件时的判断顺序

1. 是「领域类型/常量」→ `src/shared/`
2. 是「HTTP 接口」→ `src/server/routes/<领域>.ts`
3. 是「无 HTTP 的复用能力」→ `src/server/services/<能力>.ts`
4. 是「跨页面组件」→ `src/web/components/`
5. 是「单页面实现」→ `src/web/pages/`（配套 CSS 放 `src/web/styles/`）
6. 是「脚本/工具」→ `scripts/`
7. 是「用户上传/生成物」→ `data/**`
8. 是「临时验证产物」→ `.tmp/**`（用完删）

## 七、小屋（fish-house 同构）与联网创作 Agent

| 路径 | 内容 |
| --- | --- |
| `src/server/services/house/` | `types.ts`（主题内部类型/常量）、`store.ts`（主题包导入导出/校验/种子）、`engine.ts`（节点图状态机/SSE/气泡/kv）、`spriteThemes.ts`（9 套 AI 角色主题生成） |
| `src/server/routes/house.ts` | `/api/house/themes*`（主题 CRUD/导入/导出/激活）、`/api/house/live/*`（config/state/SSE/report/event/bubble） |
| `src/server/services/browser/` | 联网创作 Agent：CDP 浏览器驱动（`cdp.ts`）、搜索源（`search.ts`）、wiki/页面抽取（`wiki.ts`）、7 步流水线（`pipeline.ts`）、配置（`config.ts`） |
| `src/server/routes/agent.ts` | `/api/agent/*`：config、`illustration`(SSE)、`illustration/run`、runs、refs、browser/test |
| `src/web/pages/House.tsx` + `components/house/*` | 壁纸页（独立全屏，`?wallpaper=1` 给 OBS）、HouseStage 双图层运行时、ThemeSwitcher、CanvasEditor |
| `src/web/components/agent/*` | AgentRunCard（7 步时间线/来源/参考图/提示词/成品）、AgentSettings |
| `assets/house/themes/default/` | 随包内置的 fish-house 官方默认主题（theme.json + 7 mp4 + cover，MIT） |
| `data/house/themes/<id>/` | 运行时主题仓库（default 视频主题副本 + 9 套 sprite 主题 + 用户导入） |
| `data/house/` 静态挂载 | `/house-media/`（支持 Range，视频可直接播/拖进度） |
| `data/browser/refs/` | 联网创作 Agent 抓取的角色立绘参考图（经 `/api/agent/refs/<file>` 提供） |
| `assets/independent-input/` | 上游 MIT `dsh-independent-input` 的 sidecar.ps1 + LICENSE/NOTICE | 智能陪伴独立输入层（UIA/窗口消息，不动真实光标） |
| `src/server/services/independentInput.ts` | sidecar 客户端：常驻 PowerShell STA、按行 JSON 协议、动作超时与热更新 | — |
| `src/server/routes/companion-input.ts` | `/api/companion/{input,observe,shots}`：读屏建议 + 代操作 | — |
| `src/web/pages/Companion.tsx` + `styles/companion.css` | `#/companion` 智能陪伴页（看屏幕/建议/代操作） | — |

**fish-house 主题包格式**（导入导出保持兼容）：`theme.json{schema,meta,config{actions,videos,audio,durations,library,flow{nodes,edges},settings}}` + `videos/*.mp4` + `cover.jpg|png|webp`；节点 `role` 兼容 fish-house 的 `wait/action/phone/both/transition` 与旧 `rest/idle/work/...`（`LEGACY_ROLE_MAP` 归一化）。sprite 主题是星巢扩展：`material:{type:'sprite',webp,frameWidth,frameHeight,columns,rows,frameCount,fps}`，路径指向 `/pet-assets/...`，不复制素材。

**运行时协议**（SSE 代替上游 WebSocket）：`GET /api/house/live/stream` 推 `{type:'state'|'config'}`；播放端上报 `POST /api/house/live/report {type:'playing'|'loop_end'}`；聊天 `POST /api/chat/stream` 时若带 `personaId`，服务端会 `notifyUserMessage()` 让角色先走到回消息节点（最多 3 秒）再回复。

## 八、`progress/` 进度图片库

用于存放每一轮迭代的成果截图/QA 对比图，和源码分离：

```
progress/
├─ README.md          ← 图集索引（说明每张图对应哪轮/哪页）
├─ pages/             ← 12 个页面当前最终态（浅色默认主题）
├─ house/             ← 小屋（fish-house 主题）壁纸与主题效果
├─ agent/             ← 联网创作 Agent 流水线成果（参考图/提示词/成品）
├─ comfy/             ← ComfyUI 本地工作流出图
├─ qa/                ← 视觉 QA（深色/窄屏对比）
└─ desktop/           ← Electron 安装版三窗口截图
```

生成：`node scripts/capture-screenshots.mjs`（默认写 `progress/pages/`，可用 `--out=` 指定）；桌面版 `STARNEST_SHOT=<目录>` 三窗口截图。**禁止**再把截图写到 `docs/` 或仓库根。

## 九、真实引擎与发布文档

- docs/modules/local-models.md：Ollama 安装/模型/GPU/故障排查；docs/RELEASE.md：发布说明与最终验收；progress/local/、progress/comfy/、progress/agent/：真实引擎成果图。
- docs/reports/：实机性能 / 收益报告（如 `comfyui-perf-2026-11-26.md`），与模块交接文档分离。
- 真实引擎路径：Ollama %LOCALAPPDATA%\\Programs\\Ollama（11434）；ComfyUI CPU G:\\ComfyUI-CPU（8190，Animagine XL 3.1）；Blender 4.2.23 G:\\Blender\\blender-4.2.23-windows-x64（设置页 blenderPath）。
