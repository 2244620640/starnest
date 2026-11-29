# versions/universal · 全平台整合版

> 一个包同时带「台式 A 卡」与「笔记本 N 卡」两套档案。**只有这个版本允许按显卡自动选档案**。

## 生效方式

```powershell
$env:STARNEST_PLATFORM = 'universal'

# 可选：强制指定用哪套档案（覆盖自动识别）
$env:STARNEST_PROFILE = 'nvidia-laptop'   # 或 'amd-desktop'
```

## 选择规则

| 情况 | 结果 |
| --- | --- |
| 检测到 NVIDIA 独显 | 采用 `nvidia-laptop` 档案（12G/16G/单引擎/cuda/Kokoro/壁纸关） |
| 检测到 AMD 或 Intel 独显 | 采用 `amd-desktop` 档案（24G/24G/双引擎/rocm/IndexTTS/壁纸开） |
| 都探测不到 | 采用 `amd-desktop`（保守大预算，避免 OOM 前就被限制） |
| 显式 `STARNEST_PROFILE` | 用显式值，忽略自动识别 |

接口返回里能看到判定依据：`GET /api/deploy/device` → `source=auto`，`reason` 形如
「整合版：检测到 amd 显卡 → 采用「台式 A 卡端」档案」。

## 打包

整合版把 `versions/` 三份档案都打进包（`electron-builder.yml` 里 `versions → resources/versions`），
所以**同一个包**在 A 卡台式机与 N 卡笔记本上都能跑，各自拿到合适默认值。

## 注意

- 整合版是**唯一**做硬件判定的版本；`amd-desktop` / `nvidia-laptop` 两个单平台版本永远用自己那份档案，
  不会因为换了机器而行为漂移（这是用户明确要求「互不影响」的落地方式）。
- 整合版自动识别只影响**首次默认值**（预算/引擎/壁纸/TTS/端口）；用户已保存的预算不会被覆盖。
- 三个版本的差异只写在各自 `versions/<版本>/profile.json` 与 README；共享业务代码仍在 `src/`。

## 验收

```powershell
& $node scripts/verify-all.mjs
& $node scripts/verify-deploy.mjs
Invoke-RestMethod http://127.0.0.1:57301/api/deploy/device
# 期望：version=universal，source=auto，reason 里写明检测到的显卡厂商与采用的档案
```
