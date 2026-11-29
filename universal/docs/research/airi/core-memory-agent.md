# AIRI 解构：角色 / 记忆 / Agent / 插件 / 系统集成 —— 兼「星巢」落地建议

> 目标仓库：`github.com/moeru-ai/airi`（Moeru AI / Project AIRI，MIT，TypeScript monorepo）
> 解构员：airi-core（子任务 2/…）｜落盘时间：2026-11-27
> 写作范围：只读解构 + 对星巢的建议。**未修改任何源码、未启停任何服务。**

---

## 0. 快照、方法与验证边界

**快照信息（实测取回，非记忆）**

| 项 | 值 | 取回方式 |
| --- | --- | --- |
| `default_branch` | `main` | `GET /repos/moeru-ai/airi` |
| `pushed_at` | `2026-11-27T08:48:08Z` | 同上 |
| 仓库文件树条目 | 8184 条（`truncated=false`，完整） | `GET /git/trees/main?recursive=1` |
| 各包版本 | 统一 `0.15.4` | 各 `package.json` |

工具链：本机 Node `v24.21.0` + `--use-system-ca`，`api.github.com` 列目录 / `raw.githubusercontent.com` 取文件，
请求头 `user-agent: node`，403 时退避重试。抓取脚本（`.tmp/airi-fetch.mjs`、`.tmp/airi-tree.mjs`）与本地实测脚本用完即删，未留入库文件。

**证据分级约定**

- ✅ 已读源码/原文（给出仓库内路径）
- 🟡 仅读文档/README/依赖清单，未逐行读实现
- ❌ **未验证**（明确写出「未验证」，不做推断性断言）

**开局先给三个反直觉结论**（后面每节展开证据）：

1. **`packages/memory-pgvector` 不是记忆系统，是空壳。** 全包只有 `src/index.ts` 24 行，没有任何 pgvector / embedding 代码（✅）。
2. **AIRI 真正的长期记忆不用向量检索**：是「索引行（description）+ 按 id 取全文（body）」的模型自驱读取（✅）。
3. **`packages/duckdb-wasm` / `drizzle-duckdb-wasm` 只有一句「已迁走」的 README**，仓库内无实现（✅，见 §5.3）。

---

## 1. 角色模型（角色卡 / 性格 / 情绪 / 关系）

### 1.1 `packages/core-character` 只是一个「契约包」

- 目录里只有 4 个文件：`README.md`、`package.json`、`src/index.ts`（31 字节，纯 re-export）、`src/avatar-model.ts`（1152 字节）。
- README 明确划界（✅ `packages/core-character/README.md`）：
  > "Use this package for identities and contracts that all character surfaces share. An avatar-model reference is one example."
  > "**Do not** add Vue state, renderer instances, model files, or **persistence adapters** to this package."
- 结论：**角色「是什么」在契约包，「存哪、长什么样」在别处。** 这是刻意设计，不是缺失。

### 1.2 真正的角色数据结构：`packages/stage-ui/src/types/character.ts`（valibot schema，✅）

五张「仿数据库表」的实体，全部以 `characterId` 外键挂在 `CharacterBase` 上：

| 实体 | 关键字段 | 对应「角色卡」的哪一部分 |
| --- | --- | --- |
| `CharacterBase` | `id, version, coverUrl, avatarUrl, characterAvatarUrl, coverBackgroundUrl, creatorRole, creatorId, ownerId, characterId, priceCredit, likesCount, bookmarksCount, interactionsCount, forksCount, createdAt/updatedAt/deletedAt` | 卡片的身份 + 社交计数 + 软删除 |
| `CharacterCapability` | `type: 'llm'\|'tts'\|'vlm'\|'asr'`，`config: { apiKey, apiBaseUrl, llm{temperature,topP,model}, tts{ssml,voiceId,speed,pitch}, vlm{image}, asr{audio} }` | **每个角色可绑自己的模型/音色/识图/转写能力** |
| `AvatarModel` | `type: 'vrm'\|'live2d'\|'spine'`，`config.{vrm,live2d,spine}.urls[]` | 立绘/模型资源引用 |
| `CharacterI18n` | `language, name, tagline, description, tags[]` | 多语言卡面文案 |
| `CharacterPrompt` | `language, type: 'system'\|'personality'\|'greetings'`, `content` | **系统提示 / 性格 / 开场白三段分离** |

聚合视图 `CharacterWithRelationsSchema` 把 capability / avatarModels / i18n / prompts / likes / bookmarks 一起带出；
写入侧 `CreateCharacterSchema`（创建时一次提交 card + capabilities + avatarModels + i18n + prompts）。

### 1.3 角色卡 V3 兼容层

- `packages/ccc/src/codec/characterCardV3.ts`（7.2 KB）存在，即社区通行的 **Character Card V3** 编解码（🟡 已确认文件存在与体积，未逐字段读）。
- 说明 AIRI 对「外部角色卡导入（SillyTavern 生态）」是有位置的；但 UI 主路径用的是上面 §1.2 的自家 schema。

### 1.4 性格如何进 prompt

- 走 `CharacterPrompt.type = 'personality' | 'system'` 的分段 content，运行时由 `activeCard` 的 `systemPrompt` 注入（✅ `packages/stage-ui/src/stores/character/index.ts` 用 `storeToRefs(useAiriCardStore())` 取 `activeCard` / `systemPrompt`）。
- 运行时角色状态另有 store：`stores/character/index.ts` 维护 `reactions[]`（上限 `MAX_REACTIONS = 200`，✅ 第 30 行）与流式语音反应；
  `stores/character/notebook.ts` 维护 `NotebookEntry { kind: 'note'|'diary'|'focus', text, tags, metadata }` 与
  `ScheduledTask { priority, status, dueAt, nextNotifyAt, lastNotifiedAt }`（✅）——**「日记/便签/排期」是角色维度的第二类记忆，跟「事实记忆」分开存**。

### 1.5 情绪：只是渲染层映射，不是持久状态

- `packages/stage-ui/src/constants/emotions.ts` + 每个渲染后端一份 `constants/emotions.ts`（`stage-ui-live2d` 1.5 KB、`stage-ui-mmd` 468 B、`stage-ui-spine` 1.9 KB、`stage-ui-tachie` 843 B，✅ 文件存在）。
- 即「情绪词 → 动作/表情资源」的**映射表**，由渲染器消费。

### 1.6 关系 / 好感度：**AIRI 没有**

- 对完整文件树 grep `affinity|relationship`（8184 条路径）**零命中**（✅）。
- 结论：AIRI 的角色模型里**不存在好感度/关系值/持久 mood 状态**。情绪是瞬时渲染表现，关系靠记忆条目（§2）间接体现。

> 对照：**星巢有**好感度体系——`src/shared/characters.ts` 的 `DORM_TASK_DEFS[].reward {xp, affinity, energy}`、
> `moodFromState(energy, affinity, focus)`（`affinity>82 → excited`、`>60 → happy`、`<22 → sad`）、
> `src/server/routes/companion.ts` 的礼物表（茶 +2 affinity / 花 +3 / 点心 +1）。存储走 `roommates` 表的 data JSON。
> 这块星巢比 AIRI 更完整，**不需要抄 AIRI**，只需要把「记忆」挂到 `roommateId` 上。

### 1.7 存储位置（角色模型）

| 场景 | 存储 | 证据 |
| --- | --- | --- |
| 桌面/浏览器端角色数据 | IndexedDB（经 `unstorage`）| `stage-ui/src/database/repos/memory.repo.ts` 用 `prefixStorage(storage, 'memory')`；`stores/memory.ts` 注释写明「localStorage 只放几 MB…IndexedDB keeps the entries now」✅ |
| 云端角色卡（托管后端） | PostgreSQL（Drizzle），`character_cards` + `character_cards_fields` 两表，字段级 `revision` 乐观并发 | ✅ `server/apps/api/drizzle/0031_character_cards.sql`：`character_cards_fields(owner_id, document_id, key, value jsonb, revision, updated_at)`，PK 是 `(owner_id, document_id, key, revision)` |
| **pgvector** | **角色模型不用**；pgvector 只是托管后端的依赖（`@electric-sql/pglite-pgvector`，见 §2.6） | — |
| **duckdb** | **不参与角色模型**（仓库内 duckdb 无实现，§5.3） | — |

> 一句话：**AIRI 的角色是「卡 + 多语言文案 + 分段 prompt + 每角色模型能力绑定」，情绪是渲染映射，关系不存在，持久化分两处（客户端 IndexedDB / 云端 Postgres 字段级 revision）。**

---

## 2. 记忆系统（`memory-pgvector` 的真相 + AIRI 实际做法）

### 2.1 `packages/memory-pgvector` 实测：24 行空壳

`packages/memory-pgvector/src/index.ts` 全文（✅ 已完整读取）：

```ts
import process from 'node:process'
import { Format, LogLevel, setGlobalFormat, setGlobalLogLevel } from '@guiiai/logg'
import { Client } from '@proj-airi/server-sdk'
import { runUntilSignal } from '@proj-airi/server-sdk/utils/node'

setGlobalFormat(Format.Pretty)
setGlobalLogLevel(LogLevel.Log)

async function main() {
  const client = new Client<{ connectionString: string }>({ name: 'memory-pgvector' })
  client.onEvent('module:configure', (_event) => { })   // ← 空实现
  runUntilSignal()
  process.on('SIGINT', () => client.close())
  process.on('SIGTERM', () => client.close())
}
main()
```

- `package.json` 体积 692 B，**无 `pg`、无 `pgvector`、无 embedding 依赖**。
- 结论：这是一个**占位模块**——它把自己注册成 channel server 上的一个 module（名字 `memory-pgvector`），
  然后订阅 `module:configure` 事件但什么都不做。**向量库方案在 AIRI 主仓库里处于「预留了位置、尚未实现」状态（✅）。**

### 2.2 AIRI 实际可用的长期记忆：索引 + 全文 + 模型自取

三件套，全部在 `packages/stage-ui`：

**(a) 数据结构** `src/types/memory.ts`（✅ 740 B）
`MemoryEntry { id, description, body, persona?, updatedAt }`、`MemoryWrite { id?, description, body }`。
`persona` 缺省 = **general（全体角色共享）**，有值 = 该角色私有。

**(b) 存储层** `src/database/repos/memory.repo.ts`（✅ 103 行，全读）
- `prefixStorage(storage, 'memory')`，一条记录 = 一个 id 键（**一条事实一条记录，不是一个大 JSON**）。
- 删除 = **墓碑（tombstone）**：`interface MemoryTombstone { id, updatedAt, deleted: true }`，注释写明「so a later sync can remove it on other devices」——**为多端同步预留的软删除**。
- 并发控制：所有写经 `navigator.locks.request('airi:memory', run)`，注释说得很直白：「a write that reads the stored records sees every write before it」。
- 权限：`forget(id, persona)` 只在 `storedEntry(id)?.persona === persona` 时才置墓碑 → **角色不能删通用记忆**；
  `makeGeneral(id)` 只允许「本来就有 persona 的条目」提升为通用 → **只有主人在 Settings 里能造通用记忆**。

**(c) 应用层** `src/stores/memory.ts`（✅ 159 行，全读）
- `indexFor(personaId)` 产出**注入 prompt 的索引文本**（关键！）：
  ```
  - <entryId>: <description>
  ```
  顺序 = 自己的在前（`Your own:`），通用在后（`General:`）。
- 多窗口一致性：`useBroadcastChannel({ name: 'airi:memory' })`，任何窗口写入后 `post(ids)`，其他窗口 `reload()`。
- 历史迁移：v0.13.1 之前存在 `localStorage['memory/entries']`，用 `navigator.locks` 做**一次性搬迁**，避免两个窗口搬两次。
- 总开关：`useLocalStorageManualReset<boolean>('memory/enabled', true)`。

**(d) 给模型的工具** `src/tools/memory.ts`（✅ 96 行，全读）

| 工具名 | 参数 schema | 语义 |
| --- | --- | --- |
| `builtIn_readMemory` | `ids: string[]`（min 1，**一次读多条**） | 按 id 取 body |
| `builtIn_writeMemory` | `entries: [{ id: string\|null, description: string(≤150), body: string(1..2000) }]`（**一批多写**） | id=null 新建；id=已有则覆盖（更新而非近似复制） |
| `builtIn_forgetMemory` | `id: string` | 置墓碑；通用记忆不可删 |

schema 实现路径：`@xsai/tool` 的 `rawTool` + `valibot` 定义 + `xsschema` 的 `toJsonSchema`（✅ 文件头 import）。
注意作者的两个工程细节（注释原文）：
- 「**Strict function calling needs every property in `required`**, in nested objects too, so a new entry gives a null id.」
- 写工具一次接一批：「**Every fact to save in this turn, one entry per fact.**」

**(e) prompt 契约** `composeMemoryPrompt(index)`（✅ 同上，第 33–44 行），原文要点：

```
Long-term memory. You keep it yourself. Each index line gives the id of one remembered fact...
Read entries with builtIn_readMemory when they matter for your reply.
  An index line that already states the fact needs no read.
Save with builtIn_writeMemory only when someone asks you to remember something,
  or states a lasting fact. Most turns save nothing.
One fact per entry. To update an entry, write it with its id instead of adding a near copy.
  Never save what a recipe already holds, your own rules, codes, passwords, or secrets.
Forget an entry by its id with builtIn_forgetMemory when it turns out wrong or someone asks.
Memory index: <index>
```

注释还写了一句很关键的工程理由（✅ 第 30–32 行）：
> "The index changes only when an entry changes, **so it stays in the cacheable prefix**."

### 2.3 记忆系统结论表（回答「写入/检索策略」）

| 问题 | 答案（含证据） |
| --- | --- |
| embedding 模型？ | **没有**。AIRI 主仓库的记忆路径不产生向量（✅ 全链路无 embedding 调用）。 |
| chunk 策略？ | **不做 chunking**。粒度是「一条事实」（≤2000 字符 body + ≤150 字符索引行），由模型在写入时自己切。 |
| 检索 topK + 时间衰减？ | **都没有**。检索靠 ① 索引全量进 prompt ② 模型按 id 主动读；`updatedAt` 只用于排序与墓碑，**无衰减权重、无 topK 截断**（✅ repo 里只有 `sort((l,r)=>l.updatedAt-r.updatedAt)`）。 |
| 如何避免记忆污染？ | 四道闸：① 归属隔离（`persona` 私有 vs general，角色越权写不进去）② 只允许模型改自己的卡（general 归主人，`makeGeneral` 仅 UI 权限）③ prompt 明令「Most turns save nothing」「One fact per entry」「不要把 recipe 里已有的写进来」「不要存密码/密钥」④ 墓碑软删除可回溯。 |
| 本地 embedding（Ollama / transformers.js）？ | **未验证 → 实际上主仓库记忆路径没有**。但运行时有 Ollama provider 支持（`provider-inference` 包；`packages/core-agent` 依赖 `@xsai-ext/providers`、`@proj-airi/provider-inference`）——那是**推理**用途，不是 embedding 用途。 |

### 2.4 上限与容量（能抄的数字）

- 单条：`description ≤ 150` 字符、`body ∈ [1, 2000]`（✅ `src/tools/memory.ts`）。
- 无条数上限（IndexedDB 逐条记录）——但**索引全量进 prompt**，实际上限由上下文预算倒推（§3.4）。
- 索引注入位置：system 前缀（可缓存），不随轮次变化。

### 2.5 另一条「事实记忆」线路：`context:update`

- 协议层面有 `ContextUpdate`（`packages/plugin-protocol/src/types/events.ts`，含 `ContextUpdateDestinationAll / List / Filter`、`kind`、`lane` 等，✅ 符号已确认）。
- `packages/server-shared/README.md` 的场景示例把 `context:update` 当「记忆线索」用：
  Minecraft 任务里角色把「wiki 查到的攻略 / 之前笔记」用 `context:update(lane='game')` 塞进子代理上下文（🟡 文档级证据）。
- 这说明 AIRI 把「长期事实」与「短期上下文灌注」分成两套机制：前者 IndexedDB 记忆条目，后者事件流 `context:update`。

### 2.6 pgvector 到底在哪里

- ✅ `server/apps/api/package.json` 依赖里同时有：`@electric-sql/pglite`、**`@electric-sql/pglite-pgvector`**、`pg`、`drizzle-orm`、`drizzle-kit`、`ioredis`、`hono`。
  → **托管后端（`server/apps/api`，约 33 个 drizzle 迁移）具备 PGlite + pgvector 能力，为本地/嵌入式 Postgres 场景准备。**
- ❌ **未验证（重要）**：迁移文件按文件名扫了 `0000…0033`，只逐字读了 `0000_mean_slipstream.sql` 与 `0031_character_cards.sql`，
  两者**都没有 `vector` / `embedding` / `CREATE EXTENSION`**。因此「托管后端是否已经建了向量表」→ **未验证**；
  但可以确定：**主仓库里没有消费者（客户端记忆走 IndexedDB，`memory-pgvector` 是空壳）**。
- 🟡 `server/README.md` 说明部署面：Railway + Neon PostgreSQL + Redis + Caddy，`server/apps/api` 拥有数据库迁移权。

---

## 3. Agent 循环（`core-agent`）

### 3.1 定位（README 原文，✅ `packages/core-agent/README.md` 第 1 段）

> "`@proj-airi/core-agent` owns **scheduling, context composition, tool rounds, and generation events**.
> Stage applications provide persistence and UI **through its ports**. Provider registration and configuration belong to `provider-inference`.
> Authentication and Flux billing belong to the gateway."

即：**agent 内核不碰存储、不碰 UI、不碰厂商注册**，全部通过 port 接口（`contracts/llm-port.ts`、`session-port.ts`、`context-port.ts`、`stream-port.ts`，✅ 均在 `src/contracts/`）。

### 3.2 多步执行形态：round 为一等公民

`AssistantTurn` 结构（✅ README 第 9 行）：

> "`AssistantTurn` owns an ordered **`rounds`** array. One round represents **one model invocation and all tool executions it requested, including parallel calls**.
> The provider call id correlates results within that round. **Tool reruns use the AIRI invocation id** to distinguish repeated provider call ids.
> A run id refers to a real scheduler execution, not the number of rounds."

核心常量与语义（✅ README 第 11 行）：

> "`StreamOptions.maxSteps` limits model decision rounds. **It defaults to 30.** One decision round can contain **any number** of tool calls.
> The runtime settles every call in the final allowed round. It then stores `AssistantTurn.stopReason` and emits `StreamEvent` with `type: 'step-limit'`.
> **The checkpoint does not report business completion.** A later request can continue from its exact tool receipts.
> …**Do not add a tool-count limit** to enforce this policy."

→ 这是很值得抄的一条设计：**限「决策轮数」而不是限「工具调用数」**，且到限时**把已发出的调用结算完**再停，产出一个可续跑的 checkpoint。

### 3.3 重试与重放边界（✅ README 第 17 行）

> "`streamFrom` retries a request **up to three times** when the provider returns HTTP 408, 429, or 5xx **before any stream event reaches the caller**.
> It waits for the `Retry-After` delay when the header is readable, or 3s, 6s, and 12s otherwise. **A `Retry-After` longer than 30s fails at once.**
> Other statuses, network failures, and **failures after output or tool calls fail at once, so text and tool side effects never repeat.**"

同一思想在 `computer-use-mcp` 也有对应物（§5.1 的 `doNotReplay`）。**「副作用不重放」是 AIRI 的跨包一致原则。**

### 3.4 上下文预算 / 压缩（这是「token 预算」最该抄的部分）

✅ `packages/core-agent/src/messages/context-budget.ts`（117 行，全读），三个函数：

1. `measureContextBudget(value)` → `{ textBytes, imageBytes, totalBytes }`
   **「不假装字节就是 token」**（注释原文：*"Measures a serialized provider request without pretending that bytes are tokens"*），
   并且把 `data:image/...;base64,` 内联图片单独计入 `imageBytes`（`IMAGE_CONTENT_TYPES = {image, image_url, input_image}`）。
2. `resolveContextBudgetLimits(input, fallback)`：
   - 默认兜底：`DEFAULT_CONTEXT_SOFT_LIMIT_BYTES = 256 * 1024`（256 KB）
   - 有模型元数据时：`safetyMarginTokens = clamp(ceil(contextWindow * 5%), 256, floor(contextWindow/4))`
   - `outputReserveTokens = requestedOutput ?? min(modelMaxOutput ?? 4096, 4096, floor(contextWindow/4))`
   - `estimatedInputTokens = contextWindow - outputReserve - safetyMargin`
   - **`softLimitBytes = min(fallback.softLimitBytes, floor(estimatedInputTokens * 0.75))`**
   - `source: 'provider-model-metadata' | 'bounded-byte-fallback'`（记录这个阈值是估的还是算的）
3. 注释里的策略边界（原文）：
   > "Uses model metadata **only to schedule Compact**. The byte estimate **never rejects** a request.
   > An explicit output cap that fills the model window sets the soft threshold to zero, so compaction can start immediately.
   > **The provider enforces its actual context limit.**"

压缩本身（🟡 README 第 40–48 行）：
> "The background model receives a **frozen prefix with no tools**. New rounds continue while its summary runs."
> "Owner messages, Host notices, tool identities, arguments and text receipts remain **exact**. Old images and assistant narratives become context-level summaries."
> "`contextCompaction` records the compression status, the summarized rounds, and the model-decision and tool-call identities that remain."

### 3.5 工具注册与调用

- 协议层：**MCP**。工具侧有 `builtIn_mcpListTools` / `builtIn_mcpCallTool` 一对代理工具（✅ `packages/stage-ui/src/tools/mcp.ts` 常量 `MCP_CALL_TOOL_NAME='builtIn_mcpCallTool'`、`MCP_LIST_TOOL_NAME='builtIn_mcpListTools'`）。
- **`core-agent` 本身不依赖任何 MCP SDK**（✅ `packages/core-agent/package.json` 无 `@modelcontextprotocol/*`）：MCP 传输归**宿主运行时**，
  `createMcpTools(runtime)` 接收 `McpToolRuntime { listTools, callTool }`（✅ `tools/mcp.ts` 第 73–76 行），由 Electron main / renderer store 提供实现。
- 派发语义写得非常克制（✅ 同文件）：
  ```ts
  type McpDispatchOutcome = 'response_received' | 'failed_before_dispatch' | 'outcome_unknown'
  ```
  注释：「**Each `callTool` call can produce side effects. Do not retry when the outcome is unknown.**」
- 普通工具的写法：`@xsai/tool` 的 `rawTool({ name, description, parameters: toJsonSchema(valibotSchema), execute })`（✅ `src/tools/memory.ts` 全流程）；
  agent 侧只认 `Tool` 类型 + `builtIn_*` 命名约定。
- 工具懒加载：**插件可以声明激活条件**（✅ `packages/plugin-sdk-tamagotchi/src/tools/index.ts`）：
  ```ts
  interface PluginToolActivationDefinition { keywords?: string[]; patterns?: RegExp[] }
  interface PluginToolDefinition<TInputSchema> {
    id, title, description, activation?, inputSchema, isAvailable?, execute
  }
  ```
  → **工具 schema 不必常驻上下文**，按关键词/正则激活。这是省 token 的直接手段。

### 3.6 有没有「子代理」？

| 形态 | 有无 | 证据 |
| --- | --- | --- |
| 进程内 sub-agent 循环（在 core-agent 内） | **没有** | ✅ `core-agent` 导出面（`src/index.ts` 83 行）无 subagent / spawn 概念 |
| 独立 agent 模块 | **有 2 个**：`agents/spark-notify`（事件→主动搭话，含 `plugins/{observer,reaction,builtin-tools}`）、`agents/spark-command`（生成结构化动作指令） | ✅ `packages/core-agent/src/agents/**`；`package.json` exports 暴露 `./agents/spark-notify`、`./agents/spark-command` |
| 跨进程/跨服务「代理协作」 | **有，走协议**：`spark:notify`（上报事件）/ `spark:emit`（回报进度）/ `spark:command`（下指令，带 `interrupt: soft\|force`、`intent: plan\|proposal\|action`） | ✅ `packages/server-shared/README.md` 的 Minecraft 场景（4 个完整剧本）；事件常量在 `plugin-protocol/src/types/events.ts` |
| 技能/配方（recipe） | **有**，等同「可复用技能」 | ✅ README「Recipes」：`instructions` 步骤、`usableRecipes`、`matchKeywordRecipes`、`isBackgroundRecipe`、决策型 recipe（`decisionOptions`/`judgeDecision`）、`isAutoRunRecipe`、`MODEL_DECIDES_STEPS` |
| 自动化（触发器） | **有**，`Automation { triggers, conditions, cooldown }` + `checkAutomations` | ✅ README「Automations」 |
| 「把探索循环外包给另一个 agent」 | **有 1 个明确实例**：`browser_agent_run`（computer-use-mcp 内嵌 Python browser-agent，goal 驱动） | ✅ `services/computer-use-mcp/README.md` |

### 3.7 两套 provider 适配器（🟡→✅ 混合）

- `runtime/chat-completions.ts`（8.9 KB）与 `runtime/responses.ts`（17.3 KB）：README 说 Responses 适配器
  「uses `@xsai-ext/responses` with `store: false`」，tool loop 在「模型不再要工具」时停止；支持 text / image / file(url or data) / refusal / function call，
  **拒绝 audio 输入与 provider file id**，支持 provider 侧 web search 与本地上具并存（🟡 读 README，未逐行读 `responses.ts`）。
- 原生 continuation（provider 的 native 续跑数据）是**逐轮保存**的，`ProviderContinuation` 是 `AssistantTurn` round 的一部分（✅ 类型导出面）。

---

## 4. 插件协议

AIRI 有**两套并存的「插件」概念**，别混：

| | A. module / plugin（channel server 上） | B. Extension（宿主进程内） |
| --- | --- | --- |
| 包 | `packages/plugin-protocol` + `packages/server-sdk` + `packages/server-runtime` | `packages/plugin-sdk` + `packages/extension-protocol` + `packages/plugin-sdk-tamagotchi` |
| 通信 | WebSocket + **Eventa**（`defineEventa` / `defineInvokeEventa`） | 同进程函数调用，底层 channel 可换（local EventTarget / remote WebSocket） |
| 清单 | 无独立 manifest，靠 `module:announce` 事件自报 | **`extension.airi.json`（manifestVersion 2，严格校验）** |
| 典型用途 | Discord/Telegram 桥、Minecraft、live chat 转发、外部服务接入 | Electron 桌面内的可装载扩展（工具/widget/gamelet） |
| 权鉴 | `module:authenticate` + `module:permissions:*` | manifest `permissions` 四区 + 宿主侧逐调用校验 |

### 4.1 A 侧：`plugin-protocol` 事件面（✅ `src/types/events.ts` 51 KB，符号级确认）

生命周期事件（`ModulePhase` 状态机，✅ 第 194 行）：

```ts
type ModulePhase = 'announced' | 'preparing' | 'prepared'
                 | 'configuration-needed' | 'configured' | 'ready' | 'failed'
```

事件名（全部 `defineEventa` 常量，✅ 从源码提取）：

- 认证：`peer:authenticate/authenticated/status/de-authenticated`、`module:authenticate/authenticated`
- 注册：`registry:modules:sync`、`module:announce/announced/de-announced`、`registry:modules:health:{healthy,unhealthy}`
- 依赖与配置：`module:compatibility:request/result`、`module:prepared`、`module:configuration:{needed,validate:*,plan:*,commit,commit:status,configured}`、`module:configure`、`module:status(:change)`
- 权限：`module:permissions:{declare,request,granted,denied,current}`、`error:permission`
- 能力贡献：`module:contribute:capability:{offer,activated,configuration:*}`、`module:consumer:{register,unregister}`
- 业务：`input:text`、`input:text:voice`、`input:voice`、`output:gen-ai:chat:{message,tool-call,complete}`、`ui:configure`、`asset:get:request/response`
- 主动行为：`spark:notify`、`spark:emit`、`spark:command`

**路由能力（这块比多数人想的强）**：
- `DeliveryConfig { mode: 'broadcast'|'consumer'|'consumer-group', group?, required?, selection: 'first'|'round-robin'|'priority'|'sticky', stickyKey? }`（✅ 第 374 行）
- `RouteTargetExpression` 支持 `and/or/glob/ids/plugin/instance/label/module/source` 与 `inverted`（✅ 第 434 行起）
- `ModuleIdentity` 带 **K8s 风格 labels**（注释示例 `{ env: "prod", app: "telegram", devtools: "true" }`）→ 路由/策略按标签选。
- `ModuleCapability { id, name?, description?, configSchema?, metadata? }`，注释示例 `id: "memory.write"`, `"vision.ocr"`（✅ 第 346 行）。
- `ModuleConfigSchema { id, version, schema? }` + `ModuleDependency { role, min, optional }`（按**逻辑角色**而非硬编码插件 id 依赖，✅ 第 112/124 行）。

### 4.2 B 侧：Extension Manifest v2（✅ 读 README + 4 个真实 manifest）

`packages/plugin-sdk/README.md` 给出的完整形状：

```json
{
  "manifestVersion": 2,
  "kind": "manifest.extension.airi.moeru.ai",
  "id": "example-extension",
  "version": "1.0.0",
  "engines": { "airi": "*", "runtimes": ["electron"] },
  "entrypoints": { "electron": "./extension.mjs" },
  "permissions": {},
  "kits": { "uses": [{ "id": "dev.airi.example", "version": "^1.0.0", "optional": true }] }
}
```

- **严格解析**（✅ `src/plugin-host/shared/manifest.ts`，valibot `safeParse`，失败返回逐字段 `{path, message}` diagnostics）：
  「Unknown fields, unsafe ids, empty entrypoints, and missing runtime entrypoints fail validation.」
- **版本语义**：Kit **Provider 必须精确版本**（连 prerelease/build 标识符都要一致），Kit **Consumer 可用范围**。
- **权限模型**（✅ `packages/extension-protocol/src/index.ts` 111 行，全读）：

```ts
type ModulePermissionArea = 'apis' | 'resources' | 'capabilities' | 'processors' | 'pipelines'

interface ModulePermissionDeclaration {
  apis?:         ModulePermissionSpec<'apis', 'invoke' | 'emit'>[]
  resources?:    ModulePermissionSpec<'resources', 'read' | 'write' | 'subscribe'>[]
  capabilities?: ModulePermissionSpec<'capabilities', 'wait' | 'snapshot'>[]
  processors?:   ModulePermissionSpec<'processors', 'register' | 'execute' | 'manage'>[]
  pipelines?:    ModulePermissionSpec<'pipelines', 'hook' | 'process' | 'emit' | 'manage'>[]
}
interface ModulePermissionSpec { key: string; actions: Action[];
  reason?: Localizable; label?: Localizable; required?: boolean; metadata?; area? }
interface ModulePermissionError { area; action; key; reason?; recoverable? }  // 归一化拒绝理由给 UI/诊断
```

  → 设计亮点：**权限声明是「key + actions」的笛卡尔对**，`key` 直接复用 API 契约的 key（例见下），`reason/label` 走 i18n key，
  拒绝时返回结构化 `ModulePermissionError` 且带 `recoverable`（是否能「补充授权后重试」）。
- **真实 manifest 的权限写法**（✅ `apps/stage-tamagotchi/src/main/services/airi/plugins/examples/devtools-sample-plugin/extension.airi.json`）：
  ```json
  "permissions": {
    "apis":         [{ "key": "proj-airi:plugin-sdk:apis:protocol:capabilities:wait", "actions": ["invoke"] },
                     { "key": "proj-airi:plugin-sdk:apis:protocol:resources:providers:list-providers", "actions": ["invoke"] }],
    "resources":    [{ "key": "proj-airi:plugin-sdk:apis:protocol:resources:providers:list-providers", "actions": ["read"] }],
    "capabilities": [{ "key": "proj-airi:plugin-sdk:apis:protocol:resources:providers:list-providers", "actions": ["wait"] }]
  }
  ```
- **生命周期与失败处理**（✅ README「Extension-hosted Kit Registration」，逐条）：
  - 宿主**先预占**所有声明的 Kit，`setup()` **成功后一次性发布**；setup 失败或漏声明 → **回滚**。
  - `stop`/`reload` 撤的是「精确的 Provider session」，「A stale handle cannot withdraw a later generation」。
  - 清理：每个模块/订阅都尝试执行，**即使某个 disposer 抛错**；单个失败保留原错误，多个失败用 `AggregateError`；订阅组按注册逆序串行。
  - 每个 session 跑在自己的 injeca 子容器里；**stop 超时 10 秒**。
  - `cacheBustKey` 做 ESM 级热重载（`pathToFileURL` + `?cacheBust=`），README 老实承认：「**does not provide dependency-tree hot reload or process isolation**」。
  - 三套宿主：Web / Node / Electron，「behave the same way」。
- **工具/UI 贡献**（✅ `plugin-sdk-tamagotchi`）：`toolKit.registerTool({ id, title, description, activation{keywords,patterns}, inputSchema, isAvailable, execute })`、
  `registerToolsetPrompt(...)`；另有 `gamelet`（可挂载小游戏面板）与 `widgets` 子入口。

### 4.3 4 个「示例插件」的真实状态（✅ 逐个读过）

| 插件 | 实际代码量 | 真实形态 | 结论 |
| --- | --- | --- | --- |
| `plugins/airi-plugin-bilibili-laplace` | `src/index.ts` = **20 字节**：`console.warn('WIP')` | 依赖已写好：`@laplace.live/event-bridge-sdk`、`@laplace.live/event-types`、`@proj-airi/server-sdk`；定位「B 站直播弹幕经 LAPLACE Event Bridge 转发进 AIRI channel」 | **未实现**，只有包骨架 + 依赖声明 |
| `plugins/airi-plugin-claude-code` | `src/cli.ts` 3.2 KB + `src/run.ts` 144 B | 一个**命令行桥**：把 Claude Code hook 的 stdin JSON 读进来，若是 `UserPromptSubmit` 就 `new Client({name:'proj-airi:plugin-claude-code'})` → `connect()` → `send({type:'input:text', data:{text: hookEvent.prompt}})` | **可用**，是「A 侧 server-sdk 桥」的最小范式；注意它 `bin` 字段写的是 `tsdown`（模板残留） |
| `plugins/airi-plugin-game-chess` | **只有 `package.json`**（1423 B），`src/` 不存在 | 依赖写明形态：`@proj-airi/plugin-sdk` + `plugin-sdk-tamagotchi` + `chess.js` + `stockfish` + `animejs` + `vue` + `reka-ui`，脚本有 `vite` dev/build → 是 **gamelet/widget 型插件**（Vue UI + 引擎） | **未实现**（连 src 都没提交） |
| `plugins/airi-plugin-web-extension` | 最大：`src/background/client.ts` 6.6 KB、`src/content/index.ts` 12.1 KB、`entrypoints/background.ts` 5.2 KB | **WXT + MV3 浏览器扩展**：content script 抓 YouTube/Bilibili 页面与字幕，background 连 `ws://localhost:6121/ws`，发 `context:update` 与可选 `spark:notify`；popup 配置 WS 地址/功能开关 | **有真实实现**，是「bridge 型插件」范式（README：「Captures page + video context… Extracts subtitles from text tracks or DOM overlays」） |

**真正能被宿主加载的 Extension 示例**不在 `plugins/`，而在
`apps/stage-tamagotchi/src/main/services/airi/plugins/examples/`（4 个，每个都有 `extension.airi.json` + `.mjs`）：
`devtools-sample-plugin`（生命周期+权限最小样例，`setup()` 只打日志）、`activation-planner-provider/consumer`（Kit 依赖等待）、`hosted-kit-provider`（宿主 Kit 注册/撤销）。

### 4.4 跨进程 / 跨 iframe 通信

| 场景 | 机制 | 证据 |
| --- | --- | --- |
| 浏览器多窗口 | `BroadcastChannel('airi:memory')` + `navigator.locks` | ✅ `stage-ui/src/stores/memory.ts` |
| Electron main ↔ renderer | `@moeru/eventa` 的 `createContext(ipcMain, window, { onlySameWindow: true })` + `defineInvokeHandler` | ✅ `packages/electron-screen-capture/src/main/index.ts` |
| 外部进程 ↔ channel server | WebSocket + Eventa 事件（`server-sdk` 的 `Client.onEvent/send`；`connect()` 语义 = 「socket open + 认证成功 + 已 announce」） | ✅ `packages/server-sdk/README.md` |
| 插件 ↔ 宿主 | `channels/local`（EventTarget）与 `channels/remote/websocket` 两套实现，同一 SDK 面 | ✅ `packages/plugin-sdk/src/channels/{local,remote}/**` |
| **iframe** | **未发现专用的 iframe/postMessage 桥**（❌ 未验证/不存在）——插件 UI 走「宿主 Kit + Vue 组件挂载」，不是 iframe 沙箱 | ✅ 从 tree 未见 iframe 相关模块；README 也未提 |

**传输底座**：`packages/better-ws` 提供 `createClient/createServer` + 重连（指数退避，`min(1000*2^(n-1), 30s)`）+ peer 注册表 + 分组广播 + **可选存活探测**
（`peers.unhealthyTimeout/closeTimeout`、`heartbeat.{mode,interval,message,isResponse}`，注释强调「Server peer liveness is **opt-in and scheduler-driven**」「不 impose any protocol event shape」）。
`packages/server-runtime` 则只做「认证后的 module peer 之间的协议事件路由」，README 一句话划界：
> "It routes AIRI protocol events between authenticated module peers. … **It does not own chat sessions or model execution.**"

---

## 5. 系统集成：「看屏幕 + 操作电脑」

### 5.1 `services/computer-use-mcp`（MCP server，✅ 12 KB README + 关键源码）

**定位**：
> "This package executes desktop, terminal, browser, and workflow operations for AIRI. **AIRI owns planning and the Desktop Host approval window.** This package owns execution, workflow steps, trace, and the service approval mode."

**四种执行器（`COMPUTER_USE_EXECUTOR`）**：

| 模式 | 平台 | 做法 |
| --- | --- | --- |
| `dry-run`（默认） | 全平台 | **永不注入输入**，但仍尽力截图方便调试 |
| `auv`（**Windows 主力**） | Windows | 本地 **AUV daemon**：窗口观测 + 显示捕获 + **窗口绑定**的 click/type/key/scroll |
| `macos-local` | macOS | `NSWorkspace + CGWindowList` 观测；Swift + Quartz `CGEvent` 注入；`open -a` / `activate` |
| `linux-x11` | Linux | 保留的遗留实验后端，「not the current primary backend」 |

**坐标系与点击方式（最关键的一段，✅ `src/executors/auv.ts` 全读 20 KB 的关键路径）**

```ts
const COORDINATE_SPACE = 'logical-screen'                     // 逻辑像素全局坐标
// 1) 先把「全局点」解析成具体窗口
const matching = windows.find(c =>
  c.window.isVisible && isInside(c.window.frame, point.x, point.y))
// 2) 转成窗口内相对坐标
return { window, point: { x: point.x - bounds.x, y: point.y - bounds.y } }
// 3) 窗口绑定注入，带前景策略
await runner.windows.from(window).click(point, {
  button, click: { count }, policy: InputPolicyValue.FOREGROUND_PREFERRED,
})
```

- 即：**API 吃全局逻辑坐标 → 内部解析到窗口 → 转窗口局部坐标 → `windows.from(window)` 定向注入**。
  这和星巢 `independent-input` 的「必须带 hwnd、只向目标窗口发消息」是**同一族思路**，但 AIRI 多了「全局点 → 窗口」的解析层。
- 防护（✅）：`resolveTargetWindow` 会校验「target window 现在是否属于别的进程 / 别的 app」，否则抛 `not_found`；
  注释/README 说「each mutating call is bound to a **freshly resolved window**」「refuses stale, placeholder, or **cross-window** mutation attempts」。
- **类型另说**：`typeText` / `pressKeys` 也是 `windows.from(window).typeText(...)`，同样 `FOREGROUND_PREFERRED`。（→ 不通过移动真实系统光标实现，而是向目标窗口投递输入；具体是否移动光标取决于 AUV 二进制实现，❌ **AUV 内部是否移动真实光标：未验证**，但设计意图与实现路径都是「窗口定向」。）

**截图 / 观测频率**

- `COMPUTER_USE_DEFAULT_CAPTURE_AFTER` 默认 `true`（✅ `src/config.ts` 第 200 行）→ **每个动作后自动补一张截图**（不是固定 fps 轮询）。
- 截图落 `COMPUTER_USE_SESSION_ROOT`，同目录还有 **`audit.jsonl`**（✅ README「Execution records」/「Environment Variables」）。
- 上限（✅ `src/config.ts` 默认值）：`timeoutMs 15_000`、`maxOperations 80`、`maxOperationUnits 160`、`maxPendingActions 24`。
- 「当前是否在看屏幕」是**按需 observe**，不是后台录像。

**安全模型（比功能更值得抄）**

- 双闸门：Desktop Host 的 `ask/auto/full` 与 service 的 `COMPUTER_USE_APPROVAL_MODE = actions|all|never`，**互不替代**。
  > "One list does not replace the other." / "a caller **cannot approve its own pending action**" / "`autoApprove` cannot weaken the server mode"。
- 黑名单：`COMPUTER_USE_DENY_APPS` 默认含 `1Password, Keychain, System Settings, Activity Monitor, **AIRI**`（✅ README）→ **禁止 AI 操作自己**。
- `COMPUTER_USE_ALLOWED_BOUNDS` 可选全局坐标钳制；`COMPUTER_USE_OPENABLE_APPS` 只门 `open/focus`，不门 click/type。
- README「Known limitations」自己认账：「**There is no accessibility-tree grounding yet.**」「There is no multi-monitor orchestration policy yet.」「Global coordinates are allowed. **The safety boundary is approval and audit, not strict app isolation.**」

**四段式执行记录（⭐ 最值得抄的单条设计）**

```
modelDecision      ← 模型选了哪个工具、什么参数
authorization      ← 策略/宿主批准结果
execution          ← 是否 dispatched / delivered
businessVerification ← 应用状态是否真的符合目标
```

配套铁律（✅ README）：
> "A delivered input **is not** business completion. A command exit code of 0 **is not** business completion.
> `execution.status='delivered'` does not set `businessVerification.status='verified'`.
> If the response is lost after dispatch, `execution.status` is `unknown` and **`doNotReplay` is true**. Another dispatch waits for a fresh observation."

**Grounding（目标定位）层**（✅ `src/desktop-grounding-types.ts` 212 行全读）

- 候选源优先级：`TARGET_SOURCE_PRIORITY = ['chrome_dom', 'ax', 'vision', 'raw']`（Chrome DOM > 可访问性树 > 视觉 > 原始坐标）。
- `DesktopTargetCandidate { id: 't_0', source, appName, windowId, role, label, bounds, confidence, interactable, ...selector/axUid/focused/enabled }`
- 观测产物 `DesktopGroundingSnapshot { snapshotId, capturedAt, foregroundApp, windows, screenshot, axSnapshot?, chromeSemanticSnapshot?, targetCandidates[], staleFlags{screenshot,ax,chromeSemantic} }`
  → **每个观测源都带 stale 标记**，模型能知道哪块数据过期。
- 点击前有 `SnapResolution { rawPoint, snappedPoint, candidateId?, source, reason }`：把模型给的坐标**吸附到候选元素中心**并记录理由；
  `PointerIntent { mode:'preview'|'execute', phase:'preview'|'executing'|'completed', executionResult, path: PointerTracePoint[] }` → 供 UI 画「幽灵指针」动画。

**MCP 接入方式**：标准 `mcp.json`（`command: pnpm -F @proj-airi/computer-use-mcp start`），工具面 60+ 个，分组：
`desktop_get_capabilities / desktop_observe_windows / desktop_screenshot / desktop_open_app / desktop_focus_app / desktop_click / desktop_type_text / desktop_press_keys / desktop_scroll / desktop_wait`、
`terminal_exec / terminal_get_state / terminal_reset_state`、剪贴板/密钥桥 `secret_read_env_value / clipboard_read_text / clipboard_write_text`、
`browser_dom_*`（15 个，走本地 WS 桥 `ws://127.0.0.1:8765` + Chrome 扩展 background service worker）、
审批/审计 `desktop_list_pending_actions / desktop_approve_pending_action / desktop_reject_pending_action / desktop_get_session_trace`、
工作流 `workflow_open_workspace / validate_workspace / run_tests / inspect_failure / browse_and_act / workflow_resume`（✅ README「Tool Surface」全表）。

### 5.2 `packages/electron-screen-capture`（这是「视频流」，不是「定时截图」）

✅ `src/main/index.ts` 289 行全读，要点：

- 它是 **WebRTC `getDisplayMedia` 的源选择器**：main 侧 `desktopCapturer.getSources()` 列表 → renderer 选一个 sourceId →
  `session.defaultSession.setDisplayMediaRequestHandler(...)` 回调里把该 source 交出去（✅ 第 219–278 行）。
- 并发控制：`withTimeout(new Mutex(), mutexAcquireTimeout=5000)`；`setSource` 返回 `handle`，必须 `resetSource(handle)` 释放，
  超时（默认 5s）自动 `resetScreenCaptureSource()` 并告警（✅）。
- 音频回环：通过 Chromium feature flags 开启（`PulseaudioLoopbackForScreenShare`、`MacLoopbackAudioForScreenShare`、
  `MacCatkSystemAudioLoopbackCapture`/`MacSckSystemAudioLoopbackOverride`），`LoopbackAudioTypes = { Loopback, LoopbackWithMute }`（✅）。
- macOS 权限：`checkMacOSScreenCapturePermission()` / `requestMacOSScreenCapturePermission()`（✅）。
- 已知 Electron bug 备注（很工程化）：「In probability of 9/10, the window thumbnail is purely empty or black… electron/electron#44504」（✅ 注释原文）。
- renderer 侧 `src/vue/use-electron-screen-capture.ts` 给 Vue 用的 composable；`src/renderer.ts` 是 preload 侧契约。
- **用途判断**：这条线服务「让角色实时看到你的屏幕（视频帧）」，与 computer-use-mcp 的「按需截图 → 模型决策」是两条不同管线。

### 5.3 `duckdb-wasm` / `drizzle-duckdb-wasm`：❌ 仓库内无实现

- 两个包目录**各只有一个 `README.md`（179 字节）**，内容完全相同（✅ 已取回原文）：
  > "# We have moved — Hello! This package has been moved to [proj-airi/duckdb-wasm](https://github.com/proj-airi/duckdb-wasm).
  > You may keep tracking the updates of this package there."
- `packages/duckdb-wasm/package.json` → **HTTP 404**（✅ 实测）。
- 对 8184 条路径 grep `duckdb` → 只有这 2 个 README（✅）。
- 结论：**AIRI 的「本地分析数据库」在 2026-11 快照下已外迁到独立仓库，本仓库不包含任何 duckdb 代码、也没有任何包依赖它。**
  所以「duckdb 用来干什么」在本仓库范围内 = **无答案（不存在）**；外仓行为 ❌ **未验证**（不在本次范围）。

### 5.4 根目录 `engines/`、`server/`、`integrations/`、`evals/` 各看一眼

| 目录 | 内容 | 与本子任务的关系 |
| --- | --- | --- |
| `engines/stage-tamagotchi-godot` | **Godot 4 + C# 的舞台渲染引擎**（VRM/MToon 导入、spring bone、后处理合成、`StageBridge.cs` 传输、`captureWindowClientPng.ps1` 截图工具） | 与「角色/记忆」无关，属渲染面。价值点：**舞台与 UI 通过 JSON 信封 + transport 解耦**（`StageBridge.cs` / `StageEnvelope.cs` / `StageViewJson.cs` 15 KB） |
| `server/` | 托管后端：`apps/api`（Hono + Drizzle + PGlite/pg + Redis + OTEL）、`apps/auth`（Better Auth/OIDC）、`packages/auth-shared`、`server-sdk-shared`；部署 Railway + Neon | **pgvector 依赖的所在地**（§2.6）；角色卡表在这里（`character_cards*`） |
| `integrations/` | 7 个外部平台桥：`discord-bot`、`minecraft`、`photon-bot`、`satori-bot`、`telegram-bot`、`twitter-services`、`vscode` | 全是「A 侧 module」的实战样例。`telegram-bot`/`satori-bot` **自带 drizzle + 自己的 DB**（`integrations/telegram-bot/drizzle/0000..0005`）；`satori-bot` 有 `core/planner/prompts/personality-v1.velin.md`（人格 prompt 模板化） |
| `evals/` | 2 个评测工程：`asr-rewrite`（语音转写重写）、`tts-speech-formula`（公式/货币/化学式的口语化播报，含 judge/listener/notation 多个评分器 + 校准集） | 与记忆/agent 无关，但**「用 vieval 做可回归评测」**这个工程习惯值得星巢借鉴（`core-agent` 也带 `vieval.config.ts`） |

---

## 6. 给「星巢」的落地建议

### 6.0 星巢与 AIRI 的现状对位（先把差异摆在桌上）

| 维度 | AIRI（2026-11 快照） | 星巢（现状，✅ 已核对本仓库） |
| --- | --- | --- |
| 运行时 | Web/Electron/Vue/Pinia + 独立 channel server + 多平台 bot | **单包** Fastify 5 + `node:sqlite` + React 19，**单进程** |
| 数据库 | 客户端 IndexedDB（unstorage）/ 托管 Postgres（Drizzle） | `data/starnest.db`：`kv, providers, conversations, messages, documents, media_jobs, assets, roommates, dorm_tasks, activities`（✅ `src/server/db.ts`） |
| 记忆 | 索引 + body + 3 个内置工具（模型自取） | **`kv['dorm.memories']`**：`{ [roommateId]: [{at, text(≤140), type?}] }`，**每角色上限 30 条**，头部去重（✅ `src/server/routes/companion.ts` L788–840） |
| 记忆条数上限 | 无硬限（靠 prompt 索引预算） | **30 条/角色**，类型 `housemate`/`moment` 等 |
| 对话工具调用 | MCP + `builtIn_*` 工具（xsai `rawTool`） | ❌ **无**：`src/server/gateway.ts` 只发 messages（`openaiMessages`/`anthropicPayload`），**没有 tools 字段**（✅ grep 确认） |
| 角色状态 | 无好感度（§1.6） | **有**：`roommates` data 里 `{energy, affinity, focus}` + `moodFromState()` + 宿舍任务奖励 |
| 屏幕/输入 | `computer-use-mcp`（MCP + AUV 窗口绑定输入 + 审批 + audit） | `/api/companion/input`（`assets/independent-input/sidecar.ps1`，UIA/窗口消息，**禁 physical**，Ctrl+Alt+Q 暂停）；`/api/companion/observe`（前台窗口 + 截图 + 可选模型建议，实测 161 ms） |
| 运行记录 | `audit.jsonl` + 四段式记录 | `data/agent/runs.jsonl`（图像生成流水：`instruction/parsed/sources/references/prompt/images/steps/error`） |
| 插件 | 两套（module 事件协议 / Extension manifest v2 + Kit） | 硬编码路由（`src/server/index.ts` 注册 + `routes/*.ts` 默认导出） |

**结论先说：星巢该抄的是「方法论」，不是「架构」。** AIRI 的分层（channel server / Kit / 多端）是为「多进程 + 多端 + 第三方插件」付的复杂度税，星巢是单机工作台，**直接搬会亏**。

### 6.1 问题一：要不要引入 pgvector？

**建议：不引入 pgvector。** 分三层理由：

1. **规模不成立**：星巢是单机私人工作台，9 位住客 + 用户本人；记忆条数量级预计 `10^2 ~ 10^4`。
   1 万条 × 768 维 float32 = **约 30 MB**，纯 JS 暴力余弦每次 ~30 MB 遍历（Node 里约几十毫秒级）。**向量数据库在这个规模上是纯负担**。
2. **依赖代价不成立**：上 pgvector 要引入 Postgres（或 PGlite）+ 驱动 + 迁移 + 备份 + 端口/进程管理，
   与 `AGENTS.md` 的「单包、本地运行、不要新增依赖前先问能否用已有依赖」直接冲突；而收益只是「把暴力扫换成 HNSW」。
3. **AIRI 自己都没在主路径用**：✅ 空壳 `memory-pgvector` + 客户端走 IndexedDB + pgvector 只出现在托管后端依赖里（§2.6）。

**分阶段路线（实测能力已确认，见 §6.5 的实测表）**：

| 阶段 | 检索方案 | 依据 |
| --- | --- | --- |
| **P0（默认）** | **不做检索**：索引行全量注入 + 按 id 读取（照抄 AIRI §2.2） | 30–300 条量级，索引就是最好的检索 |
| **P1** | **SQLite FTS5（可用！）+ LIKE 兜底** | ✅ 实测 node:sqlite(3.53.4) 有 FTS5、`bm25()` 可用；但 **CJK 分词是坑**：`unicode61` 对中文 `MATCH '今天'` 返回空；`trigram` 分词器要求**查询≥3 字**（`'记忆'`→空，`'记忆模'`→命中）。→ 中文查询需「≥3 字走 trigram，<3 字走 LIKE」 |
| **P2（可选）** | 本地 embedding：Ollama `/api/embeddings`（`bge-m3`/`nomic-embed-text`）→ `BLOB` 存 float32 → 暴力余弦 | 只在「记忆 > ~2000 条 或 召回明显不够」时再上；`node:sqlite` 的 `loadExtension` 是 function（✅ 实测），未来可挂 `sqlite-vec`，但 **❌ 未验证能否正常加载原生扩展** |

**明确不建议**：pgvector / Qdrant / Chroma / LanceDB 这些外部向量库（理由同上），以及 transformers.js 在服务端跑 embedding（Node 里跑 onnx 会显著吃内存，违反星巢 `AGENTS.md` §8.6 的 ≥12 GB 空闲内存底线）。

### 6.2 问题二：抄 AIRI 的记忆写入 / 衰减 / 检索，具体到表 + 时机 + 预算

#### (a) 表结构（SQLite，直接可执行；与现有 `db.ts` 风格一致）

```sql
-- 一条事实一条记录；deleted_at 做墓碑，便于「撤销/软删除/未来多端同步」
CREATE TABLE IF NOT EXISTS memories (
  id           TEXT PRIMARY KEY,           -- 'mem_' + uid()
  owner        TEXT NOT NULL,              -- 'user' | roommateId（= AIRI 的 persona 作用域）
  scope        TEXT NOT NULL DEFAULT 'private',  -- 'private' | 'general'
  kind         TEXT NOT NULL,              -- 'fact'|'preference'|'identity'|'event'|'promise'|'skill'
  description  TEXT NOT NULL,              -- ≤150 字，进 prompt 的索引行
  body         TEXT NOT NULL,              -- ≤2000 字，按需读取
  source       TEXT NOT NULL,              -- 'chat'|'dorm'|'observe'|'agent_run'|'manual'
  source_ref   TEXT,                       -- conversation_id / message_id / run_id（可溯源，抗污染关键）
  confidence   REAL NOT NULL DEFAULT 1.0,  -- 0..1，规则抽取给 0.6，用户明说给 1.0
  weight       REAL NOT NULL DEFAULT 1.0,  -- 被复述/确认则 +0.2（上限 3）
  hits         INTEGER NOT NULL DEFAULT 0,
  last_hit_at  INTEGER,
  pinned       INTEGER NOT NULL DEFAULT 0, -- 用户钉住，永不被衰减淘汰
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  deleted_at   INTEGER                     -- 非 NULL = 墓碑
);
CREATE INDEX IF NOT EXISTS idx_mem_owner ON memories(owner, scope, deleted_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_mem_kind  ON memories(kind, deleted_at);
```

可选的全文索引（P1，⚠️ 中文分词按 §6.1 的实测结论处理）：

```sql
-- 只有 description+body 需要检索；用外部内容表避免双份存储
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  description, body, content='memories', content_rowid='rowid', tokenize='trigram'
);
```

> ⚠️ trigram 索引会让库变大（每 3 字符一个 token），若只用于少量召回可接受；不想付这个成本就**只用 LIKE**（星巢当前数据量完全够）。

**与现有 `dorm.memories`（kv JSON）的关系**：不要原地改。新增 `memories` 表后写一次性迁移：
把 `kv['dorm.memories']` 里每条 `{at, text, type}` 变成 `memories(owner=roommateId, kind=map(type), description=text, body=text, source='dorm')`，
**保留 kv 原键不删**（回滚用），在 `docs/HANDOVER.md` 记一条「接口变更」。

#### (b) 触发时机（什么时候写）

AIRI 的做法是「模型自己决定，Most turns save nothing」。**星巢当前没有 function calling（✅ §6.0）**，所以 P0 必须用**服务端规则**模拟同一套「克制的写入」：

| 触发点 | 条件（全部满足才写） | 落库字段 |
| --- | --- | --- |
| ① 用户显式指令 | 命中 `/记住|别忘了|记一下|以后都|我的...+是/` 等模式 | `kind=fact, confidence=1.0, source='chat'` |
| ② 身份/偏好/称呼 | 出现「我叫/叫我/我是/我喜欢/我讨厌/我对…过敏」等句式 | `kind in (identity, preference), confidence=0.9` |
| ③ 承诺/约定 | 出现「明天/下周三/以后每次…要…」→ 同时写 `dorm_tasks` | `kind=promise, confidence=0.8, pinned=1` |
| ④ 宿舍事件（已有） | 现有 `appendMemory` 的调用点（`housemate`/`moment`）**改为双写** | `kind=event, source='dorm'` |
| ⑤ 观察结果 | `/api/companion/observe` 且用户点「记住这次」 | `kind=event, source='observe', source_ref=shot 文件名` |
| ⑥ 运行记录摘要 | `data/agent/runs.jsonl` 一条 run 成功结束 | `kind=skill, source='agent_run', source_ref=run.id`（只存「可复用的结论」，不存 prompt 全文） |

**硬性反污染规则（写的时候就要拦）**：

1. **单条 ≤2000 字**，超了截断并 `confidence` 降级（不要静默截断后当完整事实）。
2. **敏感信息拒写**：正则拦 `sk-`、`Bearer `、`password|密码|密钥|token`、身份证/银行卡格式。（对应 AIRI prompt 的 "Never save … codes, passwords, or secrets"，但**星巢要用代码兜底**，因为星巢没有模型自审环节）
3. **重复即合并，不新增**：同 `owner` 下与已有条目 `description` 相似（归一化后完全相同，或 P1 时余弦 > 0.92）→ **覆盖原条目的 `body`+`updated_at`，`weight += 0.2`**（对应 AIRI「To update an entry, write it with its id instead of adding a near copy」）。
4. **冲突留痕**：新事实与旧事实互斥（如「喜欢猫」→「其实怕猫」）不要直接删旧条目，旧条 `deleted_at` 置墓碑、新条 `source_ref` 指向旧 id（可回溯「我什么时候改口的」）。
5. **写入限速**：每轮对话最多写 3 条；每角色每天自动写入 ≤20 条（超过只记 `activities`，不记 `memories`）。→ 防止一次长对话把 30 条窗口塞满。

#### (c) 检索与衰减（读的时候怎么排）

**P0（照抄 AIRI，不做向量）**：

- 索引注入：`SELECT id, description FROM memories WHERE (owner=? OR scope='general') AND deleted_at IS NULL ORDER BY pinned DESC, updated_at DESC LIMIT 40`
- 正文读取：不自动全读。P0 用「关键词命中 → 直接带 body」：
  `WHERE body LIKE '%关键词%'` 只对命中条目取 `body`，**每轮最多带 3 条正文**（AIRI 是让模型主动 `builtIn_readMemory`，星巢没有工具调用，所以由服务端替它选——本质等价，只是决策权从模型移到规则）。

**P1（加衰减 + 打分排序，取代单纯 `updated_at`）**：

```
eff_weight = pinned ? ∞ : weight * exp(-Δdays / τ)          τ = 90 天
score      = 0.6 * relevance + 0.3 * recency + 0.1 * eff_weight   （relevance: FTS5 bm25 归一 或 LIKE 命中数）
淘汰       = score 排序取前 40 条进 prompt；未被选中且 180 天未命中 & weight ≤1 → 标记 `deleted_at`（软淘汰）
压缩       = 每月一次：同 owner + 同 kind 的软淘汰条目，交给一次离线模型调用合成 1 条 `kind='digest'`（成本可忽略）
```

> AIRI **没有衰减**（✅ §2.3），这是星巢需要**自己加**的部分——因为 AIRI 靠「模型自己判断该不该记」，星巢靠规则抽取，误抽率更高，必须有衰减与淘汰兜底。

#### (d) Token 预算（具体到数字，直接可用）

以星巢现状（`gateway` 到底层厂商，常见 8k/32k/128k 上下文）为基准，沿用 AIRI 的「字节估 + 预留」思路（✅ §3.4）：

| 项目 | 预算 | 依据 / 算法 |
| --- | --- | --- |
| **系统提示（含人格）** | ≤ 800 token | 现有 `roommateSystemPrompt` 约 200–400 字，够用；**不要**把记忆塞进人格段 |
| **记忆索引** | **≤ 1500 token** | AIRI 索引行 = `- id: description`，`description ≤150` 字。中文约 1.2–1.6 token/字 → 单行 ≤ ~230 token 最坏；**上限 40 条会超**，所以：**索引行目标长度压到 ≤60 字**（约 90 token），40 条 ≈ 3600 token → 因此 **P0 取 top 24 条**（≈2200 token）或把 description 限 40 字（40 条 ≈ 2400 token）。**建议：description ≤ 60 字、注入 ≤ 24 条、索引 ≤ 1500 token**。 |
| **记忆正文（按需）** | ≤ 900 token | 每轮 ≤3 条 × `body ≤2000 字`（≈300 token/条，中文 2000 字 ≈ 1400 token 太多）→ **星巢把 body 上限压到 600 字（≈420 token）、每轮 ≤2 条 = 840 token**。AIRI 的 2000 是「事实 + 何时为真 + 谁说的」，星巢可用 `source_ref` 替代一部分自述文本。 |
| **记忆合计** | **≤ 2500 token** | 索引 1500 + 正文 900 + 余量 100 |
| **对话历史** | **动态**：`softLimitBytes = min(256KB, floor(estimatedInputTokens * 0.75))`，`estimatedInputTokens = contextWindow - outputReserve - safetyMargin` | 直接照抄 AIRI `resolveContextBudgetLimits`（✅ §3.4）。星巢已知上下文时用公式，未知时用 `256KB` 兜底 |
| **输出预留** | `min(requestedOutput ?? 4096, 4096, contextWindow/4)` | 同上 |
| **安全边际** | `clamp(ceil(contextWindow*5%), 256, contextWindow/4)` | 同上 |

**实现建议**：在 `src/server/utils.ts` 里加 `estimateTokens(text)`（中文按 字×1.3 + 英文按 词×1.35 的粗估，或直接 `Math.ceil(bytes/2.2)`），
在 `src/server/routes/chat.ts` 组装 messages 的地方加一道 `budgetMemories()`：**预算超了就按 score 从前 24 条里砍尾**，绝不砍人格与用户当前输入。

#### (e) 一个具体的注入模板（照 AIRI `composeMemoryPrompt` 改写，适配无工具调用）

```
长期记忆（你自己维护的，只在与本次回复相关时使用）：
- 每行是「一条事实」的索引；需要细节时我会直接把正文贴给你，不用猜。
- 不要编造索引里没有的记忆；不要复述记忆来证明自己记得，除非用户问起。
- 记忆与本次用户输入冲突时，以用户当前输入为准，并说明你记得的旧版本。

[你的私有记忆]
- mem_xxx: 用户不喜欢在早上被叫醒
- mem_yyy: 用户把「星巢」当成工作台，不是游戏

[通用记忆]
- mem_zzz: 用户是中文母语，代码偏好 TypeScript
```

### 6.3 问题三：插件协议值不值得引入？

**建议：不引入 AIRI 的插件协议（Eventa/Kit/manifest v2 全套），但值得引入「声明式模块注册 + 工具权限声明」的 10%。**

**为什么不引入全套**（证据对照）：

| AIRI 复杂度来源 | 星巢是否需要 | 判断 |
| --- | --- | --- |
| channel server + 认证 + `module:announce` + 重连/心跳/peer 存活 | 单进程、无外部 peer | ❌ 不需要 |
| `DeliveryConfig{broadcast/consumer-group/first/round-robin/sticky}` + k8s labels 路由 | 一个前端一个后端 | ❌ 不需要 |
| Kit 精确版本 + 预占/回滚 + injeca 子容器 + 10s stop 超时 | 无第三方插件生态 | ❌ 不需要（这些是为「不可信第三方代码」付的代价，见 README 对 setup 失败回滚、stale handle 的描述） |
| `extension.airi.json` 严格 manifest + 五区权限 | 星巢模块是自家代码 | 🟡 **只借「权限声明」形状**，不借加载器 |
| `PluginToolDefinition.activation{keywords,patterns}` | 若将来加 function calling | ✅ **值得抄**（省 tool schema token） |

**建议的最小协议（P2，约 1 天，只做「注册表 + 契约」，不做加载器）**：

```ts
// src/server/modules/types.ts（新文件）
export interface StarModule {
  id: string                        // 'media' | 'docs' | 'companion' ...
  version: string                   // '1.0.0'
  // 路由自注册：替代 index.ts 里手写 app.register(xxxRoutes)
  routes?: (app: FastifyInstance) => Promise<void> | void
  // 暴露给 AI 的工具（声明式，不改路由本身）
  tools?: Array<{
    id: string                      // 'tools.image.generate'
    title: string
    description: string
    activation?: { keywords?: string[]; patterns?: RegExp[] }  // 抄 AIRI
    inputSchema: unknown            // JSON Schema
    permissions?: Array<{ key: string; actions: ('read' | 'write' | 'invoke')[] }>
    execute: (input: unknown, ctx: StarModuleCtx) => Promise<unknown>
  }>
  // 生命周期（可选，只有需要常驻资源的模块用）
  setup?: (ctx: StarModuleCtx) => Promise<void>
  dispose?: () => Promise<void>
}
```

价值：① 工具清单可以被「记忆/陪伴」页统一展示与开关 ② 权限声明让 `independent-input` 这类高危模块默认关闭且有明确 reason（照抄 AIRI 的 `reason: Localizable` + `recoverable`） ③ 不改变现有路由写法（`routes` 是可选字段，老模块零改动）。

**风险**：`src/server/index.ts` 是核心壳（AGENTS.md 列为独占写作用域），注册顺序改动属于「单点风险」；
**做法**：先只加注册表读取（不接管注册），验证一轮再把 `app.register` 逐个迁入，且必须跑 `tsc --noEmit` + `/api/health`。

### 6.4 问题四：`computer-use-mcp` vs 星巢 `independent-input`

#### 差异对照（全部有证据）

| 维度 | AIRI `computer-use-mcp` | 星巢 `independent-input` | 谁更好 |
| --- | --- | --- | --- |
| 对外形态 | **标准 MCP server**（stdio，`mcp.json` 一行接入，任何 MCP 客户端可用） | Fastify HTTP 路由 `/api/companion/input/*` | **AIRI**（可复用性） |
| 输入注入 | 窗口绑定：全局逻辑坐标 → 解析窗口 → 转窗口局部 → `windows.from(win).click(point, {policy: FOREGROUND_PREFERRED})` | 必须带 `hwnd`，UIA / 窗口消息（`message` / `uia`），**`physical` 恒禁用** | **星巢更严格**（明确禁止动真实光标）；AIRI 靠 `FOREGROUND_PREFERRED`，❌ AUV 内部是否移动真实光标未验证 |
| 目标解析 | 候选源排序 `chrome_dom > ax > vision > raw` + `snapTo(候选中心)` + `confidence` + `SnapResolution.reason` | 只有坐标/UIA 元素；**无候选排序、无吸附、无置信度** | **AIRI** |
| 窗口保鲜 | 每次变更**重新解析窗口**，拒绝 stale / cross-window / 换进程 | 只校验 hwnd 存在（传参即用） | **AIRI** |
| 审批 | 双闸门（Host `ask/auto/full` × service `actions/all/never`）+ 不能自批 + `autoApprove` 不能降级 | 总开关 `enabled`（默认 false）+ Ctrl+Alt+Q 暂停 | AIRI 细，星巢够用 |
| 审计 | **`audit.jsonl`** + 四段记录（modelDecision/authorization/execution/businessVerification）+ `doNotReplay` | `data/independent-input/shots/*.png` + 前端「最近 30 条」 | **AIRI** |
| 截图 | 动作后自动补拍（`defaultCaptureAfter=true`）+ `staleFlags` | `capture` 动作手动触发；`observe` 一次一张 | 平 |
| 浏览器 | `browser_dom_*`（WS 桥 8765 + Chrome 扩展）+ CDP + `browser_agent_run` | 无 | AIRI（星巢暂不需要） |
| 限制自述 | 「no accessibility-tree grounding yet」「no multi-monitor policy」「safety boundary is approval and audit」 | 「UIA 对自绘窗口需截图确认」「Windows 专用」 | 各自诚实 |

**一个关键判断**：**两者在「不碰真实光标」这件事上目标一致，实现路线也一致**（都是窗口定向注入）。
星巢的 sidecar 已经做到了「hwnd 必填 + physical 禁用」，**在安全底线上比 AIRI 写得更硬**；
AIRI 强在**观测→定位→执行→验证的闭环**与**可复用接口**。

#### 可直接借鉴的 4 条（按性价比排序）

1. **⭐ 把 `/api/companion/input` 暴露成 MCP server（工作量 0.5–1 天，风险低）**
   星巢已有稳定的 HTTP 动作面 + 引擎单例，只需加一个 stdio MCP 入口（`@modelcontextprotocol/sdk` 的 `McpServer` + `registerTool` 包装现有 10 个动作），
   就能让 **Claude Code / DSH / 其它 agent 直接调用星巢的「独立输入」**——立刻获得「AI 操作电脑」能力而不改引擎。
   **必须加的保护**：① 默认只读（只暴露 `status/windows/capture`，写动作需显式环境变量开启）② 复用星巢现成的 token/`resolveInside` 校验 ③ 每动作写 `data/independent-input/audit.jsonl`。
2. **⭐ 四段式记录 + `doNotReplay`（工作量 0.5 天，风险低）**
   星巢 `runs.jsonl` 已有 `steps[]`，但**没有区分「投递成功」与「业务达成」**。加四段字段后，任何人（包括未来的自己）都不会把「点击已发送」误当「事情办成了」。
3. **窗口保鲜校验（工作量 0.5 天，风险低）**
   每次动作前 `GetWindowRect + GetWindowThreadProcessId`，与调用方给的 hwnd/矩形比对；不一致就拒绝并返回「窗口已变化，请重新 observe」。
4. **候选吸附（工作量 1–2 天，风险中）**
   星巢已有 UIA 树（sidecar 内），可先做「`click` 传 `hwnd + text/name` → 服务端用 UIA 找元素矩形 → 点其中心」，
   对齐 AIRI 的 `DesktopTargetCandidate + SnapResolution`。**不必上 vision 通道**，先把 `ax` 一档做好。

#### 明确**不建议**抄的

- `COMPUTER_USE_ALLOWED_BOUNDS` / 多显示器编排 / 全局坐标钳制：星巢走窗口定向，没有全局坐标问题。
- macOS/linux 执行器、SSH 远程 runner：星巢是 Windows 本地台。
- `browser_agent_run`（内嵌 Python agent）：引入第二套运行时 + venv，与「单包 + 低内存」冲突。

### 6.5 优先级 / 工作量 / 风险（总表）

> 工作量按「一个人、熟悉星巢、含自测」估；风险=引入故障/回归的可能性与影响面。

| 优先级 | 事项 | 工作量 | 风险 | 关键前置 / 验收 |
| --- | --- | --- | --- | --- |
| **P0** | `memories` 表 + 迁移 `dorm.memories` + 写入 6 条规则（含敏感信息拦截、每轮≤3 条限速） | **1–1.5 天** | **低**（纯新增表；迁移双写保守） | `tsc --noEmit` 0；旧 30 条窗口行为不变；`/api/companion/*` 回归 |
| **P0** | 记忆注入：`description≤60字` 索引 + top 24 + 正文按需 ≤2 条，`budgetMemories()` 预算裁剪 | **1 天** | **低–中**（改 chat 组 prompt 路径，属核心壳） | 注入后 token 估算有日志；关掉记忆开关后 prompt 与现在逐字一致（diff 验证） |
| **P0** | 手动「记住 / 忘记 / 钉住」API + Companion 页最小 UI（列表 + 删除） | **1 天** | 低 | UI 截图自检；隐私：只本机 |
| **P1** | 衰减 + 打分排序 + 月度软淘汰/压缩 | **1 天**（纯 SQL/JS，无依赖） | 低 | 造 200 条假数据跑排序单测；pinned 永不被淘汰 |
| **P1** | FTS5 检索（trigram≥3 字 + LIKE<3 字，双路合并） | **0.5–1 天** | **中**（索引体积、CJK 分词边界已实测） | 单测覆盖中英文/2 字/3 字；`PRAGMA integrity_check` |
| **P1** | `/api/companion/input` → **MCP server**（默认只读 + audit.jsonl） | **0.5–1 天** | **中**（暴露高危能力给外部 agent） | 默认只读；写动作需显式环境变量；用 Claude Code/DSH 实测一次握手 |
| **P1** | 四段式执行记录 + 窗口保鲜校验 | **1 天** | 低 | 与现有 `runs.jsonl` 字段兼容（新增字段不破坏旧读） |
| **P2** | 本地 embedding（Ollama）+ BLOB 暴力余弦 + 余弦去重合并 | **2–3 天** | **中**（模型可用性、延迟、内存） | 优先 `bge-m3`；写入走批处理；记忆 <2000 条时**不应开启**（用不上） |
| **P2** | 插件注册表最小协议（§6.3，只注册表不接管） | **1 天** | **中–高**（动 `index.ts` 注册顺序） | 先只读注册表 → 再迁 `app.register`，分两轮 |
| **P2** | UIA 候选吸附（`click` 传元素名→点中心） | **1–2 天** | 中（sidecar 协议要扩展） | sidecar 加 `find` 命令 + 契约版本号 |
| **不建议** | pgvector / 外部向量库 / duckdb / AIRI 全套插件协议 / browser_agent_run | — | — | 理由见 §6.1 / §6.3 / §6.4 |

**建议的落地顺序（一条线）**：
`P0 表+规则` → `P0 注入+预算` → `P0 手动 UI` →（跑两周真实使用，看记忆质量）→ `P1 衰减` → `P1 审计/窗口保鲜` → `P1 MCP` → `P1 FTS5` → 再决定 `P2 embedding`。

**为什么这个顺序**：记忆的**质量问题（写错了/污染了）比召回问题（找不全）更早出现**。
先用「规则抽取 + 索引注入 + 手动纠错」跑出真实语料，再决定要不要上向量——**这也是 AIRI 的选择（它上了索引，没上向量）**。

### 6.6 因果链小结（回答「为什么」）

```
星巢是单进程单机 → 不需要 channel server / peer 认证 / 分布式路由        → 不抄 §4.1 事件面
星巢无 function calling → 不能照抄 builtIn_readMemory/writeMemory       → 用服务端规则 + 索引注入替代
规模 10^2–10^4 条      → 向量库无收益                                  → 不抄 pgvector（何况 AIRI 也没用）
规则抽取误抽率 > 模型自判 → 必须补衰减/淘汰                             → 抄 AIRI 的「概念」而非「实现」
sidecar 已禁 physical  → 安全底线已达标                                → 只抄「观测→定位→执行→验证」闭环
```

---

## 附录 A：证据索引（本篇引用的仓库内路径）

**角色**
- `packages/core-character/{README.md, package.json, src/index.ts(31B), src/avatar-model.ts}` ✅
- `packages/stage-ui/src/types/character.ts`（191 行，valibot 5 实体）✅
- `packages/stage-ui/src/stores/character/{index.ts, notebook.ts, avatar-touch.ts}` ✅
- `packages/stage-ui/src/constants/emotions.ts` + `stage-ui-{live2d,mmd,spine,tachie}/src/constants/emotions.ts` ✅（存在性/体积）
- `packages/ccc/src/codec/characterCardV3.ts`（7.2 KB）🟡

**记忆**
- `packages/memory-pgvector/src/index.ts`（24 行空壳）✅
- `packages/stage-ui/src/{types/memory.ts, stores/memory.ts, database/repos/memory.repo.ts, tools/memory.ts}` ✅
- `server/apps/api/package.json`（`@electric-sql/pglite-pgvector`）✅；`server/apps/api/drizzle/0031_character_cards.sql` ✅；`0000_mean_slipstream.sql` ✅（无 vector）

**Agent**
- `packages/core-agent/README.md`（28 KB，逐节读过关键段）✅
- `packages/core-agent/src/index.ts`、`messages/context-budget.ts`(117 行)、`runtime/{recipe.ts, generation.ts}`、`contracts/*` ✅
- `packages/stage-ui/src/tools/mcp.ts`（14 KB，`builtIn_mcpListTools/CallTool` + `McpDispatchOutcome`）✅
- `packages/plugin-sdk-tamagotchi/src/tools/index.ts`（`PluginToolDefinition.activation`）✅
- `packages/server-shared/README.md`（`spark:notify/emit/command` + `context:update` 4 个剧本）✅

**插件**
- `packages/plugin-protocol/src/types/events.ts`（51 KB，事件常量/`ModulePhase`/`DeliveryConfig`/`RouteTargetExpression` 符号级）✅
- `packages/plugin-sdk/{README.md, docs/design/architecture.md, src/plugin-host/shared/manifest.ts}` ✅
- `packages/extension-protocol/src/index.ts`（111 行，权限模型）✅
- `plugins/airi-plugin-{bilibili-laplace,claude-code,game-chess,web-extension}/**` ✅
- `apps/stage-tamagotchi/src/main/services/airi/plugins/examples/{devtools-sample-plugin,hosted-kit-provider,activation-planner-*}` ✅
- `packages/better-ws/README.md`、`packages/server-runtime/README.md`、`packages/server-sdk/README.md`、`packages/server-shared/README.md` ✅

**系统集成**
- `services/computer-use-mcp/{README.md(321 行), AGENTS.md, src/config.ts, src/executors/auv.ts, src/desktop-grounding-types.ts}` ✅
- `packages/electron-screen-capture/{package.json, src/index.ts, src/main/index.ts(289 行), src/renderer.ts}` ✅
- `packages/duckdb-wasm/README.md`、`packages/drizzle-duckdb-wasm/README.md`（各 179 B，「已迁走」）✅
- `engines/stage-tamagotchi-godot/**`、`server/{README.md, apps/api/package.json}`、`integrations/*`（7 个）、`evals/*`（2 个）✅（目录级）

**星巢侧（本次只读核对，未修改）**
- `src/server/db.ts`（277 行，10 张表）✅、`src/server/gateway.ts`（无 tools 字段）✅、`src/server/routes/chat.ts`（组 prompt 处）✅
- `src/server/routes/companion.ts` L788–840（`DormMemory` / 30 条上限 / 头部去重）✅
- `src/shared/characters.ts`（`DORM_TASK_DEFS.reward.affinity`、`moodFromState`）✅
- `docs/modules/independent-input.md` ✅、`data/agent/runs.jsonl` 结构 ✅

## 附录 B：本机实测（用于 §6.1 结论，非仓库证据）

Node `v24.21.0`，`node:sqlite` → `DatabaseSync`：

```
sqlite_version = 3.53.4
FTS5 CREATE VIRTUAL TABLE ... USING fts5(a,b)      → OK
SELECT ... WHERE t MATCH 'hello'（bm25）            → 命中，bm25 = -0.000001
CREATE VIRTUAL TABLE v USING vec0(embedding float[4]) → FAIL: no such module: vec0
typeof db.loadExtension                            → function
db.function('dot', ...) 自定义函数                  → OK
FTS5 tokenize='unicode61' → MATCH '今天'            → []（中文不命中）
FTS5 tokenize='trigram'  → MATCH '记忆'             → []（2 字太短）
FTS5 tokenize='trigram'  → MATCH '记忆模' / '星巢的' → 命中
LIKE '%记忆%'                                       → 命中
```

（测试脚本 `.tmp/fts-test.cjs`、`.tmp/fts-cjk.cjs`、`.tmp/fts-cjk2.cjs`，均为临时文件，未入库。）

## 附录 C：明确标注「未验证」的项（不要当结论用）

1. **AUV daemon 内部注入是否移动真实系统光标** —— ❌ 未验证（只验证了「窗口定向 API + FOREGROUND_PREFERRED」）。
2. **托管后端是否已创建 pgvector 向量表 / 有无 embedding 消费者** —— ❌ 未验证（只逐字读了 2 个迁移，其余 31 个只看了文件名）。
3. **`packages/ccc` 的 Character Card V3 字段映射细节** —— 🟡 只确认文件与体积。
4. **`node:sqlite` 能否成功 `loadExtension` 加载 `sqlite-vec` 原生二进制** —— ❌ 未验证（只确认 `loadExtension` 是函数）。
5. **`proj-airi/duckdb-wasm` 外仓的实际能力与用途** —— ❌ 未验证（不在本仓库、不在本次范围）。
6. **AIRI 的 Ollama provider 是否支持 embedding 端点** —— 🟡 只确认 `provider-inference`/`@xsai-ext/providers` 依赖存在，未读实现。
7. **`plugin-sdk` 在 Web/Node/Electron 三种宿主的行为一致性** —— 🟡 只在 README 读到「behave the same way」，未跑测试。
