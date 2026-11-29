# 联网创作 Agent（browser-lab）

> owner：`src/server/services/browser/**`、`src/server/routes/agent.ts`、`scripts/agent-fixture.mjs`、`scripts/smoke-agent.mjs`、`docs/modules/agent.md`
> 最后更新：2026-11-24
> 状态：✅ 可运行。`tsc --noEmit` 0 error；`vite build` 通过；`node scripts/smoke-agent.mjs`（含真实网络、素材包/开源调研/批量/缓存/持久化）**40/40 断言通过**；角色素材包 30 张真机图 + profile.md 已作为示例保留；成果图见 `progress/agent/{agent-pipeline,batch-real,runs-persisted,materials-95,real-comfy-*}.png`。

## 1. 这个模块做什么

用户说「帮我生成游戏《少女前线》里面的 95 式角色的插画」后，后端自动完成：

```
parse 解析指令 → search 联网检索 → browse 真实浏览器打开 → extract 提取正文+参考图
→ prompt 生成 SDXL 提示词 → generate 调 ComfyUI/演示引擎出图 → verify 校验产物
```

全程通过 `POST /api/agent/illustration`（SSE）推送 `step/log/sources/references/prompt/image/done/error` 事件；本机无 ComfyUI 时自动降级为「在线 ComfyUI → OpenAI 兼容 → 内置演示引擎（`demo:true`）」，保证链路始终可演示。

此外还提供两条「自我迭代」能力：

- **角色素材包（Material Pack）**：多来源抓取官方插画/立绘/设定 → `data/browser/materials/<game>/<character>/`（manifest.json + profile.md + 图片），可被生成接口用 `materialId` 直接复用（≤6 张参考图 + 设定摘要）。
- **开源方案检索汇报**：GitHub/HuggingFace/Bing 候选 + 模型总结 → `docs/research/<topic>-YYYYMMDD.md`，并提供 `scripts/oss-report.mjs` CLI 供定时跑。

## 2. 文件地图

| 文件 | 作用 |
| --- | --- |
| `src/server/routes/agent.ts` | 全部 HTTP 契约：配置、SSE/JSON 运行、运行历史、参考图、浏览器自检 |
| `src/server/services/browser/config.ts` | `AgentConfig` 持久化（kv `agent.config`）、路径常量、`/api/agent/refs` 路径安全、24h 残留 profile 清理 |
| `src/server/services/browser/cdp.ts` | 极简 CDP 驱动：启动 Edge/Chrome、导航/等加载/求值/取标题取正文取图/截图/关闭/清理 profile |
| `src/server/services/browser/search.ts` | Bing（RSS 优先 + HTML 兜底 + `/ck/a` 解码）、百度、萌娘百科、fixture 四种检索源与排序 |
| `src/server/services/browser/wiki.ts` | HTTP 抓取降级、HTML 清洗、萌娘百科 API/存储直链、参考图下载与格式/体积校验 |
| `src/server/services/browser/prompt.ts` | 指令解析（LLM + 本地正则兜底）、正文摘录（立绘/设定段 ≤2500 字）、提示词生成、width/height/templateId 建议、安全过滤 |
| `src/server/services/browser/cache.ts` | 相同 game+character 24h 内的 sources/references 缓存（kv `agent.cache`，命中写 result.cache） |
| `src/server/services/browser/store.ts` | 运行/批次 JSONL 持久化：`data/agent/{runs,batches}.jsonl` 追加、启动加载最近 50/20、损坏行跳过、体积压缩 |
| `src/server/services/browser/batch.ts` | 批量任务内存存储 + JSONL 持久化（最近 20 个批次）、子任务状态/进度、取消、SSE 事件分发 |
| `src/server/services/browser/materials.ts` | 角色素材包：多来源搜索/抓取、Bing 图片元数据解析、图片并发下载与 sha1 去重、profile 结构化/摘要、manifest.json + profile.md |
| `src/server/services/browser/research.ts` | 开源方案检索汇报：GitHub/HuggingFace/Bing 候选 + 模型总结（默认 ollama/qwen3:8b，失败本地规则）+ docs/research Markdown |
| `scripts/oss-report.mjs` | 开源调研 CLI（`--topic --max --out --provider --model`，自动 `--use-system-ca --import tsx`） |
| `src/server/services/browser/pipeline.ts` | 7 步流水线编排、事件、超时、取消、缓存复用、图像引擎/模板选择、job/activities 落库、产物校验 |
| `scripts/agent-fixture.mjs` | 本地假 wiki（8099）+ 真 PNG 图片，离线验收用 |
| `scripts/smoke-agent.mjs` | 全自动验收：临时 `STARNEST_ROOT` + `app.inject()` + 批量/缓存/取消测试 + 真实网络 |
| `progress/agent/agent-pipeline.png` | 单角色真实网络流水线成果图（参考图 + 演示出图 + 提示词 + 7 步耗时 + 来源；已登记 `progress/README.md`） |
| `progress/agent/batch-real.png` | 批量真实网络成果图（2 个角色：参考图 + 提示词/尺寸/模板建议 + 演示出图 + 步骤耗时） |
| `progress/agent/runs-persisted.png` | 运行/批次 JSONL 持久化成果图（重启后加载、取消统计、分页/状态过滤） |
| `progress/agent/materials-95.png` | 真机素材包「少女前线 95式」缩略图墙 + 来源命中率 + profile 摘要（30 张） |
| `data/browser/materials/<game>/<character>/` | 素材包落盘：`manifest.json` + `profile.md` + 图片（示例：`少女前线/95式/`） |

只依赖已有模块：`gateway.ts(complete)`、`db.ts`、`mediaJobs.ts`、`imageAdapters.ts(generateImage)`、`comfyui.ts(interruptActiveComfyJob/normalizeComfyBaseUrl)`、`mockArt.ts(writePlaceholderImage)`、`env.ts(PATHS)`、`utils.ts`。**未改 index.ts / shared / 前端 / package.json**。

## 3. API 契约（前端按此对接）

所有错误统一 `{ error: '中文说明' }`。JSON 运行失败返回 4xx（安全拒绝、检索失败、产物校验失败都是 400，不抛 500 英文堆栈）。

### 3.1 配置

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/agent/config` | 返回持久化 `AgentConfig`；无记录时返回默认值（不写库，GET 幂等） |
| PUT | `/api/agent/config` | 部分更新，返回完整配置；非法枚举/越界返回 400 |

```ts
interface AgentConfig {
  headless: boolean;                 // false=真实窗口（默认），true=--headless=new
  searchEngine: 'bing'|'baidu'|'moegirl'|'fixture';
  maxRefs: number;                   // 1..8，默认 4
  maxPageChars: number;              // 1000..20000，默认 8000
  providerId?: string;               // 文本模型（parse/prompt），缺省/不可用时回落 mock
  model?: string;
  templateId?: string;               // 强制 ComfyUI 模板（优先级高于默认模板）
}
```

存储位置：SQLite `kv` 表，key = `agent.config`，value = JSON（与 `settings.*` 同表不同命名空间）。

### 3.2 运行

`POST /api/agent/illustration`（**SSE**，`Content-Type: text/event-stream`）

请求体（`instruction` 必填 ≤2000 字，其余覆盖本次配置）：

```json
{
  "instruction": "帮我生成游戏《少女前线》里面的 95 式角色的插画",
  "providerId": "mock",
  "model": "nest-pro",
  "templateId": "sdxl-img2img",
  "headless": true,
  "searchEngine": "bing",
  "maxRefs": 4,
  "maxPageChars": 8000
}
```

事件流（每行 `data: <json>`，15 秒一次 `: ping` 注释心跳）：

| type | payload | 时机 |
| --- | --- | --- |
| `log` | `{text, at}` | 过程说明（浏览器已打开 / 引擎选择 / 参考图失败原因等） |
| `step` | `{step: AgentStep}` | 每步 `running` / `done` / `error`，含 title/detail/startedAt/endedAt |
| `sources` | `{sources: AgentSource[]}` | 检索完成；真实网络时补到萌娘百科角色页会再发一次 |
| `references` | `{references: string[]}` | 参考图落盘后（`/api/agent/refs/<file>`） |
| `prompt` | `{prompt: AgentPromptPack}` | 提示词包生成后 |
| `image` | `{url, jobId?}` | 每张产出图 |
| `done` | `{result: AgentIllustrationResult}` | 结束（必定出现，除非客户端先断开） |
| `error` | `{message}` | 失败/安全拒绝（中文）；与 done 互斥 |

- **断开即取消**：`res.on('close')` → `AbortController.abort()` → 关闭浏览器、`interruptActiveComfyJob(jobId)`、job 标记 `canceled`（详见 §8）。
- **硬超时 120 秒**：内部 `setTimeout` 触发 abort，错误文案「整体流程超过 120 秒，已中止」。
- 前端渲染建议：收到 step 即更新进度条；`done.result.steps` 是权威结果；`image.url` 直接用作 `<img src>`。

`POST /api/agent/illustration/run`（JSON，非流式，测试/无流场景）→ `AgentIllustrationResult`；失败 400 `{error, step}`。

`AgentIllustrationResult`：

```ts
{
  id: string; instruction: string;
  parsed: { game?: string; character?: string; extra?: string } | null;
  sources: AgentSource[];
  references: string[];              // /api/agent/refs/...
  prompt: AgentPromptPack | null;
  jobId?: string;                    // media_jobs.id
  images: string[];                  // /media/images/...
  demo: boolean;                     // true=内置演示引擎出图
  steps: AgentStep[];                // 固定 7 个，顺序 parse..verify
  error?: string; startedAt: number; endedAt?: number;
}
```

`AgentPromptPack` 之上额外返回「生成参数建议」（shared 类型之外的扩展字段，前端可忽略）：
`prompt.width` / `prompt.height` / `prompt.templateId` / `prompt.suggestion`（来自模板推荐参数 + 画面方向；ComfyUI 启用时默认 `sdxl-anime` 832×1216）。

### 3.2.1 批量运行

`POST /api/agent/illustration/batch`（顺序执行，最多 5 条）

请求体：

```json
{
  "instructions": ["帮我生成…95 式角色的插画", "帮我生成…97 式角色的插画"],
  "providerId": "mock",
  "model": "nest-pro",
  "templateId": "sdxl-anime",
  "headless": true,
  "searchEngine": "bing",
  "maxRefs": 3,
  "maxPageChars": 8000
}
```

两种消费方式：

- **轮询（默认）**：立即返回 `AgentBatchSnapshot`（`status:"running"`），后台顺序执行；用 `GET /api/agent/batches/:id` 查状态。
- **SSE**：请求头 `Accept: text/event-stream`（或 `?stream=1`），逐条推送下列事件；客户端中途断开**不会中止批次**（仍可轮询）。

```ts
interface AgentBatchSnapshot {
  id: string;
  status: 'running' | 'done';
  createdAt: number; updatedAt: number;
  total: number; completed: number; failed: number;
  timeoutMs: number;                  // 10 分钟批次总超时
  options: { providerId?, model?, templateId?, headless, searchEngine, maxRefs, maxPageChars };
  items: AgentBatchItem[];
  error?: string;
}
interface AgentBatchItem {
  index: number; instruction: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  progress: number;                   // 0..1（按 7 步完成度）
  currentStep?: AgentStepId;
  steps: AgentStep[];                 // 7 步骨架
  result?: AgentIllustrationResult;   // 成功时
  error?: string;                     // 失败时（中文）
  startedAt?: number; endedAt?: number;
}
```

| 事件 | 说明 |
| --- | --- |
| `{type:'batch', batch}` | 初始快照 |
| `{type:'item', index, item}` | 子任务状态变化（running/succeeded/failed） |
| `{type:'step', index, step}` | 当前子任务的 SSE step 事件 |
| `{type:'log', index, text, at}` | 当前子任务日志 |
| `{type:'agent', index, event}` | sources/references/prompt/image 等原始事件 |
| `{type:'done', batch}` | 批次结束 |

其它接口：`GET /api/agent/batches`（最近 20 个批次）、`GET /api/agent/batches/:id`、`POST /api/agent/batches/:id/cancel`（取消）、`GET /api/agent/batches/:id/events`（订阅已有批次的 SSE）。

**取消批次**：`POST /api/agent/batches/:id/cancel` → `{ok, canceled, running, batch, note?}`。pending 子任务立即标记 `canceled`；正在跑的子任务允许完成（不中断浏览器/ComfyUI 任务）；批次会在当前子任务结束后收尾，`error` 记录「用户取消」。已结束批次再取消返回 `canceled:0`；不存在 404。

行为约定：**单个子任务失败继续执行后续**；每 7 步 detail 都保留；批次总超时 **10 分钟**，超时后中止当前子任务并把剩余子任务标记失败；子任务成功结果同时写入 `/api/agent/runs`。

### 3.2.2 运行/批次持久化

- 文件：`data/agent/runs.jsonl`、`data/agent/batches.jsonl`，每行一条 JSON（UTF-8，append 追加）。
- 启动/首次访问加载：runs 最近 **50** 条、batches 最近 **20** 个（同 id 以最后一条为准）；**损坏行（写一半/手工编辑/非对象）直接跳过**，不影响其它记录。
- 批次恢复：重启时 `status=running` 的批次会被标记为 `done` + `error:"服务重启，批次已中断"`，未完成子任务标记 `failed`；已完成的批次/取消状态原样恢复。
- 体积：runs 超过 600 行、batches 超过 300 行时自动压缩为最近 50/20 条（临时文件 + rename）。
- `/api/agent/runs` 的 status 推导：`error` → `failed`；无 `endedAt` → `running`；否则 `succeeded`。单次 `/run` 的安全拒绝/检索失败也会写入失败运行，便于历史与状态过滤。

### 3.3 运行历史 / 参考图 / 浏览器自检

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/agent/runs` | 运行历史：`?limit=1..100&offset=0..&status=succeeded\|failed\|running`，默认 limit=20；响应数组，`X-Total-Count` 头给过滤后总数（内存 + `data/agent/runs.jsonl` 最近 50 条） |
| GET | `/api/agent/runs/:id` | 单次结果；不存在 404 |
| GET | `/api/agent/refs/:file` | 参考图流式返回；仅允许 `data/browser/refs/` 下、单层、`png/jpg/jpeg/webp`；越界 400、缺失 404 |
| POST | `/api/agent/browser/test` | body `{url?, headless?}`；真实启动浏览器抓标题/正文/图片，返回 `{ok,title,url,chars,images,headless,mode,executable,preview?,ms,error?}`（失败也返回 200 + ok:false，供设置页展示原因） |
| GET | `/api/agent/ping` | 健康检查：`{ok, module, implemented:true, browser:{available,executable?}, runs}` |

### 3.4 角色素材包（Material Pack）

`POST /api/agent/materials/collect`（**JSON / SSE 双模式**，`Accept: text/event-stream` 或 `?stream=1` 走 SSE）

```json
{
  "game": "少女前线",
  "character": "95式",
  "maxImages": 30,
  "includeSettings": true,
  "sources": ["moegirl", "gfwiki", "baidu", "official", "bing-images"]
}
```

- 来源：`moegirl`（角色页 + 图片列表 storage 直链）、`gfwiki`（MediaWiki 搜索 + 页面）、`baidu`（百度百科，本机常 403→warning）、`official`（Bing 搜到的官网/角色介绍页）、`bing-images`（解析 `bing.com/images/search` 的 `murl/turl` 元数据，多组查询累计）、`fixture`（测试）、`bad-source`（模拟失败，测试 warnings）。
- 图片规则：并发 4、单图 ≤12MB、宽高 **≥400px**、png/jpg/webp、**sha1 去重**、过滤 logo/图标/二维码；落盘 `data/browser/materials/<game>/<character>/`，文件名 `img_<sha1前12>.<ext>`。
- 设定：正文提取身高/年龄/生日/服装/发色/瞳色/武器/性格/外貌/声优/所属 → 结构化 `profile` + 中文 `summary`；写 `profile.md`。
- 失败来源只记 `warnings`，不中断。
- JSON 返回 `MaterialPack`：

```ts
interface MaterialPack {
  id: string; game: string; character: string; createdAt: number;
  profile: { name; game; summary; height?; age?; hair?; eyes?; outfit?; weapon?; personality?;
             appearance?; cv?; affiliation?; fields: {label,value}[]; textChars };
  sources: AgentSource[];
  sourceStats: Array<{ id; label; status:'hit'|'warning'|'skipped'; candidateCount; imageCount; detail?; url? }>;
  images: Array<{ file; url; source; width; height; sha1; bytes; mime }>;
  warnings: string[];
  stats: { candidateCount; downloaded; usable; profileChars; sourceHit; sourceTotal; elapsedMs };
  profileMd: string;
}
```

SSE 事件（`data: <json>`，15s 心跳）：

| 事件 | 说明 |
| --- | --- |
| `{type:'step', step:{id:'search'\|'browse'\|'profile'\|'download'\|'finish', title,status,detail,startedAt,endedAt}}` | 采集步骤 |
| `{type:'log', text, at}` | 过程日志 |
| `{type:'source', source, stat}` | 单个来源命中/失败统计 |
| `{type:'image', image, index, total}` | 每张采用图片 |
| `{type:'warning', message}` | 来源/图片失败（不中断） |
| `{type:'done', material}` | 完成（含完整 MaterialPack） |
| `{type:'error', message}` | 全部来源失败等致命错误 |

其它接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/agent/materials?limit=30` | `{materials:[{id,game,character,createdAt,imageCount,usable,profileSummary,sourceCount}]}` |
| GET | `/api/agent/materials/:id` | 完整 MaterialPack；不存在 404 |
| GET | `/api/agent/materials/:id/file/:name` | 图片 / `profile.md` 文件（路径安全、只允许安全文件名与 png/jpg/jpeg/webp/md） |
| DELETE | `/api/agent/materials/:id` | 删除素材包目录；不存在 404 |

**Agent 生成接入**：`POST /api/agent/illustration` 与 `/run` 的 body 增加可选 `materialId`；命中时：
- `result.sources` 来自素材包、`references` 取素材包图片（≤6，按「清晰度 + 来源优先级」排序）；不打开浏览器/不下载；
- `result.material = {id,game,character,imageCount,profileChars}`，`search/browse/extract` 的 step detail 标注「素材包命中」；
- `prompt` 额外注入 `profile` 的服装/发色/瞳色/武器等设定摘要（≤600 字），`prompt` step detail 标「素材包设定」；
- 素材包图片 URL 形如 `/api/agent/materials/<id>/file/img_xxx.webp`，可直接给前端 `<img>`/ComfyUI 参考图。

### 3.5 开源方案检索汇报

`POST /api/agent/research`

```json
{ "topic": "text to image", "maxResults": 8, "providerId": "ollama", "model": "qwen3:8b" }
```

- 数据源：GitHub API（`/search/repositories?sort=stars`，先用完整短语搜，不足 3 条再退回普通关键词）+ HuggingFace models/datasets + Bing 检索；
- 总结：显式 `providerId/model` > 本地 ollama（优先 qwen3:8b，其次 qwen3 系列/第一个模型）> 本地规则兜底；模型返回占位文案/不足 3 条时自动补本地规则；所有外部源失败只进 `warnings`；
- 返回：

```ts
{
  topic: string;
  findings: Array<{ name; url; stars?; desc; why; applicable; license }>;
  suggestions: string[];
  risks: string[];
  path: string;             // docs/research/<topic>-YYYYMMDD.md
  provider: string; model: string;
  warnings: string[];
  candidateCount: number;
  generatedAt: number; elapsedMs: number;
}
```

- 报告落盘 `docs/research/<safe topic>-YYYYMMDD.md`（表格 findings + 建议 + 风险 + warnings）。
- CLI：`node scripts/oss-report.mjs --topic "text to image" [--max 8] [--out docs/research] [--provider ollama] [--model qwen3:8b]`，自动用 `--use-system-ca --import tsx` 重新执行，打印报告路径与 findings。

## 4. 7 步流水线实现细节

| # | step id | 标题 | 关键行为 |
| --- | --- | --- | --- |
| 1 | `parse` | 解析指令 | 先做安全拦截；`gateway.complete` 要求只输出 JSON；mock/失败用本地正则兜底（《游戏》、「里面的…角色」、「中的…的」） |
| 2 | `search` | 联网检索 | 按配置引擎检索；**来源质量过滤**：优先萌娘/维基/GFwiki/百科/官网，过滤时间线/首页/活动/攻略等非角色页；无结果抛中文错误 |
| 3 | `browse` | 打开浏览器 | 启动 Edge/Chrome（默认 headed，可 headless）；打开首选来源并等加载；失败重试 1 次后降级纯 HTTP（双重失败也会关闭已启动的会话，避免漏 profile）；moegirl 模式打开 1.5 秒后关闭（正文走 API） |
| 4 | `extract` | 提取设定与参考图 | 浏览器 DOM 取正文与 `currentSrc`（过滤 data:/svg/logo/icon/尺寸<200px）；moegirl 走 API；下载 ≤maxRefs 张到 `data/browser/refs/`；真实网络再补萌娘百科角色页；成功写入 24h 缓存 |
| 5 | `prompt` | 生成提示词 | 只把「立绘/设定/形象/服装」段落（≤2500 字）喂给模型；LLM 输出 `AgentPromptPack` + width/height/templateId 建议；mock/失败用本地规则；安全清洗并强制负向含 `nsfw, explicit` |
| 6 | `generate` | 调用绘图引擎 | 在线 ComfyUI（默认 `sdxl-anime`，显式 templateId 可覆盖）→ 可用 OpenAI 兼容 → 演示引擎；创建 media_job 并同步进度；发 `image` 事件 |
| 7 | `verify` | 校验产物 | 图片文件存在且非空 + 真实监听时 `HEAD` 200；prompt/来源非空；写 `activities(kind=agent)`（含 cacheHit/templateId/尺寸）与 media_jobs 产出 |

**素材包接入**：`materialId` 命中时 search/browse/extract 三步直接复用素材包（detail 标「素材包命中」），不启动浏览器；extract 取素材包图片（≤6、按清晰度+来源排序）与 profile 摘要；prompt 注入素材包设定（≤600 字）；verify 的 activities meta 记录 `materialId/materialImages`。素材包优先级高于 24h sources/references 缓存。

**24h 缓存**：parse 完成后按「游戏+角色」（忽略大小写/空白/书名号）查 `kv agent.cache`；命中则跳过 search/browse/extract，直接复用 sources/references（校验参考图文件仍存在），step detail 写「缓存命中」，结果带 `cache:{hit,key,savedAt}`；命中/未命中都会记 log。

每次运行新开浏览器 profile（`data/browser/profiles/run-*`），`finally` 中 `taskkill /T /F` 关闭整棵进程树并删除临时 profile。

### 4.1 真实网络一次运行的 7 步耗时（headless=true、bing、provider=mock）

来自 `progress/agent/agent-pipeline.png` 生成时的数据（2026-11-23，本机）：

| 步骤 | 耗时 |
| --- | --- |
| parse | 0–1 ms（mock 本地规则） |
| search | 397 ms（Bing RSS） |
| browse | 7271 ms（headless Edge 打开 GFwiki 时间线页） |
| extract | 4481 ms（正文 4303 字 + 萌娘百科角色页 4 张参考图下载） |
| prompt | 2 ms |
| generate | 3 ms（演示引擎 SVG） |
| verify | 0 ms |
| **总计** | **12.17 s**（另一次网络验收 6.4–27 s 波动，取决于站点响应；lead 复跑一次为 54 s） |

> 各步是顺序执行，耗时主要在网络与 Edge 启动；SSE 会实时推送每一步的 running/done。

## 5. 浏览器驱动（cdp.ts）

- 浏览器候选：`STARNEST_BROWSER_PATH` → Edge x86/x64 → Chrome；找不到返回中文错误并降级 HTTP。
- 启动参数：`--remote-debugging-port=<free>`、`--remote-allow-origins=*`、`--user-data-dir=<data/browser/profiles/run-*>`、`--no-first-run --no-default-browser-check --disable-*`；headless 追加 `--headless=new --window-size=1280,900`（可传 `windowSize` 用于整页截图），headed 追加 `--start-maximized --window-position=80,60`。
- 协议：轮询 `http://127.0.0.1:<port>/json/version` + `/json/list` 取页面 target 的 `webSocketDebuggerUrl`（最多 20s；无页面时 `PUT /json/new`）→ 原生 WebSocket 直连；`Page.enable` / `Runtime.enable`。
- API：`navigate(url)`、`waitForLoad()`（轮询 `document.readyState`；**complete 或 interactive 且正文 >200 字**即视为加载完成，避免 wiki 统计/字体请求把 readyState 卡在 interactive 导致 25s 超时）、`evaluate(expr)`（`Runtime.evaluate returnByValue`）、`getTitle()`、`getText()`（`innerText` + 清洗）、`getImages()`（`img.currentSrc`、过滤小图/图标、含 `og:image`）、`screenshot(path)`（`Page.captureScreenshot`）、`close()`。
- 失败处理：启动/导航失败重试 1 次；仍失败 → 纯 HTTP 抓取，`browse` 的 step detail 会写「浏览器启动失败，已降级…」。
- 清理：先关 WS → `taskkill /pid <pid> /T /F`（Windows）→ `waitForProcessExit` 最多 8s（未退再杀一次 + 等 4s）→ 删除 profile（25 次 × 400ms 重试）。仍删不掉时记 `profileCleanupWarning`、加入挂起队列（5s 后异步重试），并在下次浏览器启动时调用 `sweepStaleProfiles()` 清理 24 小时前的残留 profile；流水线 `finally` 会再兜底删一次并在失败时发 `log` 警告。
- 已知环境差异：在无交互桌面的自动化会话里，Windows 可能继承「隐藏窗口」启动状态，导致窗口 `visible=false`；已用 EnumWindows 验证顶层窗口标题正确、非 headless 参数，并由 `ShowWindow(SW_SHOW)` 强制可见（见 §10 验证记录）。桌面应用正常运行时窗口可见。

## 6. 搜索源与降级策略

| 引擎 | 实现 | 降级 |
| --- | --- | --- |
| `bing`（默认） | `https://www.bing.com/search?q=...&format=rss&count=15&ensearch=1` 解析 RSS（URL 干净、中文结果相关）；失败再抓 HTML（`li.b_algo`），自动解码 `/ck/a?...u=a1<base64url>` 跳转；查询依次尝试「角色 wiki」「角色 萌娘百科」「角色」 | 全部失败 → `AgentSearchError` 中文提示换源 |
| `baidu` | `https://www.baidu.com/s?wd=...` 解析 `<h3><a>`；兼容 `/link?url=` 跳转 | 验证页/解析失败 → 中文提示换源 |
| `moegirl` | **站内搜索页 HTML** `index.php?search=...&fulltext=1` 解析 `.mw-search-result-heading`（API `list=search` 对无认证客户端返回 `Unauthorized API call`）；页面正文走 `prop=extracts` API | HTML 搜索失败再试 API；页面正文 API 失败 → 直接抓 HTML |
| `fixture` | `http://127.0.0.1:8099/api/search?q=`（测试专用，可用 `STARNEST_AGENT_FIXTURE` 覆盖地址） | 连接失败 → 明确中文「请先运行 node scripts/agent-fixture.mjs」 |

排序：先做**角色页质量过滤**（`filterCharacterSources`）——按 host 给萌娘百科 +12、维基/Fandom/GFwiki +9、百科/wiki +5~6；标题/URL 命中角色名 +10、游戏名 +4；标题含「时间线/首页/活动/攻略/下载/图库/视频」或 URL 命中 category/tag/news/gallery 等且不含角色名则丢弃；全部被丢弃时兜底保留前 2 条避免流水线失败（log 会记录剔除数量）。

**真实网络补充策略**：用 bing/baidu 跑时，`extract` 会额外调 `moegirlSearch(游戏 + 角色)`，优先标题含角色名的页面（如「少女前线:95式」）→ `moegirlPage` 取正文与立绘 → 参考图优先用角色页图，来源里补入萌娘百科（会再发一次 `sources` 事件）。即使用户选 bing，最终也能拿到萌娘百科角色页。

### 6.1 萌娘百科抓取要点（已知限制）

- `action=query&list=search` 与 `prop=imageinfo` 均返回 `Unauthorized API call`；可用的是 `prop=extracts|pageimages`、`prop=images`。
- 因此图片 URL 用标准 MediaWiki 存储规则自行计算：
  `storage.moegirl.org.cn/moegirl/commons/<md5[0]>/<md5[0:2]>/<文件名：空格→下划线、URL 编码>`；
  实测 `Pic_95type_405.png`、`少女前线-95式.png`、`95与95-1.jpeg` 等立绘可直链下载。
- 页面 `images` 全量分页拉取（`imlimit=500`，最多 4 轮），过滤 logo/icon/banner/Missionselect/音频等，按「立绘 / 角色名 / 95」排序后取前 16 个候选。
- 如萌娘百科调整存储规则或风控，参考图会降级为「页面首图 + 主来源图片」；不影响主流程。

## 7. 参考图下载规则

- 只接受真实 `png/jpg/jpeg/webp`（按文件头判断）；单张 **>8KB**、**≤12MB**；`content-type` 非图片也以文件头为准。
- **URL hash 缓存**：`data/browser/refs/.cache.json` 记录 URL → `<sha1(url)前16位>.<ext>`；24h 内同 URL 直接复用已下载文件（校验文件存在且 >8KB），不再发网络请求；命中写 `DownloadedRef.cached=true` 与 `cacheHits`，pipeline 日志/step detail 记录「参考图 URL 缓存命中 N 张」。索引保留 7 天，过期条目不再复用。
- 先带来源 `Referer` 请求；401/403 时去掉 Referer 重试一次（兼容防盗链与反防盗链两类图床）。
- 落盘 `data/browser/refs/<时间>_<随机>.<ext>`；对外 URL `/api/agent/refs/<file>`（路径安全见 §3.3）。
- 传给 ComfyUI/SD 前读成 `data:<mime>;base64,...`（因为 `/api/agent/refs` 不在 `toModelImage` 支持列表里）；media_jobs 里记录的是 `/api/agent/refs` URL。
- 无参考图不阻断流程：会发日志「只接受 png/jpg/webp 且 >8KB，将仅用文本生成」。

## 8. 图像引擎选择、ComfyUI 接入与取消

选择顺序（每次生成时实时判定）：

1. **启用的 `comfyui` 厂商且 `GET {baseUrl}/system_stats` 4 秒内在线** → ComfyUI；
2. 有 `image` 模型且（有 API Key 或本地地址）的 `openai` kind 厂商 → `/images/generations`；
3. `mock` 厂商 → `writePlaceholderImage` SVG，`demo:true`；
4. 连 mock 厂商都没有 → 直接生成 SVG（`mock-direct`），`demo:true`。

**ComfyUI 模板优先级**（`pickComfyTemplateId`）：请求/配置 `templateId` > `prompt.templateId` 建议（启用 ComfyUI 时默认 **`sdxl-anime`**）> `sdxl-char-img2img`（有参考图）> `sdxl-img2img` > `sdxl-t2i`。`sdxl-anime` 是媒体模块内置的动漫竖版模板（推荐 832×1216）；需要参考图重绘时显式传 `templateId:"sdxl-char-img2img"`（会 `POST /upload/image` 并走 img2img）。
生成尺寸取 `prompt.width/height`（模板推荐参数 + 横/竖/方图方向），写入 `media_jobs.params`。

### 8.1 ComfyUI 调用方式

- 计划创建 `media_jobs`（`kind=image`、`params.agent=true`、`params.templateId?`），再调 `generateImage(req, provider, modelId, onProgress)`。
- 模板：请求/配置 `templateId` 优先；否则由 `resolveComfyTemplate` 按是否有参考图选择 `sdxl-img2img` / `sdxl-t2i`。
- 参考图：`refImages` 传 data URL，adapter 会 `POST /upload/image` 上传，img2img 模板用 `LoadImage → ImageScale → VAEEncode → KSampler(denoise 0.6)`。
- 进度：adapter 回写 `progress` 并转发日志；等待上限 180s；失败原因写回 `media_jobs.error`。
- 取消：请求对象带 `comfy:{jobId, isCanceled}`，取消时 `interruptActiveComfyJob(jobId)`（`/queue` 删除 + `/interrupt`）。

### 8.2 真机 checklist（装好 ComfyUI 后）

1. 启动 ComfyUI：`python main.py --listen 127.0.0.1 --port 8188`；浏览器打开确认能出图。
2. 「设置 → 模型与厂商」启用 ComfyUI（`kind=comfyui`，Base URL `http://127.0.0.1:8188`）。
3. 验证：`GET /api/media/comfy/status` → `online:true`；`GET /api/media/comfy/templates` 至少含 `sdxl-t2i` / `sdxl-img2img`。
4. 验证 Agent 选择 ComfyUI：`POST /api/agent/illustration/run`（body `{instruction, providerId:"mock", searchEngine:"fixture"}` 或真实网络），返回 `demo:false`、`jobId` 存在，`GET /api/media/jobs/:jobId` 的 `outputs[0].meta.engine === "comfyui"`、`templateId` 为 `sdxl-img2img`（有参考图时）。
5. 强制模板：请求里 `templateId:"sdxl-t2i"` 或 PUT `/api/agent/config` 设 `templateId`。
6. 参考图上传检查：ComfyUI 输入目录应出现 `starnest-ref-*.png`（由 adapter 上传）。
7. 慢任务：观察 SSE `log` 中 ComfyUI 进度；超时/错误会带中文提示（未启动 503、模板缺失 501、超时 504 等，来自 `imageAdapters`）。

## 9. 提示词生成与安全规则

- 模型通道：`gateway.complete(provider, model, messages, {temperature, maxTokens, signal})`，system 要求只输出 JSON：
  `{positive, negative, style, tags[], summary}`。返回后用 `finalizePromptPack` 二次清洗；positive 若中文占比过高则换本地英文标签。
- **上下文摘录**：`extractPromptExcerpt()` 按「立绘/设定/形象/外观/服装/发色/瞳色/武器/人物」段落打分，取 ≤**2500 字**喂给提示词模型（首页导航、历史原型等噪声段落会被跳过）；prompt step detail 记录摘录字数。
- **参数建议**：`suggestGenerationPlan()` 输出 `width/height/templateId`（写进 `result.prompt` 扩展字段与 `prompt` 事件）；启用 ComfyUI 时默认 `sdxl-anime` + 832×1216，显式 templateId 覆盖；横屏/头像会切换 1216×832 / 1024×1024。
- mock / 无模型 / 调用失败：本地规则生成英文 SDXL 标签（`masterpiece, best quality, 1girl, solo, full body, anime illustration, ...`），从 wiki 正文提取发色/发型/瞳色/服装/武器；不足时用「已知角色外观」小表补全（当前仅 `少女前线:95式` / `97式`，来源为公开立绘观察，接真实模型后会以资料正文为准）。
- 负向固定包含 `nsfw, explicit` + 低质量/多余手指/文字/水印/logo 等。
- 安全过滤：`nsfw|explicit|nude|porn|hentai|裸体|色情|性行为|萝莉|幼女|正太|恋童|…`（中英双语）在解析前拦截，返回友好中文拒绝（SSE `error` / JSON 400），**不创建 media_job、不打开浏览器出图**；模型返回的 positive/negative/tags 同样清洗。
- 拒绝文案：「抱歉，这个请求涉及不当内容（裸露、色情或未成年相关），我不能生成这张插画。可以换成正常的角色立绘、服装设计或场景插画…」

## 10. 验证记录（2026-11-23，本机 Windows / Node v24）

### 10.1 静态与构建

| 项目 | 结果 |
| --- | --- |
| `node node_modules/typescript/bin/tsc --noEmit` | ✅ exit 0（全仓 0 error） |
| `node node_modules/vite/bin/vite.js build` | ✅ exit 0，`✓ built in 4.55s`，`dist/web` 正常产出 |

### 10.2 自动验收 `node scripts/smoke-agent.mjs`（含真实网络）

最终结果：**40/40 通过**。覆盖：

- 配置读写/非法参数 400；`browser/test` headless 打开 fixture 页约 **1.1s**（<5s），title/chars/images(2，过滤 32px 小图标) 正确；
- fixture 全链路：parsed=少女前线/95式、sources=2、references=2（255KB PNG）、prompt 英文、negative 含 nsfw、jobId、images=1、7 步全 done、runs 历史/路径安全；`prompt.width/height/templateId` 建议字段齐全，结果带 `cache` 信息；
- **24h 缓存**：同 game+character 第二次运行 `cache.hit=true`，sources/references 完全复用，search/browse step 标记「缓存命中」；
- **批量接口**：3 条（含 1 条不当内容）→ `completed=2 / failed=1`、失败继续、子任务 7 步状态完整；空数组/超 5 条/缺字段 400；`GET batches`/`:id`/404 正确；
- **批量 SSE**：`Accept: text/event-stream` 收到 `batch/item/step/done` 事件，done.batch.items[0]=succeeded 且有图；
- 单角色 SSE：step/log/sources/references/prompt/image/done 齐全，7 个 running step；
- 安全：不当指令 SSE 出 `error`、无 image/done、media_jobs 未增加；JSON 400；
- ComfyUI 路径（mock-comfyui:8189）：默认模板 **`sdxl-anime`**、输出 **832×1216** PNG、`meta.filename` 出现在 mock `/__mock/stats.files`；显式 `templateId=sdxl-char-img2img` 时参考图 `uploads≥1`（img2img 生效）；
- 中途取消：真实 HTTP 读到 generate 后断开 → `interrupts≥1`、job=`canceled`、浏览器 profile 已清理；
- 演示降级：禁 ComfyUI + mock 无图像模型 → `demo:true` SVG 仍出图；
- 错误路径：fixture 关闭 → `400` + 明确中文「无法连接本地假 wiki…」，非 500；
- **批量取消**：3 条指令批次创建后立即取消 → `canceled=2`、items=`succeeded/canceled/canceled`，正在跑的子任务正常完成；再次取消 `canceled=0`，不存在批次 404；
- **参考图 URL hash 缓存**：同一 URL 第二次下载 `cached=true/cacheHits=1`，复用同一文件且不重复下载；
- **持久化重启**：`data/agent/{runs,batches}.jsonl` 追加写；人为写入损坏行后，新 Node 进程启动仍能加载最近 runs/batches（含已完成/已取消批次），损坏行被跳过；`/runs/:id` 恢复正常；
- **分页/状态过滤**：`limit/offset` 生效（offset 前后 id 不同）、`status=succeeded|failed` 结果纯净、非法 status/limit/offset 400、`X-Total-Count` 正确；
- **素材包（fixture 离线）**：SSE 收到 `step/source/image/warning/done`；JSON 采集写入 `manifest.json` + `profile.md`，坏来源产生 warnings；列表/详情/文件 200、路径穿越与非图片 400/404、DELETE 后 404；`materialId` 运行时 refs 全部来自 `/api/agent/materials/...`，search/extract/prompt detail 标注素材包命中；
- **素材包（真实网络）**：`少女前线/95式` ≥6 张可用图（实测 8）、profile 非空、文件可访问、警告不中断；
- **开源调研（真实网络）**：GitHub/HF/Bing + 本地规则，findings≥3（实测 6）、suggestions/risks 非空、报告落盘且 Markdown 结构完整；
- 真实网络（bing）：优化 `waitForLoad`（interactive+正文即完成）后单次 **约 8–12s**；站点响应慢时 59–94s 波动（lead 复跑一次 54s），sources=**5**（时间线/首页等已被过滤）、references=3、正文摘录 ≤2500 字、7/7 步 done；
- 清理：浏览器 profile 清空、无 running 任务、临时根目录删除（`--keep` 可保留）。

### 10.3 真实网络验收（headless=true，provider=mock，bing）

`progress/agent/agent-pipeline.png` 对应的一次运行（详见 §4.1）：

- 解析：`少女前线 / 95式 / 插画`
- 来源（单角色运行 7 个；新版来源过滤会剔除「时间线/首页」类页面，最近一次为 5 个）：
  1. `https://zh.moegirl.org.cn/%E5%B0%91%E5%A5%B3%E5%89%8D%E7%BA%BF:95%E5%BC%8F`（萌娘百科角色页）
  2. `https://zh.moegirl.tw/%E5%B0%91%E5%A5%B3%E5%89%8D%E7%BA%BF`（萌娘百科镜像）
  3. `https://baike.baidu.com/item/%E5%B0%91%E5%A5%B3%E5%89%8D%E7%BA%BF/18737026`
  4. `https://gf2.sunborngame.com/index`
  5. `https://gf-hk.sunborngame.com/main/`
  （旧记录里的 `gfwiki.org/w/时间线`、`gfwiki.org/w/首页` 现已被来源质量过滤剔除）
- 参考图：3~4 张真实图片（萌娘百科 95 式立绘 / QBZ-95 实枪图 / 漫画页 / Q 版立绘），webp 20–84KB，`/api/agent/refs/...` 均 200；
- 演示出图：`/media/images/img_*.svg`（约 4.7KB，`demo=true`）；
- positive：`masterpiece, best quality, ultra-detailed, highres, 1girl, solo, full body, anime illustration, official art style, girls frontline, 95 (girls frontline), black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs, holding a qbz-95 rifle, dynamic pose, cinematic lighting, soft lighting, character focus`
- negative：含 `nsfw, explicit, lowres, bad anatomy, bad hands, missing fingers, extra digits, blurry, jpeg artifacts, watermark, text, signature, username, logo, deformed, mutated, bad proportions`
- 成果图：`progress/agent/agent-pipeline.png`（1410×2705，687KB，由 headless Edge 打开本地 HTML 后 `Page.captureScreenshot` 截取，非手绘占位图）

### 10.3.1 lead 复跑记录

- `node scripts/smoke-agent.mjs`（含真实网络）一次复跑：**54s**、**7 个来源**（含 moegirl / gfwiki）、**3 张真实参考图**、真实英文提示词、演示出图正常。
- 同批反馈的 2 个问题已修复并复跑：① mock-comfyui 升级为真实绘制 PNG 后断言过期 → 改为「PNG 魔数 + IHDR 尺寸 + `meta.filename` 与 mock `/__mock/stats.files` 一致」；② Edge 偶发 profile 残留 → 根因是「navigate 失败时 session 尚未赋给 browser，catch 里没关会话」；已补 session 级 close + close() 等进程退出/重试/挂起队列 + 下次启动清理 24h 前 profile，最终清理检查稳定通过。

### 10.3.2 批量真实网络成果图

- 接口：`POST /api/agent/illustration/batch` → 轮询 `GET /api/agent/batches/:id`；2 条指令（95式 / 97式），provider=mock、bing、headless=true、maxRefs=2。
- 结果：batch `batch_5fdb750c4f5441d3`，**completed=2 / failed=0**，总耗时 **71.1s**（95式那次 browse 受站点响应影响 56s，97式 2.6s）；两条均 cache MISS（全新临时库），sources=5/6、references=2/2、images=1/1（demo），`prompt.templateId=sdxl-img2img`、尺寸建议 1024×1024（未启用 ComfyUI）。
- 7 步耗时（95式）：parse 3ms / search 713ms / browse 56143ms / extract 5802ms / prompt 2ms / generate 3ms / verify 0ms。
- 成果图：`progress/agent/batch-real.png`（1570×2905，465KB，headless Edge 整页截图）：每列含参考图 2 张、演示出图、positive/negative/summary、7 步耗时与真实来源 URL。

### 10.4 headed 模式手动验证

- `BrowserSession.launch({headless:false})` 打开 fixture 页面：进程命令行无 `--headless`，含 `--start-maximized --window-position=80,60`；CDP `mode:"headed"`，title=`95式 - 少女前线 - 萌娘百科（测试镜像）`，chars=436，images=2。
- 用 Win32 `EnumWindows` 枚举到该 Edge 进程的顶层窗口：`Chrome_WidgetWin_1`，标题=`95式 - 少女前线 - 萌娘百科（测试镜像） - 用户配置 1 - Microsoft Edge`；在自动化会话中初始 `visible=false`（继承隐藏启动状态），`ShowWindow(SW_SHOW)` 后 `visible=true`，随后正常关闭、profile 已删除。
- 结论：headed 路径真实可用；桌面应用正常启动时可看到窗口（本次自动化会话受隐藏窗口站限制，已通过强制显示验证）。

### 10.5 清理

- 所有自动化用例使用临时 `STARNEST_ROOT`（`.tmp/agent-smoke-*` / `.tmp/agent-artifact-*`），结束后删除；真实 `data/` 未留下参考图/任务/浏览器 profile（手动 headed 验证产生的空 `data/browser/` 已删除）。
- 测试子进程（fixture / mock-comfyui）由检查脚本启动并 `taskkill /T /F`；无遗留 Edge/8189/8099 进程。
- 真实 57301 服务**未启动/未重启/未终止**，全部测试用 `app.inject()` 或临时端口（`app.listen({port:0})`，仅取消测试用）。

### 10.7 真实 ComfyUI 真机验收（2026-11-24）

在已装真实 ComfyUI 0.46.0（CPU）+ AnythingV5 SD1.5 动漫模型（端口 8190）的环境里，跑通一次**真实浏览器 + 真实模型出图**的完整 7 步流水线：

| 项目 | 实测 |
| --- | --- |
| 指令 | 「帮我生成游戏《少女前线2：追放》里面的 95 式角色的插画」（与旧缓存 game 不同，强制走真实搜索/浏览器） |
| 文本模型 | `providerId=mock`（本地规则生成提示词，避免小模型 JSON 解析失败；图像引擎是真实的） |
| 搜索/浏览器 | 真实 bing 搜索 → 无头 Edge 打开 `zh.moegirl.tw/少女前线`（萌娘百科）；真实抓取正文 5000 字 + 2 张参考图 |
| 出图引擎 | 真实 ComfyUI（`http://127.0.0.1:8190`，AnythingV5 SD1.5），模板 `agent-fast`（img2img / 512×512 / 4 步 / denoise 0.6） |
| 结果 | `demo=false`；1 张真实图片（312,952 bytes）；7/7 步 done；来源 4 条、参考图 2 张 |
| 耗时 | **38 秒**（含真实浏览器检索/抓取 5s、ComfyUI CPU 出图约 29s；Agent 总硬超时 120s 以内） |
| 成果图 | `progress/agent/agent-real-comfy.png`（1500×1150 结果报告：7 步、来源、参考图、真实 prompt、真实出图） |
| 复现 | `POST /api/agent/illustration`（SSE）：`{instruction, providerId:"mock", model:"nest-pro", templateId:"agent-fast", headless:true, searchEngine:"bing", maxRefs:2, maxPageChars:5000}` |

补充：

- 真实出图走的是媒体模块的 `POST /api/media/image` 同一套适配器；Agent 只负责检索/参考图/提示词，然后调用 `generateImage`（模板 `agent-fast` 为真机联调专用，512×512/4 步，CPU 约 25s）。
- 同一指令第二次运行会命中 24h 缓存（跳过浏览器，总耗时约 24s）；想复现「真实浏览器」需换角色/游戏或清缓存。
- 注意：Agent 整体硬超时 **120s**，ComfyUI CPU 出图必须用「小尺寸 + 少步数」模板（如 512×512 / 4 步）才来得及；直接 768×1024/20 步 CPU 出图约 311s，不能走 Agent（走媒体 API + `params.timeoutSec`）。
- 本次测试模板 `agent-fast`、媒体任务与临时文件已清理；真实模型与 ComfyUI 8190 保留可用，成果图保留在 `progress/`。

### 10.8 真实 ComfyUI Agent 端到端（sdxl-t2i / sdxl-char-img2img，2026-11-24）

真实 ComfyUI 0.46.0（CPU）在 **8190** 端口在线，checkpoints：`AnythingV5V3_v5PrtRE.safetensors` / `animagine-xl-3.1.safetensors`。为了在 Agent 120s 硬超时内完成 CPU 出图，用**临时 `data/comfy-workflows` 同名覆盖**把内置模板改成 CPU 适配版（512×512 / 6 步 / euler），模板 id 仍是 `sdxl-t2i` 与 `sdxl-char-img2img`（未改 media 模块内置模板）：

| 模板 | 结果 | 耗时 | 7 步 | 产出 |
| --- | --- | --- | --- | --- |
| `sdxl-t2i` | HTTP 200 · `demo=false` · `templateId=sdxl-t2i` | 40.5s（generate 39.3s） | 7/7 done | `progress/agent/real-comfy-sdxl-t2i.png` |
| `sdxl-char-img2img` | HTTP 200 · `demo=false` · `templateId=sdxl-char-img2img`（第二次命中检索缓存，复用参考图 → 上传 ComfyUI 走 img2img） | 90.0s（generate 90.0s，接近 120s 上限） | 7/7 done | `progress/agent/real-comfy-sdxl-char-img2img.png` |

- 运行方式：临时 `STARNEST_ROOT` + mock 文本模型 + fixture 搜索（headless Edge），ComfyUI provider `http://127.0.0.1:8190`；真实模型出图、真实 job 落库；`media_jobs.outputs[0].meta.engine=comfyui`。
- ComfyUI 队列当时有 comfy-lab 的 SDXL CPU 任务运行；脚本先等待 `/queue` 空闲（本次 0s/42s）再提交，结果成功。
- 结论：Agent 的 ComfyUI 适配器、模板 id、img2img 参考图上传、job/产出落盘在真机上均可用；CPU 出图受 120s 硬超时限制，建议真机使用小尺寸少步数模板或 GPU。

### 10.9 Agent + 真实 SDXL 验收（2026-11-24）

在 SDXL 动漫模型 **Animagine XL 3.1**（6.46GiB，CPU ComfyUI 8190）可用后，再跑一次 Agent 全链路：

| 项目 | 实测 |
| --- | --- |
| 指令 | 「帮我生成游戏《少女前线2：追放》里面的 95 式自动步枪人形角色的插画」，解析 game=少女前线2：追放 / character=95式自动步枪人形 |
| 链路 | **真实 bing 搜索 → 无头 Edge 打开萌娘百科 → 抓正文/参考图 2 张 → 本地规则提示词 → 真实 ComfyUI SDXL 出图**（demo=false） |
| 模板 | `agent-sdxl-t2i`（512×512 / 8 步 / cfg 7，参考图仅用于提示词）；首次 2 步版另有 `agent-sdxl-fast`（img2img / 2 步） |
| 耗时 | 首次真实浏览器 + 2 步 SDXL：**48s**；改 8 步质量版（复用同角色参考图缓存）：**98s**；均在 120s 内 |
| 成果图 | `progress/agent/agent-real-sdxl.png`（1500×1560：7 步/来源/参考图/prompt/真实 SDXL 出图 + 同模型 1024²/20 步对照图） |
| 质量问题 | **Agent 硬超时固定 120s**（`AGENT_TOTAL_TIMEOUT_MS=120_000`），SDXL CPU ~13s/步，最多只能 8 步 → 画面偏抽象/质量受限；同一模型 1024×1024/20 步需 **731s**，只能走媒体 API（`progress/comfy/real-sdxl-1024.png`） |
| 建议 | 需要 agent owner 把硬超时改为可配置（例如请求参数 `timeoutMs` / 配置 `agent.timeoutMs`，默认 120s，最大 1200s+），否则 Agent + SDXL 质量无法达到可用水平；当前结论：**链路可用、质量受限** |

补充：

- 若之后再跑同样指令会命中 24h 缓存（跳过浏览器），耗时约 68–98s；跨模型切换不会清缓存。
- 本次测试模板 `agent-sdxl-fast` / `agent-sdxl-t2i`、测试媒体任务与临时文件已清理；SDXL 模型与 ComfyUI 8190 保留可用。

### 10.11 真机角色素材包：少女前线 95式（2026-11-24）

真实网络采集，保留为示例（`data/browser/materials/少女前线/95式/`）：

| 项目 | 实测 |
| --- | --- |
| 素材包 id | `mat_390b92a639a34f1e` |
| 可用图片 | **30 张**（候选 101，下载尝试 47 次；≥400px、sha1 去重） |
| 设定文本 | 17088 字 · 摘要 156 字 · 结构化字段：声优 大門香実 |
| 来源命中 | 4/5：萌娘百科 27 候选/23 采用；GFWiki 11/2；Bing 图片 63 候选/5 采用；官网命中但无图；百度百科 403 warning |
| warnings | 11 条（百度 403、图片尺寸过小、GFWiki 404 等，均不中断） |
| 耗时 | 约 7.5s（并发 4 下载） |
| 产物 | `manifest.json`、`profile.md`、30 张 `img_<sha1>.webp/png/jpg`；缩略图墙 `progress/agent/materials-95.png` |
| 图片示例 | 95式立绘、Q 版、皮肤/设定图（萌娘百科），Bing 搜到的官方/同人图 |

各来源命中率与限制（详见 §11）：萌娘百科是主力来源（27 候选 → 23 采用）；GFWiki 页面文本丰富但图片多为图标（11 候选 → 2）；百度百科 403 反爬；官网只命中活动页、无角色图；Bing 图片每页约 5–6 条，靠 4 组查询累计，部分外链因防盗链/非 ASCII URL 失败。

### 10.12 开源方案检索汇报

- API：`POST /api/agent/research {topic:"text to image", maxResults:6}` → findings=6、candidates=15、本地规则兜底（GitHub/HF/Bing 可达）；报告写入 `docs/research/`。
- CLI：`node scripts/oss-report.mjs --topic "text to image" --max 5` →
  - 报告：`docs/research/text-to-image-20261124.md`（5 findings / 3 suggestions / 3 risks）
  - provider：本地 Ollama `qwen3:0.6b`（本机未装 8b；模型返回占位文案时自动回退本地规则）
  - findings 示例：CompVis/stable-diffusion ★73597、lucidrains/DALLE2-pytorch ★11302、open-mmlab/mmagic ★7482…
- GitHub 搜索使用「完整短语」优先（如 `"text to image"`），避免 ShareX 之类高星无关仓库；不足 3 条再退回普通关键词。
- 本机 GitHub/HuggingFace 需要 `--use-system-ca`（服务启动参数已带；CLI/smoke 自动重执行）；无 token 时 GitHub 限流约 10 次/分钟，失败只记 warnings。

### 10.10 并行编辑说明

验收期间前端 `src/web/pages/Gallery.tsx` / `src/web/components/gallery/types.ts` 一度处于其它 owner 的并行编辑中（TS2322/TS1005），造成全仓 `tsc` 短暂失败；本模块文件自始至终无新增类型错误。前端 owner 修好后，最终全量 `tsc --noEmit` 与 `vite build` 均 exit 0（见 §10.1）。

## 11. 已知限制与后续建议

1. **萌娘百科 API 限制**：`list=search` / `prop=imageinfo` 无认证不可用；已用「站内搜索 HTML + md5 storage 直链」绕过。若站点改版/风控，参考图会退化；建议后续加官方 UA/申请接口权限。
2. **Bing 结果地区化**：必须 `format=rss&ensearch=1` 才稳定拿到中文相关结果；HTML 结果页会返回「少女」泛化结果。地区/人机验证变化时需调整。
3. **百度解析较脆**（验证页、跳转链接）；fixture 仅用于测试，不要用于生产配置。
4. **搜索来源排序**仍以 wiki + 关键词启发式；新版会先过滤时间线/首页/活动页，再用萌娘百科角色页补充正文/参考图（已实现）。
5. **演示提示词**：mock 无模型时用规则+小表，风格与外观可能不如真实 LLM 精准；接任意 chat 模型即可显著提升。
6. **参考图不做内容识别/去重**；URL hash 缓存索引保留 7 天（24h 内复用），旧图片不做自动 GC，可在后续加「保留最近 N 天」清理任务。
7. **持久化只保留最近 50 runs / 20 batches**（JSONL 压缩后更早记录会被删除）；批次 SSE 客户端断开后批次继续后台执行，需要结果请轮询 `GET /api/agent/batches/:id`；服务重启时 `running` 批次会被标记为中断。
8. **单张出图**（batch=1）、无多张对比；ComfyUI 默认 `sdxl-anime`（竖版 832×1216）；参考图重绘需显式 `templateId=sdxl-char-img2img`。
9. **verify 的 HEAD 校验**仅在服务真实监听时执行；`app.inject()` 测试环境改为校验本地文件存在/非空。
10. **Windows profile 删除**可能延迟几秒（进程句柄释放慢）：close() 已等进程退出并重试；极端情况下进入挂起队列（每 2.5s 重试，最长 3 分钟），下次启动 `sweepStaleProfiles()` 清理 24h 前残留；browse 重试失败时会显式关闭未登记的 session（修复过 2 个 profile 泄漏）。
11. 真实 OpenAI 兼容图像接口在本机没有可用 Key，未做真机出图验证；ComfyUI 真机 checklist 见 §8.2。
12. 真实网络耗时波动大（单角色优化后约 7s，慢时 59–94s，批量 71s；站点响应与 Edge 启动影响），流水线单条硬超时 120s、批次总超时 10 分钟；超时会明确标记失败并继续/收尾。参考图三路兜底（萌娘百科搜索→直连角色页→其它来源页），最多 14 次候选尝试，单图下载超时 12s。
13. **缓存 key 只含 game+character**（不含搜索引擎/模板），因此同一角色切换搜索源仍会复用旧来源；如需强制重新抓取可删除 kv `agent.cache` 或调用内部 `clearAgentCache()`（测试用）。
14. **JSONL 追加写**在极端并发/崩溃时可能留下半行；启动加载会跳过损坏行，但不会自动修复文件（压缩时才会丢弃坏行）。数据库/JSONL 同时写失败时只记 warn，不影响内存结果。
15. **真实 ComfyUI CPU** 出图很慢（512×512/6 步约 40–90s），必须用少步数小模板；GPU 或真机请按 §8.2 checklist 使用 `sdxl-anime`/`sdxl-char-img2img` 正常参数。
16. **素材包来源限制**：百度百科本机 403（反爬）；GFWiki 图片多为图标/技能小图；官网常只命中活动页；Bing 图片每页约 5–6 条且部分防盗链；萌娘百科是主力来源。结构化设定字段依赖页面是否有 infobox/外观段落，95式示例只稳定提取到「声优」，其余字段可能为空。
17. **素材包存储**：`data/browser/materials/` 不自动 GC；重新采集同一 game+character 会**覆盖**旧目录（保留最新）；`manifest.images` 只记录采用图，未采用原因在 `warnings`。
18. **开源调研限制**：无 GitHub token 限流 10 次/分钟；HuggingFace/GitHub 需要系统 CA；本机 Ollama 只有 qwen3:0.6b，模型总结可能返回占位文案，已自动回退本地规则；findings 的 stars/license 以 GitHub 实时数据为准，Bing 来源 license 标「需确认」。

## 12. 测试与调试命令

```powershell
# 全部自动验收（含真实网络；脚本会自调用 --import tsx）
& $node scripts/smoke-agent.mjs
# 只看离线链路（不联网）
& $node scripts/smoke-agent.mjs --no-network
# 保留临时根目录排查
& $node scripts/smoke-agent.mjs --keep

# 本地假 wiki / 假 ComfyUI（smoke 会自动拉起，也可手动）
& $node scripts/agent-fixture.mjs        # 8099
& $node scripts/mock-comfyui.mjs         # 8189

# 指定 fixture 地址（不写死 8099）
$env:STARNEST_AGENT_FIXTURE='http://127.0.0.1:8100'
```

> 不要用 `app.listen(57301)` 跑测试；临时实例请用 `app.inject()` 或端口 0。真实服务 57301 由主模块 owner 管理。

## 13. 成果图文件清单

| 文件 | 说明 |
| --- | --- |
| `progress/agent/agent-pipeline.png` | 单角色真实网络流水线成果图：7 步耗时、来源 URL、4 张参考图、演示出图、提示词包 |
| `progress/agent/batch-real.png` | 批量真实网络成果图（2 角色）：参考图 + positive/negative/summary + 尺寸/模板建议 + 演示出图 + 7 步耗时 + 来源 URL |
| `progress/agent/runs-persisted.png` | 运行/批次 JSONL 持久化：文件行数、重启后加载、取消统计、分页/状态过滤 |
| `progress/agent/materials-95.png` | 真机素材包「少女前线 95式」：缩略图墙（30 张）+ 来源命中率 + profile 摘要 |
| `docs/research/<topic>-YYYYMMDD.md` | 开源方案检索汇报（API/CLI 生成；示例 `docs/research/text-to-image-20261124.md`） |
| `progress/agent/real-comfy-sdxl-t2i.png` | 真实 ComfyUI（8190）Agent 文生图产出（sdxl-t2i · CPU 适配 512×512/6 步） |
| `progress/agent/real-comfy-sdxl-char-img2img.png` | 真实 ComfyUI Agent 参考图重绘产出（sdxl-char-img2img · CPU 适配） |
| `data/agent/{runs,batches}.jsonl` | 运行/批次持久化（最新 50/20 条，损坏行跳过；追加写） |
| `progress/` 其它文件 | 其它模块所有，未改动；本模块进度图统一放 `progress/agent/`，不再写 `docs/screenshots/` |

## 附：生成前本地模型润色提示词（2026-11-24 20:5x）
- 请求体可选 \enhance: true\（单次 \/api/agent/illustration\、\/illustration/run\ 与批量 \/illustration/batch\ 均支持）；流水线在 prompt 步骤后调用 \services/promptEnhance.ts\ 的 \enhancePrompt({prompt, mode:'anime'})\ 改写正向词（负向保留），模型离线自动规则兜底，失败不中断。
- 前端：批量创作弹窗新增「提示词润色」勾选（默认关闭），选中后随批次提交 \enhance:true\；建议先在「本地引擎」启动 Qwen 27B / Swift-1.5 效果最佳。
- 回归：\smoke-agent --no-network\ **37/37** 通过（默认 false 不影响既有流程）。

### 附 2：批量弹窗「角色素材包」选择（2026-11-24 20:5x）
- 批量创作弹窗新增「角色素材包（可选）」下拉：从 \GET /api/agent/materials\ 拉列表，显示「游戏 / 角色（可用张数）」（如 95式 30 张）；选中后随批次提交 \materialId\，生成时参考素材包设定与图片，角色一致性更好。
- 数据链路：\AgentBatchOptions/Request.materialId\ → Chat \createAgentBatch\ → 后端 batch body（已有 \materialId\ 校验与 pipeline 支持）。
- 验证：tsc 0、build 975.81KB、verify-ui chat 1/1；CDP 打开批量弹窗确认「角色素材包」「95式」「提示词润色」均可见。

### 附 3：素材包生成时自动反推提示词（2026-11-24 21:1x）
- 当请求同时带 \materialId\ 与 \enhance:true\ 时，pipeline 在 prompt 步骤：取素材包最佳参考图（\materialRefImages(pack,1)\）→ \promptFromImage({ref,mode:'anime'})\（WD14 反推+整理+本地润色）→ 与 LLM 原提示词按顺序去重合并（≤90 tag），并记录日志「素材包参考图反推提示词：N tags」；成功后不再重复调用 enhancePrompt。
- 失败（ComfyUI/WD14 离线等）只记日志并沿用原提示词，不中断生成。
- 测试状态：合并链路已实现并通过 tsc；\smoke-agent --no-network\ **37/37** 回归通过（默认请求不含 materialId/enhance，不触发该分支）；真实「素材包+enhance」端到端需浏览器与素材包，尚未实跑，待补。

### 附 4：Agent 生成角色设定图/三视图（2026-11-24 21:2x）
- 请求体可选 \sheet: true\（单次与批量均支持）：prompt 步骤追加 \character design sheet, turnaround, multiple views, front/side/back view, full body, white background, clean lines\，计划尺寸强制横版 **1216×832**，若已导入 \sdxl-char-sheet-charturn\ 模板则自动切换（t2i 四视图），未安装则保留默认模板（提示词仍追加结构词）。\
- 前端：批量创作弹窗新增「角色设定图（三视图）」勾选，随批次提交 \sheet:true\。
- 实测：fixture + 95式素材包 + \sheet:true\ → **200 / 21s / plan 1216×832 / charturn 模板 / 出图 1 张**；首次遇 ComfyUI \Errno 22\，引擎重启后通过。\smoke-agent --no-network\ 37/37（首次浏览器 fixture 超时为偶发，重跑通过）。
