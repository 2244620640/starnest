# versions/amd-desktop · 台式 A 卡端（本仓库默认）

> 本目录只服务「台式机 + AMD 显卡」。与 `versions/nvidia-laptop`、`versions/universal` **完全独立**。

## 生效方式

```powershell
# 默认就是本版本（不设环境变量即可）
$env:STARNEST_PLATFORM = 'amd-desktop'
```

服务端只读 `versions/amd-desktop/profile.json`，**不做硬件判定、不在 UI 切换**。

## 本版本的关键配置

| 项 | 值 | 为什么 |
| --- | --- | --- |
| 显存/内存预算 | 24G / 24G | 台式机大显存 + 充足内存 |
| 常驻重引擎 | 2 个 | 台式机散热与供电允许 |
| ComfyUI | 8188→**8192**（ROCm 版） | A 卡 ComfyUI 走 ROCm |
| 小屋壁纸 | 默认开 | 台式机常驻显示 |
| 默认 TTS | IndexTTS-2 | 显存够，优先「活人感」 |

## A 卡专属运行时

| 组件 | 用哪个 | 备注 |
| --- | --- | --- |
| ComfyUI | ROCm 版（`G:\ComfyUI-ROCm`） | 端口 8192 |
| TTS（IndexTTS-2） | **ROCm torch** | `scripts/setup-tts.ps1` 自动识别；从 ComfyUI venv 桥接 |
| 2D 皮套（THA3/THA4） | **onnxruntime-directml** | `data/vtuber-venv`，已实测 4–27ms/帧 |
| 3D / Blender | CPU 或 HIP | 本机 Blender 4.2 |

## 验收

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node scripts/verify-all.mjs          # 期望 9/9，退出码 0
& $node scripts/verify-deploy.mjs       # 期望 24/24
```

打开 `#/deploy` 应看到「平台：台式 A 卡端」，预算 24G/24G/双引擎，`GET /api/deploy/device` 返回
`version=amd-desktop, source=file`。
