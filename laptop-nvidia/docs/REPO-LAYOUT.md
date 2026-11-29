# 目录与版本（v5：三个版本各自完整）

本副本是**独立完整项目**，根目录即本项目根：

```
laptop-nvidia/
├─ src/           共享业务核心（shared / server / web）
├─ apps/          Electron 壳 + PWA
├─ scripts/       构建与验收（verify-all / verify-deploy / …）
├─ assets/        catalog / house / tts-voices / avatars(CC0 示例) / independent-input
├─ docs/          模块文档与交接
├─ version.json   本版本档案（预算/引擎/UI 默认/GPU 运行时说明）
├─ package.json / tsconfig.json / vite.config.ts / pnpm-*.yaml / start.cmd
└─ AGENTS.md      协作规则（与仓库根的同名文件一致）
```

## 仓库根（上一层）

```
/
├─ desktop-amd/      台式 A 卡端
├─ laptop-nvidia/    笔记本 N 卡端
├─ universal/        全平台整合版
├─ README.md / UPLOAD-RULES.md / PROJECT-GOALS.md
└─ AGENTS.md / .gitignore
```

## 本版本的运行方式

```powershell
node --use-system-ca --import tsx src/server/index.ts   # 或双击 start.cmd
node scripts/verify-all.mjs                               # 静默验收 9/9
```

## 版本差异只写在 version.json

| 项 | desktop-amd | laptop-nvidia | universal |
| --- | --- | --- | --- |
| 预算 | 24G/24G | 12G/16G | 自动（按显卡选两套之一） |
| 重引擎 | 2 | 1 | 同所选档案 |
| ComfyUI | 8192 ROCm | 8188 CUDA | 同所选档案 |
| 壁纸 | 开 | 关 | 同所选档案 |
| 默认 TTS | IndexTTS-2 | Kokoro | 同所选档案 |
| 2D 皮套 | DirectML | onnxruntime-gpu + TensorRT | 同所选档案 |

## 同步纪律

三个目录是**同一份代码的三副本**：修 bug/加功能要三处同改（提交信息标 `[all-versions]`），
只改机器差异时只动对应目录的 `version.json`。详见仓库根 `UPLOAD-RULES.md`。
