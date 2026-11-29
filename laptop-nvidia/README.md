# 笔记本 N 卡端（laptop-nvidia）

> 💻 **笔记本电脑 + NVIDIA 显卡**（目标机 RTX 5080 / Blackwell / 16GB）。这是一个**完整独立**的项目副本：
> 改这里的代码不会影响 `../desktop-amd` 与 `../universal`。

## 一键跑起来

```powershell
cd laptop-nvidia
node --use-system-ca --import tsx src/server/index.ts   # → http://127.0.0.1:57301
```

## 本版本默认（`version.json`）

| 项 | 值 |
| --- | --- |
| 显存/内存预算 | 12GB / 16GB |
| 常驻重引擎 | **1 个**（省电/散热） |
| ComfyUI | 端口 8188（CUDA 版） |
| 小屋壁纸 | 默认关 |
| 默认 TTS | Kokoro |
| TTS 运行时 | **torch cu128**（Blackwell 必须） |
| 2D 皮套 | **onnxruntime-gpu + TensorRT 10.x** |

## 5080 专属注意

1. **PyTorch 必须 cu128**（cu121/cu124 不支持 sm_120）：`scripts/setup-tts.ps1` 会自动选。
2. **TensorRT 10.x**（低于 10 识别不到 5080）；2D 皮套把 `onnxruntime-directml` 换成 `onnxruntime-gpu`，
   同一套 ONNX 模型（`data/tha-models/20241220`）**无需重训**，`scripts/tha-sidecar.py` 一行不用改。
3. 长时间开播：并发引擎保持 1、壁纸关闭、TTS 用 Kokoro、2D 皮套空闲 10 分钟自动退出（已是默认）。

## 验收

```powershell
node scripts/verify-all.mjs      # 期望 9/9
node scripts/verify-deploy.mjs   # 期望 24/24
```

<!-- repo-index: laptop-nvidia | 2026-11-30 01:35 -->
