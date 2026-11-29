# 全平台整合版（universal）

> 🌐 **一个副本同时适配台式 A 卡与笔记本 N 卡**：`version.json` 里带两套档案，
> 启动时按**显卡厂商**自动选（NVIDIA → 笔记本档案；其它 → 台式档案），也可用环境变量强制。

## 一键跑起来

```powershell
cd universal
node --use-system-ca --import tsx src/server/index.ts

# 强制指定档案（可选）
$env:STARNEST_PROFILE = 'nvidia-laptop'   # 或 'amd-desktop'
```

## 选择规则（`version.json`）

| 情况 | 采用档案 |
| --- | --- |
| 检测到 NVIDIA 独显 | `nvidia-laptop`：12G/16G、单引擎、CUDA、Kokoro、壁纸关 |
| AMD / Intel / 未知 | `amd-desktop`：24G/24G、双引擎、ROCm、IndexTTS-2、壁纸开 |
| 显式 `STARNEST_PROFILE` | 用显式值（覆盖自动识别） |

判定依据可从接口看到：`GET /api/deploy/device` → `source=auto`，`reason` 写明检测到的显卡与采用的档案。

## 与两个单平台版本的区别

| | desktop-amd / laptop-nvidia | universal |
| --- | --- | --- |
| 档案 | 只读自己那份，**不做硬件判定** | **允许**按显卡自动选 |
| 用途 | 固定机器（不会因换显卡而行为漂移） | 一个包两处都能跑 |

## 验收

```powershell
node scripts/verify-all.mjs
Invoke-RestMethod http://127.0.0.1:57301/api/deploy/device   # 看 source/reason
```

<!-- repo-index: universal | 2026-11-30 01:35 -->
