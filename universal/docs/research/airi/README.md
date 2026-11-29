# Project AIRI 解构与星巢落地评估

> 抓取时间：2026-11-27 19:0x（GitHub API + raw.githubusercontent.com，主线 `main`）
> 仓库：[moeru-ai/airi](https://github.com/moeru-ai/airi) ｜ **51,837 stars / 5,217 forks / MIT / TypeScript / 634MB**
> 版本：root `@proj-airi/root@0.15.4`，pnpm 11 + turbo + vite + unocss + vitest（**Vue 生态**）
> 本文所有结论都标注了证据（包名 / 依赖 / README 原文）。未验证的会写「未验证」。

---

## 1. 一句话定位

AIRI 不是"AI 聊天工作台"，而是**数字生命 / AI 虚拟角色运行时**：把「大脑（LLM + 游戏/平台）、耳朵（听）、嘴（说）、身体（Live2D/VRM 动）」四个子系统拼成可自托管的陪伴体，三端分发（浏览器/PWA、Electron 桌面、移动），并用插件协议对外扩展。

它的自我定位原文（README）：

> "Self hosted, you-owned Grok Companion, a container of souls of waifu, cyber livings to bring them into our worlds"

技术路线原文：

> 大量使用 **WebGPU / WebAudio / Web Workers / WASM / WebSocket**；桌面版默认可用 **原生 NVIDIA CUDA 与 Apple Metal**（借助 HuggingFace **candle**）——"图形、布局、动画"走 Web，重计算走原生。

---

## 2. 仓库结构（64 packages）

```
airi/
├─ apps/            6 个应用：stage-web（浏览器/PWA）、stage-tamagotchi（Electron 桌面）、
│                   stage-pocket（移动）、stage-tamagotchi-kirie、ui-server-auth、component-calling
├─ packages/        64 个包，按职责分 8 类（见下）
├─ engines/         stage-tamagotchi-godot（Godot 引擎版桌宠！）
├─ integrations/    discord-bot、minecraft、photon-bot、satori-bot、telegram-bot、twitter-services、vscode
├─ services/        computer-use-mcp（电脑操作 MCP 服务）
├─ server/          apps / packages / docs / docker-compose.yaml（服务端单体）
├─ plugins/         airi-plugin-bilibili-laplace、-claude-code、-game-chess、-web-extension
└─ docs/            ai/、desktop-lane-status.md、wechat.md（含 AI 相关设计文档）
```

### 2.1 packages 八大类

| 类别 | 代表包 | 作用 |
| --- | --- | --- |
| **舞台/渲染** | `stage-ui`、`stage-ui-live2d`、`stage-ui-three`、`stage-ui-mmd`、`stage-ui-spine`、`stage-ui-tachie`、`stage-layouts`、`stage-pages`、`stage-shared` | 角色呈现层，多渲染后端热插拔 |
| **驱动** | `model-driver-lipsync`、`model-driver-mediapipe`、`model-driver-magic`、`model-driver-magic-live2d` | 口型同步、面部/姿态捕捉 |
| **语音** | `audio`、`pipelines-audio`、`speech-transformer-chem`、`speech-transformer-math`、`testing-audio` | 音频输入输出与 VAD/ASR/TTS 编排 |
| **角色/Agent** | `core-character`、`core-agent`、`agents`、`ccc` | 角色卡、性格、Agent 循环 |
| **记忆/存储** | `memory-pgvector`、`duckdb-wasm`、`drizzle-duckdb-wasm` | 长期记忆（服务端 pgvector / 浏览器 DuckDB） |
| **插件/协议** | `plugin-protocol`、`plugin-sdk`、`plugin-sdk-tamagotchi`、`extension-protocol` | 插件 manifest/生命周期/跨端通信 |
| **服务端/网络** | `server-runtime`、`server-sdk`、`server-shared`、`better-ws`、`stream-kit`、`provider-inference`、`cloud-client` | WS 运行时、流、推理供应商抽象 |
| **UI/工具** | `ui`、`ui-panes`、`ui-timeline`、`ui-trace`、`timeline-canvas`、`ui-transitions`、`i18n`、`unocss-preset-fonts`、`airi-icons`、`vitest-plugin-fakemic` | 组件、时间线、追踪、字体、图标 |

### 2.2 关键依赖（技术选型证据）

| 包 | 关键依赖 | 说明 |
| --- | --- | --- |
| `stage-ui` | **`@huggingface/transformers`**、`@pinia/colada`、`core-agent`、`core-character`、`audio` | 浏览器内可跑 Transformers.js（本地 embedding/小模型） |
| `stage-ui-live2d` | **`pixi-live2d-display@^0.4.0`** + `@pixi/*@^6.5.10`（锁死 **Pixi v6**，仓库自带 266 行 patch）+ `model-driver-magic-live2d` | Cubism Core 在**构建期**由 `@proj-airi/unplugin-live2d-sdk` 下载（不是运行时）；**未绕开 Cubism 许可** |
| `stage-ui-three` | **`@pixiv/three-vrm`** + `@tresjs/core|cientos|post-processing` + `three` | VRM 用官方 three-vrm；TresJS 是 **Vue 版** three 声明式封装 |
| `audio` | `mediabunny`（音频封装/解码）、`libsamplerate-js`（重采样）、`pipelines-audio`、`stream-kit` | 音频管线偏 Web 原生 |
| `pipelines-audio` | `clustr`、`fft.js`、`stream-kit`、`eventa` | 自己实现音频特征/聚类/流编排 |
| `memory-pgvector` | `drizzle-orm` + **`postgres`（pgvector）** | 服务端记忆 |
| `server-runtime` | **`h3` + `crossws`** + `valibot` + `superjson` + `better-ws` | 轻量 WS/HTTP 运行时（不是 Fastify） |
| `core-character` | 仅 `@moeru/std`、`stream-kit`、`clustr` | 纯 TS 领域模型，几乎无外部耦合 |

---

## 3. 能力矩阵（README「Current Progress & Roadmap」原文整理）

AIRI 用**身体隐喻**组织功能，这个分层方式本身值得借鉴。

### Brain（大脑）

| 能力 | 状态 | 证据 |
| --- | --- | --- |
| LLM 对话（多供应商，经 **xsai**） | ✅ | README：AIHubMix/OpenRouter/**vLLM**/SGLang/**Ollama**/302/OpenAI/Azure/Claude/**DeepSeek**/**Qwen** |
| 玩 Minecraft | ✅ | `integrations/minecraft` |
| 玩 Factorio | ✅(WIP，独立仓库 airi-factorio) | README |
| 玩 Kerbal Space Program | ✅ | README |
| 合作玩 Helldivers 2 | ⏳ WIP | README |
| 聊天平台：Telegram / Discord / iMessage(Photon) | ✅ | `integrations/*-bot` |
| 记忆 | 🟡 部分：**浏览器内 DB（DuckDB WASM / pglite）已支持**，"Memory Alaya" 未完成 | README |
| 纯浏览器本地（WebGPU）推理 | ⏳ WIP | README |

### Ears（耳朵）

| 能力 | 状态 |
| --- | --- |
| 浏览器音频输入 | ✅ |
| Discord 音频输入 | ✅ |
| **客户端语音识别（ASR）** | ✅ |
| **客户端说话检测（VAD）** | ✅ |

### Mouth（嘴）

- ✅ 多供应商 TTS：**ElevenLabs / Microsoft Azure / OpenAI 兼容 / 阿里云百炼 / 本地 Kokoro TTS**
- 关键：**本地 Kokoro TTS** 说明它有可离线跑的 TTS 方案（对星巢"本地优先"很有参考价值）

### Body（身体）

- ✅ **VRM**：模型加载与控制、动画（**自动眨眼 / 自动注视 / 待机眼动**）
- ✅ **Live2D**：模型加载与控制、同一套动画能力
- ✅（另）`stage-ui-mmd`、`stage-ui-spine`、`stage-ui-tachie`（分层立绘）

### 分发与扩展

- 三端：`stage-web`（浏览器/PWA）、`stage-tamagotchi`（**Electron** 桌面，含透明/置顶桌宠）、`stage-pocket`（移动）
- 额外：`engines/stage-tamagotchi-godot`（Godot 版）
- 插件：`plugin-protocol` + 4 个官方插件（bilibili-laplace / claude-code / game-chess / web-extension）
- 系统能力：`services/computer-use-mcp`、`packages/electron-screen-capture`

---

## 4. 与星巢 StarNest 的逐项对比

星巢现状（同机 2026-11-27）：React 19 + Vite 7 + Fastify 5 + `node:sqlite` + Electron 38；
本地引擎 Qwen3.8-27B(vLLM 8000) / Swift-1.5(8080) / ComfyUI(ROCm)；13 页 UI + 桌宠 + 宿舍 + fish-house 小屋 + 联网创作 Agent。

| 维度 | AIRI | 星巢 | 差距定性 |
| --- | --- | --- | --- |
| 定位 | 数字生命/虚拟角色运行时 | **私人 AI 工作台 + 陪伴**（文档/代码/图像/视频/3D/宿舍） | 目标不同：星巢"干活为主，陪伴为辅" |
| 前端框架 | Vue 3 + UnoCSS + TresJS | **React 19 + 手写设计系统** | 不能直接搬组件，**只能搬 TS 逻辑与设计** |
| 后端 | h3 + crossws + WS 运行时 | Fastify 5 + SSE + SQLite | 星巢不需要换 |
| LLM 接入 | xsai（OpenAI 兼容聚合） | ✅ 自建网关（OpenAI/Anthropic/Ollama/本地 vLLM/Strata） | **持平**，星巢已有本地模型优势 |
| 语音输入（VAD+ASR） | ✅ 客户端 | ❌ 无 | **缺，可补** |
| 语音输出（TTS） | ✅ 5 种（含本地 Kokoro） | ❌ 无 | **缺，可补** |
| 口型同步 | ✅ lipsync + mediapipe | ❌ 无 | 依赖语音先落地 |
| 角色渲染 | ✅ Live2D / VRM / MMD / Spine / 立绘 5 后端 | ⚠️ sprite 序列帧 + chibi SVG | **差距最大**，可择一升级 |
| 角色表现细节 | ✅ 自动眨眼/自动注视/待机眼动 | ❌ 无（sprite 播放） | 可低成本补（CSS/SVG 层面） |
| 长期记忆 | 🟡 pgvector(服务端) + DuckDB WASM(浏览器) | ❌ 仅会话历史 | **缺，值得补** |
| 角色卡/性格 | ✅ `core-character` | ⚠️ 9 位住客硬编码在 `shared/characters.ts` | 星巢够用，可借鉴结构 |
| Agent 循环 | ✅ `core-agent`（工具调用/多步） | ✅ 联网创作 Agent（7 步流水线）+ 批量 | 各有侧重，可借鉴插件化 |
| 游戏/平台陪玩 | ✅ Minecraft/Factorio/KSP/Telegram/Discord | ❌ 无 | **可选择性做**（星巢有 independent-input 底子） |
| 电脑操作 | `computer-use-mcp`（MCP 暴露） | ✅ `/api/companion/input`（UIA/窗口消息，**不碰真实光标**） | **星巢更安全**；可借鉴"用 MCP 暴露出去" |
| 屏幕理解 | `electron-screen-capture` | ✅ `/api/companion/observe`（读前台窗口+截图+模型给建议） | **持平**，星巢已落地 |
| 插件体系 | ✅ plugin-protocol + 4 插件 | ❌ 模块硬编码路由 | 中期可考虑 |
| 三端分发 | web/tamagotchi(桌面)/pocket(移动) | ✅ Web + Electron 三窗口（主/桌宠/小屋壁纸） | 持平（无移动端） |
| 浏览器内推理 | `@huggingface/transformers` + WebGPU(WIP) | ❌ 无（重计算都在本机服务/ComfyUI） | 星巢不需要 |
| 许可 | **MIT** | 自有 | 代码可参考，注意 Vue→React 改写成本 |

---

## 5. 值得星巢"加入"的功能（按性价比排序）

### P0 —— 语音陪伴闭环（Ears + Mouth）

理由：桌宠/宿舍已是"陪伴形态"，但只能打字；语音是陪伴感跃迁最大的一步，且**技术栈完全兼容**（浏览器 `MediaRecorder` + `AudioContext`，无需换框架）。

- **输入**：浏览器侧录音 → VAD（静音检测）→ ASR。
  - ASR 选型：① 本地 `whisper.cpp` 服务（与 Qwen 同机，需 GPU/CPU 资源）；② 浏览器 `@huggingface/transformers` 的 whisper-tiny/base（AIRI 就是客户端 ASR，最贴合本机"本地优先"）；③ 厂商 API（保底）。
- **输出**：本机 **Kokoro TTS**（AIRI 已用，ONNX 小模型、离线、轻）或 `edge-tts`（走微软免费接口）；再接 `AudioContext` 播放。
- **接入点**：`src/server/routes/companion-input.ts` 旁边的 `/api/companion/voice`；桌宠面板/PetWindow 加录音按钮与"连续对话"开关。

### P0 —— 桌宠表现力（低成本的"活起来"）

AIRI 的 **自动眨眼 / 自动注视（看向鼠标） / 待机眼动** 是纯驱动逻辑，与渲染后端无关：

- 星巢当前 sprite 是序列帧，可先做：**鼠标跟随注视**（CSS transform 视差 + 眼睛层偏移）、**随机待机动作插入**、**说话时口型/嘴部动作**（sprite 无口型则用"说话气泡 + 轻微上下浮动"近似）。
- 若引入 Live2D（`pixi-live2d-display`）或 VRM（`@pixiv/three-vrm`，three 星巢已在用）：**必须注意 Live2D Cubism SDK 有单独商业许可**（AIRI 自研 pixi 接入正是为绕开该限制，需按其许可条款评估）；VRM 相对干净（VRM 公共许可 + three-vrm MIT）。

### P1 —— 长期记忆（Memory）· 已按源码实证修正

**先纠正一个常见误解**：`packages/memory-pgvector` **只是 24 行空壳**（无 pgvector / embedding 代码）；`duckdb-wasm` / `drizzle-duckdb-wasm` 只剩一句「已迁至 proj-airi/duckdb-wasm」的 README，本仓库无实现。

AIRI **真正可用的长期记忆**是：IndexedDB 里逐条记录「**150 字索引行 + 2000 字正文**」，配 **三个模型工具**（`builtIn_readMemory` / `writeMemory` / `forgetMemory`）由模型自己决定何时取、取哪条；**没有 embedding、没有分块、没有 topK、没有时间衰减**。
防污染靠：persona 归属隔离（记忆必须属于某个角色）＋「通用记忆只归主人」＋**墓碑软删除**（不物理删，避免上下文断链）。

**星巢落地（P0 轻方案，不引入 pgvector）**：

| 项 | 具体做法 |
| --- | --- |
| 表结构 | `memories(id, roommate_id, kind, summary(≤60字), body(≤500字), importance(1-5), created_at, last_used_at, deleted_at NULL)` |
| 写入规则（6 条，够用） | ①用户说"记住/别忘" ②对话出现偏好/习惯 ③关系里程碑（好感阈值） ④用户纠正了事实 ⑤重要日期 ⑥事件总结（每 N 轮一次） |
| 注入策略 | 每轮注入 **索引行 top 24**（描述≤60字）＋ **正文最多 2 条**；记忆总预算 **≤2500 token** |
| 检索 | **不走向量**：先用 SQLite 关键词/角色过滤 + 重要性×时间新鲜度排序（10⁴ 条量级暴力足够）。本机 `node:sqlite 3.53.4` 已有 **FTS5 + bm25**，但中文需 trigram 且查询 ≥3 字；`vec0` 不存在 |
| 遗忘 | 墓碑软删除（`deleted_at`）＋ 90 天未使用自动降权，不物理删 |
| 升级路径 | P2 再接本地 embedding（`@huggingface/transformers` all-MiniLM 或 Ollama `nomic-embed-text`），检索仍用暴力余弦 |

> 依据：`core-memory-agent.md`（已实测 `node:sqlite` 版本与 FTS5 能力，避免踩"以为有 pgvector"的坑）。

### P1 —— 平台/游戏陪玩（有选择地做）

- AIRI 的 Discord/Telegram/Minecraft 接入对"个人工作台"价值有限，**不建议全做**。
- 值得做的两个：
  1. **VSCode 插件**（`integrations/vscode`）：把星巢对话接到编辑器侧栏，比"切窗口"体验好；
  2. **MCP 服务**（`services/computer-use-mcp` 的思路）：把星巢的 `companion/input`、`observe`、图像生成暴露成 MCP，让别的 agent（DSH 自身、Claude Code）能调用 —— 星巢已经装了 `dsh-independent-input` 插件，这条路径成本很低。

### P2 —— 插件协议 / 多渲染后端抽象

- AIRI `plugin-protocol`（manifest + 生命周期 + 跨进程通信）适合"生态"，星巢是个人工具，**短期不必**。
- 但 `stage-ui` 的**多渲染后端热插拔**（Live2D/VRM/MMD/Spine 共用一套"舞台模型 + 动作/表情/口型通道"）值得抄成星巢内部接口：定义 `CharacterRenderer` 接口，让 sprite/Live2D/VRM 三种实现共存，未来换渲染不动上层。

---

## 5.5 两个高价值设计（直接可抄）

### 5.5.1 语音不是"录音→ASR"，而是一套状态机（证据：`packages/stage-ui/src/{stores,composables}`）

AIRI 把语音拆成非常细的可组合单元，文件名本身就是设计文档：

| 文件 | 职责（据命名与位置） |
| --- | --- |
| `stores/voice.ts`、`voice-controls.ts` | 语音总状态机与开关 |
| `stores/voice-call.ts` | **语音通话模式**（持续双向对话） |
| `stores/voice-capture-lease.ts` | 录音抢占租约（防止多个界面同时抢麦） |
| `stores/voice-messages.ts` | 语音消息落库/回放 |
| `stores/voice-packs.ts` | 语音包（音色/语言） |
| `stores/voiceprint.ts` + `composables/use-voice-enrollment.ts` | **声纹注册**（区分谁在说话） |
| `composables/voice-input-mode.ts` | **输入模式**（连续 / 按住说话 / 唤醒词） |
| `composables/voice-end-judge.ts` | **"用户说完了"判定**（结束点检测，比单纯静音超时更聪明） |
| `composables/voice-hold.ts` | 按住说话 |
| `composables/voice-rephrase.ts` | 语音文本重述/纠错 |
| `stores/speech-output-control.ts` | **TTS 输出控制（打断/抢占/排队）** |
| `stores/system-audio-lipsync.ts` | **用系统音频驱动口型**（不只是 TTS 音频） |
| `composables/use-speech-output-voicing.ts` | 选择用哪个音色输出 |
| `*trace.ts`（voice-input-trace / speech-output-trace） | 输入/输出全链路追踪（可观测性） |

**对星巢的直接启示**：星巢要做语音，别只做"点一下录音→ASR"，至少要抄这四个：
① **输入模式**（按住说话 / 连续对话两档足够）；② **结束判定**（`voice-end-judge` 思路：静音 + 语义完整度）；
③ **输出打断**（TTS 播放中用户一说话就停，`speech-output-control`）；④ **trace**（每轮语音留一条输入→ASR→LLM→TTS→播放的追踪记录，便于调参）。

### 5.5.2 电脑操作走 MCP + 三档审批（证据：`services/computer-use-mcp`）

该服务 README 原文要点：

> executes desktop, terminal, browser, and workflow operations for AIRI.
> **AIRI owns planning and the Desktop Host approval window. This package owns execution, workflow steps, trace, and the service approval mode.**
> Windows observation and input use the AUV runner. Terminal launches processes.
> Desktop Host modes **`ask`, `auto`, and `full`**.

依赖证据：`@modelcontextprotocol/sdk`（MCP 官方 SDK）、`@auv-js/sdk`（桌面观察/输入 runner）、`node-pty`（终端）、`ws`、`zod`/`valibot`、`chrome-extension/` 目录（浏览器操作）、`validation/` 与 trace。

**架构要点（与星巢对比）**：

| 设计点 | AIRI | 星巢现状 | 建议 |
| --- | --- | --- | --- |
| 规划/执行分离 | 主程序只做规划，MCP 服务只做执行 | 同一进程内 `companion-input.ts` 直接执行 | 中期把执行层抽成独立 MCP 服务 |
| 权限分级 | **ask / auto / full 三档** | 只有全局总开关 + Ctrl+Alt+Q 暂停 | **直接抄三档**：ask=每次弹确认、auto=白名单应用自动、full=不再询问（危险） |
| 对外协议 | **MCP**（别的 agent 也能调用） | 自有 REST `/api/companion/input` | 加一层薄 MCP 适配（成本低，价值高） |
| 输入方式 | AUV runner（Windows 观察+输入） | UIA / 窗口消息，**不碰真实光标**（更安全） | 保持星巢方案（安全优先），只借协议与审批 |
| 可观测 | `trace` + `validation/` | 有动作记录（最近 30 条） | 补"每步 trace + 截图快照" |

> 结论：星巢的执行层安全设计（不碰真实光标、hwnd 定向）**优于** AIRI 的 AUV runner 路线，但**协议（MCP）与审批（ask/auto/full）该抄**。

### 5.5.3 语音链路的实证细节（来自 `voice-and-lipsync.md` 专项报告）

**选型（全部原生 Web，无重框架依赖）**

| 环节 | 实现 | 证据 |
| --- | --- | --- |
| 音频流 | `ReadableStream` + `AbortController` + **AudioWorklet** + `@moeru/eventa` 事件总线 | `packages/stream-kit`、`pipelines-audio` |
| **VAD** | `@huggingface/transformers` 加载 **`onnx-community/silero-vad`**，跑在 Web Worker | stage-ui 依赖 `@huggingface/transformers` |
| 口型 | **`wlipsync`** | `packages/model-driver-lipsync` |
| 供应商 | 经 **xsai** 适配（OpenAI 兼容优先） | `packages/provider-inference` |

**全双工（barge-in）的设计文档级证据**：ADR `docs/ai/adr/2026-10-16-voice-input-layers.md` 把语音输入拆成 **五层**：
`Capture → Signal → Policy → Runtime → Projection`，其中 Policy 是**纯函数**（`core-agent/src/voice/policy/rules.ts`，阈值 0.6→段内 0.18、**1200ms 静音封口**、**360ms 预卷**）。

打断顺序（可直接照抄）：
```
attempt.ts:152 → response.ts:576 → playback.stop({ fadeMs: 100 })
  → audio-output.ts gain 线性淡出 → 等 silenced 回执 → 才重新开麦
```
> 关键点：**先淡出、再掐生产者、最后才开麦**。顺序反了就会自激（把自己的 TTS 当用户输入）。

**回声处理**：AIRI **没有独立 AEC 包**（全量检索 `aec` 0 命中），靠四道回避式防线：
浏览器 `echoCancellation` + "等静音才开麦" + 停播后 **800ms 冷却**（`voice-input-suppression.ts`）+ 噪声底门控（`band-gate.ts`）。

**口型链路**：`playback.connect(node)`（注释直说是 lip sync worklet 预留）→ worklet 输出 **AEIOU** → 纯逻辑 `vowel-driver.ts`（winner+runner、**160ms 迟滞**、开启 50 次/秒、关闭 30 次/秒）→
Live2D 映射 `ParamMouthOpenY`（`Model.vue:404`）/ VRM 映射 `aa/ee/ih/oh/ou`。

**工程约束（重要）**：这些 `@proj-airi/*` 包**几乎全是 `private: true`、npm 上 404**（只有 `stream-kit` 发布了）→
**不能 `pnpm add`，只能抄源码/自己实现**。星巢落地要按"自己写"估算工作量，不能按"装包"估。

**星巢落地估算（该报告结论）**：MVP 单人 **6–9 人日**，四步：
1. Fastify 侧加两个 **OpenAI 兼容代理**（ASR/TTS），把供应商差异挡在服务端；
2. 前端麦克风 + VAD（**唯一硬新增依赖 `@huggingface/transformers`**，silero-vad 模型约十几 MB）；
3. SSE 接 TTS + 打断（**打断事件必须落库进上下文**，否则模型不知道自己被打断）；
4. 口型先用 `chibiSvg` 音量驱动（零依赖），后续换 Live2D/VRM 再上 `vowel-driver` 那套。
最大风险：**Qwen27B 常驻与 TTS/ASR 抢显存**；以及缺"等静音再开麦"导致自激。

### 5.5.4 Agent / 插件 / 执行记录（实证，来自 `core-memory-agent.md`）

**① Agent 循环（`core-agent`）**：以「**round = 一次模型调用 + 它引发的全部工具调用**」为一等公民；`maxSteps` 默认 **30**，只限"决策轮"不限工具数；到上限先把当前轮结算完再产**可续跑 checkpoint**（不是硬中断）。
工具定义走 `@xsai/tool` + valibot/xsschema；MCP 只做 `builtIn_mcpListTools` / `CallTool` 代理（**包本身不依赖 MCP SDK**）。
工具派发结果分三态：`response_received` / `failed_before_dispatch` / `outcome_unknown`，**`outcome_unknown` 一律不重放**（防重复副作用）。

**② 上下文预算（`context-budget.ts`）**——很值得抄的公式：
```
softLimitBytes = min(256KB, floor((ctxWindow − outputReserve − 5%边际) × 0.75))
```
要点：**字节估算只用来"调度压缩"，绝不用于"拒绝请求"**（避免误杀）。

**③ 执行记录四段式（`computer-use-mcp`）**——比单纯"日志"强得多：
`modelDecision`（模型为什么这么做）→ `authorization`（谁批准的、哪一档）→ `execution`（实际执行了什么、参数、结果）→ `businessVerification`（**业务是否真的达成**）。
两条铁律：**delivered ≠ 业务达成**（窗口收到了但不代表生效，需二次验证）；**结果未知时 `doNotReplay`**。
配套：每次动作变更**重新解析窗口**（拒绝 stale / cross-window 坐标），默认 `defaultCaptureAfter=true`（动作后自动补截图），写 `audit.jsonl`，**禁止操作 AIRI 自身进程**。

**④ 插件是两套并存**：
- `plugin-protocol`：基于 **WS/Eventa 事件**，module 生命周期 + `permissions` + capability 贡献 + **k8s 式 labels 路由**；
- `plugin-sdk`：**`extension.airi.json`**（`manifestVersion: 2`）+ 严格校验 + **五区权限** + Kit 精确版本与**预占/回滚** + `cacheBustKey` 热重载；
- 4 个示例插件完成度差异巨大：`bilibili-laplace` 只有 `console.warn('WIP')`、`game-chess` 只有 package.json、`claude-code` 是 hooks→`input:text` 的 CLI 桥、**只有 `web-extension` 是真实实现（WXT 扩展）**。

### 5.5.5 渲染与舞台（实证，来自 `stage-and-rendering.md`；含对本文早期推测的勘误）

**先纠正三点（我最初基于依赖表的推测是错的）**：
1. `stage-ui-live2d` **确实用 `pixi-live2d-display@^0.4.0`**（不是自研 pixi 接入）；
2. AIRI **没有绕开 Live2D Cubism 许可**（Cubism Core 由 `@proj-airi/unplugin-live2d-sdk` 构建期下载，仍需遵守 Cubism SDK 条款）；
3. `stage-ui-tachie` 是「**一个情绪 = 一整张图**」，**不是**分层立绘。

**舞台抽象的真实情况（别被"64 个包"迷惑）**：
- **没有统一的 `StageModel` 接口，也没有渲染器注册表**；
- 实际是：`StageModelRenderer` 枚举（`stage-ui/src/stores/settings/stage-model.ts:13`）+ `DisplayModelFormat → renderer` 的 **switch 表**（:94-115）+ `Stage.vue` **822 行 `v-if` 配电盘**；
- 各后端只靠**隐式约定**统一（`canvasElement` / `captureFrame` / `setEmotion`）；
- **真正的"热插拔"发生在模型层（换模型文件），不是渲染器层（换引擎）**。

> ⇒ 所以「多渲染后端热插拔抽象」**不值得抄**（AIRI 自己也没做到），但下面两点非常值得。

**值得抄 ①：格式表 → 适配器 + 三层通道**
`DisplayModelFormat` 查表得到适配器，然后统一三条通道：
- **情绪**：9 值枚举，每个后端各带一张映射表（Live2D 表情名 / VRM expression / tachie 整图）；
- **动作**：用 **ACT marker** 下发（不是硬编码调用）；
- **口型**：统一为**标量口径**（0–1 的 mouth open），后端各自映射（Live2D `ParamMouthOpenY` / VRM `aa/ee/ih/oh/ou`）。

**值得抄 ②：参数所有权模型（专治"说完嘴不闭 / 切表情卡住"）**
- Live2D 走 **pre / layer / final 三段插件链**；`useMotionUpdatePluginLipSync` 用「**200ms 释放 + 500ms 交接保持**」避免口型与动作抢同一参数；
- VRM 侧 viseme **让位**给表情动画；
- 本质：给每个可写参数定义"谁拥有、何时释放、如何交接"。星巢若上 Live2D/VRM，这层不做就一定会遇到"嘴闭不上"。

**星巢的现状与升级路线（该报告结论）**：

| 项 | 结论 |
| --- | --- |
| 透明置顶 + 逐像素点击穿透 | ✅ **星巢已达标**（`apps/desktop/main.cjs:304-331`、`PetWindow.tsx:132-185`）→ **别动** |
| 第一步：tachie 式"整图换情绪" | **0.5 天**，零新依赖（每个情绪一张 PNG，按状态切换）——最快提升"活人感" |
| 第二步：VRM 3D 桌宠 | **1–2 天**；`three@0.180` 已满足 `@pixiv/three-vrm` peer 要求，**MIT 许可干净**；弹簧骨直接用 `springBoneManager` |
| 第三步：Live2D | **2–4 天**，且 **Cubism 许可是阻塞项：必须先确认许可再写代码** |

> 结论：星巢想升级角色呈现，性价比顺序是 **tachie（0.5 天）→ VRM（1–2 天）→ Live2D（许可先行）**；不要先去啃"抽象舞台层"。

---

## 6. 不建议照搬的部分

| 项 | 原因 |
| --- | --- |
| Vue 组件体系（`ui`、`stage-ui`、`stage-pages`、UnoCSS、TresJS） | 星巢是 React + 自研设计系统，改写成本 > 收益 |
| h3 + crossws 服务端 | 星巢 Fastify 已成熟（路由/校验/SSE/静态托管），无必要迁移 |
| 浏览器内 WebGPU 推理 + candle 原生推理 | 星巢的重计算都在本机服务（ComfyUI/Qwen/Swift），无需在渲染进程跑模型 |
| DuckDB WASM / pglite | 单用户单机，SQLite + 暴力检索足够 |
| 三端（含移动）分发 | 个人工作台当前只服务本机桌面 |
| 游戏 agent（Minecraft/Factorio/KSP） | 工程量巨大，且与"工作台"目标偏离；除非明确想做陪玩 |

---

## 7. 落地路线（合并三份专项报告后的最终建议）

### P0（1–2 周内可做，收益最大）

| # | 事项 | 工作量 | 关键依赖 | 风险 |
| --- | --- | --- | --- | --- |
| 1 | **语音输入（录音 → VAD → ASR → 打断）** | 4–6 人日 | `@huggingface/transformers`（silero-vad）+ 本地 whisper.cpp 或厂商 ASR | 与 Qwen27B 抢显存；缺"等静音再开麦"会自激 |
| 2 | **本地 TTS 播放（Kokoro / edge-tts）+ 打断** | 2–3 人日 | ONNX Kokoro 或 edge-tts | 打断事件必须落库进上下文，否则模型不知道自己被打断 |
| 3 | **桌宠 tachie 式情绪整图 + 音量驱动口型** | 0.5–1 人日 | 零新依赖 | 无 |

> 三个 P0 加起来 ≈ **7–10 人日**，就能把"打字陪伴"变成"能听会说、会看人、会闭嘴"的陪伴。

### P1（中期）

| # | 事项 | 工作量 | 说明 |
| --- | --- | --- | --- |
| 4 | **长期记忆（SQLite 轻方案）** | 2–3 人日 | 见 §5「P1 记忆」表：`memories` 表 + 6 条写入规则 + 索引注入（≤2500 token），**不引 pgvector** |
| 5 | **上下文预算（抄 `context-budget.ts` 公式）** | 0.5 人日 | `softLimitBytes = min(256KB, floor((ctx−reserve−5%)×0.75))`，只用于调度压缩、不拒绝请求 |
| 6 | **执行记录四段式 + `doNotReplay`** | 1–2 人日 | `modelDecision / authorization / execution / businessVerification`；对 `companion/input` 改造 |
| 7 | **操作权限三档（ask / auto / full）** | 1 人日 | 在现有总开关之上加分级；`full` 必须显式确认 |

### P2（可选/长期）

| # | 事项 | 说明 |
| --- | --- | --- |
| 8 | VRM 3D 桌宠 | 1–2 天，three 已满足 peer，MIT 干净 |
| 9 | Live2D | 2–4 天，**先确认 Cubism 许可** |
| 10 | MCP 暴露（把 `companion/input`、`observe`、图像生成做成 MCP） | 成本低、价值高：别的 agent（DSH/Claude Code）可调用星巢能力 |
| 11 | 插件注册表（`extension.airi.json` 那套 manifest + 五区权限） | 个人工具短期不必 |
| 12 | 游戏陪玩（Minecraft/Factorio） | 工程量巨大，与"工作台"目标偏离 |

---

## 8. 小结（给决策用）

1. **AIRI 最有价值的三件事**：①「Brain/Ears/Mouth/Body」这套**功能分层话术与验收清单**；②**语音全链路**（客户端 VAD+ASR、多供应商 TTS 含本地 Kokoro）；③**舞台抽象 + 自动眨眼/注视**这类"廉价但极大提升活人感"的表现层细节。
2. **星巢不必转型**：两者目标不同（工作台 vs 数字生命）。星巢应在"陪伴外壳"上补语音与表现力，在"生产力内核"上补长期记忆，其余不追。
3. **最快见效的三步**：语音输入（录音+VAD+本地 whisper）→ 本地 Kokoro TTS 播放 → 桌宠注视/眨眼 + 说话动效。

> 实现细节见同目录三份专项报告：`voice-and-lipsync.md`、`stage-and-rendering.md`、`core-memory-agent.md`。
