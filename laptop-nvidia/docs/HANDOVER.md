# 交接状态板（HANDOVER）

> 每轮结束更新；接手者从这里开始，5 分钟内判断「能不能跑、哪里有坑、下一步做什么」。
> 发布说明见 [RELEASE.md](RELEASE.md)；**目标达成（2026-11-24 15:1x）：13 页 UI/小屋/Agent/GPU/引擎工作台/安装包（最新构建 2026-11-24 21:29，含 verify-all 预检与 Agent sheet 模式）全部验收。**\n> **最后更新：2026-11-26 21:3x（R51–R56 全部完成：智能陪伴页 #/companion + 语音输入 + i2v 元数据校准 + GPU hang 手册 + 安装包重打；tsc 0 / build 通过 / verify-ui 14/14 / verify-all 8/8；静默实装验证通过；内存全程 ≥20GB 守住远程控制底线）**

## 一、当前状态（可交付）

| 项 | 状态 |
| --- | --- |
| **Windows 安装包（最新构建 2026-11-27 22:47/22:49，桌宠轻奢自适应输入框+三角对准头中心；旧包已清空，可直接开源上传）** | ✅ `dist-desktop/StarNest-Setup-0.2.0.exe`（215,959,514B，NSIS，x64）+ `dist-desktop/StarNest-Portable-0.2.0.exe`（203,986,115B）；`dist-desktop/` 仅这两个 exe + blockmap，无旧包/重复目录；打包前 `verify-all` 8/8；bundle `index-CK0ENp0h.js` 校验通过。⚠️ 用户当前运行的旧安装版需手动重装/重启才生效 |
| Web 版 | ✅ `node --use-system-ca --import tsx src/server/index.ts` → http://127.0.0.1:57301（当前实际运行中） |
| 桌面壳（开发） | ✅ `node scripts/electron-dev.mjs`（主窗口 + 托盘 + 透明置顶桌宠 + 小屋壁纸窗口） |
| 类型 / 构建 | ✅ `tsc --noEmit` 0 error；`vite build` 成功（JS ≈861KB / CSS ≈166KB，含 three 动态分包） |
| 页面 UI 校验 | ✅ `node scripts/verify-ui.mjs` **14/14**（今日/对话/文档/代码/图像/视频/3D/宿舍/设置/小屋/画廊/引擎/**智能陪伴**/桌宠） |
| 接口冒烟 | ✅ `node scripts/smoke.mjs` **15/15** |
| 小屋冒烟 | ✅ `node scripts/smoke-house.mjs` **10/10**（真机 57301） |
| Agent 冒烟 | ✅ `node scripts/smoke-agent.mjs` **28/28**（--no-network；含真实网络时 29/29） |
| **引擎工作台** /engines | ✅ 一键启动/停止完整 ComfyUI（自动补 --cpu、自动同步创作引擎 Base URL）与 Blender GUI；内嵌 ComfyUI 原生界面自定义工作流/调参；模板管理/参数速查/日志 |\n| 视觉 QA | ✅ 四组全部**发布就绪**（docs-code-chat-gallery 10:36 / life 10:47 / media / 3D-house，P1=0/P2=0）；`docs/modules/qa-visual.md`；剩余 P3 已收敛（本轮又修：agent-mode-chip 对比度 13.85:1、chip.warn 5.9:1、桌宠穿透开关、会话自动选中、assistant 发言人标签、宿舍选中态、设置标题字号、历史折叠） |
| **智能陪伴 / 独立输入** | ✅ `#/companion` 页 + 上游 MIT `dsh-independent-input` sidecar（UIA/窗口消息，**不移动真实鼠标、不抢焦点**）；`GET/PATCH /api/companion/input`、`POST .../input/action`（12 action，click/type/key/scroll/drag 必带 hwnd，physical 禁用）、`GET .../input/windows`、`GET .../shots/:file`、`POST /api/companion/observe`（**R72 真看图**：截图 data URL 喂视觉模型 qwen2.5vl:3b，`vision:true` 标注来源，无视觉能力才退回标题）。默认关闭；Ctrl+Alt+Q 暂停。**R73 长期记忆**：`memories` 表 + `services/memory.ts`，pet/chat 注入 top 记忆、用户「记住/偏好」自动沉淀、observe 真看图沉淀；CRUD `/api/dorm/long-memories`（与旧 UI 回忆分开）。**R74 主动发言**：`POST /api/dorm/pet/proactive` 按时间+工程+记忆+观察生成气泡，桌宠每 6 分钟轮询（可关）。**实机验证**：status 读到前台 WorkBuddy、windows 列出真实窗口、observe 161ms 出结果。见 `docs/modules/independent-input.md` |
| 语音输入 | ✅ 聊天输入框「语音」按钮（Web Speech API，零依赖）；实时识别气泡 + 文字追加进草稿；桌面桌宠就地对话也带语音按钮；隐私文案如实标注「音频经 Edge/Chrome 语音服务处理」。组件 `src/web/components/VoiceInputButton.tsx`，CSS 在 `app.css` |
| **ComfyUI 模型补齐 + 实机验证** | ✅ R58 补齐 7 个缺失模型（FLUX 4 + Wan14B 3，共 ~48GB）；R64 实机跑通：`flux-t2i` 1024²/20 步 **42s**（显存 26.3GB）、`wan22-5b-t2v` 96 帧 **215s**（显存 16.2GB），`wan-t2v` 14B 96 帧可跑但极慢（126s/步，已中断）。修复 FLUX 模型目录放置错误（→ diffusion_models）。**性能报告 `docs/reports/comfyui-perf-2026-11-26.md`**；全程空闲内存 ≥15GB、无 OOM/僵尸 |
| **Qwen 本地小模型** | ✅ 新增 `qwen3:4b`（轻量对话）+ `qwen2.5vl:3b`（视觉，跑图片理解），已注册进 ollama provider（共 6 模型）。Ollama 服务需 `ollama serve` 常驻。 |
| **R9700 高速引擎 WHIRL** | ⚠️ 调研 + 实测：CLI 模式 `whirl.exe chat` 用 Qwen3.8-27B Q4_K_M 在 R9700 达 **171 tok/s**（Ollama 8B 仅 93 tok/s），设备识别正常。**server 模式 `/v1/chat/completions` 输出乱码**（chat template 问题），暂不接入星巢。WHIRL 在 `C:\whirl`，模型在 `G:\whirl-models`。见 `docs/modules/engines.md` 附 |
| 安装版数据目录 | `%APPDATA%\StarNest\`（日志 `logs/main.log`、`logs/server.log`） |

## 二、真实引擎矩阵（本机实测）

| 引擎 | 状态 | 实测证据 |
| --- | --- | --- |
| **Ollama 本地大模型** | ✅ 已装 0.40.17，`qwen3:8b`(4.87GB) / `qwen3:0.6b` | R9700 **100% GPU**、prompt 624 tok/s、eval 242 tok/s；星巢 `/api/chat/stream` 真实中文回复（0.6b 2.85s / 8b 9.6s）；设置页「同步本地模型」可用 |
| **Qwen3.8-27B（本地 · 8000）** | ✅ 真机可用（ops-lab 2026-11-24）：vLLM+radiance/WSL2 Docker，模型 id `qwen3.8-27b`，192K，**启动 6m32s**，显存 28GB；中文流式热态 TTFT 0.29s / 16.6 tok/s | `控制台\config\models.json`；`docs/modules/remote-models.md`；证据 `progress/local/qwen27b-verify.png` |
| **Swift-1.5（本地 · 8080）** | ✅ 真机可用（ops-lab 2026-11-24）：Strata 原生 Windows，模型 id `swift-1.5-iq3_xxs`，256K + 视觉，**启动 50s**，显存 27.4GB / RAM 30.4GB；关思考 TTFT 0.48s、预热后 55 tok/s | 同上；证据 `progress/local/swift-verify.png` |
| **ComfyUI 本地出图** | ✅ CPU 版 0.46（`G:\ComfyUI-CPU`）+ **Animagine XL 3.1 SDXL（6.46GB，fp16）** | 1024×1024 / 20 步 = **731s** → `progress/comfy/real-sdxl-1024.png`；512×512/4 步试稿 60s；`--use-pytorch-cross-attention --fp16-unet --fp16-text-enc` 提速；`params.timeoutSec`（30–3600s）；动漫角色提示词/参数经验见 `docs/modules/comfyui.md` §10.9 |
| **Blender 3D 渲染** | ✅ 4.2.23 LTS（`G:\Blender\blender-4.2.23-windows-x64`） | 真实 EEVEE 1280×1280/32 采样 **14.7s**，批量 2/2（4.5s/3.9s）；`/api/3d/status` state=ready；截图 `progress/pages/studio3d-real*.png` |
| **角色素材包** | ✅ 浏览器多源抓取（萌娘/GFWiki/Bing 图/百科）→ 30 张可用图 + 17k 字设定 + profile.md；Agent 可按素材包生成；开源方案检索 API/CLI |\n| **联网创作 Agent（真实端到端）** | ✅ | 一句话「生成《少女前线2：追放》95 式插画」→ bing → 真实 Edge 打开萌娘百科 → 正文+2 张立绘 → 提示词 → **真实 ComfyUI img2img 出图**，7/7 步、**38s**、demo=false → `progress/agent/agent-real-comfy.png`；本地 Ollama 版同一链路 24s 通过 |\n| **动漫角色插画（SDXL 直出）** | ✅ 角色一致性 v2：官方立绘 img2img（denoise 0.45–0.55）可高保真复刻 95 式（金瞳/蓝头花/黑发箍/白裙蓝结/黑过膝袜），证据 `progress/comfy/fidelity/fidelity-v2-montage.png`；原｜ Animagine XL 3.1 / 832×1216 / 26 步 / CFG6.5：A/B/C 三候选拼图 `progress/comfy/anime-95-montage.png`；单张约 13 分钟（CPU）；精确角色一致性需 img2img 参考图或 LoRA（`docs/modules/comfyui.md` §10.9–10.10） |
| AMD R9700 GPU（ComfyUI） | ✅ **已打通（原生 ROCm，2026-11-24 13:0x）** | 新增独立实例 `G:\ComfyUI-ROCm`（venv + `torch 2.15.0+rocm10.1.0` + gfx1201 kernel，**不动 CPU 实例**），端口 **8191**；`/system_stats` = `cuda:0 AMD Radeon AI PRO R9700 : native`（31.86GiB）；**1024²/20 步 6.0s**（CPU 731s，≈122×）、512²/4 步 1–2s、832×1216/26 步 7.0s；证据 `progress/comfy/gpu-attempt.png` + `gpu-sdxl-1024.png`；步骤/踩坑见 `docs/modules/amd-gpu.md`，复现脚本 `scripts/try-amd-gpu.ps1` |
| **ComfyUI 角色设定图 / 三视图** | ✅ 模板 `sdxl-char-sheet` / `sdxl-char-sheet-batch` + 提示词模板 `character-sheet-3view`，新增占位符 `{{SCALE_WIDTH}}/{{SCALE_HEIGHT}}`（参考图保持比例、最长边 1216） | CPU 8190 真机 5 组实验：**单图 img2img 出不了三视图**（0.45/0.55/0.65 均只是单幅人像）；**把插画平铺成三格再 img2img** 可稳定出「正面 + 侧面」，参考图是全身时能出全身三视图，背面只在半身批次里偶然出现一次；一次 4 张 1553s、单张 ~409s；首选图 `progress/comfy/char-sheet-95.png`，对比图 `progress/comfy/char-sheet-montage.png`，结论 `docs/modules/comfyui.md` §14；**live 57301 重启后已带 12 模板 / 7 preset / 7 示例**（含新示例 `sdxl-char-sheet-charturn`），并用临时 app.inject 跑通工作台链路端到端（官方立绘→三视图，607s）；**社区多视图 LoRA（charturn）路线在 R9700 GPU 8191 跑通：1216×832/26 步 24s（热 12s）出含真背面的四视图** → `progress/comfy/char-sheet-gpu-r9700.png`；⚠️ CPU 8190 实例在 18:01 整机 OOM 后停机未重启（32GB 内存机器别同时开两个引擎），live provider 已指向 8191（在线） |

## 三、模块状态板

| 模块 | 状态 | 主要文件 | 交接文档 |
| --- | --- | --- | --- |
| 核心壳 / 对话 / 首页 / 桌宠 | ✅ 多模型流式、人格、Agent 自动触发、批量创作卡片、移动端抽屉（遮罩/X/Esc）、会话标题去重、append-message API、桌宠点击/拖拽/右键菜单/常显工具；**桌宠名默认跟随当前 AI 模型**（`petNameMode: model\|roommate`）；**桌面桌宠就地对话**（**单击桌宠直接弹出简约轻奢输入框**（奶油白半透 + 1px 柔边 + 软阴影、按钮去黑边低对比）、**随文本自动增高变宽**（30→96px / 288→440px）、气泡三角 `left:50%` **永远对准桌宠头中心**、流式布局排在桌宠上方**不遮挡立绘**、弹出时只留一个对话框、点外部/失焦自动关闭、右键出菜单；输入框内 2 个小图标按钮 📁 工程 / ✕ 关闭，回复才冒出顶部气泡；文本 + 语音输入 + **工程文件夹绑定**：`/api/dorm/pet/workspace(s)`，对话带 `workspace` 参数只注入目录结构+README 摘要；IPC 扩窗 312×468 / 关闭恢复 280×320，记录 `pet.chat.desktop` / `pet.workspace.desktop`） | `web/{App,main}.tsx`、`pages/{Dashboard,Chat,PetWindow}.tsx`、`components/{PetDock,VoiceInputButton,ui,ModelPicker,Markdown}.tsx`、`web/lib/petName.ts`、`server/{gateway,db,index,chat}.ts`、`desktop/{main.cjs,preload.cjs}` | 本文件 |
| 智能陪伴 / 独立输入 | ✅ 读屏→建议→代操作闭环；sidecar 实机跑通（R51） | `server/routes/companion-input.ts`、`server/services/independentInput.ts`、`web/pages/Companion.tsx`、`web/styles/companion.css`、`assets/independent-input/**` | `docs/modules/independent-input.md` |
| 文档 + 代码 | ✅ 多格式导出（md/txt/json + 原文对照）、PDF OCR 引导/自动分段、xlsx 元信息、多文件 diff（预览/真实写盘/冲突整批不写）、工作区 mkdir/rename/copy/删除（zip 备份）、轻量语法高亮（多语言、性能保护）、行号 | `pages/{Docs,Code}.tsx`、`routes/{docs,code}.ts`、`services/{extract,office}.ts` | `docs/modules/docs-code.md` |
| 图像 + 视频 | ✅ ComfyUI 引擎条（状态/模板/模型分组/推荐参数/队列面板/工作流编辑/示例导入）、提示词模板库、`?ref/?prompt/?job` 深链、视频 mime 分支、画廊深链 | `pages/{Image,Video}.tsx`、`components/{ComfyPanel,PromptLibrary}.tsx`、`routes/media.ts`、`services/{comfyui,imageAdapters}.ts` | `docs/modules/media.md` |
| 创作画廊 | ✅ 类型/厂商/引擎筛选、排序升降、标签快捷条、提示词库（标签/批量/导入导出）、预览、参考图/重试/批量删除、导出 Markdown 存文档 | `pages/Gallery.tsx`、`components/gallery/*` | `docs/modules/media.md` |
| 3D 渲染 | ✅ Blender 五状态检测、脚本模板库（4 套哨兵替换）、真实渲染、批量队列+批次历史、GLB/OBJ 预览（three 动态分包）、重跑/复制脚本/下载 | `pages/Studio3D.tsx`、`routes/three.ts`、`services/blender.ts` | `docs/modules/studio3d.md` |
| 小屋（fish-house 同构） | ✅ 主题包导入/导出/URL 导入/市场、画布编辑器（拖拽/连线/撤销重做/缩放/素材库/warnings 角标）、状态机（wait/phone/both/action、60s idle、loop_end、多分支选路、`_return_to` 回场）、SSE/重连、气泡、壁纸页（contain/cover）、10 套主题、聊天联动 | `pages/{Dorm,House}.tsx`、`components/house/*`、`routes/house.ts`、`services/house/*` | `docs/modules/house.md` / `house-ui.md` |
| 宿舍陪伴 | ✅ 桌宠皮肤映射、室友互动事件、今日小屋卡、回忆筛选/删除、省电暂停、截图保存 API、随机事件 | `pages/Dorm.tsx`、`components/{RoommateCard,PetPackPanel}.tsx`、`routes/companion.ts` | `docs/modules/companion.md` |
| 设置中心 | ✅ 厂商分组/测试/同步本地模型、本地引擎小节（Ollama/ComfyUI）、ComfyUI 推荐参数、数据维护分类清理、导入导出差异预览、小屋运行时诊断（autoActivity 四档/分页） | `pages/Settings.tsx`、`routes/providers.ts` | `docs/modules/settings.md` |
| 联网创作 Agent | ✅ 浏览器 CDP、搜索源、wiki 抽取、提示词安全、ComfyUI img2img、批量（≤5）、runs/batches 持久化、取消、缓存、缩略图/来源/成品卡片、写入会话/归档 | `routes/agent.ts`、`services/browser/*`、`components/agent/*` | `docs/modules/agent.md` / `agent-ui.md` |
| 本地模型 | ✅ Ollama 安装/模型/GPU 指标/设置同步/故障排查 | — | `docs/modules/local-models.md` |
| **本地大模型（Qwen/Swift）** | ✅ **真机启停 + 接口验收**（2026-11-24 17:1x，ops-lab）：Qwen3.8-27B（8000，6m32s 启动）与 Swift-1.5（8080，50s 启动）均拉起成功、中文流式可用；显存 28/27.4GB 单卡互斥实测；ComfyUI 8191 恢复并真实出图 12.8s。⚠️ **18:01 因内存耗尽发生系统 OOM（DSH 被杀，Event 2004）**；Swift 经 `/api/engines/swift15/*` 全流程通过（38.3s + `swift-local` provider + 网关对话 22.6s），**Qwen 的星巢 API 端到端联调按指令推迟**（空闲内存仅 14.7GB；见 `remote-models.md` §7.2/7.3） | `C:\DSH_prj\R9700_model\控制台`（仓库外）、`progress/local/*` | `docs/modules/remote-models.md` |
| AMD GPU 加速（ComfyUI） | ✅ 原生 ROCm Windows（`torch 2.15.0+rocm10.1.0` + gfx1201），独立实例 8191，1024²/20 步 6.0s；CPU 实例 8190 未动 | `G:\ComfyUI-ROCm`（仓库外）、`scripts/try-amd-gpu.ps1` | `docs/modules/amd-gpu.md` |
| 视觉 QA | ✅ 四组 QA 收口（P2 清零） | `progress/qa/**` | `docs/modules/qa-visual.md` |

## 四、已知问题 / 注意事项

1. **安装包（最新构建 2026-11-24 21:29，含 verify-all 预检与 Agent sheet 模式）未签名**：electron-builder 跳过签名；Windows SmartScreen 会提示「未知发布者」，属预期。
2. **证书链**：Node 联网必须 `--use-system-ca`（start.cmd / scripts 已内置），否则 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`。
3. **`ELECTRON_RUN_AS_NODE=1` 污染**：从 DSH 终端启动 Electron 前必须删除该变量（`electron-dev.mjs` 已处理）；桌面快捷方式启动不受影响。
4. **PowerShell 写源码禁忌**：禁止用双引号 here-string 写 TS（反引号/`${}` 会被解释导致构建失败）；详见 `AGENTS.md` §8.5。
5. **Ollama 常驻**：`ollama serve` 需在后台运行（安装器启动项 `Ollama.lnk` 会在登录时拉起）；端口 `11434`。若设置页显示离线，先确认服务。
6. **ComfyUI**：默认 `127.0.0.1:8188`（真机）/ `8190`（CPU 验证版）；工作流必须 **API Format**；模板放 `data/comfy-workflows/<id>.json`；无 GPU 时 CPU 出图分钟级，用 `params.timeoutSec` 放宽；mock 用 `node scripts/mock-comfyui.mjs`（8189）。
7. **Agent 硬超时 120s**：CPU 大图请走媒体 API（可 `timeoutSec` 到 1800s）；批量 10 分钟总超时。
8. **html2canvas 未安装**：「保存此刻」走文字降级；如需真实截图需 `pnpm add html2canvas`（新依赖需产品确认）。
9. **小天屋内部文案**：`batch_xxx` id 截断等 P3 已记录在 `qa-visual.md`；不影响使用。
10. **API Key**：`sealSecret` 混淆存储（v1: 前缀），接口只返回 `hasKey/keyPreview`，不回显明文。
11. **桌宠素材授权**：CC BY-NC-SA 4.0，禁止商用（`docs/pets.md`）。
12. **图片预算**：自动化验证优先 `verify-ui`/`smoke`/文字探针；必须截图时写 `progress/<分类>/` 并控制数量（会话上限 18–20 张）。
13. **进度图库**：`progress/`（pages / house / agent / comfy / local / qa / desktop / pet + `README.md` 索引）；截图脚本默认 `progress/pages/`；禁止写回 `docs/` 或仓库根。
14. **测试数据**：发布前跑 `node scripts/reset-demo-data.mjs` 并清理测试会话/主题/任务（当前工作台已基本干净，但可能有其它 agent 的临时产出）。
15. **内存是硬约束（2026-11-24 18:01 系统 OOM）**：30.8 GB 物理内存下，**同一时间只开一个重引擎**——Qwen 的 WSL VM 峰值提交 ~14.7 GB、Swift 运行期宿主 RAM ~30 GB、ComfyUI SDXL 需 7–10 GB 显存 + 数 GB 内存、Ollama runner ~10 GB；遗留的 CPU ComfyUI(8190) 曾提交 10–17.8 GB。启动本地模型前先停其它引擎与重内存程序，切换后冷却 30–60 s；详见 `docs/modules/remote-models.md` §7.3 与 `progress/local/engine-api-verify.png`。
16. **【用户硬约束·2026-11-26】测试必须为桌面 + 远程控制预留内存**：空闲物理内存底线 **≥12GB**，用户要能全程远程查看。**远程场景禁止实跑 Wan2.2 / 14B 视频生成**（历史曾把内存拉到 0GB + ROCm 僵尸进程 + 系统 OOM）；此类验证改用静态校验（节点结构 / 参数范围 / 模型文件存在）+ 文字日志。详见 `AGENTS.md` §8.6。查询：`Get-CimInstance Win32_OperatingSystem | % { [math]::Round($_.FreePhysicalMemory/1MB,2) }`。

## 五、桌面版架构与命令

```
apps/desktop/main.cjs        主进程：自由端口 → 后端子进程 → 主窗口 + 透明桌宠窗口 + 小屋壁纸窗口 + 托盘 + 单实例 + 崩溃重启 + STARNEST_SHOT 截图模式
apps/desktop/preload.cjs     contextBridge：starnestDesktop（openMain/hidePet/showPet/openWallpaper/openDataDir/quit）
apps/desktop/loading.html    启动闪屏
apps/desktop/electron-builder.yml  NSIS + portable（asar: true；extraResources: server/web/assets_pets/house）
scripts/build-desktop.mjs  esbuild 后端单文件 dist/server/server.mjs + 图标
scripts/electron-dev.mjs   开发模式启动（自动清理 ELECTRON_RUN_AS_NODE）
```

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node node_modules/vite/bin/vite.js build          # 前端
& $node node_modules/typescript/bin/tsc --noEmit     # 类型
& $node scripts/smoke.mjs --clean                    # 接口冒烟（15 项）
& $node scripts/smoke-house.mjs                      # 小屋（10 项，需 57301）
& $node scripts/smoke-agent.mjs                      # Agent（28 项，可 --no-network）
& $node scripts/smoke-comfy-real.mjs                 # 真实 CPU ComfyUI 协议（10 项，自动起停 8190）
& $node scripts/verify-ui.mjs                        # 页面 DOM 校验（12 页）
& $node scripts/capture-screenshots.mjs              # 归档页面截图（progress/pages）
& $node scripts/build-desktop.mjs --web              # 桌面资源
& $node node_modules/electron-builder/cli.js --win --config apps/desktop/electron-builder.yml
& $node scripts/electron-dev.mjs                     # 桌面壳开发模式
```

安装版自动截图：设置 `STARNEST_SHOT=<目录>` 后启动 `StarNest.exe`，会截主窗口/桌宠/小屋壁纸三个窗口后自动退出。

## 六、下一步（用户醒来后可决策）

1. ~~**AMD R9700 GPU 出图**：安装 ZLUDA 或 ROCm PyTorch 版 ComfyUI（当前 CPU 分钟级）~~ → ✅ **已完成**：原生 ROCm Windows 路线打通，GPU ComfyUI 在 **8191**（`G:\ComfyUI-ROCm`），1024²/20 步 6.0s。**下一步**：把星巢 ComfyUI Base URL 指向 `http://127.0.0.1:8191` 做 UI 端验收（引擎条/进度/队列/画廊），并试 batch 4、832×1216、FLUX fp8、Wan2.2 720p；详见 `docs/modules/amd-gpu.md` §9。
2. **SDXL 真实模型**：当前为 SD1.5 动漫模型（CPU 已可 311s 出 768×1024）；SDXL 需 GPU 或接受更慢。
3. **html2canvas**：确认是否新增依赖启用「保存此刻」真实截图。
4. **批量取消后端化**：`POST /api/agent/batches/:id/cancel` 已在浏览器后端规划，前端可接。
5. **真实数据清理**：`reset-demo-data` + 删除测试主题/会话，然后重拍发布级截图（清单见 `qa-visual.md` Round 18）。
6. **签名发布**：如需对外分发，配置代码签名证书。
7. **角色设定图 / 三视图**：已交付（`docs/modules/comfyui.md` §14，含 §14.8 社区方案调研、§14.9 R9700 GPU 适配）。要点：img2img 只能出「正面+侧面」；**要背面用社区多视图 LoRA**（`sdxl-char-sheet-charturn` 示例 + `il-xl-charturn-multiview.safetensors`，GPU 24s/张）；后续可做：图像页「角色设定图」入口（一键套 preset + 三格拼图工具）、把 8190 CPU 实例改为按需启动（OOM 风险）、试 Flux Kontext / Qwen-Image-Edit 图像编辑路线（效果最好，需 GPU 下载 10–20GB 模型）。
8. **AIRI 适配（用户 2026-11-27 选定四块）**：解构文档 `docs/research/airi/README.md`；**阶段一已完成**（R72-R74）：observe 真看图 + 长期记忆注入 + 上下文主动发言。**后续阶段**：① 语音闭环（VAD+ASR+本地 Kokoro/edge-tts+打断，7–10 人日，抄 AIRI 状态机；注意与 Qwen27B 抢显存、自激风险）② VRM 3D 桌宠（three 已在，`@pixiv/three-vrm` MIT 干净，1–2 天；Live2D Cubism 许可阻塞先别碰）③ MCP 暴露（把 companion/input / observe / 出图做成 MCP，成本低）。⚠️ `@proj-airi/*` 包多 `private:true`、npm 404，**只能抄源码不能装包**。

## 部署与预算模块 · 验收状态（2026-11-29）

**状态**：功能完成，等用户人工验收；**验收通过前不推送云端**（本地 22 提交，远端 `7c80c83`）。

复跑验证（后端需在 57301 运行）：

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node scripts/verify-deploy.mjs                 # 19 项断言：清单/方案/下载配置
& $node scripts/verify-deploy.mjs --with-download # 20 项（真下载一项验证队列）
& $node scripts/verify-all.mjs                    # 全量门禁 9/9（含部署步骤）
```

人工验收入口：`http://127.0.0.1:57301/#/deploy`
1. 勾/取消清单项 → 显存/内存/磁盘实时变；勾 Wan2.2(16GB) → 「缺少依赖…超过 12GB 预算」
2. 取消两项 →「另存 / 重命名」存成自己的方案 → 下拉切换 → 「删除」回系统推荐
3. 「一键推荐」→ 预算内 · 0 处冲突
4. 改 `assets/catalog/deploy-items.json` 里任一 `name` → 刷新页面即变（无需重启）
5. 下载项 → 进度/速度；再点一项 → 排队位次；失败可「重试（断点续传）」

验收通过后的收尾：`git push` → 重打 `StarNest-0.2.0-green-win64.zip` → 更新本文档状态。

## 部署与预算模块 · 已验收并推送（2026-11-29）

- **用户人工验收：通过**；**已推送云端**：https://github.com/2244620640/starnest
- 推送方式：SSH（`git@github.com:2244620640/starnest.git`，本机 22 端口封锁 → `ssh.github.com:443`）
- 推送范围：`7c80c83..43b381a`（12 个提交）→ 远端共 **298 个文件**；本地与远端 HEAD 一致
- 本轮交付的功能（六条标准全部达成）：
  1. 清单 JSON 数据源（`assets/catalog/deploy-items.json`，热改即生效，容错回退）
  2. 自由组合 + 实时显存/内存/磁盘预算 + 冲突/依赖/超限中文原因
  3. 多套命名方案（保存 / 切换 / 重命名 / 删除 / 一键推荐）
  4. 下载：队列 + 并发上限(1–4) + 断点续传 + 重试 + 镜像回退 + 磁盘预检 + 体积校验 + 持久化 + 启动自愈
  5. 门禁：`verify-all` 9/9、`verify-deploy` 24/24、`verify-ui` 15/15、`smoke` 15/15、`tsc` 0
  6. 硬件/系统探测不再依赖 ComfyUI（注册表取真实显存 + 系统/CPU/多显卡/开机时长）
- 绿色版：`dist-desktop/StarNest-0.2.0-green-win64.zip`（241.6MB，含 `README-适配.txt` 与最新硬件探测）

### 下次接手先跑

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node scripts/verify-all.mjs          # 期望 9/9，退出码 0
& $node scripts/verify-deploy.mjs       # 期望 24/24
```

## 笔记本端 N 卡（CUDA）适配 · 已实装（RTX 5080 Laptop，2026-11-29）

> 详细实测数字与踩坑见 [`docs/reports/laptop-5080-portability-2026-11-28.md`](reports/laptop-5080-portability-2026-11-28.md) §9。
> 本机 = 笔记本（RTX 5080 Laptop 15.9GB + Intel 核显 / Ultra 9 275HX / 31.5GB RAM）；仓库在 `C:\DSH_prj\starnest`，**不是** R9700 那台 `G:\GPT_prj\ai`。

**状态：从「只能看代码」推进到「CUDA 全链路可用」**，验收清单 6 条里 5 条已实测通过（剩桌宠交互属 UI 层，`verify-ui` 覆盖）。

| 分层 | 结论 |
| --- | --- |
| 硬件探测 | `nvidia-smi` 路径生效：`vramSource=nvidia-smi`、15.9GB、多显卡（5080 + Intel）并列、预算自动落 12GB balanced、Wan2.2(16GB) 判超预算 |
| ComfyUI | `C:\ComfyUI`（v0.46.0）+ venv torch **2.9.1+cu128**，引擎工作台 25s 起，`/system_stats` = `cuda:0 RTX 5080 Laptop GPU : cudaMallocAsync` |
| 出图 | SDXL 1024²/20 步 首张 30s（含载入）、**热态 8.7s**、显存 8.3GB |
| 语音 | `data/tts-venv`（torch 2.9.1+cu128）自检 `cuda_available=true / gpu_matmul=ok`；Kokoro 中文 2.6s 出声；**IndexTTS-2 已在 CUDA 跑通**（首句 47.5s 含载入、热态 4.1s 出 2.3s 音频、显存 8.7GB） |
| 3D 渲染 | `C:\Blender\blender-4.2.23-windows-x64`（官方 LTS 便携包，`PATCH /api/settings blenderPath` 接入）；`/api/3d/status` = ready/4.2.23；**真 EEVEE 渲染 1280²/32 采样 22.9s + GLB 导出**（demo=false） |
| 内存底线（§8.6） | 默认 ComfyUI 会 pinned 走 ~12.9GB 内存 → 出图中位 9.4GB/最低 7.4GB；代码现在对 **<40GB 内存**机器自动加 `--disable-pinned-memory` → 空闲 **17.3–17.5GB**，热态出图 7.77s（与 7.73s 无差） |
| 无控制台本地模型 | 笔记本没有 R9700 模型控制台：`start` 现在会先探端点（在线则接管 + 同步厂商），不在线才报 **409 + 中文 hint**；`stop` 幂等成功 |
| 模型 | Animagine XL 3.1 / 4x-UltraSharp / Kokoro / whisper-base 已下到 `C:\ComfyUI\models`（部署页自动跟随 comfyDir） |

**本轮代码改动（都在这台机器上验证过）**

- `src/server/services/engines/localModels.ts`：无控制台时 `start/stop/switch` 改为「接管外部 OpenAI 端点 / 幂等停止 / 给出中文指引」，不再一律 409 骂缺控制台。
- `src/server/services/engines/comfy.ts`：`startComfy` 对物理内存 <40GB 的机器**自动追加 `--disable-pinned-memory`**（守住「空闲内存 ≥12GB」硬约束；`STARNEST_COMFY_ALLOW_PINNED=1` 可关；老版本 ComfyUI 按 `comfy/pinned_memory.py` 是否存在判断支持）。
- `scripts/setup-tts.ps1`：新增**注册表 Python 探测**（本机 Python 在 `C:\AICube_work\Python311`、不在 PATH、无 `py` 启动器，原脚本找不到）；改这个文件**必须保留 UTF-8 BOM**。
- `src/server/services/{deploy,tts}.ts` + `assets/catalog/deploy-items.json` + `src/web/pages/Settings.tsx`：把「只在 AMD R9700/ROCm 上实测」这类会误导 N 卡用户的文案改成厂商中立（CUDA/ROCm 都支持；16GB 卡建议 12GB 档）；部署清单补齐 IndexTTS-2 缺的 10 个配套文件，小于 1KB 的配套文件不再被安装判定门槛误判。
- `scripts/smoke-house.mjs`：桌宠素材缺失时 sprite 主题按「跳过」而非失败（`--require-pets` 可改回硬失败）。
- `scripts/doctor.mjs`：自检新增**独立显卡/显存分档**与**语音环境（tts-venv torch+cuda_available）**两行。
- `scripts/fetch-pets.mjs`：Windows 下自动用 `--use-system-ca` 重跑，`pnpm pet:fetch` 不再因本机证书链报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`。

**这台机器上的环境要点**（换机别踩）

1. Python 解释器：`C:\AICube_work\Python311\python.exe`；ComfyUI venv `C:\ComfyUI\venv`；TTS venv `data\tts-venv`；Blender `C:\Blender\blender-4.2.23-windows-x64\blender.exe`。
2. ComfyUI 端口 **8188**（配置里已写死 comfyPort=8188；代码默认仍是 8190，属历史约定，`smoke-engines` 有断言）。
3. tuna 镜像缺 `comfyui-workflow-templates*`，装 ComfyUI 依赖必须带 `--extra-index-url https://pypi.org/simple`。
4. pip 下 2.8GB torch 轮子会假死，改 `curl -C -` 续传 + 本地 whl 安装（见报告 §9.3-2）。
5. PowerShell 5.1 跑 `-File` 脚本：无 BOM 的 UTF-8 会把中文按 ANSI 读，解析直接挂。
6. 装 Blender 用官方便携 zip + 清华镜像（32MB/s），解压即用，不用 winget 的 5.x（会跨大版本）。

**下一步（若要继续）**

1. ~~补 IndexTTS-2~~ → ✅ 已跑通（2026-11-29）：仓库 clone 到 `data\tts-engine\index-tts-main`，权重 5.85GB + 辅助 ~2.2GB 到位，`engine=indextts` 自动优选。踩坑与修复见报告 §9.4（HF 离线锁、Xet 重定向、清单缺 10 个配套文件、argbind）。
2. ~~装 Blender + whisper-cli~~ → ✅ 已完成（报告 §9.8.1 / §9.6.4）：Blender 4.2.23 真 EEVEE 渲染 22.9s；whisper.cpp 转写链路通（base 模型中文同音字多，产品化需换 small/medium）。
3. 桌宠交互（单击弹框/拖动/⏹ 打断）在安装版或 `pnpm dev` 下人工点一遍；三窗口桌面壳在笔记本上重新打包验证（`desktop:dist`）。
4. 远端已同步（HTTPS 推送，凭据来自 Windows 凭据管理器）；换机改用 SSH 时先把公钥加到 GitHub。

---

# 附：台式 A 卡端（本仓库）v2 迭代记录

## 部署与预算模块 · 验收状态（2026-11-29）

**状态**：功能完成，等用户人工验收；**验收通过前不推送云端**（本地 22 提交，远端 `7c80c83`）。

复跑验证（后端需在 57301 运行）：

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node scripts/verify-deploy.mjs                 # 19 项断言：清单/方案/下载配置
& $node scripts/verify-deploy.mjs --with-download # 20 项（真下载一项验证队列）
& $node scripts/verify-all.mjs                    # 全量门禁 9/9（含部署步骤）
```

人工验收入口：`http://127.0.0.1:57301/#/deploy`
1. 勾/取消清单项 → 显存/内存/磁盘实时变；勾 Wan2.2(16GB) → 「缺少依赖…超过 12GB 预算」
2. 取消两项 →「另存 / 重命名」存成自己的方案 → 下拉切换 → 「删除」回系统推荐
3. 「一键推荐」→ 预算内 · 0 处冲突
4. 改 `assets/catalog/deploy-items.json` 里任一 `name` → 刷新页面即变（无需重启）
5. 下载项 → 进度/速度；再点一项 → 排队位次；失败可「重试（断点续传）」

验收通过后的收尾：`git push` → 重打 `StarNest-0.2.0-green-win64.zip` → 更新本文档状态。

## 部署与预算模块 · 已验收并推送（2026-11-29）

- **用户人工验收：通过**；**已推送云端**：https://github.com/2244620640/starnest
- 推送方式：SSH（`git@github.com:2244620640/starnest.git`，本机 22 端口封锁 → `ssh.github.com:443`）
- 推送范围：`7c80c83..43b381a`（12 个提交）→ 远端共 **298 个文件**；本地与远端 HEAD 一致
- 本轮交付的功能（六条标准全部达成）：
  1. 清单 JSON 数据源（`assets/catalog/deploy-items.json`，热改即生效，容错回退）
  2. 自由组合 + 实时显存/内存/磁盘预算 + 冲突/依赖/超限中文原因
  3. 多套命名方案（保存 / 切换 / 重命名 / 删除 / 一键推荐）
  4. 下载：队列 + 并发上限(1–4) + 断点续传 + 重试 + 镜像回退 + 磁盘预检 + 体积校验 + 持久化 + 启动自愈
  5. 门禁：`verify-all` 9/9、`verify-deploy` 24/24、`verify-ui` 15/15、`smoke` 15/15、`tsc` 0
  6. 硬件/系统探测不再依赖 ComfyUI（注册表取真实显存 + 系统/CPU/多显卡/开机时长）
- 绿色版：`dist-desktop/StarNest-0.2.0-green-win64.zip`（241.6MB，含 `README-适配.txt` 与最新硬件探测）

### 下次接手先跑

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node scripts/verify-all.mjs          # 期望 9/9，退出码 0
& $node scripts/verify-deploy.mjs       # 期望 24/24
```

## 仓库结构 v2 · 三端分治（2026-11-29）

- **结构变更**：`desktop/` → **`apps/desktop/`**；新增 **`apps/mobile/`**（PWA）。
  `src/` 保持为三端共享核心（业务逻辑只写这里）。详见 `docs/REPO-LAYOUT.md`。
- **构建命令**：
  | 目标 | 命令 | 产物 |
  | --- | --- | --- |
  | 网页版 | `pnpm build:web` | `dist/web` |
  | 移动端 PWA | `pnpm build:mobile`（调试 `pnpm dev:mobile` → 5174） | `dist/mobile` |
  | 整合版 | `pnpm build:all`（`--desktop` 追加桌面目录） | `dist/{web,mobile,server}` |
  | 桌面发布包 | `pnpm desktop:dist` | `dist-desktop/*` |
- **门禁实测**：`tsc` 0；`verify-all` **9/9（exit 0）**；`build:all` 产出 web 8 文件 / mobile 13 文件（含 manifest+图标+mobile.css）/ server 6.54MB；
  桌面 `--dir` 打包成功（`apps/desktop/electron-builder.yml`，exe 13:42）。
- **新增文档**：
  - `docs/REPO-LAYOUT.md`：目录分布、三端能力差异、文件归属规则、未来 monorepo 拆分路线
  - `docs/AI-HANDOVER-PROMPT.md`：**交给另一个 AI 的接手提示词（不含任何密钥）** + 三种安全授权方式
  - `docs/research/roadmap-2026-11-29.md`：3D 打印（切片器适配层）与直播虚拟形象（VRM 优先）落地路线
  - `apps/mobile/README.md`：PWA 现状、局限、Capacitor 接原生壳步骤
- **本地不入库**：`.handover/笔记本接手-密钥搬运.local.md`（含公钥与私钥**文件路径**、搬运纪律；已被 `.gitignore` 排除）
- **下一步**：3D 打印切片器检测 → 切片走通 → VRM 皮套 → 移动端 Capacitor

## 设备档案（台式机 / 笔记本）· 2026-11-29 修正

> 用户澄清：「桌面端 / 移动端」= **台式电脑 vs 笔记本电脑**，不是手机。已按此修正（手机 PWA 降级为可选 `apps/pwa`）。

- 新增 `platforms/{desktop,laptop}/profile.json` + `src/server/services/deviceProfile.ts`
- 判定优先级：用户在部署页所选（kv device.profile）> 环境变量 `STARNEST_PROFILE` > 按最大显存自动判定（≥24GB → 台式机）
- 差异：台式 24G/24G/双引擎/壁纸开/8192/IndexTTS；笔记本 12G/16G/单引擎/壁纸关/8188/Kokoro
- API：`GET/PUT /api/deploy/device`；部署页硬件卡右上可选择「自动 / 台式机 / 笔记本」
- 实测：本机 31.9GB → 自动判为台式机；手动切笔记本 source=user；清除覆盖回到 auto；非法值 400

## 虚拟形象（皮套）· 2026-11-29

- 选型：**VRM 采用**（three 的 GLTFLoader 加载，许可干净、无新依赖）；Live2D 因 Cubism 商业许可暂缓。
- 已实现：`#/avatar` 舞台（three 场景/自动适配/占位人形）、透明模式 `?transparent=1`、桌面托盘「虚拟形象窗口（OBS 可捕获）」、
  模型管理 API（`data/avatars/`，≤200MB，.vrm/.glb/.gltf）、口型驱动（TTS 音量 RMS → `vrc.v_aa` 等 morph 模糊匹配）、眨眼/呼吸。
- 实测：canvas 476×715 / WebGL ok / 41 FPS；透明模式 body 背景 `rgba(0,0,0,0)`、侧栏 hidden；模型 API 上传/取回/删除全通；verify-all 9/9。
- 待验证：真实 VRM 的口型/眨眼目标名与朝向；OBS 透明捕获实机效果。详见 `docs/modules/avatar.md`。

## 长期记忆增强 · 2026-11-29

- 既有 `services/memory.ts`（初始提交就有，AIRI 轻方案）**保留原行为**，本轮只追加：
  `searchMemories`（关键词相关性）、`buildMemoryBlock`（按当前这句话检索+预算）、`touchMemories`、
  `extractCandidates`（6 类规则）、`autoRemember`（只写 i≥4）、`restoreMemory`、`memoryStats`
- 新增 `routes/memory.ts`（9 个接口：列表/统计/新增/检索/抽取 dry-run/自动写/上下文预览/软删除/恢复）
- 桌宠对话注入升级：优先用 `buildMemoryBlock`（按当前消息检索，预算 1200 字），未命中退回 `buildMemoryContext`
- 实测：新增/重复跳过/检索/上下文/抽取 5 例/自动写/软删除+恢复 全部通过；`tsc` 0、`verify-all` 9/9
- **踩坑**：曾误覆盖既有 memory.ts → 已 git 还原并改为追加；写文件前必须确认是否已有实现
- 详见 `docs/modules/memory.md`；待办：记忆管理 UI、主动回忆、同义合并

## v2 现状板（2026-11-29 · R1–R25 汇总）

> 用户澄清：「桌面端 / 移动端」= **台式电脑 vs 笔记本电脑**（不是手机）。手机 PWA 是可选能力，与笔记本无关。

| 目标 | 状态 | 证据 / 位置 |
| --- | --- | --- |
| ① 结构：`apps/{desktop,profiles,pwa}` + `src/{shared,server,web}` + 整合构建 | ✅ 完成 | `docs/REPO-LAYOUT.md`；`pnpm build:all --desktop` = web 2.15MB / pwa 2.15MB / server 6.62MB / 桌面 673 文件 469MB |
| 设备档案（台式 24G·双引擎 / 笔记本 12G·单引擎） | ✅ 完成，已验证进包 | `platforms/*/profile.json` + `services/deviceProfile.ts`；打包版实测 `台式机 · source=auto · 24G` |
| ② 3D 打印链路（SolidWorks + 6 家切片器） | ✅ API+UI 完成，待实机软件验证 | `services/print/{slicers,cad,blenderStl}.ts`、`routes/print.ts`、`components/PrintPanel.tsx`、`docs/modules/print.md`；Blender→STL 真跑通（684B/0.4s） |
| ③ 皮套（VRM） | 🟡 舞台/透明/口型/情绪表情完成，**待真实 VRM 模型校准** | `pages/Avatar.tsx`、`routes/avatar.ts`、`services/mood.ts`、`docs/modules/avatar.md`；WebGL ok / 41 FPS / 透明 body |
| ④ 陪伴（语音 + 记忆 + 记忆UI + 去重 + 情绪 + 主动回忆） | ✅ 完成 | `services/memory.ts`、`services/proactive.ts`、`services/mood.ts`、`pages/Memory.tsx`、`docs/modules/memory.md` |
| ⑤ 接手提示词 + 密钥搬运说明 | ✅ 完成 | `docs/AI-HANDOVER-PROMPT.md`（不含密钥，三种授权方式）；`。handover/笔记本接手-密钥搬运.local.md`（**不入库**） |
| ⑥ 每轮日志 / 验收前不推云端 | ✅ 遵守 | `.dsh-optimization-log.md` R1–R25；远端仍停在 `bf4eaae`，本地领先 39 提交 |

### 本轮收尾验证（R26）
- `verify-deploy`：**24/24 通过**
- `verify-all`：**9/9 通过，退出码 0**（类型/构建/UI 14 页/冒烟/小屋/提示词/部署预算/Qwen/Swift）
- `build-all --desktop`：exit 0，三端 + 桌面目录全部产出
- 绿色版：`dist-desktop/StarNest-0.2.0-green-win64.zip`（含记忆去重、皮套情绪、3D 打印面板）

### 剩下两件必须由用户参与的事
1. **皮套验收**：把一个 `.vrm` 放进 `data/avatars/`，我据实校准表情名/朝向/身高，并用 OBS 验证透明捕获；
2. **打印实机**：装 OrcaSlicer 或 PrusaSlicer（或已装 SolidWorks），跑一次真实切片/COM 导出，验证 gcode 耗材与时长解析。

### 用户验收后要做的
`git push`（39 提交）→ 重打 zip（本轮已打）→ 更新本文件收尾。

## 开源皮套商城 · 2026-11-29

- 用户明确要求：**只做开源皮套商城，只用开源许可资源** → 落实为后端**许可白名单**（cc0/cc-by/cc-by-sa/mit/bsd/apache/gpl/lgpl/agpl），
  非开源条目加载时直接过滤并给中文警告。
- 收录 10 个开源来源（Quaternius/Kenney/MakeHuman/MB-Lab/BlenderKit-CC0/PolyHaven/Khronos/three.js/Inochi2D/VRM 工具链）；
  移除 BOOTH、nizima、VRoid Hub、Vket、niconi solid、CGTrader、Free3D、Ready Player Me、Live2D 示例、VRoid Studio。
- 一条龙：商城看许可 → 官方页下载（**不代下载、不镜像**）→ 导入 → 自检（口型/眨眼/表情/身高）→ 设为默认 → 虚拟形象窗口 → OBS。
- 清单可改：`assets/catalog/avatar-sources.json`（改完点「重载清单」）；API `GET /api/avatar/market`、`POST /market/refresh`、`GET/PUT /avatar/default`。
- 实测：10 来源 / 许可筛选正确 / 全 https 官方链接 / CDP 页面 10 卡片 + 一条龙说明；`verify-all` 9/9。

## B 站开源皮套索引 · 2026-11-29

- 需求：能从 B 站找开源皮套，并作为「皮套商店」的一部分可测试。
- 边界：**不抓取 B 站、不代下载、不镜像**（ToS + 视频里模型授权各异）。做成「8 个搜索入口 + 5 个开源项目索引」，
  `licenseType` 同样过开源白名单；卡片上明示「不抓取」并提示自行核对简介/评论区授权。
- 数据：`assets/catalog/avatar-sources.json` 的 `bilibili` 区块（可自行增删）；API `GET /api/avatar/market` 的 `bilibili`、`POST /api/avatar/market/bilibili-search`。
- 实测：搜索 8 / 项目 5；URL 编码往返一致；全部链接指向 bilibili 官方搜索；CDP 页面卡片/chips/项目/GitHub 链接全在；`verify-all` 9/9。

## 2D 实时皮套（EasyVtuber / THA4）· 2026-11-29

- 目标机确认为 **RTX 5080 笔记本（NVIDIA Blackwell）** → 走 **CUDA 12.8 + TensorRT 10.x**；本机 A 卡用 DirectML 做功能验证。
- 通过 `gh-proxy.com` 打通 GitHub（直连 000）：EasyVtuber 33MB / ezvtuber-rt 1.05MB / THA4 5.77MB 仓库已取；
  ONNX 模型包 `0.0.1/20241220.zip`（**1.53GB**）已下载解压（THA3 seperable fp16 六件套 + RIFE + SR + waifu2x）。
- 开发机验证（R9700 + onnxruntime-directml 1.24.4）：**CoreORT 初始化 862ms、单帧推理 3–11ms**；
  `--sweep` 扫描出第 **43** 维控制口型；两轮出帧成功（EasyVtuber 自带 CC BY-NC 素材仅本地测试 + 我们 CC0 立绘入库）。
- 入库：`scripts/tha3-onnx-test.py`（冒烟测试）、`pnpm avatar:tha3`、`docs/modules/avatar.md §13`、`progress/pages/tha3-*`。
- 未做：星巢进程内接入 2D 皮套（姿态接口 + 帧流 + TTS 驱动）；5080 实机 TensorRT 对比。

## 2D 皮套功能上线（上传立绘 → 会说话的形象）· 2026-11-29

- 用户验收 THA3/THA4 效果可用 → 已接入星巢：虚拟形象页「2D 皮套」卡片
- 流程：上传动漫立绘 → 加载 → 中立/眨眼/转头/张嘴/TTS 驱动 → 逐维校准嘴型 → OBS 窗口捕获
- 后端：`scripts/tha-sidecar.py` + `services/avatar2d.ts` + `routes/avatar2d.ts`
- 资源位置（均在 `data/`，已 gitignore）：模型 `data/tha-models/20241220`（2156MB）、内核 `data/tha-engine/ezvtuber-rt`、立绘 `data/avatars2d/`、venv `data/vtuber-venv`
- 实测：加载 515ms、出帧 4–27ms、校准 27 帧、页面全通；截图 `progress/pages/avatar-2d-panel.png`
- 目标机 RTX 5080：onnxruntime-directml → onnxruntime-gpu + TensorRT 10.x（cu128），sidecar 代码不变

## 平台目录拆分（台式机 / 笔记本互不影响）· 2026-11-29

- 用户明确要求：**台式机与笔记本在仓库里分开、互不影响，本会话只处理台式机**。
- 结构：`platforms/desktop/profile.json` 与 `platforms/laptop/profile.json` **两个独立目录**；共享核心仍是 `src/`（只读引用，商定不改两边）。
- 平台生效方式：环境变量 `STARNEST_PLATFORM`（默认 `desktop`）→ 只读 `platforms/<平台>/profile.json`。
- **删除**：按显存自动判定平台（会让同一份代码行为漂移）、UI 里的平台切换下拉、`/api/deploy/device` 的 PUT。
  现在该接口只读返回当前平台（`readonly: true`）。
- **移除**共享区里的笔记本内容：`apps/profiles/` 整个删除（迁到 `platforms/`），笔记本的 5080/TensorRT 说明移到 `platforms/laptop/README.md`。
- 打包：`electron-builder` 只带 `platforms/desktop`（本仓库是台式机）。
- 实测：`GET /api/deploy/device` → `platform=desktop / 档案=台式机 / source=file / readonly=true / 预算 24G·24G·2引擎`；
  `PUT` 已 404；`state.device.reason` 显示「平台 desktop：读取 platforms\desktop\profile.json」；`tsc` 0；`verify-all` 9/9。

## 三版本拆分（台式 A 卡端 / 笔记本 N 卡端 / 全平台整合）· 2026-11-29

- 用户要求：主目录分成**三个版本** —— 台式 A 卡端、笔记本 N 卡端、全平台整合版，互不影响。
- 结构：`versions/{amd-desktop,nvidia-laptop,universal}/`，每份含 `profile.json` + `README.md`；原 `platforms/` 已删除。
- 生效：`STARNEST_PLATFORM` 选择版本（默认 `amd-desktop`）。
  **单平台版本不做硬件判定**；只有 `universal` 按显卡厂商自动选档案，并支持 `STARNEST_PROFILE` 强制。
- 接口：`GET /api/deploy/device` 返回 `platform`（版本）、`profile.label`、`source`（file/auto/fallback）、`reason`；`PUT` 已移除。
- 打包：`versions/` 三份档案全部进包（各几 KB），同一个绿色包改环境变量即可切换版本。
- 实测：默认 → `version=amd-desktop / 台式 A 卡端 / 24G·24G·2 / rocm`；
  `nvidia-laptop` → `12G·16G·1 / cuda`；
  `universal`（本机 A 卡）→ `source=auto / 台式 A 卡端`，理由「检测到 amd 显卡 → 采用台式 A 卡端档案」；
  `universal + STARNEST_PROFILE=nvidia-laptop` → 强制笔记本档案。
## 本地目录整理与语音环境状态（2026-11-30 03:0x，笔记本本机）

**目录整理**：本机改用稀疏检出，只保留笔记本端（其余两版本仍在仓库）：

```powershell
git sparse-checkout list                 # -> laptop-nvidia
git sparse-checkout disable              # 需要时恢复三版本
git sparse-checkout add desktop-amd universal   # 临时看别的版本
```

整理后本机占用 **约 1.4GB**（原来约 18.5GB）：

| 目录 | 大小 | 说明 |
| --- | --- | --- |
| `laptop-nvidia/` | 783MB | 源码 15MB + `dist`(web) + `dist-desktop`(exe) + `assets/pets`(93MB) |
| `node_modules/`（仓库根） | 617MB | 三版本共用；`laptop-nvidia/node_modules` 是指向它的目录联接 |
| `progress/` `.tmp/` `workspace/` | <1MB | 本地截图/临时产物（ignored） |

**语音环境（重要）**：`laptop-nvidia/data/tts-venv`（torch cu128，6.2GB）与
`laptop-nvidia/data/tts-engine`（IndexTTS-2 权重 + 辅助权重，11GB）在本次整理中被删，
**用户决定先不恢复，等选定开源语音方案后再做**。当前后果：

- `GET /api/tts/status` 仍报 `kokoro available=true`（脚本与模型文件在 `C:\ComfyUI\models\tts`），
  但 `python.exe` 找不到 → **实际合成会失败**；IndexTTS-2 已正确显示不可用（缺仓库/权重）。
- 恢复命令（按需，约 30–40 分钟）：
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\setup-tts.ps1 -DataDir .\data
  # IndexTTS-2：git clone https://github.com/index-tts/index-tts.git data\tts-engine\index-tts-main
  #             再用「部署与预算」下载 IndexTTS-2（5.85GB，辅助权重首启自动下）
  ```
- `GET /api/deploy/state` 的模型根仍是 `C:\ComfyUI\models`（外部目录，未受影响），
  出图、ComfyUI、Blender 均正常。