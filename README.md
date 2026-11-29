# 星巢 StarNest

> 完全本地运行的私人 AI 工作台：对话 / 文档 / 代码 / 图像 / 视频 / 3D / 桌宠 / 宿舍陪伴，
> 支持本地模型（Ollama / vLLM / Swift）与厂商 API，自带语音闭环、长期记忆、2D 皮套与 3D 打印链路。

> 💡 本地开发只需自己那台机器的版本：`git sparse-checkout set desktop-amd`（其余版本仍在仓库里，见 `UPLOAD-RULES.md` §9）。

## 仓库怎么读（三个版本，互不影响）

| 目录 | 适用 | 默认策略 |
| --- | --- | --- |
| **[`desktop-amd/`](desktop-amd/)** | 台式电脑 + AMD 显卡（ROCm） | 24G/24G、双引擎、壁纸开、IndexTTS-2 |
| **[`laptop-nvidia/`](laptop-nvidia/)** | 笔记本电脑 + NVIDIA（RTX 5080 / cu128） | 12G/16G、单引擎、壁纸关、Kokoro |
| **[`universal/`](universal/)** | 一个包两处都能跑 | 按显卡自动选档案（`STARNEST_PROFILE` 可强制） |

**每份都是完整独立项目**（各自有 `src/`、`apps/`、`scripts/`、`assets/`、`docs/`、`version.json`）：
改一个版本不会影响另外两个。选好机器对应的目录，`cd` 进去按该目录的 `README.md` 跑即可。

```powershell
cd desktop-amd      # 或 laptop-nvidia / universal
node --use-system-ca --import tsx src/server/index.ts    # → http://127.0.0.1:57301
```

## 三个根文件的作用

| 文件 | 作用 |
| --- | --- |
| `README.md`（本文件） | 项目说明 + 三个版本怎么选 |
| [`UPLOAD-RULES.md`](UPLOAD-RULES.md) | **仓库上传规则**：目录边界、禁传清单、提交规范、门禁、重置与回滚 |
| [`PROJECT-GOALS.md`](PROJECT-GOALS.md) | **项目目标**：已完成 / 进行中 / 下一步 |

> 另有 `AGENTS.md`（给接手 AI/开发者的协作规则）与 `.gitignore`（本地忽略），属于基础设施文件。

## 版本之间怎么同步

三个版本是**同一份代码的三个副本**。改动分两类：

1. **只影响某台机器**（预算/端口/GPU 运行时/默认值）→ 只改对应目录的 `version.json` 与该目录文档；
2. **功能/修 bug**（共享逻辑）→ 需要**同时应用到三个目录**（或先改一个，再把改动复制到另两个），
   并在提交信息里标 `[all-versions]`。详见 `UPLOAD-RULES.md`。

## 快速验收（静默）

```powershell
cd desktop-amd
node scripts/verify-all.mjs        # 9/9，不出声不弹窗
node scripts/verify-deploy.mjs     # 24/24
```

## 许可与数据

- 代码：见各目录 `LICENSE`（若有）/ 仓库说明；第三方素材许可见各版本 `docs/`
- 数据全部本地：`data/`（数据库/媒体/模型/venv），**不入库**
- 内置示例皮套：`assets/avatars/demo-avatar.glb`，**CC0**（星巢自己生成）

<!-- repo-index: README | 2026-11-30 01:35 -->
