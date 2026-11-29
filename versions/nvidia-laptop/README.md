# versions/nvidia-laptop · 笔记本 N 卡端（目标机 RTX 5080）

> 本目录只服务「笔记本 + NVIDIA 显卡」。与 `versions/amd-desktop`、`versions/universal` **完全独立**。

## 生效方式

```powershell
$env:STARNEST_PLATFORM = 'nvidia-laptop'
```

服务端只读 `versions/nvidia-laptop/profile.json`，**不做硬件判定、不在 UI 切换**。

## 本版本的关键配置

| 项 | 值 | 为什么 |
| --- | --- | --- |
| 显存/内存预算 | 12G / 16G | 笔记本 16GB 显存，留 25% 给系统/桌面 |
| 常驻重引擎 | **1 个** | 笔记本散热/供电有限 |
| ComfyUI | 8188（CUDA 版） | N 卡走 CUDA |
| 小屋壁纸 | 默认关 | 省电 |
| 默认 TTS | Kokoro | 轻量、省显存 |

## 5080 专属运行时（Blackwell / sm_120）

| 组件 | 必须 | 说明 |
| --- | --- | --- |
| PyTorch | **cu128** | cu121/cu124 不支持 sm_120；`scripts/setup-tts.ps1` 会自动选 |
| TensorRT | **10.x** | 支持 Blackwell；低于 10 识别不到 5080 |
| 2D 皮套 | `onnxruntime-gpu`（**不要** directml） | 同一套 ONNX（`data/tha-models/20241220`）无需重训，sidecar 代码不改 |
| ComfyUI | CUDA 版 | 端口 8188 |

## 性能预期

本机 A 卡（DirectML）实测 4–27ms/帧；5080 走 TensorRT 10.x + fp16，**应显著更快**。
装好后跑一次对比：

```powershell
# 2D 皮套冒烟（会打印每帧耗时与嘴型维度扫描）
& data\vtuber-venv\Scripts\python.exe scripts\tha3-onnx-test.py `
    --model "data\tha-models\20241220" --image "<一张动漫立绘.png>" --out ".tmp\tha3-5080" --sweep
```

## 省电与散热建议

- `concurrentEngines=1` + `wallpaperDefault=false`（本档案默认值）就是为省电准备的；
- 长时间开播：TTS 用 Kokoro、出图前调用 `POST /api/tts/unload` 释放显存；
- 电池模式：把「2D 皮套」空闲 10 分钟自动退出（已是默认），避免驻留显存。

## 验收

```powershell
& $node scripts/verify-all.mjs          # 期望 9/9
& $node scripts/verify-deploy.mjs       # 期望 24/24
Invoke-RestMethod http://127.0.0.1:57301/api/deploy/device   # version=nvidia-laptop, 12G/16G/1
```
