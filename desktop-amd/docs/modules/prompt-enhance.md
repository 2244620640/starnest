# 本地模型提示词增强（prompt-enhance）

> owner：prompt-lab（后端）
> 最后更新：2026-11-24（Swift-1.5 真机实测 + Ollama qwen3:8b 实测 + smoke-prompt 17/17）
> 状态：✅ 后端可用（本地模型优先，离线自动规则兜底，不 500）
> 相关文件：`src/server/services/promptEnhance.ts`、`src/server/routes/ai.ts`、`scripts/smoke-prompt.mjs`
> 前端对接方：图像页「润色提示词」按钮（qwen-ui）

本地模型为 ComfyUI 图像生成做**提示词润色 / 扩写 / 中译英 / 风格化**，并给「反推 → 润色」「参考图 → 提示词」两条链路复用。模型优先级：**本机 OpenAI 兼容端点（8000/8080）→ Ollama（11434）→ 默认 chat 厂商 → 本地规则兜底**；任何模型离线/报错都不会 500，而是返回规则扩写结果并在 `note` 里说明原因。

---

## 1. API 一览

`index.ts` 已注册：`import aiRoutes from './routes/ai.ts';` + `await app.register(aiRoutes);`（**不在本模块改 index.ts**）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/ai/ping` | 存活探测（`implemented:true` + 能力清单） |
| GET | `/api/ai/status` | 本地模型可用性探测（无副作用，内部缓存 10s） |
| POST | `/api/ai/prompt-enhance` | 提示词润色/扩写/中译英/风格化（核心接口） |
| POST | `/api/ai/prompt-refine-tags` | 整理 WD14 反推标签（纯规则，毫秒级） |
| POST | `/api/ai/prompt-from-image` | 参考图 → WD14 反推 → 整理 → 润色 |

错误约定：

- **只有参数非法返回 400**（`{ error, detail }`，中文）；
- 参考图反推时 ComfyUI/WD14 离线返回 **503**（`{ error, hint }`，hint 是中文操作指引）；
- 本地大模型离线 / 超时 / 返回非 JSON **不报错**：HTTP 200 + `source:'rule'` + `note` 说明，前端可当正常结果填入。

### 1.1 POST /api/ai/prompt-enhance

请求：

```json
{
  "prompt": "夜晚的赛博朋克少女站在雨后的霓虹街头，电影感",
  "mode": "anime",
  "providerId": "ollama",
  "model": "qwen3:8b",
  "style": "watercolor, soft colors",
  "language": "en"
}
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | ✅ | 1–4000 字，中文/英文/短句均可 |
| `mode` | `anime` \| `scene` \| `sheet` \| `general` | — | 缺省 `general`；见第 2 节模板 |
| `providerId` | string | — | 星巢厂商 id（`GET /api/providers`），也接受本地别名 `qwen27b` / `swift15` |
| `model` | string | — | 该厂商模型 id；留空自动挑（本机别名用 `/v1/models` 探测到的第一个） |
| `style` | string | — | 追加风格词（逗号分隔），会排到画风段 |
| `language` | `en` \| `zh` | — | 缺省 `en`（Danbooru 英文 tag）；`zh` 只影响模型输出语言，规则兜底仍输出英文 tag |

响应（HTTP 200）：

```json
{
  "prompt": "masterpiece, best quality, ..., 1girl, solo, ..., anime illustration",
  "negative": "worst quality, ..., nsfw, nude, explicit, child, underage, ...",
  "model": "qwen3:8b",
  "providerId": "ollama",
  "elapsedMs": 16313,
  "note": "模型把结果写在思考流里，已自动提取",
  "mode": "anime",
  "source": "model",
  "cached": false,
  "tags": ["masterpiece", "best quality", "1girl", "..."],
  "usage": { "promptTokens": 800, "completionTokens": 200, "totalTokens": 1000 }
}
```

| 字段 | 说明 |
| --- | --- |
| `prompt` / `negative` | 已规范化、去重、补质量词；`negative` 固定含安全词与质量词 |
| `model` / `providerId` | 实际使用的模型；规则兜底时 `providerId:'rule'`、`model:'starnest-heuristic'` |
| `mode` | 实际生效模式 |
| `source` | `model`（真实模型）/ `rule`（本地规则兜底）/ `cache`（命中缓存） |
| `cached` | 是否命中缓存（同 `source==='cache'`） |
| `tags` | `prompt` 的数组形式，方便前端编辑 / 二次整理 |
| `note` | 降级原因、缓存说明、安全过滤说明等；成功时可能没有 |
| `usage` | 模型返回的 token 统计（网关提供时） |

### 1.2 POST /api/ai/prompt-refine-tags

给「反推 → 润色」链路用：去重、下划线转空格、过滤不安全/水印词、按重要性排序（质量词 → 人数/主体 → 构图 → 其它）、补质量词。**纯规则、不调模型、毫秒级。**

```json
// 请求
{ "tags": ["1girl", "blue_hair", "blue hair", "nsfw", "blurry", "smile", "long_hair"], "mode": "anime" }
```

```json
// 响应
{
  "tags": ["masterpiece", "best quality", "very aesthetic", "1girl", "blue hair", "smile", "long hair"],
  "prompt": "masterpiece, best quality, very aesthetic, 1girl, blue hair, smile, long hair",
  "negative": "worst quality, ..., nsfw, ...",
  "added": ["best quality", "very aesthetic"],
  "removed": ["nsfw", "blurry"],
  "mode": "anime",
  "count": 7
}
```

- `tags` 上限 120 个；
- 丢掉的安全词/水印词/负面词（`nsfw`、`blurry`、`watermark`、`text`、`score_*` 之外的未知标记等）会出现在 `removed`；
- `mode` 决定 `negative` 里追加哪套模式负面词，缺省 `general`。

### 1.3 POST /api/ai/prompt-from-image

参考图 → ComfyUI WD14 反推 → 标签整理 → 提示词润色，一条龙（图像页后续可加「参考图 → 提示词」按钮）。

```json
// 请求
{ "ref": "/api/assets/abc123", "mode": "anime", "providerId": "swift15" }
```

- `ref` 支持：`/api/assets/:id`、`/media/...`、`/api/agent/materials/:id/file/:name`、`data:image/...;base64,...`（上限 4M 字符）；
- 可选 `model`、`style`、`language`、`tagModel`（WD14 模型名覆盖，默认 `wd-v1-4-moat-tagger-v2`）。

```json
// 响应
{
  "tags": ["masterpiece", "best quality", "1girl", "blue hair", "school uniform", "..."],
  "prompt": "masterpiece, best quality, ..., anime illustration",
  "negative": "worst quality, ..., nsfw, ...",
  "model": "swift-1.5-iq3_xxs",
  "providerId": "swift15",
  "elapsedMs": 4210,
  "tagModel": "wd-v1-4-moat-tagger-v2",
  "tagElapsedMs": 807,
  "mode": "anime",
  "source": "model",
  "cached": false,
  "note": "反推标签里已过滤：nsfw、blurry",
  "refine": { "added": ["best quality", "very aesthetic"], "removed": ["nsfw", "blurry"] }
}
```

- `tags` 是**反推标签整理后的结果**（已补质量词），`prompt` 是再润色后的最终提示词；
- ComfyUI / WD14 不在线：`503 { error: '参考图反推失败：…', hint: '请确认 ComfyUI 在线且已安装 ComfyUI-WD14-Tagger…' }`；
- `ref` 非法：`400 { error: '参考图无法读取：只支持…' }`。

### 1.4 GET /api/ai/status

给前端按钮做**离线提示**（不阻塞点击）：

```json
{
  "ok": true,
  "implemented": true,
  "ready": true,
  "mode": "local-first",
  "modes": ["anime", "scene", "sheet", "general"],
  "local": {
    "qwen27b": { "id": "qwen27b", "name": "Qwen3.8-27B · vLLM", "baseUrl": "http://127.0.0.1:8000/v1",
                 "online": true, "latencyMs": 8, "model": "Qwen3.8-27B", "models": ["Qwen3.8-27B"], "error": null },
    "swift15": { "id": "swift15", "name": "Swift-1.5 · OpenAI 兼容", "baseUrl": "http://127.0.0.1:8080/v1",
                 "online": true, "latencyMs": 6, "model": "swift-1.5-iq3_xxs", "models": ["swift-1.5-iq3_xxs"], "error": null }
  },
  "localProviders": [{ "providerId": "vllm", "name": "vLLM（本地）", "baseUrl": "http://127.0.0.1:8000/v1", "online": true, "models": [] }],
  "ollama": { "providerId": "ollama", "baseUrl": "http://127.0.0.1:11434", "online": true, "models": ["qwen3:8b"], "model": "qwen3:8b" },
  "defaultChat": { "providerId": "mock", "name": "星巢演示引擎", "kind": "mock", "model": "nest-pro", "enabled": true },
  "cache": { "size": 3, "max": 20, "ttlMs": 300000, "ruleTtlMs": 60000 },
  "checkedAt": 1795500000000
}
```

探测结果在进程内缓存 10s（同一页面连续点按钮不会反复探测）。

---

## 2. 提示词工程（模板与规则）

### 2.1 模型侧 system prompt（每条请求都带）

1. **只输出一个 JSON 对象**：`{ "prompt": "...", "negative": "...", "tags": ["..."] }`，不要 Markdown 代码块、不要解释；
2. tag 顺序固定：**质量词 → 人数/主体 → 构图镜头 → 外观 → 服装 → 动作 → 场景 → 光效 → 画风**；
3. prompt 至少 10 个、最多 40 个 tag；英文小写、单词间空格、不用下划线/括号权重；
4. 中文必须翻成常用 Danbooru tag；不编造角色名/版权名/画师名（除非用户明确写出）；
5. 正向词不出现 text / logo / watermark / signature；
6. 安全底线：禁止色情、裸露、性暗示、未成年化、真人肖像、血腥暴力；negative 必须包含给定安全词。

### 2.2 模式模板（`mode`）

| mode | 适用 | 模板强调 | 追加负向词 |
| --- | --- | --- | --- |
| `anime` | 角色插画（默认插画场景） | 人数/主体 + `solo`、构图、外观、服装、动作、`anime illustration` | `multiple views, multiple girls, distorted face, bad eyes, mutated hands, extra fingers, text, logo, artist name` |
| `scene` | 无人场景/风景 | `scenery, no humans`、时间天气、景别、光效 | `people, person, character, text, logo, watermark, gradient background` |
| `sheet` | 角色设定图 / 三视图 | 复用 `COMFY_CHAR_SHEET_PROMPT`：`character design sheet, turnaround, multiple views, front view, side view, back view, full body, standing, white background, official art style, clean lines` | 复用 `COMFY_CHAR_SHEET_NEGATIVE` + 质量词 + 安全词 |
| `general` | 通用图像 | 主体/构图/材质/场景/光效/画风 | `cropped, out of frame, text, logo, watermark` |

> 质量词/安全词直接复用 `services/comfyui.ts` 里的 `COMFY_CHAR_SHEET_PROMPT`、`COMFY_CHAR_SHEET_NEGATIVE`、`COMFY_SAFETY_NEGATIVE`，与「提示词模板」下拉框保持同一套口径，避免两处漂移。

### 2.3 负向词组成（固定顺序，去重）

```
质量负向词（worst quality…）
→ 模型返回的 negative
→ 模式专用负向词（多人物时自动去掉 multiple girls）
→ 安全词（nsfw, nude, explicit, sexual content, nipples, cleavage, child, loli, underage, photorealistic, realistic face, celebrity, real person）
```

### 2.4 安全过滤

- **输入**：中文不安全词（色情/裸露/未成年/性内容/血腥/真人化）在送模型前剔除，`note` 里记录「已过滤输入中的不安全词：…」；若输入被全部过滤，只保留模板质量词；
- **输出**：模型返回的正向 tag 再过一遍黑名单（`nsfw`、`nude`、`loli`、`child`、`gore`、`photorealistic` 等），命中的删掉并在 `note` 记录；
- **负向**：安全词固定追加，任何路径（模型/规则/缓存）都不会漏。

### 2.5 规则兜底（模型离线/失败时）

`heuristicEnhance()` 完全离线、毫秒级返回，不编造内容：

1. 150+ 条中文关键词 → Danbooru tag 词表（发型/瞳色/表情/服装/构图/姿势/场景/天气/光效/画风）；
2. 人数识别：`女孩/少女` → `1girl, solo`；`两个/双人` → `2girls, duo`；`风景/城市…` 且无人物 → `no humans, scenery`；
3. 模式模板补质量词、结构词（sheet 的 `turnaround` 等）与画风词；
4. 英文片段原样保留（中文里夹的英文 tag 不会丢）；
5. 纯中文且一个词都没命中时，保留原文 + 质量词，`note` 提示「未识别…接入本地模型后更准确」。

> 规则兜底的定位是**可用降级**，不是替代本地模型：它只覆盖常见要素，细节需要模型扩写。

---

## 3. 模型选择（本地优先）

### 3.1 优先级（严格按顺序，命中即用）

1. 请求指定的 `providerId`：
   - 星巢厂商表里的 id（启用且存在）→ 直接用，`model` 留空则取该厂商第一个 chat 模型；
   - 本地别名 `qwen27b` → `http://127.0.0.1:8000/v1`，`swift15` → `http://127.0.0.1:8080/v1`（`/v1/models` 探测在线才用，模型 id 取探测结果或 `STARNEST_QWEN_MODEL` / `STARNEST_SWIFT_MODEL`）；
2. **正在运行的本机 OpenAI 兼容端点**：厂商表里 `kind:'openai'` 且 baseUrl 含 `127.0.0.1:8000` / `127.0.0.1:8080`，探测 `/models` 在线；
3. **本地别名兜底**：厂商表没建对应行时，8000/8080 谁在线用谁；
4. **Ollama**：`kind:'ollama'` 且启用，探测 `/api/tags` 在线；模型优先选「已安装且在厂商 models 里配置过」的那个，多个时优先参数量更大的（8B 优于 0.6B，JSON 遵循度更好），显式传 `model` 则直接用；
5. **设置里的默认 chat 厂商**（`settings.defaultChatProviderId`）——可能是云端；
6. **规则兜底**（`providerId:'rule'`）。

指定了不存在的厂商 / 厂商被停用 / 本地模型未启动：**不报错**，按上面的顺序继续降级，`note` 里说明（例如「厂商「xxx」不存在」「本地模型 Qwen3.8-27B · vLLM 未启动」）。

### 3.2 地址与模型覆盖（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `STARNEST_QWEN_BASE_URL` | `http://127.0.0.1:8000/v1` | Qwen vLLM 地址 |
| `STARNEST_QWEN_MODEL` | 空（探测 `/v1/models`） | 固定模型 id |
| `STARNEST_SWIFT_BASE_URL` | `http://127.0.0.1:8080/v1` | Swift-1.5 地址 |
| `STARNEST_SWIFT_MODEL` | 空（探测） | 固定模型 id |
| `STARNEST_PROMPT_ENHANCE_TIMEOUT_MS` | 本地 60s / 云端 30s | 单次调用超时（5000–180000），超时自动降级 |

### 3.3 Ollama 特殊处理（think:false）

qwen3 这类思考模型默认会把 token 大量花在 thinking 上。**实测同一请求：**

- 默认（thinking 开）：冷启动 **156.9s**、热 **91.4s**，content 可能为空 → 只能规则兜底；
- `think:false`：**7.4s** 返回严格 JSON（走星巢服务完整链路 **16.3s**，含 system prompt 与 1400 token 上限）。

所以 Ollama 分支在服务内单独实现了非流式 `/api/chat`（带 `think:false`），不走网关 `ollamaStream`（网关目前不透传 `think`）。其它厂商仍走统一网关 `complete()`。

---

## 4. 缓存

- key：`mode | language | style | prompt`（Prompt 做小写/下划线归一化；**mode 参与 key**，换模式会重新请求）；
- 容量：内存 LRU **20 条**，命中后挪到队尾；进程重启即失效；
- TTL：模型结果 **5 分钟**；规则兜底结果 **1 分钟**（本地模型刚启动时能更快恢复用真模型）；
- 命中时返回原结果 + `source:'cache'`、`cached:true`、`elapsedMs` 为本次耗时（≈0）；
- 缓存只存在内存，不落库；`GET /api/ai/status` 的 `cache.size` 可观测。

---

## 5. 降级矩阵

| 情况 | HTTP | `source` | `providerId` / `model` | `note` 示例 |
| --- | --- | --- | --- | --- |
| 本地模型正常返回 JSON | 200 | `model` | 实际厂商 / 模型 | （可能无） |
| 模型把 JSON 包在 Markdown 代码块里 / 前后带解释 | 200 | `model` | 同上 | 自动清洗，无需提示 |
| 模型返回非 JSON 散文 | 200 | `rule` | `rule` / `starnest-heuristic` | 模型调用失败（…：模型返回的不是可解析的 JSON），已用本地规则兜底 |
| 模型只返回 thinking | 200 | `model` 或 `rule` | 同上 | 能从思考流解析则提取；否则「模型只返回了思考内容」 |
| 本地模型没启动 | 200 | `rule` | `rule` / `starnest-heuristic` | 本地模型 Qwen3.8-27B · vLLM 未启动（…）；Ollama 未启动；已用本地规则扩写 |
| 默认聊天厂商是 mock | 200 | `rule` | `rule` | 当前默认聊天厂商是演示引擎，已用本地规则扩写 |
| 指定厂商不存在/停用 | 200 | 自动降级 | 实际目标或 `rule` | 厂商「xxx」不存在 / 已停用 |
| 模型超时 | 200 | `rule` | `rule` | 模型调用失败（…：The operation was aborted due to timeout），已用本地规则兜底 |
| 输入含不安全词 | 200 | 正常 | 正常 | 已过滤输入中的不安全词：裸露 |
| 参考图 ComfyUI/WD14 离线 | **503** | — | — | `{ error:'参考图反推失败：…', hint:'请确认 ComfyUI 在线且已安装 ComfyUI-WD14-Tagger…' }` |
| `prompt` 为空/超长 | **400** | — | — | 参数不合法：需要 prompt（1–4000 字）… |

**不会出现 500**（除非代码 bug；路由兜底仍返回中文 `{ error }`）。

---

## 6. 前端对接说明（图像页 / qwen-ui）

### 6.1 「润色提示词」按钮

```ts
import { get, post } from '../lib/api.ts'; // 实际按项目 lib/api.ts 的导出

type PromptEnhanceResult = {
  prompt: string; negative: string; model: string; providerId: string;
  elapsedMs: number; note?: string; mode: 'anime'|'scene'|'sheet'|'general';
  source: 'model'|'rule'|'cache'; cached: boolean; tags: string[];
};

const run = async () => {
  if (!prompt.trim()) return toast.push('err', '先写提示词再润色');
  setBusy(true);
  try {
    const result = await post<PromptEnhanceResult>('/api/ai/prompt-enhance', {
      prompt: prompt.trim(),
      mode: modeSelect,       // 'anime' | 'scene' | 'sheet' | 'general'
    });
    setPrompt(result.prompt);                 // 覆盖或追加，建议提供「撤销」
    if (result.negative) setNegative(result.negative);
    if (result.source === 'model') toast.push('ok', `已润色（${result.model} · ${result.elapsedMs}ms）`);
    else if (result.source === 'cache') toast.push('ok', '已润色（命中缓存）');
    else toast.push('info', result.note ?? '本地模型离线，已用规则扩写');
  } catch (err) {
    toast.push('err', `润色失败：${(err as Error).message}`);
  } finally {
    setBusy(false);
  }
};
```

建议：

- 按钮旁放 `mode` 下拉（动漫角色 / 场景 / 设定图·三视图 / 通用），缺省「动漫角色」体验最好；
- 进入页面时可 `GET /api/ai/status` 一次：`ready && local.qwen27b.online` 等为 false 时，按钮 tooltip 提示「本地模型未启动，将使用规则扩写（效果有限）」——**不要禁用按钮**，规则兜底可用；
- `source==='rule'` 用 info/warn toast，不要用 error（请求是成功的）；
- 提供「撤销润色」或保留原文（结果里没有原始 prompt 字段，前端自己留一份）。

### 6.2 「反推 → 润色」链路

「反推提示词」（已在图像页，走 `/api/media/tag-image`）之后，可以把 tags 再丢给 `/api/ai/prompt-refine-tags` 拿排序 + 质量词 + negative，再调 `/api/ai/prompt-enhance`；或者直接一步 `POST /api/ai/prompt-from-image`（服务端已串好反推+整理+润色）。

### 6.3 参考图 → 提示词按钮（建议新增）

```ts
const result = await post('/api/ai/prompt-from-image', {
  ref: refImages[0].url,   // /api/assets、/media、/api/agent/materials 或 data URL
  mode: modeSelect,
});
setPrompt(result.prompt);
if (result.negative) setNegative(result.negative);
```

失败 503 时提示 `result.hint`（启动 ComfyUI / 安装 WD14 的指引）。

---

## 7. 验证结果（2026-11-24 实测）

### 7.1 `node scripts/smoke-prompt.mjs`：**17/17 通过**

自举临时 `STARNEST_ROOT` + `app.inject`，用内联假 OpenAI（SSE 流式，一个模型回代码块 JSON、一个回散文）与假 ComfyUI/WD14 覆盖：

1. `/api/ai/ping`、`/api/ai/status`（qwen27b/swift15/ollama/cache）；
2. 指定 providerId + 代码块 JSON 清洗（14 tags、200 tokens）；
3. 同 prompt+mode 命中缓存（0 再调用）；换 mode 重新调用（缓存 key 含 mode）；
4. 模型回散文 → `source:'rule'` + note + 中文词表翻译（雨后→rain/wet、霓虹→neon lights、scene→no humans/scenery）；
5. sheet 模式 → `character design sheet / turnaround / white background / white hair / red eyes`；
6. 指定不存在厂商 → 自动降级 + note；空 prompt → 400；
7. 不指定 provider → 自动选中运行中的 8000 端点；`providerId=qwen27b` 别名；`swift15` 别名（8080 被真实 Swift 占用时自动跳过）；
8. WD14 标签整理：去重（blue_hair = blue hair）、下划线转空格、质量词最前、补 `best quality/very aesthetic`、删 `nsfw/blurry/watermark`；
9. `prompt-from-image`：data URL → 反推（811ms，含 800ms 轮询间隔）→ 整理 → 模型润色；WD14 离线 → 503 + hint；非法 ref → 400；
10. **真实本地模型**（Swift-1.5 / Ollama）→ 见 7.2。

### 7.2 真实本地模型实测

| 引擎 | 地址 | 模型 | 结果 | 耗时（接口 `elapsedMs`） |
| --- | --- | --- | --- | --- |
| **Ollama（think:false）** | `http://127.0.0.1:11434` | `qwen3:8b` | ✅ 严格 JSON，`source:'model'`，质量词/人数/构图/场景/光效齐全 | **2.4s**（最新热态）/ 9.1s / 16.3s（首次完整链路） |
| **Swift-1.5（OpenAI 兼容）** | `http://127.0.0.1:8080/v1` | `swift-1.5-iq3_xxs` | ✅ 严格 JSON，`source:'model'` | **30.8s**（第二次）/ **42.9s**（第一次，含预热）；验证后该实例已停止 |
| Qwen3.8-27B vLLM | `http://127.0.0.1:8000/v1` | — | 验证期间**未启动**（8000 空闲；smoke 用假服务占位测试了优先级逻辑，`providerId:'qwen27b'` 别名可用） | — |
| Ollama 默认（thinking 开） | `http://127.0.0.1:11434` | `qwen3:8b` | ⚠️ 只出 thinking / content 可能为空，热 **91.4s**、冷 **156.9s** | 已通过服务内 `think:false` 规避 |

> 最终一次 `node scripts/smoke-prompt.mjs` 的真实模型步骤：`Ollama qwen3:8b → source:'model'，2.4s，17/17 通过`（热态；冷启动或长输出 9–16s）。
> 编写期间 8000 从未启动；8080 的 Swift-1.5 实测完成后已停止，当前复现真实模型测试可用 Ollama（在线）或重新启动 vLLM/Swift。
> ComfyUI（配置 8191）整轮未启动，`prompt-from-image` 的真实 WD14 反推未实测（用内联假 tagger 覆盖链路）。

真实 Swift 输出（节选）：

```
masterpiece, best quality, amazing quality, very aesthetic, absurdres, highres, 1girl, solo, full body,
cinematic composition, long hair, neon pink hair, cybernetic implants, glowing eyes, serious expression,
looking at viewer, cyberpunk outfit, ... anime illustration
```

### 7.3 回归

- `node scripts/smoke.mjs --clean` → **15/15 通过**（`--clean` 会多跑一步清理；不带参数时 14/14，因为清理步骤是条件执行）；
- `tsc --noEmit` 通过（本人改动期间其它 owner 的前端报错不属于本模块）。

---

## 8. 排障

| 现象 | 处理 |
| --- | --- |
| 一直返回 `source:'rule'` | `GET /api/ai/status` 看 `local.*.online` / `ollama.online`；确认 8000/8080 服务已启动、地址与 `/v1/models` 可访问 |
| 指定 `qwen27b` 但没用上 | 8000 未启动或 `/v1/models` 不通；服务会自动降级，`note` 有原因 |
| Ollama 很慢 / 只有思考 | 已默认 `think:false`；若你的 Ollama 版本不支持该字段会退回思考模式，建议升级，或改用 vLLM/Swift |
| 模型回非 JSON | 服务已做代码块/前后文/尾逗号清洗；仍失败自动规则兜底，`note` 会说明。可换指令遵循更强的模型 |
| 润色结果里出现中文 | `language:'zh'` 或用户 prompt 本来就是中文且模型翻译不完整；用 `mode` + 更明确的描述重试 |
| 提示词太长被截断 | prompt 上限 4000 字，正向输出上限 2000 字符（按整 tag 截断） |
| ComfyUI/WD14 503 | 启动 ComfyUI（设置 → 本地引擎）并安装 `ComfyUI-WD14-Tagger` + `wd-v1-4-moat-tagger-v2`（`scripts/install-comfy-wd14.ps1`） |
| 想换模型/端口 | 设置里改厂商，或设环境变量 `STARNEST_QWEN_BASE_URL` 等；在设置里新建指向本机的 OpenAI 兼容厂商也可 |

### 手动验证

```powershell
# 状态
curl.exe http://127.0.0.1:57301/api/ai/status

# 润色（自动选本地模型，离线自动规则兜底）
curl.exe -X POST http://127.0.0.1:57301/api/ai/prompt-enhance -H "Content-Type: application/json" `
  -d "{\"prompt\":\"夜晚的赛博朋克少女，雨后霓虹街头，电影感\",\"mode\":\"anime\"}"

# 指定 Swift
curl.exe -X POST http://127.0.0.1:57301/api/ai/prompt-enhance -H "Content-Type: application/json" `
  -d "{\"prompt\":\"森林里的小屋，清晨薄雾\",\"mode\":\"scene\",\"providerId\":\"swift15\"}"

# 标签整理
curl.exe -X POST http://127.0.0.1:57301/api/ai/prompt-refine-tags -H "Content-Type: application/json" `
  -d "{\"tags\":[\"1girl\",\"blue_hair\",\"nsfw\",\"smile\"]}"
```

> 本轮改动需要重启 57301 才会出现 `/api/ai/*`（旧进程里是占位实现，只注册了 `/api/ai/ping`）。

---

## 9. 已知限制 / 下一步

1. **真实 WD14 端到端未测**：验证期间 ComfyUI 未启动（配置地址 8191 离线），`prompt-from-image` 用内联假 tagger 覆盖了「反推→整理→润色」全链路；ComfyUI 起来后建议补一次真机验收。
2. **Qwen3.8-27B vLLM（8000）未实测**：只验证了别名/优先级逻辑（假服务占位）；该端点启动后用 `providerId:'qwen27b'` 或自动优先即可，无需改代码。
3. **非流式**：润色是一次性返回，前端按钮期间没有进度。可加 SSE 版本（`/api/ai/prompt-enhance/stream`）复用网关流式能力。
4. **并发去重**：同一 prompt 同时点两次会各调一次模型（缓存只在完成后生效）；可加 in-flight Promise 合并。
5. **规则词表**：约 150 条，覆盖常见二次元要素；小众设定仍建议接模型。
6. **`language:'zh'`**：目前只影响模型指令，规则兜底固定英文；若需要中文自然语言兜底可加中文模板。
7. 前端按钮（qwen-ui）与 `GET /api/ai/status` 预检文案待联调；契约见第 1 节（`note` 已可直接 toast）。

---

## 10. 变更清单

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `src/server/services/promptEnhance.ts` | 新增 | 模型选择/提示词工程/JSON 清洗/缓存/规则兜底/标签整理/参考图链路/状态探测 |
| `src/server/routes/ai.ts` | 替换占位 | 5 个 API（ping/status/enhance/refine-tags/from-image）+ zod 校验 + 中文错误 |
| `scripts/smoke-prompt.mjs` | 新增 | 17 项自举验收（假 OpenAI/假 tagger + 可选真实本地模型） |
| `docs/modules/prompt-enhance.md` | 新增 | 本文档 |

`index.ts` 注册（已存在，**无需再改**）：

```ts
import aiRoutes from './routes/ai.ts';
// …
await app.register(aiRoutes);
```

## 附：prompt-from-image 支持 materialId（2026-11-24 21:0x）
- POST /api/ai/prompt-from-image 的 ef 改为可选，新增 materialId：不传 ref 时自动从素材包（GET /api/agent/materials）取最佳参考图（materialRefImages(pack,1)），再走 WD14 反推 → 整理 → 润色。
- 校验：ref 与 materialId 必须二选一（400 中文提示）；素材包不存在 404、无可用图 422；原有 ref 路径不变。
- 实测：仅传 {materialId:'mat_…',mode:'anime'} → 200 / 3s / 33 tags；两者都不传 → 400；ref 路径回归通过；smoke-prompt 17/17。
