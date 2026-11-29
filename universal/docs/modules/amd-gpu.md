# AMD Radeon AI PRO R9700 32G · ComfyUI GPU 加速（Windows 11）

> owner：GPU 加速专项（`docs/modules/amd-gpu.md` / `scripts/try-amd-gpu.ps1` / `progress/comfy/gpu-attempt*.png`）
> 最后更新：2026-11-24 13:0x（实测完成）
> 状态：✅ **已打通**——原生 **ROCm / AMD multi-arch PyTorch** 路线，ComfyUI 0.46.0 跑在 `cuda:0 AMD Radeon AI PRO R9700`，1024×1024/20 步 **6.0 秒**（CPU 对照 731 秒）。
> 隔离：GPU 实例在 **8191**，未启停 57301，未改动 `G:\ComfyUI-CPU` 与 8190 上的 CPU 实例。

---

## 1. 结论（TL;DR）

| 问题 | 答案 |
| --- | --- |
| Windows 11 上 R9700 能不能用 GPU 跑 ComfyUI？ | **能，且是原生 ROCm**（不是 ZLUDA、不是 DirectML、不是 WSL） |
| 哪条路？ | AMD 官方「多架构 PyTorch wheel」：`stable.repo.amd.com/rocm/whl-next/`，`device-gfx1201` 附加项自带 gfx1201 kernel 与 ROCm 运行时，**不需要装 HIP SDK** |
| 关键版本 | `torch 2.15.0+rocm10.1.0`（HIP 7.16.26385）、Python 3.11.9、ComfyUI 0.46.0、显卡驱动 32.0.32015.7029 |
| 验证 | `torch.cuda.is_available()=True`，`/system_stats.devices[0].type="cuda"`、name 含 `AMD Radeon AI PRO R9700`、VRAM 31.86 GiB |
| 速度（同模型同参数，Animagine XL 3.1 SDXL） | 512×512/4 步：CPU 59.9s → **GPU 1.0–2.0s（模型已加载）/13.0s（进程冷启动首次）**；1024×1024/20 步：CPU 731s → **GPU 6.0s / 7.1s**；832×1216/26 步：CPU ≈13 min → **GPU 7.0s**。1024² 提升 **≈103–122×** |
| 遗留 | Windows ROCm 仍是 AMD 的 **public preview** 形态（官方原话：PyTorch on Windows 含 ROCm 组件，但整套 ROCm 栈未在 Windows 全量支持）；升级驱动后需重装匹配 wheel；ZLUDA 路线未采用（见 §3.3） |

---

## 2. 实测环境

| 项目 | 值 |
| --- | --- |
| OS | Windows 11 专业工作站版 10.0.26300 |
| CPU/内存 | 31.5 GB RAM 可用（`ram_total` 33056714752） |
| 独显 | **AMD Radeon AI PRO R9700 32G**，RDNA4，LLVM target **gfx1201**，驱动 **32.0.32015.7029**（2026-10-18，Adrenalin） |
| 核显（同时被枚举） | `AMD Radeon(TM) Graphics`，gfx1036，12.0 GiB——**排在 device 1**，用 `HIP_VISIBLE_DEVICES=0` 屏蔽 |
| 虚拟显示适配器 | GameViewer / Parsec / JZFSDisplay（与本次无关） |
| Smart App Control | `VerifiedAndReputablePolicyState=0`（关闭）——AMD 文档提示开启时 ComfyUI 可能起不来，本机不受影响 |
| WSL | WSL 3.0.5.0，内核 6.18.58.1-1，已装 `QwenUbuntu`（Stopped）——本次**未使用**（原生 Windows 已够） |

目录：

```
G:\ComfyUI-ROCm\
├─ ComfyUI\                 ← git clone --local G:\ComfyUI-CPU\ComfyUI（同一 commit f08f28a，0.46.0）
│  ├─ models\checkpoints\animagine-xl-3.1.safetensors  ← 硬链接到 CPU 实例的模型（同盘，不额外占空间）
│  └─ output\gpu_bench_0000*.png
├─ venv\                    ← Python 3.11.9 + torch 2.15.0+rocm10.1.0（5.6 GB）
├─ requirements-gpu.txt     ← ComfyUI requirements 去掉 torch/torchvision/torchaudio
├─ bench_comfy.py           ← 基准脚本（提交 SDXL 工作流 → 轮询 /history 计时）
├─ make_summary.py          ← 生成 progress/comfy/gpu-attempt.png
├─ gpu_probe.py             ← 脚本生成的 torch 自检（由 try-amd-gpu.ps1 写入）
├─ gpu-server.pid           ← 脚本启动的实例 pid（供 -Stop）
└─ comfyui-gpu.err.log      ← **真正的 ComfyUI 日志**（INFO/采样进度走 stderr；stdout 的 .log 可能为空）
```

`G:\ComfyUI-CPU` 全程只读（只做了 `git clone --local` 来源 + 模型硬链接）。

---

## 3. 路线调研（2025–2026 现状）

### 3.1 ROCm / HIP SDK 对 Windows 的 PyTorch 支持

- AMD 官方 AI 生态文档《Install PyTorch for ROCm》提供 **Linux / Windows × Docker / pip × ROCm 10.x** 的选择器：
  <https://rocm.docs.amd.com/projects/ai-ecosystem/en/latest/frameworks/pytorch/install.html>
- ROCm 兼容矩阵：**Windows 11 Yes**，GPU 列表含 **AMD Radeon AI PRO R9700（gfx1201，RDNA4）**：
  <https://rocm.docs.amd.com/en/latest/compatibility/compatibility-matrix.html>
  更细的 Radeon/Ryzen Windows 矩阵：<https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/compatibility/compatibilityrad/windows/windows_compatibility.html>
- HIP SDK（只影响「自编译」场景）Windows 支持列表里 R9700 也是 ✅：
  <https://rocm.docs.amd.com/projects/install-on-windows/en/latest/reference/system-requirements.html>
- 官方说明（要点）：
  - 「Pytorch on Windows includes ROCm components; however, the entire ROCm stack is not yet supported on Windows.」→ **只保证 PyTorch 用，不是完整 ROCm SDK**。
  - 预编译 wheel 走 **多架构包 + `device-*` 附加项**：`device-*` 会自动装对应 GPU 的内核与匹配的 ROCm 运行时，**无需单独装 HIP SDK**。
  - 官方推荐 Windows 11 + 最新显卡驱动 + 64 位 Python 3.13（**实测 Python 3.11 也有 cp311 wheel，可用**，见 §4.2）。
- ComfyUI 官方文档已把 Windows AMD 路线写成 ROCm 10 的 pip 安装（不再是 ZLUDA/DirectML）：
  <https://github.com/comfy-org/docs/blob/main/snippets/amd-install.mdx>
  ComfyUI PR #16217《Update instructions for manual install on windows AMD》：
  <https://github.com/Comfy-Org/ComfyUI/pull/16217>
  AMD 侧同款教程：<https://rocm.docs.amd.com/projects/ai-ecosystem/en/latest/inference/comfy.html>（其中提到 Smart App Control 可能阻止启动）
  attention 后端选择建议：<https://rocm.blogs.amd.com/software-tools-optimization/comfyui-fa-backends/README.html>

### 3.2 wheel 源与版本选择（本次的关键决策）

官方索引（PEP 503，可直接当 `--index-url`）：

```text
https://stable.repo.amd.com/rocm/whl-next/
├─ torch/                            torch-2.11.0/2.12.0/2.13.0/2.14.0/2.15.0 + rocm10.0.0/10.1.0/10.2.0（含 cp311/cp313 win_amd64）
├─ torchvision/                      ...
├─ torchaudio/                       ...
├─ amd-torch-device-gfx1201/         ← 设备附加项（含 gfx1201 kernel）
├─ rocm-sdk-core/·rocm-sdk-libraries/·rocm-sdk-device-gfx1201/   ← wheel 内自带 ROCm 运行时
└─ numpy/ pillow/ sympy/ ...         ← 常用依赖镜像
```

安装命令（ComfyUI 官方给的 Windows 版，把 `device-all` 换成 `device-gfx1201` 可省约 1GB）：

```powershell
pip install --index-url https://stable.repo.amd.com/rocm/whl-next/ `
  "torch[device-gfx1201]==2.15.0+rocm10.1.0" `
  "torchvision[device-gfx1201]==0.29.2+rocm10.1.0" `
  "torchaudio==2.11.1+rocm10.1.0"
```

**为什么选 10.1 而不是最新的 10.2：** 驱动。

| ROCm | 对应显卡驱动 | 本机 32.0.32015.7029（2026-10-18） |
| --- | --- | --- |
| 10.1 | Adrenalin 26.10.x（AI 专用驱动 32.0.31041.5005 / 26.10.41.05） | ✅ 比它新，可用（实测） |
| 10.2 | Adrenalin 26.11.2（2026-11-18 发布，计算部分才加入 ROCm 10.2 支持） | ⚠️ 驱动偏旧，未验证 |

> 另一条备选是 PyTorch 官方 nightly：`pip install --pre torch torchvision torchaudio --index-url https://download.pytorch.org/whl/nightly/rocm7.2`（Linux 导向，Windows 上官方仍推荐 AMD 的多架构包）。

### 3.3 ZLUDA / ComfyUI-Zluda（未采用，但调研过）

- ZLUDA 现状：作者因与 AMD 的法律纠纷一度下架旧代码并重写，目前官方发布为 **v6-preview.69**（`lshqqytiger/ZLUDA` 发布页）。社区把它和 HIP SDK 拼成可复现栈：`Speedstu/CUDA-for-AMD-Windows`（PowerShell 安装器 + 校验），**只在 RX 9060 XT（gfx1200）验证过**，覆盖 `cuBLAS/cuBLASLt/cuSPARSE/cuFFT`，**没有 cuDNN/NCCL/TensorRT**：
  <https://github.com/Speedstu/CUDA-for-AMD-Windows>
- ComfyUI-Zluda（`patientx/ComfyUI-Zluda`，约 995★，2026-11 仍在更新）依赖 **HIP SDK 6.4 + torch 2.3.0+cu118**：
  <https://github.com/patientx/ComfyUI-Zluda>
  对 ComfyUI 0.46（torch 2.15 时代）来说 torch 2.3 过旧，新版节点/依赖容易崩；且 ZLUDA 需要把 `cudnn64_8.dll` 等 CUDA 库映射替换，维护成本高。
- **结论**：原生 ROCm 在 Windows 已官方支持 R9700 的前提下，ZLUDA 属于「为兼容 CUDA-only 插件」的后备方案，**本次不采用**（生态收益 < 风险）。若将来要跑只认 CUDA 的自定义节点，再单独试 `ComfyUI-Zluda`。

### 3.4 ROCm on WSL2（未采用）

- 本机 WSL 2/3 可用、`QwenUbuntu` 已装但停止；Windows AMD 驱动（26.2.2+）支持 WSL 内 GPU（ROCDXG）。
- 但 WSL 路线要额外维护 Linux 侧环境、`/mnt/g` I/O 与显存映射开销，**原生 Windows 已跑通，因此不做 WSL 兜底**（作为下次若驱动/版本冲突时的备选）。

---

## 4. 复现步骤（原生 ROCm，已在真机验证）

> 一键脚本：`scripts/try-amd-gpu.ps1`（`-Help` 看参数）。以下为等价的手工步骤。

### 4.0 前置检查

```powershell
# 显卡与驱动
Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,DriverDate
# 需要是 AMD Radeon AI PRO R9700，驱动 2026-10 及以后
```

### 4.1 建目录 + 复制 ComfyUI（不动 CPU 实例）

```powershell
New-Item -ItemType Directory -Force G:\ComfyUI-ROCm | Out-Null
git clone --local G:\ComfyUI-CPU\ComfyUI G:\ComfyUI-ROCm\ComfyUI
# 模型用硬链接，不复制 6.46GB：
New-Item -ItemType Directory -Force G:\ComfyUI-ROCm\ComfyUI\models\checkpoints | Out-Null
New-Item -ItemType HardLink `
  -Path   G:\ComfyUI-ROCm\ComfyUI\models\checkpoints\animagine-xl-3.1.safetensors `
  -Target G:\ComfyUI-CPU\ComfyUI\models\checkpoints\animagine-xl-3.1.safetensors
```

### 4.2 新 venv + HIP 版 torch

```powershell
& '%USERPROFILE%\AppData\Local\Programs\Python\Python311\python.exe' -m venv G:\ComfyUI-ROCm\venv
$py = 'G:\ComfyUI-ROCm\venv\Scripts\python.exe'
& $py -m pip install --upgrade pip
& $py -m pip install --index-url https://stable.repo.amd.com/rocm/whl-next/ `
  "torch[device-gfx1201]==2.15.0+rocm10.1.0"
```

实测下载约 **1.57 GB**（torch 117.7 MB + amd-torch-device-gfx1201 51.5 MB + amd-torch-device-gfx12-0 172 MB
+ rocm-sdk-device-gfx1201 314.1 MB + rocm-sdk-core 777 MB + rocm-sdk-libraries 118.6 MB），安装后 venv **5.6 GB**。

### 4.3 验证 torch（关键闸门）

```powershell
& $py -c @'
import torch
print(torch.__version__, torch.version.hip, torch.cuda.is_available())
for i in range(torch.cuda.device_count()):
    p = torch.cuda.get_device_properties(i); print(i, p.name, p.gcnArchName, round(p.total_memory/1024**3, 1))
x = torch.randn(4096, 4096, device="cuda", dtype=torch.float16)
print((x @ x).shape)
'@
```

实测输出：

```text
2.15.0+rocm10.1.0 7.16.26385 True
0 AMD Radeon AI PRO R9700 gfx1201 31.9
1 AMD Radeon(TM) Graphics gfx1036 12.0
torch.Size([4096, 4096])
```

### 4.4 ComfyUI 依赖（PyPI 装，别让 torch 被覆盖）

`requirements.txt` 里有 `torch` / `torchvision`，直接从 PyPI 装会把 ROCm 版覆盖成 CPU 版。做法：生成一份去掉这三行的清单再装。

```powershell
Get-Content G:\ComfyUI-ROCm\ComfyUI\requirements.txt |
  Where-Object { $_ -notmatch '^\s*(torch|torchvision|torchaudio)\s*$' } |
  Set-Content G:\ComfyUI-ROCm\requirements-gpu.txt -Encoding ascii
& $py -m pip install -r G:\ComfyUI-ROCm\requirements-gpu.txt --index-url https://pypi.org/simple
```

> torchvision 说明：AMD 索引在没有 `0.29.2+rocm10.1.0` 的 cp311 构建（只有 0.28.0+rocm10.1.0 与 0.29.x+rocm10.2.0），
> 故 torchvision 实际装的是 PyPI 的 `0.29.2`（`+cpu`）。**ComfyUI 核心代码不 import torchvision**（已 grep 确认），
> 不影响出图；若要绝对干净，可 `pip uninstall torchvision` 或等 AMD 补 rocm10.1 的新版。

### 4.5 启动 + 验证（8191，避开 CPU 的 8190）

```powershell
$env:HIP_VISIBLE_DEVICES = '0'          # 只暴露 R9700，屏蔽核显 gfx1036
Set-Location G:\ComfyUI-ROCm\ComfyUI
& $py main.py --listen 127.0.0.1 --port 8191 --use-pytorch-cross-attention
```

启动日志关键行（实测）：

```text
Total VRAM 32624 MB, total RAM 31525 MB
pytorch version: 2.15.0+rocm10.1.0
AMD arch: gfx1201
ROCm version: (7, 16)
Device: cuda:0 AMD Radeon AI PRO R9700 : native
Using pytorch attention
DynamicVRAM support detected and enabled
To see the GUI go to: http://127.0.0.1:8191
```

验证设备：

```powershell
(Invoke-RestMethod http://127.0.0.1:8191/system_stats).devices
# name = "cuda:0 AMD Radeon AI PRO R9700 : native"，type = "cuda"，vram_total = 34208743424（31.86 GiB）
```

### 4.6 出图与计时

```powershell
# 512×512 / 4 步
& $py G:\ComfyUI-ROCm\bench_comfy.py --base http://127.0.0.1:8191 --width 512 --height 512 --steps 4
# 1024×1024 / 20 步
& $py G:\ComfyUI-ROCm\bench_comfy.py --base http://127.0.0.1:8191 --width 1024 --height 1024 --steps 20
```

基准工作流与 CPU 对照一致：`CheckpointLoaderSimple(animagine-xl-3.1)` → CLIP×2 → EmptyLatent → KSampler（euler/normal，CFG 7，seed 95）→ VAEDecode → SaveImage。
冷/热定义：冷 = 进程启动后第一次跑（含 6.46GB 模型加载与 kernel 预热）；热 = 同参数紧接着再跑（模型常驻）。

---

## 5. 实测证据

### 5.1 耗时对比（同机、同模型、同参数）

| 场景 | CPU（8190，`comfyui.md` §10.4.1） | R9700（8191）进程冷启动首次 | R9700（模型已加载，独立 seed） | 加速（首跑 / 已加载） |
| --- | --- | --- | --- | --- |
| 512×512 / 4 步 | **59.9 s** | **13.0 s**（含 6.46GB 模型加载 + kernel 预热） | **1.0–2.0 s**（两次独立 seed：2.0 / 1.0） | 4.6× / **30–60×** |
| 1024×1024 / 20 步 | **731 s**（36.85 s/步） | **7.1 s** | **6.0 s**（两次独立 seed 均为 6.0） | 103× / **122×** |
| 832×1216 / 26 步（星巢动漫档） | ≈ **780 s**（13 分钟，见 `comfyui.md`） | — | **7.0 s** | **≈110×** |

- ComfyUI 自身日志：`Prompt executed in 12.47 s`（512 首跑）、`6.18 s`（1024 首跑）、`0.70 s`（512 缓存命中）、`5.73 s`（1024）、`6.9x s`（832×1216）。
- 采样阶段 GPU 实测 **4.2–4.5 it/s ≈ 0.22–0.24 s/步 @1024²**；CPU 为 **36.85 s/步**。
- **冷启动波动**：进程刚起的第一次出图要付模型加载 + kernel 预热，实测 1024²/20 步 **7.1s（系统较闲）～23.3s（8190 CPU 实例占 7GB RAM、其它进程抢资源时）**；稳定后每次 6.0s。
- **日志位置**：ComfyUI 的 INFO/采样进度写 **stderr** → `G:\ComfyUI-ROCm\comfyui-gpu.err.log`（`comfyui-gpu.log` 是 stdout，可能为空）。脚本启动时设了 `PYTHONUNBUFFERED=1`，否则文件里啥也看不到。
- **计时口径与缓存陷阱**：单次计时 = 从 `POST /prompt` 到 `/history` 出现 outputs，轮询 1s（±0.5s）。
  ComfyUI 有**节点级缓存**：seed/参数完全相同的第二次请求会直接复用缓存（实测 ~0.7–1.0s，且不真正采样）。
  因此上表「已加载」列**每次都用不同 seed**，确保是真跑；文档里若看到 1 秒级数字，先确认是不是缓存命中。
- 口径说明：CPU 那次为了塞进 32GB 内存用了 `--fp16-unet --fp16-text-enc --fp32-vae`；GPU 用默认 dtype（日志 VAE 为 bf16）。
  两者 batch=1、步数/采样器/CFG/seed/分辨率完全一致，差异只来自硬件+精度策略。
- 额外自检：固定 seed 时两次运行产出 PNG **字节数完全一致**（1,608,905 B），说明结果确定性正常、不是「跑了个空图」。
- 见过的手工核验：`progress/comfy/gpu-sdxl-1024.png` 是真实动漫插画（非噪声/非占位），内容与提示词（制服少女/樱花）一致。

### 5.2 星巢后端直接读取 GPU 实例（只读，不改配置）

```powershell
GET http://127.0.0.1:57301/api/media/comfy/status?baseUrl=http://127.0.0.1:8191
```

返回（节选）：

```json
{"online":true,"version":"0.46.0",
 "devices":[{"name":"cuda:0 AMD Radeon AI PRO R9700 : native","vramTotal":34208743424,"vramFree":26859730944,"type":"cuda"}],
 "checkpoints":["animagine-xl-3.1.safetensors"],
 "recommended":{"detectedVramGb":32,"tier":32}}
```

→ 星巢现有「图像/视频」页的引擎条（显卡名 / 显存 / 档位 / checkpoint）**无需改代码**即可认这张卡。

### 5.3 成果图

| 文件 | 说明 |
| --- | --- |
| `progress/comfy/gpu-attempt.png` | 环境/设备/耗时汇总渲染图（1600×1000，含真实出图缩略） |
| `progress/comfy/gpu-sdxl-1024.png` | R9700 真实出图 1024×1024 / 20 步 / 6.0s |
| `progress/comfy/gpu-512-4step.png` | R9700 真实出图 512×512 / 4 步（模型加载后 1.0–2.0s） |

---

## 6. 踩坑记录（真实，按时间顺序）

1. **`torchvision==0.29.0+rocm10.1.0` 不存在**——AMD 索引对该组合只发布 `0.28.0+rocm10.1.0` 与 `0.29.x+rocm10.2.0`（cp311 无 rocm10.1 新版权）。
   → 不阻塞：ComfyUI 不 import torchvision，改用 PyPI 的 0.29.2。
2. **PyPI 会覆盖 ROCm torch**——`pip install -r requirements.txt` 里裸写 `torch`，会装 CPU 版覆盖 HIP 版。
   → 先装 torch、再用去掉 torch 三件套的 `requirements-gpu.txt`（或加 `--no-deps`/constraints）。
3. **核显排 device 1**——`torch.cuda.device_count()=2`（R9700 + gfx1036 核显），不屏蔽的话 ComfyUI 有可能抓错设备。
   → 启动前 `$env:HIP_VISIBLE_DEVICES='0'`（ComfyUI 也支持 `--cuda-device 0`）。
4. **驱动↔ROCm 版本耦合**——ROCm 10.2 wheel 需要 Adrenalin 26.11.2+；本机 10 月驱动选 10.1 wheel 一次过。
   驱动升级后要按矩阵换 wheel，否则 `torch.cuda.is_available()` 可能直接 False。
5. **Smart App Control**——AMD 文档提示开启时 ComfyUI 可能起不来；本机为关闭状态（0），未触发。
   若你的机器开着它，先关（Windows 安全中心 → 应用和浏览器控制 → 智能应用控制）再试。
6. **Windows 上的 ROCm 只是 PyTorch 用的组件集**——`rocminfo`/HIP SDK 那套工具链在 Windows 不一定全；不需要折腾它们，pytorch wheel 自带运行时。
7. **不要把 GPU 实例和 CPU 实例混在一个 venv/目录**——本方案是**全隔离**（独立 venv/目录/端口），
   出问题直接删 `G:\ComfyUI-ROCm` 即可，CPU 侧零影响。

---

## 7. 用户可执行步骤（不想看细节就看这段）

```powershell
# 0) 关掉占用大显存的东西（浏览器视频/游戏/别的 AI 进程），确保 G: 有 ≥ 10GB 空闲
# 1) 一键：建目录 + venv + 装 torch(ROCm) + 装依赖 + 起 8191 + 自检 + 基准
powershell -ExecutionPolicy Bypass -File G:\GPT_prj\ai\scripts\try-amd-gpu.ps1

# 2) 只重新验证/重新起服务（已装过）
powershell -ExecutionPolicy Bypass -File G:\GPT_prj\ai\scripts\try-amd-gpu.ps1 -SkipInstall

# 3) 让星巢用 GPU ComfyUI：设置 → 模型与厂商 → ComfyUI → Base URL 改成
#    http://127.0.0.1:8191 → 保存 → 检测连接（会显示 AMD Radeon AI PRO R9700 / 31.9GB / 32G 档）
#    注：想让 8190 的 CPU 实例与 8191 并存也没问题，两者端口/进程独立；
#        但 32GB 内存下不建议同时跑 SDXL（CPU 那份要 ~7GB RAM）。
```

停止 GPU 实例（**不要动 8190 的进程**）：

```powershell
powershell -ExecutionPolicy Bypass -File G:\GPT_prj\ai\scripts\try-amd-gpu.ps1 -Stop
# 手工等价：按命令行精确找 8191 的 ComfyUI（别用 Get-Process 的 Path，venv 的 python.exe 会指向基础解释器）
Get-NetTCPConnection -State Listen -LocalPort 8191 | ForEach-Object {
  Stop-Process -Id $_.OwningProcess -Force
}
```

> 注意：venv 的 `python.exe` 会再拉起子进程，`-Stop` 会连子进程一起结束（实测 wrapper + 2 个子进程）；只杀 wrapper 会出现「端口仍被占」。
> 另外脚本启动时设了 `PYTHONUNBUFFERED=1`，否则 stdout 重定向到 `comfyui-gpu.log` 会被缓冲，看不到启动/采样日志。

---

## 8. 运维 / 回滚 / 清理

| 需求 | 做法 |
| --- | --- |
| 回滚（完全不影响星巢） | 星巢设置里 Base URL 改回 `http://127.0.0.1:8190`（CPU）或 8188；停掉 8191 进程 |
| 释放空间 | 删 `G:\ComfyUI-ROCm\venv`（5.6GB）+ pip 缓存（`pip cache purge`，本机缓存约 5GB）；`ComfyUI` 目录本身很小（模型是硬链接，删它不影响 CPU 模型） |
| 升级 | 重跑 `scripts/try-amd-gpu.ps1 -InstallTorch -TorchSpec "torch[device-gfx1201]==<新版本>+rocm10.2.0"`（同时升级驱动到匹配版本） |
| 日志 | `G:\ComfyUI-ROCm\comfyui-gpu.err.log`（ComfyUI INFO/进度走 stderr）、`comfyui-gpu.log`（stdout，通常为空） |

---

## 9. 下一步建议（按性价比排序）

1. **接进星巢 UI 验收**：把 ComfyUI 厂商 Base URL 指向 8191，跑一次 `POST /api/media/image`（异步），确认前端引擎条/进度/队列/画廊在 GPU 下正常（现有代码按 `type=cuda` 分支即可，无需改动）。
2. **用满 32GB 显存**：SDXL batch 4（`recommended.tier=32` 已给出）、832×1216 立绘、FLUX.1 dev fp8、Wan2.2 720p（当前已能跑，先前 CPU 完全跑不动）。
3. **attention 后端调优**：按 AMD 博客试 `--use-pytorch-cross-attention`（当前）vs ComfyUI 的 sage/flash 注意力（需装对应 wheel），量一下 1024² 单步是否还能从 0.23s 再降。
4. **模型/节点兼容性回归**：ZLUDA 专属节点（要求 CUDA 扩展的）在 ROCm 下会失败，装自定义节点前先看它是否 hard-code cuda 扩展。
5. **CPU 实例降级为兜底**：GPU 已可 6 秒出 1024²，建议把星巢默认 ComfyUI 指向 8191；8190 只用于「没显卡/驱动炸了」时兜底，并在 README 里更新。
6. **驱动升级策略**：AMD 发布新 Adrenalin 时，先看 ROCm 兼容矩阵 → 选匹配 wheel → 重装 torch（30 分钟内可回滚）。

---

## 10. 参考链接（2026-11 抓取）

| 内容 | 链接 |
| --- | --- |
| AMD：PyTorch for ROCm 安装（含 Windows/pip 选择器） | https://rocm.docs.amd.com/projects/ai-ecosystem/en/latest/frameworks/pytorch/install.html |
| AMD：ROCm 兼容矩阵（Windows/R9700/gfx1201） | https://rocm.docs.amd.com/en/latest/compatibility/compatibility-matrix.html |
| AMD：Radeon/Ryzen Windows 兼容矩阵 | https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/compatibility/compatibilityrad/windows/windows_compatibility.html |
| AMD：HIP SDK for Windows 系统要求（R9700 ✅） | https://rocm.docs.amd.com/projects/install-on-windows/en/latest/reference/system-requirements.html |
| AMD：ComfyUI on ROCm 教程（含 Smart App Control 提示） | https://rocm.docs.amd.com/projects/ai-ecosystem/en/latest/inference/comfy.html |
| AMD：ComfyUI attention 后端选择博客 | https://rocm.blogs.amd.com/software-tools-optimization/comfyui-fa-backends/README.html |
| AMD：Windows PyTorch wheel 索引 | https://stable.repo.amd.com/rocm/whl-next/ |
| ComfyUI 官方 Windows AMD 安装说明 | https://github.com/comfy-org/docs/blob/main/snippets/amd-install.mdx |
| ComfyUI PR #16217（Windows AMD 安装说明更新） | https://github.com/Comfy-Org/ComfyUI/pull/16217 |
| PyTorch nightly rocm7.2 | https://download.pytorch.org/whl/nightly/rocm7.2 |
| ZLUDA（v6-preview.69 发布） | https://github.com/lshqqytiger/ZLUDA |
| ZLUDA + HIP 可复现栈（RX 9060 XT gfx1200 验证） | https://github.com/Speedstu/CUDA-for-AMD-Windows |
| ComfyUI-Zluda（HIP SDK 6.4 + torch 2.3.0+cu118） | https://github.com/patientx/ComfyUI-Zluda |
| 本仓库 CPU 基线数据 | `docs/modules/comfyui.md` §10.4.1 |
