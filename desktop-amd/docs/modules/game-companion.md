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
