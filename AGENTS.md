# AGENTS.md · 星巢 StarNest 协作与交接规范

> 这份文件是给**下一个接手的 AI / 开发者**看的。开始任何改动前，先读完本文 + `docs/PROJECT_LAYOUT.md` + `docs/HANDOVER.md`。
> 目标：任何人在任何时刻中断，接手者都能在 5 分钟内知道「什么在哪、谁负责、下一步做什么、不许动什么」。

## 1. 项目是什么

星巢（StarNest）是一个**完全本地运行的私人 AI 工作台**：统一接入本地模型与厂商 API，提供对话、文档、代码、图像、视频、3D、桌宠与宿舍陪伴。

技术栈（单包，无 monorepo）：

| 层 | 技术 | 位置 |
| --- | --- | --- |
| 前端 | React 19 + Vite 7 + TypeScript（hash 路由，手写设计系统） | `src/web/` |
| 后端 | Fastify 5 + node:sqlite（Node 24 内置）+ SSE | `src/server/` |
| 共享领域模型 | 纯 TS（类型 / 厂商目录 / 角色与立绘 / 提示词） | `src/shared/` |
| 运行数据 | SQLite + 上传物 + 生成物 + 工作区 | `data/`、`workspace/`、`assets/` |

## 2. 启动与验证（Windows，本机 Node 不在 PATH）

本机 `node`/`pnpm` 不在 PATH，使用 DSH 运行时自带的可执行文件：

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$pnpm = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs'

# 安装依赖（正常不需要，除非 package.json 变了）
& $node $pnpm install

# 开发：后端 57301 + 前端 5173（代理 /api /media /pet-assets）
& $node $pnpm dev

# 生产：构建前端 → 后端直接托管 dist/web
& $node node_modules/vite/bin/vite.js build
& $node --use-system-ca --import tsx src/server/index.ts    # http://127.0.0.1:57301
# ↑ 本机证书链必须 --use-system-ca，否则调用厂商 API 会 UNABLE_TO_VERIFY_LEAF_SIGNATURE

# 提交前必过
& $node node_modules/typescript/bin/tsc --noEmit
```

也可以用仓库根目录的 `start.cmd`（自动找 Node、按需构建、打开浏览器）。

## 3. 目录地图（**新文件只能放进这些地方**）

```
G:\GPT_prj\ai\
├─ AGENTS.md                  ← 本文件（协作规则，必须维护）
├─ README.md                  ← 用户向说明（快速开始、功能、接入指南）
├─ package.json / tsconfig.json / vite.config.ts / pnpm-workspace.yaml
├─ start.cmd                  ← Web 版一键启动
├─ versions/                 ← 三个版本（**互相独立**）：amd-desktop/（台式 A 卡）/ nvidia-laptop/（笔记本 N 卡）/ universal/（全平台整合）
├─ apps/                     ← 各端外壳（业务逻辑仍在 src/）
│  ├─ desktop/               ← Electron 桌面壳（台式机与笔记本共用唯一一份）
│  └─ pwa/                   ← （可选）手机浏览器 PWA，与笔记本无关
│
├─ 版本档案：versions/<版本>/profile.json + README（用 STARNEST_PLATFORM 选择，默认 amd-desktop）
├─ dist-desktop/              ← 安装包产物（Setup.exe / Portable.exe / win-unpacked），不入库
├─ progress/                  ← 进度图片库（pages/qa/house/agent/comfy/desktop + README 索引）
├─ backups/                   ← 发布包备份，按日期时间建子目录（如 2026-11-27_2256/），已 gitignore
├─ src/
│  ├─ shared/                 ← 前后端共享，纯 TS，禁止 import React/Node API
│  │   ├─ types.ts            ← 全部领域类型（唯一事实来源）
│  │   ├─ catalog.ts          ← 厂商预设目录（新增厂商改这里）
│  │   └─ characters.ts       ← 9 位住客设定 + chibiSvg 立绘生成 + 每日日常定义
│  ├─ server/
│  │   ├─ index.ts            ← 启动、插件、静态托管、路由注册（**改动需谨慎**）
│  │   ├─ env.ts              ← 路径/端口常量（PATHS.*）
│  │   ├─ db.ts               ← SQLite 建表 + kv/settings/providers/activities
│  │   ├─ gateway.ts          ← 统一模型网关（OpenAI/Anthropic/Gemini/Ollama/mock 流式）
│  │   ├─ utils.ts            ← uid/now/clamp/safeName/resolveInside/sealSecret…
│  │   ├─ services/           ← 无路由的业务能力（assets/mediaJobs/mockArt/blender/extract…）
│  │   └─ routes/             ← 每个文件一个领域路由，默认导出 async (app) => {}
│  │                            companion-input.ts 是智能陪伴（读屏/代操作）路由
│  └─ web/
│      ├─ App.tsx             ← 应用外壳（侧边栏/顶栏/命令面板/桌宠挂载）
│      ├─ main.tsx            ← React 入口
│      ├─ lib/                ← api/router/appContext/pets 等无 UI 逻辑
│      ├─ components/         ← 跨页面复用组件（ui/icons/PetDock/ModelPicker/Markdown）
│      ├─ pages/              ← 每页一个文件，默认导出页面组件
│      └─ styles/             ← app.css（设计系统）+ 各模块自己的 *.css
├─ data/                      ← 运行时数据（**不要放源码**，不要提交大文件）
│  ├─ starnest.db             ← SQLite（会话/文档/任务/住客/设置）
│  ├─ uploads/                ← 用户上传的原始文件
│  ├─ media/{images,videos,renders}/ ← 生成物（对外 URL /media/...）
│  ├─ exports/                ← 导出的 Markdown 等（对外 URL /api/exports/...）
│  ├─ scripts/                ← 生成的 bpy 脚本
│  └─ backup/                 ← 写入前备份（代码工作区）
├─ workspace/                 ← 代码工作室沙箱根目录（用户自己的代码）
├─ assets/pets/               ← 桌宠素材包（外部授权素材，按需下载，见 docs/pets.md）
├─ docs/                      ← 文档（交接协议见第 7 节）
│  ├─ PROJECT_LAYOUT.md       ← 目录与数据流详解
│  ├─ REPO-LAYOUT.md          ← 桌面/移动/整合三端目录与构建（本文件配套）
│  ├─ AI-HANDOVER-PROMPT.md   ← 交给另一个 AI 的接手提示词（不含密钥）
│  ├─ HANDOVER.md             ← 当前状态板 / 下一步（**每轮工作结束必须更新**）
│  ├─ pets.md                 ← 桌宠素材来源与授权
│  ├─ modules/<module>.md     ← 每个模块的详细交接文档
│  └─ reports/<name>.md       ← 实机性能 / 收益报告（如 comfyui-perf-2026-11-26.md）
├─ scripts/                   ← dev/start/doctor/smoke/verify-ui/capture-screenshots/electron-dev/build-desktop/make-icon/fetch-pets/reset-demo-data/mock-comfyui
└─ .tmp/                      ← 临时文件（截图、调试产物），用完即删，已被 gitignore
```

**禁止**：在仓库根目录或 `src/` 里随手放截图、测试图片、临时 JSON、backup 文件、`*.log`。
所有临时产物放 `.tmp/`（验证完删除）；**进度/验收截图一律放 `progress/<分类>/`**（禁止写回 `docs/` 或仓库根），并在 `progress/README.md` 索引里登记；截图脚本默认输出 `progress/pages/`。

## 4. 模块所有权（写作用域）

一个文件同一时间只能有一个 owner 在改。接手时先看 `docs/HANDOVER.md` 的状态板。

| 模块 | 文件（独占） | 交接文档 |
| --- | --- | --- |
| 核心壳 / 对话 / 桌宠挂载 | `src/server/{index,db,gateway,env,utils}.ts`、`src/server/services/{assets,mediaJobs,mockArt}.ts`、`src/web/{App,main}.tsx`、`src/web/lib/**`、`src/web/components/{ui,icons,PetDock,ModelPicker,Markdown}.tsx`、`src/web/styles/app.css`、`src/web/pages/{Dashboard,Chat}.tsx`、`scripts/**`、根配置 | `docs/HANDOVER.md` |
| 文档 + 代码工作室 | `src/server/routes/{docs,code}.ts`、`src/server/services/{extract,office}.ts`、`src/web/pages/{Docs,Code}.tsx`、`src/web/styles/docs-code.css` | `docs/modules/docs-code.md` |
| 图像 + 视频 | `src/server/routes/media.ts`、`src/server/services/{imageAdapters,comfyui}.ts`、`src/web/pages/{Image,Video}.tsx`、`src/web/styles/media.css` | `docs/modules/media.md` |
| 3D 渲染 | `src/server/routes/three.ts`、`src/server/services/blender.ts`、`src/web/pages/Studio3D.tsx`、`src/web/styles/studio3d.css` | `docs/modules/studio3d.md` |
| 宿舍 + 桌宠面板 | `src/server/routes/companion.ts`、`src/web/pages/Dorm.tsx`、`src/web/components/{RoommateCard,PetPackPanel}.tsx`、`src/web/styles/dorm.css` | `docs/modules/companion.md` |
| 设置中心 | `src/web/pages/Settings.tsx`、`src/server/routes/providers.ts`、`src/web/styles/settings.css` | `docs/modules/settings.md` |
| 智能陪伴 / 独立输入 | `src/server/routes/companion-input.ts`、`src/server/services/independentInput.ts`、`src/web/pages/Companion.tsx`、`src/web/styles/companion.css`、`assets/independent-input/**` | `docs/modules/independent-input.md` |
| 桌宠素材管线 | `src/server/routes/pets.ts`、`scripts/fetch-pets.mjs`、`assets/pets/**`、`docs/pets.md` | `docs/pets.md` |

需要跨模块改动时：先在 `docs/HANDOVER.md` 记一条「接口变更」，再改共享文件；改共享类型必须同步通知（或自己补齐所有调用点）。

## 5. 代码约定

- **导入一律带 `.ts` / `.tsx` 后缀**（`allowImportingTsExtensions`），共享代码用相对路径，不要加路径别名（别名只在 `vite.config.ts` 里，服务端不认）。
- 后端路由文件格式：`export default async function xxxRoutes(app: FastifyInstance) { ... }`，由 `index.ts` 注册；不要自己 `listen`。
- 数据访问：直接 `import { db } from '../db.ts'` 写 SQL（`node:sqlite` 的 `DatabaseSync`），表结构变更用 `CREATE TABLE IF NOT EXISTS` 或 `ALTER TABLE`，并在 `docs/HANDOVER.md` 记录。
- 用户输入路径必须经 `resolveInside(root, rel)` 校验；上传文件走 `services/assets.ts`；生成物写 `PATHS.media/**` 并返回 `/media/...` URL。
- API 错误统一 `reply.code(4xx).send({ error: '中文说明' })`；不要返回英文堆栈。
- 前端：页面签名 `export default function XxxPage(_props: { params: URLSearchParams })`；请求走 `lib/api.ts`；复用 `components/ui.tsx` 组件与 `styles/app.css` 类；模块专属样式写进自己的 CSS 文件并在页面顶部 import。
- 不新增依赖前先问：能否用已有依赖（fastify、zod、mammoth、xlsx、pdfjs-dist、fflate、marked、dompurify、three）或原生 API 实现。要加依赖必须更新本文件与 README，并说明理由。
- 中文优先：界面文案、日志、注释都用中文；变量/函数名用英文。

## 6. 验证清单（改完必须做）

1. `tsc --noEmit` 通过（允许忽略其它 owner 正在改的文件的报错，但不能新增自己文件的错误）。
2. `vite build` 通过。
3. 后端能启：`& $node --import tsx src/server/index.ts`，`/api/health` 返回 ok。
4. 涉及 UI：用无头浏览器截图自检（模板见 `docs/HANDOVER.md`「截图命令」），确认没有白屏/布局崩坏。
5. 清理 `.tmp/` 与测试数据；不要留下测试会话、测试厂商、测试上传文件。

## 7. 交接协议（防止任务中断后文件混乱）

**每轮工作结束时**（或被中断前），必须做这三件事：

1. 更新 `docs/HANDOVER.md`：状态板对应模块的「状态 / 最后改动 / 下一步」，写清楚**当前是否可运行**。
2. 更新自己模块的 `docs/modules/<module>.md`：新增/修改的 API、数据结构、已知问题、下一步建议。
3. 如果新增了文件，回到本文第 3 节目录地图确认位置正确；如有新目录，更新 `docs/PROJECT_LAYOUT.md`。

**接手时**：读 `docs/HANDOVER.md` → 跑验证清单 → 只动自己模块的文件。发现别人留了半成品，先记录到 HANDOVER 再决定，不要直接覆盖。

## 7.5 上传协议（必读）

仓库上传/重置/回滚/多机同步的规则见 **`docs/GIT-PROTOCOL.md`**：三个版本目录边界、禁止上传的清单、
提交信息规范、上传前门禁、SSH 认证、从零重置与回滚步骤。**上传任何东西前先读它。**

## 8. 数据与隐私边界

- 全部数据本地：`data/`、`workspace/`、`assets/pets/` 不联网（除非用户配置的厂商 API 调用或主动下载素材）。
- API Key 存在 `data/starnest.db`，用 `utils.ts` 的 `sealSecret` 做了**混淆**（非加密）；接口只返回 `hasKey`/`keyPreview`，**永不回显明文**。
- 不要引入遥测/统计上报；`settings.telemetry` 固定 `false`。
- 外部素材（桌宠）授权见 `docs/pets.md`：CC BY-NC-SA 4.0，禁止商用，公开使用须署名。

## 8.5 编码与写文件注意（血泪教训）

- **禁止用 PowerShell 双引号 here-string / Set-Content 写 TS/JS 源码**：PowerShell 会把反引号当转义符、把 `${...}` 当变量插值，导致模板字符串损坏、构建失败。写代码一律用 `write`/`edit` 工具；必须用 shell 写文件时用**单引号 here-string**，并显式 UTF-8 无 BOM。
- **禁止用 PowerShell `Set-Content -Encoding UTF8` 写 `package.json`**：会带 BOM，Vite 解析失败；请用 `[IO.File]::WriteAllText(path, text, UTF8Encoding($false))`。
- 改完立即 `tsc --noEmit` + `vite build`，构建红不要继续叠改动。

## 8.6 资源安全：测试必须为桌面 + 远程控制预留内存（硬约束）

用户在本机通过远程控制查看工作台，**任何测试/引擎运行都不能把内存吃光导致桌面卡顿或远程断连**。

- **底线**：测试前后空闲物理内存必须保持 **≥ 12GB**（本机 30.8GB）；低于此值立即停重引擎、不启动新任务。查询：`Get-CimInstance Win32_OperatingSystem | % { [math]::Round($_.FreePhysicalMemory/1MB,2) }`。
- **同一时间只开一个重引擎**（Qwen / Swift / ComfyUI / Ollama runner），切换后冷却 30–60s。历史上 Wan2.2 全量权重 + 生成任务曾把空闲内存拉到 0GB 并触发 ROCm 僵尸进程，导致系统 OOM（2026-11-24 18:01）。
- **禁止在远程控制场景下实跑 Wan2.2 / 14B 视频生成**：改用静态校验（workflow 节点结构、参数范围、模型文件存在性）+ 文字日志作为证据；真实 GPU 出图只在用户明确允许且空闲内存充足时做。
- **长时/重内存测试前**：先记录基线空闲内存 → 设定超时 → 结束后确认内存回到基线附近并清理测试产物；任何异常（僵尸进程、显存上下文崩）先恢复环境的可用性再继续。
- 违反本条导致的远程断连属于不可接受故障，优先级高于「多跑一个测试」。

## 8.7 静默验收（自动审查必须遵守）

用户通过远程桌面看着工作台，**任何自动验收/测试都不许弹窗、不许出声**（曾出现过自动测试突然朗读、弹出窗口打断用户）。

做法（已内置，新增脚本必须沿用）：

| 手段 | 位置 | 作用 |
| --- | --- | --- |
| `STARNEST_HIDDEN=1` | `scripts/verify-all.mjs` 注入给所有子进程 | Electron 不显示窗口、`mute-audio` 开关打开 |
| `STARNEST_MUTE=1` | 同上 + `services/tts.ts` 的 `isTtsMuted()` | `/api/tts/status` 返回 `muted:true`；前端 `lib/tts.ts` 不自动播放 |
| `--mute-audio` | `verify-ui.mjs` / `capture-screenshots.mjs` / `smoke-agent.mjs` 的浏览器启动参数 | headless 浏览器也绝对静音 |
| `-WindowStyle Hidden` / `windowsHide:true` | 所有 `Start-Process` / `spawn` | 不闪控制台窗口 |
| 桌面壳自身 | `desktop/main.cjs` | `STARNEST_HIDDEN` 时 `app.commandLine.appendSwitch('mute-audio')`，主窗口不 show |

**新写测试脚本时**：必须自己设 `STARNEST_HIDDEN=1`/`STARNEST_MUTE=1`，浏览器一律加 `--mute-audio`，
不得调用会真正朗读的接口（SAPI 只合成 wav 文件，不朗读，已确认）。

## 9. 自主长程优化模式（仅在用户明确授权时启用）

当用户在指令里明确说「全自动 / 自主 / 长程优化 / 不用问我 / 一直做到最好」时：先加载 `autonomous-optimizer`
技能，按其中的契约执行——用 goal 跨轮续跑、每轮只做最小可验证改动、在根目录维护 `.dsh-optimization-log.md`、
同一阻塞连续 3 轮无进展才停。**没有明确授权时按第 1–8 节的常规协作流程走，本段不生效。**

图片预算：DSH profile 已把网关路由的 `maxRequestImages` 设为 18（`~/.dsh/profiles/desktop/cordis.patch.yml`）。
保留图片超限时宿主会自动把最旧图片卸载成占位文本并重试，属正常降级——不要原样重试、也不要因此停机。
