# 星巢 StarNest · 文档索引

> 接手者先读：`AGENTS.md` → `docs/HANDOVER.md` → 本页。所有文档都在 `docs/` 下，进度图在 `progress/`。

## 1. 总览与交接

| 文档 | 内容 |
| --- | --- |
| [PROJECT_LAYOUT.md](PROJECT_LAYOUT.md) | 目录结构、数据流、命名约定 |
| [HANDOVER.md](HANDOVER.md) | 当前状态板、下一步、已知风险（每轮必须更新） |
| [RELEASE.md](RELEASE.md) | 功能清单与发布说明 |
| [ACCEPTANCE.md](ACCEPTANCE.md) | **人工验收步骤（本轮功能逐项 checklist）** |\n| [LOCAL-MODELS-SETUP.md](LOCAL-MODELS-SETUP.md) | **本机 Qwen3.8-27B / Swift-1.5 接入与安全操作指南** |
| [../AGENTS.md](../AGENTS.md) | 协作规范、写作用域、验证清单、编码注意 |

## 2. 模块文档（docs/modules/）

| 模块 | 文档 |
| --- | --- |
| 对话 / 核心壳 | `HANDOVER.md` §核心 |
| 文档 + 代码工作室 | [modules/docs-code.md](modules/docs-code.md) |
| 图像 / 视频 / ComfyUI | [modules/media.md](modules/media.md)、[modules/comfyui.md](modules/comfyui.md) |
| 3D 建模（Blender） | [modules/studio3d.md](modules/studio3d.md) |
| 宿舍 / 桌宠 | [modules/companion.md](modules/companion.md)、[modules/house.md](modules/house.md)、[modules/house-ui.md](modules/house-ui.md) |
| 设置中心 | [modules/settings.md](modules/settings.md) |
| 联网创作 Agent | [modules/agent.md](modules/agent.md)、[modules/agent-ui.md](modules/agent-ui.md) |
| 语音模型选型 | [research/tts-models-2026-11.md](research/tts-models-2026-11.md) |
| 语音合成 | [modules/tts.md](modules/tts.md) |\n| 部署与预算 | [modules/deploy.md](modules/deploy.md) |\n| 本地引擎工作台 | [modules/engines.md](modules/engines.md)、[modules/engines-ui.md](modules/engines-ui.md) |
| 本地大模型后端（Qwen/Swift） | [modules/remote-models.md](modules/remote-models.md) |
| 提示词润色 / 反推 | [modules/prompt-enhance.md](modules/prompt-enhance.md) |
| AMD GPU（ROCm） | [modules/amd-gpu.md](modules/amd-gpu.md) |
| 本地模型（Ollama 等） | [modules/local-models.md](modules/local-models.md) |
| 视觉验收 | [modules/qa-visual.md](modules/qa-visual.md) |

## 2.1 调研报告（docs/research/）\n\n| 报告 | 内容 |\n| --- | --- |\n| [research/README.md](research/README.md) | 调研索引与结论摘要 |\n| [research/comfy-workflows-2026-11-24.md](research/comfy-workflows-2026-11-24.md) | ComfyUI 生图/视频工作流 14 候选（A3/B5/C6）与接入评估 |\n\n## 2.2 实机报告（docs/reports/）

| 报告 | 内容 |
| --- | --- |
| [reports/laptop-5080-portability-2026-11-28.md](reports/laptop-5080-portability-2026-11-28.md) | **RTX 5080 笔记本（N 卡/CUDA）实装记录**：§1–8 照做清单，§9 本机实测（环境清单 / 数字 / 踩坑 / 未跑项） |
| [reports/comfyui-perf-2026-11-26.md](reports/comfyui-perf-2026-11-26.md) | ComfyUI 真机性能（R9700 ROCm 与 CPU 对照） |

## 3. 一键验收与关键脚本

```powershell
# 全量验收（8 步：tsc → build → 13 页 UI → smoke → house → prompt → Qwen provider → Swift provider）
node scripts/verify-all.mjs

# 追加 Agent 离线夹具（不联网）
node scripts/verify-all.mjs --agent

# 打包（会先跑全量验收，全绿才继续）
node scripts/build-desktop.mjs --web --verify
node node_modules/electron-builder/cli.js --win --config apps/desktop/electron-builder.yml
```

| 脚本 | 用途 |
| --- | --- |
| `scripts/verify-all.mjs` | 一键全量验收（含 `--agent` / `--skip=xxx`） |
| `scripts/smoke-local-provider.mjs` | mock 8000/8080 验证本地模型 provider 自动同步 + 润色走本地端点（`--port 8080 --id swift15` 验 Swift） |
| `scripts/capture-screenshots.mjs` | 各页面截图到 `progress/pages/`（`--only=engines`） |
| `scripts/build-desktop.mjs` | 桌面版资源准备（`--verify` 打包前验收） |
| `scripts/smoke*.mjs` | 接口 / 小屋 / Agent / 提示词等分项冒烟 |
| `scripts/make-multiview-reference.py` | 角色立绘 → 三格参考拼图（配合三视图模板） |
| `scripts/install-comfy-wd14.ps1` | 给 ComfyUI 安装 WD14 Tagger（反推提示词） |
| `scripts/character-scene-composite.py` | 官方立绘 + AI 背景合成（换场景保角色） |

## 4. 进度图库

`progress/README.md` 是索引；主要分类：

- `progress/pages/` — 13 个页面截图 + 引擎/Agent 弹窗
- `progress/comfy/` — ComfyUI 模板/复刻/三视图/四视图证据
- `progress/agent/` — Agent 真实运行、素材包
- `progress/house/`、`progress/local/`、`progress/desktop/`、`progress/qa/`

## 5. 运行与数据

- 后端：`node --use-system-ca --import tsx src/server/index.ts`（`127.0.0.1:57301`）
- 开发：`node --import tsx scripts/dev.mjs`（后端 + Vite 5173）
- 数据：`data/`（SQLite/上传/生成物/工作流）、`workspace/`（代码沙箱）
- 资源互斥：ComfyUI GPU、Qwen3.8-27B、Swift-1.5 三者同一时间只能保留一个，详见 LOCAL-MODELS-SETUP.md
