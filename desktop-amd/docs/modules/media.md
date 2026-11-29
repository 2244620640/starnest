# 图像工作室 + 视频工作室（media 模块）

> owner：media 模块（写作用域见 `AGENTS.md` 第 4 节）
> 最后更新：2026-11-23
> 状态：✅ 可运行（`tsc --noEmit` 本模块无错误、`vite build` 通过、适配器 56 项 + 路由 30 项自测通过）

## 1. 这个模块做什么

| 页面 | 路由 | 能做 | 后端入口 |
| --- | --- | --- | --- |
| 图像工作室 | `#/image` | 文生图 / 参考图重绘（img2img）/ 批量 / 固定种子 / 历史任务 / 画廊 / 下载 / 用作参考图 | `POST /api/media/image` |
| 视频工作室 | `#/video` | 文生视频表单 / 参考图 / 画幅 / 时长 / 任务队列轮询 / 进度 / 取消 / 删除 | `POST /api/media/video` |

设计原则：

- **默认离线可用**：内置「星巢演示引擎」（`provider.kind === 'mock'`）永远可用，产出 SVG 占位图 / 动画预览，界面明确标注「演示模式」，不伪装成真实模型输出。
- **按 `provider.kind` 分派**：路由只负责建任务、更新状态、落库；具体引擎调用在 `services/imageAdapters.ts`。
- **图像接口同步/异步双模式**：默认同步返回跑完的 `MediaJob`；带 `"async": true` 时立即返回任务（前端轮询进度），ComfyUI / SD WebUI 这类慢任务推荐异步。
- **视频目前只有演示引擎**：其他 kind 返回带中文说明 + 接入建议的错误（HTTP 501 语义的错误对象写在 `job.error` 里；同步模式视频接口仍返回 `MediaJob`）。

## 2. 文件地图

| 文件 | 作用 |
| --- | --- |
| `src/server/routes/media.ts` | 路由：任务 CRUD、`POST /api/media/image`、`POST /api/media/video`、cancel、gallery、engines；负责 `queued → running → succeeded/failed` 与进程内进度回写 |
| `src/server/services/imageAdapters.ts` | **适配器总入口**：`generateImage()` / `generateVideo()` 按 kind 分派；mock / OpenAI 兼容 / SD WebUI / ComfyUI 实现；`MediaEngineError`；产出落盘到 `PATHS.images / PATHS.videos` |
| `src/server/services/comfyui.ts` | ComfyUI 客户端：模板加载、`{{...}}` 占位符替换、`/prompt` 提交、`/history/{id}` 轮询（180s 超时）、`/view` 下载、`/upload/image` 上传参考图、`pingComfy` |
| `src/web/pages/Image.tsx` | 图像工作室页面 |
| `src/web/pages/Video.tsx` | 视频工作室页面 |
| `src/web/styles/media.css` | 两页专属样式（两栏布局、参考图、缩略图、任务行、队列、响应式）；复用 `styles/app.css` 的通用类 |
| `src/server/services/mediaJobs.ts`（只读依赖） | 任务表读写：`createJob / updateJob / addOutput / getJob / listJobs / gallery / deleteJob` |
| `src/server/services/mockArt.ts`（只读依赖） | SVG 占位美术生成 |
| `src/server/services/assets.ts`（只读依赖） | `toModelImage()`：把 `/api/assets/:id`、`/media/...`、data URL 统一转成 data URL，供 SD img2img / ComfyUI 上传使用 |

产出文件位置与 URL：

```
data/media/images/<uid>.png|jpg|webp|svg   →  /media/images/<file>
data/media/videos/<uid>.svg                →  /media/videos/<file>
```

`/media/` 已由 `src/server/index.ts` 用 `@fastify/static` 托管到 `PATHS.media`（静态缓存 7 天）。

## 3. 支持哪些引擎、怎么配

在「设置 → 模型与厂商」里配置厂商（`provider.kind` 决定用哪个适配器；模型需要带 `image` / `video` capability 才会出现在 `ModelPicker`）。

### 3.1 演示引擎（mock）——默认可用

- kind：`mock`，`baseUrl` 任意（内置预设是 `mock://local`）。
- 图像：`writePlaceholderImage()` 生成 SVG（支持 batch 1–4），`output.meta.demo = true`。
- 视频：生成**动画 SVG**（`mime: image/svg+xml`，`kind: 'video'`），前端用 `<img>` 播放并标注「演示模式：SVG 动画预览」（`writePlaceholderImage(..., 'video')`，SMIL 动画；核心 `mockArt.ts` 已修复过 `<animate>` 嵌套位置错误）。
- 用途：验证「提交 → 队列 → 历史 → 画廊 → 删除」全链路，不联网、不要密钥。

### 3.2 OpenAI 兼容图像接口（openai kind）

- 请求：`POST {baseUrl}/images/generations`，body `{ model, prompt, n, size: "宽x高" }`。
- 兼容两种返回：`data[].b64_json`（解码后落盘）与 `data[].url`（下载后落盘）；同时兼容部分网关的 `images[].url`（如 SiliconFlow）。
- 负向提示词：以非标准字段 `negative_prompt` 发送；**OpenAI 官方域名（api.openai.com）会自动跳过该字段**，避免 400。
- 超时：单次 180s；下游图片下载 60s。
- 想接 DALL·E / GPT Image / Kolors / 万相 / 豆包 Seedream，只要厂商提供 OpenAI 兼容的 `/images/generations` 就能用。
- `size` 直接按前端宽高拼 `WxH`；若厂商有固定尺寸白名单（如 DALL·E 3 只接受 1024x1024 / 1792x1024 / 1024x1792），需要在设置里选对应宽高，否则厂商会报错（错误原文会进 `job.error`）。

### 3.3 Stable Diffusion WebUI（sdwebui kind）

- 需要 A1111 / Forge **以 `--api` 启动**，例如：
  ```
  webui-user.bat 里设置：set COMMANDLINE_ARGS=--api --listen
  ```
  默认地址 `http://127.0.0.1:7860`。
- 文生图：`POST /sdapi/v1/txt2img`，参数 `prompt / negative_prompt / width / height / steps / cfg_scale / seed / batch_size / n_iter=1`。
- 图生图：任务带 `refImages` 时自动改走 `POST /sdapi/v1/img2img`，`init_images: [base64]`，`denoising_strength` 取请求里的 `strength`（默认 0.6）。
- 返回的 `images[]` 是 base64，适配器按文件头识别 png/jpg/webp 后落盘。
- 超时 300s；连不上时错误文案会提示「请在启动参数里加 `--api`」。

### 3.4 ComfyUI（comfyui kind）

1. 在 ComfyUI 里调好工作流。
2. 用 **「导出 (API)」** 保存 JSON（不是界面上的「导出工作流」）。
3. 放到 **`data/comfy-workflow.json`**。
4. 把要注入的参数改成占位符（整串精确匹配时数字会还原成 number，避免 ComfyUI 的 INT 输入报类型错误）：

| 占位符 | 含义 | 类型 |
| --- | --- | --- |
| `{{PROMPT}}` | 正向提示词 | string |
| `{{NEGATIVE}}` | 负向提示词 | string |
| `{{SEED}}` | 种子 | number |
| `{{WIDTH}}` / `{{HEIGHT}}` | 宽 / 高 | number |
| `{{STEPS}}` | 步数 | number |
| `{{CFG}}` | CFG | number |
| `{{BATCH}}` | 批量 | number |
| `{{IMAGE}}` | 已上传参考图的文件名（图生图工作流用） | string |

5. 示例模板（直接复制到 `data/comfy-workflow.json`，把 `ckpt_name` 改成你本机模型文件名）：

```json
{
  "3": {"class_type": "KSampler", "inputs": {"seed": "{{SEED}}", "steps": "{{STEPS}}", "cfg": "{{CFG}}", "sampler_name": "euler", "scheduler": "normal", "denoise": 1, "model": ["4", 0], "positive": ["6", 0], "negative": ["7", 0], "latent_image": ["5", 0]}},
  "4": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "sd_xl_base_1.0.safetensors"}},
  "5": {"class_type": "EmptyLatentImage", "inputs": {"width": "{{WIDTH}}", "height": "{{HEIGHT}}", "batch_size": "{{BATCH}}"}},
  "6": {"class_type": "CLIPTextEncode", "inputs": {"text": "{{PROMPT}}", "clip": ["4", 1]}},
  "7": {"class_type": "CLIPTextEncode", "inputs": {"text": "{{NEGATIVE}}", "clip": ["4", 1]}},
  "8": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0], "vae": ["4", 2]}},
  "9": {"class_type": "SaveImage", "inputs": {"filename_prefix": "starnest", "images": ["8", 0]}}
}
```

6. 图生图：在模板里加 `LoadImage` + `VAEEncode`，把 KSampler 的 `latent_image` 改成 VAEEncode 的输出：

```json
{
  "10": {"class_type": "LoadImage", "inputs": {"image": "{{IMAGE}}"}},
  "11": {"class_type": "VAEEncode", "inputs": {"pixels": ["10", 0], "vae": ["4", 2]}}
}
```

流程：`POST /prompt`（提交）→ 轮询 `GET /history/{prompt_id}`（1s 一次，总超时 **180s**，期间回写估算进度）→ `GET /view?filename=...` 下载到 `data/media/images`。有参考图时先 `POST /upload/image` 上传并得到文件名替换 `{{IMAGE}}`。

模板缺失 / 不是 API 格式 / JSON 坏了：同步调用会返回 **HTTP 501**，body 形如 `{ error, hint, example, job }`，`example` 就是上面这份示例；同时数据库里会留一条 `failed` 任务（便于在历史里看到失败原因）。

### 3.5 其他 kind

| kind | 行为 |
| --- | --- |
| `gemini` | 501 中文说明：图像走 generateContent 原生接口，未接入；附官方文档链接 |
| `anthropic` | 501：没有图像 / 视频生成接口 |
| `ollama` | 501：只提供文本生成 |
| `blender` | 501：请到「建模」工作室 |
| 其它 | 501：提示改用 OpenAI 兼容接口 / SD WebUI / ComfyUI |

视频：除 `mock` 外全部返回 501 + 中文说明（ComfyUI 提示视频工作流接入路线，OpenAI 兼容厂商提示异步任务 API，并附厂商文档链接）。同步 `POST /api/media/video` 仍返回 `MediaJob`（失败原因在 `job.error`），不破坏前端队列模型。

## 4. API 一览

### 4.1 任务

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/media/jobs?kind=image\|video\|mesh&limit=60` | 任务列表（按创建时间倒序，limit 上限 200） |
| GET | `/api/media/jobs/:id` | 单个任务（前端轮询用） |
| POST | `/api/media/jobs/:id/cancel` | 取消排队/运行中的任务，返回 `{ ok, job }`；已结束的任务只回 `ok`，不改状态 |
| DELETE | `/api/media/jobs/:id` | 删除任务 + 产出文件，返回 `{ ok, removed }`。只删除 `data/media/{images,videos,renders}/<单层文件>`，路径经 `resolveInside` 校验，越界文件跳过 |
| GET | `/api/media/gallery` | 成功任务的全部产出（含 `jobId / kind / prompt / providerId / model`） |

### 4.2 生成

`POST /api/media/image`

```jsonc
{
  "providerId": "p_xxx",        // 省略时用 settings.defaultImageProviderId
  "model": "gpt-image-1",       // 省略时取该厂商第一个 image 模型
  "prompt": "…",                // 必填，非空
  "negative": "…",
  "width": 1024, "height": 1024,   // 256–2048
  "steps": 28,                    // 1–150
  "cfg": 7,                       // 0–30
  "seed": 123456,                 // 省略则各引擎自行随机
  "batch": 1,                     // 1–4（mock/OpenAI/SD 支持；ComfyUI 由 {{BATCH}} 决定）
  "refImages": ["/api/assets/a_xxx"],  // 参考图，来自 uploadFiles('/api/assets', files)
  "strength": 0.6,                // SD img2img 降噪强度
  "async": true                   // 可选：true 立即返回任务，前端轮询 /api/media/jobs/:id
}
```

返回：

- 默认（同步）：`MediaJob`（`status` 已终态，`progress: 1`）。
- `async: true`：`MediaJob`（`status` 为 `queued/running`），失败原因后续写进 `job.error`。
- 厂商/引擎配置类错误（`MediaEngineError.httpStatus >= 500`，如 ComfyUI 模板缺失）：HTTP 501 + `{ error, hint?, example?, job }`（job 为 `failed` 任务）。
- 参数不合法 400、厂商不存在 404。

`POST /api/media/video`

```jsonc
{
  "providerId": "p_xxx",
  "model": "nest-motion",
  "prompt": "…",
  "negative": "…",
  "duration": 4,                 // 0.5–20 秒
  "aspect": "16:9",              // 16:9 | 9:16 | 1:1
  "imageUrl": "/api/assets/a_xxx", // 可选参考图，同时写入 refImages
  "fps": 24,
  "async": true
}
```

**始终返回 `MediaJob`**（200）；失败原因在 `job.error`。演示引擎产出 `kind: 'video'`、`mime: 'image/svg+xml'`、`meta.demo = true`。

### 4.3 引擎信息

`GET /api/media/engines` → `{ engines, providers, comfyui: { workflowPath, configured, placeholders, example }, comfyuiVideo: { workflowPath, configured, supported: false } }`

前端用它在选中 ComfyUI 时提示「工作流模板已就绪 / 未配置」；排障时也可以直接看这个接口。

## 5. 前端结构

### Image.tsx

- 布局：`page` → `media-split`（左栏生成参数，右栏结果舞台 + 历史任务 + 画廊；1180px 以下自动单列）。
- 左栏：
  - 提示词（`Ctrl/Cmd + Enter` 生成）、负向提示词；
  - `ModelPicker capability="image"`（默认值取 `settings.defaultImageProviderId/Model`，没有则取第一个 image 模型）；
  - 引擎提示 callout（mock / comfyui 配置状态来自 `/api/media/engines`）；
  - 尺寸快捷按钮 + 宽/高数字输入（256–2048）；步数 / CFG / 批量（1–4）/ 种子；
  - 参考图：`uploadFiles('/api/assets', files)` → `attachment.url` → 提交时作为 `refImages`；最多 3 张，可单张移除 / 清空；
  - 生成按钮（loading 时显示「生成中…」）。
- 右栏：
  - 结果舞台：`stage` 内 `<img>`（png/jpg/webp/svg 都支持）；多张时上方缩略图切换；生成中显示 `skeleton` + `Progress`（轮询 `GET /api/media/jobs/:id`，1.2s 一次）；失败显示 `chip err` 风格错误块 + 重试；
  - 操作条：「保存到本地」（`<a download>`）、「用作参考图」（把产出 URL 塞回 `refImages`）、「再用一次」、「取消」（运行中）；
  - 历史任务：`job-row` 卡片（缩略图、状态 chip、相对时间、耗时、演示标记、错误两行截断、重试 / 删除 / 取消）；点击切换舞台；
  - 画廊：`gallery` + `tile` 网格，点击后 `GET /api/media/jobs/:jobId` 打开原任务。
- 演示模式：产出 `meta.demo === true` 或 URL 以 `.svg` 结尾时，舞台/列表/画廊都会显示「演示模式」标记。

### Video.tsx

- 左栏：提示词（`Ctrl/Cmd + Enter`）、`ModelPicker capability="video"`、时长（2/3/4/6/8/10 秒）、画幅 `Segmented`（16:9 / 9:16 / 1:1）、可选参考图、生成按钮。
- 右栏：
  - 预览舞台：运行中 `skeleton` + `Progress`；SVG 产出用 `<img>`（动画会播放），真实视频走 `<video controls>`；失败显示错误块 + 重试；
  - 任务队列：**提交后每 2 秒 `GET /api/media/jobs?kind=video`**，直到任务进入 `succeeded/failed/canceled`；每行显示进度条、画幅/时长/相对时间、状态 chip，支持取消 / 重试 / 删除；
  - 「保存到本地」下载产出。
- 演示模式：`mime` 含 `svg` 时 chip 标注「演示模式：SVG 动画预览」，并在下方注明「不是真实的视频编码文件」。

### media.css 里新增的类

`media-split` / `media-col` / `media-form` / `media-prompt` / `media-params(-3)` / `media-quick-row` / `media-hint-line` / `media-callout` / `media-refs` / `media-ref` / `media-ref-remove` / `media-thumbs` / `media-thumb` / `media-stage-head` / `media-stage-body` / `media-stage-media` / `media-stage-meta` / `media-stage-actions` / `media-skeleton-stage` / `media-progress-box` / `media-error` / `media-demo-note` / `media-jobs` / `media-job*` / `media-scroll(-tall)` / `media-gallery` / `media-queue` / `media-queue-status`。

## 6. 已知限制

1. **视频只有演示引擎**：其他厂商返回 501 中文说明；真正的异步视频 API 尚未接入。
2. **ComfyUI 视频未接入**：`data/comfy-video-workflow.json` 路径已在 `/api/media/engines` 预留（`comfyuiVideo.supported: false`），但没有适配器。
3. **取消是「逻辑取消」**：`cancel` 只改数据库状态，正在跑的 HTTP 请求 / ComfyUI 队列不会立刻中断；适配器跑完后会检测到 `canceled` 并丢弃结果、清理刚下载的文件（ComfyUI 侧仍会把图跑完）。
4. **异步模式出错不会返回 501**：`async: true` 时引擎配置错误只能从 `job.error` 看到；需要结构化提示（`hint/example`）时用同步模式或 `GET /api/media/engines`。
5. **进度是估算值**：ComfyUI 用轮询次数线性估算 0.3→0.9，SD / OpenAI 只上报阶段进度；真实采样进度需要 ComfyUI WebSocket。
6. **OpenAI 官方的 `size`/`n`/负向词限制**：适配器不做尺寸白名单映射，厂商拒绝时会把原始错误写进 `job.error`。
7. **SD WebUI 一次只处理一张参考图**：img2img 用 `refImages[0]`；多张参考图只用于提示（其它引擎同理）。
8. **删除任务时的极端竞态**：删除一个正在跑的任务后，适配器仍会写产出文件；路由检测到任务已不存在会清理刚写的文件，但进程崩溃等极端情况可能留下孤儿文件（可手动清 `data/media/images`）。
9. **`data/comfy-workflow.json` 是全局唯一模板**：不同厂商实例共用同一份；多模板需求要扩展 `comfyui.ts`（例如按 model id 选模板）。
10. **演示视频 SVG 的历史遗留**：`mockArt.ts` 早期版本把 `<animate>` 插在 `<circle .../>` 起始标签里，生成的动画 SVG 是非法 XML（图像页是非动画模式所以正常，视频页 `<img>` 显示裂图）。核心 owner 已修复 `mockArt.ts`；但**修复前生成的旧产出文件仍是坏的**，重新生成一条视频任务，或按同样思路覆盖 `data/media/videos/*.svg` 即可（本次交付已清理过一轮）。

## 7. 下一步（按优先级）

1. **厂商异步视频 API 接入（最优先）**。推荐在 `imageAdapters.ts` 里扩展 `generateVideo` 分派，新增一个 `videoAdapters.ts` 也可以。统一模式：
   - 提交：调用厂商「创建任务」接口，拿到 `taskId`；
   - 落库：把 `taskId` 写进 `job.params.vendorTaskId`（重启后可恢复轮询）；
   - 轮询：`GET` 任务状态，映射进度到 `job.progress`；成功后再下载成品 URL（**很多厂商返回的是带签名的临时 URL，必须转存到 `data/media/videos`**）；
   - 取消：`POST /api/media/jobs/:id/cancel` 时若 `job.params.vendorTaskId` 存在，调用厂商取消接口。
   - 已查过的接入点：
     - 通义万相文生视频：https://help.aliyun.com/zh/model-studio/text-to-video-api-reference
     - 火山方舟 Seedance：https://www.volcengine.com/docs/82379/1520757
     - 也可支持 Luma / Runway / 可灵等（同样「提交 → 轮询 → 下载」模式）。
2. **ComfyUI 视频工作流**：支持 `data/comfy-video-workflow.json`，占位符沿用图像那套并扩展 `{{FRAMES}}` / `{{FPS}}`；产出节点常见为 `VHS_VideoCombine` / `SaveAnimatedWEBP`，仍用 `/view` 下载，mime 按扩展名映射 `video/mp4` / `video/webm`，前端 `<video controls>` 直接可用。
3. **真实进度**：ComfyUI 改用 WebSocket `/ws?clientId=` 的 `progress` 消息；SD WebUI 用 `/sdapi/v1/progress`。
4. **取消改为真正中断**：给适配器传入 `AbortSignal`，route 在 cancel 时 abort（目前 `route → adapter` 没有传 signal）。
5. **上传参考图的复用**：目前参考图每次生成都重新上传到 ComfyUI；可按文件 hash 缓存文件名。
6. **画廊筛选/批量管理**：按 provider / 关键词搜索、批量删除、收藏。
7. **图像编辑**：补齐 SD WebUI 的 inpaint / ComfyUI 的 mask 流程（前端需要画布涂抹）。
8. **视频真实播放**：接入后把 `kind: 'video'` + `mime: video/mp4` 的 `<video>` 分支配上封面帧（ComfyUI 可先出首帧图）。

## 8. 验证方式

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'

# 类型检查（忽略其它 owner 正在改的文件的报错）
& $node node_modules/typescript/bin/tsc --noEmit

# 前端构建
& $node node_modules/vite/bin/vite.js build

# 本模块自测（本次交付用临时脚本跑过，按规范已从 .tmp 清理；需要时按下面思路重建）
# 1) 适配器层：起一个本地 node:http 假服务模拟 OpenAI / SD WebUI / ComfyUI，逐条断言
#    产出 URL / 落盘 / meta、SD img2img 参数、ComfyUI 模板缺失 501、占位符类型、视频 SVG 合法性（本次 56 项全过）
# 2) 路由层：Fastify inject() 进程内发请求（不监听端口、不动 57301 上的服务），
#    验证同步/异步出图、cancel、DELETE 清理产出文件、ComfyUI 501 映射（本次 30 项全过）

# curl 验证 mock 出图（服务已启动时）
curl -s -X POST http://127.0.0.1:57301/api/media/image -H "Content-Type: application/json" -d "{\"providerId\":\"mock\",\"prompt\":\"测试\",\"width\":768,\"height\":768}"
# 取返回的 outputs[0].url，再访问 http://127.0.0.1:57301<url> 应为 200
```

## 9. 接手 5 分钟清单

1. 读本文件第 2、3、4 节，知道「哪个引擎在哪、怎么配」。
2. `GET /api/media/engines` 看当前环境支持哪些引擎、ComfyUI 模板是否就绪。
3. 跑 `tsc --noEmit` + `vite build`；本模块文件不应新增报错。
4. 打开 `#/image`：左侧默认「星巢演示引擎」，点「生成图像」应看到 1 张 SVG + 历史/画廊各一条记录。
5. 打开 `#/video`：提交后任务队列每 2 秒刷新，产出动画 SVG 并标注「演示模式：SVG 动画预览」。
6. 要接新引擎：只改 `services/imageAdapters.ts` 的 `switch` + 一个 `async function`（统一签名 `(req, provider, modelId, onProgress?) => Promise<AdapterOutput[]>`），路由不用动；需要新路由能力时再改 `routes/media.ts` 并更新本文件。

## 10. ComfyUI 前端接入（2026-11-23）

> 范围：图像 / 视频页把本地 ComfyUI 工作流真正接到 UI 上（引擎状态、模板选择、工作流 JSON 编辑、生成透传、按 mime 渲染）。
> 本轮只新增一个前端文件：`src/web/components/ComfyPanel.tsx`；同时改 `pages/Image.tsx`、`pages/Video.tsx`、`styles/media.css`。后端接口未改。

### 10.1 文件与职责

| 文件 | 新增/改动 | 职责 |
| --- | --- | --- |
| `src/web/components/ComfyPanel.tsx` | **新增** | `useComfyStudio(kind)` 状态 hook；`ComfyEngineBar` 引擎条；`ComfyOfflineNotice` 离线折叠条；`ComfyWorkflowModal` 工作流 JSON 编辑器 |
| `src/web/pages/Image.tsx` | 改 | 参数面板顶部引擎条、模板选择、`templateId` 透传、结果元信息（耗时/模板/seed）、历史/画廊「本地」chip、工作流弹窗 |
| `src/web/pages/Video.tsx` | 改 | 同上 + 按 mime 分支渲染、参考图首帧提示、视频队列「本地」chip |
| `src/web/styles/media.css` | 改 | `comfy-*` 样式：信息条、折叠离线条、两栏编辑器；只用主题变量，无新颜色 / 渐变 / 发光 |

### 10.2 数据流与接口

```ts
GET    /api/media/comfy/status            → { online, baseUrl, version, devices[], checkpoints[], templateCount, error }
GET    /api/media/comfy/templates         → { templates: [{ id, name, kind, description, builtIn, placeholders[], hasImageInput, nodeCount }] }
GET    /api/media/comfy/templates/:id     → 上面字段 + workflow（API 格式 JSON）
PUT    /api/media/comfy/templates/:id     body { name, kind, description?, workflow }
DELETE /api/media/comfy/templates/:id     （内置模板后端 400；覆盖内置的 id 删除后恢复内置版）
```

- 状态请求 8 秒超时；失败（含 404）不抛页面错误，降级为离线态，参数区照常可用。后端的 `error` 会原样展示在折叠条里。
- 模板列表按当前页面 `kind` 过滤后进入下拉；工作流弹窗展示全部模板（当前 kind 排前面）。
- 模板选择存 `localStorage`：`starnest.comfy.template.image` / `starnest.comfy.template.video`；首项是「自动选择模板」（不传 `templateId`，由后端按 kind/参考图选默认模板）。
- 生成时只在该厂商 `providerKind === 'comfyui'` 时附加 `templateId`；重试沿用 `job.params.templateId`。
- 参考图：图像页继续传 `refImages`（ComfyUI 模板含 `{{IMAGE}}` 时走 img2img）；视频页传 `imageUrl`，后端上传后作为首帧注入。

### 10.3 UI 结构

1. **本地引擎信息条（参数面板第一行）**：`ComfyUI` chip（在线 `.chip.ok` / 离线 `.chip.err`）+ 显卡名 + 「显存 21.3 / 32 GB」（自由 / 总量）+ `ckpt N`（tooltip 列出可用 checkpoint）+ 模板 `.select` + 「刷新」图标按钮 + 「工作流 JSON」ghost 按钮。左栏 368px 放不下时自动换行，不截断控件。
2. **离线折叠条**：默认只占一行（`ComfyUI 离线 · 参数区仍可用` + 「启动指引」按钮），避免把提示词/生成按钮推出首屏；展开后显示后端中文错误、`python main.py --listen 127.0.0.1 --port 8188`、AMD 三条路线（ZLUDA / ROCm / DirectML）与「重新检测」。
3. **工作流 JSON 弹窗**：左列模板列表（名称/kind/内置或自定义/说明/占位符/节点数），右侧只读预览 `<pre class="terminal-out">`；「编辑 JSON」切换成 textarea；支持「保存修改」（自定义模板 PUT 同 id）、「另存为自定义模板」（id + 名称输入后 PUT）、「删除自定义模板」（二次确认后 DELETE）；内置模板不可改删，只能另存覆盖。错误块同时展示后端 `error` 与 `hint`。
4. **生成结果**：图像舞台 meta 追加「耗时 / 模板 / seed」（seed 只在任务参数里有时显示）；历史任务、结果舞台、画廊都给 ComfyUI 产出加「本地」chip。
5. **视频渲染分支**（`isVideoFile()`：mime `video/*` 或扩展名 mp4/webm/mov/m4v/mkv/ogv）：

| 产出 | 渲染 |
| --- | --- |
| `video/mp4`、`video/webm` 等 | `<video controls playsInline preload="metadata">` |
| `image/gif`、`image/webp` | `<img>`（浏览器原生播放动图） |
| `image/svg+xml`（演示引擎） | `<img>` + 「演示模式 · SVG 动画预览」chip |
| 其它图片 mime | `<img>` |

### 10.4 验证记录（2026-11-23）

- `node_modules/typescript/bin/tsc --noEmit`：全仓 0 error（本轮最终复跑；编辑过程中其它 owner 的并行文件报错已消失）。
- `node_modules/vite/bin/vite.js build`：成功（`dist/web` 产物已由 57301 直接托管）。
- `node scripts/verify-ui.mjs --only=image` / `--only=video`：均通过（CDP 读 DOM，无截图）。
- 接口连通性：`GET /api/media/comfy/status` 返回 JSON（本机无 ComfyUI：`online:false`，`error` 为「ComfyUI 未启动…」中文提示）；`templates` 返回 4 个内置模板；`templates/:id` 返回 API 格式 workflow。
- 真实后端联调（CDP 脚本，临时脚本已删）：离线折叠条默认折叠、展开含 8188/AMD 三路线；弹窗真实模板列表与 workflow 预览；「另存为自定义模板」PUT 成功 → 详情切「自定义」→「删除自定义模板」DELETE 成功，`data/comfy-workflows/` 已清理。
- 在线态 UI（用 CDP Fetch 拦截伪造在线响应，未启动任何 mock 服务）：在线 chip、显卡/显存、模板下拉、`templateId` 传到 `POST /api/media/image|video`、mp4→`<video>`、gif→`<img>`、svg 演示→`<img>`+chip 全部通过。
- 旧配色扫描：`rg -n "67c7ff|103, ?199|backdrop-filter|linear-gradient" src/web/pages/Image.tsx src/web/pages/Video.tsx src/web/styles/media.css` → 0 命中。

### 10.5 已知限制

1. **本机没有运行 ComfyUI**：只能验证离线态与 UI 交互；真实出图/出片、真实显卡名与显存数字要等 AMD R9700 32G 上装好 ComfyUI（8188）后再验收。
2. 离线态下模板下拉仍可浏览/选择（方便先挑模板），真正生成时会由后端返回「ComfyUI 未启动」错误并展示在任务里。
3. 异步生成失败时后端只把 `message` 写进 `job.error`，独立的 `hint` 只在同步模式 / 模板 CRUD 错误里出现；编辑器与离线条已展示 hint，生成失败块展示完整 `job.error`。
4. 用户留空种子时后端不回填具体 seed，结果 meta 不显示 seed（只有参数里带 seed 才显示）。
5. 引擎状态不自动轮询，进入页面探测一次，之后手动「刷新」；ComfyUI 启动后需点刷新才会切在线态。
6. 内置模板不可直接改/删：保存会生成同 id 覆盖文件（列表 `builtIn:false`），删除覆盖文件后恢复内置版。
7. 没有 GPU / 未装 ComfyUI 时只能展示离线态，无法验证 `<video>` 真实解码；mp4/webm 分支目前用 CDP 伪造响应验证 DOM。
8. 「另存为」需要先选中一个已有模板（后端始终提供 4 个内置模板，实际可用）；从零粘贴工作流的独立导入入口暂未做。

## 11. 创作画廊（Gallery，2026-11-23）

> 范围：`/gallery` 页面从占位替换为可用的「创作画廊」——集中浏览图像/视频/渲染产出，筛选、搜索、预览、复制参数、复用与批量清理。
> 本轮只新增前端文件：`src/web/pages/Gallery.tsx`（替换占位）、`src/web/components/gallery/*`（5 个文件）、`src/web/styles/gallery.css`。**后端、Image/Video 页、media.css、index.ts、package.json 均未改。**

### 11.1 文件与职责

| 文件 | 职责 |
| --- | --- |
| `src/web/pages/Gallery.tsx` | 页面壳：两路数据拉取与合并、筛选/搜索/视图状态、选择集合、预览导航（←/→）、重试、批量删除确认、空态/加载/错误态 |
| `src/web/components/gallery/types.ts` | 共享类型（`GalleryItem/GalleryProvider/GalleryEntry/GalleryFilters`）与纯函数（`previewModeOf`、`seedOf`、`templateIdOf`、`outputParams`、`paramsJson`、`providerKindLabel`、`safeFileName`） |
| `src/web/components/gallery/GalleryToolbar.tsx` | 工具栏：关键词搜索、类型 Segmented（全部/图像/视频/渲染）、厂商下拉、引擎下拉、网格/列表切换、统计 chip、全选/清空/删除所选/刷新 |
| `src/web/components/gallery/GalleryGrid.tsx` | 网格视图（一个产出一个卡片、勾选框、悬浮快捷操作、徽章）+ 网格/列表骨架屏 |
| `src/web/components/gallery/GalleryList.tsx` | 列表视图（提示词 + 类型/引擎/本地/演示 chip + 模型/尺寸/seed + 四个快捷操作） |
| `src/web/components/gallery/GalleryMedia.tsx` | 按 mime 分支渲染：`video/*` → `<video>`、SVG（演示动画）→ `<img>`、其它 → 降级占位 |
| `src/web/components/gallery/GalleryPreview.tsx` | 大图预览弹窗：媒体 + 提示词/负向词/元信息/关键参数/参数 JSON，每项可复制；保存到本地、用作参考图、重试、删除；上一张/下一张 |
| `src/web/styles/gallery.css` | 画廊样式，**全部使用 app.css 主题变量 / color-mix，无硬编码颜色**，浅色/深色主题自动跟随 |

### 11.2 数据来源与合并策略

- `GET /api/media/gallery`：**产出级**清单（每条 = 一个 `MediaOutput` + `jobId/kind/prompt/providerId/model`），用作网格/列表的条目来源。
- `GET /api/media/jobs?limit=200`：**任务级**数据（`params`、`refImages`、`negative`、状态），用于补齐 seed / 步数 / 尺寸 / 画幅 / templateId 等参数，以及「重试此任务」。
- `GET /api/providers`：厂商列表（只读，不含密钥），用于厂商下拉与厂商名映射；`providerKind` 用于引擎下拉与「本地」chip。
- 合并键：`jobId`。条目 key = `${jobId}:${outputId}`，同一任务多张产出（batch>1）会展开成多个卡片；删除任务时按 jobId 去重。
- 任务不在最近 200 条列表里时，打开预览/点重试会按需 `GET /api/media/jobs/:id` 拉详情（失败 toast 并降级显示产出自带字段）。

### 11.3 功能与交互

1. **筛选**：类型（图像/视频/渲染=mesh，`Segmented`）+ 厂商（providerId）+ 引擎（providerKind）+ 关键词（提示词/模型/厂商/引擎名，前端即时过滤，无需请求）。
2. **网格 / 列表**：网格 = 4:3 封面 + 提示词两行 + 引擎/模型；列表 = 一行一条，展示类型/引擎/本地/演示 chip、模型、尺寸、seed。
3. **大图预览**：点卡片打开弹窗；`←` / `→` 键或「上一张/下一张」在**当前筛选结果**内循环；媒体按 mime 分支（视频 `<video controls>`、SVG 演示 `<img>`、其它降级图标 + 下载）。
4. **可复制字段**：提示词、负向提示词、模型、任务 ID、seed、templateId、尺寸、参数 JSON、产出 URL（下载按钮直接 `<a download>`）。复制走 `ui.tsx` 的 `copyText`（含 execCommand 兜底），成功/失败都有 toast。
5. **「用作参考图」**：仅图像类产出显示；点击后把产出 URL 写入剪贴板并 `navigate('/image?ref=<encoded>')`。**注意：当前 `Image.tsx` 尚未消费 `?ref=` 参数（本轮不允许改它），所以落地页不会自动填充参考图，靠剪贴板兜底，提示文案已说明。**
6. **「重试此任务」**：按 `job.kind` 复用同一套参数调 `POST /api/media/image|video`（`async: true` 立即返回任务）：图像传 `width/height/steps/cfg/seed/batch/refImages/strength/templateId`，视频传 `duration/aspect/fps/imageUrl/templateId`；渲染（mesh）任务提示去「建模」页重试。
7. **批量选择删除**：卡片勾选框 / 「全选当前筛选」→「删除所选（N）」→ 确认弹窗（任务数 + 产出数）→ 逐任务 `DELETE /api/media/jobs/:id`（`Promise.allSettled` 汇总成功/失败）→ 清空已删选择并刷新两路数据；产出文件由后端一并清理。
8. **空态 / 加载态 / 错误态**：首次加载显示骨架网格/列表；画廊为空显示「去图像/视频工作室」；筛选无结果显示「清除筛选」；接口失败显示错误 + 重试按钮。
9. **深色模式**：所有颜色来自 `--surface/--line/--text/--accent/--shadow` 等 token 与 `color-mix`，`[data-theme='midnight']` 自动生效（CDP 实测 body `rgb(247,246,244)` → `rgb(20,20,19)`、卡片 `rgb(255,255,255)` → `rgb(28,28,26)`）。

### 11.4 验证记录（2026-11-23）

- `tsc --noEmit`：**全仓 0 error**（含本模块 6 个新文件）。
- `vite build`：成功（`dist/web` 由 57301 直接托管，新页面即时可用）。
- CDP DOM 自查（脚本临时的，已删除）：9 张卡片渲染、工具栏存在、统计「共 9 图像 5 视频 3 渲染 1」；类型筛选=视频 → 3 张且全部为视频；关键词「极光」→ 1 张；列表视图 → 9 行 / 0 卡片；预览弹窗打开且含提示词 / 参数 JSON / 元信息 / 6 个复制按钮 / 4 个动作按钮；点「复制」→ toast「提示词 已复制」；深色 token 生效。
- 批量删除实测（CDP，真实后端）：勾选 2 张 → 统计条「已选 2」→ 确认弹窗「将删除 2 个任务及其 2 个产出」→ 确认后卡片 9→7、gallery 接口 9→7、toast「已删除 2 个任务，产出文件已同步清理」、选择被清空；随后清理本轮演示任务，最终画廊保留其它模块的 3 条产出。
- 静态扫描：`Gallery.tsx / components/gallery/* / gallery.css` 中无 `#hex`、`rgb()/rgba()`、`hsl()` 硬编码颜色（颜色 100% 走 token 与 color-mix）。
- 截图：`progress/pages/gallery.png`（网格 + 工具栏）、`progress/pages/gallery-preview.png`（大图预览弹窗，含复制按钮与参数）、`progress/pages/gallery-prompts.png`（提示词库）。

### 11.5 已知限制 / 下一步

1. **`/image?ref=` 未消费**：需要图像页 owner 在 `Image.tsx` 里读取 `params.get('ref')` 并预填参考图（本轮写作用域不含 Image.tsx）。在此之前「用作参考图」= 复制链接 + 跳转。
2. **画廊只含成功产出**（`GET /api/media/gallery` 只列 succeeded 任务）；失败/进行中任务请在图像/视频页的历史与队列里看。若需要「包含失败任务」的画廊视图，需要后端 gallery 增加 `status` 参数。
3. **分页/懒加载未做**：gallery 接口最多 120 条、jobs 最多 200 条；数据量大后建议后端支持 cursor 与前端虚拟列表。
4. **渲染（mesh）任务不能在此重试**：需要建模页的后端参数与脚本，已用 toast 引导。
5. **批量删除是逐任务请求**：几十个任务时会有 N 次 DELETE；后端若加批量删除接口可优化。
6. **预览参数区字段依赖任务 params**：旧任务若没记录 seed/templateId，对应复制按钮置灰。

### 11.6 提示词库（2026-11-23，第二轮增量）

> 画廊第二轮：把好用的提示词收藏起来复用。只新增 `src/web/components/gallery/PromptLibrary.tsx`，并改 `pages/Gallery.tsx`、`styles/gallery.css`；**无后端改动**。

- 存储：`localStorage` 键 `starnest.gallery.prompts`，结构 `{ id, text, createdAt }[]`；读写复用 `lib/api.ts` 的 `loadLocal/saveLocal`，**不上传服务器**。
- 入口：工具栏「提示词库」按钮（带收藏数）；预览弹窗提示词区「收藏」按钮；深链 `#/gallery?prompts=1` 直接打开（同页 hash 变化也会打开，页面内有 `useEffect` 监听 params）。
- 功能：收藏新提示词（trim + 去重 + `Ctrl+Enter`）、搜索已收藏提示词、复制、去生成（复制并 `navigate('/image?prompt=...')`）、单条删除、二次确认清空、空态与无匹配提示。
- 验证（2026-11-23）：
  - `tsc --noEmit` 0 error；`vite build` 成功。
  - CDP 自查 0 issue：深链打开提示词库；预置 3 条渲染；新增后 4 条且 localStorage 同步为 4；搜索「霓虹」→ 1 条；复制 toast「提示词 已复制」；删除后 3 条；**整页 reload 后仍为 3 条（持久化通过）**。
- 截图：`progress/pages/gallery-prompts.png`。
- 已知限制：`/image?prompt=` 同样未被图像页消费（写作用域不含 Image.tsx），实际靠复制粘贴；提示词库只存在本机浏览器（换浏览器/清缓存会丢）；暂不支持导入导出与标签分类（下一步建议：JSON 导入导出 + 按引擎/类型打标签）。

### 11.7 提示词库导入 / 导出（2026-11-23，第三轮增量）

> 小增量：提示词可导出为 JSON 备份、也可从 JSON 导入；仍只改 `PromptLibrary.tsx`、`Gallery.tsx`，无后端改动。

- 导出：`导出 JSON` 生成 `{ app:'starnest', kind:'gallery-prompts', version:1, exportedAt, prompts:[...] }`，文件名 `starnest-prompts-YYYY-MM-DD.json`，走 `Blob + <a download>`，不经过服务器。
- 导入：`导入 JSON` 文件选择（`.json`/`application/json`），兼容「裸数组」与「`{ prompts: [...] }`」两种格式；逐条 `trim`、忽略空文本、按已存在文本去重，合并后写回 `localStorage` 并 toast 报告新增数量。
- 验证（CDP，临时脚本已删）：预置 3 条 → 面板显示导入/导出按钮与文件输入；用 `DataTransfer` 模拟选择一份含 2 条有效 + 1 条重复 + 1 条空的 JSON → 面板与 `localStorage` 均变为 5 条、toast「已导入 2 条提示词」；点导出 → toast「已导出 5 条提示词」。
- 截图：`progress/pages/gallery-prompts.png` 已更新（含导入/导出按钮与 5 条收藏）。

## 12. ComfyUI 前端接入 · 第二轮（2026-11-24）

> 写作用域：`pages/{Image,Video}.tsx`、`components/ComfyPanel.tsx`、`styles/media.css`、`docs/modules/media.md`；**无后端改动**。
> 目标：把后端已提供的模板 `tags/recommended` 与 `status.queue` 接到引擎条；图像页消费画廊深链；保证视频 mime 分支与首屏 CTA。

### 12.1 本轮改动

| 文件 | 改动 |
| --- | --- |
| `components/ComfyPanel.tsx` | 扩展类型 `ComfyQueueStatus / ComfyRecommendedParams / ComfyTemplateRecommendation / ComfyRecommendedInfo / ComfyRecommendation`；`useComfyStudio` 返回 `queue / recommendedInfo / recommendation`；`ComfyEngineBar` 重构为「状态行 + 控制行 + 选中模板行」；导出 `describeRecommended()` |
| `pages/Image.tsx` | 深链 `?ref= / ?job= / ?prompt=`；「套用推荐」填宽/高/步数/CFG/批量；CFG 改用 `clampFloat`（不再被截断 6.5→6）；步数/CFG/批量/种子合并为四联行压缩高度 |
| `pages/Video.tsx` | 帧率改为可编辑 state（提交/重试使用）；「套用推荐」把尺寸映射画幅、时长取最近预设、帧率直接填；时长选项增加 5 秒 |
| `styles/media.css` | 面板密度（form gap 8 / padding 12 / 提示词 76px）；`.media-params-4`；`.media-engine-hint` 单行省略；`.comfy-bar-row / comfy-queue / comfy-tags / comfy-tag / comfy-reco-*`；仍只用 `var(--token)` |
| `docs/modules/media.md` | 本节 |

### 12.2 数据源（后端已提供，前端只读）

```ts
GET /api/media/comfy/status → {
  queue: { running, pending, total, items: [{ promptId, number, state:'running'|'pending', nodeCount }] },
  recommended: { detectedVramGb: number|null, tier, profile: { vramGb, label, image, anime, flux, video, note }, tiers[] }
}
GET /api/media/comfy/templates → templates[].tags: string[]；templates[].recommended: { vramGb?, params?, note? } | null
```

- 引擎条第一行：`ComfyUI` chip + 显卡 + 显存 + `ckpt N` + `队列 running/pending`（tooltip 列前 8 条明细；有运行/等待任务时用 accent 色）。
- 「套用推荐」优先级：**当前模板 `recommended.params` > `status.recommended.profile[kind]`**；无显卡时用 8GB 保守档并在按钮 title 标注（`保守档 8GB（未检测到显卡）`）。
- 选中模板行：占位符数量 + 是否支持参考图 + 前 3 个 tags（完整 tags 在 title）+ 模板推荐短摘要（如 `推荐 832×1216 · 28 步`）；无模板时该行不渲染。

### 12.3 一键套用与深链

- **Image 套用**：width/height（256–2048）、steps（1–150）、cfg（0–30，保留小数）、batch（1–4）；toast 汇总实际填入值。
- **Video 套用**：width/height → 画幅（>1.2→16:9，<0.83→9:16，其余 1:1）、duration → 最近预设（新增 5 秒）、fps（1–60，改为可编辑并随提交下发）；由于 `POST /api/media/video` 的 zod schema 不收 steps/cfg 顶层字段，视频页不映射这两项（steps 由模板占位符默认值控制）。
- **图像深链**：`#/image?ref=<url>&job=<id>&prompt=...`
  - `ref`：转成 `Attachment`（支持 `/media/...`、`/api/assets/...`、http(s)）；去重后最多 3 张，toast「已从画廊填入参考图」；
  - `job`：`GET /api/media/jobs/:id` 后直接放到结果舞台，失败 toast；
  - `prompt`：填入提示词输入框（画廊提示词库「去生成」用）；
  - 同一参数串只消费一次（`useRef` 防 StrictMode 双执行）；URL 不清空，刷新/返回会重新应用。

### 12.4 验证记录（2026-11-24）

- `tsc --noEmit`：本轮改动文件 0 error；最终全仓复跑时 `src/server/services/house/engine.ts` 有其它 owner 并行编辑报错（`autoActivity` 缺失，与本模块无关，未改动）。
- `vite build`：成功（`dist/web` 由 57301 直接托管）。
- `node scripts/verify-ui.mjs --only=image` → ✓（dom=741、card=4）；`--only=video` → ✓（dom=796、card=3）。
- CDP 自查（真实后端 + 临时脚本已删，**全部通过**）：
  - 图像深链：`?ref=` 预填 1 张、`?prompt=` 填词、`?job=` 打开历史任务（舞台 alt 命中任务提示词），三条 toast 正常；
  - 模板 tags=3 条 + 「推荐 832×1216 · 28 步」；点「套用推荐」后宽 832 / 高 1216 / 步数 28 / CFG 6.5；
  - 视频：mp4→`<video controls>`、gif→`<img>`、svg 演示→`<img>`+「演示模式」chip；套用后时长 5 秒、帧率 16；
  - 离线折叠条仍单行，CTA 完整在首屏：image bottom=942px、video top/bottom=855/893px（视口 1000px）；全流程无运行时异常。
- 截图：`progress/pages/image.png`、`progress/pages/video.png` 已用 Edge+CDP 重拍并读图自查（引擎条三行、tags/推荐摘要、离线折叠条、CTA 首屏；视频页时长/帧率已对齐，无白屏/重叠）。
- 旧配色扫描：`rg -n "67c7ff|103, ?199|backdrop-filter|linear-gradient" src/web/pages/Image.tsx src/web/pages/Video.tsx src/web/styles/media.css` → 0 命中。

### 12.5 已知限制 / 下一步

1. **本机仍无 ComfyUI**：队列/推荐/模板 tags 已接真实后端，但 `queue` 的真实运行态、GPU 名称/显存仍需装好 ComfyUI（8188）后验收；当前截图显示「未检测到设备 / 显存 — / ckpt 0」。
2. 无显卡时「套用推荐」落到 8GB 保守档（`detectedVramGb:null`）；接上 R9700 后会自动命中 32GB 档，无需改前端。
3. 视频页**不映射推荐 steps/cfg**（后端视频接口不收）；若后续后端支持，补一行映射即可。
4. 深链不清 URL：刷新/前进后退会重新应用；远程 `?ref=http(s)://` 是否可用取决于后端 `refToBuffer` 支持范围（稳定支持 `/media`、`/api/assets`、data URL）。
5. 引擎条 tags 只展示前 3 个（完整在 title）；完整 recommended note 在按钮 title 与工作流弹窗详情里，避免左栏再被撑高。
6. 面板密度压缩为四联参数行，620px 以下自动回退两列；更窄屏幕仍需滚动，本轮只保证 1600×1000 首屏 CTA。

## 12. QA 回归修复（2026-11-24）

> 来源：`docs/modules/qa-visual.md` media 组反馈（QA-MEDIA-01/02/04/16/17/19、QA-DCG-07/08、`?job=` 深链、标签、并发删除）。
> 本轮写作用域：`pages/Gallery.tsx`、`components/gallery/*`、`styles/gallery.css`、`docs/modules/media.md`；
> 另按 QA 单做了两处跨回合的**同模块**小改：`components/ComfyPanel.tsx`（文案）与 `server/routes/media.ts`（产出文件存在性过滤）。

### 12.1 修复清单

| QA ID | 问题 | 修复 |
| --- | --- | --- |
| QA-DCG-07 / QA-MEDIA-01 | 网格卡约 196–201px，低条目态底部 542px 留白 | `.gallery-grid` 改 `minmax(220px, 1fr)`（1600 下 5 列、卡宽 245px）；页脚上方新增「继续创作」引导卡（说明 + 去图像/视频工作室 + 打开提示词库 + 全量统计条：产出/图像/视频/渲染/提示词）；`.gallery-page` 改 flex 列 + `.gallery-footnote{margin-top:auto}` 让页脚贴底，实测底部留白 542px → **44px** |
| QA-DCG-08 / QA-MEDIA-02 | 页脚暴露 `/api/media/gallery` | 文案改「共 N 个产出 · 本地生成物 · 仅本机可见」，不再出现接口路径 |
| QA-MEDIA-04 | `#/gallery?job=<id>` 深链无效 | 解析 `params.get('job')`：数据就绪后在 gallery 条目里按 `jobId` 定位并 `setPreviewKey` 打开大图预览；找不到时 toast 提示（agent-ui「在画廊查看」按钮直接可用） |
| QA-MEDIA-16 | ComfyUI 工作流弹窗底部暴露 `GET/PUT/DELETE /api/media/comfy/templates/:id` | 底部提示改为用户语义「模板可导入、另存为自定义模板或删除自定义模板…」，HTTP 动词移入 `title`；「另存为自定义模板」label 同步去掉接口路径（仅 title 保留） |
| QA-MEDIA-17 | 缩略图引用已删除文件 → 404 破图 | ① 前端 `GalleryMedia` 增加 `onError` 回退占位块（图标 +「文件已清理」，图片/视频通用）；② 后端 `GET /api/media/gallery`、`/api/media/jobs`、`/api/media/jobs/:id` 过滤文件不存在的产出（`resolveInside` + `fs.existsSync`，任务本身保留、`outputs` 为空） |
| QA-MEDIA-19 | 空态留白 | 同 QA-MEDIA-01 的页脚贴底；空态双 CTA 保持 |
| 新增（标签） | 提示词库无分类 | `SavedPrompt.tags?: string[]`；收藏区支持「新建标签 / 复用已有标签」；标签筛选条（全部 + 各标签计数）；条目上标签可点击筛选；导入导出带 `tags`，**旧数据（无 tags）自动兼容为空数组** |
| 新增（并发删除） | 批量删除串行、失败无重试 | 删除改并发限流：每批 4 个 `Promise.allSettled`，失败任务退避 400ms 后整体重试 1 次；弹窗展示进度 `正在删除 x/y（每批 4 个，失败自动重试 1 次）`；仍失败的任务保留勾选，可再次删除 |
| 附带 | 预埋重复 toast | 「用作参考图 / 去生成」改为纯跳转：`Image.tsx` 已消费 `?ref=`/`?prompt=` 并给提示，画廊不再重复 toast |

### 12.2 验证记录（2026-11-24 02:1x）

- `tsc --noEmit`：本模块文件 0 error（全仓另有 `services/house/engine.ts` 正在被其它 owner 修改的 2 条报错，与本模块无关）；`vite build` 成功。
- CDP 回归（临时脚本已删，真实后端）：**21 项全过 0 issue**
  - 网格 6 卡、卡宽 **245px**、首行 5 列；底部留白 **44px**；「继续创作」卡与统计条存在；页脚文案「共 6 个产出 · 本地生成物 · 仅本机可见」且不含 `/api/`。
  - `#/gallery?job=<id>` → 预览弹窗打开且定位到目标任务（prompt 正确）。
  - 提示词库：旧格式（无 tags）2 条正常读取、0 标签；新增带「风景」标签→3 条且 localStorage 同步；标签筛选→1 条。
  - 批量删除：确认弹窗含「每批 4 个」，删除后卡片 6→4、toast「已删除 2 个任务」、选择清空。
  - 深色：卡片 `rgb(28,28,26)`、`color-scheme: dark`；900px：无横向溢出（overflow 0）、引导卡仍可见。
  - QA-MEDIA-17 前端：在页面内派发 `img error` → 回退占位块出现（count=1）。
- 后端过滤（QA-MEDIA-17 后半）：`57301` 是旧进程（禁止启停），改用 **Fastify inject 进程内** 对同一 SQLite 验证，**7/7 通过**：删掉一个产出文件后 gallery 4→3 条、该 URL 不再返回、jobs 列表该任务 `outputs=[]`、单任务接口同样过滤。**该项需下次重启 57301 后对线上生效**。
- 截图：`progress/pages/gallery.png`（245px 网格 + 继续创作 + 贴底页脚）、`progress/pages/gallery-preview.png`（`?job=` 深链预览）、`progress/pages/gallery-prompts.png`（标签编辑/筛选 + 导入导出）。演示数据已清理。

### 12.3 已知限制

1. 后端「产出文件过滤」需重启 57301 才生效（本轮未启停服务）；生效前旧进程仍可能返回已删文件，但前端 `onError` 回退已可避免破图。
2. `ComfyPanel.tsx` 文案修复属 media 模块范围（QA-MEDIA-16），但该文件由 comfy-ui 子任务创建；本轮只动了两处可见文案，未改逻辑。
3. 删除并发度固定 4，未做可配置；大量任务（>50）时建议后端提供批量删除接口。
4. 标签仅支持新建/筛选，暂不支持重命名、合并、批量打标签。

## 13. ComfyUI 前端接入 · 第三轮（2026-11-24）

> 写作用域：`pages/{Image,Video}.tsx`、`components/ComfyPanel.tsx`、`styles/media.css`、`docs/modules/media.md`；**无后端改动**（只临时改过 ComfyUI 厂商 Base URL 并已还原）。
> 本轮目标：模板管理器可视化 + 示例库导入 + 后端 warnings、提示词库打通、真实 CPU ComfyUI 在线联调、QA 五项修复、浅/深截图。

### 13.1 模板管理器（工作流 JSON 弹窗）

- 左列改为「模板 / 示例库」双 tab：
  - **模板卡片**：名称 + kind + 内置/自定义 chip、说明、前 4 个 tags、`N 占位符 · N 节点 · 推荐 vramGB · 推荐参数摘要`；右侧详情同步显示 tags 与推荐参数。
  - **示例库**：`GET /api/media/comfy/examples`（当前 6 条，内置 + `data/comfy-examples/`），每条显示名称/kind/tags/占位符/节点数/来源（内置或文件）与「导入为模板」按钮。
  - 导入：`PUT /api/media/comfy/templates/:id { from: "example:<id>" }`，id 取示例 id；成功后刷新模板列表并选中新模板，列表计数 6→7；测试后已 DELETE 还原为 6。
- **后端 warnings**：PUT/import 返回的 `warnings[]`（外网 URL、节点数 >200 等安全提示）在右侧 JSON 预览下方用 `.comfy-warn` 列出。实测在自定义模板里写入 `https://example.com/model.safetensors` 后保存，warnings 显示「外网 URL」提示。
- 「另存为自定义模板」「删除自定义模板」保持原行为；内置模板只读，可同名覆盖，删除覆盖文件恢复内置版。

### 13.2 提示词库打通（图像页）

- 与画廊共用 localStorage：键 `starnest.gallery.prompts`，结构 `SavedPrompt[] = { id, text, createdAt }`（直接 `import type { SavedPrompt }` 自画廊组件，不改 gallery 目录）。
- 图像页提示词下方新增两个 ghost 按钮：
  - 「收藏到提示词库」：trim + 去重后写入 localStorage，画廊提示词库立即可见；空提示词报错 toast。
  - 「从提示词库填入（N）」：打开轻量弹窗（搜索框 + 列表 + 单条删除），点条目填入提示词并关闭；打开时重新读 localStorage，避免画廊侧新增后不同步。
- 已验证：收藏 → localStorage 键/结构正确 → 清空输入框 → 从库填入 → 提示词恢复；全程无运行时异常。

### 13.3 真实引擎联调（CPU 版 ComfyUI）

- 临时启动 `G:\ComfyUI-CPU\venv\Scripts\python.exe G:\ComfyUI-CPU\ComfyUI\main.py --cpu --listen 127.0.0.1 --port 8190`（pid 48460），把 ComfyUI 厂商 `baseUrl` 临时 PATCH 为 `http://127.0.0.1:8190`。
- `GET /api/media/comfy/status` 在线态实测：`online:true`、`version:"0.46.0"`、`devices:[{name:"cpu",type:"cpu",vramTotal:0}]`、`checkpoints:[]`、`queue:{running:0,pending:0,total:0}`、`templateCount:6`；ComfyUI `/object_info` 节点类型 **1085** 个、示例库 **6** 套。
- 前端在线态：绿色 chip、引擎名 cpu、「显存未知」（CPU 无显存）、`模型 0` + 虚线提示「在线但未检测到模型：把 .safetensors 放进 ComfyUI/models/checkpoints…」、`模板 6 套`、`v0.46.0`、`队列 0/0`。
- **测试后已还原**：PATCH `baseUrl` 回 `http://127.0.0.1:8188`，status 立即回到 `online:false` 中文错误；Stop-Process 结束 pid 48460，8190 端口关闭；`data/comfy-workflows/` 无测试残留。

### 13.4 QA 五项修复（QA-MEDIA 反馈）

1. **去掉重复离线块**：删除独立 `.comfy-offline` 虚线块，离线信息合并进引擎条——状态行显示「未检测到本地引擎 / 显存未知 / 模板 N 套」，右侧「启动指引」按钮点开 popover（错误详情 + 8188 命令 + ZLUDA/ROCm/DirectML），再点收起。
2. **引擎条移出参数卡**：两页左栏改为 `media-left`（引擎条 + 参数卡上下排列），引擎条是卡片外的独立状态条，层级不再和「生成参数」首项混在一起。
3. **文案口语化**：`显存 — · ckpt 0 · 队列 0/0` → 「未检测到本地引擎 / 显存未知 / 模板 6 套」；在线时显示「cpu / 模型 0 / 模板 6 套 / v0.46.0 / 队列 0/0」。
4. **image 提示截断**：`.media-note` 已改为单行 `.media-engine-hint`，保留 `title` 完整文案（不再出现无法查看的省略号）。
5. **video 帧率 hint 外移**：帧率不再带字段内 hint（避免与时长错位），改为参数区外层整行「帧率 1–60…推荐参数映射…」note；同时验证图标与文字同排、CTA 完整首屏（bottom=866）。

### 13.5 验证记录（2026-11-24）

- `tsc --noEmit`：最终全仓 **0 error**；`vite build` 成功。
- `verify-ui.mjs --only=image` → ✓（dom=2470、card=4）；`--only=video` → ✓（dom=827、card=3）。
- CDP 在线态自查（临时脚本已删，**全部通过**）：在线 chip/引擎标签 cpu/模板 6 套/v0.46.0/队列 0/0/空模型提示/无重复离线条/CTA 首屏；模板双 tab、6 张模板卡带 tags、6 条示例、示例导入→7→注入外网 URL 显示 warnings→删除→回到 6；提示词库收藏/共用 localStorage/回填；视频在线 chip、映射 note、CTA、SVG 演示 `<img>`+演示 chip。
- CDP 离线态 QA 回归（停掉 ComfyUI 后）：无 `.comfy-offline`、文案「未检测到本地引擎/显存未知/模板 6 套」、引擎条在卡片外、启动指引 popover 展开/收起、媒体提示含 title、提示词库入口、image CTA bottom=873、video 映射 note 同排、视频 CTA bottom=866，**全部通过**。
- 截图（Edge+CDP，在线态）：`progress/pages/image.png`（浅色）、`progress/pages/image-dark.png`（深色）、`progress/pages/video.png`（浅色）、`progress/pages/video-dark.png`（深色）。读图自查浅色两张：引擎条独立在卡片上方、在线绿 chip、空模型提示、tags/推荐摘要、提示词库按钮、CTA 首屏；视频页时长/帧率对齐、映射 note 独立成行、SVG 演示舞台与队列正常。
- 旧配色扫描：3 个前端文件 `rg "67c7ff|103, ?199|backdrop-filter|linear-gradient"` → 0 命中。

### 13.6 已知限制 / 下一步

1. CPU ComfyUI 的 `devices[].name="cpu"`、`vramTotal=0` 只能验证「在线/版本/队列/空模型」，真实显卡名与显存仍需 AMD R9700 32G 环境；前端已做 `vramTotal=0 → 显存未知` 兜底。
2. models 为空时无法跑真实出图/出片；生成失败信息由后端中文错误回传（历史任务里可见「需要 {{CHECKPOINT}} 但 Checkpoint 列表为空」）。
3. 示例库导入 id 直接取示例 id，若已有同 id 自定义模板会被覆盖；后续可在导入前加确认或 id 输入。
4. warnings 目前覆盖外网 URL 与节点 >200 两类；更细的模型缺失/自定义节点检查仍在后端。
5. 提示词库是同一 localStorage 的镜像，不做多标签/分类（画廊侧已有标签，图像页只读展示与回填）。
6. 深色截图通过临时设置 `documentElement.dataset.theme='midnight'` 获得，未改用户设置（settings 仍为 aurora）。

## 13. 画廊第 4 轮：排序 / 标签管理 / Markdown 导出（2026-11-24）

### 13.1 新增能力

1. **排序（与筛选组合）**：工具栏新增排序下拉——`最新优先 / 尺寸（大→小）/ 引擎（A→Z）/ 任务耗时（长→短）`。
   实现：`Gallery.tsx` 在 `filteredEntries` 之后计算 `sortedEntries`（尺寸按 `width*height`、引擎按中文 kind 标签、耗时按 `job.updatedAt-createdAt`，同值回退最新），网格/列表、预览上一张/下一张与计数均使用排序结果。
2. **提示词标签管理**：提示词库支持
   - 批量打标签：勾选多条 → 输入或复用已有标签 →「批量加标签」（全选当前筛选、清空选择）；
   - 重命名标签：选中标签后「重命名」（新名称写回所有相关提示词；与已有标签同名时等效合并）；
   - 合并标签：选中标签后「合并到其它标签…」，把源标签替换为目标标签并去重；
   - 数据仍在本机 `localStorage`（`starnest.gallery.prompts`），导入/导出 JSON 带 `tags`，旧数据（无 tags）自动兼容为空数组。
3. **导出为 Markdown / 存为文档**：工具栏「导出 Markdown」读取选中产出的任务详情（缺少时按需 `GET /api/media/jobs/:id`），生成含标题、任务 ID、引擎/厂商/模型、创建时间与耗时、参数、seed、templateId、提示词/负向词、产出图片链接（`/media/...`）与参数 JSON 的 `.md`；弹窗内支持：
   - 复制 Markdown、下载 `starnest-gallery-YYYY-MM-DD.md`；
   - 「保存为文档」→ `POST /api/docs/paste`（`{ name, text }`）→ 返回 `/docs?doc=<id>` 链接，可一键打开文档工作室（`#/docs?doc=` 深链已验证）。
4. 空态/深色/900px 回归按 QA 要求复验（见 13.2）。

### 13.2 验证记录（2026-11-24 04:0x）

- `tsc --noEmit` **0 error**、`vite build` 成功。期间 `components/gallery/types.ts` 曾被 PowerShell 双引号 here-string 插值破坏（模板字符串反引号丢失），由 lead 紧急修复；本轮后续代码一律用 `write`/`edit` 工具写入，未再用 shell 拼源码。
- CDP 回归（真实后端，临时脚本已删）**21 项全过 0 issue**：
  - 默认「最新优先」前三与 `/api/media/gallery` 计算顺序一致；切换「尺寸」后前三与按面积计算一致；「引擎」「任务耗时」排序可用；
  - 导出预览含提示词、参数与 `/media/` 链接；「保存为文档」返回 `/docs?doc=d_…`，文档工作室深链打开显示「创作画廊-2026-11-23.md」正文（测试文档随后已删除）；
  - 标签：4 条提示词（2 条带「风景」）→ 勾选 2 条批量加「批量」→ 重命名「风景」→「场景」→ 合并「场景」→「批量」，localStorage 与 UI 同步、标签管理行可见；
  - 空态：删光演示数据后显示「画廊还是空的」+ 去图像/视频工作室双 CTA，页脚「共 0 个产出 · 本地生成物 · 仅本机可见」；
  - 深色 `color-scheme: dark`；900px `overflow=0`、工具栏完整。
- 截图：`progress/pages/gallery.png`（排序下拉 + 6 卡 + 继续创作 + 贴底页脚）、`progress/pages/gallery-prompts.png`（标签筛选/管理行、批量勾选与打标签、合并 toast）。演示数据与测试文档均已清理。

### 13.3 已知限制 / 下一步

1. 排序为单维度，未做升/降序切换；「任务耗时」依赖任务详情，详情缺失时按 0 处理。
2. 标签管理只作用于本机提示词库，不回写历史任务；暂不支持「删除标签」（删光带该标签的提示词后标签自然消失）。
3. Markdown 按任务分组导出（同一任务多产出全部列出）；文档以 `.md` 文本走 `paste` 建档，未生成附件。
4. 下一步建议：画廊按日期分组 / 排序方向切换；标签颜色与拖拽排序；导出支持「仅链接」与「内嵌 base64」两种模式；Markdown 增加 front-matter（jobId/provider/model）方便二次处理。

## 14. 画廊第 5 轮：标签快捷条 / 入口去重 / 排序方向（2026-11-24）

### 14.1 本轮改动（QA Round16 P3）

1. **主页面标签快捷条**：新增 `src/web/components/gallery/GalleryTagBar.tsx`，位于工具栏下方——有标签时展示 `全部 + top 8 标签（按使用次数降序，含计数）`，无标签时组件返回 `null`（不占高度）。
   - 点击标签即筛选：与「带该标签的收藏提示词」文本匹配的关联作品进入网格（2 条演示提示词 → 2 张作品）；
   - 与提示词库联动：`PromptLibrary` 的标签筛选改为受控（`tagFilter` / `onTagFilter`），快捷条选中的标签在弹窗内同步高亮并过滤；弹窗内切换标签也会回写快捷条。
   - 无匹配时展示「标签「x」下没有关联作品…」并提供“清除筛选”（同时清 tagFilter）。
2. **入口去重**：工具栏保留「提示词库 N」；「继续创作」卡移除重复的「打开提示词库」，主按钮改为「去图像工作室」（+ 去视频工作室）。
3. **排序升降序**：工具栏排序下拉旁新增方向按钮（`降序 ↓ / 升序 ↑`），对最新/尺寸/引擎/耗时四种排序统一取反；偏好持久化到 `localStorage`（`starnest.gallery.sort = { sort, sortDir }`），刷新后保留。
4. 顺带收窄筛选/搜索宽度，1600 宽下工具栏保持单行（不再让「刷新」换行）。

### 14.2 验证记录（2026-11-24 05:4x）

- `tsc --noEmit` 全仓 0 error；`vite build` 成功。
- CDP 回归（真实后端）**0 issue**：快捷条渲染（风景 2 / 角色 1 / 星空 1）、点「风景」→ 网格 2 张且均为对应提示词作品；打开提示词库 → 同一标签高亮、列表 2 条；升序切换后顺序 = 降序反转；整页刷新后按钮仍为「升序 ↑」且 `localStorage` 为 `{"sort":"newest","sortDir":"asc"}`；清空标签后快捷条消失且卡片正常；空态（CDP 拦截 gallery=[]）显示「画廊还是空的」；深色 `color-scheme: dark`；900px `overflow=0`。
- 截图：`progress/pages/gallery.png`（单行工具栏 + 标签快捷条 + 5 条干净演示数据）、`progress/pages/gallery-prompts.png`（快捷条标签联动提示词库筛选）。读图 2 张自查通过。
- 数据清理：删除了冒烟/agent 测试产物（冒烟测试 ×3、masterpiece/1girl 测试图 ×5、历史 R 轮演示），保留 3 条 3D「真机」演示 + 新增 2 条干净演示（图像/视频各 1），画廊共 5 条。

### 14.3 已知限制

- 标签快捷条只对「提示词文本能匹配上作品 prompt」的条目生效（模糊包含匹配）；标签仅来自本机提示词库。
- 排序方向与字段共用一条 localStorage 偏好，未做每字段独立记忆。
- 快捷条 top 8 之后不再展示（更多标签可在提示词库内管理）。

## 15. ComfyUI 前端接入 · 第四轮（2026-11-24）

> 写作用域：`pages/{Image,Video}.tsx`、`components/ComfyPanel.tsx`、`styles/media.css`、`docs/modules/media.md`；**无后端改动**。
> 本轮接入 comfy-lab 新交付的模型清单 / 提示词模板 / 队列操作接口，并做深色 + 900px 回归。

### 15.1 新增接口与前端消费

```ts
GET  /api/media/comfy/models           → { online, baseUrl, models{checkpoints,unets,loras,vae,clip,controlnets}, counts, groups[{key,label,items}], error }
GET  /api/media/comfy/prompt-presets   → { presets[{id,name,category,description,tags,workflow,positive,negative,example?}], safety{negative,note} }
POST /api/media/comfy/queue/delete     body { promptIds: string[] } → { ok, requested, queue, error? }
POST /api/media/comfy/queue/clear      body {} → { ok, requested:'all', queue, error? }
```

- `useComfyStudio` 新增加载：`loadModels()` / `loadPresets()`，进入页面与「刷新」时一起拉取；`selectedCheckpoint` 存在 hook 内（两页各自一份）。
- 模型选择：`ComfyModelsModal` 六个 tab（Checkpoint / UNET / LoRA / VAE / CLIP / ControlNet），每项展示模型名 + 「复制」；Checkpoint 组可「用此模型」→ 引擎条出现 `ckpt xxx` 标签，生成时随请求发 `params.checkpoint`（后端 `comfyGenerationOptions` 读取，注入模板 `{{CHECKPOINT}}`）；非 Checkpoint 组可「加入提示词」作为补充。
- 提示词模板：图像页/视频页顶部新增 `prompt-presets` 下拉，选中后填 positive/negative + 尺寸 + 步数 + CFG（视频为画幅/时长/帧率）+ 模板 id；「填入示例」可用 95 式示例；旁边「安全词」chip 的 title 展示完整安全底线。
- 队列面板：引擎条在线时「队列 running/pending」变为可点击按钮，打开 `ComfyQueueModal`——运行中/等待中分区、每项显示 promptId/number/节点数并支持单项删除；「清空队列」走二次确认弹窗，调用 `POST /queue/clear`。
- 布局压缩：image 预设下拉去掉独立 Field 标题，改为紧凑行 + 安全词 chip；`media-form gap 8→7`、提示词模板 meta 行移除，保证带预设/checkpoint 时 CTA 仍完整首屏。

### 15.2 验证记录（2026-11-24）

- 环境：临时启动 CPU ComfyUI（8190），PATCH ComfyUI 厂商 baseUrl → 8190；实测模型清单 **checkpoints:1（AnythingV5V3_v5PrtRE）/ vae:1（pixel_space）/ clip:1（COMBO）**，counts 与 `groups` 一致；`online:true`、版本 0.46.0、模板 6 套、队列 0/0。测试后已还原 baseUrl 8188、结束进程、8190 关闭。
- `tsc --noEmit`：本模块文件 0 error（期间其它 owner 文件可能有并行报错）；`vite build` 成功。
- CDP 在线态自查（临时脚本已删，**全部通过**）：
  - 模型按钮「模型 3」；模型弹窗 6 tab；checkpoint 列表显示 AnythingV5；点「用此模型」→ 引擎条出现 ckpt 标签；生成 POST 体含 `params.checkpoint = AnythingV5V3_v5PrtRE.safetensors`（CDP 拦截验证）；
  - 图像预设 `anime-character` → prompt 含 masterpiece、negative 含 nsfw、832×1216 / 28 步 / CFG 6.5、模板切 `sdxl-anime`；「填入示例」→ prompt 含 `type 95`；
  - 队列按钮可开面板、运行/等待分区存在、空队列「清空」按钮禁用；
  - 视频预设 `character-sheet` → prompt/negative 填入、画幅 9:16；视频 CTA bottom=959；
  - 深色 + 900px：`scrollWidth=900 / innerWidth=900`（无横向溢出），模型/队列/预设入口仍在；无运行时异常。
- 截图（在线、浅色、1600×1000）：`progress/pages/image.png`（提示词模板 + 安全词 + 模型 3 + 队列 0/0 + 预设填入的参数/负向词）、`progress/pages/video.png`（提示词模板 + 9:16 + 负向词 + 队列）；读图 2 张自查：无重叠/白屏，CTA 完整首屏（image 951 / video 959）。
- 旧配色扫描：3 个前端文件 `rg` → 0 命中。

### 15.3 已知限制 / 下一步

1. 队列单项删除/清空 UI 与接口已接好，但本轮 CPU ComfyUI 队列为空，未在「真实有排队任务」时点过删除/清空；后续可在真机提交长任务时补验（接口返回 `{ok,requested,queue}`，失败会 toast + 面板错误）。
2. 模型清单里的 `pixel_space` / `COMBO` 是 ComfyUI 占位/枚举项，并非真实权重文件；Checkpoint 列表才是可直接用于生成的模型。
3. 视频页套用 `character-sheet` 等图像预设时只应用 prompt/negative/画幅/时长/帧率；其 `templateId` 是图像模板（sdxl-anime），视频模板下拉不会切换（避免类型不匹配），需要用户手动选视频模板。
4. `selectedCheckpoint` 只存在当前页面内存，不持久化、不随任务参数回显；重试任务时不重复携带 checkpoint（后端任务 params 未存该字段）。
5. 安全词以 chip + title 展示完整文案（为了 CTA 首屏压缩了独立一行）；如需更醒目的安全提示可在弹窗里展开。
6. 模型分组 tab 包含 clip/controlnets（超出要求的 4 类），空组显示「把文件放进 ComfyUI/models/<type>/」提示。

## 15. QA Round3 修复：CTA 可见性 / 内部接口文案 / 留白 / 模板对齐（2026-11-24）

### 15.1 修复清单

| QA ID | 问题 | 修复 |
| --- | --- | --- |
| **QA-MEDIA-22**（P2，CTA 压边/出屏） | Image 左栏默认「生成图像」贴底（y 962–1000），套用提示词模板后按钮 y 1036–1074 完全出首屏 | ① 提示词模板行与「收藏 / 提示词库」工具行合并为一行（按钮文案缩短为「收藏」「词库（N）」，行内 `flex-wrap`）；② 负向提示词改为 `<details>` 默认折叠（点击展开）；③ 生成按钮外层新增 `.media-submit-bar`（`position: sticky; bottom: 0` + 主题背景）吸底。实测 1600×1000：默认 CTA y 794–832，套用「动漫角色插画」预设后 y 844–882，**始终完整可见、无需滚动** |
| **QA-MEDIA-23**（内部接口外露） | ComfyModelsModal footer「数据源 GET /api/media/comfy/models…」、ComfyQueueModal footer「数据源 GET /api/media/comfy/status…」 | 改为用户语义：「模型清单只读；可复制名称后填到模板字段或提示词补充里。」「队列来自 ComfyUI 当前任务；删除或清空会同步到 ComfyUI。」HTTP/路径只保留在 `title` 提示里 |
| **QA-MEDIA-24**（清空确认待复核） | 点「清空队列」后自动化未见第二个确认弹窗，疑被队列弹层遮挡 | 源码确认确认弹窗已存在（420 宽「清空 ComfyUI 队列？」+ 取消/确认清空）；本轮把确认弹窗外层包 `.comfy-confirm-layer { position: relative; z-index: 120 }`，确保始终位于队列弹层（`.overlay` z-index 80）之上；两者都是独立 Modal，队列为空时清空按钮禁用属预期 |
| **QA-MEDIA-25**（有数据态留白） | 有数据时「继续创作」面板与页脚间约 370px 空白 | `.gallery-page` 去掉 `min-height:100%` 与页脚 `margin-top:auto`，页脚紧跟内容：实测有数据态 CTA 底 y≈914、页脚顶 y≈932，**间距 18px**（空态同样紧跟，行为统一） |
| **QA-MEDIA-28**（Video 无提示词模板） | 反馈 Video 表单缺「提示词模板」下拉，与 Image 不一致 | 复核当前代码：`Video.tsx` 已有 `select[aria-label="提示词模板"]`，走同一 `/api/media/comfy/prompt-presets`（实测 3 个预设：动漫角色插画 / 动漫场景 / 角色立绘），CDP 断言 `options=3` 通过。**无需改代码**，已在本文档标注能力对齐；若后续后端按 kind 返回不同预设，Video 会自动跟随 |

附带：Image 左栏按钮行合并后出现过文字裁切，已缩短文案并允许换行，复拍确认无裁切。

### 15.2 验证记录（2026-11-24 08:0x）

- `tsc --noEmit` **0 error**；`vite build` 成功。
- CDP 回归（真实后端，临时脚本已删）**0 issue**：
  - Image：默认 CTA `top 794 / bottom 832`（viewport 1000）→ 套用预设后 `844 / 882`，`inView=true`；sticky 容器与负向词折叠存在；模板下拉 4 项（占位 + 3 预设）。
  - Video：模板下拉 `options=3`、CTA 可见。
  - Gallery：有数据态 CTA 与页脚间距 18px、标签快捷条正常、7 张卡片渲染。
- 内部接口扫描：`ComfyPanel.tsx` 可见文案（field-hint/label）中已无裸 `/api/` 路径，仅保留在 `title` 属性。
- 截图：`progress/pages/image.png`（CTA 吸底、模板+收藏合并行、负向词折叠）、`progress/pages/video.png`、`progress/pages/gallery.png`（页脚紧跟内容）。读图 2 张自查通过。

### 15.3 已知限制

1. 生成按钮吸底依赖滚动容器（`.content`）；若未来页面改为整页滚动，需要把 sticky 改到页面级容器。
2. ComfyUI 队列清空确认的层级修复只做了 CSS 抬升；本机无 ComfyUI，队列面板交互未做真机回归（QA-MEDIA-24 建议下次在有 ComfyUI 的环境点一次「清空队列」确认）。
3. Video 提示词模板与 Image 共用同一份预设（未按 kind 区分）；若后端后续返回视频专属预设，两页会自动一致。

## 16. QA-MEDIA-29（队列入口离线可见）+ M23/M24 复验（2026-11-24）

### 16.1 修复内容

1. **M29 队列入口离线可见**：`ComfyEngineBar` 里队列入口原本嵌在 `online ? (队列按钮) : (启动指引)` 分支，ComfyUI 离线时整块消失。改为：
   - 队列入口**始终渲染**：离线时加 `.offline` 类（虚线边框 + 50% 透明 + not-allowed 光标），文案显示「队列 —」，`title/aria-label` = 「ComfyUI 离线，启动后可管理队列」；
   - 点击行为：在线 → 打开队列弹窗；离线 → toast「ComfyUI 离线，启动后可管理队列」，不再静默隐藏；
   - 「启动指引」按钮保留在离线态（与队列入口并排）。
2. **M24 复验（清空确认层级）**：确认弹窗外层保留 `.comfy-confirm-layer`（z-index 120），实测在线态点「清空队列」→ 第二个 420 宽确认弹窗**正常显示在队列弹窗之上**（标题「清空 ComfyUI 队列？」，取消 / 确认清空）。
3. **M23 复验（队列弹层文案）**：在线态队列弹窗 footer 实测为「队列来自 ComfyUI 当前任务；删除或清空会同步到 ComfyUI。」，无 `/api/` 路径（模型分组 footer 同样已在此前修复）。

### 16.2 验证记录（2026-11-24 09:0x）

- 验证方式：本机 8190 的 CPU ComfyUI 在线但后端当前配置指向 8188，为避免改用户配置/启停服务，本轮用 **CDP 拦截 `/api/media/comfy/status` 的状态夹具**覆盖离线态与在线态（在线夹具含 1 运行 + 1 等待队列项），所有断言均在真实页面渲染上完成。
- CDP 回归（临时脚本已删）**0 issue**：
  - 离线：队列入口存在且带 `.offline`、title「ComfyUI 离线，启动后可管理队列」、点击 toast 同文案 → 截图 `progress/qa/media/qa-image-queue.png`；
  - 在线：入口可点（队列 1/1）、弹窗渲染 2 个任务、footer 无内部接口、点「清空队列」→ `modalCount=2` 且标题/按钮正确 → 截图 `qa-image-queue-online.png`、`qa-image-queue-confirm.png`；
  - 浅色回归：Image CTA y 821–859 可见；Video CTA 可见 + 模板 3 项；Gallery 12 卡、快捷条正常、CTA-页脚间距 18px、无横向溢出；
  - 深色回归：image/video/gallery `color-scheme: dark`、overflow=0、Image/Video CTA 可见（Gallery CTA 在长列表下方属正常滚动内容）。
- 截图：`progress/pages/image.png`、`video.png`、`gallery.png`（最终态）；读图 2 张自查（离线置灰 / 清空确认）通过。
- 构建：`vite build` 成功；`tsc --noEmit` 本模块 0 error（全仓如仍有 `components/house/CanvasEditor.tsx` 等其它 owner 并行改动导致的报错，与本模块无关，需在合并时复核）。

### 16.3 已知限制

1. 离线态截图使用 CDP 状态夹具（不启停服务/不改配置）；真实离线表现同源（后端 `GET /api/media/comfy/status` 返回 `online:false`）。
2. 队列在线态的 1 运行 + 1 等待为夹具数据；真实 CPU ComfyUI 队列为空时「清空队列」按钮按设计置灰。
3. 离线入口文案依赖 `queueTitle` 语义；如后续换多语言需要同步更新 title/aria-label。

## 17. 角色复刻 / 背景 Inpaint（2026-11-24）

> 写作用域：`pages/Image.tsx`、`components/ComfyPanel.tsx`、`styles/media.css`。未改后端、未启停 57301。
> 后端 comfy-lab 已交付 3 个模板（`sdxl-char-repro` denoise 0.50 / `sdxl-char-scene` denoise 0.62 / `sdxl-bg-inpaint`）与 3 个 presets（`official-replica` / `scene-change` / `background-inpaint`）。

### 17.1 提示词模板 + denoise

- 提示词模板下拉改为「后端 presets + 本地兜底」合并：后端返回的 7 个 presets 优先；`official-replica` / `scene-change` / `background-inpaint` 若尚未下发，用本地兜底定义补齐，保证新模板生效前后都能操作、不报错。
- 选中预设时除正/负提示词、尺寸、步数、CFG、模板外，现在同时填 `workflow.denoise`；预设 `templateId` 不存在时按 `fallbackTemplateId` 回退（`sdxl-char-repro`→`sdxl-char-img2img`、`sdxl-char-scene`→`sdxl-char-img2img`、`sdxl-bg-inpaint`→`sdxl-img2img`）并 toast 说明「模板尚未生效，已回退」。
- 参数区新增 `Denoise 重绘强度` 控件（range + number，0–1，步进 0.01，默认 0.75）；仅当选中模板 `hasImageInput`（img2img / inpaint）或预设带 denoise 时显示，并标注「角色复刻建议 0.45–0.55」，提示 0.50 保留角色换细节、0.62 换场景、0.75 更大重绘。
- 生成请求同时带 `strength` 与 `params.denoise`（ComfyUI 适配器 `denoise = params.denoise ?? strength`）；重试任务沿用 `params.denoise/strength/checkpoint/maskUrl`。

### 17.2 一键「角色复刻」快捷区

- 参考图区下方新增一行快捷区：`立绘` 上传本地官方立绘 → `/api/assets`；`画廊选` 打开画廊图像选择弹窗，点选作品作为参考图；`一键复刻` 执行：
  1. 参考图缺失 → toast「请先选择官方立绘参考图（上传或从画廊选）」并中止；
  2. 套用 `official-replica` 预设（正/负提示词、832×1216、28 步、CFG 6.5、denoise 0.50、模板 `sdxl-char-repro`/回退）；
  3. 自动选用 ComfyUI 的图像模型（没有则提示先去设置添加/选 ComfyUI 厂商）；
  4. 提交生成，请求带 `templateId / strength / params.denoise / refImages`。
- 一键复刻提交后仍走统一的 `submit()`（async + 任务轮询），结果进入舞台/历史/画廊。

### 17.3 背景重绘 mask 控件

- 当模板为 `sdxl-bg-inpaint` 或预设为 `background-inpaint` 时，参考图下方出现「Inpaint 掩码」区：
  - 「上传 mask」→ `/api/assets`，显示文件名与移除按钮；
  - 提示「白=重绘背景 / 黑=保留角色」，并说明先选原图（参考图）再上传同尺寸 mask（两个文件）；
  - 生成时把 mask URL 放进 `params.maskUrl`（与 `params.denoise`、`checkpoint` 合并），供后端 inpaint 模板消费。
- 掩码上传只接受图片（png/jpg/webp/bmp），失败有中文 toast；上传/移除均为 loading/disabled 状态。

### 17.4 验证记录（2026-11-24）

- `tsc --noEmit`：本模块文件 **0 error**；`vite build` 成功；`verify-ui.mjs --only=image` ✓。
- CDP 自查（临时脚本已删，**全部通过**）：
  - 模板下拉出现兜底 `official-replica`；套用后模板切到 `sdxl-char-repro`（后端已生效）或旧模板回退；denoise 控件出现且值为 0.5、显示「角色复刻建议」；
  - 「画廊选」打开选图弹窗 → 选图后参考图出现；「一键复刻」拦截 POST 验证：模板 `sdxl-char-repro`、`params.denoise=0.5`、`strength=0.5`、`refImages` 1 张、provider 为 comfyui；
  - `background-inpaint` → 模板 `sdxl-bg-inpaint`、mask 区显示「白=重绘背景 / 黑=保留角色」；页内构造 File 上传 mask 后名称显示；主生成 POST 带 `params.maskUrl=/api/assets/...`；
  - 900px + 深色：`scrollWidth <= innerWidth` 无横向溢出；角色复刻 / denoise / 掩码入口仍在；全流程无运行时异常。
- 截图（1600×1200，浅色，真实在线 ComfyUI 环境）：`progress/pages/image-char-repro.png`（角色复刻快捷区 + 官方立绘参考 + denoise 0.5）、`progress/pages/image-inpaint.png`（背景重绘模板 + mask 已上传 + 黑白提示）；读图 2 张自查无重叠/白屏。
- 测试产生的 3 个临时 mask 资产已通过 `DELETE /api/assets/:id` 清理；未启停 57301 或 ComfyUI 进程。

### 17.5 已知限制 / 下一步

1. `params.maskUrl` 是否真正参与 inpaint 取决于后端 `sdxl-bg-inpaint` 模板/适配器实现；前端已按约定透传，后端若改用其它字段名需同步。
2. 角色复刻依赖 ComfyUI 图像模型与真实 checkpoint；CPU/无模型环境下提交会进入失败任务（错误来自后端中文提示）。
3. 本地兜底预设的正/负提示词是通用模板；后端 presets 下发后以前者为准（合并时后端优先）。
4. denoise 控件只在 img2img/inpaint 模板下显示；文生图模板隐藏以避免误改。
5. 快捷区「一键复刻」使用当前选中的 ComfyUI 图像模型（自动优先 comfyui provider），不会自动改厂商配置；无 ComfyUI 模型时提示用户去设置。

## 18. 参考图→提示词（2026-11-24 20:0x）
- 图像页按钮「参考图→提示词」：先调 POST /api/ai/prompt-from-image {ref, mode}（WD14 → 标签整理 → 本地 Qwen/Swift 润色，离线规则兜底），成功则同时填正向/负向词；失败自动回退 POST /api/media/tag-image 纯反推。
- 实测：95 式素材包参考图（WD14 在线、模型离线）2s 返回 32 个 tag + 润色 prompt，providerId=rule 与中文 note 正常提示。
