# 部署与预算（deploy 模块）

> 负责人：核心壳 ｜ 最后更新：2026-11-28
> 写作用域：`src/server/services/deploy.ts`、`src/server/routes/deploy.ts`、`src/web/pages/Deploy.tsx`、`src/web/styles/deploy.css`、`src/server/silentChild.ts`

## 0. 一句话

先给星巢划一条资源线（例：**最多 12GB 显存 / 16GB 内存**），再从「可部署清单」里挑要装的模型 / 工作流 / 语音件，
系统算出这套方案总占用、是否超线、需要下载多少，并能直接后台下载。

## 1. 设计原则

1. **只用真实地址**：所有下载 URL 指向 hf-mirror / GitHub Releases，`sizeMb` 来自官方文件清单，不编造。
2. **每个条目带许可证**：非商用许可（如 4x-UltraSharp 的 CC BY-NC-SA 4.0）在界面上明确标注。
3. **不伪造进度**：进度按**落盘文件真实大小**轮询（aria2c 优先，缺失回退 fetch 流），多文件累加。
4. **预算可执行**：方案由「优先级 + 依赖 + 预算上限」贪心选出，超线的件直接标 `blocked` 并给中文原因。

## 2. 数据

| 位置 | 内容 |
| --- | --- |
| `kv['deploy.budget']` | `{ vramGb, ramGb, profile, concurrentEngines, updatedAt }` |
| 内存态 `JOBS` | 下载任务（`DeployJob`），进程重启后丢失（已完成的落盘不受影响） |
| 磁盘 | 模型落 `models/<kind>/...`，根目录 = ComfyUI 的 `models`（`G:\ComfyUI-ROCm\ComfyUI\models`） |

## 3. 硬件探测

| 项 | 来源 | 拿不到时 |
| --- | --- | --- |
| 显存总量 / 空闲 / 显卡名 | ComfyUI `/system_stats`（依次试 配置端口、8192、8191、8188） | `null` + 提示「启动 GPU 版 ComfyUI 后重新探测」 |
| 内存 | `os.totalmem/freemem` | 一定有 |
| 数据盘剩余 | `fs.statfsSync`（往上找已存在目录） | `null` |
| 下载器 | 探测 `aria2c.exe`（环境变量 / WinGet Links / PATH） | 回退内置 fetch |
| 模型目录 | `getEngineConfig().comfyDir + /models`，否则 `G:\ComfyUI-ROCm\ComfyUI\models` | — |

**建议预算**：`vramGb = max(4, floor(总显存 × 0.75))`（留 25% 给系统与桌面），`ramGb = max(8, floor(总内存 × 0.55))`，
显存 ≥24GB 时允许 `concurrentEngines = 2`。

实测（R9700 31.9GB）：建议 23GB；本机当前保存 12GB。

## 4. API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/deploy/state` | 硬件 + 预算 + 13 项清单 + 方案 + 任务 |
| POST | `/api/deploy/detect` | 重新探测硬件，返回建议预算与中文理由 |
| PUT | `/api/deploy/budget` | 保存预算（2–512GB），返回新方案 |
| POST | `/api/deploy/plan` | **只预览**不落库（滑杆实时用） |
| POST | `/api/deploy/download` | `{id}` 开始下载 |
| GET | `/api/deploy/jobs` | 任务列表 |
| POST | `/api/deploy/jobs/:id/cancel` | 取消（aria2c 杀子进程） |
| DELETE | `/api/deploy/jobs` | 清理已结束任务 |

错误：参数错 400；内置项/未知项 400；目录不存在 404。

## 5. 清单（13 项，2026-11-28）

| kind | 条目 | 显存 | 体积 | 许可证 |
| --- | --- | --- | --- | --- |
| workflow | SDXL 基础包（内置） | 0 | — | 随星巢 |
| workflow | 角色一致性包（内置） | 0 | — | 随星巢 |
| checkpoint | Animagine XL 3.1 | 8 | 6.6GB | CreativeML Open RAIL++-M |
| upscale | 4x-UltraSharp | 2 | 64MB | **CC BY-NC-SA 4.0（禁商用）** |
| asr | Whisper.cpp base（ggml） | 0 | 142MB | MIT |
| asr | WD14 Tagger | 1 | 311MB | 以仓库为准 |
| tts | **Kokoro TTS v1.0** | 1 | 356MB | Apache-2.0 / MIT |
| controlnet | ControlNet Union SDXL | 4 | 2.4GB | Apache-2.0 |
| lora | charturn 多视图 | 1 | 435MB | 以模型卡为准 |
| lora | GirlsFrontline2 SDXL | 1 | 218MB | Apache-2.0 |
| video | Wan2.2 TI2V-5B（三件套） | 16 | 17GB | Apache-2.0 |
| workflow | ControlNet 工作流包（内置，需 CN 模型） | 0 | — | 随星巢 |
| workflow | 视频工作流包（内置，需 Wan2.2） | 0 | — | 随星巢 |

## 6. 方案算法

```
按 priority 升序（内置包 5–6 → 反推/语音 25–30 → 底模 10 → CN/LoRA 40–55 → 视频 80）
对每项：跳过 blocked；检查 requires 是否已装/已选；
        累加后若 vram > vramGb 或 ram > ramGb 则跳过；
        工作流包（vram=0）总是带上
```

实测：**8GB → 6 项 / 12GB → 9 项 / 24GB → 12 项**（8G 会排除 ControlNet 与视频）。

## 7. 下载

- **aria2c**：`-x 8 -s 8 -k 1M --check-certificate=false`，`windowsHide: true`（不弹终端）
- 回退：`fetch` → `fs.createWriteStream`
- 进度：每 500ms 读落盘大小；`downloadedMb` 为**跨文件累计**，`progress` 按 `job.sizeMb` 算
- 实测（Kokoro 356MB）：**19.8MB/s**，两文件（310.5MB + 26.9MB）落盘正确，装完后 `installedDetail = "310MB + 27MB"`

## 8. 前端（#/deploy）

「系统」组侧栏入口。分五块：本机硬件 → 资源预算（双滑杆 + 快捷档 8/12/24G + 并发引擎数）→ 当前方案（进度条/占用/待下载/建议）
→ 下载任务（实时进度 + 取消）→ 清单（按 kind 分组，显示显存/内存/体积/许可/状态，未装可一键下载）。

CDP 实测：初始 12G→9 项；点「轻量 8G」→6 项；点「满载 24G」→12 项；保存后持久化回 12G→9 项；900px 无横向溢出。

## 9. 静默子进程（silentChild.ts）

用户要求：**只露出主程序，所有子进程不弹终端**。

- 新增 `src/server/silentChild.ts`：启动最早给 `node:child_process` 打补丁，`spawn/exec/execFile/fork/spawnSync/execSync/execFileSync`
  在未显式传 `windowsHide` 时补 `true`，并用 `syncBuiltinESMExports()` 同步到 ESM 具名导入。
- **真凶**：`detached: true` 在 Windows 上会让 `CREATE_NO_WINDOW` 被忽略（MSDN 明确），子进程获得自己的控制台窗口。
  已把 `engines/comfy.ts`、`engines/blender.ts` 的 `detached` 改为 `false`（父进程退出不会带走子进程，行为不变）。
- Electron 主进程 3 处 `execFile('taskkill', ...)` 补 `windowsHide: true`。
- 实测：停掉全部 ComfyUI（控制台窗口 1 → 0），启动 ComfyUI 后 **CONSOLE_COUNT=0**，连测两次仍为 0，`/system_stats` 正常。

## 10. 已知限制 / 下一步

1. 下载任务只在内存，后端重启后任务列表清空（文件已落盘不受影响）；要持久化需加表。
2. 只校验「文件存在且 >1KB」，没有做 SHA256 校验（不同版本同名会误判已装）。
3. 预算只是**规划**，不强制约束运行时：真正互斥仍靠引擎工作台的显存守卫；后续可让 ComfyUI 启动参数读预算（如自动决定 `--fp16-vae`/分辨率上限）。
4. 清单是代码内置常量，新增模型要改 `deploy.ts` 的 `CATALOG`。

## 11. 自由组合方案（R1–R3 新增）

### 11.1 数据与状态

| 位置 | 内容 |
| --- | --- |
| `kv['deploy.scheme']` | `{ selectedIds, name, updatedAt }`：用户自选（空数组等价于没有） |
| `DeployItem` | 新增 `role`（image/video/tts/asr/agent/workflow/tool，未填按 kind 推导）、`conflicts`（互斥 id） |
| `DeployPlan` | 新增 `mode`（auto/scheme）、`autoAddedIds`、`errors`（硬错误）、`warnings`（软提醒） |

### 11.2 解析规则（`resolveScheme`）

1. 过滤未知 id（回 `unknownIds`）；
2. **依赖闭包**：缺依赖自动补入并记 `autoAddedIds`；依赖本身被阻塞（超预算/磁盘不足）则报硬错误；
3. **互斥**：`conflicts` 命中也报硬错误；
4. 汇总显存/内存/待下载体积 → 超预算/磁盘不足报硬错误；
5. 软提醒：>85% 预算、并发引擎为 1 但同时选了图像与语音、预算 > 物理显存。

### 11.3 推荐算法（`buildPlan`，`mode=auto`）

按 priority 升序，**把依赖闭包当整体算账**：候选项 + 缺失依赖一起算显存/内存/体积，装得下才一起收；
依赖被阻塞则整组跳过。这样推荐方案永远自洽（实测 12GB→7 项/12GB、24GB→9 项/19GB，errors 均为 0）。

### 11.4 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/deploy/scheme/preview` | `{selectedIds, vramGb?, ramGb?, concurrentEngines?}` → plan（不落库） |
| PUT | `/api/deploy/scheme` | `{selectedIds, name?}` 保存 |
| POST | `/api/deploy/scheme/auto` | 采用系统推荐为方案 |
| DELETE | `/api/deploy/scheme` | 清除自选，回到推荐 |

### 11.5 UI（`#/deploy`）

清单每行有勾选框（自由组合）；勾选 220ms 防抖实时预览；方案卡显示模式、错误（红）/提醒（黄）、
`已选/自动补齐`，以及「一键推荐 / 保存方案 / 清除自选」；清单项显示 `自动补齐依赖` 徽标与 `角色`。

## 12. 下载队列与健壮性（R4）

| 能力 | 说明 | 环境变量 |
| --- | --- | --- |
| 队列 + 并发 | 任务先进 `queued`，有空位才 `running`；默认并发 2 | `STARNEST_DOWNLOAD_CONCURRENCY`（1–8） |
| 断点续传 | aria2c `-c`；fetch 回退用 `Range: bytes=<已有>-` | — |
| 重试 + 镜像回退 | 显式 `file.mirrors` 优先，再自动 `hf-mirror ⇄ huggingface`；单 URL 默认 3 次、递增退避 | `STARNEST_DOWNLOAD_RETRIES`（1–6） |
| 磁盘预检 | 开下前算缺口，要求剩余 ≥ 缺口×1.05+512MB，否则 400 中文原因且不建任务 | `STARNEST_DISK_FREE_OVERRIDE_GB`（QA 注入） |
| 体积校验 | 实际 < 声明×0.97 判为不完整，报「请重试（会断点续传）」 | — |
| 持久化 | 表 `deploy_jobs`；状态变化即写、运行中每 2s 写进度；启动读回最近 40 条 | — |
| 启动自愈 | 中断任务按磁盘真实体积重算：已完整→`done`；否则 `failed` + 真实百分比 + 续传提示 | — |
| 队列状态 | `GET /api/deploy/jobs` 返回 `{ jobs, queue: {active, queued, concurrency} }` | — |

实测（本机）：并发 1 时第二个任务 `queued`；取消运行任务后排队任务自动拉起；141MB/142MB 半成品再点下载毫秒级完成；
截断到 124.4MB/311MB 后补齐成功；注入剩余 0.5GB 时下载被 400 拒绝且不建任务；强杀后端后中断任务正确自愈为 40%。

## 13. 可部署清单数据源（R5）

清单不再写死在代码里：默认从 **`assets/catalog/deploy-items.json`** 读取，**改完刷新页面即生效**（按 mtime 热加载）。

### 13.1 加载顺序与兜底

| 顺序 | 来源 | 说明 |
| --- | --- | --- |
| 1 | `STARNEST_CATALOG` 环境变量指定的文件 | 便于测试或多套清单 |
| 2 | `assets/catalog/deploy-items.json` | 随包分发，目标机可直接编辑 |
| 3 | 代码内置 `BUILTIN_CATALOG` | 文件缺失/全空时的兜底，保证永远可用 |

容错：JSON 语法错 → 保留上次成功解析结果并告警；单条目不合法 → **只跳过该条**并告警；依赖引用了不存在的 id → 只告警。

### 13.2 条目 schema

```json
{
  "id": "ckpt-animagine",
  "name": "Animagine XL 3.1（SDXL 动漫底模）",
  "kind": "checkpoint",              // checkpoint|lora|controlnet|upscale|vae|video|tts|asr|llm|workflow
  "description": "一句话说明",
  "vramGb": 8,                        // 运行时显存峰值
  "ramGb": 6,
  "sizeMb": 6617,                     // 下载体积（0 表示内置/无需下载）
  "license": "CreativeML Open RAIL++-M",
  "homepage": "https://…",            // 可选
  "files": [
    { "url": "https://hf-mirror.com/…", "target": "checkpoints/x.safetensors",
      "sizeMb": 6617,
      "mirrors": ["https://huggingface.co/…"] }   // 可选，回退镜像
  ],
  "requires": ["other-id"],           // 可选，依赖闭包自动补齐
  "conflicts": ["other-id"],          // 可选，互斥
  "role": "image",                    // 可选，不填按 kind 推导
  "priority": 10,                     // 越小越先被推荐
  "builtin": false,                   // true = 随程序自带，无需下载
  "root": "models"                    // models=ComfyUI 模型目录；engine=data/tts-engine
}
```

### 13.3 实测

改首项名称并触碰 mtime → 下一次 API 立刻返回新名称（无需重启）；写入坏 JSON → `warnings` 给出
`清单 JSON 语法错误：…` 且仍返回上一版；追加一条非法条目 → `跳过条目：…`，其余照常。
`GET /api/deploy/state` 的 `catalog: { path, source, count, warnings }` 可在部署页顶部看到「清单：JSON 数据源 · 14 项」。

## 14. 多套方案（R6）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/deploy/schemes` | `{ activeId, schemes: [{ id, name, selectedIds, updatedAt }] }` |
| PUT | `/api/deploy/schemes` | `{ id?, name?, selectedIds }`：带 id 更新，不带则新建并激活（最多 20 套） |
| POST | `/api/deploy/schemes/:id/activate` | 切换；`:id` 传 `auto` 回到系统推荐 |
| PATCH | `/api/deploy/schemes/:id` | `{ name }` 重命名 |
| DELETE | `/api/deploy/schemes/:id` | 删除；删的是当前则自动切到下一套或 auto |

存储：`kv['deploy.schemes']`；旧版单方案 `kv['deploy.scheme']` 会被**自动迁移**为「我的方案」并删除旧键。

UI：方案卡右上「方案下拉 + 预算徽标 + 保存 / 另存·重命名 / 删除 / 一键推荐」；命名行可输入名称后「另存为新方案」或「重命名为当前」。
任务卡对 `queued` 任务显示「排队中（第 N 位）」。

实测（CDP）：初始仅「系统推荐」→ 取消 2 项 → 另存「精简方案A」→ 切到系统推荐（7 项）→ 切回（5 项）→ 删除后回到 auto，全部符合预期。

## 15. 并发配置 / 失败重试 / 一键验收（R7）

| 能力 | 接口 / 命令 | 说明 |
| --- | --- | --- |
| 并发上限 | `GET/PUT /api/deploy/downloads/config` `{ concurrency: 1–4 }` | 存 `kv['deploy.downloads']`；部署页「下载任务」卡右上可直接选 1/2/3/4 |
| 失败重试 | `POST /api/deploy/jobs/:id/retry` | 复用 `startDownload`，已下载部分自动续传；失败任务行有「重试（断点续传）」按钮 |
| 一键验收 | `pnpm verify:deploy`（= `node scripts/verify-deploy.mjs`） | 依次断言 ①②③④；`--base=` 指定地址，`--with-download` 会真下载一项验证队列 |

验收脚本实测：默认 **18/18 通过**；加 `--with-download` **20/20 通过**（`asr-whisper-base` 真实下载 `running → done 100%`）。
脚本结束时自动删除它创建的方案并回到系统推荐，不污染用户数据。