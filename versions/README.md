# 三个版本（主目录结构）

> 最后更新：2026-11-29 ｜ 结构 v4：主目录按**三个版本**组织，互不影响。

```
versions/
├─ amd-desktop/      台式的 A 卡端（台式机 + AMD / ROCm）     ← 本仓库当前生效
├─ nvidia-laptop/    笔记本的 N 卡端（笔记本 + RTX 5080 / cu128 + TensorRT）
└─ universal/        全平台的整合版（一个包同时带两套档案，按显卡自动选）
```

## 怎么选

| 你要 | 用哪个目录 | 启动方式 |
| --- | --- | --- |
| 这台台式机（A 卡） | `versions/amd-desktop` | 默认（`STARNEST_PLATFORM` 不设即为 `amd-desktop`） |
| 5080 笔记本 | `versions/nvidia-laptop` | `set STARNEST_PLATFORM=nvidia-laptop` 或该仓库的默认值 |
| 一个包两处都能跑 | `versions/universal` | `set STARNEST_PLATFORM=universal`（再用 `STARNEST_PROFILE` 可强制指定档案） |

## 生效规则

- **单平台版本**（amd-desktop / nvidia-laptop）：只读自己那份 `profile.json`，**不做硬件判定、不在 UI 切换** —— 保证两个版本互不影响。
- **整合版**（universal）：允许按显卡厂商自动选档案；若显式设置 `STARNEST_PROFILE=amd-desktop|nvidia-laptop` 则以显式值为准。
- 共享核心仍是 `src/`（只读引用）；平台差异只写在各自 `versions/<版本>/profile.json` 与 README 里。

## 每个版本目录里有什么

| 文件 | 作用 |
| --- | --- |
| `profile.json` | 该版本的预算（显存/内存/并发引擎）、ComfyUI 端口/后端、UI 默认（桌宠/壁纸）、默认 TTS、运行时说明 |
| `README.md` | 该版本的专属说明与验收步骤（安装差异、GPU 运行时、注意事项） |

## 打包

| 目标 | 命令 | 带哪些档案 |
| --- | --- | --- |
| 台式 A 卡端 | `pnpm desktop:dist`（默认） | `versions/amd-desktop` |
| 笔记本 N 卡端 | `set STARNEST_PLATFORM=nvidia-laptop` 后再打包 | `versions/nvidia-laptop` |
| 整合版 | `set STARNEST_PLATFORM=universal` 后再打包 | `versions/` 全部三份 |

## 边界（重要）

- 改 `versions/amd-desktop/**` 不会影响 `versions/nvidia-laptop/**`，反之亦然；
- 改 `src/**` 会同时影响所有版本（共享核心）——所以改共享代码前先想清楚是不是平台差异，是的话就写进对应版本目录；
- 两个单平台版本的差异**只允许**出现在各自目录（配置、脚本、README），不要塞进 `src/`。
