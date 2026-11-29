# 🌌 星巢 StarNest · 私人 AI 工作台

> 一个**基本跑在自己电脑上**的 AI 工作台：接入本地模型与各家厂商 API，一个界面里完成对话、文档、代码、图像、视频、3D 渲染，建模等功能，带着桌宠陪你干活。

<p>
  <img alt="stack" src="https://img.shields.io/badge/Node-%E2%89%A522.12-3c873a" />
  <img alt="stack" src="https://img.shields.io/badge/React-19-61dafb" />
  <img alt="stack" src="https://img.shields.io/badge/Fastify-5-000" />
  <img alt="stack" src="https://img.shields.io/badge/SQLite-node%3Asqlite-003b57" />
  <img alt="license" src="https://img.shields.io/badge/assets-CC%20BY--NC--SA%204.0-orange" />
</p>

---

## 目录

- [30 秒启动](#30-秒启动)
- [第一次打开做什么](#第一次打开做什么)
- [能力地图](#能力地图)
- [模型接入](#模型接入)
- [数据存在哪](#数据存在哪)
- [目录结构](#目录结构)
- [常见问题](#常见问题)
- [素材授权](#素材授权)
- [路线图](#路线图)

---

## 30 秒启动

**Windows 安装版（推荐）**：双击 `dist-desktop\StarNest-Setup-0.2.0.exe` 安装 → 桌面「星巢 StarNest」图标启动。安装版自带后端与前端，不依赖 Node，数据在 `%APPDATA%\StarNest`，常驻托盘，并会自动弹出透明置顶桌宠窗口。

**也可以直接用免安装版**：`dist-desktop\StarNest-Portable-0.2.0.exe`，双击即用。

**源码/开发模式**（Windows 最简单）：双击根目录的 `start.cmd`（自动找 Node、按需构建前端、启动并打开浏览器）。

命令行方式（本机 Node 不在 PATH 时用 DSH 运行时自带的）：

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$pnpm = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs'

& $node $pnpm install          # 首次
& $node scripts/start.mjs      # 生产模式：构建 + 启动 + 开浏览器
# 或者开发模式（前后端热更新）：
& $node $pnpm dev
```

打开 **http://127.0.0.1:57301**（开发模式用 http://127.0.0.1:5173）。

> 本机证书链需要系统 CA：Windows 上所有启动方式都已自动加 `--use-system-ca`。手动跑命令时请带上：
> `node --use-system-ca --import tsx src/server/index.ts`

环境自检：`node scripts/doctor.mjs`。

---

## 第一次打开做什么

1. **直接开聊** —— 内置「星巢演示引擎」完全离线，能跑通所有界面与流程（回复是模板化的，但链路真实）。
2. **接模型** —— 「设置 → 模型与厂商」里：
   - 云端：DeepSeek / 通义千问 / Kimi / GLM / 豆包 / 硅基流动 / OpenAI / Claude / Gemini … 填 Key 即可；
   - 本地：Ollama（`http://127.0.0.1:11434`）、LM Studio、vLLM/llama.cpp（OpenAI 兼容端点）；
   - 创作引擎：ComfyUI（图像/视频工作流）、SD WebUI（`--api`）、Blender（3D 渲染）。
3. **去小屋坐坐** —— 「宿舍」是一间会动的小屋：9 位住客各自绑定不同厂商模型，会自己走动、看书、喝茶，聊天时抬头回应你并冒气泡（昼夜氛围随真实时间变化）。
4. **领桌宠** —— 右下角常驻；`pnpm pet:fetch` 可下载 AI 角色动作包（见 [素材授权](#素材授权)）。
5. **让 AI 自己去查资料出图** —— 在对话里说「帮我生成游戏《少女前线》里面的 95 式角色的插画」：星巢会打开真实浏览器搜索 wiki、抓取角色设定与立绘参考、自动生成 ComfyUI 提示词并出图（需要 Edge/Chrome 与 ComfyUI；无 ComfyUI 时用演示引擎降级）。
6. **把小屋当壁纸** —— `#/house?wallpaper=1` 可放进 OBS 浏览器源；桌面版托盘菜单「小屋壁纸窗口」可全屏播放角色小屋。

---

## 能力地图

| 工作室 | 能做什么 | 接什么引擎 |
| --- | --- | --- |
| **对话** `/chat` | 多模型流式对话、附件（图片/文本）、人格切换、系统提示预览、token 统计 | 全部聊天厂商 + 本地模型 |
| **文档** `/docs` | PDF/Word/Excel/PPT/Markdown 正文抽取、摘要、大纲、翻译、重写、结构化抽取、导出 Markdown | 任意聊天模型 |
| **代码** `/code` | 工作区文件树/编辑/保存、AI 讲解与补丁、运行 Python/JS/TS 脚本 | 任意聊天模型（代码特化更好） |
| **图像** `/image` | 文生图、参考图重绘、批量出图、画廊与历史任务 | ComfyUI / SD WebUI / OpenAI 兼容 / 演示引擎 |
| **视频** `/video` | 文生视频、参考图生视频、任务队列与取消 | ComfyUI 视频工作流 / 厂商 API（可扩展） |
| **建模** `/3d` | 自然语言 → bpy 脚本 → Blender 无头渲染，可编辑脚本 | Blender（未装则演示预览） |
| **小屋（宿舍）** `/dorm` | 「会动的小屋」：fish-house 同构视频/sprite 舞台、可导入主题包、角色节点图状态机、气泡模型现写、主题切换（官方视频主题 + 9 位 AI 角色）；画布编辑器 | 各住客绑定的厂商模型 |
| **画廊** `/gallery` | 生成物集中浏览：类型/引擎/关键词筛选、大图预览、参数复用、重试、批量删除 | — |
| **设置** `/settings` | 厂商增删改测、默认模型、创作引擎（ComfyUI/Blender）、联网创作 Agent、外观称呼、桌宠、数据目录 | — |

全局：`Ctrl+K` 命令面板跳转、`Ctrl+1..9` 快速切页、桌宠可拖动/点击说话、主题四套（aurora / midnight / sakura / forest）。

### 界面预览

| | |
| --- | --- |
| ![今日](progress/pages/dashboard.png) | ![对话](progress/pages/chat.png) |
| **今日**：状态、快捷入口、小屋在场角色、模型状态 | **对话**：多模型流式对话、人格、附件 |
| ![图像](progress/pages/image.png) | ![宿舍](progress/pages/dorm.png) |
| **图像**：参数面板、结果舞台、历史与画廊（ComfyUI 本地引擎条） | **小屋**：角色动作全屏场景 + 桌宠换肤 |

更多进度截图见 [progress/](progress/)（页面 / 小屋 / Agent 流水线 / ComfyUI / QA / 桌面实装）。

### 质量自检

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node scripts/doctor.mjs        # 环境自检（Node/依赖/端口/本地引擎/素材）
& $node scripts/smoke.mjs         # 端到端冒烟（对话/文档/图像/视频/3D/宿舍/桌宠）
```

当前版本实测：`tsc --noEmit` 0 error、`vite build` 通过、冒烟 **15/15 通过**。

---

## 本地模型与真实出图（已实测，2026-11-24）

- **本地大模型（Ollama）**：已在 R9700 32G 机器上装好 Ollama 0.40.17，`qwen3:8b` / `qwen3:0.6b` 可用；实测 `100% GPU`、prompt 624 tok/s、eval 242 tok/s。在设置页「本地引擎」里可直接同步本地模型并选择对话，无需任何云端 Key。详见 [docs/modules/local-models.md](docs/modules/local-models.md)。
- **真实 ComfyUI 出图**：CPU 版 ComfyUI 0.46 + AnythingV5（SD1.5 动漫）实测出图成功——768×1024 / 20 步耗时约 **311 秒**，产物见 [progress/comfy/real-sdxl.png](progress/comfy/real-sdxl.png)。AMD GPU 路线需 ZLUDA/ROCm，当前走 CPU；CPU 下建议 512×512 / 4–8 步，或走媒体 API 的 `params.timeoutSec` 放宽超时。
- **联网创作 Agent 真实端到端**：一句话「帮我生成《少女前线2：追放》95 式角色的插画」→ 真实浏览器打开萌娘百科 → 抓正文与立绘参考 → 本地/云端模型写提示词 → 真实 ComfyUI img2img 出图，**7 步全 done、38 秒**，证据见 [progress/agent/agent-real-comfy.png](progress/agent/agent-real-comfy.png)。
- **安装包**：`dist-desktop/StarNest-Setup-0.2.0.exe`（NSIS，约 206MB）与便携版 `StarNest-Portable-0.2.0.exe`（约 194MB）；安装后主窗口 / 桌宠 / 小屋壁纸三窗口均实装验证通过。

### 动漫角色插画生成（已迭代验收）

同一套「星巢 → ComfyUI」工作流，用真实 SDXL 模型 **Animagine XL 3.1**（832×1216 / 26 步 / CFG 6.5）连续生成 3 张候选并拼图对比：

![StarNest 动漫角色插画三候选拼图](progress/comfy/anime-95-montage.png)

- 结果：人物/服装/眼睛/构图质量可用；「少女前线 95 式」可通过角色 tag（黑长直、红瞳、中式服装、95 步枪）得到风格化近似，**精确角色一致性**请用 Agent 的 img2img（参考图=wiki 立绘）或给模型挂角色 LoRA。
- 速度：CPU 出图约 **13 分钟/张**（SDXL，832×1216/26 步）；512×512 快速试稿约 1 分钟。提示词工程与参数经验见 [docs/modules/comfyui.md](docs/modules/comfyui.md) §10.9–10.10。
- 成品图：[anime-95-a.png](progress/comfy/anime-95-a.png)（立绘）· [anime-95-b.png](progress/comfy/anime-95-b.png)（动态全身）· [anime-95-c.png](progress/comfy/anime-95-c.png)（特写）。

## 模型接入

所有厂商都是**同一条网关**（`src/server/gateway.ts`），已适配四种协议：

| 协议 | 适配 `kind` | 覆盖 |
| --- | --- | --- |
| OpenAI 兼容 | `openai` | DeepSeek、Qwen、Kimi、GLM、豆包方舟、SiliconFlow、OpenRouter、vLLM、LM Studio… |
| Anthropic Messages | `anthropic` | Claude |
| Gemini generateContent | `gemini` | Gemini / Imagen |
| Ollama 原生 | `ollama` | 本地 Ollama |

新增厂商：设置页点「添加厂商」选内置预设，或填自定义 `name/kind/baseUrl/models`；也可以直接改 `src/shared/catalog.ts` 的 `PROVIDER_PRESETS`。

- 模型能力用 `capabilities` 标注：`chat / vision / reasoning / code / image / video / mesh / embed / audio`，各工作室按能力过滤可选模型。
- 推理模型（DeepSeek-R1、o 系列等）返回的思考内容会显示在「思考过程」折叠区。
- 视觉：消息里的图片会以 base64 内联给支持 `vision` 的模型；不支持的模型会自动提示。
- 超长对话：服务端保留最近 30 条消息、按字符预算裁剪后再发给模型。

### 本地 ComfyUI（图像 / 视频，调用本机显卡）

星巢把 ComfyUI 当作本地推理引擎，**工作流在本机显卡上跑，图片/视频原始文件不出本机**：

1. 安装并启动 ComfyUI，默认地址 `http://127.0.0.1:8188`；
   - **AMD Radeon AI PRO R9700 32G** 建议用 ZLUDA / DirectML 版 ComfyUI（Windows），或 Linux + ROCm；详见 [docs/modules/comfyui.md](docs/modules/comfyui.md)。
2. 在 ComfyUI 里搭好工作流 → **Save (API Format)** 导出 JSON → 放进 `data/comfy-workflows/`，或在「图像→工作流 JSON」里直接粘贴保存。
3. 设置 → 厂商 → ComfyUI：Base URL 填 `http://127.0.0.1:8188` 并启用。
4. 回到图像/视频工作室：引擎条会显示 **显卡名称 + 显存占用 + checkpoint 列表**，选模板、填提示词即可出图/出片。

内置模板：`sdxl-t2i`、`sdxl-img2img`、`flux-t2i`、`wan-t2v`（可按本机模型名在模板 JSON 里改）。占位符 `{{PROMPT}} {{NEGATIVE}} {{SEED}} {{WIDTH}} {{HEIGHT}} {{STEPS}} {{CFG}} {{BATCH}} {{IMAGE}} {{DURATION}} {{FPS}}` 会自动替换；模板里没有占位符时会自动把提示词注入 `CLIPTextEncode` 节点。

> 没有显卡/没装 ComfyUI 也能验证整条链路：`node scripts/mock-comfyui.mjs`（假引擎，8198→8188 同理），把 ComfyUI Base URL 指过去即可；或者直接用内置演示引擎。

---

## 数据存在哪

**全部在本机，不联网、不上报**（除你自己配置的厂商 API 与主动下载素材）。

```
data/starnest.db     会话、文档、媒体任务、住客状态、设置（含 API Key，混淆存储）
data/uploads/        你上传的原始文件
data/media/          生成的图片 / 视频 / 渲染图
data/exports/        导出的 Markdown
data/backup/code/    代码工作区写入前备份
workspace/           代码工作室沙箱（你自己的代码）
assets/pets/         桌宠素材包（外部授权素材，按需下载）
```

备份：直接复制 `data/` + `workspace/`。重置：停服后删 `data/starnest.db*` 即可（会重新播种）。

> API Key 只做**混淆**（`sealSecret`），不是加密；接口只返回 `hasKey` 与 `keyPreview`，永不回显明文。不要把 `data/` 提交到公开仓库。

---

## 目录结构

```
src/shared/     领域类型、厂商目录、9 位住客设定与 SVG 立绘
src/server/     Fastify：routes（HTTP）、gateway（模型网关）、services（能力）、db（SQLite）
src/web/        React：pages（工作台各页）、components（设计系统）、lib（请求/路由/桌宠）
docs/           交接文档（PROJECT_LAYOUT / HANDOVER / modules / pets）+ screenshots 截图归档
scripts/        start / dev / doctor / smoke / fetch-pets / reset-demo-data
```

更详细的规则、模块归属、交接流程见 **[AGENTS.md](AGENTS.md)**（给下一个接手的 AI/开发者）与 **[docs/PROJECT_LAYOUT.md](docs/PROJECT_LAYOUT.md)**。

---

## 常见问题

**Q：白屏 / 前端没构建？**
`node scripts/start.mjs` 会自动构建；手动方式：`node node_modules/vite/bin/vite.js build`，然后重启后端。

**Q：厂商接口报证书错误（UNABLE_TO_VERIFY_LEAF_SIGNATURE）？**
本机证书链需要系统 CA：启动时加 `--use-system-ca`（start.cmd / scripts/*.mjs 已内置）。

**Q：57301 端口被占用？**
`$env:STARNEST_PORT=57302` 换端口；或停掉占用进程。只杀监听该端口的进程，不要批量结束 node。

**Q：没有独立显卡，能用吗？**
能。图像/视频/3D 都有演示引擎；接本地引擎时 CPU 也能跑 SDXL/Blender EEVEE（慢），或改用厂商云端 API。

**Q：桌宠没有动画？**
运行 `pnpm pet:fetch`（或宿舍 → 桌宠素材 → 下载素材）后刷新；未下载时使用内置 SVG 立绘。素材 **禁止商用**。

**Q：怎么让其他 AI 接手继续开发？**
先读 `AGENTS.md` → `docs/HANDOVER.md`（状态板 + 下一步）→ 对应 `docs/modules/*.md`，然后按验证清单跑一遍。

---

## 素材授权

- **桌宠动作素材**：[hunmer/aboutme-pets](https://github.com/hunmer/aboutme-pets)，基础立绘来自 [lokicorvus/crosspet](https://github.com/lokicorvus/crosspet)，部分动作来自 [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)。授权 **CC BY-NC-SA 4.0**：署名、**禁止商用**、相同方式共享。素材不随代码分发，按需下载；详见 [docs/pets.md](docs/pets.md)。
- **内置立绘 / 界面 / 图标**：本项目代码生成，无第三方素材。
- **模型与厂商**：各家名称与商标归其所有者；调用产生的内容与费用由你的账号承担，输出需遵守对应厂商的使用条款与内容政策。

## 路线图

- [x] Electron 桌面壳：透明置顶桌宠窗口 + 系统托盘 + Windows 安装包
- [ ] 厂商异步视频 API（可灵/即梦/Runway）与 ComfyUI 视频工作流内置模板
- [ ] 图像工作室：图生图蒙版、LoRA 选择、风格库、批量提示词
- [ ] 对话：多模型并排对比、消息编辑重发、会话分支
- [x] 小屋：fish-house 同构主题包/画布/状态机/壁纸页/9 角色主题
- [ ] 小屋：室友间互动事件、语音（TTS）、更多场景/家具、回忆册导出
- [x] 联网创作 Agent：浏览器搜索 wiki → 提取立绘 → 自动提示词 → ComfyUI 出图
- [ ] Agent：多来源交叉校验、结果落库到会话、批量角色插画队列
- [ ] MCP / 工具调用：让模型直接操作文档、代码、媒体任务

文档总索引见 [docs/INDEX.md](docs/INDEX.md)（模块文档 / 验收脚本 / 本地模型指南 / 进度图库）。\n\n## 一键全量验收（推荐改完代码先跑）

```powershell
# 会依次跑：类型检查 → 前端构建 → 13 页 UI → 接口冒烟 → 小屋冒烟 → 提示词链路 → 本地模型 provider 同步
node scripts/verify-all.mjs

# 追加联网创作 Agent（离线夹具，不联网）
node scripts/verify-all.mjs --agent\n\n# 打包（会先跑全量验收，全绿才继续）\nnode scripts/build-desktop.mjs --web --verify\nnode node_modules/electron-builder/cli.js --win --config desktop/electron-builder.yml
```

- 脚本退出码 0 表示全绿；`--skip=ui` 可跳过某一步（可重复）。
- 本地模型 provider 验证走 8000/8080 的 mock 端点，**不需要真机加载 Qwen/Swift**，32GB 内存机器也能跑。
- 跑 UI/冒烟会开无头浏览器；低内存时建议先停 ComfyUI/大模型（引擎页「停止」）。

## 本地大模型（Qwen3.8-27B / Swift-1.5）

你机器上 `C:\DSH_prj\R9700_model` 控制台管理的两个本地后端已接入星巢引擎工作台（侧栏「本地引擎」）：
启动/停止/切换、自动同步 OpenAI 厂商、与 ComfyUI 显存互斥、内存守卫都已完成。
完整操作与排错见 **[docs/LOCAL-MODELS-SETUP.md](docs/LOCAL-MODELS-SETUP.md)**。

- Qwen3.8-27B：`http://127.0.0.1:8000/v1` · 192K · 冷启动约 6m32s · 需 ≥20GB 空闲内存
- Swift-1.5：`http://127.0.0.1:8080/v1` · 256K+视觉 · 约 50s · 需 ≥26GB 空闲内存
- 两者与 ComfyUI GPU 同一时间只能保留一个；出图前建议 ≥6GB 空闲。
