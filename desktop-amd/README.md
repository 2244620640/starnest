# 台式 A 卡端（desktop-amd）

> 🖥️ **台式电脑 + AMD 显卡**（本机 R9700 / ROCm）。这是一个**完整独立**的项目副本：
> 改这里的代码不会影响 `../laptop-nvidia` 与 `../universal`。

## 一键跑起来

```powershell
cd desktop-amd
node --use-system-ca --import tsx src/server/index.ts   # → http://127.0.0.1:57301
# 或双击 start.cmd（会自动找 Node 并打开浏览器）
```

首次需要装依赖：

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$pnpm = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
node $pnpm install
```

## 本版本默认（`version.json`）

| 项 | 值 |
| --- | --- |
| 显存/内存预算 | 24GB / 24GB |
| 常驻重引擎 | 2 个 |
| ComfyUI | 端口 8192（ROCm 版） |
| 小屋壁纸 | 默认开 |
| 默认 TTS | IndexTTS-2 |
| TTS 运行时 | ROCm torch |
| 2D 皮套 | onnxruntime-directml |

## 验收

```powershell
node scripts/verify-all.mjs      # 期望 9/9，静默跑（不出声/不弹窗）
node scripts/verify-deploy.mjs   # 期望 24/24
```

## 目录

见本目录 `AGENTS.md`；仓库整体说明见根目录 `README.md`。

<!-- repo-index: desktop-amd | 2026-11-30 01:33 -->
