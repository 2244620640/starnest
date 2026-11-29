# 星巢 StarNest · 发布说明（v0.2.0 · 2026-11-24）

> 这是通宵自动迭代后的发布候选版本。所有能力均已在本机真实运行验证，证据见 `progress/` 与各模块文档。

## 一、安装

| 文件 | 说明 |
| --- | --- |
| `dist-desktop/StarNest-Setup-0.2.0.exe` | NSIS 安装版（约 206MB，x64）。静默安装：`StarNest-Setup-0.2.0.exe /S`；默认装到 `%LOCALAPPDATA%\Programs\StarNest` |
| `dist-desktop/StarNest-Portable-0.2.0.exe` | 便携版（约 194MB，免安装） |

安装后三窗口均验证通过：主窗口、透明置顶桌宠、小屋壁纸窗口（`progress/desktop/desktop-{app,pet,house}.png`）。安装版数据在 `%APPDATA%\StarNest\`（日志 `logs/main.log`、`logs/server.log`）。

网页版：在项目根目录运行 `start.cmd`，或
`node --use-system-ca --import tsx src/server/index.ts` → http://127.0.0.1:57301 。

## 二、本版核心能力（均已真实验收）

| 能力 | 状态 | 证据 |
| --- | --- | --- |
| 12 个页面工作台（今日/对话/文档/代码/图像/视频/3D/宿舍/设置/小屋/画廊/桌宠） | ✅ | `node scripts/verify-ui.mjs` 12/12 |
| 多模型统一网关（OpenAI/Anthropic/Gemini/Ollama/演示引擎） | ✅ | 接口 smoke 15/15 |
| **本地大模型 Ollama**（qwen3:8b / qwen3:0.6b，GPU 100%） | ✅ | `progress/local/ollama-chat.png`、`local-engines.png` |
| **ComfyUI 本地工作流出图**（SD1.5 / SDXL Animagine XL 3.1，真实模型） | ✅ | `progress/comfy/real-sdxl-1024.png`、`anime-95-montage.png` |
| **动漫角色插画生成**（832×1216 / 26 步 / 3 候选拼图） | ✅ | `progress/comfy/anime-95-{a,b,c}.png` |
| **引擎工作台 `/engines`** | ✅ 一键启动/停止完整 ComfyUI（GPU 8191，~17–20s）与 Blender GUI；内嵌 ComfyUI 原生界面自定义工作流/调参；12 模板/7 预设管理、denoise、角色复刻/换场景/inpaint、参数速查、日志；GPU 实测 SDXL 1024²/20 步 ≈6s |\n| **角色一致性复刻** | ✅ 官方立绘 + img2img denoise 0.45–0.55 高保真；换背景用「AI 背景 + 立绘合成」脚本；LoRA（GFL2 QBZ95，权重 0.6）可用；素材包 30 张参考 + 17k 字设定 |\n| **角色设定图/三视图** | ✅ 三格参考拼图（`scripts/make-multiview-reference.py`）+ `sdxl-char-sheet`，GPU 16s 可出多视图；单图直接 img2img 无效 |\n| **图像提示词反推** | ✅ 本地 WD14 Tagger（ComfyUI 节点）：`POST /api/media/tag-image`，官方立绘 2s 反推 30 个 tag；图像页「反推提示词」按钮 |\n| **引擎直启入口** | ✅ 首页/3D 页/图像页均有「启动 ComfyUI / Blender / 引擎工作台」按钮；ComfyUI 卡支持「重启引擎」（修复 Errno 22，约 14s） |\n| **Blender 真实 3D 渲染 + GLB 导出**（Blender 4.2.23 EEVEE，1280² 约 14.7s） | ✅ | `progress/pages/studio3d-real.png`、`studio3d-glb.png` |
| **联网创作 Agent**（真实浏览器查 wiki → 立绘参考 → 提示词 → ComfyUI img2img 出图，38s） | ✅ | `progress/agent/agent-real-comfy.png`、`agent-real-sdxl.png` |
| **fish-house 同构小屋**（10 主题、节点图状态机、气泡、画布编辑器、壁纸页） | ✅ | `progress/house/house.png`、`themes-montage.png`、`engine-stats.png` |
| 桌宠 / 宿舍陪伴（换肤、室友互动、回忆、随机事件、穿透模式） | ✅ | `progress/pages/dorm.png`、`progress/pet/petdock.png` |
| 文档 / 代码工作室（多格式导出、多文件 diff、真实写盘、语法高亮） | ✅ | `docs/modules/docs-code.md` |
| 创作画廊（筛选/排序/标签/预览/批量/导出 Markdown） | ✅ | `progress/pages/gallery.png` |
| 桌面安装包（NSIS + portable） | ✅ | 静默安装 + 三窗口截图 |

## 三、验证结果（本次发布最终跑）

```
tsc --noEmit            0 error
vite build              ✓ 878KB JS / 166KB CSS
verify-ui               13/13 页面通过（含引擎工作台）
smoke                   15/15 接口通过
smoke-house             10/10 小屋通过
smoke-agent --no-network 32/32 Agent 通过
安装包                    205.8MB，实装三窗口截图通过
```

## 四、真实引擎的启动方式（本机）

| 引擎 | 启动 | 端口 | 备注 |
| --- | --- | --- | --- |
| Ollama | 安装器启动项已创建；或 `%LOCALAPPDATA%\Programs\Ollama\ollama app.exe` | 11434 | 模型 `qwen3:8b`、`qwen3:0.6b` 已就绪；GPU 100% |
| ComfyUI（CPU 验证版） | `G:\ComfyUI-CPU\venv\Scripts\python.exe main.py --cpu --listen 127.0.0.1 --port 8190 --use-pytorch-cross-attention --fp16-unet --fp16-text-enc --fp32-vae` | 8190 | 模型 `animagine-xl-3.1.safetensors`；出图 832×1216/26 步约 13 分钟；CPU 版，AMD GPU 需 ROCm/ZLUDA |
| Blender | `G:\Blender\blender-4.2.23-windows-x64\blender.exe`（已在设置页配置 `blenderPath`） | — | EEVEE 真实渲染可用 |
| 星巢后端 | `start.cmd` 或 `node --use-system-ca --import tsx src/server/index.ts` | 57301 | 默认 ComfyUI 指向 8188；用 CPU 版时在设置页把 ComfyUI Base URL 改成 `http://127.0.0.1:8190` |

## 五、已知限制

1. 安装包**未签名**，SmartScreen 会提示「未知发布者」。
2. ComfyUI 在 **CPU** 上出图是分钟级（512² 快稿约 1 分钟，832×1216/26 步约 13 分钟）；AMD R9700 的 GPU 推理需 ZLUDA 或 ROCm PyTorch，尚未打通。
3. SDXL 文生图对具体角色只能生成「风格化近似」；要角色一致性请用 **img2img（参考图=wiki 立绘）** 或给模型挂 LoRA。
4. Agent 单次管线默认硬超时 120s（可用环境变量 `AGENT_TOTAL_TIMEOUT_MS` 放宽，30s–30min）；CPU SDXL 高步数建议走媒体 API（`params.timeoutSec` 最长 3600s）。
5. 「保存此刻」真实截图需 html2canvas（未引入新依赖，当前走文字降级）。
6. 视觉 QA 剩余均为 P3 观察（桌宠默认遮挡、厂商行密度等），不影响功能。

## 六、验收签名

- docs-code-chat-gallery 组：**发布就绪**（P1=0 / P2=0，2026-11-24 10:36）
- media 组：全部 QA 项闭环（M22–M29），发布就绪
- 3D/house 组：无 P1/P2，收口
- life 组：**发布就绪**（P1=0 / P2=0，2026-11-24 10:47）

详细交接与下一步见 `docs/HANDOVER.md`；模块细节见 `docs/modules/*.md`；全部验收截图见 `progress/README.md`。

## 七、最终真机验收日志（2026-11-24 10:4x–10:5x）

| 验收 | 命令/方式 | 结果 |
| --- | --- | --- |
| 全量 Agent 冒烟（含真实网络） | `node scripts/smoke-agent.mjs` | **33/33 通过**（真实 bing + 萌娘百科参考图/批量/缓存/持久化/取消/安全/真实 ComfyUI mock） |
| 真实 ComfyUI 协议 | `node scripts/smoke-comfy-real.mjs --reuse --base http://127.0.0.1:8190` | **10/10 通过**（system_stats / object_info 1085 节点 / upload / ws / node_errors / history / view / queue / **LoadImage→SaveImage 真实回环** / interrupt） |
| 安装版冷启动（真实用户路径） | 启动 `StarNest.exe`（无截图模式） | 进程存活、后端随机端口就绪、`/api/health` = true |
| 安装版三窗口 | `STARNEST_SHOT` 模式 | 主窗口 / 桌宠 / 小屋壁纸截图均生成（`progress/desktop/`） |

> 复现提示：`smoke-agent` 会自动清理临时目录；`smoke-comfy-real --reuse` 需要本机 8190 有运行中的 ComfyUI（或用默认参数自动启停）。