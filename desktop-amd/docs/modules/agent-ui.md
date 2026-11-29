# 联网创作 Agent · 前端模块（agent-ui）

> owner：agent-ui 子任务（对话页 × 联网创作 Agent × 设置页小节）
> 最后更新：2026-11-24 09:55（Asia/Shanghai）
> 当前状态：**Round 11 完成——批量创作弹窗新增「历史批次」面板（后端持久化 JSONL，最近 20，载入只读快照/运行中可取消）；批量卡片取消改为调用 `POST /api/agent/batches/:id/cancel` 并显示 canceled/running 统计；历史批次可写入当前会话；单条结果卡片新增「运行历史」（最近 10 条 runs，可展开来源/提示词/图片）。真实 fixture + CDP 桩 11/11 通过，截图 `progress/pages/chat-batch-history.png`。**

## 1. 「联网创作 Agent」是什么

用户在对话页说出创作类指令（例：**「帮我生成游戏《少女前线》里面的 95 式角色的插画」**），
前端**自动**发起 `POST /api/agent/illustration`（SSE），在消息流里展示 7 步流水线：

```
解析需求 → 联网搜索 → 打开浏览器 → 提取设定与立绘 → 生成提示词 → ComfyUI 出图 → 校验结果
```

同时展示：来源链接、参考图（可放大）、提示词（正向 / 负向 / 风格 / 标签，可一键复制）、
生成插画（可放大 / 打开原图 / 在画廊查看 / 去图像工作室），并支持 **停止（AbortController）** 与 **重试**。
完成后追加一条 assistant 摘要（Markdown），并**自动把完整结果归档到文档工作室**（`/api/docs/paste` → `/docs?doc=<id>`）。
会话消息本身仍未写入后端数据库（没有 append-message 接口），卡片与归档处都有明确说明。

## 2. 文件与所有权

| 文件 | 说明 |
| --- | --- |
| `src/web/components/agent/intent.ts` | 意图识别纯函数（规则见第 3 节） |
| `src/web/components/agent/steps.ts` | 7 步定义、初始步骤、step 合并、结束态收尾 |
| `src/web/components/agent/agentApi.ts` | fetch/SSE 客户端：config、illustration、run、browser test、runs；404 降级；错误建议 |
| `src/web/components/agent/agentPersist.ts` | 结果持久化：写会话（`createAgentConversation` / `appendAgentMessage` / `parseAgentMessageMeta` / `persistedAgentRunIds`）+ 归档兜底（`/api/docs/paste`） |
| `src/web/components/agent/AgentLastRunCard.tsx` | 上次结果快照：压缩/读写 `localStorage['starnest.agent.lastRun']`（`persisted`/`conversationId` 用于去重），折叠卡（查看详情/去归档/隐藏） |
| `src/web/components/agent/AgentRunCard.tsx` | 进度卡片 + 归档入口 + 完成摘要生成函数 `buildAgentSummary()` |
| `src/web/components/agent/agentBatchApi.ts` | 批量创作契约：类型 / 创建批次 / 轮询快照 / 失败建议 / 汇总与归档 Markdown |
| `src/web/components/agent/AgentBatchModal.tsx` | 批量创作弹窗：多行输入（≤5）/ 模型 / 搜索源 / ComfyUI 模板 |
| `src/web/components/agent/AgentBatchCard.tsx` | 批量卡片：子任务状态/来源/参考图/缩略图/错误建议/取消/重试失败项/写入会话/保存文档 |
| `src/web/components/agent/AgentHistoryModal.tsx` | 单条运行历史：最近 10 条 runs，展开来源/提示词/参考图/生成图（Round 11） |
| `src/web/components/agent/AgentSettings.tsx` | 设置页「联网创作 Agent」小节（含真实浏览器自检结果） |
| `src/web/pages/Chat.tsx` | 对话页集成：模式开关、自动触发、消息流合并、停止/重试、完成后自动归档、普通对话回归保护 |
| `src/web/pages/Settings.tsx` | 只在「创作引擎」分区末尾追加 `<AgentSettings />`（另加 hint 文案与 `agent.css` 引用） |
| `src/web/styles/agent.css` | 本模块全部样式（只用 app.css token，无硬编码颜色/渐变/发光） |

**没有改动**：`src/web/App.tsx`、`src/web/lib/**`、`src/web/components/{ui,icons,Markdown,ModelPicker}.tsx`、
其它页面、`src/server/**`、`src/shared/**`、`package.json`、`src/web/styles/app.css`。
`settings.css` 也保持原样（新样式全部在 `agent.css`）。

## 3. 意图识别规则（intent.ts）

> 设计原则：**宁可漏判，也不误判**。普通对话仍是默认行为；只有同时满足「创作动作/产物」+「作品/角色主体」才触发。

判定顺序（任一守卫命中即跳过）：

1. 空消息 / 长度 > 500 → 跳过
2. `NEGATION`：不要 / 别 / 不用 / 无需 / 取消 + 画 / 生成 / 绘制… → 跳过
3. `DIAGRAM`：流程图 / 关系图 / 架构图 / 思维导图… → 跳过（要的是沟通图，不是插画）
4. `CONSULT`（怎么画、怎么生成、教程、画法、原理、评价、分析、解释、介绍、攻略、剧情…）且**没有明确请求语气** → 跳过
5. 问句（结尾 `？/吗/呢`）或评价口吻（好看 / 不错 / 喜欢 / 觉得…）且没有明确请求语气 → 跳过
6. `NOISE`（文案 / 报告 / 代码 / 脚本 / 计划 / 攻略 / 章节…）且没有插画/立绘/同人图等产物名词 → 跳过
7. 主体：必须有 `《作品名》`、`「名字」` 或 角色 / 人物 / 游戏 / 动漫 / 番剧 / 手游 / 二次元 / 舰娘 / 干员 / VTuber… 之一
8. 动作/产物：必须有 `ART_NOUN`（插画 / 立绘 / 同人图 / 角色图 / 壁纸 / 插图…）或 `GEN_VERB`（生成 / 画 / 绘制 / 出图…）

命中后返回 `{ matched, reason, hint, title, character }`：`hint` 显示在输入框旁（如「识别到《少女前线》插画需求，将自动联网创作」），
`title` 来自《》，`character` 为启发式提取（如「95 式」），仅用于提示文案。

已回归的规则矩阵（21 条，`.tmp` 临时脚本 `node --import tsx` 跑过，脚本已删除）：

| 输入 | 结果 |
| --- | --- |
| 帮我生成游戏《少女前线》里面的 95 式角色的插画 | ✅ 命中（title=少女前线，character=95 式） |
| 帮我画一张《少女前线》95式的同人图 | ✅ 命中 |
| 给《原神》的雷电将军画个立绘 | ✅ 命中 |
| 能帮我生成《少女前线》95式的插画吗？ | ✅ 命中（「帮我」算明确请求） |
| 帮我生成《少女前线》的攻略 | ⛔ 跳过（noise） |
| 怎么画《原神》角色的立绘？ | ⛔ 跳过（consult） |
| 评价《少女前线》的角色立绘 | ⛔ 跳过（consult） |
| 帮我分析《少女前线》95式立绘的设计 | ⛔ 跳过（consult；「帮我」后不是创作动词） |
| 《少女前线》角色插画好看吗？ | ⛔ 跳过（question） |
| 画一个流程图，说明《少女前线》游戏的架构 | ⛔ 跳过（diagram） |
| 不要生成《少女前线》的插画 | ⛔ 跳过（negated） |
| 生成一张赛博朋克风格的头像 | ⛔ 跳过（no-subject） |
| 帮我把今天的任务排个优先级 | ⛔ 跳过（no-subject，走普通对话） |

入口在 `Chat.tsx` 的 `send()`：
- 联网创作开关为 **自动** 且消息命中意图且**没有附件** → 清空输入 → `startAgentRun()`（不走 `/api/chat/stream`）；
- 其它情况 → 原普通流式对话（附件、人格、会话切换等原有能力全部保留）。

## 4. 对话页交互

```
chat-main
├─ chat-toolbar（原有：模型 / 人格 / 系统提示 / 隐藏思考）
├─ agent-mode-bar
│   ├─ 「联网创作模式 · 可点此切回普通对话」chip（点击切 off；off 时文案变为「普通对话模式 · 点此恢复自动联网创作」）
│   ├─ 一句说明
│   └─ 后端未就绪时的「去设置查看」链接
├─ messages（时间线：聊天消息 + 联网创作卡片按时间合并）
│   ├─ msg（历史消息 / 乐观消息 / 流式回复，原有渲染逻辑）
│   └─ agent-run
│       ├─ msg.user（用户指令气泡，带「联网创作」时间标记）
│       ├─ msg.assistant → AgentRunCard
│       └─ msg.assistant → Markdown 摘要（仅 done 时）
├─ composer
│   ├─ 「联网创作 · 自动 / 关闭」开关（localStorage: `starnest.agent.mode`，默认 auto）
│   ├─ 意图实时提示（已识别 / 「已关闭，点此开启」）
│   └─ 进行中时显示「停止创作」
└─ SystemPromptModal（原有）
```

- 停止：卡片右上「停止」或输入框旁「停止创作」，调用 `AbortController.abort()`，卡片状态 `stopped`，running 步骤退回 pending（不算失败），可「重新运行」。
- 重试：失败/停止/完成后的卡片都有「重试」，复用同一张卡片原地重置，再跑同一句指令。
- 同一时间只允许一个联网创作运行；运行中发送被禁止（输入框旁有明确按钮）。
- 新建对话 / 切换会话 / 页面卸载都会中止进行中的 Agent 请求并清空卡片。
- 普通对话模式（off）下命中创作意图时，输入框旁提示「创作意图已识别，点此开启联网创作」。

## 5. SSE 事件处理（agentApi.ts）

请求：`POST /api/agent/illustration`，`Accept: text/event-stream`，body 见后端契约（`instruction` + 可选 provider/model/template/headless/searchEngine/maxRefs）。
配置读取：`GET /api/agent/config`（兼容裸 `AgentConfig` 或 `{config}`）；保存：`PUT`（服务端支持部分更新，前端发完整配置）。
运行前把配置合并到请求体：`headless/searchEngine/maxRefs` 来自 config，`providerId/model` 缺省回退到**当前对话所选模型**。

解析实现（自研，不改 `lib/api.ts`）：

- 按 `\n\n` 切事件块，兼容 `\r\n`；多行 `data:` 用 `\n` 拼接；`event:`/`id:`/`retry:` 忽略。
- `:` 注释行（后端 15s 一次的 `: ping`）与非 JSON 的 `data:`（如 `ping`）→ 记为心跳，**不产生 UI 事件**。
- JSON 事件按 `AgentEvent.type` 分发：`step` / `log` / `sources` / `references` / `prompt` / `image` / `done` / `error`；
  非法 JSON 行跳过，不打断流。
- 收到 `done` 或 `error` 即视为终态；随后流关闭不会误报断线。
- **断线提示**：流结束但没有 `done/error` → `onDisconnect` → 卡片 error：「流式连接已断开，没有收到 done 事件…」+ 重试建议。
- **静默看门狗**：45s 无任何数据（≈3 次心跳）→ `onStall` → 卡片实时日志提示「连接似乎中断了…」，不强杀请求，用户可停止/重试。
- **中止**：`fetch` 携带 `AbortController.signal`；`AbortError` → 卡片 `stopped`，不弹失败。
- `step` 合并（steps.ts）：
  - 后端可能先发 7 个 `pending` 步骤（当前实现如此），之后逐条推进；按 `id` 对齐固定 7 项；
  - 防御：若某步 `running/done/error` 时前面还有 `pending`，自动把前序标 `done`；
  - 结束时 `finalizeSteps`：done → 全部收尾为 done；error → running 标红、pending 保留；stopped → running 退回 pending。
- `done.result` 是权威快照：用其中的 `steps/sources/references/prompt/images/jobId/parsed/demo/error` 覆盖本地状态。

## 6. AgentRunCard

- 头部：标题、演示引擎 chip、状态 chip（进行中 spinner / 完成 / 失败 / 已停止）、起始时间、耗时；右侧「停止」或「重试」。
- 进度条：已完成步数 / 7。
- 时间线：pending 灰点、running spinner、done ✓、error ✗；当前步骤 inline 展示 detail 与最新日志，其它步骤 `<details>` 折叠；
  下方实时日志最新一行，`<details>` 可展开最近 60 条日志。
- 来源：标题 + 域名，`target="_blank" rel="noreferrer"` 新窗口打开。
- 参考图：缩略图（88px），点击打开灯箱（`role="dialog" aria-modal`、Esc / 点遮罩关闭、可打开原图）。
- 提示词：摘要 + 正向 / 负向 / 风格（mono 等宽、可换行）+ 标签 chips；每个字段与「复制全部」都可一键复制（`copyText`，带 toast）。
- 生成图：`<img>`（点击放大）、「打开原图」、「在画廊查看」（`/gallery?job=`，点击后画廊自动打开本次作品预览）、「在图像工作室打开」（`/image?job=`，直接定位任务）；
  有 jobId 时显示用户价值文案「在画廊中定位本次结果」（Round 8 按 QA-DCG-24 修正，不再暴露内部深链术语）。
- 失败：展示后端 error **原文** + 「建议」（`errorHint`）+「重试策略：…」（`retryHint`，400/404/409/超时各不相同）+ 「重试」，
  后端未就绪时额外「去设置检查」「用普通对话重发」。
- 摘要写入当前会话（`data-testid="agent-conversation"`，主路径）：完成后自动调用
  `POST /api/conversations/:id/messages`（body `{role:'assistant', content, providerId, model, personaId, meta}`）；
  无会话时先用 `POST /api/conversations` 创建（标题「联网创作 · <作品/角色>」）；成功显示「已写入当前会话 / 刷新后消息仍在」+「查看会话」。
  失败显示「写入会话失败，已保留归档」+「重试写入」；若会话是本次新建且写入失败，会删除空会话避免残留。
  `meta` 以 `agent-meta:<json>` 存进消息 `reasoning`（含 runId/docId/jobId/images），刷新后前端据此识别并隐藏 localStorage 上次结果卡片（去重），
  同时不把 `agent-meta` 当「思考过程」展示，消息上方显示「联网创作摘要」标记。
- 结果归档（`data-testid="agent-archive"`，兜底）：完成后自动把解析 / 来源 / 提示词 / 图片 / 流水线整理为 Markdown，
  经 `POST /api/docs/paste` 存为文档；卡片显示「已归档到文档工作室：<文件名>」+「复制链接」，
  失败可「重试归档」；摘要里同步给出 `#/docs?doc=<id>` 链接。
- 底部：状态相关提示（运行中可停止；完成后说明已写入会话与归档位置）+ jobId 缩略。
- 完成摘要（`buildAgentSummary`）：Markdown 输出角色解析 / 参考来源链接 / 提示词摘要 / 生成图引用 / 归档链接；
  写入会话时使用 `{persisted:true}` 版本，尾巴是「本次结果已写入当前会话，刷新后仍可查看」。

**可访问性**：卡片是 `role="region"` + `aria-label`，运行中 `aria-busy`；卡内有一个视觉隐藏的
`aria-live="polite"` 播报区（步骤变化播报「第 N/7 步：xxx，进行中」/「已完成」）；停止/重试/放大/归档等按钮都有
`aria-label`；Tab 顺序自然（头部按钮 → 步骤详情 summary → 日志 → 来源 → 参考图 → 提示词复制 → 生成图 → 归档），
`:focus-visible` 用 `--accent` 描边，灯箱打开后焦点落在「关闭」按钮。

**上次联网创作结果（localStorage）**：最近一次成功结果压缩后写入 `localStorage['starnest.agent.lastRun']`
（只存 URL 与摘要、剔除 `data:` 大图、摘要截断 4000 字）。打开**非空会话且当前没有卡片**时（例如刷新后），
消息流末尾出现虚线折叠卡「上次联网创作结果（已结束）」，提供「查看详情」（展开解析/来源/提示词/图片/归档）、
「去归档」（`#/docs?doc=`，无归档时提示）与「隐藏」；不占对话历史。

**持久化策略（Round 8 起）**：主路径是写入当前会话（新后端接口），刷新后消息仍在；
归档文档作为兜底与完整归档（含 7 步流水线明细），localStorage 上次结果作为跨会话/离线概览，
三者通过 `agent-meta.runId` 与 `persisted/conversationId` 去重，不会重复展示。若后端回滚到没有 append-message 接口的版本，
会话写入失败会自动退回归档方案，卡片给出重试入口。

### 批量角色插画（Round 9）

**入口**：对话页工具栏「批量创作」按钮（单条流水线/批量运行中禁用），弹窗内每行一个角色/指令（≤5，自动去重/截断），
可选提示词模型（`ModelPicker capability="chat"`，留空跟随对话页）、搜索源（bing/baidu/moegirl/fixture）、
ComfyUI 模板（`GET /api/media/comfy/templates` 的 image 模板，如 sdxl-anime/sdxl-t2i；下拉读取失败退化为手动输入）。
提交调用 `POST /api/agent/illustration/batch`（默认 JSON 快照，后台顺序执行），前端每 1.5s 轮询
`GET /api/agent/batches/:id` 更新卡片；后端亦提供 `Accept: text/event-stream` 与 `/batches/:id/events` SSE（当前 UI 用轮询，便于取消/恢复）。

**历史批次（Round 11）**：弹窗底部新增「历史批次」面板（`data-testid="agent-batch-history"`），读取
`GET /api/agent/batches?limit=20`（后端持久化 `data/agent/batches.jsonl`，最近 20 个）。每行显示时间 / 角色数 / 成功·失败·取消数 / 状态
（运行中/已完成/已取消，`restored` 标注重启恢复）；点击行载入**只读快照卡片**（`AgentBatchCard` + `history` 标记，复用子任务/缩略图/持久化能力），
运行中的历史批次仍可「取消」；「刷新」重新拉取。

**卡片（`data-testid="agent-batch-card"`）**：
- 头部状态「准备中/进行中/已完成/已取消/失败」、`完成/总数 · 失败数 · 已取消数`、批次日时间与 batchId 短码
  （保留 `batch_` 前缀 + 前 6 位，如 `batch_b711a9…`；`title` 提供完整 id；Round 10 修复 QA-R17-02 的 `tch_` 截断）；进度条按完成+失败+取消推进。
- 每个子任务一行（`data-testid="agent-batch-item"`，`data-status` 可断言）：
  - pending/running：进度条 + 当前步骤标题（来自 7 步阶段）；
  - succeeded：成品缩略图（点击灯箱/打开原图）、`N 条来源`、`N 张参考图`、演示引擎 chip、
    **一个可见主操作**「在画廊中定位本次结果」（`/gallery?job=`）；「复制来源链接」与 7 步详情折叠进「更多」（Round 10 修复 QA-R17-04 的操作重复/密度）；
  - canceled：`已取消 · 用户取消（尚未开始）`；failed：后端错误原文 + `agentErrorAdvice` 的「建议 + 重试策略」（安全拒绝 / 站点超时 / 无 ComfyUI 等分类）。
- 操作：进行中「取消」→ **调用后端** `POST /api/agent/batches/:id/cancel`（pending 立即 canceled、正在跑的允许完成），
  卡片显示「取消结果：已取消 N 个待执行子任务 · 仍有子任务在运行 / 没有运行中的子任务」（Round 11）；结束后若有失败「重试失败项（n）」
  （用失败指令新建一个批次卡片，原失败记录保留）；完成后「写入当前会话」/「保存为文档」（历史批次同样可用）。
- 持久化：写入会话 = `POST /api/conversations/:id/messages` 一条 assistant 汇总消息（每角色图片链接 + 来源数 + 失败原因，
  meta `kind:'agent-batch'` + batchId + images）；无会话先创建「批量角色插画 · N 个角色」。保存文档 = `/api/docs/paste`
  生成 `批量角色插画-N个-时间.md`（每角色解析/来源/提示词/图片/错误）。刷新后会话里的批量汇总消息仍在（带「联网创作摘要」标记），
  批量卡片本身是前端状态，但可从「历史批次」重新载入（后端持久化 JSONL）。

**单条运行历史（Round 11）**：单条 `AgentRunCard` 非运行态右上角「运行历史」打开 `AgentHistoryModal`：
读取 `GET /api/agent/runs?limit=10`（响应头 `X-Total-Count`，后端持久化 `data/agent/runs.jsonl`），列出时间/角色/指令/状态/来源数/图片数；
展开单条可看角色解析、来源链接、提示词（可复制）、参考图与生成图缩略图（灯箱/打开原图）。

## 7. 设置页「联网创作 Agent」小节

位置：设置 → **创作引擎** → 最下方 `<AgentSettings />`（`data-testid="agent-settings"`）。

| 字段 | 控件 | 说明 |
| --- | --- | --- |
| `headless` | Switch | 默认关闭；关闭时**真实打开浏览器窗口**，开启时无头运行 |
| `searchEngine` | select | `bing` / `baidu` / `moegirl` / `fixture`；fixture 标注「仅测试」，不联网 |
| `maxRefs` | number | 1–8，默认 4（与后端 zod 校验一致） |
| `maxPageChars` | number | 1000–20000，默认 8000（与后端 zod 校验一致） |
| `providerId` / `model` | `ModelPicker capability="chat" allowEmpty` | 生成提示词用的模型；留空跟随对话页当前模型；可「跟随默认」清除 |
| `templateId` | select | 读取 `GET /api/media/comfy/templates` 的 image 模板；读取失败时退化为手动输入 |
| 浏览器自检 | 输入框 + 「测试浏览器」 | 真实 `POST /api/agent/browser/test`（带 `headless` 草稿值），展示 模式（无头/可见窗口）/ 标题 / 字数 / 图片数 / 后端耗时 / 往返耗时 / URL / 正文预览 / 浏览器可执行文件；失败展示后端错误 |
| 保存 | 「保存设置」 | `PUT /api/agent/config`；成功后本机缓存同步 |

后端 404/405/501/503 时：chip 显示「后端未就绪 · 本机缓存」，配置落 `localStorage: starnest.agent.config`，
保存提示「已先保存到本机浏览器」；接口恢复后再点保存即同步。所有数值在 `normalizeAgentConfig` 里再次 clamp，避免脏数据。

## 8. 关键数据结构

```ts
// AgentRunCard.tsx（前端展示态，不落库）
interface AgentRunState {
  id: string;
  instruction: string;
  status: 'running' | 'done' | 'error' | 'stopped';
  steps: AgentStep[];       // 固定 7 项（steps.ts 保证）
  logs: { text: string; at: number }[];  // 最近 120 条
  latestLog?: string;
  sources: AgentSource[];
  references: string[];
  prompt: AgentPromptPack | null;
  images: string[];
  jobId?: string;
  demo: boolean;
  error?: string;
  errorHint?: string;
  retryHint?: string;       // 错误矩阵的重试策略
  notReady?: boolean;       // 404/未挂载
  parsed?: AgentIllustrationResult['parsed'];
  savedDoc?: { id: string; name: string; createdAt: number };  // /api/docs/paste 归档结果
  savingDoc?: boolean;
  saveDocError?: string;
  savedMessage?: { id: string; conversationId: string };       // 写入会话的 assistant 消息
  savingMessage?: boolean;
  saveMessageError?: string;
  startedAt: number;
  endedAt?: number;
  result?: AgentIllustrationResult;
}
```

`AgentLastRunSnapshot`（localStorage 缓存）：`{ version:1, id, instruction, status:'done', startedAt, endedAt?, parsed?,
sources[≤5], references[≤4 URL], prompt(截断), images[≤2 URL], jobId?, demo, summary(≤4000 字), doc? }`。

严格复用 `src/shared/types.ts`：`AgentStep/AgentStepId`、`AgentSource`、`AgentPromptPack`、`AgentIllustrationResult`、`AgentEvent`、`AgentConfig`。
**没有修改 shared 类型**。

## 9. 错误矩阵与建议 / 重试策略

`agentErrorAdvice(message, status?)` → `{ hint, retry }`，卡片分别展示「建议」与「重试策略：…」；`agentErrorHint` 为兼容包装。
`status` 来自 `AgentApiError.status`（HTTP 层）；SSE `error` 事件没有状态码时按错误文案匹配。

| 场景 | 识别 | 建议 | 重试策略 |
| --- | --- | --- | --- |
| **400 安全拒绝 / 参数不合法** | `status=400` 或文案含 安全/违规/敏感/被拒绝/参数不合法 | 请求被拒绝（400：安全拦截或参数不合法） | 修改敏感表述/作品名后再重试；只是描述需求可切普通对话 |
| **404 后端未就绪** | `status∈{404,405,501,503}` 或文案含 未就绪/未实现/资源不存在/not found | 后端尚未就绪（接口未实现或未挂载） | 稍后重试或先切普通对话；确认 57301 已重启加载新路由 |
| **409 并发冲突** | `status=409` 或文案含 并发/正在运行/已有…运行/服务繁忙 | 已有联网创作在运行或服务繁忙（409） | 等当前任务结束后再点重试，避免重复提交（同页只允许一条流水线） |
| **超时（>120s）** | `status` 无；由前端总超时触发（文案含 超时/120s） | 超过 120s 没完成，已自动中止 | 检查浏览器/ComfyUI 是否卡住；切换无头模式或调低 maxRefs 后重试；可先用 fixture 验证链路 |
| ComfyUI / 工作流 / 显存 | 文案匹配 | ComfyUI 未启动或工作流不可用 | 设置 → 创作引擎检查地址与模板，或先用演示引擎 |
| 浏览器 / CDP / 搜索 | 文案匹配 | 浏览器自动化不可用 | 确认 Edge/Chrome 可启动，或打开无头模式 |
| 模型 / 密钥 / 401·403·429 | 文案匹配 | 模型调用失败 | 检查「设置 → 模型与厂商」默认模型与密钥 |
| 其它 | 兜底 | 联网创作失败 | 先重试；持续失败检查后端服务与「设置 → 创作引擎」 |

- **前端总超时**：`AGENT_RUN_TIMEOUT_MS = 120_000`；触发时 `AbortController.abort()` 并把卡片置为 error（不是 stopped），
  与用户手动「停止」区分。验收时可设 `localStorage['starnest.agent.timeoutMs']=3000` 加速（调试钩子，文档已注明）。
- **断线**：流结束但没有 `done/error` → 独立文案「连接已断开」+ 重试策略；45s 无数据时先提示「连接似乎中断」但不强杀。
- **HTTP 状态**：400/409 由 `streamAgentIllustration` 读取非 2xx 响应时抛出 `AgentApiError`，不会误判为未就绪。

## 10. 验证记录（2026-11-23 契约桩 · 2026-11-24 真实后端）

> 第 5 轮（2026-11-23）以后端未就绪为前提用 CDP 契约桩验收（无截图）；
> 第 6 轮（2026-11-24）后端已就绪，改用**真实 fixture 后端 + 真实截图**验收（见 10.4），10.1/10.2 保留为回归基线。

本机命令（Node 不在 PATH，使用 DSH 运行时 Node）：

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node node_modules/typescript/bin/tsc --noEmit        # 0 error
& $node node_modules/vite/bin/vite.js build             # ✓ built（JS 636KB / CSS 115.6KB）
& $node scripts/verify-ui.mjs --only=chat               # ✓ chat dom=900 card=5
& $node scripts/verify-ui.mjs --only=settings           # ✓ settings dom=1055 card=1
```

### 10.1 端到端 UI 验收（契约桩，CDP `Fetch.enable` 拦截）

后端 Agent 当时可能未重启（线上 404），因此用 `.tmp/verify-agent-ui.mjs`（验收后已删除）：
启动 Edge headless → `Fetch.enable` 拦截 `/api/agent/*` 与 `/api/media/comfy/templates` → 返回构造的 SSE；
用真实页面交互（输入 → 点发送 → 等待 DOM）做断言。SSE 包含 7 条 step、log、15s 心跳注释、非 JSON 心跳行、
sources×2、references×2、prompt、image、done；参考图/生成图用内联 `data:image/svg+xml` 避免资源 404 噪音。

**结果：43/43 全部通过**（浅色 aurora 与深色 midnight 各跑一次）。最终构建（`dist/web/assets/index-Jd24tiSD.js`，2026-11-23 21:48）后再次复跑 aurora 43/43。关键证据：

| 断言 | 结果 |
| --- | --- |
| 顶部模式 chip 文案 | ✓「联网创作模式 · 可点此切回普通对话」 |
| 输入框旁联网创作开关 | ✓「联网创作 · 自动」 |
| 普通对话回归（非创作指令） | ✓ assistant 回复正常、未生成 Agent 卡片、测试会话已 DELETE 清理 |
| 7 步时间线 | ✓ steps=7，全部 done |
| 来源 | ✓ 2 条（标题 + 域名，新窗口链接） |
| 参考图 | ✓ 2 张；点击可打开灯箱预览 |
| 提示词 | ✓ 正向/负向/风格/标签齐全；点「复制」出现「全部提示词已复制」toast |
| 生成图 | ✓ 1 张内联图；点击放大；「在图像工作室打开」按钮存在 |
| 完成摘要 | ✓ 含「联网创作完成 / 角色解析 / 参考来源 / 未写入对话历史」 |
| 失败态（SSE error 事件） | ✓ 展示 error 原文「ComfyUI 未启动…ECONNREFUSED」+ 设置/演示引擎建议；done=2、error=1 |
| 重试 | ✓ 同一卡片恢复 7 步全 ✓、失败块清除、生成图重现 |
| 停止 | ✓ 「停止」后卡片 `data-status=stopped`、无残留 running 步骤 |
| 真实 404 降级 | ✓ 模式条提示「后端未就绪」；卡片标记「后端未就绪」+ 中文建议 + 「去设置检查」「用普通对话重发」 |
| console 错误 | ✓ 成功/失败/停止/设置阶段 0 条；404 阶段仅预期的 `/api/agent/*` 资源 404 日志 |
| 设置页小节 | ✓ AgentSettings 渲染；headless 开关；搜索源 4 项且 fixture 标注「仅测试」；maxRefs 存在；template 读取到 `sdxl-anime` |
| 浏览器自检 | ✓ 展示「浏览器可用 / 标题 / 1234 字 / 3 张图 / 耗时 / URL」 |
| 保存配置 | ✓ PUT 成功 toast「联网创作 Agent 设置已保存」 |
| 主题 token | ✓ midnight 卡片背景 `rgb(28,28,26)`（--surface）、文字 `rgb(236,236,234)`；aurora `rgb(255,255,255)` |

### 10.2 深色模式回归

```powershell
PATCH /api/settings {"theme":"midnight"}
& $node scripts/verify-ui.mjs --only=chat      # ✓
& $node scripts/verify-ui.mjs --only=settings  # ✓
# 契约桩脚本再跑一次 --theme=midnight → 43/43（含卡片背景亮度=28 断言）
PATCH /api/settings {"theme":"aurora"}          # 已改回，读回确认 theme=aurora
& $node scripts/verify-ui.mjs --only=chat      # ✓
& $node scripts/verify-ui.mjs --only=settings  # ✓
# 最终构建后又执行了一遍 midnight → verify-ui → aurora，均通过，结束时 theme=aurora
```

### 10.3 真实后端状态

- 源码与运行中服务均已就绪：`src/server/routes/agent.ts` + `src/server/services/browser/*`（backend owner 交付，57301 已重启加载）。
  实测 `GET /api/agent/config` / `POST /api/agent/browser/test` / `POST /api/agent/illustration` 全部 200。
- 旧版「后端 404 降级」逻辑仍保留并验证过（见 10.1），用于意外回滚/未挂载场景。

### 10.4 真实联网创作联调（fixture 模式，2026-11-24 00:04 / 00:09 两轮）

前置操作（不重启 57301）：

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node scripts/agent-fixture.mjs --quiet          # 本机假 wiki：127.0.0.1:8099
# 切配置（原值为 headless=false / bing / maxRefs=4，已备份并恢复）
PUT /api/agent/config {"searchEngine":"fixture","headless":true,"maxRefs":3,"maxPageChars":8000}
```

真实页面交互（`.tmp/verify-agent-real.mjs`，验收后已删除）：打开 `#/chat` → 输入「帮我生成游戏《少女前线》里面的 95 式角色的插画」→
点发送 → 等待真实 SSE `done` → 断言 DOM → 截图 → 再验证 `/gallery`、`/image?job=`、`/docs?doc=` 与设置页真实浏览器自检。

**结果：21/21 全部通过**（真实流水线耗时约 1.1–1.3s）。关键证据：

| 断言 | 真实结果 |
| --- | --- |
| 7 步时间线 | ✓ steps=7 / done=7（后端标题：解析指令→联网检索→打开浏览器→提取设定与参考图→生成提示词→调用绘图引擎→校验产物） |
| 来源 | ✓ 2 条，均为 `http://127.0.0.1:8099/wiki/95` / `/wiki/95-detail` |
| 参考立绘 | ✓ 2 张，URL 均为 `/api/agent/refs/*.png`（本地假 wiki 的 300×300 真 PNG） |
| 提示词 | ✓ 正向 / 负向 / 风格 / 9 个标签（真实规则生成的英文标签） |
| 生成插画 | ✓ 1 张 `/media/images/*.png`（ComfyUI 离线 → mock 演示图，卡片显示「演示引擎」chip） |
| 结果归档 | ✓ 自动保存 `联网创作-95式-20261124-0009.md`，卡片出现「已归档到文档工作室」+ 文件名 + 复制链接 |
| 摘要 | ✓ assistant 摘要包含「联网创作完成 / 角色解析 / 参考来源 / 结果归档」与 `#/docs?doc=` 链接 |
| 画廊联动 | ✓ 点「在画廊查看」→ `#/gallery?job=j_…`，画廊页正常渲染 |
| 图像工作室联动 | ✓ 点「在图像工作室打开」→ `#/image?job=j_…`，图像页正常渲染 |
| 文档深链 | ✓ `#/docs?doc=d_…` 打开归档文档，正文包含「联网创作结果」与 95 式设定 |
| 设置页真实自检 | ✓「浏览器可用 / 无头模式 / 标题：搜索 - Microsoft 必应 / 17 字 / 2 张图 / 后端 2.0s / 往返 2.3s / 正文预览 / Edge 路径」 |
| console | ✓ 真实流水线全程 0 错误 |

**成果图**（本轮新增/覆盖，旧 `docs/screenshots` 不再使用）：

- `progress/pages/chat.png` — 对话页真实流水线完成态（1600×1000，侧栏 + 模式条 + 7 步 + 来源 + 参考图 + 归档 toast）。
- `progress/agent/agent-real-result.png` — AgentRunCard 整体放大图（776×1606 裁剪，含提示词/生成图/归档链接）。

**清理**：验收后已删除测试归档文档、测试媒体任务、`data/browser/refs/` 下 4 张测试参考图；
Agent 配置已恢复 `{headless:false, searchEngine:'bing', maxRefs:4, maxPageChars:8000}`；
fixture 进程已停止（`/api/health` 8099 不可达）。后端内存里的 `/api/agent/runs` 仍会保留 1 条测试运行记录，重启即清空。

### 10.5 Round 7 验收（localStorage 恢复 / 错误矩阵 / 可访问性 / 深链回归，2026-11-24 01:0x–01:2x）

**A. 契约桩 21/21（`.tmp/verify-agent-round7.mjs`，验收后已删除）**：CDP `Fetch.enable` 依次返回 400 / 409 / 挂起（配合 3s 调试超时）/ 成功 SSE。

| 断言 | 结果 |
| --- | --- |
| 400 安全拒绝 | ✓ 卡片展示后端原文 +「请求被拒绝（400：安全拦截或参数不合法）」+ 重试策略「先修改敏感表述/作品名」 |
| 409 并发 | ✓「已有联网创作在运行或服务繁忙（409 并发冲突）」+「等当前任务结束后再重试」 |
| 超时 | ✓ 3.3s 自动中止（调试阈值 3s），文案「超过 3s 没有完成，已自动中止」+ 检查浏览器/ComfyUI 的重试策略 |
| localStorage 快照 | ✓ `starnest.agent.lastRun` 写入；`images=[]`（data: 大图被剔除，仅存 URL/摘要）；保留 `doc.id/name` |
| 可访问性 | ✓ `role="region"` + `aria-label`；`aria-live="polite"` 状态播报「联网创作已完成，共 7 步」；重试 `aria-label="重试联网创作"`；运行中 `aria-busy=true` + 停止 `aria-label="停止联网创作"` + 播报「进行中」 |
| Tab 顺序 | ✓ 聚焦重试后连续 Tab → 第 1/2/3 个步骤 `summary`（重试 → 步骤详情 → 下一步骤） |
| 深链文案 | ✓「在画廊查看」title/aria 注明「已带 job 参数」+ UI 徽标「已带 job 参数」（Round 8 按 QA-DCG-24 改为「在画廊中定位本次结果」）；「在图像工作室打开」注明「可直接定位」 |
| 刷新恢复 | ✓ 普通对话产生非空会话后刷新 →「上次联网创作结果（已结束）」折叠卡；「查看详情」展开解析/来源/提示词/归档；「去归档」→ `#/docs?doc=` 且文档页显示联网创作结果 |
| console | ✓ 无预期外错误（仅 400/409 应有的网络日志） |

**B. 真实 fixture 联调 14/14（`.tmp/verify-agent-real7.mjs`，验收后已删除）**：真实流水线 1.5s，7 步 done、2 来源、2 参考图、1 张 mock 出图、自动归档 + localStorage 快照；卡片 `role=region` / `aria-live` / 重试 aria-label 均正确。

- **`#/image?job=` 深链已消费**：实测点击「在图像工作室打开」→ `#/image?job=j_b75b…`，图像页加载该任务（含提示词/参数）。
- **`#/gallery?job=` 当时仍未消费**：画廊页能正常渲染且参数保留但没有定位（Round 8 已由 media owner 消费，见 10.6）。
- 刷新后同样显示「上次联网创作结果（已结束）」折叠卡（演示引擎、少女前线 · 95式、查看详情/去归档）。

**成果图（Round 7 覆盖/新增，1600×1000 与卡片裁剪；已人工查图 2 张）**：

- `progress/pages/chat.png` — 对话页：用户指令 + 真实 7 步卡片 + 来源 + 参考图 + 归档 toast（1600×1000）。
- `progress/agent/agent-real-result.png` — AgentRunCard 全貌（776×1606）：提示词 9 标签、生成图、画廊/图像双深链按钮（Round 8 文案已更新）、归档文档链接。
- `progress/agent/agent-last-run.png` — 刷新后「上次联网创作结果（已结束）」折叠卡（本机缓存，可查看详情/去归档）。

**清理**：测试会话、归档文档、媒体任务、fixture 参考图已删除；AgentConfig 恢复 `{bing, headless:false, maxRefs:4}`；fixture 停止；主题仍 aurora。

### 10.6 Round 8 验收（摘要写入会话 / 失败回退 / localStorage 去重 / QA-DCG-24，2026-11-24 02:3x–03:0x）

**A. 契约桩 19/19（`.tmp/verify-agent-round8.mjs`，验收后已删除）**：

| 断言 | 结果 |
| --- | --- |
| 无会话自动创建 + 写入 | ✓ 自动创建 `联网创作 · 少女前线 95式`，卡片显示「已写入当前会话 / 刷新后消息仍在」+「查看会话」 |
| 真实落库 | ✓ conversation 内 1 条 assistant 消息；content 含解析/来源/提示词/生成图/结果归档/「已写入当前会话」；`reasoning` 为 `agent-meta:{"kind":"agent-run","runId":…,"docId":…}` |
| 前端摘要去重 | ✓ 写入成功后卡片外层不再重复渲染前端摘要气泡（`md` 计数 0，由真实消息展示） |
| 归档兜底 | ✓ 同一次运行同时生成 `联网创作-95-式-*.md` |
| 刷新验证 | ✓ 刷新后消息仍在（「联网创作摘要」标记）、`agent-meta` 不暴露在 UI、`[data-testid="agent-last-run"]` 数量 0（与真实落库去重）、会话标题正确 |
| 写入失败回退 | ✓ 拦截 500 → 卡片「写入会话失败，已保留归档：模拟写入失败」+「重试写入」；归档仍在；重试后会话消息 1 → 2 |
| QA-DCG-24 | ✓ 可见文案 `.agent-param-note` 与「在画廊查看」aria 均为「在画廊中定位本次结果」；页面不再出现「已带 job 参数」 |
| localStorage | ✓ 快照写入 `persisted:true` + `conversationId`，供其他会话/离线场景使用但不会在本会话重复展示 |

**B. 真实 fixture 12/12（`.tmp/verify-agent-real8.mjs`，验收后已删除）**：

- 真实流水线 0.5s（验收时临时停用无 checkpoint 的 ComfyUI 厂商，回落到演示引擎；结束后恢复），7 步 done、2 来源、2 参考图、1 张演示图。
- 摘要自动创建会话并写入当前会话；归档兜底同时存在；真实落库消息含 `agent-meta`（runId/docId）。
- **画廊 `?job=` 已消费**：点击「在画廊查看」→ `#/gallery?job=j_…`，画廊自动打开本次作品预览（提示词/参数/重试/删除可见）。
- **图像 `?job=` 已消费**：`#/image?job=j_…` 直接打开历史任务。
- 刷新 `#/chat?c=…` 后摘要消息仍在、`lastRun` 卡片 0、`agent-meta` 不暴露；会话标题「联网创作 · 少女前线 95式」。
- 成果图（已人工查图 2 张）：`progress/pages/chat.png`（刷新后的会话，展示「联网创作摘要」标记 / 摘要正文 / 归档链接 / 「本次结果已写入当前会话，刷新后仍可查看」）、`progress/agent/agent-real-result.png`（776×1662：7 步/提示词/生成图/「在画廊中定位本次结果」/「已写入当前会话」绿条）。

**清理**：测试会话/归档文档/媒体任务/fixture 参考图已删除；AgentConfig 恢复 `{bing,headless:false,maxRefs:4}`；临时停用的 ComfyUI 厂商已恢复 enabled；fixture 已停止；主题 aurora。

### 10.7 Round 9 验收（批量角色插画，2026-11-24 04:5x–05:1x）

`.tmp/verify-agent-batch2.mjs`（验收后已删除）：真实 fixture 跑「2 个角色」批量，再用 CDP Fetch 桩验证失败/取消。

| 断言 | 结果 |
| --- | --- |
| 批量弹窗 | ✓ 多行输入（每行一个，≤5）、模型 / 搜索源 / ComfyUI 模板下拉齐全；默认搜索源=fixture |
| 真实批量 2 角色 | ✓ 卡片 `items=2 / succeeded=2`，缩略图 2 张、`2 条来源`×2、`2 张参考图`×2、每个角色「在画廊中定位本次结果」；演示引擎 chip |
| 保存文档 | ✓ `批量角色插画-2个-20261124-0508.md`，归档区可跳转/复制链接 |
| 写入当前会话 | ✓ 一条 assistant 汇总消息（`meta.kind=agent-batch`，含 batchId/图片）；内容含「批量角色插画完成 · 2/2 个角色成功」与两个角色图片链接 |
| 刷新持久化 | ✓ `#/chat?c=…` 刷新后汇总消息仍在（「联网创作摘要」标记），批量卡片不再出现 |
| 失败子任务（桩） | ✓ 展示后端原文「…需要 {{CHECKPOINT}}…」+ 建议「ComfyUI 未启动或工作流不可用」+「重试策略：到设置检查…」+「重试失败项（1）」 |
| 取消（桩） | ✓ 批次永远 running 时点「取消」→ 卡片 `cancelled`，轮询请求数 3→3 停止 |
| console | ✓ 无预期外错误 |
| 清理 | ✓ 批量文档 1 份 / 会话 1 个 / 媒体任务 2 个已删除；fixture 停止；config 与 ComfyUI 厂商状态还原 |

**成果图**（已人工查图 2 张）：

- `progress/pages/chat-batch.png`（1600×1100）：对话页内批量卡片完成态——2 个子任务、缩略图、来源/参考图计数、「写入当前会话 / 保存为文档」按钮、完成 toast。
- `progress/agent/agent-batch-result.png`（776×494）：批量卡片放大——状态头、逐行子任务、缩略图与计数、持久化按钮。

### 10.8 Round 10 QA 收尾（QA Round17 P3，2026-11-24 07:3x–08:0x）

`.tmp/verify-qa-r17.mjs`（验收后已删除）：真实 fixture 3 角色批量 + CDP 测量；结果 **9/9 通过**。

| QA | 修复 | 实测证据 |
| --- | --- | --- |
| **QA-R17-01** hero 与批量卡之间 486px 空白 | `Chat.tsx` hero 条件加 `!batchRuns.length`（标题/快捷提示只在「无消息、无单条卡、无批量卡」时显示） | `heroVisible=false / heroText=false`；`messagesTop=198.8 / cardTop=226.8 → gap=28px`（仅消息区内边距），批量卡不再被推到底部 |
| **QA-R17-02** batch id 显示「tch_qa_r17」 | `AgentBatchCard` 新增 `shortBatchId()`：保留 `batch_` 前缀 + 前 6 位（短 id 完整显示），`title` 放完整 id | 显示 `batch_b711a9…`，`title=batch_b711a9dee24f40ff` |
| **QA-R17-04** 批量项操作重复/密度高 | 每项仅保留一个可见主操作「在画廊中定位本次结果」；「复制来源链接」与 7 步详情折叠进「更多」`<details>` | 3 项：每项 `primaryLinks=1`；折叠后可见「复制来源链接」=0；每项都有「更多」 |
| 深链回归（附加） | 从批量卡该项「在画廊中定位本次结果」打开 | `#/gallery?job=j_…`，画廊自动打开作品预览（提示词/参数/重试/删除可见） |
| 空态回归 | 无批量卡时 hero 仍显示 | `今天想推进什么` 存在 |
| console | — | 无预期外错误 |

**成果图复拍**：`progress/pages/chat-batch.png`（1600×1100，3 个角色完成态；显示 `batch_b711a9…`、每项一个「在画廊中定位本次结果」+「更多」、hero 已隐藏；已人工查图 1 张）。
**清理**：测试媒体任务/参考图已删除（无文档/会话产生）；fixture 停止；config 恢复 `{bing,headless:false,maxRefs:4}`；主题 aurora；未启停 57301。

### 10.9 Round 11 验收（批量历史 / 后端取消 / 运行历史，2026-11-24 09:2x–09:5x）

`.tmp/verify-agent-r11.mjs`（验收后已删除）：真实 fixture 批次 + 历史写入会话 + 单条运行历史 + CDP 桩取消；结果 **11/11 通过**。

| 断言 | 结果 |
| --- | --- |
| 历史批次面板 | ✓ 弹窗列出持久化批次（时间/角色数/成功·失败·取消/状态），已完成 + 已取消批次状态正确 |
| 历史批次载入 | ✓ 点击行载入只读卡片（「历史批次」标记 + 2 个子任务） |
| 历史批次写入会话 | ✓ 一条 assistant 汇总消息（`meta.kind=agent-batch`），无会话时自动创建 |
| 后端 cancel 接口 | ✓ 创建 3 条批次后立即取消：`{ok:true,canceled:2,running:true}`；快照 `canceled=2` |
| UI 取消（CDP 桩，批次保持 running） | ✓ 卡片调用 `POST /batches/:id/cancel`（1 次），显示「已取消 2 个待执行子任务 · 仍有子任务在运行」，状态 `cancelled` |
| 单条运行历史 | ✓ 最近 10 条（`共 41 条`）；展开显示来源 / 提示词 / 参考图 / 生成插画 |
| console | ✓ 无预期外错误（过滤桩 batch_ui_cancel 预期 404） |

**成果图**：`progress/pages/chat-batch-history.png`（1600×1100）：批量弹窗「历史批次」面板 + 表单/选项，列表含时间、角色数、成功/失败/取消、状态 chip、刷新按钮（已人工查图 1 张）。
**清理**：测试会话（3 个「批量角色插画」）、归档文档（6 份 `联网创作-*`）、批量媒体任务（14 个）已删除；fixture 停止；
config 恢复 `{bing,headless:false,maxRefs:4}`；ComfyUI 厂商恢复 enabled；主题 aurora；未启停 57301。
**注意**：后端持久化的 `data/agent/batches.jsonl` / `runs.jsonl` 仍保留本次验收产生的批次与运行记录（无删除接口），重启后端后内存列表清空；文件可在发布前由 lead 清理。

## 11. 已知限制

1. **会话写入依赖后端新接口**：`POST /api/conversations/:id/messages` 是 Round 8 新增能力；如果后端回滚/未重启，卡片会显示「写入会话失败，已保留归档」并允许重试，归档与 localStorage 仍可用。
2. **会话写入只追加 assistant 摘要**：用户指令未单独写入会话（按任务约定只 append 摘要）；新会话消息流里只有 assistant 摘要 + 会话标题提供上下文。
3. **localStorage 只保留最近一次成功结果**：键固定 `starnest.agent.lastRun`，不按会话区分；已落库时靠 `agent-meta.runId` / `persisted+conversationId` 去重不展示；只保留 URL 与摘要，`data:` 大图剔除。
4. **失败/中止不写入会话/归档**：只有 `done` 且有 result 的运行会持久化。
5. **一次只跑一条流水线 / 一个批量**：单条运行与批量互斥（按钮禁用）；批量内部由后端顺序执行子任务。
6. **批量取消语义**：调用后端 `POST /batches/:id/cancel`：pending 立即标记 canceled、正在运行的允许完成；卡片显示 canceled/running 统计，取消后若仍有 running 继续轮询直到批次完成。
7. **批量重试失败项 = 新建批次**：不是原地重跑，旧失败记录保留；新批次最多 5 条（失败数超过 5 时截断）。
8. **批量卡片本身不跨刷新恢复**：但可从弹窗「历史批次」重新载入只读快照（后端持久化 JSONL，最近 20 个）；会话汇总消息/文档不受影响。
9. **意图识别是启发式**：极端表述可能漏判；用户可随时手动切换「联网创作 · 自动」或把输入改成更明确的「帮我画…」。规则矩阵见第 3 节。
10. **运行历史条数**：`GET /api/agent/runs` 持久化最近 50 条（`data/agent/runs.jsonl`），运行历史弹窗固定取最近 10 条；接口支持 limit/offset/status，UI 暂未做分页/筛选。
11. **无头浏览器 / ComfyUI 环境依赖**：真实联调时若本机 ComfyUI 在线但无可用 checkpoint，generate 可能卡到超时；验收时临时停用所有 comfyui 厂商回落演示引擎，结束后恢复。
12. **归档会逐次新建文档**：重试会再生成一份归档（旧文档保留）；若需要覆盖写，可改用 `PATCH /api/docs/:id`。
13. **后端运行/批次记录持久化**：`/api/agent/runs`、`/api/agent/batches` 持久化在 `data/agent/*.jsonl`；无删除接口，测试数据会在发布前由 lead 统一清理或重启。
14. **超时调试钩子**：`localStorage['starnest.agent.timeoutMs']`（≥1000ms）可覆盖 120s 总超时，仅用于验收/排障（批量沿用后端 10 分钟总超时）。

## 12. 后续建议

1. 会话写入目前只追加 assistant 摘要；若后端愿意，可再补一条 user 指令消息（或前端在触发时写入），让刷新后的会话上下文更完整。
2. 设置页可加「最近运行」列表（复用 `fetchAgentRuns`）与一键重放。
3. 归档覆盖写：重试时 `PATCH /api/docs/:id` 更新同一份文档，避免文档列表堆积。
4. 意图识别可加「作品名白名单/同义词」与多轮上下文（例如上一条提到了角色，下一条「那就画她」）。
5. 用真实 ComfyUI 再跑一次同一指令，核对真实出图与 `result.demo=false` 分支（当前 fixture 联调走的是 mock 演示图）。
6. 失败运行可选保存「失败原因 + 步骤快照」到会话/文档，便于复盘（当前失败不持久化）。
7. 批量：后端补 retry 接口后把「重试失败项」做成原地操作；历史面板可加搜索/筛选（状态/时间）与分页。
8. 批量卡片可支持单条失败项独立重试（当前整批失败项合并为新批次）。
9. 运行历史可接 `status/offset` 分页与「重放该运行」按钮。

## 13. 迭代进展（本轮记录）

### Round 6 — 结果归档 + 画廊/图像联动 + 真实 fixture 联调 + 真实浏览器自检（2026-11-24）

- **改动**
  - 新增 `agentPersist.ts`：`buildAgentDocName/Text` 把解析、来源、提示词、图片、7 步流水线整理成 Markdown；
    `saveAgentRunAsDoc` 调 `POST /api/docs/paste`，失败返回可重试错误（不抛断 UI）。
  - `Chat.tsx`：`onDone` 成功后自动调用 `persistAgentRunDoc`（带 `savingDoc/savedDoc/saveDocError` 三态）；重试时清空归档状态；卡片新增 `onSaveDoc` 重试入口。
  - `AgentRunCard.tsx`：新增归档区块（文件名可点进 `/docs?doc=`、复制链接、失败重试）；生成图区新增「在画廊查看」→ `/gallery?job=`（保留「在图像工作室打开」→ `/image?job=`）；摘要追加归档链接；提示词摘要长文本截断到 220 字（title 保留全文）。
  - `agentApi.ts`：`AgentBrowserTestResult` 解析真实后端的 `headless/mode/ms/executable/preview`。
  - `AgentSettings.tsx`：自检结果新增「无头模式 / 后端耗时 / 往返耗时 / 正文预览 / 浏览器路径」。
  - `agent.css`：`.agent-archive`（saved/failed 两态）、`.agent-test-preview` / `.agent-test-executable` 样式，全部 token。
- **验证**
  - `tsc --noEmit` → 0 error；`vite build` → ✓（`dist/web/assets/index-BCJqnnae.js` 700.78KB / CSS 133.25KB）。
  - 真实 fixture 端到端：**21/21 通过**（见 10.4）；`progress/pages/chat.png`、`progress/agent/agent-real-result.png` 已产出并人工查图（布局/主题正常，无白屏）。
  - `scripts/verify-ui.mjs --only=chat` → ✓（dom=886 card=5）；`--only=settings` → ✓（dom=1114 card=1）。
  - 真实 `POST /api/agent/browser/test`：headless Edge 抓取 Bing，后端 2.0s / 往返 2.3s / 17 字 / 2 张图。
  - 清理：测试文档 1 份、测试媒体任务 1 个、测试参考图 4 张已删除；Agent 配置已还原；fixture 已停止。
- **结论**：本轮 4 项目标全部完成，前端在真实后端上跑通 fixture 全链路并具备可持久查看的归档；无新增依赖、未改后端与 57301。
- **下轮计划**：若后端补 append-message / media 解析 `job`，则替换为真正会话写入与深链定位；另外补一次真实 ComfyUI 出图分支。
- **遗留风险**：归档文档可能在用户多次重试时堆积；`/gallery?job=` 与 `/image?job=` 的定位依赖 media owner。

### Round 7 — localStorage 恢复 + 错误矩阵 + 可访问性 + 深链回归（2026-11-24 01:0x）

- **改动**
  - 新增 `AgentLastRunCard.tsx`：`buildLastRunSnapshot` 压缩最近一次成功结果（仅 URL/摘要，剔除 `data:` 大图），
    `loadLastRunSnapshot/saveLastRunSnapshot` 读写 `localStorage['starnest.agent.lastRun']`；折叠卡含「查看详情/去归档/隐藏」。
  - `Chat.tsx`：成功 `done` 后自动写快照（归档文档 id 变化时二次更新）；打开非空会话且无卡片时渲染上次结果折叠卡；
    新增 120s 总超时（调试键 `starnest.agent.timeoutMs`），超时与用户手动停止区分；错误处理改用 `agentErrorAdvice`。
  - `agentApi.ts`：新增 `agentErrorAdvice(message, status)` 错误矩阵（400/404/409/超时/ComfyUI/浏览器/模型），返回 `{hint, retry}`。
  - `AgentRunCard.tsx`：`role="region"` + `aria-busy`，隐藏 `aria-live` 状态播报，停止/重试/放大/归档 `aria-label`，
    灯箱 `aria-modal` + 关闭按钮 autoFocus，失败区新增「重试策略」行；生成图区新增「已带 job 参数」徽标与更明确 title/aria。
  - `agent.css`：`.agent-sr-only`、focus-visible 描边、`.agent-error-retry`、`.agent-param-note`、`.agent-last-run*`，全部 token。
- **验证**
  - 契约桩 **21/21**（错误矩阵 400/409/3s 调试超时 + localStorage 快照/剔除大图 + role/aria-live/aria-label + Tab 顺序 + 刷新后折叠卡 + 去归档 + 深链文案 + console 0）；
    另用 `node --import tsx` 单测 `agentErrorAdvice` 5/5（400/404/409/超时/ComfyUI，中文建议与重试策略均非空）。
  - 真实 fixture **14/14**（1.5s 流水线、7 步、2 来源、2 参考图、1 出图、归档+快照、`#/image?job=` 已消费、`#/gallery?job=` 未消费待办、刷新折叠卡、0 console 错误）。
  - 前端作用域 `tsc --noEmit`（Chat/Settings/components-agent）→ **0 error**；`vite build` ✓（`index-DUOHI6U-.js` 721.40KB / CSS 140.78KB）。
  - `verify-ui --only=chat` ✓ / `--only=settings` ✓。
  - 成果图：`progress/pages/chat.png`（1600×1000）、`progress/agent/agent-real-result.png`（776×1606）、
    `progress/agent/agent-last-run.png`；已人工查图 2 张（卡片、深链徽标、归档 toast 正常）。
- **结论**：本轮 6 项任务全部完成；无新增依赖，未改后端与 57301；测试数据（会话/文档/媒体任务/参考图）已清理，config 与主题已还原。
- **下轮计划**：跟进 media 画廊消费 `?job=`；若后端补 append-message 则写回会话消息；真实 ComfyUI 分支联调。
- **遗留风险**：localStorage 仅保留最近一次成功结果且不区分会话；画廊深链仍依赖 media owner；全仓 tsc 受并发模块（Gallery/Video 等）影响，已用作用域 tsconfig 验证本模块 0 error。

### Round 8 — 摘要写入会话 + 失败回退 + localStorage 去重 + QA-DCG-24（2026-11-24 02:3x）

- **改动**
  - `agentPersist.ts`：新增 `createAgentConversation` / `appendAgentMessage`（`POST /api/conversations/:id/messages`）/
    `parseAgentMessageMeta`（`agent-meta:` 前缀）/ `persistedAgentRunIds` / `buildAgentConversationTitle`。
  - `Chat.tsx`：归档结束后自动把 assistant 摘要写入当前会话（无会话先创建标题「联网创作 · 作品/角色」）；
    成功/失败/重试三态；新建会话写入失败会删除空会话；成功后隐藏前端摘要气泡（由真实消息展示）；
    刷新后从消息 `agent-meta` 识别已落库 runId，隐藏 localStorage「上次结果」卡片；`renderMessage` 对 `agent-meta` 消息加「联网创作摘要」标记且不把 meta 当思考过程展示。
  - `AgentRunCard.tsx`：新增「已写入当前会话 / 刷新后消息仍在 / 查看会话」区块，失败「写入会话失败，已保留归档 / 重试写入」；
    摘要尾巴区分「已写入会话 / 已归档 / 未持久化」；QA-DCG-24 把「已带 job 参数」内部文案改为「在画廊中定位本次结果」（按钮 aria/title 同步用户价值文案）。
  - `AgentLastRunCard.tsx`：快照新增 `persisted` / `conversationId`，用于与真实落库去重。
  - `agent.css`：`.agent-conversation`（saved/failed 两态）样式。
- **验证**
  - 契约桩 **19/19**（自动建会话+写入、真实落库 assistant+meta、前端摘要去重、刷新后仍在、localStorage 去重、写入 500 回退+重试、QA 文案、console 0）。
  - 真实 fixture **12/12**（0.5s、7 步、2 来源、2 参考图、1 出图、自动建会话写入、归档兜底、画廊 `?job=` 自动打开预览、图像 `?job=` 打开任务、刷新消息仍在且 lastRun=0、无 console 错误）。
  - 作用域 `tsc --noEmit` → 0 error（全仓 tsc 复跑也已 0 error）；`vite build` ✓（`index-klgs7HOD.js` 754.52KB / CSS 148.33KB）；`verify-ui --only=chat` ✓（dom=1052）/ `--only=settings` ✓（dom=1114）。
  - 成果图：`progress/pages/chat.png`（刷新后的会话，摘要消息 + 归档链接 + 「已写入当前会话」说明）、
    `progress/agent/agent-real-result.png`（776×1662，含「已写入当前会话」绿条与「在画廊中定位本次结果」）；已人工查图 2 张。
- **环境备注**：真实联调时本机 ComfyUI（8190）在线但 checkpoint 为空，流水线会在 generate 步骤 400；
  验收脚本临时停用该厂商回落演示引擎，结束后已恢复 enabled。这是环境问题，不是前端缺陷。
- **结论**：本轮 5 项任务完成；无新增依赖，未改后端/其它模块；测试数据清理，config/主题/ComfyUI 厂商状态还原。
- **下轮计划**：可选补 user 指令写入会话；失败运行复盘信息持久化；真实 ComfyUI 出图分支。
- **遗留风险**：会话写入依赖新后端接口；localStorage 仅保留最近一次；两条 02:40 的 `联网创作 · 少女前线 95式` 测试会话疑似其它 agent 验证数据，未删除。

### Round 9 — 批量角色插画（2026-11-24 04:5x–05:1x）

- **改动**
  - 新增 `agentBatchApi.ts`：批量契约类型（AgentBatchSnapshot/Item/Event）、`createAgentBatch`（POST JSON 立即拿快照）、`fetchAgentBatch`（轮询）、
    `normalizeBatchInstructions`（≤5 行、去重、单条 ≤2000 字）、`batchItemAdvice`（复用错误矩阵）、
    `buildBatchSummaryMarkdown`（每角色图片/来源/失败原因，用于写入会话）、`buildBatchDocMarkdown/Name`（归档文档）。
  - 新增 `AgentBatchModal.tsx`：多行输入（每行一个角色，≤5，示例 3 行）、模型选择（ModelPicker，留空跟随）、
    搜索源 select、ComfyUI 模板 select（`/api/media/comfy/templates`，读取失败退化为手动输入）、提交/校验/行数提示。
  - 新增 `AgentBatchCard.tsx`：批量状态头/进度条、逐行子任务（pending/running 进度与当前步骤；succeeded 缩略图+来源/参考图计数+演示引擎+「在画廊中定位本次结果」+复制来源+步骤详情；failed 错误原文+建议+重试策略）、
    取消（停止轮询）、重试失败项（新批次）、写入当前会话、保存为文档、空状态/失败态提示。
  - `Chat.tsx`：工具栏「批量创作」入口（单条/批量运行中禁用）、`batchRuns` 状态并入消息时间线、1.5s 轮询 + 取消/卸载清理、
    重试失败项、批量写会话（自动建会话 + `agent-batch` meta）与保存文档；`saveTextAsDoc` 通用归档函数（`agentPersist`）。
  - `agent.css`：批量弹窗/卡片/子任务/缩略图/持久化区块样式，全部 token。
- **验证**：真实 fixture 批量 + CDP 桩 **13/13**（见 10.7）；作用域 `tsc --noEmit` 0 error；`vite build` ✓（构建产物与其它模块并发增量合并后约 846KB JS / 162KB CSS）；
  `verify-ui --only=chat` ✓（dom=1141）/ `--only=settings` ✓（dom=1115）；成果图 `progress/pages/chat-batch.png`（1600×1100）、`progress/agent/agent-batch-result.png`（776×494），已人工查图 2 张。
- **清理/状态**：测试批量文档/会话/媒体任务/参考图已删除；AgentConfig 恢复 `{bing,headless:false,maxRefs:4}`；ComfyUI 厂商恢复 enabled；fixture 停止；主题 aurora。
- **遗留风险**：批量取消只停前端等待（后端无 cancel 接口）；重试失败项 = 新批次；批量卡片不跨刷新恢复（汇总消息/文档可查）；
  真实失败态用 CDP 桩验证（当时本机 ComfyUI 离线，无法用真实 generate 失败复现）。
- **下轮计划**：批量历史面板（`GET /api/agent/batches`）、单条失败项独立重试、真实 ComfyUI 批量出图。

### Round 10 — QA Round17 P3 收尾（2026-11-24 07:3x–08:1x）

- **改动**
  - `Chat.tsx`：hero 显示条件追加 `!batchRuns.length`——批量卡存在时不再渲染「今天想推进什么 / 快捷提示」，消除批量卡与 hero 之间约 486px 空白（QA-R17-01）。
  - `AgentBatchCard.tsx`：新增 `shortBatchId()`，batch id 保留 `batch_` 前缀 + 前 6 位（短 id 完整显示），`title` 放完整 id（QA-R17-02，修复 `tch_` 截断）。
  - `AgentBatchCard.tsx`：每个子任务只保留一个可见主操作「在画廊中定位本次结果」；「复制来源链接」与 7 步详情折叠进「更多」`<details>`（QA-R17-04 操作重复/密度）。
  - `agent.css`：`.agent-batch-more` / `.agent-batch-primary` 样式。
- **验证**（真实 fixture 3 角色 + CDP 测量，9/9）：见 10.8。
  - `tsc --noEmit` 全仓 0 error；`vite build` ✓；`verify-ui --only=chat` ✓（dom=1275）/ `--only=settings` ✓（dom=1163）。
  - 深链回归：批量项「在画廊中定位本次结果」→ `#/gallery?job=j_…`，画廊自动打开预览。
  - 复拍 `progress/pages/chat-batch.png`（1600×1100，3 角色、id=`batch_b711a9…`、每项「在画廊中定位本次结果 + 更多」、hero 已隐藏；已人工查图 1 张）。
- **清理/状态**：测试媒体任务/参考图已删；fixture 停止；config `{bing,headless:false,maxRefs:4}`；主题 aurora；未启停 57301。
- **结论**：QA-R17-01/02/04 关闭（R17-03 为 lead/data 的测试会话清理项，不在本模块）；无新增依赖。
- **下轮**：批量历史面板；QA-X1~X4 中属本模块的「批量入口层级」再评估（若 QA 仍要求调整工具栏层级）。

### Round 11 — 批量历史 / 后端取消 / 单条运行历史（2026-11-24 09:2x–09:5x）

- **改动**
  - `agentBatchApi.ts`：类型补齐 `canceled/canceledAt/restored`、item `canceled`；新增 `cancelAgentBatch`（POST `/api/agent/batches/:id/cancel`）、
    `fetchAgentBatches`（历史面板，limit=20）、`batchUiStatusOf` / `batchFinishedCount`；汇总/归档 Markdown 支持 canceled 子任务。
  - `AgentBatchModal.tsx`：新增「历史批次」面板（时间/角色数/成功·失败·取消/状态 chip/已恢复/刷新），运行中行提供「取消」（内部调 cancel API 并刷新列表）；
    点击行 `onLoadHistory` 载入只读快照。
  - `AgentBatchCard.tsx`：支持 `readonly/history` 模式（「历史批次」chip、隐藏重试失败项、footer 文案）；取消按钮改为后端 cancel 语义；
    显示 `取消结果：已取消 N 个待执行子任务 · 仍有子任务在运行 / 没有运行中的子任务`；canceled 子任务行展示「已取消」。
  - `Chat.tsx`：`loadHistoryBatch`（拉取快照→只读卡片，运行中继续轮询）、`cancelBatch` 异步调用后端并保留取消统计、历史卡片写入会话复用同一路径。
  - `agentApi.ts`：新增 `fetchAgentRunHistory`（limit/offset + X-Total-Count）、`agentRunStatusOf`。
  - 新增 `AgentHistoryModal.tsx`：最近 10 条 runs，展开来源/提示词（可复制）/参考图/生成图（灯箱）；`AgentRunCard` 非运行态新增「运行历史」按钮。
  - `agent.css`：历史面板/运行历史弹窗样式。
- **验证**：`tsc --noEmit` 全仓 0 error；`vite build` ✓；
  `verify-ui --only=chat` ✓（dom=1275）/ `--only=settings` ✓（dom=1260）；真实 fixture + CDP 桩 **11/11**（见 10.9）。
- **成果图**：`progress/pages/chat-batch-history.png`（1600×1100，历史面板 + 状态列表；已人工查图 1 张）。
- **清理/状态**：测试会话/文档/媒体任务/参考图已清；config `{bing,headless:false,maxRefs:4}`；ComfyUI 厂商恢复 enabled；fixture 停止；主题 aurora；未启停 57301。
- **遗留**：持久化 `data/agent/*.jsonl` 的验收记录无删除接口（发布前 lead 清理）；运行历史 UI 暂只取最近 10 条（接口已支持分页/筛选）；批量 retry 仍为新建批次。
- **下轮**：历史面板筛选/分页 + 单条失败项重试；运行历史「重放」；真实 ComfyUI demo=false 分支。
