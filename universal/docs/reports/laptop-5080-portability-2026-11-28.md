# 在 NVIDIA RTX 5080 笔记本上跑星巢（适配指南）

> 目标机：**Windows + NVIDIA RTX 5080 Laptop（Blackwell，16GB GDDR7）**
> 本文是「拿到安装包后照着做」的清单。本机（AMD R9700 / ROCm 32GB）已验证功能全通，差异只在**显卡后端**与**显存预算**。

---

## 0. 先看这张表：什么随包走，什么要自己装

| 内容 | 是否随安装包 | 说明 |
| --- | --- | --- |
| 前端 + 后端（esbuild 单文件） | ✅ | `resources/server/server.mjs` + `resources/web` |
| Electron 壳、桌宠窗口、托盘 | ✅ | `apps/desktop/main.cjs` |
| 桌宠素材、小屋主题 | ✅ | `assets/pets`、`house/themes` |
| 语音引擎脚本 + Python 垫片 | ✅ | `resources/scripts/{*.py, tts-shims/}` |
| 真人参考音色 | ✅ | `resources/assets/tts-voices/`（LJSpeech 公有领域） |
| 环境安装脚本 | ✅ | `resources/scripts/setup-tts.ps1` |
| **Python 解释器** | ❌ | 需自装 **Python 3.11**（IndexTTS-2 要求 <3.12） |
| **torch / TTS 依赖** | ❌ | 用 `setup-tts.ps1` 一键装（会按 NVIDIA 选 cu128） |
| **ComfyUI** | ❌ | 需自装 CUDA 版，再在设置里填目录 |
| **模型权重**（SDXL / Wan2.2 / TTS） | ❌ | 用「部署与预算」页面下载 |
| **ffmpeg / Blender** | ❌ | 可选（视频封装 / 3D 渲染） |
| **whisper.cpp** | ❌ | 可选（本地语音识别） |

---

## 1. 拿到星巢（绿色版，免安装）

> 交付物：`dist-desktop\StarNest-0.2.0-green-win64.zip`（**241MB**）
> 这是**解包目录**，不是安装器 —— 全程不写注册表、不要管理员权限，**代码与脚本都是明文，可以直接改**。

1. 把 zip 拷到笔记本，解压到任意目录（如 `D:\StarNest`）。
2. 双击 `StarNest.exe` 直接运行；数据写到 `%APPDATA%\StarNest`（不在程序目录里，换程序目录不丢数据）。
3. 包内 `README-适配.txt` 列了**哪些文件可以就地改**（`resources\app\desktop\main.cjs`、`resources\scripts\*.py`、`resources\web\*` 等）。
4. 想连数据一起便携（放 U 盘）：启动前 `set STARNEST_ROOT=<解压目录>\data`。

---

## 2. 装 Python 与语音环境（关键步骤）

### 2.1 装 Python 3.11

下载 <https://www.python.org/downloads/release/python-3119/> → 选 *Windows installer (64-bit)* → **勾选 Add python.exe to PATH**。

> ⚠️ 不要用 3.12/3.13：IndexTTS-2 的 `requires-python` 是 `>=3.10,<3.12`。

### 2.2 跑环境脚本

以**普通权限** PowerShell 执行（不需要管理员）：

```powershell
powershell -ExecutionPolicy Bypass -File "$env:APPDATA\..\Local\Programs\StarNest\resources\scripts\setup-tts.ps1"
```

如果你是用便携版，直接指到解压目录里的 `resources\scripts\setup-tts.ps1`。

脚本会做：

1. 用 `nvidia-smi` 认出 **RTX 5080** 与显存；
2. 找 Python 3.11；
3. 在 `%APPDATA%\StarNest\data\tts-venv` 建虚拟环境；
4. **装 CUDA 12.8 版 torch**（Blackwell 必须，失败自动回退 cu126）；
5. 装 Kokoro + IndexTTS-2 的全部 Python 依赖；
6. 跑自检并打印 `cuda_available` / `device` / `gpu_matmul`。

预期自检输出：

```json
{
  "python": "3.11.x",
  "torch": "2.x.x+cu128",
  "cuda_available": true,
  "device": "NVIDIA GeForce RTX 5080 Laptop GPU",
  "gpu_matmul": "ok",
  "kokoro_onnx": "ok",
  "misaki": "ok",
  "wetext": "ok"
}
```

> **只想快、不要「像人」**：加 `-KokoroOnly`，不装 torch，几百 MB 就够。
> **AMD 机器**（如把这套带回家里的 R9700）：加 `-ComfyVenv "G:\ComfyUI-ROCm\venv"` 桥接 ROCm torch。

---

## 3. 装 ComfyUI（CUDA 版）

```powershell
# 建议装在 D:\ComfyUI（模型很占地方）
git clone https://github.com/comfyanonymous/ComfyUI.git D:\ComfyUI
cd D:\ComfyUI
python -m venv venv
.\venv\Scripts\python.exe -m pip install --upgrade pip
# RTX 5080 = Blackwell sm_120，必须 cu128
.\venv\Scripts\python.exe -m pip install torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu128
.\venv\Scripts\python.exe -m pip install -r requirements.txt
.\venv\Scripts\python.exe -m pip install comfyui-manager
```

然后在星巢：**设置 → 本地引擎** → 填 ComfyUI 根目录 = `D:\ComfyUI`，Python 路径 = `D:\ComfyUI\venv\Scripts\python.exe`，端口默认 8188（本机 AMD 用的是 8192，避免冲突；笔记本干净环境用 8188 即可）。

启动验证：`引擎工作台 → 启动 ComfyUI`，等 `/system_stats` 能读到 `cuda:0 NVIDIA GeForce RTX 5080 Laptop GPU`。

---

## 4. 设资源预算（16GB 显存的关键）

打开 **部署与预算** 页：

1. 点「重新探测硬件」→ 应显示 `RTX 5080 Laptop` 与 **约 16GB**，建议预算 **12GB**（留 25% 给系统和桌面）。
2. 点「均衡 12G」档，保存。
3. 常驻重引擎数保持 **1**（16GB 装不下 ComfyUI SDXL + IndexTTS-2 同时常驻）。

> 显存账（16GB 卡）：
> - SDXL 1024² 出图峰值 ≈ 8–9GB → 可跑
> - Wan2.2 5B 文生视频 ≈ 16GB → **不要在这台机器上跑**（会 OOM），或改用 832×480 + 低帧数并接受很慢
> - IndexTTS-2 ≈ 6GB → 能跑，但**和 ComfyUI 二选一**
> - Kokoro ≈ 0GB（CPU/ONNX）→ 随便跑

**切换方法**：用「部署与预算」页的清单确认已装项；出图前在桌宠/对话里点 `⏹` 或调 `POST /api/tts/unload` 释放语音显存。

---

## 5. 下模型（走「部署与预算」）

清单 14 项，按需点「下载」（走 hf-mirror，实测 20–32MB/s）：

| 优先级 | 条目 | 体积 | 16GB 卡建议 |
| --- | --- | --- | --- |
| P0 | Animagine XL 3.1（SDXL 动漫底模） | 6.6GB | ✅ 必装 |
| P0 | 4x-UltraSharp（超分） | 64MB | ✅ |
| P0 | Kokoro TTS | 356MB | ✅ 想快就装 |
| P1 | IndexTTS-2（B站，活人感） | 5.85GB | ✅ 想「像人」就装 |
| P1 | ControlNet Union SDXL | 2.4GB | 需要控构图时 |
| P1 | charturn 多视图 / GFL2 LoRA | 435MB / 218MB | 做角色设定时 |
| P2 | Whisper base（ASR） | 142MB | 要语音输入时装 |
| P2 | WD14 Tagger | 311MB | 要图生提示词时装 |
| ❌ | Wan2.2 5B 视频 | 17GB | **16GB 卡不建议** |

模型默认落到 ComfyUI 的 `models/` 下（脚本会自动跟随你填的 ComfyUI 目录）。

---

## 6. 验收清单（照着点一遍）

- [ ] 启动星巢，主界面正常（无白屏）
- [ ] 部署与预算：探测到 RTX 5080、显存约 16GB，预算保存成功
- [ ] 引擎工作台：启动 ComfyUI 成功，`/system_stats` 显示 CUDA 设备
- [ ] 图像页：用 SDXL 文生图出一张 1024²，耗时应在 5–10s
- [ ] 语音：`setup-tts.ps1` 自检 `cuda_available=true`；桌宠对话点 🔊 → 能听到声音
- [ ] 桌宠：单击弹对话、拖动换位、⏹ 能打断朗读
- [ ] 静默：任务管理器里**没有额外 cmd/终端窗口**（星巢只露出主窗口）

---

## 7. 已知差异与注意事项

| 项 | 本机（AMD R9700 / ROCm） | 笔记本（5080 / CUDA） |
| --- | --- | --- |
| torch 安装 | 桥接 ComfyUI 的 ROCm torch（`.pth`） | `cu128` 官方轮子（脚本自动） |
| torchaudio | 用自写垫片（ROCm 无轮子） | **官方 torchaudio 可用**，垫片仍在但会被官方包覆盖（无害） |
| IndexTTS-2 显存 | 6.06GB | 预计 6–7GB |
| IndexTTS-2 第一个坑 | CAMPPlus BatchNorm 报 MIOpen 错 → 说话人编码器放 CPU | **CUDA 上无此问题**，但仍保留该兜底 |
| IndexTTS-2 第二个坑 | 情感分支偶发 `hipErrorInvalidKernelFile` | CUDA 上应正常，服务端已做「失败回退无情感」 |
| ComfyUI 端口 | 8192（8191 被僵尸进程占） | 用默认 8188 即可 |
| ASR whisper | `G:\whisper` | `%USERPROFILE%\whisper` 或设 `STARNEST_WHISPER_DIR` |

**环境变量（可选，排障用）**

| 变量 | 作用 |
| --- | --- |
| `STARNEST_ROOT` | 数据目录（默认 `%APPDATA%\StarNest`） |
| `STARNEST_MODELS_ROOT` | 模型根目录（覆盖 ComfyUI 推导） |
| `STARNEST_KOKORO_PYTHON` / `STARNEST_INDEXTTS_PYTHON` | 指定 TTS 解释器 |
| `STARNEST_WHISPER_DIR` | whisper 模型目录 |
| `STARNEST_TTS_IDLE_MS` / `STARNEST_INDEXTTS_IDLE_MS` | 语音引擎空闲退出时长 |
| `COMFY_DIR` / `COMFYUI_DIR` | ComfyUI 根目录（等同设置页填写） |
| `BLENDER_PATH` | Blender 可执行文件 |

---

## 8. 排障速查

| 症状 | 处理 |
| --- | --- |
| 语音没声音、状态显示 `sapi` | `setup-tts.ps1` 没跑或失败 → 看自检输出；确认 `%APPDATA%\StarNest\data\tts-venv\Scripts\python.exe` 存在 |
| IndexTTS-2 报「缺少权重」 | 部署与预算里下载 IndexTTS-2（5.85GB）；辅助权重首启会自动下（需联网） |
| `CUDA error: no kernel image is available` | torch 版本不对（Blackwell 要 cu128）→ 重跑 `setup-tts.ps1`，或手动 `pip install torch --index-url .../cu128` |
| ComfyUI 启动即退出 | 看 `引擎工作台 → 日志`；常见是缺 `comfyui-manager` 依赖或 Python 路径填错 |
| 出图很慢（>60s） | 可能跑在 CPU：确认 ComfyUI 日志里设备是 `cuda:0` |
| 显存不足 OOM | 降低预算里的并发引擎数为 1；先 `POST /api/tts/unload`；出图分辨率降到 832×1216 |
| 桌宠拖动不了 | 确认不是用远程桌面（远程桌面下光标坐标可能不对） |

---

## 9. 实机实装记录（RTX 5080 Laptop，2026-11-29）

> 本节不是「照着做」的指南，而是**这台笔记本上真跑过一遍的结果**，接手者可直接对照。
> 机器：Windows 11 Pro for Workstations build 26300 ｜ Intel Core Ultra 9 275HX（24C/24T）｜ **RTX 5080 Laptop 15.9GB**（+ Intel 核显）｜ 31.5GB RAM ｜ C: 490GB 空闲

### 9.1 环境落地清单

| 项 | 实际位置 / 版本 | 状态 |
| --- | --- | --- |
| Python | `C:\AICube_work\Python311\python.exe`（3.11.9，**不在 PATH、无 py 启动器**） | ✅ 复用机器已有，未重装 |
| ComfyUI | `C:\ComfyUI`（v0.46.0，commit 026ed50） | ✅ |
| ComfyUI venv | `C:\ComfyUI\venv` ｜ torch **2.9.1+cu128** / torchvision 0.24.1 / torchaudio 2.9.1 / transformers 5.24.1 | ✅ `torch.cuda.is_available()=True` |
| 星巢引擎配置 | `comfyDir=C:\ComfyUI`、`comfyPython=C:\ComfyUI\venv\Scripts\python.exe`、`comfyPort=8188` | ✅ 模型根目录自动跟随 → `C:\ComfyUI\models` |
| TTS venv | `data\tts-venv` ｜ torch 2.9.1+cu128、torchaudio 2.9.1+cu128、kokoro-onnx、misaki 0.9.4、onnxruntime 1.26.0、transformers 4.52.1 | ✅ 自检 `cuda_available=true`、`device=RTX 5080 Laptop GPU`、`gpu_matmul=ok` |
| 模型 | Animagine XL 3.1（6.6GB）、4x-UltraSharp、Kokoro + voices、ggml-base | ✅ 走「部署与预算」下载，hf-mirror 实测 20–28MB/s |

### 9.2 实测数字（这台机器）

| 场景 | 结果 |
| --- | --- |
| 引擎工作台启动 ComfyUI | **25s** 就绪；日志 `comfy-aimdo inited for GPU: RTX 5080 Laptop GPU (VRAM: 16275 MB)`、`DynamicVRAM support detected` |
| `/system_stats` | `cuda:0 NVIDIA GeForce RTX 5080 Laptop GPU : cudaMallocAsync`，type=cuda，15.89GB，空闲 14.71GB |
| SDXL 1024² / 20 步 / cfg6.5 首张 | **30s**（含模型载入 ~20s） |
| SDXL 1024² / 20 步 / cfg6.5 热态 | **8.7s**（符合 5–10s 目标），显存占用 **8.3GB / 16.3GB** |
| Kokoro 中文语音 | 2.5s 音频 / **2.6s** 合成，`engine=kokoro` 自动选中 |
| 硬件探测 | `vramSource=nvidia-smi`、`gpuName=RTX 5080 Laptop`、15.9GB、预算 balanced **12GB**、Wan2.2(16GB) 被正确判为超预算 |
| 无控制台本地模型 | `POST /api/engines/qwen27b/start` → **409 + 中文 hint**（提示用 Ollama/LM Studio 端点接管）；`stop` → 幂等 `ok:true` |
| 资源底线 | 出图后空闲内存 **16.7GB ≥ 12GB**，全程未触发 OOM，未出现额外终端窗口 |

### 9.3 这次踩到的坑（都已修或已记录）

1. **tuna 镜像缺 `comfyui-workflow-templates*` 一整套包** → `pip install -r requirements.txt` 报 `No matching distribution found for comfyui-workflow-templates-media-assets-02`。
   解法：`-i https://pypi.tuna.tsinghua.edu.cn/simple --extra-index-url https://pypi.org/simple`（PyPI 有，镜像还没同步）。
2. **pip 下载 2.8GB 的 torch 轮子会「假死」**：进度条停住、临时 whl 长时间 0 字节（实际仍在慢慢写），被杀掉后已下 2460MB 也白费。
   解法：`curl -L -C -` 断点续传把 whl 下完 → `pip install <本地 whl>`，再用 cu128 index 补 torchvision/torchaudio。
3. **PowerShell 5.1 用 `-File` 跑无 BOM 的 UTF-8 脚本会把中文按 ANSI 解码** → 引号配对错乱、`Unexpected token` 解析失败。
   解法：脚本要么纯 ASCII，要么**带 UTF-8 BOM**（`setup-tts.ps1` 本来就有 BOM，改它必须保留）。
4. **本机 Python 不在 PATH、也没有 `py` 启动器** → `setup-tts.ps1` 原先找不到它，只能手动 `-Python`。
   已修：脚本新增**注册表探测**（`HKCU/HKLM\SOFTWARE\Python\PythonCore\3.11|3.10\InstallPath`），现在可直接双击/直接跑。
5. **IndexTTS-2 仍缺官方仓库**：`data\tts-engine\index-tts-main` 需要手动 `git clone https://github.com/index-tts/index-tts`，部署页只给权重（5.85GB）。所以本机当前默认引擎是 Kokoro。
6. **部署页把「小文件」误判成未安装**：`fileInstalled()` 原来要求文件 ≥1KB，而 IndexTTS-2 的 `generation_config.json`(117B) / `special_tokens_map.json`(616B) / `added_tokens.json`(707B) 天生更小 → 整项永远显示未安装。
   已修：清单里声明 <0.1MB 的配套文件改为「非空即算装好」（`deploy.ts`，`verify-deploy` 24/24 通过）。

### 9.4 IndexTTS-2 在 CUDA 上实测（2026-11-29 补齐）

原本以为「装完 setup-tts 就能用」，实际是**一条必须先补齐的链路**，逐个踩完才出声：

| 关卡 | 现象 | 处理 |
| --- | --- | --- |
| 官方仓库 | `缺少 IndexTTS 仓库：data\tts-engine\index-tts-main` | `git clone --depth 1 https://github.com/index-tts/index-tts.git` 到该目录 |
| Python 依赖 | `No module named 'einops'` → `'argbind'` | `setup-tts.ps1` 已补装 `einops` / `argbind`（本轮修复） |
| 离线开关 | `LocalEntryNotFoundError … outgoing traffic has been disabled` | 宿主从带 `HF_HUB_OFFLINE=1` 的终端启动后端；sidecar 现在显式 `HF_HUB_OFFLINE=0`（本轮修复） |
| Xet 重定向 | `cas-bridge.xethub.hf.co … Read timed out` | sidecar 加 `HF_HUB_DISABLE_XET=1`，走普通 HTTP 从 hf-mirror 下（本轮修复） |
| 清单缺文件 | `Unrecognized model in …qwen0.6bemo4-merge`、`No such file … feat2.pt` | 部署清单补了 10 个配套文件（qwen config/tokenizer + feat1/feat2），本轮修复 |
| 辅助权重 | w2v-bert 目录只有 config、没有权重 | 手动补 `facebook/w2v-bert-2.0` 的 `model.safetensors`（2.2GB）；`ensure_models_available()` 正常时应自动下 |

**实测结果**：首句 **47.5s**（含 ~40s 模型载入，6GB 显存），**热态 4.1s 出 2.3s 音频**；`/api/tts/status` 的 `engine` 自动落到 `indextts`，`sidecarReady=true`；显存共占 8.7GB（含桌面 1.3GB）。

> ⚠️ 16GB 卡上 **IndexTTS-2 与 ComfyUI SDXL 不要同时常驻**（6GB + 8GB > 16GB）。用完等它空闲自动退出（默认 10 分钟），或先跑 `POST /api/tts/unload`。

### 9.5 IndexTTS-2 真机合成复验（tts-env · 2026-11-29 19:00–19:15）

> §9.4 是「把链路打通」的过程记录（首测 47.5s / 热态 4.1s）。本节是**独立复验 + 补齐半截权重 + 客观指标**，目标是拿到「确实能出声、确实是这句话、确实在 CUDA 上跑」的可复核证据。

#### 9.5.1 开工时的真实状态：卡点是 w2v-bert 半截，不是缺仓库

| 项 | 状态（19:00 前后） |
| --- | --- |
| `data\tts-engine\index-tts-main` | ✅ 已在（commit `d9e41aa`，2026-09-30），`sys.path` 直挂；`import indextts.infer_v2` → `IMPORT_OK 6.56s`（无需 `pip install indextts` 本体，venv 依赖够） |
| 主权重 `checkpoints_2` | ✅ gpt.pth 3.48GB / s2mel.pth 1.20GB / qwen0.6bemo4-merge 1.19GB / config.yaml / bpe.model / wav2vec2bert_stats.pt / feat1.pt / feat2.pt |
| `hf_cache` 其它辅助权重 | ✅ bigvgan 449MB、semantic_codec 177MB、campplus 28MB |
| `hf_cache\w2v-bert-2.0` | ❌ **半截**：只有 config/preprocessor/README；`model.safetensors`、`conformer_shaw.pt` 缺失，只剩 440MB / 986MB 两个 `.incomplete` 残片 |

所以「IndexTTS-2 起不来」的真实卡点是**辅助权重没下完**：`ensure_models_available()` 只判 `w2v-bert-2.0` 目录非空就跳过下载，于是拿着半个目录去加载。

#### 9.5.2 补 w2v-bert-2.0 辅助权重（4.65GB）

| 文件 | 字节 | 渠道 | 结果 |
| --- | --- | --- | --- |
| `model.safetensors` | 2,322,063,736 | hf-mirror（`snapshot_download`，cas-bridge 读超时后自动 resume） | ✅ 下完（**§9.4 那次成功合成用的就是它**） |
| `conformer_shaw.pt` | 2,329,131,983 | ModelScope 直链 + `curl -C -` | ✅ 2m24s，均速 15.4MiB/s，峰值 22.5MiB/s |

两个文件字节数与 HF / ModelScope 双源声明完全一致；随后清掉 `.incomplete` 残片 2.68GB。

**踩坑**：`hf-mirror.com` 对 w2v-bert 这类 Xet 仓库的 LFS 文件会 **302 到 `cas-bridge.xethub.hf.co`** 并读超时；`HF_HUB_DISABLE_XET=1` 只关客户端 xet 协议，**拦不住镜像服务端的 302**。能救场的只有 ① huggingface_hub 的自动 resume（对 `model.safetensors` 有效，但很磨），② 换 ModelScope 直链（`conformer_shaw.pt` 同文件国内源快 3 倍）。所以 commit `29dbd1d` 里 `HF_HUB_DISABLE_XET=1` 方向对，但**别指望它单独解决 cas-bridge 超时**。

> 补记：`conformer_shaw.pt` 不是基础合成的必需项 —— §9.4 的 47.5s 首测是在只有 `model.safetensors` 的状态下成功的。补齐它是为了让 w2v-bert 目录完整，避免「半成品目录被判定为已就绪」这类隐患。

#### 9.5.3 API 验收（57301，未重启旧进程时先跑，重启后又复验）

| # | 请求 | 结果 |
| --- | --- | --- |
| 0 | `GET /api/tts/status`（合成前） | `engine=indextts`；indextts `available=true ready=false`；`sidecarReady=false`；`python=data\tts-venv\Scripts\python.exe` |
| 1 | Kokoro 基线 `POST /api/tts/speak` `{"text":"你好，我是星巢","engine":"kokoro","voice":"zf_xiaoxiao"}` | **200**；往返 **2.24s**（服务端 `elapsedMs=2182`）；`durationMs=1280`、**61,484B** → `data\tts\tts_f089718606d048c9.wav`（24000Hz mono，RMS −14.85dBFS） |
| 2 | IndexTTS-2 **冷启** `{"text":"你好，我是星巢，欢迎回家。今天也要一起加油呀！","engine":"indextts","voice":"ref:ref-en-female-lj.wav"}` | **200**；往返 **47.0s**（`elapsedMs=46995`，含 sidecar 冷启动 + 7.6GB 权重上卡）；`durationMs=4505`、**198,700B** → `data\tts\tts_10245b5e09204244.wav` |
| 3 | IndexTTS-2 **热态**（模型常驻）`{"text":"你好，我是星巢。","engine":"indextts","voice":"ref:ref-en-female-lj.wav"}` | **200**；往返 **3.82s**（`elapsedMs=3817`）；`durationMs=1637`、**72,236B** → `data\tts\tts_6cba06cf68de400d.wav` |
| 4 | 音频回取 `GET /api/tts/audio/tts_10245b5e09204244.wav` | **200**、`content-type: audio/wav`、`RIFF` 头、198,700B 与接口返回一致、sha256 `e5e5c64b…18ef7277` |
| 5 | `GET /api/tts/status`（合成后） | indextts **`ready=true`**、`sidecarReady=true` |
| 6 | 后端重启后复验（lead 19:12 重启的新进程）同 #2 请求 | **200**；往返 **42.25s**（`elapsedMs=42245`）；`durationMs=4307`、**189,996B** → `data\tts\tts_f4f0e77c4ac34d1c.wav`（sha256 `e7aa0118…`）；`status` 里 indextts `ready=true` |

#### 9.5.4 确认走 CUDA（不是 CPU 兜底）

- 合成期间 `nvidia-smi memory.used`：**1,494MB → 8,810MB**（+7.3GB，与 fp16 的 gpt 3.5GB + s2mel 1.2GB + w2v-bert 2.3GB + BigVGAN/CAMPPlus 吻合）。
- `nvidia-smi --query-compute-apps` 里能看到 sidecar 的 python 进程（CUDA 上下文在）。
- venv 自检：`2.9.1+cu128 True NVIDIA GeForce RTX 5080 Laptop GPU`；`cuda_available=true`、`gpu_matmul=ok`。
- 对照：CPU 跑不可能吃 7GB 显存；热态 4.3–4.5s 音频只要 3.8s，也符合 GPU RTF。

#### 9.5.5 产物客观指标 + 回听验证

| 文件 | 采样率 | 时长 | RMS | 峰值 | <−40dBFS 静音占比 |
| --- | --- | --- | --- | --- | --- |
| `tts_10245b5e09204244.wav`（IndexTTS-2） | 22050Hz mono | 4.505s | −18.44dBFS | 0.729 | 19.6% |
| `tts_f089718606d048c9.wav`（Kokoro） | 24000Hz mono | 1.280s | −14.85dBFS | 0.907 | 6.7% |

回听（openai-whisper `base`，CPU；本机没有 ffmpeg，改成直接喂 float32 数组绕过）：

| 期望文本 | ASR 识别 |
| --- | --- |
| 你好，我是星巢，欢迎回家。今天也要一起加油呀！ | 你好 我是星**潮** 欢迎回家今天也要一起加油呀 |
| 你好，我是星巢。 | 你好,我是星**仇** |
| 你好，我是星巢（Kokoro 基线） | 你好我是星**长** |

除「巢（cháo）」被识别成同音字外逐字一致 → 内容与文本对得上（ASR 同音误判，不是合成错读）。

#### 9.5.6 资源占用与并存风险

- 冷启合成期间空闲物理内存最低 **14.5GB**（§8.6 底线 12GB 不破）。
- 显存：IndexTTS-2 单引擎 ≈ **8.8GB 总量**（含桌面 1.5GB）；与 ComfyUI 同存那次到 **14.0GB / 16.3GB** → §9.4 的「别和 SDXL 同时常驻」结论成立。
- sidecar 空闲 10 分钟自动退（`STARNEST_INDEXTTS_IDLE_MS`），要立刻腾卡就 `POST /api/tts/unload`。

#### 9.5.7 遗留（待 lead 复核）

1. **「首启自动下辅助权重」这条路径没被验证**：本轮验收时权重已在本地，`ensure_models_available()` 直接跳过下载；`HF_HUB_OFFLINE=0 / HF_ENDPOINT=hf-mirror / HF_HUB_DISABLE_XET=1` 是 19:12 重启后才生效的。要真验，得先挪走 `hf_cache\w2v-bert-2.0` 再重启跑一次（≈4.65GB，且 cas-bridge 超时会卡）。
2. **参考音色只有英文**：`assets\tts-voices\` 只有 `ref-en-female-lj{,2,3}.wav` 三个英文真人样本，`ref:ref-cn-female-xx` 这类中文样本**不存在**；中文文本用英文参考也能克隆出中文（本轮即如此），但要「中文音色」得补样本。
3. whisper 回听用的是 python openai-whisper；`whisper-cli.exe` 已由 comfy-env 在 §9.6.4 补上，两条路都能用。

**本轮改动清单（待 lead 复核，`src/` 一行未碰）**：

- `docs/reports/laptop-5080-portability-2026-11-28.md` —— 新增本节 9.5（原「9.5 仍未实跑」顺延为 9.7；9.6 是 comfy-env 的复验）
- `data\tts-engine\checkpoints_2\hf_cache\w2v-bert-2.0\model.safetensors`、`…\conformer_shaw.pt` —— 新下载（`data/` 已 gitignore）
- `data\tts\tts_f089718606d048c9.wav`、`tts_10245b5e09204244.wav`、`tts_6cba06cf68de400d.wav`、`tts_f4f0e77c4ac34d1c.wav` —— 验收产物（gitignore）
- 删除：`hf_cache\w2v-bert-2.0\.cache\huggingface\download\*.incomplete`（2.68GB 残片）+ 2 个 `.lock`
- 未改：`src/**`、`scripts/**`、端口、57301 进程（`index-tts-main` 下 `__pycache__` 是 import 自动生成）


### 9.6 复验记录（ComfyUI 端到端二次复验 · 2026-11-29 19:00 · comfy-env）

> 本节编号按 lead 分工用 **9.6**（9.5 留给其它复验项）。目的：不重装、不改 `src/`，把 §9.2 的数字**再跑一遍**，并补齐「真 ComfyUI 出图 / 显存 / 内存底线」的原始证据。
> 结论：**全部复现**；热态比上一轮快约 1s；另外挖出一个「同参重跑不算热态」的坑（见 9.6.2 ②）。

复验前置：仓库 `C:\DSH_prj\starnest`（本次只追加本节，`src/` 未动）；ComfyUI/venv/模型全部复用上一轮，**未重新 clone、未重装 torch**。

#### 9.6.1 引擎启动与设备

| 步骤 | 命令 | 结果 |
| --- | --- | --- |
| 启动前 | `GET /api/engines/comfyui/status` | `running=false`、`installed=true`、`port=8188`；8188 无监听 |
| 启动 | `POST /api/engines/comfyui/start` | **HTTP 200，墙钟 8.93s**；`running=true, pid=4204, version=0.46.0`；日志 `[星巢] ComfyUI 已就绪：版本 0.46.0，端口 8188，启动耗时约 9 秒。` |
| 对比 §9.2 | — | 上一轮 **25s** → 本次 **8.9s**。差异原因：本次是当天第 N 次启动，前端包/模型索引已在 OS 文件缓存里；**首次冷启动仍按 25s 估**，别拿 9s 当承诺 |
| `/system_stats` | `GET http://127.0.0.1:8188/system_stats` | `argv=main.py --listen 127.0.0.1 --port 8188`、`comfyui_version=0.46.0`、`pytorch_version=2.9.1+cu128`、`python=3.11.9`；`devices[0].name=cuda:0 NVIDIA GeForce RTX 5080 Laptop GPU : cudaMallocAsync`、`type=cuda`、`index=0`、`vram_total=17,066,033,152`（15.89GiB）、`vram_free=15,798,894,592`（14.71GiB） |
| 星巢侧 status | `GET /api/media/comfy/status` | `online=true`、`version=0.46.0`、`checkpoints=[animagine-xl-3.1.safetensors]`、`recommended.detectedVramGb=16`、`tier=16`、`templateCount=20` |

- torch 自检（`C:\ComfyUI\venv\Scripts\python.exe`）：`2.9.1+cu128 | cuda_available=True | NVIDIA GeForce RTX 5080 Laptop GPU | compute_cap=(12,0)`。
- 模型未重下：上一轮 job `dl_d8faef8371c145e4`（`ckpt-animagine`）`done`、**6617MB / 21.0MB/s / 314.8s**（hf-mirror）；本次只校验文件完整性：6,938,325,776 B、safetensors 头可解析、`modelspec.architecture=stable-diffusion-xl-v1-base`。
- ⚠️ ComfyUI 0.46.0 启动横幅对 sm_120 + cu128 会报 `PYTORCH CUDA VERSION BELOW 13.0 … Performance will be terrible`（建议 cu130）。实测 20 步 1024² 热态 7.46s 达标，**本次不升 cu130**（要重装整条 torch 链，收益未验证）；是否升级留给 lead 决定。

#### 9.6.2 真实出图（端到端，非 demo）

请求（`POST /api/media/image`，body schema 见 `src/server/routes/media.ts:85`，handler `:704`）：

```json
{ "providerId": "comfyui", "templateId": "sdxl-t2i",
  "prompt": "1girl, solo, long silver hair, star hair ornament, night sky, starry background, crescent moon, looking at viewer, detailed eyes, cinematic lighting, masterpiece, best quality",
  "negative": "lowres, worst quality, bad anatomy, watermark, text",
  "width": 1024, "height": 1024, "steps": 20, "cfg": 7, "seed": 95, "batch": 1, "async": false }
```

| 轮次 | job id | 客户端墙钟 | ComfyUI 日志 | 产物 | 大小 / 尺寸 |
| --- | --- | --- | --- | --- | --- |
| ① 冷态（含模型载入） | `j_bb71e0164fc64506` | **30.00s** | `Prompt executed in 29.40 seconds` | `data/media/images/out_8b9a8de40d7d47f4.png`（ComfyUI 内 `starnest-sdxl_00003_.png`） | 1,617,657 B / 1024×1024 RGB |
| ② 同参同 seed 重跑 | `j_b0816f49aee34b90` | 0.84s | `Prompt executed in 0.00 seconds` | `data/media/images/out_281db4df4cb84f50.png` | 1,617,657 B（与①**字节完全相同**） |
| ③ 真热态（seed 96） | `j_38ebbe418b1741bf` | **7.73s** | `Prompt executed in 7.46 seconds` | `data/media/images/out_bf06f3095dd94df9.png`（`starnest-sdxl_00004_.png`） | 1,547,079 B / 1024×1024 RGB |

- **② 是坑**：ComfyUI 对「同 prompt + 同 seed + 同尺寸/步数」**直接返回缓存结果**（日志 0.00s、产物字节与①完全一致、ComfyUI 文件名仍是 `00003`）。所以「第二张 = 热态」不成立，**测热态必须换 seed**（或换 prompt/尺寸）。
- **demo=false 判定依据**：只有 mock 引擎才写 `meta.demo=true` / `meta.engine='mock'`（`src/server/services/imageAdapters.ts:143`、`:620`）；本次产物 `meta.engine='comfyui'`、`meta.templateName='SDXL 文生图（内置）'`，并带 ComfyUI 自己的 `promptId`（`9ca1ea55-…`）；ComfyUI 日志逐条有 `got prompt` / `Model SDXL prepared for dynamic VRAM loading. 4896MB Staged` / `Prompt executed`。
- **目视确认**：产物确为「银发 + 金色星形发饰 + 夜空/新月」的动漫插画（与 prompt 一致），不是占位图/程序化色块。
- 与 §9.2 对照：冷 **30s → 30.00s**（不变）；热 **8.7s → 7.73s**（快约 1s）。

#### 9.6.3 显存与内存（16GB 卡的真实占用）

- 显存采样（出图全程 47 点）：ComfyUI 刚起、**尚未提 prompt** 时基线 **1,640 MiB**；峰值 **8,636 MiB**；中位 8,195 MiB；总 16,303 MiB → ComfyUI+SDXL 约 **7.0–8.2GB**，与日志 `UNet 4896MB + CLIP 1560MB×2 + VAE 159MB` 吻合，**与上一轮 8.3GB 一致**。
- ⚠️ 卡上还常驻 **IndexTTS-2 sidecar**（`indextts-sidecar.py`，pid 11296，WS 5.9GB）：停掉 ComfyUI 后 nvidia-smi 仍显示 ~8.6–8.8GB，这是 TTS sidecar 的占用，**不是 ComfyUI 残留**。两者并存时 16GB 会吃紧 —— 跑 SDXL 大尺寸/Wan 前先 `POST /api/tts/unload`。
- 空闲物理内存（AGENTS §8.6 底线 12GB）：ComfyUI **运行期**采样中位 **9.37GB**、最低 **7.37GB**（低于底线），原因是它启动即 `Enabled pinned memory 12887`（约 12.9GB pinned）。停掉 ComfyUI 后回到 **13.7GB**。
  - 判定建议：把「ComfyUI 常驻期间」写成已知例外，改用「**出图前后空闲内存 ≥12GB + 用完即停引擎**」守底线。本次已照此执行：验收完 `POST /api/engines/comfyui/stop`，返回 `[星巢] 已停止 ComfyUI（原 pid 4204）`、`端口 8188 已释放`、`[星巢] 当前没有运行中的 ComfyUI`。

#### 9.6.4 顺手补掉 §9.4 遗留：whisper.cpp 语音识别

| 项 | 结果 |
| --- | --- |
| 取二进制 | `whisper-bin-x64.zip` v1.7.6，**3.5MB / 2.48s / 1.51MB/s**（GitHub 直连）→ `C:\ComfyUI\whisper\bin\Release\whisper-cli.exe`。首次 curl 报 `CRYPT_E_NO_REVOCATION_CHECK`，加 `--ssl-no-revoke` 即可；**v1.7.4 / v1.7.3 的 release 没有 Windows 二进制资产（ASSETS=0）**，别按旧教程下 |
| 模型 | 复用 `C:\ComfyUI\models\asr\ggml-base.bin`（147,951,465 B） |
| 实测 | Kokoro 合成 4.48s 中文（`星巢本地语音识别复验，显卡是 RTX 5080。`，合成 1.16s）→ 重采样 16k 单声道 → `whisper-cli -l zh -nt` **1.21s** 出「新潮本地語音識別負驗,顯卡是5,080」 |
| 结论 | 链路通。**base 模型中文同音字误识明显**（星巢→新潮、复验→负验、还输出繁体）；要进产品得换 small/medium（本机未下）并做简体/标点后处理。未接进星巢 ASR 路由（不在本次写作用域，`src/` 未改） |

#### 9.6.5 待 lead 复核 / 改动清单

- 只改 1 个文件：`docs/reports/laptop-5080-portability-2026-11-28.md`（追加本节 9.6）。**未改 `src/`**；`git status` 里 `docs/modules/engines.md`、`scripts/doctor.mjs`、`scripts/fetch-pets.mjs`、`src/server/services/ttsSidecar.ts` 的改动**不是本次产生的**。
- `data/`（gitignore）新增证据：`data/media/images/out_8b9a8de40d7d47f4.png`、`out_281db4df4cb84f50.png`、`out_bf06f3095dd94df9.png`、`data/reverify-vram.csv`（47 点显存/空闲内存采样）。
- 仓库外：`C:\ComfyUI\whisper\`（whisper.cpp 二进制 + 2 个 16k 测试 wav）；`C:\ComfyUI` 其余未变。
- 引擎现状：**ComfyUI 已停止**（pid 4204 退出、8188 已释放、空闲内存 13.7GB）；随时 `POST /api/engines/comfyui/start` 再起（本次 8.9s）。
- 有意未做：Wan2.2 视频（16GB 会 OOM，按约束不跑）、IndexTTS-2 真机合成（缺仓库 + 5.85GB 权重）、Blender 3D。
  - 更新（2026-11-29 19:15）：IndexTTS-2 真机合成**已在 §9.5 补齐并复验通过**；whisper.cpp 已在 §9.6.4 补齐。

### 9.7 仍未实跑（可选）

- ~~Blender 3D（本机未装）~~ → ✅ 已在 §9.8 装上并真实渲染。
- Wan2.2 视频：预算已拦（16GB 需求 > 12GB 预算），按设计**不在这台机器上跑**。

### 9.8 收尾两件：Blender 3D 真渲染 + pinned memory 保护（2026-11-29 19:2x，lead）

#### 9.8.1 Blender 4.2.23 LTS（真机 EEVEE 出图）

| 项 | 结果 |
| --- | --- |
| 安装 | 官方 4.2.23 LTS 便携包（365.4MB，清华镜像 **32MB/s**，11s）→ `C:\Blender\blender-4.2.23-windows-x64\blender.exe`（不写注册表、不需要管理员） |
| 接入 | `PATCH /api/settings {"blenderPath": "..."}`；`GET /api/3d/status` → `installed=on, state=ready, version=4.2.23, source=settings, canExportGlb=true`，GPU 提示读出 `NVIDIA GeForce RTX 5080 Laptop GPU · 16GB` |
| 真实渲染 | `POST /api/3d/render`（模板 `lowpoly`、EEVEE、1280×1280、32 采样）→ **succeeded**，`demo=false`，tookMs **22.9s**（Blender 自报 `Time: 00:17.63`，渲染 `BLENDER_EEVEE_NEXT`）；同时导出 GLB |
| 产物 | `data/media/renders/j_ae17d7c2bc1a4fa7.png`（1280²，23.7KB）+ 同名 `.glb`；已人工看图：低多边形星环 + 6 颗卫星 + 沙色地面，确为真实渲染（非演示占位） |
| 备注 | PowerShell 直接跑 `blender.exe --version` 会打一行 `TBBmalloc: skip allocation...` 到 stderr（无害）；星巢走 execFile 不受影响 |

至此「页面/引擎矩阵」在笔记本上**全部有真机证据**：对话、文档、代码、图像（真 ComfyUI）、视频（预算拦）、3D（真 Blender）、宿舍/小屋（真主题）、画廊、设置、引擎工作台、智能陪伴、桌宠素材。

#### 9.8.2 ComfyUI pinned memory 把空闲内存压到 12GB 以下 → 已加自动保护

**现象**：ComfyUI 0.46 启动即打印 `Enabled pinned memory 12887`（约 1/3 物理内存），出图期间空闲物理内存
**中位 9.4GB / 最低 7.4GB**，破了 AGENTS.md §8.6 的「≥12GB」硬约束（同机 ComfyUI+SDXL 显存只用 8.2GB，问题在**内存**不在显存）。

**实测对照（同机、同模板 sdxl-t2i 1024²/20 步）**：

| 配置 | 出图期间空闲内存 | 热态出图 |
| --- | --- | --- |
| 默认（pinned memory 开） | 中位 **9.37GB** / 最低 **7.37GB** | **7.73s** |
| `--disable-pinned-memory` | **17.31–17.52GB**（56 点采样，min 17.31） | **7.77s** |

结论：关掉 pinned memory **几乎没有速度代价**（7.77 vs 7.73s，噪声内），但把内存底线守住了。

**代码落地**（`src/server/services/engines/comfy.ts`，`startComfy` 组装启动参数处）：
物理内存 **< 40GB** 且用户没显式配 `--disable-pinned-memory` / `--fast-disk` / `--disable-fast-disk`、且 ComfyUI 源码里有 `comfy/pinned_memory.py`（老版本不认这个参数）时，
**自动追加** `--disable-pinned-memory` 并在引擎日志写明原因。

- 实测（本机 `comfyArgs` 留空、走自动路径）：`GET /api/engines/comfyui/logs` 的「命令」行 =
  `python main.py --listen 127.0.0.1 --port 8188 --disable-pinned-memory`，进程命令行一致；启动后 `POST /api/media/image` 冷 27.3s / 热 **7.77s**。
- 想性能优先：`STARNEST_COMFY_ALLOW_PINNED=1`（或自己写 `comfyArgs` 覆盖）；40GB 以上内存的机器不受影响。
- 本机引擎配置最终为 `comfyArgs=""`（交给自动逻辑），ComfyUI 已 stop，显存回到 1.3GB、空闲内存 20.2GB。


