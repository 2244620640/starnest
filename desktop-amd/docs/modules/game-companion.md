# 游戏陪伴内核（game companion）

> 目标：打游戏时用最小资源提供 **能聊 / 能说 / 能看见并记住**，不抢游戏资源。
> 玩家两种游戏都玩：**竞技**（CS2/Valorant/LOL/DOTA2/Apex/PUBG/OW…）与**单机**（剧情类）。
> ComfyUI 出图等重功能后续再适配，先把小的基础功能做好。

## P1（已完成）

| 能力 | 实现 |
| --- | --- |
| 游戏模式自动识别 | `services/gameMode.ts`：PowerShell 读前台窗口（进程名/标题/是否全屏，5s 缓存）；竞技名单 + 全屏启发式；浏览器/编辑器等黑名单排除 |
| 竞技 / 单机区分 | `COMPETITIVE` 名单 → competitive；其它全屏 → single |
| 手动开关 | `POST /api/game/mode { mode: 'auto' \| 'on' \| 'off' }` |
| 状态查询 | `GET /api/game/status`：是否游戏、类型、前台进程、策略、空闲内存/显存、建议识图间隔 |
| 资源策略 | 游戏时 `ttsEngine=kokoro`、`vision=on-demand`、`maxConcurrentEngines=1`、`wallpaper=false`、`pet=mini` |
| TTS 降载 | `/api/tts/status` 返回 `gameMode` + `preferredEngine='kokoro'` |
| 全局热键 | 桌面壳注册 `Alt+Space` → 唤起桌宠聊天面板（不切游戏窗口） |

### 识图间隔策略

- 竞技类：60 秒一次（保帧率）
- 单机类：20 秒一次（剧情/状态变化多）
- 非游戏：30 秒（空闲仍可学习）

## P1.5（已完成：自动降载）

| 能力 | 实现 |
| --- | --- |
| 轮询游戏状态 | 主进程每 10s 请求 `/api/game/status`（3s 后首次），只在状态变化时动作 |
| 进入游戏自动降载 | 桌宠缩小（竞技 70% / 单机 82%，IPC 'pet:game-mode' + CSS）、**关闭小屋壁纸窗口**、**卸载 IndexTTS**（POST /api/tts/unload） |
| 退出游戏自动恢复 | 桌宠恢复原尺寸；壁纸不自动重开（避免突然挡屏） |
| 托盘入口 | 菜单项显示「游戏模式：未检测到 / 竞技中 / 单机中 / 已强制开启(已关闭)」，点击循环 auto → on → off |
| 日志 | `%APPDATA%\StarNest\logs\main.log`：`游戏模式：进入 single → 降载…` / `游戏模式：退出 → 恢复` |

实测：on → 12s 内出现一次「进入 single → 降载」；off → 12s 内出现一次「退出 → 恢复」。

## P2（已完成：识图闭环 + 记忆沉淀）

| 能力 | 实现 |
| --- | --- |
| 截游戏画面 | Electron `desktopCapturer` 截主屏 → 1280×720 PNG dataURL |
| 两步识图 | 第 1 步 `qwen2.5vl:3b`（Ollama，keep_alive 15s 按需加载）输出结构化 JSON：game/mode/player/enemy/objective/danger；**不描述画面** |
| 出话 | 默认**模板教练**（0 延迟、不幻觉、不念屏）；`STARNEST_GAME_LLM_POLISH=1` 时改用 qwen3:4b 打磨（带严格校验，拒绝复述） |
| 桌宠表现 | 主进程 → `pet:game-say` IPC → PetWindow 气泡 8s + TTS 朗读 |
| 记忆沉淀 | 局势变化且间隔 ≥3 分钟 → `addMemory`（kind=fact，summary「和主人打XX：…」），去重 |
| 频率 | 竞技 60s / 单机 20s（来自 /api/game/status visionIntervalMs） |

### 实测（卡拉彼丘 / 2560×1440）

```
#1 7942ms game=卡拉彼丘 line=「稳住，别急」      ← 首次含模型加载
#2  888ms game=卡拉彼丘 line=「别着急冲，先看信息」 ← 模型驻留后
记忆：和主人打卡拉彼丘：对战（写入 1 条，冷却期内不重复）
Electron 闭环日志：识图出话（7647ms · 未知游戏）：稳住，别急
```

### 已知限制

- 视觉模型对 HUD 小字读取不稳（血量/弹药常为"未知"）→ 后续可裁 HUD 区域 + 放大
- 模板台词偏简单；LLM 打磨需换更听指令的模型（qwen2.5 系）再开
- 识图在竞技模式为 60s 一次，避免抢帧

## P2（下一步：识图记忆）

1. 截图（复用 `POST /api/companion/observe` 能力）→ `qwen2.5vl:3b` 描述
2. 抽取「游戏状态 / 事件 / 偏好」→ 写 `memories`（kind=observation）
3. 频率按游戏模式自适应；视觉模型**按需加载，用完即卸**（`/api/tts/unload` 同类机制）
4. 对话时注入相关记忆（已有）

## P3（之后：剧情朗读 + 主动点评）

- OCR 识别游戏字幕/对话文本 → TTS 朗读（需新增 OCR 能力）
- 主动点评/提示：基于识图 + 记忆，按竞技/单机不同频率
- 资源看门狗：显存/内存阈值触发卸载；空闲 10 分钟释放

## 验收口径

- 游戏中：显存常驻 ≤3GB、峰值 ≤6GB；空闲内存 ≥12GB 底线
- 热键到出声 <2s；识图单次 <3s

## 已知限制

- 前台窗口检测依赖 PowerShell（每次 5s 缓存），非游戏进程可能被全屏启发式误判 → 用黑名单缓解
- `vramFromProbe` 在 AMD 无 rocm-smi 时 free 可能为 null（显示总显存仍可用）

## 气泡送显自检（确保文字真的显示）

- 桌宠收到 `pet:game-say` → `setBubble(文本)` 显示 8 秒 → 回执 `pet:say-ack` 给主进程打日志
- 自检：设 `STARNEST_SAY_TEST="测试文本"`（可选 `STARNEST_SAY_TEST_LOOP=1`），启动 Electron 后日志成对出现：
  ```
  已发送测试气泡：敌人从中路压过来了
  桌宠气泡已显示：敌人从中路压过来了
  ```
- 实测同时看到真实识图台词送显：`桌宠气泡已显示：稳住，别急`

## HUD 文字增强（OCR → 识图提示）

识图前先跑本地 RapidOCR 读整帧文字（CPU 约 1.5s），把 `hudText` 喂给视觉模型，
提示里标注「OCR 读到的画面文字（HUD/字幕，可信）」，减少小字读数幻觉。
