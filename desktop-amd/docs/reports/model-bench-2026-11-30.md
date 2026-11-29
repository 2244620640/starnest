# 本地模型响应速度实测 · 视觉 vs 文本（2026-11-30）

> 环境：Windows + **AMD Radeon AI PRO R9700（31.9GB 显存）** + 30.79GB 物理内存，Ollama 0.40.18。
> 协议：Node 直连 `POST /api/chat`（`stream:true`，测首个 token 时间 TTFT）；**同一时间只加载一个模型**；
> 每个模型测 2 次（第 1 次强制卸载后冷启动、第 2 次热态），测完立即 `keep_alive:0` 并用 `/api/ps` 确认卸载；
> **每次调用前后记录 `Win32_OperatingSystem.FreePhysicalMemory`**。

> ⚠️ 实测时用户正在打《卡拉彼丘》（竞技全屏），空闲物理内存只有 **4.89–7.48GB**，达不到常规 ≥12GB 硬门槛。按负责人决策降级为「**≥6GB 才加载模型、<4GB 立即卸载停止**」，并加游戏感知保护（游戏 active 时文本档最多等 60s、视觉档最多等 30min；视觉档实测等到了游戏退出）。

## 一、结论速览

| 类别 | 最快模型 | 体积 | 冷启动 TTFT（含加载） | 热态 TTFT | 热态整句 |
| --- | --- | --- | --- | --- | --- |
| 文本 | qwen2.5:1.5b-instruct ⭐ | 0.92GB | 2614 ms | 20 ms | 89 ms |
| 文本 | gemma3:1b | 0.75GB | 2320 ms | 40 ms | 109 ms |
| 视觉 | qwen3-vl:2b-instruct ⭐ | 1.8GB | 3717 ms | 134 ms | 429 ms |

**一句话结论（对选型）：** 视觉最快：qwen3-vl:2b-instruct（热态 TTFT 134 ms，冷启动 3717 ms；视觉档仅实测 1 个模型）；文本最快：qwen2.5:1.5b-instruct（热态 TTFT 20 ms，冷启动 2614 ms）。

## 二、模型与测试方法

| 模型 | 体积 | 来源 | 用途 |
| --- | --- | --- | --- |
| qwen2.5:1.5b-instruct | 0.92GB | 本机既有 | 文本陪伴 |
| gemma3:1b | 0.75GB | 本次新拉取（≤2.5GB 候选） | 文本陪伴 |
| qwen3-vl:2b-instruct | 1.8GB | 本次新拉取候选（1.9GB，-instruct 非 thinking） | 视觉识图 |

固定 prompt（原样）：

```text
system: 你是游戏陪玩，说话简短口语化，≤20字，不复述问题
user:   我在打FPS，刚开局，说说现在该干嘛
vision: 只输出 JSON，不描述画面：{"game":"","mode":"","player":"","enemy":"","objective":"","danger":0}
```

- 视觉输入：`G:\GPT_prj\ai\.tmp\game-shot2.png`（1280×720，卡拉彼丘实战画面，1.65MB），base64 内联；
- 特别说明：本机既有的 `qwen2.5vl:3b`（2.98GB）按负责人决策**未纳入本轮视觉对比**，视觉档只跑轻量候选 `qwen3-vl:2b-instruct`；
- 采样参数：文本 `temperature 0.6 / num_predict 128`，视觉 `temperature 0.2 / num_predict 96`；
- TTFT = 收到第一个非空 content 分片的时间；冷启动含 Ollama 权重加载（`load_duration`）。

## 三、文本档结果

| 模型 | 体积 | 冷 TTFT | 冷总耗时 | 冷 load | 热 TTFT | 热总耗时 | 热态 tok/s | 输出样例（冷 / 热） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| qwen2.5:1.5b-instruct | 0.92GB | 2614 ms | 2692 ms | 2543 ms | 20 ms | 89 ms | 144.9 | 先瞄准，然后开枪。 / 开始瞄准，调整视角，准备射击。 |
| gemma3:1b | 0.75GB | 2320 ms | 2379 ms | 2239 ms | 40 ms | 109 ms | 173.9 | 稳住，先观察，寻找合适位置！ / 赶紧冲刺，稳住，别掉队！ |

## 四、视觉档结果

| 模型 | 体积 | 冷 TTFT | 冷总耗时 | 冷 load | 热 TTFT | 热总耗时 | 热态 tok/s | JSON 有效 | 游戏名字段 | 输出样例（冷） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| qwen3-vl:2b-instruct | 1.8GB | 3717 ms | 4025 ms | 2706 ms | 134 ms | 429 ms | 183.1 | ✅ | PVP ⚠️ 未识别出游戏名 | { "game": "PVP", "mode": "Normal No More", "player": "Yuki", "enemy": "04", "objective": "目标7回合", "danger": 0 } |

视觉输出样例（冷启动，模型原样输出，已去掉 markdown 代码围栏）：

```json
{
    "game": "PVP",
    "mode": "Normal No More",
    "player": "Yuki",
    "enemy": "04",
    "objective": "目标7回合",
    "danger": 0
}
```

- JSON 有效性：**✅ 合法**，字段填充 **5/5**，`danger` 为数值 ✅（本次 0）；
- 游戏名识别：game 字段返回 `PVP` —— **结构有效但语义不准**（只给出 "PVP"，没认出《卡拉彼丘》）。若产品要求"含游戏名"，建议 game 字段给已知清单做二次校验/纠正。
- 图像理解成本：单帧 1280×720 编码为 **1109 个 prompt token**（冷启动 prompt_eval 910ms）；热态 TTFT 134ms 主要耗在图像编码，比文本热态 TTFT 高一个数量级，符合视觉模型特性。

## 五、资源观察（诚实记录）

- 全程空闲物理内存区间：**4.89–7.48GB**（常规要求 ≥12GB，未达成）；
- **偏差 1**：预热阶段 `qwen2.5:1.5b-instruct` 已被 StarNest 启动时的 `preloadFastModel()`（keep_alive 30m）驻留，首次测量不是真冷启动，发现后强制卸载重测；
- **偏差 2**：gemma3:1b 两次运行期间空闲内存一度跌到 **4.89–4.92GB**（当时文本档保护线 <5GB，脚本尚未加运行中判据；模型已立即卸载，内存回到 5.95GB，之后补了运行中判据，最终保护线按负责人指示降为 <4GB）；
- 每次测后 `/api/ps` 均为空，确认无多模型同时驻留；
- 游戏状态：文本档全程 `active=true / competitive / 全屏`；视觉档等待中游戏退出（`active=false`），空闲内存回到 **7.44GB** 后才开跑，测完立即卸载、内存回到 7.25GB。

## 六、选型建议

- **文本陪伴**：推荐 `qwen2.5:1.5b-instruct` —— 热态 TTFT 20 ms、整句 89 ms，冷启动约 2.6s（一次性权重加载）。适合常驻（keep_alive 30m）做游戏陪玩快线；冷启动成本只付一次。
- 对比 `gemma3:1b`：冷启动 2320 ms（加载 2239 ms，比 qwen2.5:1.5b-instruct 快约 12%），但热态 TTFT 40 ms、整句 109 ms，常驻时不如前者。
- **视觉识图**：`qwen3-vl:2b-instruct` 冷启动 3717 ms（其中权重加载 2706 ms、单帧编码 910 ms），热态 TTFT 134 ms、整句 429 ms；JSON 结构 5/5 字段有效，但 game 字段只给出 "PVP"，**游戏名识别不准**。作为 60s 一次的游戏识图够用，若要做"游戏名"展示需后处理。
- 测速脚本：`G:\GPT_prj\ai\.tmp\bench\bench.mjs`（可复用，环境变量控制内存门槛）；原始数据：`G:\GPT_prj\ai\.tmp\bench-results.json`。

<!-- bench-runner | 2026-11-29T21:09:23.065Z -->