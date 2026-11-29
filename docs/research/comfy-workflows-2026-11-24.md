# ComfyUI 生图 / 生视频工作流调研与接入评估（2026-11-24）

> **调研范围**：B 站、GitHub 社区里口碑较好、可落地的 ComfyUI 生图 / 生视频 / 编辑 / 放大 / 姿态工作流。
> **本机基线**：ComfyUI 0.46（GPU 实例 8191 · AMD Radeon AI PRO R9700 32G / ROCm 10.1；CPU 备用 8190）；现有模型 `animagine-xl-3.1.safetensors`、角色 LoRA `GirlsFrontline2_SDXL_LoRA`、多视图 LoRA `il-xl-charturn-multiview`。
> **抓取时间**：2026-11-24 23:40 起（Asia/Shanghai），本报告成稿于 2026-11-24 夜间；所有网页来源均在本轮内抓取。
> **本轮边界（按要求）**：**没有改任何源码 / 脚本 / package.json；没有下载任何模型；没有启停 ComfyUI 或 57301；所有工作流均未在引擎里实际跑过**。文中耗时 / 显存均为基于本机已实测基线的**估算**，已单独标注「未测」。
> **结论速览**：A 类 3 个（现有模型即可复现，建议立即接入）、B 类 5 个（需下载模型后再接）、C 类 6 个（本轮不建议）。

---

## 1. 调研方法

### 1.1 检索词（中英混合，2026-11-24）

| 方向 | 检索词 |
| --- | --- |
| 高清修复 / 放大 | `ComfyUI 高清修复 hires fix 工作流`、`ComfyUI 只用核心节点 工作流 不用插件`、`ComfyUI SDXL hires fix workflow core nodes`、`bilibili ComfyUI 高清放大 工作流` |
| 扩图 / 局部编辑 | `bilibili ComfyUI 扩图 outpainting 工作流`、`ComfyUI 图拓图 Outpainting 原理和工作流搭建`、`ComfyUI inpaint 工作流` |
| 角色设定图 / 表情 | `bilibili ComfyUI 三视图 工作流 SDXL`、`bilibili ComfyUI 表情差分 工作流`、`ComfyUI 角色设定图 工作流` |
| 视频 | `ComfyUI Wan2.2 workflow VRAM 24GB`、`bilibili ComfyUI Wan2.2 文生视频 工作流 教程 2026`、`ComfyUI LTX-Video workflow 显存`、`ComfyUI 图生视频 本地 工作流 bilibili 2026` |
| 图像编辑大模型 | `ComfyUI Qwen-Image-Edit workflow VRAM`、`ComfyUI FLUX.2 Klein workflow`、`ComfyUI Flux Kontext 工作流` |
| 模型 / 许可 | `ComfyUI 4x-UltraSharp upscale model license`、`animagine-xl-3.1 license`、`controlnet-union-sdxl license` |
| 社区合集 | `GitHub awesome ComfyUI workflows 工作流 合集`、`ComfyUI workflow collection github` |

### 1.2 来源与抓取方式（重要：本机网络限制）

| 来源 | 抓取方式 | 状态 / 说明 |
| --- | --- | --- |
| ComfyUI 官方文档 `docs.comfy.org` | `web_fetch` 直连（`.md` 后缀返回干净 Markdown） | ✅ 正常，教程 / 内置节点文档均按页面逐个抓取 |
| GitHub 仓库（星标 / 描述 / 最近推送） | `web_fetch` → **`ungh.cc` 只读 API 代理** | ⚠️ `github.com` / `api.github.com` 直连 `fetch failed`（网络拦截）；星标为 **2026-11-24 当日代理快照**，不是 GitHub 官方实时 API |
| HuggingFace 模型卡 / 文件大小 | `web_fetch` → **`hf-mirror.com` 镜像**（`/api/models/...`、`/tree/main/...`） | ⚠️ `huggingface.co` 直连失败；许可证、likes、下载量、**文件字节数**来自镜像 API（与 HF 同源数据） |
| B 站 | `web_fetch` 直连视频页 | ⚠️ 部分页面返回「验证码」；能抓到的只有标题。**播放量 / 点赞数未取得**，热度只用标题、发布日期、搜索排序与二手转载引用佐证，相关行已标注 |
| ComfyUI 模板仓库 | `Comfy-Org/workflow_templates`（GitHub，经 ungh.cc） | ✅ 官方模板仓库 1539★，2026-11-23 仍有推送 |

> 未使用 GitHub Star 历史、B 站播放量 API 等需要鉴权 / 易被风控的数据源；**没有编造热度数字**。

### 1.3 评级口径

| 评级 | 含义 | 判定标准 |
| --- | --- | --- |
| **A** | 建议立即接入 | 只用 ComfyUI **核心节点**；用本机现有模型（animagine / 两个 LoRA）即可复现；零下载或仅需现有素材；接入成本 ≤ 1 个模板 |
| **B** | 需下载模型后再接入 | 思路 / 节点没问题，但要新增模型文件（含 < 2GB 的小模型、或 4–30GB 的大模型）；本轮不下载，只做评估 |
| **C** | 不建议（本轮） | 许可证 / 体积 / 与现有路线重叠 / 依赖自定义节点或专用检测模型，收益低于维护成本 |

### 1.4 本机可用的「已实测基线」（用于估算，不代表本轮实测）

| 项目 | 数值 | 来源 |
| --- | --- | --- |
| SDXL 1024×1024 / 20 步 | **6.0–7.1s**（GPU 8191） | `docs/modules/amd-gpu.md` |
| SDXL 832×1216 / 26 步 | **7.0s** | 同上 |
| 多视图 LoRA 四视图 1216×832 / 26 步 | **12–24s**（热 / 冷） | `docs/modules/comfyui.md` §14.9 |
| 现有模板 | `sdxl-t2i`、`sdxl-anime`、`sdxl-img2img`、`sdxl-anime-lora`、`sdxl-char-repro/scene/sheet/sheet-batch/bg-inpaint`、`wan-t2v` 等 12 个 + 示例库（含 **`sdxl-anime-hires`**） | `docs/modules/comfyui.md` §5 |
| 已知坑 | 大图 `VAEDecode` 曾在宿主内存紧张时 CUDA OOM；建议大图用 **`VAEDecodeTiled`** | `docs/modules/comfyui.md` §14 |

---

## 2. 候选总表（14 个）

### 2.1 图像类（文生图 / 编辑 / 放大 / 姿态）

| # | 名称 | 类型 | 核心节点与依赖模型 | 显存 / 耗时估算（R9700，未测） | 许可证 | 社区热度 / 口碑 | 主要风险 | 评级 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A1 | **SDXL Hires Fix 二段放大**（把现有示例 `sdxl-anime-hires` 转正） | 文生图→放大 | `CheckpointLoaderSimple` → `CLIPTextEncode`×2 → `EmptyLatentImage` → `KSampler` → **`LatentUpscaleBy`(×1.5)** → `KSampler`(denoise 0.45) → **`VAEDecodeTiled`** → `SaveImage`；仅 `animagine-xl-3.1` | 1024²→1536²：显存约 **10–14GB**，两段合计约 **20–30s/张** | animagine：openrail++ | 官方两段式教程明确「latent 放大 + 二段 denoise 0.4–0.6」；本仓库已内置同结构示例；ComfyUI_examples 4708★；B 站高清修复教程长期热门 | denoise > 0.55 易「换脸 / 过锐」；1536 级别纹理可能塑料感；大图解码需 tiled | **A** |
| A2 | **扩图 Outpaint**（核心节点零新增模型） | 编辑（扩画布） | `LoadImage` → **`ImagePadForOutpaint`** → **`VAEEncodeForInpaint`** → `KSampler`(denoise 0.85–0.95) → `VAEDecodeTiled` → `SaveImage`；仅 `animagine` | 832×1216 左右各扩 256 → 1344×1216：显存约 **12–18GB**，约 **15–25s/张** | 同上 | 官方有专门 Outpaint 教程（`Pad Image for Outpainting` 为核心节点）；B 站「手摸手扩图 / 拓图」类教程常见，但多数方案额外用 fooocus-inpaint / BrushNet 插件模型 | **没有 inpaint 专用模型时接缝、色调可能不完美**；提示词需描述补全后的完整场景；denoise 太高会改原图 | **A** |
| A3 | **角色表情差分设定图**（提示词网格路线） | 文生图 | `CheckpointLoaderSimple` → *可选* `LoraLoader`(角色 LoRA 0.6–0.7) → `CLIPTextEncode`×2 → `EmptyLatentImage`(batch 1–4) → `KSampler` → `VAEDecode` → `SaveImage`；仅 animagine + 现有角色 LoRA | 1216×832：显存约 **8–12GB**，单张约 **7s**、batch 4 约 **25–30s** | 同上 | B 站「人物表情编辑 / 一键多表情差分」教程很受欢迎（但主流用 PixelSmile 等专用模型 + 自定义节点）；本机已有角色 LoRA，可先做轻量版 | 纯提示词网格的**表情精度和一致性有限**；多格布局容易糊/串格；不是像素级表情控制（见 C 类 PixelSmile） | **A** |
| B1 | **4x-UltraSharp 超分放大** | 放大 | `UpscaleModelLoader` → **`ImageUpscaleWithModel`**（内部自动分块）→ `ImageScaleBy` → `SaveImage`；新增 1 个 67MB ESRGAN 模型 | 1024→4096 tiled：显存约 **4–6GB**，约 **2–5s/张**（估算） | **CC BY-NC-SA 4.0（禁止商用）** | HF 80 likes；ComfyUI 官方放大教程即以 ESRGAN 类模型为例；社区工作流极常用 | **非商用许可**（对外分发/商用需换模型）；二次元线条可能过锐；与 A1 二段放大效果重叠 | **B** |
| B2 | **SDXL ControlNet Union**（姿态 / 深度 / Canny / 线稿 / 局部重绘/扩图） | 姿态 / 结构控制 | `ControlNetLoader` → **`ControlNetApplyAdvanced`** → `KSampler`；新增 **2.51GB** union 模型；骨架/深度图预处理可选 `Fannovel16/comfyui_controlnet_aux`（自定义节点）或外部出图 | 1024²：显存约 **11–14GB**，约 **8–12s/张**（估算） | **Apache-2.0** | HF 1885 likes / 约 23 万下载；`comfyui_controlnet_aux` 4297★ | 需要控制图（骨架/深度）；union 在**动漫薄涂**上的强度/画风漂移未验证；自定义预处理节点属于「非核心依赖」 | **B** |
| B3 | **FLUX.2 Klein 4B（fp8）图像编辑** | 编辑 / 多参考 | `UNETLoader`（或新版 Load Diffusion Model）+ `CLIPLoader`(qwen3-4b) + `VAELoader`(flux2) → 文本编码 → `KSampler`(cfg=1) → `VAEDecode`；新增 4B 模型 + 文本编码器 + VAE | **官方数字：蒸馏版 8.4GB VRAM / base 9.2GB**；下载 **≈8.3GB**（fp4 文本编码器）或 **≈12.5GB**（bf16）；R9700 时间未测 | **Apache-2.0** | Comfy-Org 仓库 165 万下载；BFL 官方开源；2026 年社区最热门的小型编辑模型之一 | 需要较新 ComfyUI 节点；**Windows ROCm + fp8 未验证**；底模偏写实，动漫风格需 LoRA/提示词适配 | **B** |
| B4 | **Qwen-Image-Edit-2511（int8 / fp8）** | 编辑 / 多角度 / 角色一致 | `UNETLoader` + `CLIPLoader`(qwen2.5-vl-7b) + `VAELoader` + Qwen 编辑编码节点 + `KSampler`；内置多角度 LoRA / 材质替换模板 | **权重 ≈30.1GB**（int8 20.5GB + 文本编码器 fp8 9.38GB + VAE 0.25GB）；32GB 显存**临界**，预计需 offload；时间未测 | **Apache-2.0** | HF 1584 likes / 约 23.9 万下载；官方 ComfyUI 教程 + 多角度 3D 相机模板 | **显存/内存临界**（本机宿主 RAM 仅 31.5GB，已有过整机 OOM 教训）；ROCm 兼容性未知；下载约 30GB | **B** |
| C1 | FLUX.1 Kontext dev 编辑 | 编辑 | 12B；fp16 权重约 24GB，社区 fp8 约 12GB | 32GB 可跑 fp8（未测） | **非商业**（flux-1-dev-non-commercial-license） | HF 2984 likes / 15.3 万下载 | 许可限制 + 体积大；Qwen-Image-Edit-2511 是 Apache-2.0 的更优替代 | **C** |
| C2 | Anima Base v1（2B 动漫底模） | 文生图 | `UNETLoader` + `CLIPLoader`(qwen3-0.6b) + `VAELoader`；新增 4.18GB 底模 | 2B：显存约 **6–8GB**，速度应快于 SDXL（未测） | **circlestone-labs 非商业许可** | HF 2691 likes / 205 万下载；Comfy Org 官方合作、原生支持 | 非商用；与现有 animagine 功能重叠；**没有对应的角色 LoRA / 工作流积累**，切换成本高 | **C** |
| C3 | IPAdapter / InstantID 角色一致性 | 角色一致 | 自定义节点 + 0.7–2GB 适配模型 | 未测 | 以各仓库 / 模型卡为准（未逐一核） | `ComfyUI_IPAdapter_plus` 6190★，社区经典 | 动漫脸 + InsightFace 识别弱；与现有「角色 LoRA + charturn 多视图」路线重叠；需额外插件 | **C** |
| C4 | Impact Pack FaceDetailer 修脸 | 局部修脸 | 自定义节点 + 人脸检测模型（~50MB） | 未测 | 见仓库 LICENSE（未核） | `ComfyUI-Impact-Pack` 3383★ | 核心节点无法定位人脸；动漫 / 侧脸 / 遮挡检测不稳；修脸容易改身份 | **C** |
| C5 | Ultimate SD Upscale / comfyui-inpaint-nodes | 分块放大 / inpaint | 自定义节点包 | 未测 | 见仓库 LICENSE（未核） | `ComfyUI_UltimateSDUpscale` 1585★、`comfyui-inpaint-nodes` 1253★ | 接缝 / 显存峰值 / 依赖维护；A1+B1 已覆盖大部分收益 | **C** |

### 2.2 视频类

| # | 名称 | 类型 | 核心节点与依赖模型 | 显存 / 耗时估算（R9700，未测） | 许可证 | 社区热度 / 口碑 | 主要风险 | 评级 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B5 | **Wan2.2 TI2V-5B**（文生 / 图生视频） | 视频 | `UNETLoader`(wan2.2_ti2v_5B_fp16) + `CLIPLoader`(umt5) + `VAELoader`(wan2.2_vae) → `CLIPTextEncode`×2 → **`Wan22ImageToVideoLatent`** → `KSampler` → `VAEDecode` → `CreateVideo` → `SaveVideo`；全新 3 个模型文件 | 权重合计 **≈18.2GB**（5B 10.0GB + umt5 fp8 6.74GB + VAE 1.41GB）；官方称 **8GB 显存即可**（原生 offload）；R9700 32GB 空间充足；5s 片段耗时**未测** | **Apache-2.0** | Wan-2.2 仓库 1067 likes / 约 1046 万下载；B 站 Wan2.2 文生/图生视频教程大量（如 BV1XweF66ENV、BV19mVh6mEmZ） | 本机内置 `wan-t2v` 是 **14B 双模型**结构，不能直接复用，需要新建 5B 模板；生成时长 / 显存峰值未实测；动漫画风表现需实测 | **B** |
| C6 | LTX-2（19B，音视频同步） | 视频 + 音频 | 原生节点；fp8 扩散 27.1GB + Gemma3-12B 文本编码器（fp8 版仍有数十 GB 量级） | 32GB 显存**需要重度 offload**；下载 **40GB+**（Comfy-Org 仓库总 63GB） | **自定义社区许可**（ltx-2-community-license-agreement） | HF 1817 likes / 28.5 万下载；Lightricks 官方 4275★ | 体积 / 显存 / 许可三重风险；本机无视频模型积累，先上 5B 更稳 | **C** |

> 表中「显存 / 耗时」除注明「官方数字」外，均为按 §1.4 基线线性推算的**估算**，本轮**没有实测**。

---

## 3. 评级结论

### 3.1 A 类（建议立即接入，共 3 个）

1. **A1 · SDXL Hires Fix 二段放大**：零新增模型；本仓库其实已有示例 `sdxl-anime-hires`（`LatentUpscaleBy ×1.5` + 二段 `denoise 0.45`），但**还没转成内置模板、也没在 R9700 上固参**。建议直接转正并把 `VAEDecode` 换成 `VAEDecodeTiled`（规避大图解码 OOM）。
2. **A2 · Outpaint 扩图**：零新增模型，官方核心节点 `ImagePadForOutpaint` + `VAEEncodeForInpaint`。这是本轮两个「现有模板没有、但现有模型完全能做」的新能力之一（另一个是 A3），优先级最高。
3. **A3 · 角色表情差分设定图**：零新增模型，用 animagine + 现有角色 LoRA + 提示词网格。作为「轻量表情差分」先跑通，**不承诺**达到 PixelSmile 那种像素级表情编辑效果。

### 3.2 B 类（需下载模型后再接入，共 5 个）

| 优先 | 项目 | 下载量 | 主要用途 | 建议 |
| --- | --- | --- | --- | --- |
| B-1 | 4x-UltraSharp | **67MB** | 4× 超分放大 | 成本最低，下一轮可顺带验证；注意**非商用许可** |
| B-2 | SDXL ControlNet Union | **2.51GB** | 姿态 / 深度 / Canny / 线稿 / 局部重绘扩图 | 需要骨架图或 `comfyui_controlnet_aux`；先做 1 张姿态图验证 |
| B-3 | FLUX.2 Klein 4B fp8 | **≈8.3–12.5GB** | 图像编辑 / 多参考一致性 | 2026 年最值得试的小型编辑模型；先确认 0.46 是否有对应节点 |
| B-4 | Qwen-Image-Edit-2511 | **≈30GB** | 角色一致编辑 / 多角度 | 显存和下载都偏重，**放到 GPU 内存/驱动更稳时再上** |
| B-5 | Wan2.2 TI2V-5B | **≈18.2GB** | 文生 / 图生视频 | 视频页从「有模板没模型」变可用的最短路径；需新建 5B 模板 |

### 3.3 C 类（本轮不建议，共 6 个）

- **C1 FLUX.1 Kontext dev**：非商业许可 + 12B 体积，且 Qwen-Image-Edit-2511（Apache-2.0）在编辑一致性上更有优势。
- **C2 Anima 2B**：非商业许可，且与 animagine 重叠——本机角色资产、LoRA、模板全在 SDXL 上，换底模等于重做。
- **C3 IPAdapter / InstantID**：与「角色 LoRA + charturn 多视图」重叠，动漫脸识别是短板。
- **C4 Impact Pack FaceDetailer**：核心节点无法定位人脸；动漫场景检测不稳，修脸易改身份。
- **C5 Ultimate SD Upscale / comfyui-inpaint-nodes**：需要插件，接缝与显存问题多；A1（latent 二段）+ B1（ESRGAN）已覆盖 80% 场景。
- **C6 LTX-2**：音视频同步很香，但 19B / 40GB+ 下载 / 自定义许可，本机本轮不碰。

---

## 4. A 类可复现节点图与参数建议

> 以下均为 **ComfyUI「Save (API Format)」结构草案**（`id → {class_type, inputs}`），可直接被星巢「导入工作流 JSON」使用；占位符由星巢替换。
> ⚠️ 草案**未在引擎里跑过**，导入后先看节点是否全部命中（本机 ComfyUI 0.46 的核心节点名已按官方内置节点文档核对：`LatentUpscaleBy`、`ImagePadForOutpaint`、`VAEEncodeForInpaint`、`VAEDecodeTiled`、`ImageUpscaleWithModel`、`ControlNetApplyAdvanced`、`RepeatLatentBatch` 均存在）。

### 4.1 A1 · SDXL Hires Fix 二段放大（建议转正为内置模板）

**节点链**：`CheckpointLoaderSimple → CLIPTextEncode×2 → EmptyLatentImage → KSampler(denoise 1.0) → LatentUpscaleBy(×1.5) → KSampler(denoise 0.45) → VAEDecodeTiled → SaveImage`

```json
{
  "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "{{CHECKPOINT}}" } },
  "2": { "class_type": "CLIPTextEncode", "inputs": { "text": "{{PROMPT}}", "clip": ["1", 1] } },
  "3": { "class_type": "CLIPTextEncode", "inputs": { "text": "{{NEGATIVE}}", "clip": ["1", 1] } },
  "4": { "class_type": "EmptyLatentImage", "inputs": { "width": "{{WIDTH}}", "height": "{{HEIGHT}}", "batch_size": 1 } },
  "5": { "class_type": "KSampler", "inputs": {
    "model": ["1", 0], "positive": ["2", 0], "negative": ["3", 0], "latent_image": ["4", 0],
    "seed": "{{SEED}}", "steps": "{{STEPS}}", "cfg": "{{CFG}}",
    "sampler_name": "{{SAMPLER}}", "scheduler": "{{SCHEDULER}}", "denoise": 1.0
  } },
  "6": { "class_type": "LatentUpscaleBy", "inputs": { "samples": ["5", 0], "upscale_method": "nearest-exact", "scale_by": 1.5 } },
  "7": { "class_type": "KSampler", "inputs": {
    "model": ["1", 0], "positive": ["2", 0], "negative": ["3", 0], "latent_image": ["6", 0],
    "seed": "{{SEED}}", "steps": 20, "cfg": 6.5,
    "sampler_name": "euler_ancestral", "scheduler": "normal", "denoise": 0.45
  } },
  "8": { "class_type": "VAEDecodeTiled", "inputs": { "samples": ["7", 0], "vae": ["1", 2], "tile_size": 512, "overlap": 64, "temporal_size": 64, "temporal_overlap": 8 } },
  "9": { "class_type": "SaveImage", "inputs": { "filename_prefix": "starnest-hires", "images": ["8", 0] } }
}
```

**参数建议（R9700 / animagine）**

| 参数 | 建议 | 说明 |
| --- | --- | --- |
| 首段尺寸 | 832×1216（竖）或 1216×832（横） | 与现有模板一致，避免首段就过大 |
| `scale_by` | **1.5**（1024→1536 级别）；2.0 只建议 1024² 以下 | 2.0 容易双头 / 纹理塑料 |
| 二段 `denoise` | **0.40–0.50**（甜点 0.45） | >0.55 开始改构图 / 换脸 |
| 二段 `steps` / `cfg` | 20 / 6.5 | 与首段同 sampler 即可 |
| 采样器 | `euler_ancestral` + `normal` | 与现有动漫模板一致 |
| 解码 | `VAEDecodeTiled`（512/64） | 大图必开，规避宿主内存紧张时的 VAE OOM |
| 预计耗时 | 20–30s/张（两段合计，**估算**） | 第二段约 2.25 倍像素、但只需 20 步 |

**验收标准**：1536 级别无明显双头 / 多肢体；角色发色、瞳色、发饰与首段一致；截图与首段并排对比无「换风格」；不出现 VAE OOM。

### 4.2 A2 · Outpaint 扩图（本轮首推）

**节点链**：`CheckpointLoaderSimple → LoadImage({{IMAGE}}) → ImagePadForOutpaint(left/right 256) → VAEEncodeForInpaint(mask 来自 pad 节点) → KSampler(denoise 0.85) → VAEDecodeTiled → SaveImage`

```json
{
  "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "{{CHECKPOINT}}" } },
  "2": { "class_type": "LoadImage", "inputs": { "image": "{{IMAGE}}" } },
  "3": { "class_type": "ImagePadForOutpaint", "inputs": { "image": ["2", 0], "left": 256, "top": 0, "right": 256, "bottom": 0, "feathering": 40 } },
  "4": { "class_type": "CLIPTextEncode", "inputs": { "text": "{{PROMPT}}", "clip": ["1", 1] } },
  "5": { "class_type": "CLIPTextEncode", "inputs": { "text": "{{NEGATIVE}}", "clip": ["1", 1] } },
  "6": { "class_type": "VAEEncodeForInpaint", "inputs": { "pixels": ["3", 0], "vae": ["1", 2], "mask": ["3", 1], "grow_mask_by": 24 } },
  "7": { "class_type": "KSampler", "inputs": {
    "model": ["1", 0], "positive": ["4", 0], "negative": ["5", 0], "latent_image": ["6", 0],
    "seed": "{{SEED}}", "steps": 28, "cfg": 6.5,
    "sampler_name": "euler_ancestral", "scheduler": "normal", "denoise": 0.85
  } },
  "8": { "class_type": "VAEDecodeTiled", "inputs": { "samples": ["7", 0], "vae": ["1", 2], "tile_size": 512, "overlap": 64, "temporal_size": 64, "temporal_overlap": 8 } },
  "9": { "class_type": "SaveImage", "inputs": { "filename_prefix": "starnest-outpaint", "images": ["8", 0] } }
}
```

**参数建议**

| 参数 | 建议 | 说明 |
| --- | --- | --- |
| 扩边 | 竖图左右各 **256**；横图上下各 256 | 一次扩太多会「跑题」；分两次扩更稳 |
| `feathering` | **40**（24–64） | 过渡越柔，接缝越不明显 |
| `grow_mask_by` | **24** | 给边缘留过渡区，避免硬边 |
| `denoise` | **0.80–0.92**（建议 0.85） | 太低补不出内容，太高会重绘原图；**原图区域可靠 mask 保护** |
| 提示词 | 描述**扩展后的完整场景**（如 `1girl, upper body, standing, cherry blossoms, sky, wide shot, outdoors`） | 只写角色，扩出来的区域容易空白/糊 |
| 负面词 | `cropped, border, frame, watermark, text, worst quality` | 抑制「画框 / 裁切感」 |
| 预计耗时 | 15–25s/张（**估算**） | 1344×1216、28 步 |

**风险与回退**：没有 SDXL inpaint 专用权重时，接缝与透视可能不完美。若 1 张验证效果不佳：① 降 `denoise` 到 0.75 并分两次小步扩；② 换 B-2 的 ControlNet Union（其 union 权重含 outpaint/inpaint 模式）；③ 再考虑下载 SDXL-inpaint 专用模型（本轮不推荐先做）。

**验收标准**：原图区域内容不漂移（角色脸/发饰可对照）；扩展区与边缘色调一致；无明显竖线接缝；人物比例不变形。

### 4.3 A3 · 角色表情差分设定图（轻量版）

**节点链**：`CheckpointLoaderSimple → LoraLoader({{LORA}}/{{LORA_STRENGTH}}) → CLIPTextEncode×2 → EmptyLatentImage(batch {{BATCH}}) → KSampler → VAEDecode → SaveImage`

```json
{
  "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "{{CHECKPOINT}}" } },
  "2": { "class_type": "LoraLoader", "inputs": { "model": ["1", 0], "clip": ["1", 1], "lora_name": "{{LORA}}", "strength_model": "{{LORA_STRENGTH}}", "strength_clip": "{{LORA_STRENGTH}}" } },
  "3": { "class_type": "CLIPTextEncode", "inputs": { "text": "{{PROMPT}}", "clip": ["2", 1] } },
  "4": { "class_type": "CLIPTextEncode", "inputs": { "text": "{{NEGATIVE}}", "clip": ["2", 1] } },
  "5": { "class_type": "EmptyLatentImage", "inputs": { "width": 1216, "height": 832, "batch_size": "{{BATCH}}" } },
  "6": { "class_type": "KSampler", "inputs": {
    "model": ["2", 0], "positive": ["3", 0], "negative": ["4", 0], "latent_image": ["5", 0],
    "seed": "{{SEED}}", "steps": 26, "cfg": 6.5,
    "sampler_name": "euler_ancestral", "scheduler": "normal", "denoise": 1.0
  } },
  "7": { "class_type": "VAEDecode", "inputs": { "samples": ["6", 0], "vae": ["1", 2] } },
  "8": { "class_type": "SaveImage", "inputs": { "filename_prefix": "starnest-expression-sheet", "images": ["7", 0] } }
}
```

**提示词公式（可直接套）**

- 正向：`expression sheet, multiple expressions, same character, same outfit, upper body, six expressions, smile, angry, surprised, sad, shy, neutral, grid layout, white background, character design sheet, 1girl, 95 (girls frontline), black hair, long straight hair, blunt bangs, golden eyes, blue flower hair ornament, black headband, white dress, blue ribbon, white gloves, black thighhighs, masterpiece, best quality`
- 负向：`different outfit, different hairstyle, multiple characters, extra heads, text, watermark, low quality, worst quality, cropped`

**参数建议**

| 参数 | 建议 | 说明 |
| --- | --- | --- |
| LoRA 权重 | **0.6–0.7**（角色 LoRA） | >0.8 会把姿势/表情拉回训练集 |
| 尺寸 | **1216×832 横版** | 横版才排得下 6 格 |
| batch | **2–4**（同 prompt 不同噪声，挑一张） | 星巢 `{{BATCH}}` 最大 4 |
| 步数 / CFG | 26 / 6.5 | 与现有动漫模板一致 |
| 预计耗时 | 单张约 7s，batch 4 约 25–30s（**估算**） | 基于 832×1216/26 步 7.0s |
| 失败回退 | 逐表情单张生成（同 seed 只换 `smile` / `angry` …）+ 外部拼版 | 布局稳但需要 6 次调用 |

**验收标准**：一张图里能稳定排出 ≥4 个表情且同一角色；负向能压住「换装 / 换发色 / 多角色」；表情与提示词大致对应。

### 4.4 星巢接入方式（不改代码）

- 图像页 / 引擎工作台 → **导入「Save (API Format)」工作流 JSON**（A1/A2/A3 均可）；
- 或 `PUT /api/media/comfy/templates/<id>` 保存为用户模板，再用 `POST /api/media/image` 调用；
- 新模板建议 id：`sdxl-hires-2pass`、`sdxl-outpaint`、`sdxl-expression-sheet`；
- 占位符使用清单：A1 用 `{{CHECKPOINT}} {{PROMPT}} {{NEGATIVE}} {{SEED}} {{WIDTH}} {{HEIGHT}} {{STEPS}} {{CFG}} {{SAMPLER}} {{SCHEDULER}}`；A2 额外用 `{{IMAGE}}`；A3 用 `{{LORA}} {{LORA_STRENGTH}} {{BATCH}}`；
- A2 的扩边量是固定值（256），如需「按目标宽高动态扩边」，需要代码侧新增占位符（**本轮不改代码**，先固定值验证）。

---

## 5. B 类模型清单（大小 / 来源 / 预计显存 / 许可证）

| 项目 | 文件与大小（HF 文件树实测字节数） | 来源 | 许可证 | 预计显存 / 备注 |
| --- | --- | --- | --- | --- |
| B1 4x-UltraSharp | `4x-UltraSharp.safetensors` **66.86MB** | https://huggingface.co/Kim2091/UltraSharp | **CC BY-NC-SA 4.0（非商用）** | 分块推理，约 4–6GB；可换 Real-ESRGAN 系列（许可需另行核对） |
| B2 ControlNet Union SDXL | `diffusion_pytorch_model.safetensors` **2.51GB**（1.256B 参数 F16） | https://huggingface.co/xinsir/controlnet-union-sdxl-1.0 | **Apache-2.0** | 叠加在 SDXL 上约 +2.5GB；1024² 总约 11–14GB |
| B3 FLUX.2 Klein 4B | 扩散模型 fp8 **≈4.08GB**；文本编码器 `qwen_3_4b.safetensors` **8.04GB**（或 fp4 **3.85GB**）；VAE **336MB** | https://huggingface.co/black-forest-labs/FLUX.2-klein-4b-fp8 、https://huggingface.co/Comfy-Org/Flux-2-Klein-4B | **Apache-2.0** | 官方：蒸馏版 **8.4GB VRAM**、base **9.2GB**；合计下载 ≈8.3GB（fp4）或 ≈12.5GB（bf16） |
| B4 Qwen-Image-Edit-2511 | 扩散 int8 **20.50GB**（bf16 40.86GB）；文本编码器 fp8 **9.38GB**；VAE **253.8MB** | https://huggingface.co/Qwen/Qwen-Image-Edit-2511 、https://huggingface.co/Comfy-Org/Qwen-Image-Edit_ComfyUI | **Apache-2.0** | 权重合计 **≈30.1GB**；32GB 显存临界，预计要 offload；下载约 30GB |
| B5 Wan2.2 TI2V-5B | 扩散 `wan2.2_ti2v_5B_fp16.safetensors` **10.00GB**；`umt5_xxl_fp8_e4m3fn_scaled.safetensors` **6.74GB**；`wan2.2_vae.safetensors` **1.41GB** | https://huggingface.co/Comfy-Org/Wan-2.2 （旧名 `Wan_2.2_ComfyUI_Repackaged`） | **Apache-2.0（官方明确可商用）** | 合计 **≈18.2GB**；官方：5B 版 **8GB 显存 + 原生 offload 可跑**；32GB 充足 |

**B 类接入注意**

- 以上模型**本轮一个都没有下载**；表内大小来自 `hf-mirror.com` 文件树 API（`/api/models/<id>/tree/main/...`），不是估值。
- B3/B4/B5 都要求较新的 ComfyUI 核心节点；本机 0.46 是否已全部包含**未用 `/object_info` 核对**（未启动引擎）。
- Windows ROCm 对 **fp8 / int8** 模型的算子支持未验证；B4 的「30GB 权重 + 32GB 系统内存」在宿主内存紧张时有整机 OOM 风险（参见 `docs/modules/amd-gpu.md` §1 与 `docs/modules/comfyui.md` §14 的 OOM 记录）。
- 许可证只看了模型卡标注，**未做法务审查**；商用/分发前需逐项确认（尤其 B1 的 NC 条款）。

---

## 6. C 类不接入理由（简表）

| 项目 | 不接入理由 | 何时再看 |
| --- | --- | --- |
| FLUX.1 Kontext dev | 非商业许可 + 12B；已有 Apache-2.0 的 Qwen-Image-Edit 路线 | 需要「最强角色一致编辑」且能接受许可限制时 |
| Anima 2B | 非商业许可；与 animagine + 角色 LoRA 生态重叠，换底模成本高 | 想要 2B 轻量底模、且不介意非商用许可时 |
| IPAdapter / InstantID | 动漫脸识别弱；与 charturn + LoRA 路线重叠；需插件 | 真人照片换脸 / 风格参考需求出现时 |
| Impact Pack FaceDetailer | 核心节点无法定位人脸；动漫/侧脸检测不稳 | 有真人修脸需求、且能接受插件时 |
| Ultimate SD Upscale / inpaint-nodes | 自定义节点 + 接缝/显存问题；A1+B1 覆盖主要收益 | A1/B1 实测仍不满足 2K 以上时 |
| LTX-2 | 19B、40GB+ 下载、自定义社区许可、32GB 需重度 offload | 本机视频链路跑通 Wan2.2-5B 之后 |

---

## 7. 本轮未实测（必须明说）

1. **所有 14 个候选工作流都没有在 ComfyUI 实际运行**（本轮按要求不启停引擎、不下载模型）。
2. A 类的「预计耗时 / 显存」是按 R9700 已实测的 SDXL 基线（1024²/20 步 6.0–7.1s、832×1216/26 步 7.0s）线性推算的**估算**，未计模型加载、VAE 解码、tiled 解码开销。
3. **扩图 A2 的实际接缝质量未验证**；没有 SDXL inpaint 专用权重时效果可能只到「可用」。
4. A3 的「表情网格」效果未验证；提示词网格在多视图 / 多表情上的稳定性因底模和 LoRA 而异，必须实跑 1 张才知道。
5. **B 类模型的 Windows ROCm 兼容性全部未验证**：FLUX.2 Klein 的 fp8、Qwen-Image-Edit 的 int8、Wan2.2 的 5B 均未在本机跑过；ComfyUI 0.46 是否包含它们所需的新核心节点也未核对。
6. **B 站播放量 / 点赞数未取得**（部分页面返回验证码）；热度只用标题、发布日期、搜索排序与二手转载描述佐证。
7. GitHub 星标来自 `ungh.cc` 代理快照（2026-11-24），不是 GitHub 官方 API 的实时值；B 站链接中标注了「直连抓标题」「搜索摘要」两种来源，不能保证视频内容与工作流细节完全一致。
8. 许可证只依据 HF 模型卡字段（`openrail++` / `apache-2.0` / `cc-by-nc-sa-4.0` / `other`），**未读完整 LICENSE 文本**，不构成法务意见。
9. 现有内置示例 `sdxl-anime-hires` 已在示例库，但**没有在 R9700 上用 animagine 实测过**；本报告只建议转正，不代表已验证。

---

## 8. 下一轮建议先做哪 1–2 个

> 选择标准：能在 R9700 + animagine 上**快速验证**（零下载、单次 < 1 分钟、失败可回退）。

1. **A2 · Outpaint 扩图（首推）**
   - 准备：一张现有出图（832×1216）+ 4.2 的 JSON；零下载。
   - 验证：竖图左右各扩 256 → 1344×1216；`denoise 0.85 / feathering 40 / grow_mask_by 24`；GPU 预计 15–25s（估算）。
   - 通过标准：原图区域不漂移、接缝不明显、人物比例正常。若不通过，按 §4.2 的三条回退依次试。
2. **A1 · Hires Fix 转正 + R9700 固参**
   - 准备：把示例 `sdxl-anime-hires` 提升为内置模板，加 `VAEDecodeTiled`；零下载。
   - 验证：832×1216 → 1248×1824（×1.5），二段 `denoise 0.45 / 20 步`；预计 20–30s（估算）。
   - 通过标准：无「双头 / 多肢」、发色瞳色发饰与首段一致、无 VAE OOM。
3. **（可选，若允许下载小模型）B1 · 4x-UltraSharp**
   - 67MB，下载 + 一张 1024² 图 → 4096²，预计 2–5s；注意**非商用许可**。放在 A2/A1 之后做，不阻塞主线。

**不建议下一轮碰**：B4（Qwen-Image-Edit，30GB + 显存临界）、C6（LTX-2）、C4/C3（检测类插件）。B5（Wan2.2-5B，18GB）建议等 A 类跑通、确认宿主内存稳定后再排。

---

## 9. 来源清单（抓取时间 2026-11-24 23:40 起，Asia/Shanghai）

### 9.1 官方文档（`docs.comfy.org`，`web_fetch` 直连，✅）

| 内容 | 链接 |
| --- | --- |
| 文生图基础（核心节点逐个解释） | https://docs.comfy.org/tutorials/basic/text-to-image |
| 图生图 | https://docs.comfy.org/tutorials/basic/image-to-image |
| 局部重绘（VAE Encode for Inpainting） | https://docs.comfy.org/tutorials/basic/inpaint |
| 扩图（Pad Image for Outpainting） | https://docs.comfy.org/tutorials/basic/outpaint |
| 放大（Load Upscale Model + Upscale Image） | https://docs.comfy.org/tutorials/basic/upscale |
| 图像放大方案总览（ESRGAN / Z-Image / 合作节点） | https://docs.comfy.org/tutorials/utility/image-upscale |
| ControlNet 姿态 + 两段式放大 | https://docs.comfy.org/tutorials/controlnet/pose-controlnet-2-pass |
| Wan2.2 原生工作流（5B / 14B，含模型文件与下载） | https://docs.comfy.org/tutorials/video/wan/wan2_2 |
| LTX-2 原生工作流（19B / fp8 / 音视频同步） | https://docs.comfy.org/tutorials/video/ltx/ltx-2 |
| Qwen-Image-Edit-2511 原生工作流 | https://docs.comfy.org/tutorials/image/qwen/qwen-image-edit-2511 |
| FLUX.2 Klein 4B / 9B 原生工作流 | https://docs.comfy.org/tutorials/flux/flux-2-klein |
| Anima 2B 动漫底模 | https://docs.comfy.org/tutorials/image/anima/anima |
| 内置节点：Upscale Latent By | https://docs.comfy.org/built-in-nodes/LatentUpscaleBy |
| 内置节点：Pad Image for Outpainting | https://docs.comfy.org/built-in-nodes/ImagePadForOutpaint |
| 内置节点：VAE Encode (for Inpainting) | https://docs.comfy.org/built-in-nodes/VAEEncodeForInpaint |
| 内置节点：Upscale Image (using Model) | https://docs.comfy.org/built-in-nodes/ImageUpscaleWithModel |
| 内置节点：Apply ControlNet | https://docs.comfy.org/built-in-nodes/ControlNetApplyAdvanced |
| 内置节点：Repeat Latent Batch | https://docs.comfy.org/built-in-nodes/RepeatLatentBatch |
| 官方模板说明 | https://docs.comfy.org/interface/features/template |
| 生成模型排行榜（本轮只确认存在，图表为 JS 动态，未取到数值） | https://docs.comfy.org/rankings |

### 9.2 GitHub（经 `ungh.cc` 只读代理，星标为 2026-11-24 快照）

| 仓库 | 星标 / 备注 |
| --- | --- |
| https://github.com/comfyanonymous/ComfyUI | 148,405★（代理返回 `Comfy-Org/ComfyUI`） |
| https://github.com/comfyanonymous/ComfyUI_examples | 4,708★（官方示例工作流） |
| https://github.com/Comfy-Org/workflow_templates | 1,539★，2026-11-23 仍有推送（官方内置模板源） |
| https://github.com/ZHO-ZHO-ZHO/ComfyUI-Workflows-ZHO | 7,994★（中文工作流合集；最后一次推送 2024-12，偏旧） |
| https://github.com/yolain/ComfyUI-Yolain-Workflows | 2,250★（中文合集，依赖 comfyui-easy-use 自定义节点） |
| https://github.com/kijai/ComfyUI-WanVideoWrapper | 6,831★（Wan 视频进阶封装） |
| https://github.com/Lightricks/ComfyUI-LTXVideo | 4,275★（LTX 官方节点） |
| https://github.com/Fannovel16/comfyui_controlnet_aux | 4,297★（ControlNet 预处理器） |
| https://github.com/cubiq/ComfyUI_IPAdapter_plus | 6,190★ |
| https://github.com/ltdrdata/ComfyUI-Impact-Pack | 3,383★ |
| https://github.com/ssitu/ComfyUI_UltimateSDUpscale | 1,585★ |
| https://github.com/Acly/comfyui-inpaint-nodes | 1,253★ |

### 9.3 B 站（标题抓取 / 搜索摘要，⚠️ 部分页面验证码，播放量未取得）

| 视频 | 与本文关系 | 抓取情况 |
| --- | --- | --- |
| https://www.bilibili.com/video/BV1ab42187er/ | 「全面掌握高清修复+重绘+LoRA+ControlNet 入门」——A1 的社区依据 | ✅ 直连抓到标题 |
| https://www.bilibili.com/video/BV1Cxg2z7Edd/ | 「Flux Kontext 终极玩法：一键生成完美三视图」——三视图 / 编辑路线参考 | ✅ 直连抓到标题 |
| https://www.bilibili.com/video/BV1Zg4y1m7gy/ | 「保姆级教程：手摸手搭建扩图、拓图工作流」——A2 需求佐证 | ⚠️ 搜索摘要（直连验证码） |
| https://www.bilibili.com/video/BV1uY1cYMEQq/ | 「ComfyUI 图拓图 Outpainting 原理与工作流搭建」 | ⚠️ 搜索摘要（直连验证码） |
| https://www.bilibili.com/video/BV1WP9MBcEPp/ | 「人物表情编辑 一键多表情差分」——A3 需求佐证（其方案用 PixelSmile 自定义节点） | ⚠️ 搜索摘要（直连验证码） |
| https://www.bilibili.com/video/BV1XweF66ENV/ | ComfyUI 整合包教程，含 Wan2.2 文生 / 图生视频 | ⚠️ 搜索摘要 |
| https://www.bilibili.com/video/BV19mVh6mEmZ/ | 「Wan2.2 图生视频 + 文生视频本地部署工作流」 | ⚠️ 搜索摘要 |
| https://www.bilibili.com/video/BV14ZVbzVEYp/ | 「三视图 → 3D 模型 → 动画全流程」 | ⚠️ 搜索摘要 |

### 9.4 HuggingFace（经 `hf-mirror.com` 镜像 API 读取模型卡 / 文件树，⚠️ 直连 HF 失败）

| 模型 | 关键数据 | 链接 |
| --- | --- | --- |
| animagine-xl-3.1 | openrail++；759 likes；25.86 万下载；2.57B 参数 | https://huggingface.co/cagliostrolab/animagine-xl-3.1 |
| 4x-UltraSharp | 66.86MB；**CC BY-NC-SA 4.0**；80 likes | https://huggingface.co/Kim2091/UltraSharp |
| ControlNet Union SDXL | 2.51GB；**Apache-2.0**；1,885 likes；约 23 万下载 | https://huggingface.co/xinsir/controlnet-union-sdxl-1.0 |
| Qwen-Image-Edit-2511 | 20.43B；**Apache-2.0**；1,584 likes；约 23.9 万下载 | https://huggingface.co/Qwen/Qwen-Image-Edit-2511 |
| FLUX.2 Klein 4B（fp8） | **Apache-2.0**；4.08GB；60.5 万下载 | https://huggingface.co/black-forest-labs/FLUX.2-klein-4b-fp8 |
| Comfy-Org FLUX.2 Klein 4B repack | 文本编码器 8.04GB / fp4 3.85GB；VAE 336MB | https://huggingface.co/Comfy-Org/Flux-2-Klein-4B |
| Wan-2.2 repackaged | **Apache-2.0**；5B 模型 10.0GB、文本编码器 6.74GB、VAE 1.41GB；1,067 likes；约 1046 万下载 | https://huggingface.co/Comfy-Org/Wan-2.2 |
| LTX-2 | 18.87B；社区许可；1,817 likes；fp8 27.1GB；仓库总 63GB | https://huggingface.co/Lightricks/LTX-2 |
| Anima | 2B；4.18GB；**非商业许可**；2,691 likes；205 万下载 | https://huggingface.co/circlestone-labs/Anima |
| FLUX.1 Kontext dev | 11.9B；**非商业许可**；2,984 likes；15.3 万下载 | https://huggingface.co/black-forest-labs/FLUX.1-Kontext-dev |

> 数据获取端点示例：`https://hf-mirror.com/api/models/<repo>`（卡片字段）与 `https://hf-mirror.com/api/models/<repo>/tree/main/<dir>`（文件大小）。GitHub 仓库信息端点：`https://ungh.cc/repos/<owner>/<repo>`。

---

## 10. 附：与现有星巢能力的衔接

- **不需要改代码**：A1/A2/A3 都能通过「导入 Save (API Format) JSON」或 `PUT /api/media/comfy/templates/<id>` 接入；A2 的动态扩边若要做，才需要新增占位符（本轮明确不做）。
- **与已有示例的关系**：`sdxl-anime-hires` 已在示例库（`docs/modules/comfyui.md` §5.1.1），A1 是「转正 + 参数固化 + tiled 解码」，不是重复造轮子。
- **与 charturn 路线的关系**：A3 是「表情差分」轻量版，不替代已有 `sdxl-char-sheet-charturn`（多视图）；两者可以组合成「多视图设定稿 + 表情差分」两套素材。
- **视频页现状**：内置 `wan-t2v` 是 14B 双模型结构，本机无视频模型；B5 是把它替换成 5B 单模型的最短路径，但需要新建模板并下载 18.2GB，本轮不做。

---

## 11. 结论与下一步（本报告最后一段）

- **本轮数量**：A 类 **3**（A1 Hires Fix / A2 Outpaint / A3 表情差分，均零下载、只用现有 `animagine-xl-3.1` + 现有 LoRA）· B 类 **5**（4x-UltraSharp、ControlNet Union、FLUX.2 Klein 4B、Qwen-Image-Edit-2511、Wan2.2 TI2V-5B）· C 类 **6**（Kontext、Anima、IPAdapter/InstantID、Impact Pack、USDU/inpaint-nodes、LTX-2）。全部候选**未实测**，耗时/显存为估算。
- **下一轮先做这 1–2 个（按顺序）**：
  1. **A2 扩图**：一张现有出图 + §4.2 的 JSON，左右各扩 256 → 1344×1216，`denoise 0.85`；R9700 预计 15–25s（估算），零下载、失败可按 §4.2 回退。
  2. **A1 Hires Fix 转正**：把示例 `sdxl-anime-hires` 提升为内置模板 + `VAEDecodeTiled`，832×1216 → ×1.5；R9700 预计 20–30s（估算），零下载。
  - **可选第三**：B1 4x-UltraSharp（仅 67MB，非商用许可；1024→4096 预计 2–5s）。
- **下一轮不要碰**：B4（Qwen-Image-Edit，30GB + 显存临界）、C6（LTX-2）、C3/C4（检测类插件）；B5（Wan2.2-5B，18.2GB）等 A 类跑通、宿主内存稳定后再排。

