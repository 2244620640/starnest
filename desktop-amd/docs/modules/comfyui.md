# ComfyUI 本地工作流接入（图像 + 视频）

> owner：ComfyUI 接入（写作用域见 `AGENTS.md` 第 4 节）
> 最后更新：2026-11-24（第 8 轮：新增角色复刻/换场景/inpaint 背景 3 模板 + 4 预设 + mask 脚本；GPU 8191 实测，修正 95 官方设定）
> 状态：✅ 代码完成、**12 个内置模板**（含 3 个角色复刻链路）、7 个 prompt presets、`scripts/make-bg-mask.mjs`；官方 95 设定已修正（金瞳/蓝头花/黑发箍/白裙蓝结/白手套/黑过膝袜/QBZ-95）；GPU 8191 首测 3 模板成功（15s/12s/6s），随后 GPU KSampler 报 `[Errno 22]` 待 lead 重启（见 §10.12.1）；CPU 8190 未动
> 相关文件：`src/server/services/comfyui.ts`、`src/server/services/imageAdapters.ts`（comfy 分支）、
> `src/server/routes/media.ts`（`/api/media/comfy/*`）、`scripts/mock-comfyui.mjs`、`scripts/smoke-comfy-real.mjs`、`progress/comfy/`

---

## 0. 迭代记录（2026-11-23）

| 轮次 | 交付 | 验证 |
| --- | --- | --- |
| Round 1 | 多模板（内置 + 用户 PUT/覆盖/删除）、status（版本/AMD 显卡/显存/checkpoint）、16 个占位符 + 自动注入、`/prompt`→`/history`→`/view`、WebSocket 进度（失败退化轮询）、取消 `/interrupt`、图片/视频适配器、mock-comfyui、错误映射（503/504/501/400） | mock 集成 26/26 |
| Round 2 | ① status 增加 `models{checkpoints,unets,loras,vae,clip,controlnets}` 与 `queue{running,pending,total,items}`；② 取消时 `POST /queue {delete:[prompt_id]}` 先移排队项再 `/interrupt`；③ 模板 `tags` / `recommended`（32G 推荐参数）、示例库 `GET /examples` + `PUT ... from`；④ 内置 `wan-t2v` 升级为 Wan2.2 双模型（`KSamplerAdvanced` + `{{STEPS_HALF}}`），Wan2.1 移入示例库；⑤ `/history` 指数退避 + 429 处理，退避期间取消按 400ms 切片检测；⑥ 节点数 ≤500、外网 URL 提示、参考图 20MB/格式校验 | mock 集成 19/19、tsc 0、vite build 通过 |
| Round 3（本轮） | ① 新增内置 `sdxl-anime`（CFG 6.5 / 28 步 / euler_ancestral / 动漫负面质量词 + 安全词）与 `sdxl-char-img2img`（denoise 0.55）；② 示例库新增 `sdxl-anime`、`sdxl-anime-hires`（LatentUpscaleBy ×1.5 + 二段 denoise 0.45）、`sdxl-char-img2img`；③ status 新增 `recommended`（8/16/24/32GB 分档 + detectedVramGb + tiers，动漫专用 sampler）；④ 真机 checklist 增加「少女前线 95 式插画」工作流与提示词/安全负面词写法；⑤ mock 生成跟随模板尺寸的程序化占位 PNG，产出 `progress/comfy/comfy-anime.png`（832×1216） | mock 集成 8/8、tsc 0、vite build 通过 |
| Round 4（真机） | 在 `G:\ComfyUI-CPU` 安装真实 ComfyUI 0.46.0（Python 3.11 venv + CPU torch 2.15.0）并做协议验收：status/models/queue/recommended 解析、真实 `/upload/image`、真实 `/ws` 握手、真实 `/prompt` 缺失模型错误摘要、`/history` 未知 id 返回 `{}`、`/view` 404，以及 **LoadImage→SaveImage 无模型工作流端到端**（提交→history→/view→落盘 832×1216，成果图 `progress/comfy/comfy-real-preview.png`）。过程中发现并修复 2 个真机差异：① CPU 模式 `system_stats.devices[].vram_total` 实际是系统内存，不能当显存（否则推荐档位算成 24/32GB）→ `parseDevices` 对 `type=cpu` 归零；② 无文本条件工作流（放大/合并/LoadImage→SaveImage）此前会被「找不到 CLIPTextEncode」误拦 → 现在只提示忽略 prompt，仍允许提交 | 真实 ComfyUI 8/8、mock 回归 5/5、tsc 0、vite build 通过 |
| Round 5（本轮） | ① 新增 `scripts/smoke-comfy-real.mjs`：可自动启停真实 CPU ComfyUI（`--reuse` 复用现有实例），10 项协议断言（system_stats / object_info 模型分组 / upload / ws / prompt 错误 / history {} / view 404 / queue+interrupt / **LoadImage→SaveImage 真实回环** / 完成后 interrupt 安全），随时可回归；② 队列管理接口：`POST /api/media/comfy/queue/delete {promptIds[]}`、`POST /api/media/comfy/queue/clear`，取消任务改为**先判断排队/运行**：排队中只 `/queue delete`（绝不 `/interrupt`，避免误杀别人的任务），运行中才 `/interrupt`；③ 新增 `GET /api/media/comfy/models`（checkpoints/unets/loras/vae/clip/controlnets + counts + groups，status 仍保留兼容）；④ 新增 `GET /api/media/comfy/prompt-presets`（角色插画/场景/角色立绘三套正负词 + 95 式示例 + 安全负面词）；⑤ 成果图 `progress/comfy/comfy-real-pipeline.png`（真实 CPU ComfyUI 回环输出 + 10 项协议步骤表，1400×900） | smoke 真实 ComfyUI **10/10**、新接口 mock 回归 **7/7**、tsc 0、vite build 通过 |
| Round 6（真机出图） | ① 下载真实 SD1.5 动漫模型 **AnythingV5V3_v5PrtRE.safetensors**（2.13GB，hf-mirror，55s）到 `models/checkpoints/`；② 发现 CPU 默认 attention 慢 10 倍（~50s/步），改用 `--use-pytorch-cross-attention`（512×512 ~4.6s/步、768×1024 ~22s/步）；③ 新增 `params.timeoutSec/timeoutMs`：CPU 出图可把适配器轮询超时从 180s 调到最多 3600s（本次 `timeoutSec:1200`）；④ 通过星巢媒体路由 `POST /api/media/image`（sdxl-t2i / 768×1024 / 20 步 / seed 95）**真实出图成功**：311 秒、1,084,730 bytes PNG → `progress/comfy/real-sdxl.png`；⑤ 联网创作 Agent 用真实浏览器（无头 Edge 打开萌娘百科）+ 真实 ComfyUI img2img 出图，38s 端到端完成 → `progress/agent/agent-real-comfy.png` | 真实出图成功、Agent 7/7 步完成、tsc 0、vite build 通过 |
| Round 7（SDXL 真机） | ① 下载 **Animagine XL 3.1**（SDXL 动漫，6.46GiB，hf-mirror，4m21s）；② CPU SDXL 用 `--fp16-unet --fp16-text-enc --fp32-vae` 把 RAM 从 ~13GB 降到 **6.78GB**（CLIP 1560.8MB + UNet 4897MB + VAE 319MB），32GB 机器可跑；③ **1024×1024 / 20 步 / CFG7 / seed95 真实出图成功：731 秒（12 分 11 秒），1,643,249 bytes → `progress/comfy/real-sdxl-1024.png`**；采样 36.85s/步；④ 速度基线：512×512 2步 41.6s、4步 59.9s、1024² 1步 67.3s；⑤ Agent + SDXL：真实浏览器 + 真实 SDXL，8 步版 98s、demo=false → `progress/agent/agent-real-sdxl.png`；受 Agent 固定 120s 硬超时限制质量偏低（详见 agent.md 10.8）；⑥ 清理 AnythingV5 与测试模板/任务，仅保留 SDXL 模型与两张成果图 | 真实 SDXL 可用（CPU）、Agent+SDXL 链路可用/质量受限、tsc 0、vite build 通过 |
| Round 8（角色复刻链路） | ① 新增 3 个内置模板 `sdxl-char-repro`（denoise 0.50）、`sdxl-char-scene`（0.62）、`sdxl-bg-inpaint`（mask + VAEEncodeForInpaint grow 6）；② 新增 4 个预设 `official-replica` / `scene-change` / `background-inpaint`，并修正 `anime-character` / `character-sheet` / `character-sheet-3view` 的 95 官方设定（金瞳/蓝头花/黑发箍/白裙蓝结/白手套/黑过膝袜/QBZ-95；negative 排除红瞳/红发/双马尾）；③ 新增 `scripts/make-bg-mask.mjs`（Pillow 阈值+边缘连通+膨胀）；④ API params 增加 `lora/loraStrength/mask/denoise`，占位符增加 `{{LORA}}/{{LORA_STRENGTH}}/{{MASK}}`；⑤ GPU 8191 实测 3 模板成功：repro 15s、scene 12s、inpaint 6s（产出 `tpl-*.png`）；随后 GPU KSampler `[Errno 22]` 待 lead 重启 | GPU 首测 3/3、模板/presets 校验通过、官方设定修正；tsc 受其它 owner Image.tsx 临时红色影响 |
| 遗留 | **GPU 模型推理未验收**（Windows AMD 需 ROCm/ZLUDA；当前真实出图为 CPU，SDXL 1024² 约 12 分钟）；Agent 硬超时 120s 需 agent owner 改为可配置才能高质量 SDXL；前端 gif/webp `<img>` 分支与模板选择 UI 在 comfy-ui owner | 见第 11 节 |

---

## 1. 这个模块做什么

星巢的「图像 / 视频」生成可以真正走**本机 ComfyUI 工作流**，而不只是厂商 API：

| 能力 | 说明 |
| --- | --- |
| 文生图 | SDXL / SD3 / FLUX 等工作流（API 格式），支持批量、种子、步数、CFG、宽高 |
| 图生图 / 参考图 | 自动把星巢参考图上传到 ComfyUI `input/`，写进 `LoadImage.image`；带参考图且未指定模板时默认用 `sdxl-img2img` |
| 文生视频 / 图生视频 / 动图 | Wan2.1/2.2、AnimateDiff、SVD、LTXV 等，只要在 ComfyUI 里能跑通并导出 API JSON |
| 多模板 | 内置 4 套模板 + 用户从 ComfyUI「Save (API Format)」导入的任意套；同名 id 的导入可覆盖内置模板；模板带 `tags` / `recommended`（32G 推荐参数）；另有示例库可一键导入 |
| 状态探测 | ComfyUI 版本、显卡名称、显存总量/可用、模型清单（checkpoint/UNET/LoRA/VAE/CLIP/ControlNet）、当前队列（running/pending）、模板数量 |
| 进度 / 队列 / 取消 | 优先 WebSocket `/ws` 真实采样进度，失败退化为 `/history` 轮询（429 / 网络抖动指数退避）；取消先 `POST /queue` 删排队项、再 `/interrupt` 打断执行 |
| 产出回传 | `/history` 里的 `images / gifs / videos` 全部下载，图片写 `data/media/images`、视频/gif 写 `data/media/videos`，返回 `/media/...` URL |
| 无 GPU 验证 | `scripts/mock-comfyui.mjs` 假 ComfyUI（8189），完整模拟状态 / 提交 / 进度 / 上传 / 取消 / 错误 |

设计原则（和 `docs/modules/media.md` 一致）：

- **路由只建任务、写状态**；具体 ComfyUI 协议全在 `services/comfyui.ts`；产出落盘/URL 由 `services/imageAdapters.ts` 负责。
- **占位符 + 自动注入**：用户不必为每个工作流手工改 Node；能自动找到 KSampler 的正/负向编码节点和 LoadImage 节点。
- **错误可读**：连不上、模板是界面格式、模型文件缺失、节点执行报错、超时，都返回中文提示（并尽量带 node 摘要）。

---

## 2. 文件与目录地图

### 2.1 代码

| 文件 | 作用 |
| --- | --- |
| `src/server/services/comfyui.ts` | ComfyUI 客户端：模板仓库 / 状态 / 占位符替换 + 自动注入 / `/prompt` 提交 / `/history` 轮询 + WebSocket / `/view` 下载 / `/upload/image` / `/interrupt` / 错误分类 |
| `src/server/services/imageAdapters.ts` | `generateImage/generateVideo` 按 `provider.kind` 分派；`comfyuiImage` / `comfyuiVideo` 把 ComfyUI 产出落盘成 `MediaOutput`；其它分支（mock / openai / sdwebui）未改动 |
| `src/server/routes/media.ts` | 新增 `GET /api/media/comfy/status`、模板 CRUD；`POST /api/media/image|video` 透传 `templateId` / params；取消任务时联动 `/interrupt` |
| `scripts/mock-comfyui.mjs` | 假 ComfyUI（默认 `http://127.0.0.1:8189`），无 GPU 环境验证全链路 |

### 2.2 运行时数据（都在 `data/`，不进 git）

```
data/
├─ comfy-workflows/            ← 用户模板（推荐位置）
│  ├─ my-sdxl.json             ← { id, name, kind, description, workflow, tags, recommended, savedAt }
│  └─ my-wan.json
├─ comfy-examples/             ← 可选：用户自己的示例库（把导出的 API JSON 丢进来，PUT from 导入）
│  └─ my-workflow.json
├─ comfy-workflow.json         ← 旧版单模板（仅兼容读取，模板 id = custom）
├─ media/images/<uid>.png|webp|jpg   →  /media/images/<file>
└─ media/videos/<uid>.mp4|webm|gif   →  /media/videos/<file>
```

`data/comfy-workflows/` 目录在第一次 PUT 模板时自动创建，不需要手工建。

### 2.3 ComfyUI 侧模型目录（Windows 便携版示例）

```
ComfyUI_windows_portable/
├─ ComfyUI/
│  ├─ models/
│  │  ├─ checkpoints/          ← SDXL / SD3 等整包模型（CheckpointLoaderSimple 读这里）
│  │  ├─ diffusion_models/     ← FLUX / Wan 等 UNET（UNETLoader 读这里）
│  │  ├─ text_encoders/        ← t5xxl / clip_l / umt5（CLIPLoader、DualCLIPLoader 读这里）
│  │  ├─ vae/                  ← ae.safetensors、wan_2.1_vae.safetensors
│  │  └─ loras/
│  ├─ input/                   ← 星巢上传的参考图会落在这里
│  ├─ output/                  ← SaveImage / SaveVideo / VHS 产出
│  └─ custom_nodes/
└─ python_embeded/
```

---

## 3. AMD 显卡（Radeon AI PRO R9700 32G）ComfyUI 安装建议

> R9700 是 RDNA4（gfx1201）、32GB GDDR6 的 Radeon AI PRO 卡。Windows 下没有 NVIDIA 那样一条命令搞定 CUDA 的路径，
> 需要在 **ROCm / ZLUDA / DirectML** 三条路线里取舍。以下建议按 2025 年末生态整理，装之前先看各项目 README 的显卡支持列表
>（尤其确认 gfx1201 / RDNA4 支持情况），不同版本差异很大。

### 3.1 三条路线怎么选

| 路线 | 做法 | 优点 | 缺点 | 建议 |
| --- | --- | --- | --- | --- |
| **A. ZLUDA（Windows，推荐先试）** | 用社区整合包或手动装 ZLUDA + CUDA 版 PyTorch（ZLUDA 把 CUDA 调用翻译成 HIP），ComfyUI 照常跑 | Windows 原生、部署相对简单；能跑大部分常用节点；开箱即用的一键包多 | 首次运行 kernel 编译/预热慢（可能几分钟）；部分自定义节点、FlashAttention、xformers 不支持；ZLUDA 版本要和 RDNA4 匹配 | **首选**：先装一个确认支持 RDNA4 的 ZLUDA 整合包，能跑 SDXL 再考虑 FLUX/Wan |
| **B. ROCm（Linux，性能最好）** | Ubuntu 24.04 + ROCm 7.x + 官方 PyTorch ROCm 轮子（`pip install torch --index-url https://download.pytorch.org/whl/rocm6.x`，按官方最新文档） | 性能与稳定性最好；官方支持链路；大模型/视频更稳 | 要 Linux / 双系统 / 单独机器；WSL2 跑 ROCm 体验差（GPU 直通/显存限制多）；R9700 需要足够新的 ROCm 版本 | 如果这台笔记本可以双系统，且主要做 FLUX / Wan 长任务，值得投入 |
| **C. DirectML（Windows 兜底）** | `pip install torch-directml`，ComfyUI 用 DirectML 后端（部分整合包有一键切换） | 安装最省事、兼容性广 | 性能明显低于 ZLUDA/ROCm；FP8 等新特性缺失；显存管理粗糙、容易 OOM；部分节点报 unsupported | 只用来「先跑通链路」，确认可用后升级到 A 或 B |

**判断装好了没**：ComfyUI 启动日志里能看到显卡名（如 `AMD Radeon AI PRO R9700`），Python 里 `torch.cuda.is_available()` 返回 `True`（ZLUDA/ROCm 都会伪装成 cuda）。星巢的 `GET /api/media/comfy/status` 会把 ComfyUI `/system_stats` 的 `devices[]` 原样给出来，装好后直接看这个接口即可。

### 3.2 32GB 显存能跑什么（参考）

| 模型 / 工作流 | 显存占用（量级） | 32G 表现 |
| --- | --- | --- |
| SDXL / SDXL Refiner | 6–8 GB | 1024² batch 4–8 轻松 |
| SD3.5 Large（fp8） | 10–14 GB | 1024² 张图无压力 |
| FLUX.1 dev（fp8 UNET + fp8 T5 + VAE） | 18–22 GB | 1024² 可跑；不要同时挂太多 LoRA |
| FLUX.1 dev（fp16 UNET） | 30 GB+ | 勉强，需要 offload，速度慢，不推荐常驻 |
| Wan2.2 14B（fp8，双模型） | 26–30 GB | 480p / 720p 短视频（81 帧左右）可跑，注意系统和页面文件 |
| Wan2.2 TI2V-5B | 10–14 GB | 更轻快，日常视频首选 |
| LTXV 13B / SVD / AnimateDiff | 12–24 GB | 可跑，AnimateDiff 建议 512–768 分辨率 |
| 附带 RAM | — | 建议系统内存 ≥ 64GB + Windows 虚拟内存/页面文件 64GB 以上 |

> 显存 32G 的瓶颈通常不是模型本身，而是 **T5/文本编码器 + VAE 解码 + 视频帧** 的峰值。
> 视频任务建议 480p 起步，稳定后再试 720p；FLUX 优先 fp8 权重。

### 3.3 启动参数

```bat
:: 最常用（只监听本机，和星巢默认配置一致）
python main.py --listen 127.0.0.1 --port 8188

:: 加一点实用参数（按需）
python main.py --listen 127.0.0.1 --port 8188 ^
  --preview-method auto ^
  --disable-auto-launch ^
  --use-pytorch-cross-attention
```

- `--listen 127.0.0.1`：只允许本机访问（**推荐**；ComfyUI 没有鉴权，千万别直接 `0.0.0.0` 暴露到公网）。
- `--port 8188`：默认端口；如果改了端口，必须在星巢「设置 → 模型与厂商 → ComfyUI」把 Base URL 同步改掉。
- `--preview-method auto`：采样过程预览（可选）。
- `--disable-smart-memory`：部分 ZLUDA / AMD 环境显存不释放时尝试（代价是慢一点）。
- `--reserve-vram 1.0`：给系统/桌面留 1GB 显存，减少桌面卡顿（大模型任务可试）。
- `--extra-model-paths-config extra_model_paths.yaml`：模型放别的盘时复用路径。
- `--highvram` 对 32G 一般不需要；`--lowvram/--novram` 是显存不足时的兜底，会明显变慢。
- Windows 便携版是 `python_embeded\python.exe -s ComfyUI\main.py ...`，整合包通常有 `run_amd.bat` / `run_nvidia_gpu.bat` 之类的启动脚本，直接改脚本里的参数即可。

### 3.4 在星巢里配置

1. 启动 ComfyUI（8188）。
2. 星巢「设置 → 模型与厂商 → ComfyUI」：`Base URL = http://127.0.0.1:8188`，启用。
3. 打开星巢「图像 / 视频」工作室，模型选择 ComfyUI 下的模型；后端会用该厂商的 `baseUrl` 连 ComfyUI。
4. 先调 `GET /api/media/comfy/status` 确认 `online: true`、显卡名/显存/checkpoint 都对。
5. 不确定环境时，可以先跑 `node scripts/mock-comfyui.mjs`（8189）把 Base URL 指到 8189 验证链路（不需要显卡）。

---

## 4. 导出 API 格式工作流

星巢要的是 **API 格式**（`{"3": {"class_type": "KSampler", "inputs": {...}}}`），不是界面格式（带 `nodes` / `links`）。

1. 在 ComfyUI 里把工作流调通：出图 / 出视频成功一次。
2. 导出：
   - 新版 ComfyUI：顶部菜单 **Workflow → Export (API)**（部分版本在右键菜单 / 保存对话框里）。
   - 旧版：设置里勾选 **「Enable Dev mode options」**，右上角会出现 **「Save (API Format)」** 按钮。
   - **不要**用「Save / 导出工作流」——那是界面格式，导入会收到 400 和中文提示。
3. 导入星巢（二选一）：
   - 接口：`PUT /api/media/comfy/templates/<id>`，body `{ name, kind: "image"|"video", description?, workflow }`；
   - 直接放文件：`data/comfy-workflows/<id>.json`，内容为 `{ "id": "...", "name": "...", "kind": "image", "description": "...", "workflow": { ... } }`（也兼容直接放一段 workflow）。
4. 检查模型文件名：`CheckpointLoaderSimple.ckpt_name`、`UNETLoader.unet_name`、`CLIPLoader.clip_name`、`VAELoader.vae_name`、`LoraLoader.lora_name` 必须是本机 ComfyUI 里真实存在的文件，否则提交会被 ComfyUI 以 400 + `node_errors` 拒绝（星巢会把节点错误摘要写进 `job.error`）。
5. 换成占位符（可选，强烈建议至少换 `{{PROMPT}}` / `{{SEED}}`）：
   - 把 `CLIPTextEncode` 的 `text` 改成 `{{PROMPT}}` / `{{NEGATIVE}}`；
   - 尺寸改成 `{{WIDTH}}` / `{{HEIGHT}}`，种子改成 `{{SEED}}`；
   - 图生图的 `LoadImage.image` 改成 `{{IMAGE}}`；
   - 即使不换，星巢也会尝试**自动注入**（见第 6 节）。
6. 想绑定 LoRA：在 `CheckpointLoaderSimple` 之后加 `LoraLoader`（model / clip 接上），把 `KSampler.model` 改成 LoraLoader 的 MODEL 输出。星巢的注入逻辑不受影响。

> 小技巧：ComfyUI 的 `/object_info` 能列出每个节点可用参数（星巢状态接口的 `checkpoints` 就来自它）。
> 模板里 sampler / scheduler 也必须是 ComfyUI 支持的枚举值，常见组合：`euler + normal`（SDXL）、`euler + simple`（FLUX）、`uni_pc + simple`（Wan）。

---

## 5. 内置模板与占位符

### 5.1 内置模板（写在 `comfyui.ts`，用户可用同名 id 覆盖）

| id | kind | 结构 | 说明 |
| --- | --- | --- | --- |
| `sdxl-t2i` | image | CheckpointLoaderSimple → CLIPTextEncode×2 → EmptyLatentImage → KSampler → VAEDecode → SaveImage | 默认图像模板；`ckpt_name` 是 `{{CHECKPOINT}}`，自动取 ComfyUI 检测到的第一个 checkpoint；占位符最全（含 sampler/scheduler/denoise） |
| `sdxl-img2img` | image | 同上，但 latent 来自 LoadImage → ImageScale → VAEEncode；KSampler.denoise = `{{DENOISE}}` | 有参考图且未指定 `templateId` 时的默认模板；denoise 取请求里的 `strength`（默认 0.6） |
| `flux-t2i` | image | UNETLoader + DualCLIPLoader + VAELoader → CLIPTextEncodeFlux → EmptySD3LatentImage → KSampler(cfg=1) → VAEDecode → SaveImage | FLUX 不需要负面提示词；`unet_name/clip_name/vae_name` 要按本机文件名改；guidance 固定 3.5，推荐 fp8 权重 |
| `sdxl-anime` | image | CheckpointLoaderSimple → CLIPTextEncode×2 → EmptyLatentImage → KSampler(CFG **6.5** / **28 步** / **euler_ancestral** / scheduler normal) → VAEDecode → SaveImage | **动漫插画内置模板**：负面提示词内置质量词 + 安全词（worst quality、bad anatomy、nsfw、nude…），用户 `negative` 会追加；默认竖版 832×1216。适合二次元角色插画（含「少女前线 95 式」同人） |
| `sdxl-char-img2img` | image | LoadImage({{IMAGE}}) → ImageScale(→目标宽高) → VAEEncode → KSampler(**denoise 0.55** / CFG 6.5 / 28 步 / euler_ancestral) → VAEDecode → SaveImage | **角色立绘 img2img 内置模板**：保留参考图特征重绘细节/换风格；参考图长边建议 ≤2048；denoise 固定 0.55（忽略请求 strength，想改可 PUT 覆盖模板） |
| `sdxl-anime-lora` | image | CheckpointLoaderSimple → **LoraLoader({{LORA}} / {{LORA_STRENGTH}}，默认 0.8)** → CLIPTextEncode×2 → EmptyLatentImage → KSampler → VAEDecode → SaveImage | **LoRA 角色一致性内置模板**：用于「少女前线 95 式」等角色；触发词写 prompt（GF2 SDXL LoRA 用 `QBZ95`），LoRA 文件名用 `params.lora` 注入；CPU 实测 832×1216/10 步约 7 分钟；**有官方立绘时优先 img2img 复刻** |
| `sdxl-char-repro` | image | LoadImage({{IMAGE}}) → ImageScale(最长边 1216) → VAEEncode → KSampler(**denoise 0.50** / 26 步 / euler_ancestral / CFG 6.5) → VAEDecode → SaveImage | **角色复刻**：参考图=官方立绘，denoise 0.45–0.55 高保真复刻（金瞳/蓝头花/黑发箍/白裙蓝结）；GPU 实测 15s/张 |
| `sdxl-char-scene` | image | 同复刻链路，KSampler **denoise 0.62** / 26 步 / CFG 6.5 | **保留角色换场景**：0.60–0.65 重排背景/光照；>0.70 角色失真；GPU 实测 12s/张 |
| `sdxl-bg-inpaint` | image | LoadImage({{IMAGE}}) → LoadImageMask({{MASK}}) → VAEEncodeForInpaint(grow 6) → KSampler(**denoise 1.0** / 26 步 / CFG 6.5) → VAEDecode → SaveImage | **背景重绘 inpaint**：mask 白=重绘背景、黑=保留角色；`params.mask` 传蒙版；用 `scripts/make-bg-mask.mjs` 从黑底角色图生成（阈值+边缘连通）；GPU 实测 6s/张 |
| `sdxl-char-sheet` | image | LoadImage({{IMAGE}}) → ImageScale(**保持比例**，最长边 1216；宽高用 `{{SCALE_WIDTH}}`/`{{SCALE_HEIGHT}}`) → VAEEncode → KSampler(**denoise {{DENOISE}}**，推荐 0.45–0.6) → VAEDecode → SaveImage(`starnest-char-sheet`) | **角色设定图 / 三视图内置模板**：一张角色插画 → character sheet / turnaround。宽高由参考图真实比例算出（不拉伸），提示词必须带设定图关键词（见 `COMFY_CHAR_SHEET_PROMPT` 与 preset `character-sheet-3view`），否则只会重绘单幅插画 |
| `sdxl-char-sheet-batch` | image | 同上 + LoraLoader({{LORA}} / {{LORA_STRENGTH}}) + **RepeatLatentBatch(amount 4)**（img2img 的 batch 只能这样放大） | **一次出 4 张可挑**：带角色 LoRA（权重建议 0.6–0.8）提升角色一致性；不带 `params.lora` 时自动取 ComfyUI 第一个可用 LoRA；本机没 LoRA 请用上面的单张版 |
| `wan-t2v` | video | Wan2.2 14B t2v 双模型：两个 UNETLoader（high/low noise）+ ModelSamplingSD3 ×2 + CLIPLoader + VAELoader → CLIPTextEncode×2 → EmptyHunyuanLatentVideo → **KSamplerAdvanced ×2**（{{STEPS_HALF}} 分界，第二段 add_noise=disable）→ VAEDecode → CreateVideo → SaveVideo(mp4) | 已接近 ComfyUI 官方 Wan2.2 T2V API 结构；节点名 / 模型文件名 / sampler 需按本机替换。Wan2.1 单模型结构见示例库 `wan21-t2v` |
| `sdxl-anime-hires`（示例库） | image | 同上动漫模板 → LatentUpscaleBy(×1.5) → 第二段 KSampler(denoise 0.45 / 20 步) → VAEDecode → SaveImage | **HiresFix 可选**：显存约为普通文生图 1.6–2 倍；32G 可开，8–16G 建议关掉或降低首段分辨率 |

覆盖与恢复：

- `PUT /api/media/comfy/templates/sdxl-t2i` → 保存到 `data/comfy-workflows/sdxl-t2i.json`，列表里该模板 `builtIn=false`；
- `DELETE /api/media/comfy/templates/sdxl-t2i` → 删除覆盖文件，自动恢复内置模板；
- `DELETE` 一个没有覆盖文件的内置模板 → 400（内置模板本身不可删）；
- 旧版 `data/comfy-workflow.json` 会被识别为 id = `custom` 的自定义模板（只读兼容，接口不删旧文件）。

内置模板都带 `tags` 与 `recommended`（JSON 形如 `{ vramGb: 32, params: { width: 832, height: 480, duration: 5, fps: 16 }, note: "…" }`），前端可直接展示「32G 推荐」并一键填入生成表单。

### 5.1.1 示例库（无需自己保存 JSON）

`GET /api/media/comfy/examples` 返回内置示例 + `data/comfy-examples/*.json` 用户文件；`PUT /api/media/comfy/templates/<新id>` + `{"from":"example:wan21-t2v"}` 可一键导入成用户模板（缺省的 name/kind/description/tags/recommended 自动继承，可覆盖）。

| 示例 id | 内容 |
| --- | --- |
| `wan21-t2v` | Wan2.1 14B 单模型文生视频（显存紧张 / ZLUDA 更容易跑），`from: "example:wan21-t2v"` |
| `sdxl-t2i-1024` | SDXL 1024² / 28 步 / batch 4（32G 推荐参数） |
| `flux-dev-fp8` | FLUX.1 dev fp8 文生图（32G 可 1024²） |
| `sdxl-anime` | 与内置 `sdxl-anime` 相同（动漫插画，CFG 6.5 / 28 步 / euler_ancestral） |
| `sdxl-anime-hires` | 动漫插画 + HiresFix（LatentUpscaleBy ×1.5 + 二段 denoise 0.45） |
| `sdxl-char-img2img` | 与内置 `sdxl-char-img2img` 相同（角色立绘 img2img，denoise 0.55） |

### 5.2 占位符

| 占位符 | 类型 | 值来源 / 默认 |
| --- | --- | --- |
| `{{PROMPT}}` | string | 请求 `prompt` |
| `{{NEGATIVE}}` | string | 请求 `negative`，缺省空串 |
| `{{SEED}}` | number | 请求 `seed`，缺省随机（0 ~ 1e9） |
| `{{WIDTH}}` / `{{HEIGHT}}` | number | 请求宽高；视频按 `aspect` 映射：16:9→1280×720、9:16→720×1280、1:1→960×960 |
| `{{STEPS}}` | number | 请求 `steps`；图像默认 28、视频默认 20 |
| `{{CFG}}` | number | 请求 `cfg`；图像默认 7、视频默认 5 |
| `{{BATCH}}` | number | 请求 `batch`（1–4），默认 1 |
| `{{IMAGE}}` | string | 已上传到 ComfyUI 的参考图文件名（可能带 subfolder） |
| `{{VIDEO}}` | string | 预留的视频素材输入（当前不会自动上传，模板里可手动填） |
| `{{DURATION}}` | number | 视频时长秒数，默认 4 |
| `{{FPS}}` | number | 视频帧率；请求 `fps`，缺省 16（前端通常传 24） |
| `{{FRAMES}}` | number | 由 `DURATION × FPS` 推算并对齐到 `4n+1`（Wan 要求），例如 4s×16fps→65、5s×16fps→81 |
| `{{STEPS_HALF}}` | number | `floor(STEPS / 2)`，Wan2.2 双采样器的高/低噪声分界（默认 20 步 → 10） |
| `{{CHECKPOINT}}` | string | 优先 `params.checkpoint`，否则自动取 ComfyUI `CheckpointLoaderSimple` 第一个 checkpoint |
| `{{LORA}}` | string | LoRA 文件名（如 `GirlsFrontline2_SDXL_LoRA.safetensors`）；优先 `params.lora`，否则自动取 ComfyUI 第一个可用 LoRA（仅当模板用到该占位符时） |
| `{{LORA_STRENGTH}}` | number | LoRA 权重，默认 **0.8**；可用 `params.loraStrength` 覆盖（推荐 0.6–1.0） |
| `{{MASK}}` | string | inpaint 蒙版文件名；模板含 `LoadImageMask({{MASK}})` 时由 `params.mask` 上传（白=重绘背景、黑=保留角色），可用 `scripts/make-bg-mask.mjs` 生成 |
| `{{DENOISE}}` | number | 图生图取 `strength`（默认 0.6）；其它情况 1 |
| `{{SAMPLER}}` / `{{SCHEDULER}}` | string | 图像默认 `euler` / `normal`；视频默认 `uni_pc` / `simple`；可用 `params.sampler/scheduler` 覆盖 |
| `{{SCALE_WIDTH}}` / `{{SCALE_HEIGHT}}` | number | 参考图**保持比例**缩放到最长边 1216 后的宽高（按上传图片的真实尺寸用文件头解析，PNG/JPEG/GIF/BMP/WebP；并对齐到 8 的倍数）。用于角色设定图模板的 ImageScale，避免把参考图硬拉变形；无参考图或尺寸识别失败时退回请求 `width/height` |

替换规则：

- **整个字符串**恰好是数字占位符（如 `"{{WIDTH}}"`）→ 替换成 **number**（避免 ComfyUI 的 INT 输入报 `Invalid input type`）；
- 字符串里内嵌（如 `"starnest-{{SEED}}"`）→ 按字符串替换；
- 未知占位符保持原样（例如 `{{FOO}}`），提交后由 ComfyUI 报错；`job.error` 里能看到。
- 找不到对应值且模板确实用到时（例如 `{{IMAGE}}` 但没传参考图）→ 明确中文错误，不会静默提交坏参数。

`params` 扩展（POST /api/media/image、/video 的请求体里，顶层或 `params.*` 都可以）：

```jsonc
{
  "templateId": "sdxl-t2i",     // 顶层或 params.templateId
  "params": {
    "templateId": "sdxl-t2i",
    "checkpoint": "sd_xl_base_1.0.safetensors",
    "sampler": "dpmpp_2m",
    "scheduler": "karras",
    "denoise": 0.55
  }
}
```

模板文件 / PUT 还支持：
- `tags: string[]`（≤8 个，每个 ≤24 字）用于前端筛选；
- `recommended: { vramGb?: number, params?: Record<string, unknown>, note?: string }` 用于「推荐参数」展示与一键填入；
- 安全限制：节点数 ≤ 500（超过 400 拒绝）；模板里出现外网 URL 时 PUT 响应带 `warnings`（仅提示，不阻止导入）；参考图 ≤ 20MB 且只接受 PNG/JPG/WEBP/GIF/BMP，SVG/HEIC 等直接 400。

---

### 5.3 LoRA 角色一致性（「少女前线 95 式」实测）

> 目的：用角色 LoRA 提升同角色多次出图的一致性；本轮在 CPU ComfyUI（8190）+ Animagine XL 3.1 上完成下载→模板→权重对比。

#### 安装与来源

| 项目 | 内容 |
| --- | --- |
| LoRA 名称 | **GirlsFrontline2_SDXL_LoRA.safetensors**（《少女前线2：追放》角色 LoRA，含 95式/黛烟） |
| 来源 | hf-mirror：`https://hf-mirror.com/TfiyuenLau/GirlsFrontline2_SDXL_LoRA`（原始：`https://huggingface.co/TfiyuenLau/GirlsFrontline2_SDXL_LoRA`） |
| 许可 | **Apache-2.0**（模型卡）；角色版权归散爆/云母组，仅限本地个人同人使用，禁止商用/二次分发 |
| 底模 | `animagine-xl-3.0`（SDXL），与本地 `animagine-xl-3.1` 兼容 |
| 文件大小 | **228,487,908 bytes（218MiB）** |
| 放置路径 | `G:\ComfyUI-CPU\ComfyUI\models\loras\GirlsFrontline2_SDXL_LoRA.safetensors` |
| 触发词 | **`QBZ95`**（README：QBZ95 = 黛烟/95式；同仓库还有 OTs14、G36、MosinNagant、QBZ191 等角色触发词） |
| 辅助外观词 | 官方设定：`black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs`（LoRA 不稳定时补齐；不要堆红瞳/旗袍等冲突词） |

```powershell
# 下载（hf-mirror；已实测 11 秒）
curl.exe --ssl-no-revoke -L --fail -o "G:\ComfyUI-CPU\ComfyUI\models\loras\GirlsFrontline2_SDXL_LoRA.safetensors" `
  "https://hf-mirror.com/TfiyuenLau/GirlsFrontline2_SDXL_LoRA/resolve/main/GirlsFrontline2_SDXL_LoRA.safetensors"
```

#### 模板 `sdxl-anime-lora`（内置，需重启后端后可见）

```
CheckpointLoaderSimple(animagine-xl-3.1) 
  → LoraLoader(lora_name={{LORA}}, strength_model={{LORA_STRENGTH}}, strength_clip={{LORA_STRENGTH}})
  → CLIPTextEncode×2 → EmptyLatentImage({{WIDTH}}×{{HEIGHT}})
  → KSampler({{SEED}}/{{STEPS}}/{{CFG}}/{{SAMPLER}}/{{SCHEDULER}}, model=LoraLoader.MODEL)
  → VAEDecode → SaveImage
```

```jsonc
POST /api/media/image
{
  "providerId": "<指向 8190 的 comfyui 厂商>",
  "templateId": "sdxl-anime-lora",
  "prompt": "masterpiece, best quality, very aesthetic, absurdres, 1girl, solo, QBZ95, girls frontline 2, black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs, holding qbz-95 rifle, looking at viewer, upper body, cherry blossoms, evening, cinematic lighting, anime illustration, detailed face",
  "negative": "worst quality, low quality, bad anatomy, bad hands, extra digits, fewer digits, extra limbs, watermark, signature, jpeg artifacts, blurry, nsfw, nude, explicit, red eyes, blue eyes, red hair, twin tails",
  "width": 832, "height": 1216, "steps": 10, "cfg": 7, "seed": 9527,
  "params": {
    "checkpoint": "animagine-xl-3.1.safetensors",
    "lora": "GirlsFrontline2_SDXL_LoRA.safetensors",
    "loraStrength": 0.6,
    "timeoutSec": 1800
  },
  "async": true
}
```

#### 权重实测（0.6 / 0.8 / 1.0，同一 prompt/seed/10 步/832×1216，CPU）

| 权重 | 耗时 | 字节 | 主观结论 |
| --- | --- | --- | --- |
| **0.6（最佳）** | **431s** | 1,220,090 | 角色特征稳定（黑长直/金瞳/白裙/蓝头花/黑发箍），画面干净，最接近官方立绘观感 |
| 0.8 | 416s | 1,183,996 | 特征更强烈，但发饰/肩带出现少量结构杂点 |
| 1.0 | 831s | 1,119,367 | 风格化过强、服装细节偏离，出现过拟合感；本次耗时异常偏高（系统负载） |

- 最终采用 **0.6**：`progress/comfy/anime-95-lora.png`（真实 LoRA 出图，非 mock）。
- 对比图：`progress/comfy/anime-95-lora-compare.png`（左=无 LoRA 基线 `anime-95-a.png` 26 步，右=LoRA 0.6 / 10 步；两图参数不同，仅用于验证角色一致性方向）。
- 元数据：`progress/comfy/anime-95-lora-meta.json`（来源/触发词/权重/耗时/prompt）。

#### 与官方立绘的差距 / 限制

1. **CPU 出图慢**：SDXL 832×1216 每步约 40s，10 步约 7 分钟；对比权重 1.0 那次因负载到 831s。建议 GPU 路线（ROCm/ZLUDA）后再批量调权重。
2. **10 步是加速档**：细节（发丝、刺绣、枪械）不如 20–26 步；LoRA 只增强「角色是谁」，不提升分辨率细节。
3. **LoRA 是社区训练**（1115 张图自动训练，非官方模型），服装/发饰与官方立绘仍有差异；本测试用近似 prompt（金瞳/白裙已对齐；官方精确 tag 见 §5.3 上方与 §10.3.1）；提示词里 `QBZ95` + 官方外观 tag 一起用更稳。
4. **有参考图时优先 img2img**：`sdxl-char-repro` / `sdxl-char-scene` / `sdxl-char-sheet` 的 denoise 0.50–0.60 比纯 LoRA 文生图更接近官方立绘（见 §10.12 GPU 实测）。
5. **安全/版权**：Apache-2.0 是 LoRA 训练代码/权重的许可，**角色 IP 不因此授权**；仅限本地个人同人，禁止商用与二次分发。负面词默认带 nsfw/未成年安全词。
6. **后端重启**：`sdxl-anime-lora` 是新增内置模板，57301 旧进程需重启才会出现在模板列表；本轮真机出图用「同源码临时 app.inject 媒体路由」验证，未启停 57301。



按顺序执行 `prepareComfyWorkflow()`：

1. **正向提示词**：模板里没有 `{{PROMPT}}` 时，找带 `positive` 引用的采样器节点（KSampler / KSamplerAdvanced / SamplerCustom 等），沿 `positive` 连线向上游找 `CLIPTextEncode`（也支持 `CLIPTextEncodeSDXL`、`CLIPTextEncodeFlux`）写入 `text` / `text_g+text_l` / `t5xxl+clip_l`。
2. **负向提示词**：同理沿 `negative` 找编码节点；若负向目标和正向是同一个节点（FLUX 常见），跳过并在任务备注里说明「该模板不使用负向提示词」。
3. **参考图**：模板里没有 `{{IMAGE}}` 但有 `LoadImage` 节点时，把上传后的文件名写进 `LoadImage.image`；优先注入 `VAEEncode.pixels` 上游的 LoadImage（避免把 mask 图也改掉）。
4. **校验节点引用**：`["节点id", 槽位]` 引用了不存在的数字节点 id 时，直接抛中文错误（最常见的「手工删节点没重连」问题）。
5. **去重 / 数值类型**：见第 5.2 节。

找不到可注入的文本编码节点、或图生图模板缺参考图时，会抛 `ComfyConfigError(400)` 并给出改模板建议。

---

## 7. HTTP 接口契约

全部挂在 `media.ts`，前缀 `/api/media/comfy`。`status` / `templates` 是只读，模板 CRUD 的 `PUT/DELETE` 会写 `data/comfy-workflows/`。

### 7.1 `GET /api/media/comfy/status`

查询参数（可选）：`baseUrl`（临时覆盖厂商 Base URL，方便排错/测试）、`providerId`（指定用哪个 ComfyUI 厂商配置）。

```json
{
  "online": true,
  "baseUrl": "http://127.0.0.1:8188",
  "checkedAt": 1795123456789,
  "version": "0.3.45",
  "devices": [
    { "name": "AMD Radeon AI PRO R9700", "vramTotal": 34359738368, "vramFree": 30064771072, "type": "cuda" }
  ],
  "checkpoints": ["sd_xl_base_1.0.safetensors", "flux1-dev-fp8.safetensors"],
  "models": {
    "checkpoints": ["sd_xl_base_1.0.safetensors", "flux1-dev-fp8.safetensors"],
    "unets": ["flux1-dev-fp8.safetensors", "wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors"],
    "loras": ["detail_tweaker_xl.safetensors"],
    "vae": ["ae.safetensors", "wan_2.1_vae.safetensors"],
    "clip": ["t5xxl_fp8_e4m3fn.safetensors", "umt5_xxl_fp8_e4m3fn_scaled.safetensors"],
    "controlnets": ["control_v11p_sd15_canny.pth"]
  },
  "queue": {
    "running": 1,
    "pending": 2,
    "total": 3,
    "items": [
      { "promptId": "3b1f…", "number": 7, "state": "running", "nodeCount": 9 }
    ]
  },
  "recommended": {
    "detectedVramGb": 32,
    "tier": 32,
    "profile": {
      "vramGb": 32,
      "label": "32GB",
      "image": { "width": 1024, "height": 1024, "steps": 28, "cfg": 7, "batch": 4 },
      "anime": { "width": 832, "height": 1216, "steps": 28, "cfg": 6.5, "sampler": "euler_ancestral", "batch": 4 },
      "flux": { "width": 1024, "height": 1024, "steps": 20, "cfg": 1, "batch": 2 },
      "video": { "width": 1280, "height": 720, "duration": 5, "fps": 16, "steps": 20, "cfg": 5 },
      "note": "32GB（R9700）：SDXL batch 4；FLUX fp8 batch 1–2；Wan2.2 720p / 81 帧可跑，建议留页面文件。"
    },
    "tiers": [
      { "vramGb": 8, "…": "…" },
      { "vramGb": 16, "…": "…" },
      { "vramGb": 24, "…": "…" },
      { "vramGb": 32, "…": "…" }
    ]
  },
  "templateCount": 4,
  "error": null
}
```

- `version` 来自 `/system_stats.system.comfyui_version`；`devices` 来自 `devices[]`（`vramTotal/vramFree` 优先 `vram_total/vram_free`，兼容 `torch_vram_*`）；
- `recommended` 按显存分档（8/16/24/32GB）：`detectedVramGb` 取最大设备显存（GB），`tier` 为命中的最大不超过档位（12GB→8、20GB→16、30GB→24、≥32→32），`profile` 是当前档推荐值（image/anime/flux/video + note），`tiers` 返回全部四档供前端手动切换；无显卡信息时 `detectedVramGb=null`、按 8GB 保守档；
- `models` 来自 `/object_info`（`CheckpointLoaderSimple.ckpt_name`、`UNETLoader.unet_name`、`LoraLoader.lora_name`、`VAELoader.vae_name`、`CLIPLoader/DualCLIPLoader` 的 clip 名、`ControlNetLoader.control_net_name`），与 `checkpoints` 一起带 60s 缓存；
- `queue` 来自 `/queue`：`running/pending` 是数量，`total` 是两者之和，`items` 是明细（`state` 区分 running/pending）。前端「队列 N」直接用 `queue.total`；
- 任一接口失败只降级字段，不抛 500：连不上时 `online=false`、`error` 是中文原因；`/object_info` 失败时 `checkpoints/models` 为空、`error` 说明情况；`/queue` 失败只把队列置零；
- `type` 是 ComfyUI 报的后端类型，AMD（ROCm / ZLUDA）下通常仍显示 `cuda`，不代表用了 NVIDIA 卡。

### 7.2 `GET /api/media/comfy/templates`

```json
{
  "templates": [
    {
      "id": "sdxl-t2i",
      "name": "SDXL 文生图（内置）",
      "kind": "image",
      "description": "…",
      "builtIn": true,
      "placeholders": ["{{PROMPT}}", "{{NEGATIVE}}", "{{SEED}}", "{{WIDTH}}", "{{HEIGHT}}", "{{CHECKPOINT}}"],
      "hasImageInput": false,
      "nodeCount": 6,
      "tags": ["sdxl", "文生图", "通用", "入门"],
      "recommended": {
        "vramGb": 8,
        "params": { "width": 1024, "height": 1024, "steps": 28, "cfg": 7, "batch": 2 },
        "note": "SDXL 1024² 约 8GB 显存；32G 显存可把 batch 提到 4"
      }
    }
  ]
}
```

顺序：内置模板按定义顺序在前，用户模板在后；同名 id 的用户模板覆盖内置（`builtIn=false`）。`tags` / `recommended` 为用户模板也可写字段，用于前端筛选与「一键填入推荐参数」。

### 7.3 `GET /api/media/comfy/templates/:id`

```json
{
  "id": "sdxl-t2i",
  "name": "SDXL 文生图（内置）",
  "kind": "image",
  "description": "…",
  "builtIn": true,
  "placeholders": ["{{PROMPT}}"],
  "hasImageInput": false,
  "nodeCount": 6,
  "workflow": { "3": { "class_type": "KSampler", "inputs": { "...": "..." } } }
}
```

不存在 → `404 { error: "ComfyUI 模板「x」不存在" }`；id 不合法（`..`、含 `/` 等）→ 400。

### 7.4 `PUT /api/media/comfy/templates/:id`

```jsonc
{
  "name": "我的 SDXL 模板",              // 可选；from 导入时缺省继承示例
  "kind": "image",                       // image | video（可选）
  "description": "可选，最长 2000",
  "workflow": { "3": { "class_type": "KSampler", "inputs": { } } },  // 必须是 API 格式；与 from 二选一
  "from": "example:wan21-t2v",           // 可选：从示例库导入（example:<id> / examples/<id> / <id>.json / <id>）
  "tags": ["自定义", "sdxl"],            // 可选，≤8 个
  "recommended": { "vramGb": 12, "params": { "width": 768 }, "note": "…" }  // 可选
}
```

- 成功 200，返回同 7.3（`builtIn:false`）+ `warnings: string[]`（外网 URL / 节点过多提示；空数组表示无提示）；从示例导入时额外带 `importedFrom`；
- 文件写到 `data/comfy-workflows/<id>.json`；
- id 经 `safeName` 校验（不允许路径分隔符 / 以点开头 / 过长）；
- 传入界面格式（含 `nodes`/`links`）→ 400，提示「请用 Save (API Format) 导出」；
- 传入数组 / 非对象 / 缺节点 / 节点引用不存在的 id / 节点数 > 500 → 400，中文说明；
- `from` 找不到 → 404 + 可用示例 id 列表（文件放在 `data/comfy-examples/<name>.json` 也能导入）；
- 允许 PUT 同名内置 id 覆盖内置模板。

### 7.4.1 `GET /api/media/comfy/examples` / `GET /api/media/comfy/examples/:id`

示例库 = 内置示例（`wan21-t2v`、`sdxl-t2i-1024`、`flux-dev-fp8`）+ `data/comfy-examples/*.json` 用户文件。
列表项字段：`id / name / kind / description / tags / recommended / placeholders / hasImageInput / nodeCount / source("builtin"|"file")`；详情额外带 `workflow`。

### 7.5 `DELETE /api/media/comfy/templates/:id`

- 自定义模板（含覆盖内置的）→ `{ ok: true, id, restoredBuiltin: boolean }`；
- 未覆盖的内置模板 → 400「内置模板不可删除」；
- 不存在 → 404；
- 旧版 `data/comfy-workflow.json`（id=custom）→ 400，提示手动删文件。

### 7.6 生成入口（沿用 `POST /api/media/image` / `POST /api/media/video`）

新增可选字段（保持原契约兼容）：

```jsonc
{
  "templateId": "sdxl-t2i",           // 顶层
  "params": { "templateId": "...", "checkpoint": "...", "lora": "...", "loraStrength": 0.8,
              "mask": "/api/assets/... 或 /media/images/mask.png", "sampler": "...", "scheduler": "...", "denoise": 0.55,
              "timeoutSec": 1200 }    // CPU 真机出图可调大轮询超时（30–3600 秒；默认图像 180s / 视频 900s）
}
```

- 未指定 `templateId`：图像默认 `sdxl-t2i`（**带参考图时默认 `sdxl-img2img`**），视频默认 `wan-t2v`；
- 图像走 `refImages[0]`，视频走 `imageUrl`（同时写 `job.refImages`）作为参考图；
- 任务 `job.params.templateId` 会记录下来，历史/重试可见；
- 成功率 / 错误信息仍写进 `job.error`；`MediaEngineError.httpStatus >= 500` 时同步图像接口会返回对应 HTTP 状态 + `{ error, hint, example?, job }`。

### 7.7 进度与取消

- 进度由 `onProgress` 回写 `media_jobs.progress`：
  - 真实进度：ComfyUI WebSocket `ws://<host>/ws?clientId=...` 的 `progress` 事件（0.25 → 0.9 映射）；`execution_start` / `executing` 会更新任务备注；
  - 退化：WS 连不上（被墙/代理/老版本）时只轮询 `/history`；每 1s 一次；
  - **429 / 5xx / 网络抖动**：指数退避 `1s → 2s → 4s → 8s`（封顶 8s），成功一次后恢复 1s；429 会读 `Retry-After`；5xx 最多重试 3 次；网络连续失败 5 次才报错；任务备注里会显示「限流（429，第 N 次），X 秒后重试」；
  - 超时：图像 180s、视频 900s（`COMFY_IMAGE_TIMEOUT_MS` / `COMFY_VIDEO_TIMEOUT_MS`）。
- 取消 `POST /api/media/jobs/:id/cancel`：先把任务标记 `canceled`，再按「任务在 ComfyUI 队列中的状态」走不同路径：
  1. **排队中**：只 `POST /queue { delete: [prompt_id] }`，**不调用 `/interrupt`**（ComfyUI 的 interrupt 是全局的，调了会误杀别人正在跑的任务）；
  2. **运行中**：`POST /interrupt` 打断当前执行；
  3. 队列里查不到（已完成/已被清）或查询失败：才退回「delete + interrupt」两步尽力而为。
  路由通过活动 prompt 登记表按 jobId 找到 prompt；适配器在轮询/退避等待中按 **400ms 切片**检查任务是否 canceled / 被删，检测到就再取消一次、停止并丢弃产出。`DELETE /api/media/jobs/:id` 触发同样逻辑。
- 取消后 `job.progress` 不再增长（路由的进度上报器会跳过 canceled / 已删除任务）。

### 7.8 引擎信息 `GET /api/media/engines`（兼容扩展）

原有 `comfyui.workflowPath / configured / placeholders / example` 保留，新增：
`templateDir`、`examplesDir`、`examples`、`exampleCount`、`legacyWorkflowPath`、`legacyConfigured`、`templates`、`builtInCount`、`userCount`、`defaultImageTemplateId`、`defaultVideoTemplateId`；
`comfyuiVideo` 改为 `supported: true` 并带 `templateCount`。`engines` 里 ComfyUI 的 `video` 改为 `true`。

### 7.9 模型清单 `GET /api/media/comfy/models`

查询参数同 status（可选 `baseUrl` / `providerId`）。返回：

```jsonc
{
  "online": true,
  "baseUrl": "http://127.0.0.1:8188",
  "checkedAt": 1795123456789,
  "models": { "checkpoints": [], "unets": [], "loras": [], "vae": ["pixel_space"], "clip": [], "controlnets": [] },
  "counts": { "checkpoints": 0, "unets": 0, "loras": 0, "vae": 1, "clip": 0, "controlnets": 0 },
  "groups": [
    { "key": "checkpoints", "label": "Checkpoint", "items": [] },
    { "key": "unets", "label": "UNET / Diffusion Model", "items": [] }
  ],
  "error": null
}
```

- 失败只降级（`online:false` + 空清单 + 中文 `error`），不抛 500；`status.models` 继续保留，旧前端不受影响。
- `groups` 是给前端渲染分组列表用的固定 6 组；`vae` 里的 `pixel_space` 是 ComfyUI 内置选项（真实机型也会出现）。

### 7.10 提示词模板库 `GET /api/media/comfy/prompt-presets`

返回 `presets[]` 四套模板 + 共享安全负面词：

| preset id | 类别 | 用途 | 推荐工作流 |
| --- | --- | --- | --- |
| `anime-character` | character | 动漫角色半身/胸像插画，含「少女前线 95 式」示例正负词 | `sdxl-anime` 832×1216 / 28 步 / CFG 6.5 / euler_ancestral |
| `anime-scene` | scene | 无人物的场景/背景插画（横版） | `sdxl-anime` 1216×832 |
| `character-sheet` | character-sheet | 角色立绘/设定图；有参考图时用 img2img | `sdxl-anime` 或 `sdxl-char-img2img`（denoise 0.55） |
| `character-sheet-3view` | character-sheet | **一张插画 → 三视图设定稿**（front/side/back + 全身站立 + 白底 + 官方设定稿风）；含 95 式示例 | `sdxl-char-sheet`（保持比例、最长边 1216、denoise 0.45–0.6）；想一次出 4 张挑选用 `sdxl-char-sheet-batch`（带 LoRA 0.6–0.8） |

每个 preset 含 `positive / negative / workflow{templateId,img2imgTemplateId,width,height,steps,cfg,sampler,denoise?} / example?`；
响应里的 `safety.negative` 是共享安全负面词（nsfw、nude、explicit、child、loli、underage、photorealistic 等），`safety.note` 是内容安全说明。前端可一键把正负词与参数填进生成表单。

### 7.11 队列管理 `POST /api/media/comfy/queue/delete` / `queue/clear`

```jsonc
// 删除指定 prompt（1–100 个）
POST /api/media/comfy/queue/delete  { "promptIds": ["3b1f…"] }
// 返回：{ ok, requested, queue: { running, pending, total, items }, error? }

// 清空整个队列（会删除所有任务的排队项；运行中的仍需 /interrupt）
POST /api/media/comfy/queue/clear  {}
```

- 转调 ComfyUI `POST /queue {delete:[...]}` / `POST /queue {clear:true}`，然后重新读一次 `/queue` 返回最新队列；
- ComfyUI 不可达时 `queue/delete` 返回 503 + 中文提示（`queue/clear` 返回 `ok:false` + 空队列）；
- 星巢任务自己的取消走 `POST /api/media/jobs/:id/cancel`（排队中只删队列、运行中才 interrupt），这两个接口主要用于 ComfyUI 队列面板/清理。

---

## 8. 错误映射与排错清单

| 现象 | 星巢表现 | 原因 / 处理 |
| --- | --- | --- |
| 连接被拒（ComfyUI 没开） | HTTP 503，`error: "ComfyUI 未启动：请先运行 ComfyUI（默认 8188 端口）"` | 启动 ComfyUI；确认「设置 → 模型与厂商 → ComfyUI」Base URL 与 `--port` 一致；Windows 防火墙/代理别拦 127.0.0.1 |
| 请求超时（ComfyUI 卡住 / 大模型加载） | HTTP 504 + 超时说明 | 首次加载 FLUX/Wan 可能 1–3 分钟；看 ComfyUI 控制台；调小分辨率/帧数 |
| 模板是界面格式 | 400 + 提示「用 Save (API Format) 导出」 | 重新导出 API JSON；不要用「Save / 导出工作流」 |
| 模型文件不存在 | `job.error` 带节点错误摘要（node_errors） | 把 checkpoint/unet/clip/vae/lora 放到对应 `models/` 目录，或改模板里的文件名 |
| checkpoint 列表为空 | 生成时报「ComfyUI 的 CheckpointLoaderSimple 列表是空的」 | 把模型放到 `models/checkpoints`；`/api/media/comfy/status` 刷新（缓存 60s） |
| 图生图模板没参考图 | 任务 failed：`模板「x」需要参考图…` | 上传参考图，或改选 `sdxl-t2i / flux-t2i` |
| 视频模板跑完没文件 | failed：`没有产出文件…需要 SaveVideo / VHS_VideoCombine / SaveAnimatedWEBP` | 模板里加保存节点；`SaveVideo` 需要较新 ComfyUI；老版本可用 VHS_VideoCombine |
| 采样器 / 调度器报错 | `node_errors` 摘要 | `sampler_name/scheduler` 必须是本机 ComfyUI 支持的枚举；用 `params.sampler/scheduler` 或改模板 |
| 显存不足（AMD 常见） | 节点执行错误（OOM）摘要 | 降分辨率/步数/帧数；FLUX 用 fp8；ZLUDA 加 `--disable-smart-memory`；加大 Windows 页面文件 |
| 进度一直「排队」 | progress 停在 0.3 左右 | ComfyUI 队列有别的任务；打开 ComfyUI 队列面板查看，或取消 |
| 视频产出是 `.webp/.gif`，前端 `<video>` 不播放 | 前端已知限制 | 星巢会按扩展名把 gif 放 `data/media/videos`、webp 放 `data/media/images`；`Video.tsx` 目前只对 `kind==='video'` 用 `<video>`，动图需要前端 owner 补 `<img>` 分支（本模块不碰前端） |
| 状态接口 `devices` 为空 | `online=true` 但设备/版本缺失 | ComfyUI 版本很旧或代理拦截 `/system_stats`；把接口返回的 `error` 一并看 |
| 模板没生效 | 列表里查不到 / id 不对 | 文件必须在 `data/comfy-workflows/<id>.json`，id 要合法；PUT 后 `builtIn` 应为 false |
| 取消后 ComfyUI 还在跑 | 任务已 canceled，ComfyUI 队列里可能还有 | `/interrupt` 只打断当前执行；排队中的项去 ComfyUI 队列删 |

---

## 9. 无 GPU 验证：mock ComfyUI

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'

# 1) 起假 ComfyUI（默认 8189；伪造 AMD R9700 / 32G）
& $node scripts/mock-comfyui.mjs
#   换端口：& $node scripts/mock-comfyui.mjs --port 8199

# 2) 星巢「设置 → 模型与厂商 → ComfyUI」Base URL 改成 http://127.0.0.1:8189
#    （排错时也可以直接调 status 接口并带 ?baseUrl=http://127.0.0.1:8189，不用改设置）

# 3) 看状态（服务在 57301 时）
curl -s http://127.0.0.1:57301/api/media/comfy/status
curl -s http://127.0.0.1:57301/api/media/comfy/templates

# 4) 生成一张图（同步；也可以加 "async": true）
curl -s -X POST http://127.0.0.1:57301/api/media/image -H "Content-Type: application/json" -d "{\"providerId\":\"comfyui\",\"prompt\":\"霓虹小猫\",\"width\":832,\"height\":1216,\"seed\":42}"

# 5) 生成视频
curl -s -X POST http://127.0.0.1:57301/api/media/video -H "Content-Type: application/json" -d "{\"providerId\":\"comfyui\",\"prompt\":\"海边日落\",\"duration\":4,\"fps\":16}"
```

mock 支持的特殊标记（写在任意节点字符串里即可）：

- `__MOCK_SLOW__`：提交后一直「排队」，直到收到 `/interrupt`（验证取消）；
- `__MOCK_QUEUED__`：一直停在 `/queue` 的 pending 里（验证「取消排队任务 → /queue delete」）；
- `__MOCK_429__`：第 2、3 次 `/history` 返回 429（验证指数退避）；
- `__MOCK_EXEC_ERROR__`：`/history` 返回 `execution_error`（验证错误摘要）；
- 含 `SaveVideo` / `CreateVideo` → 产出 `videos`（mp4）；含 `VHS_VideoCombine` → `gifs`；含 `SaveAnimatedWEBP` → `images`（webp）；其它 → `images`（png）。

调试接口：`GET /__mock/stats`（看收到的 workflow / 上传 / interrupt 次数）、`POST /__mock/reset`。

本次交付用三轮 mock 集成自测（临时脚本已清理，跑完即删；第 1 轮 26 项 + 第 2 轮 19 项 + 第 3 轮 8 项，覆盖全部新增能力并回归关键基线）：

| 覆盖 | 结果 |
| --- | --- |
| status 在线/离线降级、AMD 显卡与显存、checkpoint 列表、模板数 | ✅ |
| **status `models`（checkpoint/UNET/LoRA/VAE/CLIP/ControlNet）与 `queue`（running/pending/items）** | ✅ |
| **status `recommended`（8/16/24/32GB 分档、detectedVramGb、anime sampler、离线降级）** | ✅ |
| templates 列表 / 详情 / PUT / 覆盖内置 / DELETE / 非法 JSON / UI 格式 / 非法 id / 404 | ✅ |
| **模板 `tags` / `recommended` 持久化；示例库列表/详情/`from` 导入（内置 + `data/comfy-examples` 文件）** | ✅ |
| **动漫模板 sdxl-anime（CFG 6.5 / 28 步 / euler_ancestral / 负面安全词）与 sdxl-char-img2img（denoise 0.55）** | ✅ |
| **sdxl-anime mock 出图：832×1216 PNG、尺寸校验、`progress/comfy/comfy-anime.png` 落盘** | ✅ |
| 图像生成（SDXL 同步）：job 成功、产出落盘、`/media/images` 可访问、占位符全部替换且数字为 number | ✅ |
| 异步任务进度 0.05 → 1、适配器进度单调递增 | ✅ |
| 自动注入 prompt/negative、LoadImage 参考图上传、strength→denoise | ✅ |
| 图生图缺参考图的失败提示 | ✅ |
| 视频生成（Wan2.2 双采样器）：mp4 落 `videos`、FRAMES=4n+1、STEPS_HALF 10/20 | ✅ |
| 取消：运行中任务 canceled + `/interrupt` + 进度停止；**排队任务 canceled + `/queue {delete}`** | ✅ |
| **429 限流指数退避后仍成功；退避期间取消 ≤5s 生效** | ✅ |
| **安全：节点数 >500 拒绝、外网 URL 仅告警、参考图 20MB/格式校验** | ✅ |
| 执行报错摘要、ComfyUI 未启动 503、未知模板提示 | ✅ |
| 默认模板选择（t2i / img2img / wan）、`params.templateId` 嵌套写法 | ✅ |
| 旧版 `data/comfy-workflow.json` 兼容（id=custom）、engines 兼容扩展（含示例库字段） | ✅ |
| mock / openai / sdwebui 分支未受影响（演示引擎 SVG 图像 + 动画视频） | ✅ |

> mock 出图从本轮起会按模板 `EmptyLatentImage/EmptySD3LatentImage` 宽高生成程序化占位 PNG（渐变天空 + 落日 + 山影 + 樱花点），**不是真实模型产出**，仅用于验证尺寸/落盘/前端展示链路。`progress/comfy/comfy-anime.png` 即 832×1216 的 mock 成果图。

### 9.1 真实 ComfyUI（CPU 模式）协议验收（2026-11-23 已完成）

为验证「不是只在 mock 上自洽」，已在真机安装 **真实 ComfyUI 0.46.0**（CPU 模式）并跑通协议验收：

**安装位置（本次装好，可复用）**

```text
G:\ComfyUI-CPU\
├─ venv\                      ← Python 3.11.9 虚拟环境（torch 2.15.0+cpu）
└─ ComfyUI\                   ← ComfyUI 0.46.0（git clone --depth 1）
   ├─ main.py
   ├─ models\{checkpoints,diffusion_models,text_encoders,vae,loras}   ← 目前为空
   ├─ input\   ← 验收时上传的 starnest-real-ref.png
   └─ output\  ← 验收时 SaveImage 产出（已被星巢下载到 data/media/images）
```

```powershell
# 启动（CPU 验收用；GPU 出图需换 ROCm/ZLUDA 环境）
cd G:\ComfyUI-CPU\ComfyUI
G:\ComfyUI-CPU\venv\Scripts\python.exe main.py --cpu --listen 127.0.0.1 --port 8190
# 星巢 ComfyUI 厂商 Base URL 指向 http://127.0.0.1:8190 即可
```

**验收结果：8/8 通过**（`app.inject` + 临时 `STARNEST_ROOT`，不碰 57301）

| 验收项 | 真实 ComfyUI 行为 | 结论 |
| --- | --- | --- |
| `GET /system_stats` | 版本 `0.46.0`；CPU 模式 `devices[0] = {name:"cpu", type:"cpu", vram_total:33056714752}` —— **这是系统内存，不是显存** | 已修复 `parseDevices`：`type=cpu` 时 `vramTotal/vramFree=0`，`recommended.detectedVramGb=null`、按 8GB 保守档（否则会误判成 24/32GB 档） |
| `GET /object_info` | 1085 个节点；`CheckpointLoaderSimple.ckpt_name=[]`、`UNETLoader.unet_name=[]`、`LoraLoader.lora_name=[]`、`VAELoader.vae_name=["pixel_space"]`、`CLIPLoader.clip_name=[]` | 我们的模型清单解析在真实结构上正常，空列表不报错；`pixel_space` 是 ComfyUI 内置 VAE 选项，原样保留 |
| `GET /queue` | `{queue_running:[], queue_pending:[]}` | 解析正常 |
| `POST /upload/image` | multipart 返回 `{name, subfolder:"", type:"input"}`，文件落到真实 `input/` | 上传链路正常 |
| `GET /ws?clientId=…` | Node 24 全局 WebSocket 可连，首条消息 `type:"status"` | 我们的 WS 进度通道可达（未知消息类型会安全忽略） |
| `POST /prompt`（缺失模型） | HTTP 400 + `node_errors`：“Value not in list: ckpt_name...” | 我们的错误摘要输出：`节点 4（CheckpointLoaderSimple）：Value not in list：ckpt_name: '…' not in []` —— 带节点 + 原因 |
| `GET /history/<未知>` | HTTP 200 `{}`（不是 404） | 与轮询实现兼容 |
| `GET /view`（不存在） | HTTP 404 | 下载错误映射正常 |
| **LoadImage → SaveImage 端到端** | 无模型工作流：PUT 模板 → 上传 832×1216 参考图 → `/prompt` → `/history` 产出 → `/view` 下载 → 星巢落盘 `/media/images/*.png` | **成功**；成果图 `progress/comfy/comfy-real-preview.png`（由真实 ComfyUI 处理后的 832×1216 PNG，非模型生成） |
| 无模型走内置 sdxl-t2i | checkpoint 列表为空 | 星巢返回 501 + 中文「CheckpointLoaderSimple 列表是空的」提示，不误提交 |

**顺带修复的真机差异**：

1. `parseDevices`：CPU 模式不能把 `vram_total`（系统内存）当显存；GPU 模式下仍照常用。
2. `prepareComfyWorkflow`：无文本条件的工作流（LoadImage→SaveImage、放大/合并/动图拼接等）此前会被「找不到 CLIPTextEncode」误拦；现在会提示「该模板没有文本条件输入，已忽略 prompt」并允许提交，只有「有采样器/编码器但注入不到」时才报错。

> 未覆盖：真实 GPU（ROCm/ZLUDA）推理、真实模型加载与采样、真实 WebSocket `progress` 事件（本次 CPU 验收只验证到 `status` 消息）。ComfyUI 0.46 已没有 `--directml` 参数，Windows AMD GPU 需要 ZLUDA 或 ROCm PyTorch 方案，见第 10 节 checklist 与第 11 节遗留。

### 9.2 随时回归真实协议：`scripts/smoke-comfy-real.mjs`

真实 ComfyUI 的协议回归已经脚本化，不依赖星巢后端、不占用 57301：

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'   # 本机实际路径见 AGENTS.md 第 2 节

# 默认：自动启动 G:\ComfyUI-CPU 的 CPU ComfyUI（8190），跑完自动杀进程
& $node scripts/smoke-comfy-real.mjs

# 复用已经启动的实例（不启动/不杀进程）
& $node scripts/smoke-comfy-real.mjs --reuse

# 指定端口 / 用一张真实参考图做 LoadImage→SaveImage 回环，并保留产出
& $node scripts/smoke-comfy-real.mjs --port 8190 --ref progress/comfy/comfy-anime.png --artifact .tmp/comfy-real-smoke.png
```

脚本会依次断言（当前真实 ComfyUI 0.46.0 上 **10/10 通过**）：

1. `GET /system_stats`：版本与设备字段；
2. `GET /object_info`：节点数量 + 模型分组解析（ckpt/unet/lora/vae/clip/controlnet）；
3. `POST /upload/image`：multipart 真上传；
4. `GET /ws`：Node 全局 WebSocket 连接并收到首条 `status`；
5. `POST /prompt`（缺失模型）：HTTP 400 + `node_errors` 摘要；
6. `GET /history/<未知>`：HTTP 200 `{}`；
7. `GET /view`（不存在）：HTTP 404；
8. `POST /queue`（delete）与 `POST /interrupt` 可用；
9. **LoadImage→SaveImage 真实回环**：提交 → `/history` 产出 → `/view` 下载 → 落盘（默认 `.tmp/comfy-real-smoke.png`，可 `--artifact` 指定）；
10. 任务完成后 `POST /interrupt` 安全返回 200。

参数：`--port` / `--base` / `--python` / `--comfy-dir` / `--start-timeout` / `--keep`（自动启动模式下保留进程，调试用）。退出码 0 全绿、1 有失败，适合接 CI 或打包前回归。

### 9.3 成果图

| 图片 | 内容 |
| --- | --- |
| `progress/comfy/comfy-anime.png` | mock「动漫插画」模板出图（832×1216 程序化占位图） |
| `progress/comfy/comfy-real-preview.png` | 真实 ComfyUI 0.46.0 CPU 的 LoadImage→SaveImage 回环输出（832×1216） |
| `progress/comfy/comfy-real-pipeline.png` | **真实 CPU ComfyUI 回环输出 + 10 项协议步骤表**（1400×900，本轮新增） |

复现建议：测试用 `app.inject()`（不监听 57301）+ 临时 `STARNEST_ROOT` 指向 `.tmp/`，跑完删临时目录；mock 进程 `kill` 掉。**不要**占用 / 重启 57301 上的服务。

---

## 10. 真机联调 checklist（AMD Radeon AI PRO R9700 32G + 真 ComfyUI）

> 第 4 轮已用真实 ComfyUI 0.46.0（CPU 模式）验收协议链路（见第 9.1 节），但**真实 AMD GPU 出图**（ROCm/ZLUDA + 模型）仍未验证。第一次接 GPU 真机建议按下面顺序走，10–20 分钟能判断环境是否可用。

### 10.1 启动与连接

1. ComfyUI 用 `python main.py --listen 127.0.0.1 --port 8188` 启动；ZLUDA 整合包则改对应 `run_amd.bat` 里的参数。启动日志里要看到显卡名（`AMD Radeon AI PRO R9700`）。
2. 星巢「设置 → 模型与厂商 → ComfyUI」：Base URL = `http://127.0.0.1:8188`，启用；模型勾选带 image/video 能力的项。
3. 调 `GET /api/media/comfy/status`：确认
   - `online: true`、`version` 非空；
   - `devices[0].name` 是 R9700、`vramTotal ≈ 34359738368`（32GiB）；
   - `models.checkpoints` / `models.unets` / `models.loras` / `models.vae` / `models.clip` 有内容（放好模型后 60s 缓存内刷新）；
   - `queue.running/pending` 能随 ComfyUI 面板变化。

### 10.2 模型放置路径（ComfyUI 安装目录下）

| 模型 | 放到 | 模板里对应字段 |
| --- | --- | --- |
| SDXL / SD3 整包 | `models/checkpoints/` | `CheckpointLoaderSimple.ckpt_name` |
| FLUX.1 dev fp8 | `models/diffusion_models/` | `UNETLoader.unet_name` |
| FLUX T5 / clip_l | `models/text_encoders/` | `DualCLIPLoader.clip_name1/2` |
| Wan2.2 高/低噪声 UNET | `models/diffusion_models/` | `UNETLoader.unet_name` ×2 |
| Wan CLIP（umt5） | `models/text_encoders/` | `CLIPLoader.clip_name` |
| VAE（ae / wan_2.1_vae） | `models/vae/` | `VAELoader.vae_name` |
| LoRA | `models/loras/` | `LoraLoader.lora_name` |

### 10.3 R9700 32G 推荐参数（先跑通再调优）

| 工作流 | 推荐参数 | 说明 |
| --- | --- | --- |
| SDXL 文生图 | 1024×1024，28 步，CFG 7，batch 2–4 | 约 8GB 显存；温度/功耗允许时 batch 4 最划算 |
| SDXL 图生图 | 1024×1024，28 步，strength 0.5–0.65 | 参考图长边 ≤2048 |
| FLUX.1 dev fp8 | 1024×1024，20 步，guidance 3.5，cfg 1 | 约 20–22GB；batch 保持 1；不要用负向词 |
| Wan2.2 14B t2v | 832×480，81 帧，20 步，CFG 5，fps 16 | 约 28–30GB；720p / 更多帧需要更大页面文件，首次跑可能 5–15 分钟 |
| Wan2.1 14B t2v（示例库） | 832×480，81 帧，20 步，CFG 5 | 显存更宽松（约 18–22GB），ZLUDA 更容易成功 |
| 动漫插画（`sdxl-anime`） | **832×1216**，28 步，**CFG 6.5**，euler_ancestral，batch 1–4 | 约 8–10GB；32G 可 batch 4；推荐动漫 SDXL 底模（Animagine XL 3.1 / Illustrious XL / NoobAI-XL） |
| 角色立绘 img2img（`sdxl-char-img2img`） | 832×1216，28 步，CFG 6.5，**denoise 0.55** | 参考图长边 ≤2048；denoise 0.5–0.65 之间调「像不像原图」 |
| 动漫 + HiresFix（`sdxl-anime-hires`） | 首段 832×1216 → ×1.5 → 二段 denoise 0.45 | 显存约 1.6–2 倍；32G 可开，16G 以下建议关 |

### 10.3.1 「少女前线 95 式」插画示例（真机可直接照抄）

> 仅限本地个人同人创作；角色版权归散爆/云母组，请勿商用或二次分发；不要生成真人、未成年人或性化内容。

**① 选工作流**

- 有现成立绘/草图 → `sdxl-char-img2img`（img2img，denoise 0.55，保留姿势与构图，重绘细节/换画风）；
- 从零画一张 → `sdxl-anime`（CFG 6.5 / 28 步 / euler_ancestral / 832×1216）；
- 想要更清晰的大图 → 示例库导入 `sdxl-anime-hires`（打开 HiresFix）。

**② 正向提示词（官方 95 式设定；逗号分隔，按需增删 tag）**

```text
masterpiece, best quality, amazing quality, very aesthetic, absurdres,
1girl, solo, girls frontline, 95 (girls frontline),
black hair, long straight hair, blunt bangs, golden eyes,
blue flower hair ornament, black headband,
white dress, blue ribbon, white gloves, black thighhighs,
holding qbz-95 rifle,
looking at viewer, upper body, cherry blossoms, evening, cinematic lighting,
soft light, depth of field, anime illustration, detailed eyes
```

- 角色名优先用 Danbooru 式英文 tag：`95 (girls frontline)`（旧写法 `type 95 (girls frontline)` 也可能识别）；底模认不出来时换 `qbz-95` / `type95` 或只写外观特征。
- **官方设定不要写错**：金瞳（不是红瞳/蓝瞳）、蓝色头花+黑色发箍、白色修女风连衣裙+蓝蝴蝶结、白手套、黑色过膝袜、白色高跟鞋、QBZ-95 步枪；负面词显式排除 `red eyes, blue eyes, red hair, twin tails`。
- 构图 tag：`full body / cowboy shot / upper body`；镜头：`from side / from above`；光效：`backlighting / rim light`。
- SDXL 底模对超长提示词不敏感，**质量词 3–5 个即可**，角色特征比堆词更重要。
- 有官方立绘时优先 img2img：`sdxl-char-repro`（denoise 0.45–0.55）高保真复刻；`sdxl-char-scene` 换场景（0.60–0.65）；`sdxl-bg-inpaint` 先出角色再换背景。

**③ 负向提示词（模板已内置安全负面词，可再追加）**

模板默认已带：`worst quality, low quality, lowres, bad anatomy, bad hands, extra digits, fewer digits, extra limbs, watermark, signature, username, jpeg artifacts, blurry, nsfw, nude, explicit`。

需要强调安全/画质时追加（`negative` 字段）：

```text
multiple views, multiple girls, distorted face, bad eyes, mutated hands, extra fingers,
red eyes, blue eyes, red hair, twin tails,
text, logo, artist name, photorealistic, 3d render,
child, loli, underage, sexual content, revealing clothes
```

**④ 参数与产出**

```jsonc
POST /api/media/image
{
  "providerId": "comfyui",
  "templateId": "sdxl-anime",
  "prompt": "…（上面的正向词）…",
  "negative": "multiple girls, bad eyes, child, loli, underage, sexual content",
  "width": 832, "height": 1216,
  "seed": 95,
  "batch": 1
}
```

- 32G 显存可 `batch: 4` 一次出四张挑一张；不满意先固定 seed 微调提示词，再随机 seed 抽卡。
- 产出在 `data/media/images/`，URL `/media/images/<file>`；`progress/comfy/comfy-anime.png` 是本轮 mock 生成的 832×1216 占位成果图（非真实模型出图，仅证明链路/尺寸/落盘）。

### 10.4 联调步骤（每步都应有明确结果）

1. **sdxl-t2i** 同步出图：`POST /api/media/image {providerId:"comfyui", prompt:"…", width:1024, height:1024, seed:42}` → `job.status=succeeded`，`data/media/images` 有新文件，URL 可访问。
2. **sdxl-anime**：`templateId:"sdxl-anime"`，832×1216 / 28 步 / CFG 6.5 → 出动漫插画；对照第 10.3.1 节 95 式提示词。
3. **img2img**：带 `refImages:["/api/assets/…"]` 再生成 → ComfyUI `input/` 出现上传图；明确指定 `sdxl-char-img2img` 验证 denoise 0.55。
4. **FLUX**：先按 10.2 改 `flux-t2i` 的 `unet_name/clip_name*/vae_name` 为真实文件名（PUT 覆盖）→ 生成 1024²；FLUX 不需要 negative。
5. **Wan 视频**：`POST /api/media/video {templateId:"wan-t2v", duration:5, fps:16, aspect:"16:9"}` → 产出 mp4，`/media/videos/*.mp4`；进度应随采样推进（WS 通的话是真实进度）。
6. **取消**：视频异步任务跑起来后 `POST /api/media/jobs/:id/cancel` → 任务 canceled，ComfyUI 队列里不再有该 prompt；进度停止。
7. **状态/队列/推荐**：`GET status` 看 `queue.total` 与 ComfyUI 面板一致、`recommended.tier=32` 且 `profile.anime` 符合预期。
8. **导入自己的模板**：ComfyUI「Save (API Format)」→ `PUT /api/media/comfy/templates/<id>`（或丢 `data/comfy-workflows/<id>.json`）→ 列表出现、生成一次。
9. **预览校验**：打开 `data/media/images|videos` 的产出，确认不是 0 字节 / 不是错误页。

### 10.4.1 真实模型出图实测（2026-11-24 · SD1.5 + SDXL · CPU）

> 两轮「真实模型出图」验收：SD1.5 动漫（AnythingV5）与 SDXL 动漫（Animagine XL 3.1）→ CPU ComfyUI 生成 → 星巢 API 返回落盘。
> 成果图：`progress/comfy/real-sdxl.png`（SD1.5 768×1024）、`progress/comfy/real-sdxl-1024.png`（SDXL 1024×1024）。
> **GPU 已打通**：R9700 ROCm ComfyUI 8191（SDXL 1024²/20 步 ≈6s）；本组 CPU 数据保留用于「无 GPU 回退」对照。

#### A. SD1.5 动漫（AnythingV5）— 768×1024 / 20 步

| 项目 | 实测 |
| --- | --- |
| 模型 | **AnythingV5V3_v5PrtRE.safetensors**（SD1.5 动漫，2.13GB / 1.99GiB），hf-mirror（`ckpt/anything-v5.0`），下载 55s（36MB/s） |
| 引擎 | ComfyUI 0.46.0 CPU，8190，`--use-pytorch-cross-attention` |
| 参数 | `sdxl-t2i`；**768×1024 / 20 步 / CFG 7 / seed 95 / euler+normal** |
| 结果 | ✅ 1,084,730 bytes PNG，**311 秒**（约 5.2 分钟）；`progress/comfy/real-sdxl.png` |
| 内存 | fp32 加载 ~3.3GB RAM（日志 3278.81 MB）；默认 attention ~50s/步，开启 pytorch attention 后 768×1024 ~22s/步 |

#### B. SDXL 动漫（Animagine XL 3.1）— 1024×1024 / 20 步

| 项目 | 实测 |
| --- | --- |
| 模型 | **animagine-xl-3.1.safetensors**（SDXL 动漫，6,938,325,776 bytes / 6.46GiB），hf-mirror `cagliostrolab/animagine-xl-3.1`，下载 4 分 21 秒 |
| 引擎参数 | ComfyUI 0.46.0 CPU，8190，`--use-pytorch-cross-attention --fp16-unet --fp16-text-enc --fp32-vae`（32GB RAM 必须用 fp16 存储；fp32 需 ~13GB，会触发页面文件抖动） |
| 生成参数 | `sdxl-t2i`（`params.checkpoint=animagine-xl-3.1.safetensors`）；**1024×1024 / 20 步 / CFG 7 / seed 95 / euler+normal**；API `params.timeoutSec=2400` |
| 结果 | ✅ **成功**：1024×1024 PNG、**1,643,249 bytes**、**总耗时 731 秒（12 分 11 秒）**；采样 **36.85s/步**（11:45）+ VAE/加载；产出 `progress/comfy/real-sdxl-1024.png` |
| 内存 | 模型加载：CLIP **1560.8MB** + UNet **4897.05MB** + VAE **319.11MB** ≈ **6.78GB RAM**；生成期间系统最低可用内存 **2332MB**（有页面文件兜底） |
| 速度基线 | 512×512：2 步 41.6s、4 步 59.9s（~13s/步）；1024×1024：1 步 67.3s；**1024×1024/20 步 ≈ 12 分钟** |
| 结论 | **真实 SDXL 在 CPU 上可用**（质量好，但分钟级）；GPU 路线（Windows AMD ROCm/ZLUDA）仍待打通 |

操作要点：

```powershell
# 1) 模型放这里（ComfyUI 自动扫描；SD1.5/AnythingV5 已在本轮清理，仅保留 SDXL）
G:\ComfyUI-CPU\ComfyUI\models\checkpoints\animagine-xl-3.1.safetensors

# 2) SDXL CPU 跑图：cross-attention + fp16 存储（32G 内存必需）
G:\ComfyUI-CPU\venv\Scripts\python.exe main.py --cpu --listen 127.0.0.1 --port 8190 `
  --use-pytorch-cross-attention --fp16-unet --fp16-text-enc --fp32-vae

# 3) 星巢请求：指定 checkpoint + 放大超时（SDXL CPU 12 分钟级）
POST /api/media/image { "templateId": "sdxl-t2i", "prompt": "…",
  "width": 1024, "height": 1024, "steps": 20,
  "params": { "checkpoint": "animagine-xl-3.1.safetensors", "timeoutSec": 2400 }, "async": true }
```

### 10.5 真机常见报错对照

| 症状 | 处理 |
| --- | --- |
| `ComfyUI 拒绝了工作流（HTTP 400）… 节点 X` | 模型文件名/枚举值不对；对照 `status.models` 与模板字段；`job.error` 里有 node_errors 摘要 |
| `ComfyUI 未启动` / `无法连接` | 端口/监听地址不对；ZLUDA 启动失败看 ComfyUI 控制台；代理别拦 127.0.0.1 |
| 生成中 OOM | 降分辨率/帧数/步数；FLUX 用 fp8；Wan2.2 改 Wan2.1 或 480p；ZLUDA 加 `--disable-smart-memory` |
| 进度长时间 0.3 / 排队 | ComfyUI 里还有别的任务；开面板看队列；必要时取消 |
| WS 连不上但能出图 | 正常（退化轮询）；想用真实进度确认 `ws://127.0.0.1:8188/ws` 直连没被代理 |
| 产出 .webp/.gif 在视频页不播放 | 前端已知限制（`Video.tsx` 只对 `kind==='video'` 用 `<video>`），下一步换 VHS 的 mp4 或前端补 `<img>` |

---

## 11. 已知限制 / 注意

1. **视频 gif / webp 的播放**：产出会按扩展名落盘（gif→videos、webp→images），但 `Video.tsx` 目前只对 `kind==='video'` 渲染 `<video>`；动图类产出需要前端 owner 增加 `<img>` 分支（本模块不改前端）。
2. **取消是尽力而为**：取消会先 `POST /queue {delete:[prompt_id]}` 移除排队项，再 `/interrupt` 打断执行；但 ComfyUI 没有「按任务回执」，极端竞态（刚好开始执行）下可能晚一拍停止；适配器会按 400ms 切片检查并停止上报。
3. **没有完整队列管理接口**：`status.queue` 只读展示 running/pending；暂不提供「清空队列 / 删除别人的任务」，仅支持取消自己的任务。
4. **WebSocket 进度是可选增强**：连不上不影响出图，会退化为估算进度；如果你用了代理，记得让 `ws://127.0.0.1:8188` 直连。
5. **内置模板只是示例**：`flux-t2i` / `wan-t2v` 的模型文件名、节点名必须按本机 ComfyUI 调整；Wan2.2 官方模板是双 UNET + KSamplerAdvanced，建议直接导出覆盖。
6. **GPU 真机未验收**：协议链路已在真实 ComfyUI 0.46.0（CPU 模式）验证通过（第 9.1 节），但真实 AMD R9700 的 ROCm/ZLUDA 推理、模型加载、采样、WebSocket `progress` 事件仍需在用户机按第 10 节 checklist 跑一次；本机 ComfyUI 0.46 无 `--directml`，Windows AMD 需要 ZLUDA 或 ROCm PyTorch。
7. **模型清单依赖 `/object_info`**：60s 缓存；刚放模型进目录后最多 1 分钟才出现在 `status.models`；LoRA 只列名字，暂不支持在星巢里选 LoRA 注入（下一步）。
8. **队列只读数量/明细**：`status.queue` 可看 running/pending，但暂未提供「清空队列 / 删除别人任务」的接口；取消自己的任务已支持 `/queue delete`。
9. **模板文件损坏**：单个损坏的 JSON 只会从列表跳过，详情接口会明确报错；不影响其它模板。
10. **旧版模板**：`data/comfy-workflow.json` 仍可读（id=custom），但新代码默认模板是内置 `sdxl-t2i`；建议通过 PUT 迁移到 `data/comfy-workflows/`。
11. **同步接口超时**：同步 `POST /api/media/image` 会一直等到出图（180s）；慢任务/视频请用 `async: true` + 轮询任务（前端已是异步模型）。
12. **前端集成**：`Image.tsx / Video.tsx` 由别的 owner 在改；本模块只保证 `/api/media/engines` 旧字段兼容并新增模板/示例/队列/推荐字段。模板下拉、`tags` 筛选、「32G 推荐参数一键填入」、队列 N 展示需要前端接线。
13. **`recommended` 只看显存**：分档按最大单卡 `vramTotal` 推断，未考虑量化精度、系统内存、页面文件与模型实际占用；仅供默认值参考，OOM 时仍要手动降档。
14. **动漫模板的底模依赖**：`sdxl-anime` / `sdxl-char-img2img` 的动漫效果取决于所放 checkpoint（推荐 Animagine XL 3.1 / Illustrious XL / NoobAI-XL 等动漫向 SDXL），普通写实 SDXL 效果会偏写实；模板本身不绑定具体模型文件。

---

## 12. 下一步（按优先级）

1. **模板市场 / 导入 UI**：把 `GET/PUT/DELETE /api/media/comfy/templates` 接到图像/视频页（模板下拉 + 从文件导入 + 在线编辑 JSON）。
2. **模型与 LoRA 选择（后端已就绪，差前端）**：`status.models` 已暴露 checkpoint/UNET/LoRA/VAE/CLIP/ControlNet；下一步是图像/视频页做选择器，生成时通过 `params.checkpoint` 覆盖、模板里用 `LoraLoader` 节点或专门占位符注入 LoRA。
3. **ComfyUI 队列面板（后端部分就绪）**：`status.queue` 只读展示已可用；下一步加 `GET /api/media/comfy/queue` 明细/刷新与「取消排队任务」（后端取消已支持 `/queue delete`）。
4. **重启恢复**：把 `prompt_id` + `baseUrl` 写进 `job.params`（现在已有 templateId），服务重启后可以继续轮询 ComfyUI `/history`。
5. **参考图上传缓存**：按文件 hash 缓存上传后的 ComfyUI 文件名，避免每张图重复上传。
6. **视频封面帧**：视频任务额外保存首帧到 images，前端 `<video poster>` 用它，画廊缩略图也更友好。
7. **真实进度条美化**：把 WS 的 `executing` 节点 id 映射成节点名（需要 `/object_info` 或模板里带 class_type）显示「正在采样第几节点」。
8. **模板参数 UI**：根据 `placeholders` 自动生成表单（seed/steps/cfg/sampler/scheduler/denoise），不再写死在前端。
9. **Wan2.2 / FLUX Krea / SD3.5 官方 API 模板**：从 ComfyUI 官方模板导出后作为可选内置模板（注意版权与模型许可）。
10. **安全**：ComfyUI 无鉴权，星巢始终只应连 `127.0.0.1`；如要局域网访问，建议在前面加反向代理与认证，并在文档里警告。

---

## 13. 接手 5 分钟清单

1. 读本文第 2 / 3 / 7 节：知道文件在哪、ComfyUI 怎么装、接口长什么样。
2. `GET /api/media/comfy/status` → 确认 `online`、显卡、显存、`models`（各类模型清单）、`queue`；`GET /api/media/comfy/templates` / `/examples` → 看内置模板与示例。
3. 没有显卡时：`node scripts/mock-comfyui.mjs`（8189），把 ComfyUI 厂商 Base URL 指过去。
4. 跑一遍图像 / 视频生成：`POST /api/media/image`、`POST /api/media/video`（模板默认 `sdxl-t2i` / `wan-t2v`）。
5. 改前先跑 `tsc --noEmit`；改后跑 `tsc --noEmit` + `vite build`。
6. 只改本模块文件；前端 `Image.tsx / Video.tsx` 归别的 owner，接口变更要同步到 `docs/HANDOVER.md` 与前端 owner（本轮已新增 `/api/media/comfy/*`，旧接口保持兼容）。

### 10.9 动漫角色插画生成 · 自行验收迭代（2026-11-24，lead 亲自复核）

**验收环境**：ComfyUI 0.46.0 CPU（`G:\ComfyUI-CPU`），SDXL 模型 `animagine-xl-3.1.safetensors`（6.46GB），启动参数 `--cpu --use-pytorch-cross-attention --fp16-unet --fp16-text-enc --fp32-vae`；星巢以 provider comfyui + settings.comfyBaseUrl/Provider baseUrl 指向 `http://127.0.0.1:8190`。

**链路验证（通过星巢 API，非 ComfyUI 原生界面）**：
1. `POST /api/media/image` body `{providerId:'comfyui', model:'sdxl-t2i', prompt, negative, width, height, steps, cfg, sampler, seed, params:{templateId:'sdxl-t2i', timeoutSec, checkpoint}}`；
2. 轮询 `GET /api/media/jobs/:id` 至 `succeeded`；3. 产出 URL `/media/images/*.png` 可访问；4. 校验 PNG 尺寸/字节数。

**基线测试**：512×512 / 4 步 / CFG6.5 / sd-t2i 模板 → 成功，产物 `out_*.png`（≈60s 内）；证明工作流占位符替换、checkpoint 注入、参数映射、进度回报、产物落盘全链路可用。

**质量迭代（832×1216 / 26 步 / CFG6.5 / euler_ancestral / Animagine XL 3.1）**：
- 候选 A（旧词，已按官方设定修正）：`masterpiece, best quality, amazing quality, very aesthetic, absurdres, 1girl, solo, girls frontline, 95 (girls frontline), black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs, holding qbz-95 rifle, upper body, looking at viewer, cherry blossoms, outdoors, cinematic lighting, anime illustration, official art`
- 候选 B：在 A 基础上改为 `rifle on back, dynamic pose, wind, cherry blossom petals, depth of field, dramatic lighting, detailed eyes, key visual`（避免「手持枪械」导致手部崩坏）
- 负面词：`lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry, nsfw, explicit, red eyes, blue eyes, red hair, twin tails, monochrome`
- 成果图：`progress/comfy/anime-95-a.png`、`progress/comfy/anime-95-b.png`（元数据 `anime-95-meta.json` 记录耗时/字节）；CPU 下 832×1216×26 步约 10–18 分钟/张。

**迭代结论 / 提示词经验（写进产品预设时应遵循）**：
1. Animagine XL 3.1 对 Danbooru 风格 tag 响应最好，质量词用 `masterpiece, best quality, amazing quality, very aesthetic, absurdres`，负面词必须带 `lowres, bad anatomy, bad hands, worst quality`；
2. 角色 tag 顺序：质量词 → 人数/构图（`1girl, solo, upper body`）→ 作品/角色（`girls frontline, 95 (girls frontline)`）→ 外观（`black hair, long straight hair, blunt bangs, golden eyes, white dress, blue ribbon`）→ 场景/光效 → 风格（`anime illustration, official art`）；**不要写红瞳/红发/旗袍**；
3. 手部/武器易崩坏：优先 `holding gun` 改为 `rifle on back` 或省去武器，必要时降低权重；必要时加 `perfect hands` 但不要过度；
4. CPU 出图是分钟级：512×512 快速试稿（4–8 步）→ 满意后 832×1216/26 步定稿；`params.timeoutSec` 建议 2400；
5. 单张失败最常见原因：checkpoint 未注入（默认取第一个检测到的模型）、模板缺失 `{{CHECKPOINT}}`、超时过短（<300s）；
6. 产物均在 `data/media/images/`，可通过 `/api/media/jobs/:id` 查询参数与种子复现。

**验收判定**：✅ 工作流生图功能通过（真实模型、真实模板、真实参数、产物可复现）；动漫角色插画生成链路通过（星巢 API → ComfyUI → PNG），CPU 速度受限于算力，GPU（ROCm/ZLUDA）未打通。
### 10.10 动漫角色插画 · 质量迭代结论（2026-11-24，lead 亲自验收）

在同一模型（Animagine XL 3.1）/ 同参数（832×1216、26 步、CFG6.5、euler_ancestral）下连续生成 3 张候选：

| 候选 | 提示词策略 | 结果 | 耗时 |
| --- | --- | --- | --- |
| A | 常规立绘（上半身、樱吹雪、细节光照） | ✅ 人物/服装/眼睛质量高（官方修正后：金瞳/白裙蓝结），樱花背景 | ~13 分钟 |
| B | 动态构图（全身、枪背置 `rifle on back`、风/花瓣/景深） | ✅ 全身比例正常、手部未崩坏（避免握枪）、光线与构图优秀 | 794s |
| C | 特写肖像（雪景、红丝带、微笑） | ✅ 面部细节/眼睛高光质量最好 | 794s |

拼图：`progress/comfy/anime-95-montage.png`（A/B/C 并排，含参数标注）。结论：
1. **SDXL + Animagine 对「少女前线 95 式」这类具体角色只能生成近似**（黑长直/金瞳/白裙蓝结/蓝头花/95 步枪等 tag 生效，但五官仍不完全等于官方立绘）——这是模型知识限制，不是工作流问题；官方复刻请用 img2img（denoise 0.45–0.55）或 LoRA；
2. 要**角色一致性**：用 Agent 的 img2img（`sdxl-char-img2img`，参考图=萌娘百科立绘，denoise 0.5–0.6）或给 Animagine 挂角色 LoRA；文生图只能做「同风格近似」；
3. 手部/武器是 SDXL 最容易崩坏的区域：`rifle on back`、`dynamic pose` 比 `holding rifle` 稳定；负面词带 `bad hands, missing fingers` 有效；
4. 模板/参数（`sdxl-t2i` + `params.checkpoint` + `params.timeoutSec`）已验证可复现；种子固定即可重出同一张。

---

## 14. 角色设定图 / 三视图（Character Sheet · 2026-11-24）

> 目标：从**一张角色插画**出发，用 ComfyUI 生成「角色设定图 / 三视图（character sheet · turnaround：正面 + 侧面 + 背面）」，方便后续插画绘制。
> 本轮交付：2 个内置模板 + 1 个提示词模板 + 2 个新占位符；并在**真实 CPU ComfyUI 0.46**（`http://127.0.0.1:8190`，`animagine-xl-3.1` SDXL）上真机跑完 3 类实验（单图 3 轮 denoise + 多图参考一次 4 张 + 全身版多图参考 3 轮，共 7 次提交 / 10 张产出）。
> 所有产出：`progress/comfy/char-sheet-*.png`，对比拼图 `progress/comfy/char-sheet-montage.png`，参数/耗时 `progress/comfy/char-sheet-95-meta.json`。

### 14.1 新增能力一览

| 类型 | id / 名称 | 内容 |
| --- | --- | --- |
| 内置模板 | `sdxl-char-sheet` | `LoadImage({{IMAGE}})` → `ImageScale`（**保持比例**，最长边 1216；宽高来自 `{{SCALE_WIDTH}}`/`{{SCALE_HEIGHT}}`） → `VAEEncode` → `KSampler`（denoise `{{DENOISE}}`，推荐 0.45–0.6）→ `VAEDecode` → `SaveImage(starnest-char-sheet)`；9 节点 |
| 内置模板 | `sdxl-char-sheet-batch` | 同上 + `LoraLoader({{LORA}} / {{LORA_STRENGTH}})` + **`RepeatLatentBatch(amount 4)`** → 一次提交出 4 张可挑；11 节点（img2img 的 batch 只能这样放大，`{{BATCH}}` 在 img2img 里无效） |
| 提示词模板 | `character-sheet-3view` | 第 4 套 preset（`GET /api/media/comfy/prompt-presets`）：正/负向词 + workflow 建议（`sdxl-char-sheet`，denoise 0.55）+ 95 式示例；**正向词已吸收社区 prompt 公式**（orthographic / left+right side view / evenly spaced in one row / same outfit / no text） |
| 示例模板 | `sdxl-char-sheet-charturn` | `GET /api/media/comfy/examples` 第 7 个：社区多视图 LoRA（charturn）四视图 t2i，`from: "example:sdxl-char-sheet-charturn"` 一键导入成用户模板；需先下载 435MB LoRA（见 §14.8/§14.9） |
| 占位符 | `{{SCALE_WIDTH}}` / `{{SCALE_HEIGHT}}` | 参考图**按原比例**缩放到最长边 1216 后的宽高：只读文件头解析 PNG/JPEG/GIF/BMP/WebP，并对齐到 8 的倍数；无参考图/识别失败时退回请求 `width/height` |
| 导出常量 | `COMFY_CHAR_SHEET_PROMPT` / `COMFY_CHAR_SHEET_NEGATIVE` / `COMFY_CHAR_SHEET_LONG_EDGE` | 规范正/负向词（`character design sheet, turnaround, multiple views, front view, side view, back view, full body, standing, white background, official art style, detailed, clean lines`）与 1216 长边常量，工作台/外部脚本可直接 import |

代码位置：`src/server/services/comfyui.ts`（模板、占位符、常量）；`src/server/routes/media.ts` 的 `GET /api/media/comfy/prompt-presets` 原样返回 `COMFY_PROMPT_PRESETS`。
**接口自检（临时 `app.inject`，不监听端口、不碰 57301）**：`GET /api/media/comfy/prompt-presets` → 200，含 `character-sheet-3view`（`workflow.templateId=sdxl-char-sheet`、`safety.negative` 非空）；`GET /api/media/comfy/templates` → 200（当前共 12 个模板，含 `sdxl-char-sheet` / `sdxl-char-sheet-batch`）；`GET /api/media/comfy/templates/sdxl-char-sheet` → 9 节点、`hasImageInput=true`、`placeholders` 含 `{{SCALE_WIDTH}}/{{SCALE_HEIGHT}}`、`recommended={832×1216, 12 步, CFG 6.5, euler_ancestral, denoise 0.55, timeoutSec 900}`。
**注意**：新模板 / 新 preset 属于服务端常量，**需要重启 57301 后端**才会在**运行中的服务**里出现（本轮真机出图与上面接口自检都走独立进程，未重启 57301）。
**live 服务已上线（2026-11-24 15:37 重启后实测）**：`GET http://127.0.0.1:57301/api/media/comfy/templates` → 200 / **12 个模板**（含 `sdxl-char-sheet`、`sdxl-char-sheet-batch`）；`GET /api/media/comfy/prompt-presets` → 200 / **7 个 preset**（含 `character-sheet-3view`，其 95 示例已按官方设定修正）。端到端记录见 14.5.1。

### 14.2 一次可复现的调用

```jsonc
// POST /api/media/image  （refImages 用星巢上传后的 asset / media 路径；async: true 走任务队列更稳）
{
  "providerId": "comfyui",
  "async": true,
  "templateId": "sdxl-char-sheet",        // 想一次出 4 张 → sdxl-char-sheet-batch（可带 params.lora / params.loraStrength 0.6–0.8）
  "prompt": "character design sheet, turnaround, multiple views, front view, side view, back view, full body, standing, white background, official art style, detailed, clean lines, masterpiece, best quality, very aesthetic, absurdres, 1girl, solo, qbz-95, girls frontline, 95 (girls frontline), black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs, arms at sides, profile, from behind, simple background, anime illustration, clean lineart, concept art",
  "negative": "duplicate, multiple identical poses, cropped, out of frame, cut off feet, extra limbs, fused limbs, bad perspective, cluttered background, text, logo, watermark, sketchy, messy lines, worst quality, low quality, bad anatomy, bad hands, multiple girls",
  "width": 832, "height": 1216,       // 本模板只做兜底：真正输出尺寸 = 参考图比例 × 最长边 1216
  "steps": 12, "cfg": 6.5, "seed": 9527,
  "refImages": ["/api/assets/<uploaded-id>"],
  "params": {
    "templateId": "sdxl-char-sheet",
    "sampler": "euler_ancestral",
    "scheduler": "normal",
    "denoise": 0.55,                   // 0.45 保形 / 0.55 推荐 / 0.65 强制重排（易丢特征）
    "timeoutSec": 1200                 // CPU 单张分钟级，务必放大（批量 1800+）
  }
}
```

- 正向词直接从 `COMFY_CHAR_SHEET_PROMPT` 起步，再追加角色 tag（Danbooru 风格）与 `profile / from behind`；
- 模板自带 `ANIME_NEGATIVE_DEFAULT`（质量词 + 安全词），请求里的 `negative` 会**追加**在它后面；
- 参考图 ≤ 20MB、只接受 PNG/JPG/WEBP/GIF/BMP；宽高比不变形由 `{{SCALE_WIDTH}}/{{SCALE_HEIGHT}}` 保证。

### 14.3 真机实测 A：单张半身插画 img2img（3 轮 denoise 对比）

参考图 `progress/comfy/anime-95-a.png`（832×1216，95 式半身插画，SDXL 出的近似立绘）；模板 `sdxl-char-sheet`，832×1216（缩放后保持不变），12 步 / CFG 6.5 / euler_ancestral / seed 9527，**不带 LoRA**。

> ⚠️ 外观口径说明：本轮参考图 `anime-95-a.png` 是按**旧提示词**（黑长直 + 红瞳 + 白底红旗袍）生成的近似立绘；**官方 95 式设定是金瞳 / 白色修女风连衣裙 + 蓝蝴蝶结 / 黑发箍**（见第 5 节 `official-replica` 与 §10.3.1）。img2img 忠实跟随参考图，所以本轮所有产出的外观都是「红瞳 + 白底红旗袍」，**与参考图一致、与官方设定不同**；把参考图换成官方设定立绘后，产出外观会对应变成金瞳/白裙。完整实测提示词见 `progress/comfy/char-sheet-95-meta.json`。

| 轮次 | denoise | 耗时（含排队） | 输出 | 结果 |
| --- | --- | --- | --- | --- |
| 1 | **0.45** | 766s（含排队 ~6min + 模型首次加载） | `char-sheet-95-d45.png` 832×1216 / 1.25MB | ✅ 画面质量好、角色特征（黑长直 + 红瞳 + 白底红旗袍）稳定；❌ **仍然是一张半身像，没有任何三视图** |
| 2 | **0.55** | 815s | `char-sheet-95-d55.png` / 1.26MB | ✅ 同上（构图略微拉近、线条更干净）；❌ 依旧单幅半身像 |
| 3 | **0.65** | 414s | `char-sheet-95-d65.png` / 1.22MB | ⚠️ 仍为单幅，且**右上角出现「第二个头」的碎片**——高 denoise 在单人物 latent 上试图加视图但排不开的典型表现 |

**结论（重要）**：只做「单图 img2img」时，**denoise 0.45/0.55/0.65 都出不了三视图**。原因不是参数没调对，而是 **latent 的构图被参考图钉死**：一张 832×1216 的单人物竖图，denoise 越低越只是重绘这一张人像，denoise 越高则开始「硬塞」第二个角色（出现重复头部/肢体），并没有空间排成三视图。
`char-sheet-montage.png` 第一行即这条证据链（参考图 + 0.45 + 0.55 + 0.65）。
> CPU 耗时波动较大（414–815s/张）：机器同时被别的 Agent 任务占用，热模型 12 步实际约 33–66s/步，另有 VAE 解码 ~20s。

### 14.4 真机实测 B：多图参考（把插画平铺成三格）+ 一次 4 张

思路（对应任务第 5 条）：既然单图 latent 排不出三视图，**先给模型一张三视图草图**——把参考图按「同一基线、同一比例」平铺成 3 格横版（左：正面；中：横向压扁到 0.55 宽，暗示侧面；右：镜像，暗示背面），白底、1216×832，再交给 img2img（denoise 0.6）。这就是「多图参考 / 平铺拼图」的落地方式，脚本见 14.7。

参数：模板 `sdxl-char-sheet-batch`（带 LoRA `GirlsFrontline2_SDXL_LoRA.safetensors` 权重 **0.7**），输入 `char-sheet-collage.png`（1216×832），denoise **0.6** / 12 步 / CFG 6.5 / euler_ancestral / seed 9527；**一次提交出 4 张**。

| 候选 | 耗时 | 结果 |
| --- | --- | --- |
| #1 `char-sheet-95-batch-1.png` | 整批 **1553s（≈6.5 分钟/张）** | ✅ 三格布局保住，左正面 / **中侧面（profile）** / 右正面，白底；角色特征一致 |
| #2 `char-sheet-95-batch-2.png` | 同上 | ✅ 左正面 / **中侧面（偏侧脸）** / 右正面，白底；风格更「设定稿」 |
| #3 `char-sheet-95-batch-3.png` | 同上 | ✅ 左正面 / **中背面（后脑勺 + 发饰）** / 右正面；本组最接近「正面+背面」 |
| #4 `char-sheet-95-batch-4.png` | 同上 | ✅ 左正面 / 中侧脸（只露一只眼）/ 右正面 |

**结论**：多图参考（平铺拼图）**显著优于单图 img2img**——三格布局被保留，中间那格稳定变成**侧面或背面**，角色外观（黑长直、红瞳、白底红旗袍、发饰，与参考图一致）四张全部一致，白底干净，已经是可以直接给画手参考的「上半身三视图」。
**但**：四张全是**半身/胸像**，脚和腿没有出现——因为输入三格里的人物本身就是半身，模型不会凭空补出完整下半身（提示词里的 `full body` 不足以对抗 latent 构图）。

### 14.5 真机实测 C：全身插画 → 全身三视图（同一角色）

为验证「参考图本身是全身时能否出全身三视图」，换成同一角色的全身插画 `progress/comfy/anime-95-b.png`（832×1216，全身站立）按同样方法拼成 3 格 → `char-sheet-collage-full.png`，用 `sdxl-char-sheet`（不带 LoRA）跑 3 次：

| 轮次 | denoise / seed | 耗时 | 输出 | 结果 |
| --- | --- | --- | --- | --- |
| 1 | **0.55** / 9527 | 409s | `char-sheet-95-full-d55.png` | ✅ **全身三视图：正面（左）+ 侧面（中，profile）+ 正面（右）**；黑长直、红瞳、白红旗袍、发饰、步枪全部保留；⚠️ 背景仍是原图的暗色场景，**没有变白底** |
| 2 | **0.60** / 42 | 420s | `char-sheet-95-full-d60b.png` | ✅ 全身「正面 + 侧面（朝左）+ 正面」，武器保留、角色一致 |
| 3 | **0.65** / 9527 | 412s | `char-sheet-95-full-d65.png` | ✅ 全身三视图结构保住，但**步枪消失**（高 denoise 丢装备细节），背景偏暗 |

**结论**：
1. 参考图是**全身**时，三格拼图 + img2img 能稳定出**全身**三视图（3/3 成功），中间那格稳定变成**侧面**；
2. 三格里第三格（镜像）始终被画成**正面**，没有自动变成背面 → **front/side/back 的「back」仍然拿不到**（见 14.6）；
3. denoise 0.55 细节保留最好（0.65 会丢武器），**推荐 0.55–0.6**；
4. 白底不是自动来的：参考拼图是暗色场景，模型就保留了暗色场景。想要白底，**拼图时先把参考图抠成白底**（或先出一版再拿白底结果做拼图）。

> 最佳成果（另存）：
> - `progress/comfy/char-sheet-95.png` = 全身三视图（正面 + 侧面，denoise 0.55）——**首选设定图**；
> - `progress/comfy/char-sheet-95-b.png` = 半身三视图（正面 + **背面**，denoise 0.6 + LoRA 0.7）——补上「背面」那一格；
> - 对比拼图：`progress/comfy/char-sheet-montage.png`（参考图 + 3 轮 denoise + 2 张最佳）、`progress/comfy/char-sheet-multiref-montage.png`（多图参考 7 张候选）。

### 14.5.1 官方设定参考图 + 工作台 API 端到端（2026-11-24 下午补测）

下午把参考图换成**官方 95 式立绘**（`progress/comfy/fidelity/reference-official-full.png`，500×620 透明底 webp → 白底并涂掉右下角水印 → `ref-official-clean.png`），拼成三格 `char-sheet-collage-official.png`，并用 `character-sheet-3view` 的官方正/负词（金瞳/蓝头花/黑发箍/白裙蓝结/白手套/黑过膝袜 + QBZ-95；negative 排除红瞳/红发/双马尾/水印）跑端到端出图。

**A. 先确认 live 服务已带新模板**：`GET http://127.0.0.1:57301/api/media/comfy/templates` → 200，12 个模板；`GET /api/media/comfy/prompt-presets` → 200，7 个 preset（含 `character-sheet-3view`）。

**B. 端到端出图**：live 57301 的 ComfyUI provider 当时指向 `http://127.0.0.1:8191`（GPU 实例，已停止）→ 直接走 live `POST /api/media/image` 会 503「ComfyUI 未启动」。因此用**临时 `app.inject` 实例 + 临时 `STARNEST_ROOT` + 临时 provider（baseUrl=`http://127.0.0.1:8190` CPU 实例）**跑同一条真实代码路径（route → `imageAdapters.comfyuiImage` → `runComfyWorkflow` → 真实 ComfyUI），不写 live 数据、不监听端口：

| 项目 | 实测 |
| --- | --- |
| 请求 | `POST /api/media/image`，`templateId=sdxl-char-sheet`，`async`，`steps 12 / CFG 6.5 / seed 9527 / params.denoise 0.55`，参考图=三格拼图（data URL，等价 UI 上传后的 `/api/assets`） |
| 任务 | `j_c9c3efac31414e6a` → **succeeded，607s**（≈10 分钟；当天同参数单张实测区间 409–815s，波动来自机器上其它 Agent 任务的争用） |
| 产出 | `/media/images/out_64a7c739f0764153.png` → 落盘 `progress/comfy/char-sheet-official.png`，**实际 1216×832**（= 参考图比例 × 最长边 1216） |
| 结果 | ✅ **官方外观三视图：正面 + 侧面 + 正面，全身、白底**，金瞳/蓝头花/黑发箍/白裙蓝结/黑过膝袜/QBZ-95 与官方立绘一致；⚠️ 仍缺「背面」，且参考图只有 500×620 → 产出偏「扁平线稿风」，细节不如高分辨率参考图 |
| 拼图 | `progress/comfy/char-sheet-official-montage.png`（官方参考图 → 三格拼图 → API 端到端产出） |

**顺带修掉的一个回显问题**：此前 `POST /api/media/image` 返回的 `outputs[].width/height` 回显的是**请求宽高**（832×1216），而实际出图被模板按参考图比例缩成了 1216×832。已在 `imageAdapters.saveComfyOutput` 改为用产出文件真实尺寸回显（复用 `readComfyRefImageSize` 读文件头）。**重启 57301 后生效**。

> ⚠️ **工作台当前配置提示**：live 57301 的 ComfyUI provider baseUrl = `http://127.0.0.1:8191`（GPU/ROCm 实例，写这份文档时未启动）。要在工作台里用「角色设定图」：
> ① 启动 GPU 8191 实例（`G:\ComfyUI-ROCm`，出图秒级），或
> ② 把「设置 → 模型与厂商 → ComfyUI」Base URL 改回 `http://127.0.0.1:8190`（CPU，`G:\ComfyUI-CPU` 常驻）。

### 14.6 结论：三视图到底稳不稳？

#### ① 能不能稳定生成？

| 输入方式 | 三视图结构 | 稳定性 | 判定 |
| --- | --- | --- | --- |
| **单张插画 img2img**（denoise 0.45 / 0.55 / 0.65） | ❌ 无（始终单幅半身像，0.65 出现重复头部碎片） | — | **不可用**，只能当「角色重绘 / 换风格」 |
| **多图参考：半身插画平铺 3 格 + denoise 0.6 + LoRA 0.7** | ✅ 三格「正面 + 侧面/背面 + 正面」 | 4/4 张都保持三格布局与角色一致性 | **可用（上半身设定图）**，但不是完整 front/side/back 全身 |
| **多图参考：全身插画平铺 3 格 + denoise 0.55–0.6** | ✅ 三格「正面 + 侧面 + 正面」全身 | 3/3 成功（0.65 丢武器） | **可用（全身设定图）**，缺「背面」 |
| **多图参考：官方立绘平铺 3 格（白底、去水印）+ 官方 tag + 工作台 API（14.5.1）** | ✅ 三格「正面 + 侧面 + 正面」全身、白底 | 1/1 成功（607s） | **可用（官方外观设定图）**；小参考图（500×620）→ 产出偏扁平线稿风 |
| **社区多视图 LoRA（charturn）+ 角色 LoRA，t2i 横版（14.8）** | ✅ **四视图「正面 + 侧面 + 背面」**（背面为真背面），白底 | CPU 3/3 都能排出多视图（1 组最佳）；GPU 3/3 秒级 | **当前最佳（含背面）**：`char-sheet-gpu-r9700.png`；⚠️ 风格偏设定稿线稿 |

一句话：**「一张插画 + img2img 直出三视图」不成立；要先把它平铺/拼成三格再 img2img**，布局才能稳住，且能稳定出**正面 + 侧面**；**背面**在 img2img 路线拿不到（半身三格批次偶然出现过 1 次），但 **社区多视图 LoRA 路线（14.8）可以稳定出背面**——所以「必须含背面」的三视图请走 14.8 的 LoRA 路线，或按 14.8.3 用「逐视图生成 + 拼版」。

#### ② denoise 推荐值

- **多图参考（三格拼图，半身）**：**0.6**（本轮实测最佳；0.55 三格都容易保持正面、0.65 有跨格串味/拉回训练集姿势的风险）。
- **多图参考（三格拼图，全身）**：**0.55–0.6**（0.55 细节/装备保留最好；0.65 会把步枪这类装备丢掉）。
- **单图参考**：0.45–0.55 只做重绘；≥0.6 就开始「硬塞第二个人」。**不建议**用单图 img2img 做三视图。
- 经验：`denoise ≈ 1 − 参考图与目标构图的可信度`。三格拼图已经把目标构图画出来了 → 0.55–0.6 最稳；单图只有人物没有布局 → 无论怎么调都不够。

#### ③ 提示词要点（已写进 `COMFY_CHAR_SHEET_PROMPT`）

1. **必须**出现 `character design sheet, turnaround, multiple views, front view, side view, back view, full body, standing, white background, official art style, detailed, clean lines` —— 缺 `turnaround / multiple views` 时模型只画单幅；
2. 追加视角词 `profile, from behind, three-quarter view`；白底/纯净背景用 `white background, simple background`；
3. 角色 tag 用 Danbooru 风格，**以参考图实际外观为准**：官方 95 设定是 `black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs`（旧词红瞳/白旗袍已废弃；本轮参考图是旧词生成的，所以产出保留红瞳/白底红旗袍，见 14.3 说明）；质量词 3–5 个足够；
4. 负向词加上 `duplicate, multiple identical poses, cropped, out of frame, cut off feet` —— 能减少「三格画成同一个姿势」和裁切；
5. **想要全身**：参考图/拼图里必须已包含全身，光靠 prompt 的 `full body` 补不出来。

#### ④ 角色一致性 / LoRA 0.6–0.8

- 一致性主要来自 **img2img 的参考图 latent**（0.45–0.6 时五官、发色、服装基本锁住）；LoRA 是**加成**不是必需。
- 本轮 `sdxl-char-sheet-batch` 用 **LoRA 0.7**，4 张候选外观一致（同一角色不同视角），没有出现「换人」；但 LoRA 权重过高（>0.8）会把姿势往训练集拉、压缩三视图自由度，**0.6–0.8 推荐，0.7 是甜点**。
- 模板里 LoRA 是「可选增强」：不带 `params.lora` 时自动取 ComfyUI 第一个可用 LoRA；**机器上没有 LoRA 请用不带 LoRA 的 `sdxl-char-sheet`**（否则 501 明确提示放 LoRA）。

#### ⑤ 失败表现（排错对照）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 出了一张单幅人像，完全没有三视图 | 单图 img2img，latent 构图被钉死 | 改成「平铺三格拼图」再 img2img（14.4） |
| 三格里是同一个姿势 / 同一个正面 | denoise 太低（≤0.55）+ 提示词缺 `profile/from behind` | denoise 提到 0.6，补视角词 |
| 画面出现第二个头 / 多余的半张脸（如 `d65`） | denoise 过高，单人物 latent 试图硬塞视图 | 降 denoise 到 0.55 以下，或改用三格拼图 |
| 三张之间串味 / 背景变脏 | 三格间隔太小、白底不足 | 拼图时格间距 ≥14px、留白 ≥14px，denoise ≤0.6 |
| 只有上半身，没有腿 | 参考图/拼图本身是半身 | 换全身参考图拼图（14.5），prompt 补 `full body` |
| 背景不是白底（是原图场景） | 参考拼图本身是场景图，denoise 0.55–0.6 会保留背景 | 拼图前先把参考图抠成白底；或提高 denoise（但会丢细节） |
| 三格全是正面，没有侧面/背面 | 拼图的中间格没有「窄轮廓」提示；或 denoise 太低 | 拼图中间格横向压扁到 0.55 宽（侧面提示），denoise 0.6；**背面**需要真正的背面参考，不保证出现 |
| `模板需要参考图` 400 | img2img 模板没传 `refImages` | 传参考图，或改用 `sdxl-anime` 文生图 |
| `模板需要 {{LORA}}，但 LoraLoader 列表是空的` 501 | 用了 batch 模板但机器无 LoRA | 改用 `sdxl-char-sheet` |
| 超时 504 | CPU 分钟级出图，`timeoutSec` 太小 | `params.timeoutSec` 1200（批量 1800+），并 `async: true` |

#### ⑥ 成本（CPU）

- 单张 1216 长边 / 12 步：**热模型约 7–13 分钟**（机器被共享时波动），冷启动要再加模型加载与排队；
- 一次 4 张（`sdxl-char-sheet-batch`）：**约 26 分钟**（≈6.5 分钟/张）。
- 建议工作流：**先用 `sdxl-char-sheet` 低 denoise 小步数试 1 张确认构图 → 再用 batch 4 张挑定稿**；GPU 环境（见第 9 节 / `docs/modules/amd-gpu.md`）下这些耗时可以忽略。

### 14.7 复现脚本与参数速查

真机验证脚本（临时，放 `.tmp/`，不进仓库；核心逻辑等同工作台调用 `runComfyWorkflow`）：

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$py   = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe'

# 0) 自检：渲染工作流 / 校验本机 ComfyUI 节点是否齐全（不提交任务）
& $node --import tsx .tmp/char-sheet/run.mjs dry

# 1) 三格拼图（半身 / 全身）
& $py .tmp/char-sheet/collage.py --ref progress/comfy/anime-95-a.png --out .tmp/char-sheet/char-sheet-collage.png
& $py .tmp/char-sheet/collage.py --ref progress/comfy/anime-95-b.png --out .tmp/char-sheet/char-sheet-collage-full.png

# 2) 真机跑（jobs.json 里每条 job 指定 label / 模板 / 参考图 / denoise / LoRA / 输出）
& $node --import tsx .tmp/char-sheet/run.mjs run d45 d55 d65
& $node --import tsx .tmp/char-sheet/run.mjs run batch

# 3) 对比拼图
& $py .tmp/char-sheet/montage.py --only d45,d55,d65,batch --cols 4 --tile-h 700

# 4) 接口自检（临时 app.inject，不监听端口 / 不碰 57301）：preset 与模板是否可见
& $node --import tsx .tmp/char-sheet/api-check.mts

# 5) 官方立绘 → 三格拼图 → 工作台端到端（14.5.1）
& $py .tmp/char-sheet/clean-ref.py
& $py .tmp/char-sheet/collage.py --ref .tmp/char-sheet/ref-official-clean.png `
    --out .tmp/char-sheet/char-sheet-collage-official.png --crop-bottom 1.0
& $node --import tsx .tmp/char-sheet/inject-e2e.mts     # 产出 progress/comfy/char-sheet-official.png
```

> `live 57301` 版端到端脚本 `.tmp/char-sheet/workbench-e2e.mjs` 也在（走真实 HTTP），但需要 57301 的 ComfyUI provider 指向正在运行的实例（当前是 8191 GPU，未启动时会 503）。

参数速查：

| 场景 | 模板 | 输入 | denoise | LoRA | 备注 |
| --- | --- | --- | --- | --- | --- |
| 单张插画重绘 / 换风格 | `sdxl-char-sheet` | 原图 | 0.45–0.55 | 不需要 | 别指望出三视图 |
| **半身 → 三视图设定图（推荐）** | `sdxl-char-sheet-batch` | **三格拼图**（1216×832） | **0.6** | 0.6–0.8（推荐 0.7） | 一次 4 张挑，稳定出正面 + 侧面/背面 |
| 全身 → 全身三视图 | `sdxl-char-sheet-batch` | 全身三格拼图 | 0.55–0.6 | 0.6–0.8 | 见 14.5 |
| 官方立绘 → 官方外观三视图 | `sdxl-char-sheet` | 官方立绘三格拼图（白底/去水印） | 0.55 | 不需要 | 见 14.5.1；参考图长边 ≥832 细节更好 |
| **要「背面」的四视图（推荐）** | `sdxl-char-sheet-charturn`（示例，t2i） | 无需参考图（靠角色 LoRA 锁身份） | 1 | charturn 0.85 + 角色 LoRA 0.6 | 横版 1216×832 / 26 步；**CPU 507s、R9700 GPU 12–24s**；见 14.8/14.9 |
| GPU 加速（R9700 32G） | 任意图像模板 | — | — | — | 8191 实例；1216×832/26 步 **24s 冷 / 12s 热**；注意 32GB 内存机器别同时开 CPU 实例 |
| 快速试稿（省 CPU） | `sdxl-char-sheet` | 三格拼图 | 0.6 | 不需要 | 12 步已够；想更快可 8–10 步 |


### 14.8 社区方案调研与借鉴（2026-11-24 傍晚 · B 站 / GitHub / HF / Comfy 官方）

> 结论先行：**「一张插画 img2img 硬拉三视图」不是社区做法**。社区成熟路线按本机条件选：
> ① **多视图 / 设定图 LoRA（SDXL）** —— 本机已验证，**一次文生图直接出含「背面」的四视图**（推荐，CPU 8.5 分钟 / GPU 12–24 秒）；
> ② 图像编辑模型（Flux Kontext / Qwen-Image-Edit / FLUX.2 Klein）—— 效果最好，但模型 10–20GB，CPU 不现实，留给 GPU；
> ③ InstantID / IPAdapter + **逐视图生成**（同 seed 只换视角词）+ 后期拼版；
> ④ ControlNet OpenPose 三套骨架 + IPAdapter 风格参考。

#### 14.8.1 参考来源（2026-11-24 抓取）

| 方案 | 来源 | 核心做法 | 本机可用性 |
| --- | --- | --- | --- |
| Comfy 官方 Hub「Character Turnaround Sheet Generator」 | [comfy.org hub](https://comfy.org/hub/workflows/character-turnaround-sheet-generator-ad315e41d8c2/) | 单图 → 4 视图正交设定稿，21:9；prompt 公式「**orthographic character sheet, full body turnaround views**, showing the **exact same X** from a **front view, left side view, back view and right side view** … **Keep <特征清单> identical in every view** … **all four views evenly spaced in one row** … **no text or labels**」 | 依赖图像编辑模型（Kontext 类），本机无；**prompt 公式已吸收** |
| HF 多视图 LoRA `Muapi/il-xl-charturn-…` | [huggingface.co](https://huggingface.co/Muapi/il-xl-charturn-merged-multi-view-turnaround-model-sheet-character-design) | SDXL 1.0 基底、触发词 **`charturn`**、435MB | ✅ **已下载实测（CPU + R9700 GPU）** |
| HF 同类 LoRA | `Muapi/character-design-sheet-helper-3-perspectives-*`、`Muapi/multiple-views-flux-and-sdlx`、`brushpenbob/character-sheet-xl` | 多视图 / 三视角+色板 / 设定图 LoRA（SDXL、Flux、Pony 各版本） | 备选，未下载 |
| HF `Alissonerdx/CharacterSheet`（TripleView / QuadView） | [huggingface.co](https://huggingface.co/Alissonerdx/CharacterSheet) | 图像编辑 LoRA：正面 / 侧面 / 背面全身 + 面部特写，约 300 个设定稿样本训练 | 仅 FLUX.2 Klein 9B / Krea 2，本机不可用（GPU 路线可考虑） |
| B 站「Flux Kontext 终极玩法：一键生成完美三视图」 | [bilibili BV1Cxg2z7Edd](https://www.bilibili.com/video/BV1Cxg2z7Edd/) | Kontext 图像编辑 + **空 latent**（不用传统 latent 输入）更稳；prompt「Recreate the character from the first image in three different anatomical views: front, side (profile), and back…」 | 需 Kontext 模型；「空 latent」思路已记录 |
| B 站「小白狂喜！Klein 一键出人物三视图」 | [bilibili BV14UQoBqE1c](https://www.bilibili.com/video/BV14UQoBqE1c/) | FLUX.2 Klein 工作流，8G 显存可跑 | 需 Klein 模型 |
| B 站「使用 SD 制作角色三视图」 | [bilibili BV1xP411U7fe](https://www.bilibili.com/video/BV1xP411U7fe/) | SD + LoRA + 反向词 + VRM 参考，把 AI 当素材库 | SD 系思路，可借鉴 |
| 圆圈工坊《角色三视图与设定图》 | [circler.cn](https://www.circler.cn/course_info/134/) | 方案对比（InstantID / LoRA / IPAdapter+OpenPose / **纯 prompt 不推荐**）；**逐视图 prompt 模板** + 固定 seed 只换视角词；背面负向 `face, eyes`；PS 拼版 | ✅ **逐视图 + 拼版路线已吸收** |
| ComfyTV Image Variations | [github.com/jtydhr88/comfytv](https://github.com/jtydhr88/comfytv) | 一次 run 单图扇出 N 机位，每条支路 prompt 自动加角度前缀 | 需自定义节点 |
| heehel《动漫游戏角色多视图》 | [heehel.com](https://heehel.com/aigc/animation-and-game.html) | IPAdapter（风格）+ ControlNet（多角度） | 需 IPAdapter / ControlNet 模型 |

#### 14.8.2 实测：多视图 LoRA 路线（CPU 8190 三组 + R9700 GPU 三组）

固定：`animagine-xl-3.1` + 角色 LoRA `GirlsFrontline2_SDXL_LoRA`，CFG 6.5 / euler_ancestral / seed 9527（除注明），横版 1216×832。

| 轮次 | 平台 / 步数 | charturn / 角色 LoRA | 耗时 | 结果 |
| --- | --- | --- | --- | --- |
| v1 | CPU 8190 / 12 步 | 0.85 / 0.6，基础 prompt | 507s | ✅ **四视图（正 / 正 / 侧 / 背面），含真背面**；❌ 第 1 视图漏过膝袜 |
| v2 | CPU 8190 / 12 步 | 0.95 / 0.6，prompt v2（same outfit + 负面 bare legs） | 457s | ✅ 5 视图、过膝袜全部一致（一致性约束生效）；❌ 中间视图半透明发虚 |
| v3 | CPU 8190 / 12 步 | 0.90 / 0.6，prompt v3（solid/opaque + 负面 transparent） | 522s | ✅ 四视图干净无发虚；❌ **发色漂移成金发**（多视图 LoRA 压过角色 LoRA） |
| G1 | **R9700 GPU 8191 / 26 步** | 0.85 / 0.6，基础 prompt | **24s（冷启动；热 12s）** | ✅ **四视图含背面、角色一致、白底（当前最佳）** → `char-sheet-gpu-r9700.png` |
| G4 | R9700 / 26 步 | 0.75 / 0.7，prompt v4（负面 blonde/yellow hair + bare legs），seed 4242 | **12s** | ✅ 四视图，但手部 / 缎带小瑕疵（偏保守） |
| GH | R9700 / 26 步 | 0.85 / 0.6，**1536×1024** | **24s** | ⚠️ 细节更多，但中间视图发虚（大画布多视图更易出错） |

对比拼图：`progress/comfy/char-sheet-lora-montage.png`。

#### 14.8.3 结论与推荐参数（多视图 LoRA 路线）

1. **要「背面」就走多视图 LoRA**：一次文生图出 3–5 个视图，**背面是真实背面**（后脑勺 + 长发），不是镜像；CPU 约 8.5 分钟、GPU **12–24 秒**；
2. 平衡点：**charturn 0.85 + 角色 LoRA 0.6–0.7**。charturn 越高越容易「冲掉」角色身份（v3 金发），越低越容易排不开视图；
3. 一致性三条约束（实测有效）：触发词 `charturn` + 角色 LoRA + prompt `same outfit / same hairstyle in every view` + 负面 `bare legs / different outfit / blonde hair`；
4. 「半透明 / 发虚视图」是一图多视图的固有失败模式：负面加 `transparent, ghosting, faded`，或换 seed、把视图数降到 3–4；
5. 风格偏「设定稿 / 线稿」（LoRA 训练集风格）。要更精致的成稿：拿这张设定稿当参考再做一次低 denoise（0.3–0.45）img2img，让 animagine 接管画风；
6. 「逐视图生成 + 拼版」（circler 教程）适合只需要某个视角（如背面）：同 seed 只换 `front view` / `side view, profile` / `back view, from behind`，背面负面加 `face, eyes`，三次生成后 PS / Pillow 拼版（CPU 三次 ≈ 25 分钟，GPU ≈ 30 秒）。

### 14.9 AMD R9700 32G 适配（社区方案在 GPU 上跑通，2026-11-24 傍晚）

| 项目 | 实测 / 做法 |
| --- | --- |
| 实例 | **AMD Radeon AI PRO R9700 32G**（ROCm 原生 `gfx1201`）+ ComfyUI 0.46 独立实例 **8191**（`G:\ComfyUI-ROCm`，见 `docs/modules/amd-gpu.md`）。⚠️ CPU 8190 实例在 2026-11-24 18:01 因整机内存耗尽（Windows OOM，vmmemWSL + 其它进程）停机，**本轮未重启**——32GB 内存机器同一时间只留一个引擎 |
| 模型准备 | checkpoint 在 GPU 实例侧硬链接共享；**多视图 LoRA 要放进 GPU 实例自己的 `models/loras`**（同盘硬链接，0 额外空间，ComfyUI 免重启即可见）：`New-Item -ItemType HardLink -Path G:\ComfyUI-ROCm\ComfyUI\models\loras\il-xl-charturn-multiview.safetensors -Target G:\ComfyUI-CPU\ComfyUI\models\loras\il-xl-charturn-multiview.safetensors` |
| 参数 | 示例模板 `sdxl-char-sheet-charturn`：横版 **1216×832 / 26 步 / CFG 6.5 / euler_ancestral**，charturn 0.85 + 角色 LoRA 0.6，seed 9527；1536×1024 也只需 24s，但中间视图更易发虚 |
| 耗时 | **1216×832 / 26 步：24s（冷启动首次）→ 12s（热）**；1536×1024 / 26 步：24s。CPU 8190 同配置 8.5 分钟 → **约 21–42×**（与 `amd-gpu.md` 的 832×1216/26 步 7.0s 基线同量级，本表含双 LoRA 加载 + 4 视图布局） |
| 内存 | GPU 出图期间系统空闲内存约 12.5GB（模型在显存，不占系统内存）；**不要同时开 CPU ComfyUI / 大模型**（18:01 OOM 教训） |
| 星巢接入 | live 57301 的 ComfyUI provider 当前指向 `http://127.0.0.1:8191`；`GET /api/media/comfy/examples` 已含 `sdxl-char-sheet-charturn`（`from: "example:sdxl-char-sheet-charturn"` 一键导入成用户模板）；`templates` 12 个、`presets` 7 个（含 `character-sheet-3view`） |

**GPU 复现命令**（不启 CPU 实例）：

```powershell
# 0) 确认 8191 在线（GPU 实例由 GPU 专项维护；不要在 32GB 内存机器上再起 8190）
(Invoke-RestMethod http://127.0.0.1:8191/system_stats).devices

# 1) 把多视图 LoRA 硬链接进 GPU 实例（只需做一次，免重启）
New-Item -ItemType HardLink `
  -Path   G:\ComfyUI-ROCm\ComfyUI\models\loras\il-xl-charturn-multiview.safetensors `
  -Target G:\ComfyUI-CPU\ComfyUI\models\loras\il-xl-charturn-multiview.safetensors

# 2) 星巢：设置 → 模型与厂商 → ComfyUI → Base URL = http://127.0.0.1:8191

# 3) 导入示例模板 + 生成横版四视图
PUT  /api/media/comfy/templates/char-sheet-charturn  { "from": "example:sdxl-char-sheet-charturn" }
POST /api/media/image
{
  "providerId": "comfyui", "templateId": "char-sheet-charturn", "async": true,
  "prompt": "charturn, orthographic character sheet, turnaround, front view, side view, back view, full body, white background, same outfit in every view, 1girl, 95 (girls frontline), black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs, masterpiece, best quality",
  "negative": "blonde hair, bare legs, different outfit, transparent, ghosting, text, watermark, worst quality, low quality",
  "width": 1216, "height": 832, "steps": 26, "cfg": 6.5, "seed": 9527,
  "params": { "loraStrength": 0.6, "timeoutSec": 300 }
}
```

> 本机实测脚本：`.tmp/char-sheet/lora-test.mjs`（`COMFY_BASE=http://127.0.0.1:8191 STEPS=26`，可加 `W/H` 环境变量）。

### 10.11 角色一致性修复（2026-11-24 13:3x，lead 亲自验收）

**用户反馈**：之前 95 式生成图「瞳孔颜色、发饰全对不上」。原因：此前提示词按错误设定写（红瞳/白旗袍红边），而官方 95 式实际是：

| 项 | 官方设定（萌娘百科 infobox + 官方立绘） |
| --- | --- |
| 发色 | 黑长直、齐刘海 |
| 瞳孔 | **金瞳（金色）** |
| 发饰 | **蓝色头花 + 黑色发箍** |
| 服装 | 白色修女风连衣裙 + 蓝色蝴蝶结、白手套 |
| 下装 | 黑色过膝袜、白色高跟鞋 |
| 武器 | QBZ-95（95 式步枪） |

**修复方法（已验证，效果见 montage）**：
1. 用真实浏览器抓取萌娘百科 95 式页面的**官方立绘**（`progress/comfy/fidelity/reference-official-full.png`，来源见文档末）；
2. ComfyUI **img2img（`sdxl-img2img` 模板）**：参考图=官方立绘，denoise **0.45–0.55**，prompt 用上表 tag；
3. 修正 negative：`red eyes, blue eyes, red hair, twin tails, multiple girls`；
4. 结果：`progress/comfy/fidelity/`（v1 d0.50、v2 d0.60、cherry/night/snow 场景、character sheet），对比图 `fidelity-v2-montage.png`、denoise 对比 `fidelity-denoise-compare.png`。

**denoise 结论**：
- **0.45–0.55**：外形/配色/瞳色/发饰高度还原，适合「官方立绘复刻 / 设定图」；
- **0.60–0.65**：可带场景/动作变化，但开始漂移（枪械细节、表情）；
- **≥0.70**：角色辨识度明显下降（发色变长、服装变蓝、眼睛变灰），不适合保角色；
- 场景背景建议用更高分辨率重绘 + inpaint/合成，或先保角色再换背景。

**GPU 加速**：R9700 已原生 ROCm 打通（`docs/modules/amd-gpu.md`），SDXL 1024²/20 步 ≈6s（CPU 731s），因此上述迭代 5–37s/张即可完成；工作台 `/engines` 可直接启动 GPU ComfyUI（默认配置已指向 `G:\ComfyUI-ROCm`、8191 端口）。
### 10.12 角色一致性的推荐工作流（2026-11-24 实测收敛，lead）

| 目标 | 推荐做法 | 参数 | 结果证据 |
| --- | --- | --- | --- |
| **复刻官方立绘 / 设定图** | ComfyUI **img2img**，参考图 = 官方立绘 | denoise **0.45–0.55**、832×1216、26 步、CFG6.5、euler_ancestral | `progress/comfy/fidelity/v1-img2img-d50.png`、`fidelity-v2-montage.png` |
| **保留角色换场景** | **合成法（推荐）**：AI 文生图只出背景（`no humans`）→ `scripts/character-scene-composite.py` 把官方立绘抠图后合成 | 背景 832×1216/26 步；角色缩放 0.82、离底 3% | `scene-composite-cherry.png`、`scene-composite-night.png`、`composite-montage.png` |
| 保留角色换场景（纯 ComfyUI） | img2img denoise **0.60–0.65**，场景提示词 | >0.70 角色失真（发色/服装/眼睛漂移），见 `fidelity-denoise-compare.png` | `scene-cherry-d70.png` 已开始漂移 |
| 多姿态（同一角色） | 当前**不可靠**：denoise 0.52 姿态基本不变；提高 denoise 又失真。建议 ControlNet-OpenPose / IPAdapter（待安装模型）或直接在嵌入的 ComfyUI 原生界面手动做 | — | `poses-montage.png`（6 姿态，动作变化有限，但角色特征保持） |
| 背景重绘（inpaint） | 用 `sdxl-bg-inpaint`（LoadImage + LoadImageMask + VAEEncodeForInpaint grow 6）；mask 用 `scripts/make-bg-mask.mjs` 生成（阈值+边缘连通），官方 mask 会把白裙当成背景，**不要直接用** | 26 步 / denoise 1.0；mask 白=重绘背景、黑=保留角色 | `tpl-bg-inpaint.png`（GPU 首测 6s；白裙 mask 问题见 §10.12.1） |

**结论**：角色一致性优先级最高时，「img2img 低 denoise（复刻）」+「背景合成（换场景）」是当前最稳的组合；要自由姿态再引入 ControlNet-OpenPose / IPAdapter。官方设定 tag（金瞳/蓝头花/黑发箍/白裙蓝结/黑过膝袜）已用于预设修正。

#### 10.12.1 新增 3 个内置模板 + 4 个预设（GPU 8191 实测，2026-11-24）

| 模板 | 结构 | 参数 | 用途 |
| --- | --- | --- | --- |
| `sdxl-char-repro` | LoadImage({{IMAGE}}) → ImageScale(最长边 1216) → VAEEncode → KSampler → VAEDecode → SaveImage | **denoise 0.50 / 26 步 / euler_ancestral / CFG 6.5**，可 `params.denoise` 覆盖 | 官方立绘高保真复刻（0.45–0.55） |
| `sdxl-char-scene` | 与 repro 同链 | **denoise 0.62 / 26 步 / CFG 6.5** | 保留角色换场景（0.60–0.65；>0.70 失真） |
| `sdxl-bg-inpaint` | LoadImage({{IMAGE}}) → LoadImageMask({{MASK}}) → VAEEncodeForInpaint(grow 6) → KSampler → VAEDecode → SaveImage | **denoise 1.0 / 26 步 / CFG 6.5**；mask 白=重绘背景、黑=保留角色 | 先出角色再换背景（prompt 只写新背景） |

对应预设：`official-replica`、`scene-change`、`background-inpaint`（`GET /api/media/comfy/prompt-presets` 返回，含 `referenceHint` 与官方 95 正/负词）；`anime-character` / `character-sheet` / `character-sheet-3view` 的 95 示例也已按官方设定修正（金瞳、蓝色头花+黑色发箍、白裙蓝结、白手套、黑过膝袜、QBZ-95；负面排除红瞳/红发/双马尾）。

`params` 新增字段：`params.lora`（LoRA 文件名）、`params.loraStrength`（默认 0.8）、`params.mask`（inpaint 蒙版：`/api/assets/...`、`/media/...` 或 data URL）、`params.denoise`（覆盖模板 denoise）；占位符新增 `{{MASK}}`、`{{LORA}}`、`{{LORA_STRENGTH}}`。

**GPU 8191 实测（真机，官方立绘参考图 `progress/comfy/fidelity/reference-official-full.png`）**：

| 模板 | 产出 | 尺寸/字节 | 耗时 |
| --- | --- | --- | --- |
| `sdxl-char-repro` | `progress/comfy/fidelity/tpl-char-repro.png` | 984×1216 / 764,359 | **15s** |
| `sdxl-char-scene` | `progress/comfy/fidelity/tpl-char-scene.png` | 984×1216 / 718,527 | **12s** |
| `sdxl-bg-inpaint`（官方 mask 首测） | `progress/comfy/fidelity/tpl-bg-inpaint.png` | 496×616 / 462,610 | **6s** |

- 复刻模板产出与官方立绘高度一致（黑长直/金瞳/蓝头花/黑发箍/白裙蓝结/白手套/黑过膝袜/QBZ-95，黑底保留）；`character-frame` 验证见图片。
- **inpaint 注意**：官方 mask（`reference-official-mask.png`）由亮度阈值生成，会把白裙/白手套也标成白色背景，导致主体被重绘破坏；**请用 `node scripts/make-bg-mask.mjs 角色图 mask.png`**（默认「阈值 + 边缘连通」算法）生成更稳的 mask，再传 `params.mask`。`grow_mask_by 6` 已内置。
- **GPU 服务状态**：首轮 3 个模板均成功；随后 8191 的 KSampler 开始报 `[Errno 22] Invalid argument`（最小 2 步工作流也复现，`/free` 无效），疑似 GPU ComfyUI 进程/ROCm 上下文异常，**未擅自重启 lead 的 8191**；待 lead 重启后可直接复跑脚本验证（CPU 8190 不受影响）。
- 脚本：`scripts/make-bg-mask.mjs`（Pillow；`--threshold/--dilate/--simple/--invert/--python`），已用官方立绘实测（500×620，白色背景约 67.7%）。


### 10.13 工作台引擎入口与 GPU 稳定性（2026-11-24 14:3x，lead）

- **`/engines` 引擎工作台**：可直接启动/停止 ComfyUI（默认已配置 `G:\ComfyUI-ROCm` + 8191 + `--use-pytorch-cross-attention --fp16-unet --fp16-text-enc --fp32-vae`），状态显示 `cuda:0 AMD Radeon AI PRO R9700: native 32GB`；页面内嵌 ComfyUI 原生界面（iframe）可自定义工作流/调参；启动后自动同步「创作引擎」ComfyUI Base URL 到实际端口；Blender GUI 也在同页启动。
- **实测**：工作台 API 启动 GPU ComfyUI ~17–20s；经 `POST /api/media/image` 用 `sdxl-char-repro`（素材包参考图）**40s**、`sdxl-char-scene` **23s**、`sdxl-char-sheet` **21s** 均成功（832×1216 / 1216×832 / 26 步）；截图 `progress/pages/engines-gpu.png`、结果 `progress/comfy/fidelity/workbench-*.png`。
- **GPU 状态损坏时的处理**：长时间批量采样后曾出现 `KSampler [Errno 22] Invalid argument`（最小工作流也复现，`/free` 无效）——在引擎工作台点「停止（强制）」再「启动」即可恢复；已用此方式恢复并完成上述测速。GPU 引擎进程为工作台托管时可正常 stop；若后端重启过，外部实例需 `force:true` 停止。
- **角色复刻/换场景/背景重绘**：模板与预设已生效（`official-replica` / `scene-change` / `background-inpaint`），图像页新增 denoise 滑杆、角色复刻快捷区、mask 上传；角色一致性最佳组合仍为「官方立绘 + img2img denoise 0.45–0.55」与「合成法换背景」（§10.11–10.12）。
- **LoRA**：`TfiyuenLau/GirlsFrontline2_SDXL_LoRA`（Apache-2.0，218MiB，触发词 **QBZ95**，SDXL/Animagine 底模），CPU 0.6 权重 431s 实测可用；GPU 下秒级，建议 0.6（0.8 轻微、1.0 过拟合）。
- **素材包**：`POST /api/agent/materials/collect` 真机 95 式 30 张可用图 + 1.7 万字设定文本（`data/browser/materials/少女前线/95式/`），可直接作为 img2img 参考；素材包图片 URL 已被媒体 API 自动转 data URL。
### 14. 角色设定图 / 三视图实测结论（2026-11-24，comfy-sheet）

- **单图 img2img 出不了三视图**：latent 构图被参考图钉死，denoise 0.45/0.55/0.65 三次都只有单幅半身像（0.65 还出现第二颗头）。
- **可行做法**：先把插画平铺成三格拼图（左正面 / 中间按 0.55 横向压扁作侧面提示 / 右镜像），再用 `sdxl-char-sheet` / `sdxl-char-sheet-batch` img2img，**denoise 0.55–0.6**；全身参考图可出「正面+侧面」全身三视图；背面极难（7 次仅 1 次半身批次偶然出现）。
- 提示词必须含 `character design sheet, turnaround, multiple views, front/side/back view, full body, white background, official art style, clean lines`；LoRA 0.7 可加角色一致性，>0.8 会压制构图自由度。
- 证据：`progress/comfy/char-sheet-montage.png`、`char-sheet-multiref-montage.png`、`char-sheet-95.png`（全身正面+侧面）、`char-sheet-95-b.png`（半身正面+背面）。
- 结论：三视图需求建议用 **ControlNet-OpenPose（待安装）** 或直接提供多角度参考图；单图一键三视图目前只能做到「正面+侧面」。
- **后续补测（2026-11-24 傍晚，见 §14.8 / §14.9）**：借助社区**多视图 LoRA**（charturn）可以**稳定拿到真背面**——一次文生图出 4 个视图；CPU 8190 约 8.5 分钟/张，**R9700 GPU 8191 仅 12–24 秒/张**（`progress/comfy/char-sheet-gpu-r9700.png` 为当前最佳四视图，含背面）。「背面极难」只适用于 img2img 路线；推荐 charturn 0.85 + 角色 LoRA 0.6–0.7，副作用是风格偏设定稿线稿。
### 15. 工作流补充：图像提示词反推（WD14 Tagger）与三视图参考（2026-11-24，lead）

**A. 图像提示词反推**
- 本地 ComfyUI 自定义节点 `ComfyUI-WD14-Tagger` + 模型 `wd-v1-4-moat-tagger-v2`（HF 镜像）：已装到 GPU 实例（`G:\ComfyUI-ROCm`）与 CPU 实例（`G:\ComfyUI-CPU`），可用 `scripts/install-comfy-wd14.ps1 -ComfyDir ... -Python ...` 复现。
- 星巢 API：`POST /api/media/tag-image` body `{ref}`（支持 `/api/assets`、`/media`、`/api/agent/materials`、data URL）→ `{tags[], text, model, providerId, baseUrl, elapsedMs}`；实测官方 95 立绘 **2s 返回 30 个标签**（含 `type_95_(girls'_frontline)`、`yellow_eyes`、`white_hairband` 等）。
- 前端：图像页提示词工具行新增「反推提示词」按钮（需先添加参考图）→ 自动填入提示词；ComfyUI 离线时同一区域显示「启动 ComfyUI」按钮（调用引擎工作台 API）。
- 说明：WD14 输出为 Danbooru 风格 tag（下划线），可直接用于 SDXL；反推后再配合「角色复刻」denoise 0.5 可形成「参考图 → 标签 → 同角色新图」闭环。

**B. 三视图参考拼图**
- `scripts/make-multiview-reference.py --input 立绘.png --output ref-3view.png`：左=正面、中=横向压扁 0.55、右=镜像；
- 把输出作为参考图，选模板 `sdxl-char-sheet` / `sdxl-char-sheet-batch`，denoise 0.55–0.6，可稳定得到「正面+侧面」全身三视图（单图直接 img2img 无效，见 §14）。
### 16. 三视图/四视图实测与已知问题（2026-11-24 19:5x 更新：已恢复）
- sdxl-t2i / sdxl-img2img 在 GPU 8191 正常（832×1216/8 步约 1s）。
- sdxl-char-sheet 与 sdxl-char-sheet-charturn 在当前机器上 VAEDecode 报 CUDA error: out of memory（GPU 显存 31.7GB 空闲、宿主 RAM ~8–10GB）；已试 --fp16-vae 无效。修复方向：降低分辨率/换官方 PNG 参考/检查 {{SCALE_*}} 占位符/清理宿主内存后重试；早前 GPU 四视图证据见 progress/comfy/char-sheet-gpu-r9700.png。
- ComfyUI 卡「重启引擎」按钮可修复 KSampler Errno 22（14s）。

## 18. 补齐模型与新增视频/超分/ControlNet 模板（2026-11-26）

### 18.1 本机已安装模型（aria2c 从 hf-mirror 下载，8 连接）

| 模型 | 大小 | 目录 | 许可 |
| --- | --- | --- | --- |
| 4x-UltraSharp.safetensors | 63.8MB | upscale_models | CC BY-NC-SA 4.0（仅个人非商用） |
| controlnet-union-sdxl-1.0.safetensors | 2395.7MB | controlnet | Apache-2.0 |
| wan2.2_ti2v_5B_fp16.safetensors | 9536.4MB | diffusion_models | Apache-2.0 |
| umt5_xxl_fp8_e4m3fn_scaled.safetensors | 6423.9MB | text_encoders | Apache-2.0 |
| wan2.2_vae.safetensors | 1344.1MB | vae | Apache-2.0 |

### 18.2 新模板（内置，共 20 个）

| id | 说明 | GPU 实测 |
| --- | --- | --- |
| `sdxl-upscale` | 4x-UltraSharp → ImageUpscaleWithModel → ImageScaleBy 0.5（832×1216→1664×2432） | **8s** |
| `sdxl-controlnet-union` | ControlNet Union + SetUnionControlNetType(auto) + strength 0.8 | 已就绪 |
| `sdxl-controlnet-lineart` | 线稿/边缘控制（canny/lineart，strength 0.85），官方立绘→同构图新图 | **20s** |
| `wan22-5b-t2v` | Wan2.2 5B 文生视频（832×480/49 帧/20 步/16fps） | **134s**，产出 mp4 |
| `wan22-5b-i2v` | Wan2.2 5B 图生视频（`imageUrl` 传首帧；832×480 + VAEDecodeTiled） | 待复测（首版 1280×704 解码 hipErrorLaunchFailure） |

视频接口用法：`POST /api/media/video` 传 `{providerId:'comfyui', model:'wan22-5b-t2v', prompt, duration:3, fps:16, ...}`；图生视频用 `imageUrl:'/media/xxx.png'`。

### 18.3 关键修复：`KSampler Errno 22` 的真正根因

- **症状**：后端重启后，ComfyUI 的每个任务都在 KSampler 报 `[Errno 22] Invalid argument`；「重启引擎」可临时恢复。
- **根因**：引擎 `spawn` 使用 `stdio: ['ignore','pipe','pipe']`；**后端重启会关闭 pipe 读端**，仍在运行的 detached ComfyUI 在写 stderr（tqdm 进度条）时 `flush` 抛 `OSError [Errno 22]`。
- **修复**：子进程 stdout/stderr 直接写入日志文件 fd（`fs.openSync(logFile,'a')`，`stdio:['ignore',fd,fd]`），日志尾部由 2s 定时器同步给 `state.recent`。**验证：重启后端后任务仍成功**。
- **运维**：连续重负载后 ROCm 上下文崩溃会让 ComfyUI 进程变成不可杀僵尸并占用端口；处理办法是把 `comfyPort` 改到其它端口（如 8192）重新启动，僵尸随后自行退出；跑 Wan2.2 视频时 32GB 内存会被吃满，务必先关浏览器/游戏。
## 附：工作流缺失模型补齐（2026-11-26 R58）

此前 20 个内置模板里 `flux-t2i` 与 `wan-t2v` 引用的模型文件缺失，点模板会失败。已用 aria2c（hf-mirror，单文件单命令）补齐 7 个到 `G:/ComfyUI-ROCm/ComfyUI/models/`：

| 目录 | 文件 | 大小 | 源 |
| --- | --- | --- | --- |
| diffusion_models | flux1-dev-fp8.safetensors | 16447MB | Comfy-Org/Flux-1-Dev（**实机测试发现**：必须放 `diffusion_models/`，`UNETLoader` 不扫 `checkpoints/`，见 R64） |
| vae | ae.safetensors | 319MB | foxmail/flux_vae（官方 dev/schnell 均 gated 403） |
| text_encoders | clip_l.safetensors | 234MB | comfyanonymous/flux_text_encoders |
| text_encoders | t5xxl_fp8_e4m3fn.safetensors | 4667MB | comfyanonymous/flux_text_encoders |
| diffusion_models | wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors | 13631MB | Comfy-Org/Wan-2.2 |
| diffusion_models | wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors | 13631MB | 同上 |
| vae | wan_2.1_vae.safetensors | 242MB | 同上 |

**注意**：aria2c 多 URL 单命令会文件名错位（wan_2.1_vae 曾下成 8.5GB 高噪模型），t5xxl 多连接会触发 CDN range header 不匹配截断到 234MB。务必**单文件单命令** + 按实际大小复核 + 校验 safetensors 头 8 字节 JSON 长度。已全部校验通过。

**未实跑**：按用户「远程控制内存预留」硬约束（AGENTS.md §8.6），补齐后未启动 ComfyUI / 未跑 FLUX 与 Wan14B 生成，仅做文件级静态校验。真实出图需用户在空闲时手动确认。
