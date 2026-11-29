# 仓库结构：三个版本（台式 A 卡 / 笔记本 N 卡 / 全平台整合）

> 最后更新：2026-11-29（结构 v4，按用户要求：**主目录分成三个版本，互不影响**）

```
G:\GPT_prj\ai\
├─ versions/                     ← 三个版本，互相独立（改一个不影响另两个）
│  ├─ amd-desktop/               ← 台式的 A 卡端（本仓库默认生效）
│  │  ├─ profile.json            24G/24G、双引擎、壁纸开、ComfyUI 8192(ROCm)、TTS=IndexTTS-2
│  │  └─ README.md               AMD 运行时（ROCm torch / DirectML）
│  ├─ nvidia-laptop/             ← 笔记本的 N 卡端（RTX 5080）
│  │  ├─ profile.json            12G/16G、单引擎、壁纸关、ComfyUI 8188(CUDA)、TTS=Kokoro
│  │  └─ README.md               cu128 + TensorRT 10.x 专属说明
│  ├─ universal/                 ← 全平台整合版
│  │  ├─ profile.json            两套档案 + 按显卡自动选（唯一允许自动判定的版本）
│  │  └─ README.md               选择规则与打包说明
│  └─ README.md                  三版本总览
│
├─ src/                          ← 共享核心（只读引用；业务代码都在这里）
│  ├─ shared/  server/  web/
├─ apps/desktop/                 Electron 壳（三版本共用）
├─ apps/pwa/                     （可选）手机浏览器 PWA
├─ scripts/  构建与验收
├─ assets/   catalog / house / tts-voices / avatars(CC0 示例)
├─ docs/     交接文档
└─ dist*/    构建产物
```

## 版本如何生效

| 版本 | 环境变量 | 行为 |
| --- | --- | --- |
| 台式 A 卡端（默认） | 不设或 `STARNEST_PLATFORM=amd-desktop` | 只读 `versions/amd-desktop/profile.json`，**不做硬件判定** |
| 笔记本 N 卡端 | `STARNEST_PLATFORM=nvidia-laptop` | 只读 `versions/nvidia-laptop/profile.json` |
| 全平台整合版 | `STARNEST_PLATFORM=universal` | 按显卡厂商选档案（NVIDIA→笔记本、其它→台式）；可用 `STARNEST_PROFILE` 强制 |

**单平台版本永远不做硬件判定**（避免同一份代码换台机器行为漂移）；只有整合版允许自动选。

## 三版本的差异只在这里

| 项 | 台式 A 卡端 | 笔记本 N 卡端 |
| --- | --- | --- |
| 预算 | 24G/24G | 12G/16G |
| 常驻重引擎 | 2 | 1 |
| ComfyUI | 8192 / ROCm | 8188 / CUDA |
| 小屋壁纸 | 开 | 关（省电） |
| 默认 TTS | IndexTTS-2 | Kokoro |
| TTS torch | ROCm | cu128 |
| 2D 皮套 | onnxruntime-directml | onnxruntime-gpu + TensorRT 10.x |

## 打包

| 目标 | 命令 | 带哪些档案 |
| --- | --- | --- |
| 台式 A 卡端 | `pnpm desktop:dist`（默认） | `versions/` 全部（小 JSON，切版本不用重打包） |
| 笔记本 N 卡端 | `set STARNEST_PLATFORM=nvidia-laptop` 后打包 | 同上 |
| 整合版 | `set STARNEST_PLATFORM=universal` 后打包 | 同上 |

> 三个版本的档案都只有几 KB，所以**一律全带**：同一个绿色包，改环境变量就能切换版本。
> 真正的大件（ONNX 模型 2.1GB、TTS venv）在 `data/`，按机器各自准备。

## 边界（重要）

- 改 `versions/amd-desktop/**` 不会影响 `versions/nvidia-laptop/**`，反之亦然；
- 改 `src/**` 会同时影响三个版本（共享核心）——判断是不是平台差异，是的话写进对应版本目录；
- 平台差异**只允许**出现在 `versions/<版本>/`（配置、脚本、README），不要塞进 `src/`。
