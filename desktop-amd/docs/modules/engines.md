# 本地引擎启动器（engines）· 模块交接

> owner：engine-lab（后端）· 前端「引擎工作台」由 engine-ui 负责（`src/web/pages/Engines.tsx`、`src/web/components/engines/`）。
> 最后更新：2026-11-24 17:2x · 状态：✅ 可用（假引擎冒烟 30/30、`--real` 33/33；ComfyUI 0.46.0 + Blender 4.2.23 真机通过；**新增 Qwen3.8-27B / Swift-1.5 本地大模型接入**，真实启停实测已完成：Qwen 6m32s / Swift 50s，见第四章 4.10）

## 一、能力概览

让用户在「引擎工作台」一角完成本机引擎的启动、停止、看状态、看日志、看版本、改启动参数：

| 能力 | ComfyUI | Blender |
| --- | --- | --- |
| 一键启动 | ✅ `python main.py --listen 127.0.0.1 --port <port> [额外参数]`，隐藏窗口、独立进程、日志落盘 | ✅ `blender.exe` GUI（正常可见窗口），参数可为空 |
| 一键停止 | ✅ 只结束「星巢自己启动」的进程树（`taskkill /PID /T /F`） | ✅ 同上 |
| 外部实例 | ✅ 端口已有 ComfyUI → 识别为 `owned:false`，默认拒绝停止，`force:true` 才先 `POST /interrupt` 再杀 | —（GUI 进程无法可靠归属，未做外部探测） |
| 状态 | ✅ running/pid/port/baseUrl/version(来自 `/system_stats`)/path/pythonPath/logTail[40] | ✅ running/pid/path/version(来自 `--version`)/logTail[40] |
| 日志 | ✅ `data/engines/logs/comfyui-*.log`，`GET .../logs?lines=200` | ✅ `data/engines/logs/blender-*.log` |
| 自动探测 | ✅ 配置/env/常见目录 + 配套 venv python | ✅ 配置/设置页/env/常见路径 + 扫描 + 版本探测 |
| 自定义参数 | ✅ `comfyArgs` 持久化 + 请求级 `args` 覆盖 | ✅ 请求级 `args`（默认空 = GUI 主界面） |

**本地大模型**（本次新增）：Qwen3.8-27B MXFP4（vLLM+radiance，WSL2 Docker，`http://127.0.0.1:8000/v1`，192K）与 Swift-1.5 IQ3_XXS（Strata 原生 Windows，`http://127.0.0.1:8080/v1`，256K，带视觉）由本机「模型控制台」的 `tools\modelctl.cmd` 托管；星巢负责一键启动/停止/切换、状态交叉验证、日志、GPU 互斥提示，并在启动成功后自动接入 `qwen-local` / `swift-local` 两个 openai 兼容厂商。详见第四章。

**不改共享类型**：`EngineId/EngineStatus/EngineConfig/EngineStartResult` 直接复用（`src/shared/types.ts`，本次已由 lead 扩展 `qwen27b/swift15` 与 `localModelCtl/qwenBaseUrl/swiftBaseUrl`）。运行态额外字段（`owned`、`contextTokens`、`vramGb`、`modelId`、`consoleId`、`driver`、`maxContext`、`models`、`gpuResident`、`statusSource` 等）都是后端扩展（`src/server/services/engines/types.ts` 的 `EngineStatusExtra` / `LocalModelStatusExtra`），旧前端忽略即可。

## 二、文件结构

```
src/server/routes/engines.ts              路由（index.ts 已注册，未改 index.ts）
src/server/services/engines/index.ts      门面：listEngines / detectEngines（跨模块聚合）
src/server/services/engines/types.ts      内部类型、常量、EngineError / EngineStartError / 本地模型扩展类型
src/server/services/engines/config.ts     engine.config 读写、路径/端口/参数/本地模型地址校验
src/server/services/engines/detect.ts     自动探测（ComfyUI 目录/python、Blender 候选+版本）
src/server/services/engines/proc.ts       进程/端口/日志底层工具（kill 树、netstat、tail、探测）
src/server/services/engines/comfy.ts      ComfyUI 生命周期（start/stop/status/logs）
src/server/services/engines/blender.ts    Blender 生命周期（start/stop/status/logs）
src/server/services/engines/localModels.ts 本地大模型（modelctl 调用 / 状态交叉验证 / 互斥 / 厂商同步 / 日志）
scripts/smoke-engines.mjs                 冒烟（app.inject + 临时 STARNEST_ROOT + 假 modelctl；--real 跑真机只读）
```

工单边界：只写了以上文件与 `docs/modules/engines.md`；`src/server/index.ts`、`src/shared/types.ts`、`package.json`、前端 `engineApi.ts` 均未改动。

## 三、API 契约

所有接口前缀 `/api/engines`；错误统一为 `{ "error": "中文说明" }`（启动失败 5xx 额外带 `status.logTail`）。
`status` 可带扩展字段 `owned`（true=星巢本会话启动；false=外部实例/未运行）与 `contextTokens`/`vramGb`（本地模型）。

### 3.1 `GET /api/engines`

返回 `{ config, engines }`，`engines` 固定 **4 项**、顺序 `comfyui, blender, qwen27b, swift15`：

```json
{
  "config": {
    "comfyPort": 8190, "comfyArgs": "",
    "comfyDir": "G:\\ComfyUI-CPU\\ComfyUI", "comfyPython": "G:\\ComfyUI-CPU\\venv\\Scripts\\python.exe",
    "blenderPath": "G:\\Blender\\blender-4.2.23-windows-x64\\blender.exe",
    "localModelCtl": "C:\\DSH_prj\\R9700_model\\控制台\\tools\\modelctl.cmd",
    "qwenBaseUrl": "http://127.0.0.1:8000/v1", "swiftBaseUrl": "http://127.0.0.1:8080/v1"
  },
  "engines": [
    {
      "id": "comfyui", "title": "ComfyUI", "installed": true, "running": true, "owned": false,
      "pid": 25732, "port": 8190, "baseUrl": "http://127.0.0.1:8190", "version": "0.46.0",
      "path": "G:\\ComfyUI-CPU\\ComfyUI", "pythonPath": "G:\\ComfyUI-CPU\\venv\\Scripts\\python.exe",
      "startedAt": 1763960000000, "logTail": ["...最近 40 行..."]
    },
    { "id": "blender", "title": "Blender", "installed": true, "running": false, "owned": false,
      "version": "4.2.23", "path": "G:\\Blender\\blender-4.2.23-windows-x64\\blender.exe", "logTail": [] },
    {
      "id": "qwen27b", "title": "Qwen3.8-27B MXFP4", "installed": true, "running": true, "owned": false,
      "pid": 27340, "port": 8000, "baseUrl": "http://127.0.0.1:8000/v1",
      "path": "C:\\DSH_prj\\R9700_model\\Qwen3.8_27B_Q4", "logTail": ["...最近 40 行..."],
      "contextTokens": 196608, "vramGb": 28,
      "consoleId": "qwen38-27b-vllm", "modelId": "qwen3.8-27b", "driver": "vllm",
      "maxContext": 196608, "models": ["qwen3.8-27b"], "gpuResident": true,
      "statusSource": "http", "startedByStarNest": false, "consoleOk": true
    },
    {
      "id": "swift15", "title": "Swift-1.5 IQ3_XXS", "installed": true, "running": true, "owned": false,
      "pid": 29396, "port": 8080, "baseUrl": "http://127.0.0.1:8080/v1",
      "path": "C:\\DSH_prj\\R9700_model\\swift_1.5_iq3_xxs", "logTail": ["控制台 v1.7.1 的 status --json 实际输出人读表格…"],
      "contextTokens": 262144, "vramGb": 29,
      "consoleId": "strata-swift-15", "modelId": "swift-1.5-iq3_xxs", "driver": "strata",
      "maxContext": 262144, "models": ["swift-1.5-iq3_xxs"], "gpuResident": true,
      "statusSource": "modelctl-table+http", "startedByStarNest": false, "consoleOk": true
    }
  ]
}
```

- 未运行也会返回 `port`/`baseUrl`/`path`/`pythonPath`（来自配置或自动探测），方便前端展示与「打开原生界面」按钮。
- 外部 ComfyUI 探测有 **10 秒节流**（`EXTERNAL_PROBE_THROTTLE_MS`），轮询不会把主机打满。
- 首屏如果 8190 已有外部实例，会显示 `running:true, owned:false, version:"0.46.0"`（本机实测）。
- **本地模型字段**：`contextTokens`（196608 / 262144）、`vramGb`（28 / 29）、`consoleId`、`modelId`、`driver`、`maxContext`（运行时实测上下文）、`models`（`/v1/models` 返回的 id）、`gpuResident`、`statusSource`（`modelctl+http` / `modelctl-table+http` / `http` / `unavailable`）、`startedByStarNest`、`consoleOk`。本地模型的 `version` 通常为空，用 `driver` 展示后端类型即可。
- **快照不跑 PowerShell**：本地模型状态只做轻量 HTTP 探测（端口 + `/health` + `/v1/models`，3 秒缓存）；`modelctl status` 只在 `GET .../status?refresh=1` 时执行（真实控制台约 2–4 秒/次，另有 5 秒缓存）。
- 真实机器上本页返回 4 项的一次实测（2026-11-24 17:09，快照时 Swift-1.5 由控制台常驻）见第四章 4.8。

### 3.2 `GET /api/engines/config` / `PUT /api/engines/config`

`GET` 返回生效配置（`comfyPort` 缺省补 8190、`comfyArgs` 缺省补空串）；`PUT` 为**部分更新**，返回更新后的生效配置。

| 字段 | 类型 | 校验 |
| --- | --- | --- |
| `comfyDir` | string | 必须存在、是目录、且包含 `main.py`（否则 400 中文提示选错层级） |
| `comfyPython` | string | 必须是已存在的文件（通常是 `venv\Scripts\python.exe`） |
| `comfyArgs` | string | ≤2000 字符；不允许出现 `--port` / `--port=` / `--listen`（由星巢统一拼接）；换行会被替换为空格 |
| `comfyPort` | number | 整数 1024–65535 |
| `blenderPath` | string | 必须是已存在的文件（通常是 `blender.exe`） |
| `localModelCtl` | string | 本地模型控制台 `tools\modelctl.cmd` 的绝对路径；**必须存在**，否则 400。环境变量 `STARNEST_MODELCTL` 优先于它，二者都缺省时用默认路径 |
| `qwenBaseUrl` | string | Qwen3.8-27B 的 OpenAI 兼容地址（只接受 http/https；无路径时自动补 `/v1`，去尾部斜杠）；默认 `http://127.0.0.1:8000/v1` |
| `swiftBaseUrl` | string | Swift-1.5 的 OpenAI 兼容地址，规则同上；默认 `http://127.0.0.1:8080/v1` |

规则：

- 未出现的字段保持原值；`null` 或空字符串表示清除该字段。
- 路径统一转成绝对路径后保存。
- 未知字段忽略（便于前端多传展示字段）。
- 持久化：SQLite kv `engine.config`（JSON），只存本地数据库，不联网。

```bash
# 示例：局部更新（只改端口和参数）
curl -X PUT http://127.0.0.1:57301/api/engines/config \
  -H "Content-Type: application/json" \
  -d '{"comfyPort":8195,"comfyArgs":"--cpu --disable-auto-launch"}'
```

### 3.3 `POST /api/engines/detect`

只读探测，不落库。返回「候选明细 + 推荐配置 + 当前状态」，同时满足后端契约与前端 `engineApi.detectEngines()` 的 `{config, engines}` 读取方式：

```json
{
  "config": { "comfyDir": "G:\\ComfyUI-CPU\\ComfyUI", "comfyPython": "G:\\ComfyUI-CPU\\venv\\Scripts\\python.exe", "comfyPort": 8190, "comfyArgs": "", "blenderPath": "G:\\Blender\\blender-4.2.23-windows-x64\\blender.exe" },
  "engines": [ { "id": "comfyui", "...": "同 GET /api/engines" }, { "id": "blender", "...": "..." } ],
  "comfyui": {
    "dirs": [ { "value": "G:\\ComfyUI-CPU\\ComfyUI", "source": "config|env|known", "exists": true, "valid": true, "note": "包含 main.py，可直接启动" } ],
    "pythons": [ { "value": "G:\\ComfyUI-CPU\\venv\\Scripts\\python.exe", "source": "venv", "exists": true, "valid": true, "note": "与 ... 配套的 venv 解释器" } ],
    "recommended": { "dir": "G:\\ComfyUI-CPU\\ComfyUI", "python": "G:\\ComfyUI-CPU\\venv\\Scripts\\python.exe", "port": 8190, "args": "" },
    "problems": []
  },
  "blender": {
    "candidates": [ { "value": "G:\\Blender\\...\\blender.exe", "source": "known", "exists": true, "valid": true, "note": "Blender 可执行文件已就绪", "version": "4.2.23" } ],
    "recommended": "G:\\Blender\\...\\blender.exe",
    "problems": []
  },
  "detectedAt": 1763960000000
}
```

- `source`：`config`（已保存）/ `settings`（设置页 `settings.blenderPath`）/ `env` / `known`（内置常见路径）/ `scan`（扫描安装根目录）/ `path`（PATH）/ `venv`。
- 推荐值不写入数据库；前端可回填表单后 `PUT /api/engines/config`。**启动接口在配置为空时也会自动用推荐值兜底**。

### 3.4 ComfyUI

#### `POST /api/engines/comfyui/start`

请求体（全部可选，仅本次启动生效、不落库）：

```json
{ "dir": "G:\\ComfyUI-CPU\\ComfyUI", "python": "G:\\ComfyUI-CPU\\venv\\Scripts\\python.exe", "args": ["--cpu"], "port": 8195 }
```

- `args` 支持字符串（按 shell 习惯拆分，支持引号）或字符串数组；默认读配置 `comfyArgs`。
- 实际命令：`<python> main.py --listen 127.0.0.1 --port <port> [额外参数]`（`cwd=dir`，Windows 隐藏窗口、`detached`、`PYTHONUNBUFFERED=1`、`PYTHONIOENCODING=utf-8`）。
- 日志：`data/engines/logs/comfyui-<port>-<时间>-<rand>.log`（保留最近 30 份）。

行为（幂等 + 归属判断）：

| 场景 | 结果 |
| --- | --- |
| 自己启动的进程已在跑 | `200 {ok:true,status}`，不重复 spawn，`logTail` 留「已在运行，本次启动请求已忽略」 |
| 端口已有 **ComfyUI**（`/system_stats` 可识别） | `200 {ok:true,status}`，`running:true`、`owned:false`、`pid` 尽量从 netstat 补全，`logTail` 用中文说明「外部实例、未接管、停止需 force」 |
| 端口被其它程序占用 | `409 {error:"端口 X 已被其它程序占用…"}`，**不会盲目 spawn** |
| 启动就绪 | 最多等 **90 秒**轮询 `/system_stats`；成功返回 `{ok:true,status}`，`version` 来自 `system.comfyui_version` |
| 失败（进程退出/超时/spawn 异常） | `500 {ok:false,error:"中文原因",status:{...,logTail:[最后 20 行]}}`，并结束本次 spawn 的进程树 |

#### `POST /api/engines/comfyui/stop`

请求体 `{ "force": false }`（也支持 query `?force=1`）。

- 自己启动的：`taskkill /PID <pid> /T /F`，等待进程退出 + 端口释放（≤12s）后返回 `{ok:true,status}`；重复 stop 幂等成功（`running:false`）。
- 外部实例：默认 `409 {error:"…不是星巢启动的（外部实例）…force=true…"}`；`force:true` 时先 `POST /interrupt`（3s 超时，失败也继续），再 `netstat -ano` 定位监听 PID 并结束进程树；返回 `{ok:true, status, forced:true}`。
- 没在运行：`200 {ok:true, status.running:false}`（幂等）。

#### `GET /api/engines/comfyui/status?refresh=1`

返回 `EngineStatus`（+`owned`）。`refresh=1` 会强制探测 `/system_stats` 更新版本/设备；不传时：自己启动的进程用缓存版本（并检查 PID 存活），没有自己进程时按 10 秒节流探测外部实例。`logTail` 固定最后 40 行，末尾会追加「外部实例/当前没有运行」的中文状态行。

#### `GET /api/engines/comfyui/logs?lines=200`

返回 `{ id, file, lines: string[], count, updatedAt, note? }`；`lines` 默认 200、范围 1–2000（前端 `normalizeLogLines` 也兼容 `{logs}`/`{lines}`/纯数组）。没有启动过时 `file:null`、`lines:[]` 并给 `note`。

### 3.5 Blender

| 接口 | 说明 |
| --- | --- |
| `POST /api/engines/blender/start` | body `{path?, args?}`；spawn `blender.exe`（GUI 可见，`detached`）；观察 1.5s 仍存活即成功，**直接返回 `EngineStatus`**；失败 `500 {ok:false,error,status}` |
| `POST /api/engines/blender/stop` | 只结束星巢自己启动的进程树；未运行也 `200` 幂等；返回 `{ok,status}` |
| `GET /api/engines/blender/status?refresh=1` | `EngineStatus`；版本来自 `blender.exe --version`（缓存 10 分钟，`refresh=1` 强制刷新） |
| `GET /api/engines/blender/logs?lines=200` | 同 ComfyUI 结构；GUI 版 Blender 不往控制台输出，日志以星巢的启动/停止/版本探测事件为主 |

Blender 归属限制：只能识别「本进程启动的」Blender；用户在桌面自己打开的 Blender 不会显示 running、也不会被停止。

### 3.6 本地大模型（qwen27b / swift15）

| 接口 | 说明 |
| --- | --- |
| `POST /api/engines/qwen27b/start`<br>`POST /api/engines/swift15/start` | 通过 `modelctl.cmd start <id> -NoWait` 发起；**最多 180 秒**轮询 `/health` + `/v1/models` 判就绪。启动前若 ComfyUI 在跑会先 `stop comfyui force`（返回体 `stopped` 记录）；控制台自身还会停另一个本地模型。成功返回 `{ok,status,stopped?,elapsedMs,provider?,hint?}` |
| `POST /api/engines/qwen27b/stop`<br>`POST /api/engines/swift15/stop` | 通过 `modelctl stop <id>` 停止（不 taskkill 控制台进程）；等端口释放（≤20s）；幂等；返回 `{ok,status,elapsedMs,output?}` |
| `POST /api/engines/qwen27b/switch`<br>`POST /api/engines/swift15/switch` | 先 `stop comfyui force`、再停另一个本地模型，然后启动目标；返回同 start（`stopped` 合并） |
| `GET /api/engines/qwen27b/status?refresh=1`<br>`GET /api/engines/swift15/status?refresh=1` | 优先 `modelctl status --json` 解析 running/端口/进程，并用 `/health`、`/v1/models` 交叉验证；返回 `LocalModelStatusExtra`（字段见 4.5） |
| `GET /api/engines/qwen27b/logs?lines=200`<br>`GET /api/engines/swift15/logs?lines=200` | 控制台模型日志 `控制台\logs\model-<id>.log` + 控制台总日志 + 星巢操作日志 +（Qwen）`wsl.exe -d QwenUbuntu -e docker logs --tail N radiance` /（Swift）Strata profile 的 `log`。返回 `{id,file,lines,count,updatedAt,note?,sources[]}` |
| `GET /api/engines/conflicts` | 当前 GPU 占用方 + 互斥提示（结构见 4.6） |
| `POST /api/engines/comfyui/start` | **新增 `force` 字段**：本地模型在跑时默认 `409`（中文提示先 stop 模型）；`{ "force": true }` 时先 `modelctl stop` 模型再启动 ComfyUI |

错误语义与其它引擎一致：`{ error: "中文说明", hint? }`；本地模型未安装（modelctl 不存在）时 start 返回 **409**，运行期失败（命令失败 / 180 秒未就绪）返回 **500** `{ok:false,error,status:{...,logTail}}`。

## 四、本地大模型（qwen27b / swift15）

> 本章是 2026-11-24 新增能力。真实启动/停止/chat 实测由 ops-lab 执行（见 4.10），星巢后端负责调用与校验。

### 4.1 两个后端与映射

| 星巢引擎 id | 控制台模型 id（models.json） | 后端 | OpenAI 兼容端点 | 模型 id | 上下文 | 常驻显存 | 启动成功后自动接入的厂商 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `qwen27b` | `qwen38-27b-vllm` | vLLM + radiance（WSL2 Docker，`radiance.service`） | `http://127.0.0.1:8000/v1` | `qwen3.8-27b` | 196608（192K） | ≈28 GB | `qwen-local`（openai，chat/code/reasoning，contextWindow 196608） |
| `swift15` | `strata-swift-15` | Strata 原生 Windows 进程 | `http://127.0.0.1:8080/v1` | `swift-1.5-iq3_xxs` | 262144（256K，带视觉 mmproj） | ≈29 GB | `swift-local`（openai，chat/code/**vision**，contextWindow 262144） |

控制台目录：`C:\DSH_prj\R9700_model\控制台`；命令行入口 `tools\modelctl.cmd`（PowerShell 5.1）。
星巢**不直接**拉起 python/docker，所有启停都通过 `modelctl.cmd`（控制台是真正的进程 owner），星巢只做编排、交叉验证与厂商同步。

### 4.2 modelctl 路径与配置优先级

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `localModelCtl` | `C:\DSH_prj\R9700_model\控制台\tools\modelctl.cmd` | 控制台命令行入口；`PUT /api/engines/config` 写入时必须存在（否则 400），也可以留空用默认 |
| 环境变量 `STARNEST_MODELCTL` | — | **优先级最高**（临时切换控制台 / 冒烟测试用），设置后无需重启星巢 |
| `qwenBaseUrl` | `http://127.0.0.1:8000/v1` | Qwen 的 OpenAI 兼容地址；无路径自动补 `/v1`、去尾斜杠 |
| `swiftBaseUrl` | `http://127.0.0.1:8080/v1` | Swift 的 OpenAI 兼容地址，规则同上 |

解析顺序：`STARNEST_MODELCTL` → `engine.config.localModelCtl` → 内置默认路径。
控制台不存在时状态为 `installed:false` 且 `lastError` 给中文提示（不抛 500）；start/stop 返回 409 中文错误与 hint。

星巢还会只读控制台的 `config\models.json`（30 秒缓存）来取 `contextTokens` / `residentVramGb` / `projectRoot` / `driver`；
读取失败时用内置兜底值（196608/28GB、262144/29GB），不会因为控制台被移动而让接口 500。

### 4.3 启动流程（`POST /api/engines/{id}/start`）

1. **幂等探测**：先 HTTP 探测目标端点，已在运行则直接返回 `{ok:true, already:true, provider}`，不重复拉起。
2. **ComfyUI 互斥**：`getComfyStatus({refresh:true})`，若在跑则 `stopComfy({force:true})`，记入返回体 `stopped:["comfyui"]` 与操作日志。
3. **另一个本地模型互斥**：探测另一个本地模型，若在跑则 `modelctl stop <另一个 id>`（控制台 `singleResident` 也会做，这里显式停一次让日志/返回更明确）。
4. **发起启动**：执行 `modelctl.cmd start <consoleId> -NoWait`（数组参数，Windows 下经 `cmd.exe /d /s /c` 启动 `.cmd`；不拼 shell 字符串）。
5. **异步轮询就绪**：每 1.5 秒探测 `GET <origin>/health` 与 `GET <baseUrl>/models`，**最多 180 秒**（`LOCAL_START_TIMEOUT_MS`）。
6. **成功**：记录监听 PID（`netstat -ano`）、启动耗时，自动 upsert 厂商，返回 `running:true` 的 `status`。

失败语义：

| 场景 | 返回 |
| --- | --- |
| modelctl 命令非 0 退出 / 超时 | `500 {ok:false, error:"启动命令失败（modelctl 退出码 X）：<关键输出>", status:{...,logTail}}` |
| 180 秒内未就绪，但进程/端口仍在（如 vLLM 冷启动加载权重） | `500`，error 明确写「启动超时…但后端进程/端口仍在（可能仍在加载权重）」并提示用 `status?refresh=1` 稍后查看；**不会**杀掉仍在加载的进程 |
| 180 秒内未就绪且进程已退出 | `500`，error 给出最后探测详情，提示看 `/logs` |

> vLLM 首次冷启动按控制台 README 约 7–10 分钟，超过星巢 180 秒上限属预期；此时接口返回超时原因但加载继续，前端轮询 `GET .../status?refresh=1` 即可看到过程（`lastError` / `logTail` 会保留中文说明）。

### 4.4 停止与切换

- `POST /api/engines/{id}/stop`：端口未监听时幂等成功（不调用控制台）；否则 `modelctl stop <consoleId>`（控制台自身最多等 45 秒），星巢再等端口释放 ≤20 秒，随后清空探测/控制台缓存，避免紧接着的 status 仍显示 running。
- `POST /api/engines/{id}/switch`：先 `stop comfyui force`（若在跑）→ 再停另一个本地模型 → 启动目标模型；返回 start 结构，`stopped` 合并两段停止记录。

### 4.5 状态与交叉验证（`GET .../status?refresh=1`）

控制台 v1.7.1 现实问题（本次真机发现）：`modelctl.cmd status --json` **不会输出 JSON**——

- `--json` 被 CLI 参数解析器当成未知 flag（内部只识别 `-Json`），退回人读表格；
- `-Json` 虽然识别，但 `tools\modelctl.ps1` 用 `$code = Invoke-CliMain -Argv $Argv` 接收返回值，JSON 字符串被收进变量、不会打印（stdout 为空、exit 0）。

因此星巢的实现是「**先试 JSON、失败回退人读表格**」：先执行 `status --json`，stdout 能解析成 JSON 就用；否则同一份输出若匹配表格行就解析表格（省一次 PowerShell 冷启动）；再试 `-Json`、最后纯 `status`。控制台将来修好入口脚本后会自动走 JSON 分支，不需要改星巢。

交叉验证规则（`statusSource` 会记录实际来源）：

| 情况 | 结论与提示 |
| --- | --- |
| 控制台 `●`（Up）+ HTTP 也 OK | `running:true`，`statusSource:"modelctl(+table)+http"`，`consoleOk:true` |
| 控制台 `●` 但 `/health`、`/v1/models` 都不通 | `running:true` + `logTail` 提示「控制台报告运行中，但 HTTP 未响应（可能仍在加载）」 |
| HTTP 通但控制台显示未运行 | `running:true` + 提示「可能是外部/残留进程」 |
| `/v1/models` 的 id 与注册表不一致 | `running` 保持，`logTail` 提示不一致 |
| 端口被非模型进程占用（本次真机遇到 8000 上的测试 mock） | HTTP 解析不出模型 id → `running:false`，`statusSource` 里只有 `modelctl-table`，不会误报占卡 |

`LocalModelStatusExtra` 在 `EngineStatus` 基础上扩展：`consoleId/modelId/driver/contextTokens/vramGb/maxContext/models/gpuResident/statusSource/startedByStarNest/startElapsedMs/consoleOk/owned`。
`pid` 来源优先级：控制台 `MainPid`/`Pids` → 启动时记录的监听 PID → `netstat -ano` 定位（仅 refresh=1）。

### 4.6 GPU 互斥与 `GET /api/engines/conflicts`

单卡 32GB 硬约束：`ComfyUI`（SDXL 约 7–10GB）与任何一个本地大模型（≈28/29GB）**不能同时常驻**；两个本地模型之间也互斥（控制台 `singleResident`）。

| 操作 | 默认行为 |
| --- | --- |
| start qwen27b / swift15 | 自动 `stop comfyui force` 并停另一个本地模型；返回 `stopped` 记录 |
| start comfyui（本地模型在跑） | **409 拒绝**，中文提示先 `POST /api/engines/{id}/stop`；传 `force:true` 则由星巢先停模型再启动 |
| stop / switch | 幂等；switch 自动腾让显卡 |

`GET /api/engines/conflicts`（轻量、可轮询；ComfyUI 走 10 秒节流，本地模型走 3 秒缓存）：

```json
{
  "gpuOwner": "swift15",
  "occupants": [
    { "id": "comfyui", "title": "ComfyUI", "running": true, "port": 8190, "baseUrl": "http://127.0.0.1:8190" },
    { "id": "swift15", "title": "Swift-1.5 IQ3_XXS", "running": true, "port": 8080,
      "baseUrl": "http://127.0.0.1:8080/v1", "vramGb": 29 }
  ],
  "conflicts": [ { "id": "swift15", "title": "Swift-1.5 IQ3_XXS", "reason": "…与 ComfyUI 互斥：32GB 显存无法同时常驻…" } ],
  "hints": ["当前占用显卡：…", "启动 ComfyUI 默认会被拒绝（409）…", "Qwen3.8-27B 与 Swift-1.5 互斥…"],
  "canStart": { "comfyui": false, "qwen27b": true, "swift15": true },
  "checkedAt": 1795511313040,
  "modelctlInstalled": true
}
```

`gpuOwner` 按 `comfyui > qwen27b > swift15` 取首个占用方，无占用为 `null`；多个同时占用时 `conflicts` 全部列出并提示「可能显存不足/控制台状态不一致」。

### 4.7 厂商自动接入

启动成功后 upsert `qwen-local` / `swift-local`（`kind:'openai'`、`enabled:true`、`baseUrl` 为运行时配置的地址）：

- 不存在 → 创建，模型定义带 `capabilities` 与 `contextWindow`（swift 含 `vision`）；
- 已存在 → **只同步** `kind/baseUrl/enabled` 与目标模型的 `capabilities/contextWindow`，保留用户的 `apiKey`、`name`、`note`、`headers`、其它模型等自定义字段（冒烟已用预置 provider 验证 apiKey/name/note 不被覆盖）；
- 同步失败只写操作日志，不影响启动结果。

> 用户自定义的 provider id 不是 `qwen-local`/`swift-local` 时不会被动；如需换名字可自行改名（下一次启动仍按 id 匹配）。

### 4.8 日志

`GET /api/engines/{id}/logs?lines=200` 汇总多个来源（`sources[]`），`lines` 取第一个有内容的来源尾部：

| 来源 | 路径 / 命令 |
| --- | --- |
| 星巢操作日志 | `data/engines/logs/local-<id>.log`（每次 start/stop/探测的中文事件，2MB 轮转） |
| 控制台模型日志 | `<控制台>\logs\model-<consoleId>.log`（控制台启动器捕获的后端 stdout/stderr） |
| 控制台总日志 | `<控制台>\logs\console.log` |
| Qwen 容器日志 | `wsl.exe -d QwenUbuntu -e docker logs --tail N radiance`（12 秒超时；仅真实控制台路径尝试） |
| Swift 引擎日志 | 控制台 `models.json` 的 `driverConfig.profilePath` → profile JSON 的 `log` 字段（`%LOCALAPPDATA%\Strata\install\strata-swift-iq3_xxs.json`） |

`lines` 默认 200、范围 1–2000；没有日志时 `note` 中文提示。假控制台（冒烟）不会触发 WSL docker 分支。

### 4.9 真机只读验证（2026-11-24 17:07–17:09，Windows / 控制台 v1.7.1）

> 分工要求：星巢侧**不执行**真实模型 start/stop（由 ops-lab 负责），这里只记录只读探测证据；真实启停实测见 4.10。

**控制台真实状态**（`tools\modelctl.cmd status`，17:07:09）：

```
  ● qwen38-27b-vllm    Qwen3.8-27B MXFP4          :8000  ctx 192K    json-good, json-garbage
  ● strata-swift-15    Swift-1.5 IQ3_XXS          :8080  ctx 256K    swift-1.5-iq3_xxs
  常驻：Swift-1.5 IQ3_XXS   http://127.0.0.1:8080   内存 13.5 GB   已运行 2m00s
  显卡：显存 27.4 GB  ·  负载 81%  ·  46°C  ·  53 W
```

- 17:07:31 再次查询：qwen 变为 `○`（8000 上是一个返回 `json-good, json-garbage` 的测试 mock 进程短暂占用，不是 vLLM）；Swift 持续 `●`，显存 27.4GB、负载 1%、44°C、58W。17:09 起 8000 已无监听。
- **这条真实案例说明控制台状态可能瞬时不准**，所以星巢必须做 HTTP 交叉验证（4.5 表格）。

**Swift-1.5 只读 API 证据**（真实运行中）：

```
GET http://127.0.0.1:8080/v1/models →
{ "object":"list","data":[{ "id":"swift-1.5-iq3_xxs","object":"model","status":{"value":"loaded"},
  "meta":{"n_ctx":262144},"architecture":{"input_modalities":["text","image"],"output_modalities":["text"]} }] }

GET http://127.0.0.1:8080/health →
{ "status":"ok","max_context":262144,"model":"swift-1.5-iq3_xxs","images":true,
  "api_key":false,"image_generation":false,"loaded":true,"service":"strata" }
```

**日志接口真实只读证据**（同一台机，`GET /api/engines/{id}/logs`）：

- `swift15/logs?lines=8` → 主来源 `Strata 引擎日志`（`%USERPROFILE%\AppData\Local\Strata\install\strata-swift-iq3_xxs.log`），内容节选：
  `strata serve: resident RAM: 5.81 GiB of experts in RAM, 6396 exchanged with the VRAM tier…`、
  `expert tiers: GPU 87723 hits this request…`、`suffix drafts: 4 windows, 12 of 13 drafts accepted`；另一个来源为控制台总日志。
- `qwen27b/logs?lines=20`（此时 vLLM 容器未运行）→ 主来源 `控制台模型日志`（2 行：`Job for radiance.service failed.`），
  另含 `vLLM 容器日志（WSL QwenUbuntu · docker radiance）` 来源与中文 `note`：`无法读取容器日志：Error response from daemon: No such container: radiance`（容器停止属预期，接口不报错），以及控制台总日志。

**星巢真实 API**（临时 57399 + 临时 `STARNEST_ROOT` 启动 `src/server/index.ts`，只读查询）：

- `GET /api/engines` → 4 项：`swift15: {installed:true, running:true, pid:29396, port:8080, baseUrl:"http://127.0.0.1:8080/v1", modelId:"swift-1.5-iq3_xxs", contextTokens:262144, vramGb:29, statusSource:"http"}`；`qwen27b:{installed:true, running:false, port:8000, baseUrl:"http://127.0.0.1:8000/v1", contextTokens:196608, vramGb:28}`；`comfyui:{running:true(外部 8190 实例), owned:false}`；`blender:{running:false}`。
- `GET /api/engines/swift15/status?refresh=1` → `{running:true, pid:29396, port:8080, maxContext:262144, models:["swift-1.5-iq3_xxs"], consoleId:"strata-swift-15", driver:"strata", consoleOk:true, statusSource:"modelctl-table+http", logTail:["控制台 v1.7.1 的 status --json 实际输出人读表格…已自动回退解析表格。"]}`（pid 由 `netstat` 补全，控制台表格不含 pid）。
- `GET /api/engines/qwen27b/status?refresh=1`（8000 被 mock 占用时）→ `{installed:true, running:false, statusSource:"modelctl-table", models:[]}`——没有把 mock 误判成 Qwen。
- `GET /api/engines/conflicts` → `gpuOwner:"comfyui"`、`occupants:[comfyui, swift15]`、`canStart:{comfyui:false, qwen27b:true, swift15:true}`。

**控制台 `status --json` 实测**（同一台机）：

```
modelctl.cmd status --json  → 输出人读表格（不是 JSON）
modelctl.cmd status -Json   → stdout 为空，exit 0（JSON 被入口脚本 $code 吞掉）
```

### 4.10 真机启动/停止实测（ops-lab，2026-11-24）

> 数据来源：`progress/local/qwen27b-verify.md`、`progress/local/swift-verify.md`（ops-lab 实测，启动命令是控制台 `tools\modelctl.cmd start/stop`，不是星巢 API；星巢 API 与真实后端的互通见 4.9）。
> 机器：AMD Radeon AI PRO R9700 31.9 GB / 30.8 GB RAM，Windows，控制台 v1.7.1。

**Qwen3.8-27B MXFP4（vLLM + radiance）**

| 项目 | 实测 |
| --- | --- |
| 启动 | 16:50:43 发起 → 16:57:15 就绪 = **6 分 32 秒**（容器 ~35s + 模型加载 40.8s + KV/引擎初始化 128.7s + 编译/cudagraph ~137s；冷启动常态，历史 7–10 分钟） |
| `/v1/models` | `{"id":"qwen3.8-27b","object":"model","owned_by":"vllm","root":"/models/qwen38-mxfp4-sharded","max_model_len":196608}` |
| `/health` | HTTP 200（vLLM 返回空 body，判据用 `/v1/models`） |
| `/v1/chat/completions`（流式中文） | 冷启首问 TTFT 5.11s / 总 11.48s / 5.4 tok/s；默认思考模式 TTFT 0.58s / 15.20s / 25.3 tok/s；热态 TTFT 0.29s / 3.50s / **16.6 tok/s**（`enable_thinking:false`，58 tokens） |
| 显存 / 温度 / 功耗 | **31.7–31.8 / 31.9 GB**；加载峰值 53°C / 119W，空闲 35–38°C / 40–52W；KV 缓存 207,288 tokens（196K 满上下文并发 1.05×） |
| 停止 | 17:03:54 → 17:04:00 = **7.8 秒**，8000 端口释放，显存回落 4.85 GB |
| 与星巢 180 秒上限 | **6m32s > 180s**：`POST /api/engines/qwen27b/start` 会先返回「启动超时…后端仍在加载」的中文错误（不杀进程），前端需轮询 `status?refresh=1` 等待真正就绪；Swift 的 50s 则在窗口内可正常返回 |

**Swift-1.5 IQ3_XXS（Strata 原生）**

| 项目 | 实测 |
| --- | --- |
| 启动 | 17:05:05 发起 → 17:05:55 就绪 = **50 秒**（历史热启动 27s；本次宿主 RAM 压力大偏慢） |
| `/v1/models` | `{"id":"swift-1.5-iq3_xxs","status":{"value":"loaded"},"meta":{"n_ctx":262144},"architecture":{"input_modalities":["text","image"],"output_modalities":["text"]}}` |
| `/health` | `{"status":"ok","max_context":262144,"model":"swift-1.5-iq3_xxs","images":true,"loaded":true,"service":"strata"}` |
| `/v1/chat/completions`（流式中文） | 首问 TTFT 4.04s / 16.59s / 15.4 tok/s；冷缓存请求 TTFT 25–37s（专家缓存/页缓存冷、读盘 330MB/s，非接口故障）；热态关思考 TTFT 0.48s / **1.81s / 29.9 tok/s** |
| 显存 / 内存 / 温度 | 显存 **27.4 / 31.9 GB**（引擎自报余 2.2GB）；宿主 RAM **30.4 / 30.8 GB（≈99%）**；49–50°C / 50W；进程树工作集 15.2GB |
| 停止 | 17:11:24 发起 → 17:11:25 完成（结束 supervisor + strata.exe + strata-vision.exe 共 4 个 PID） |
| 与星巢 180 秒上限 | 50s 在窗口内，`POST /api/engines/swift15/start` 可正常返回 `running:true`；启动后建议前端提示「先发一次预热请求」，否则前 1–3 问 TTFT 可能 25–37s |

**互斥与切换（同一实测）**

- Qwen 启动前经星巢 API `POST /api/engines/comfyui/stop {force:true}` 确认 ComfyUI 未运行（幂等）；Qwen 常驻 31.7GB 显存时任何 ComfyUI/SDXL（7–10GB）都会 OOM，必须互斥。
- Qwen `stop` 后显存回 4.85GB，再 `wsl --terminate` + 停 Ollama（约 10GB 显存）压到 1.9GB 基线，Swift 才能顺利启动 → 印证 `conflicts` 的「多占用方」提示与自动停止策略。
- 两个模型都验证了 `/v1/models` 的上下文（196608 / 262144）与星巢注册表一致，`status?refresh=1` 的 `maxContext` 与之一致（4.9）。

> 说明：本轮 ops-lab 用 `modelctl` 直接启停，没有走星巢 `POST /api/engines/{id}/start`（分工避免抢显卡），因此「真实启动后自动 upsert `qwen-local`/`swift-local`」未在真机验证；该逻辑已由假 modelctl 冒烟覆盖（含保留用户 apiKey/name/note、swift vision、contextWindow 262144）。等下次模型运行时用一条 `POST /api/engines/{id}/start`（幂等路径也会同步厂商）即可实测，无需重新加载模型。

### 4.11 安全与实现要点

- **无 shell 注入**：`spawn(exe, args[])`，参数逐项传递；模型 id、控制台 id 全部来自 `localModels.ts` 常量，URL 来自配置（只接受 http/https），用户输入不参与命令拼接。Windows 下 `.cmd` 必须经 `cmd.exe /d /s /c <ctl> <args...>` 启动（Node 直接 spawn `.cmd` 会 `EINVAL`），参数仍是数组项而不是拼接串。
- 控制台路径来自 `STARNEST_MODELCTL` / 配置 / 默认值；不会去扫描磁盘或联网。
- 只操作控制台自己管理的后端：stop 走 `modelctl stop`，从不 `taskkill` 控制台进程或 WSL 容器。
- 两个后端都只监听 `127.0.0.1`，无 API Key；厂商 `qwen-local/swift-local` 不写 apiKey，不上报任何遥测。

### 4.12 限制与下一步

1. **180 秒就绪上限**：vLLM 首次冷启动 7–10 分钟会超时（不杀进程）。下一步可把 waitMs 改成可配置（前端「继续等待」按钮），或改成 SSE 进度。
2. **控制台 JSON 输出 bug**：当前靠人读表格正则解析（锚点 `●/○ + id + :port + ctx`），控制台 UI 改版可能影响解析；已在 `/status?refresh=1` 的 `logTail` 明示回退来源，控制台修好后自动切 JSON。
3. **控制台操作锁**：若控制台 GUI/CLI 正在执行其它操作，start/stop 会返回「另一个操作正在进行」，星巢原样转成中文 5xx；可加重试按钮。
4. **瞬时状态**：控制台 `●` 可能来自端口上的其它进程（4.9 真实案例），因此以 HTTP `/v1/models` 为权威、控制台为补充。
5. **跨重启归属**：`owned/startedByStarNest` 只在本次后端会话内有效；重启星巢后模型仍在跑则显示 `owned:false`（不影响 stop/status，因为控制台才是 owner）。
6. **下一步**：启动进度的 SSE、显存/温度采集（控制台 `gpu` 命令）、把 `swift-local` 的视觉能力接到图像/视频页。
## 五、配置项一览

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `comfyDir` | 自动探测 | ComfyUI 根目录（含 `main.py`） |
| `comfyPython` | 自动探测（目录配套 venv） | Python 解释器绝对路径 |
| `comfyPort` | `8190` | 星巢默认端口（不改 ComfyUI 官方默认 8188；本机 8190 常有手动实例，注意别与外部实例冲突） |
| `comfyArgs` | `""` | 额外参数（不含 `--listen/--port`）；本机 CPU 版实测推荐 `--cpu --disable-auto-launch` |
| `blenderPath` | 自动探测 / `settings.blenderPath` | `blender.exe` 绝对路径 |
| `localModelCtl` | `C:\DSH_prj\R9700_model\控制台\tools\modelctl.cmd` | 本地模型控制台命令行入口；`STARNEST_MODELCTL` 优先 |
| `qwenBaseUrl` | `http://127.0.0.1:8000/v1` | Qwen3.8-27B 的 OpenAI 兼容地址 |
| `swiftBaseUrl` | `http://127.0.0.1:8080/v1` | Swift-1.5 的 OpenAI 兼容地址 |

## 六、自动探测规则（优先级从高到低）

**ComfyUI 目录**

1. 已保存的 `engine.config.comfyDir`
2. 环境变量 `COMFY_DIR` / `COMFYUI_DIR`
3. 常见位置：`G:\ComfyUI-CPU\ComfyUI`、`G:\ComfyUI`、`C:\ComfyUI`、`D:\ComfyUI`（存在但缺 `main.py` 会标记 `valid:false`）

**ComfyUI Python**

1. 已保存的 `engine.config.comfyPython`
2. 环境变量 `COMFY_PYTHON`
3. 与每个目录配套的 venv：`<dir>\venv\Scripts\python.exe`、`<dir>\..\venv\Scripts\python.exe`、`.venv`、`python_embeded\python.exe`（Linux/macOS 为 `venv/bin/python`）
4. PATH 中的 `python/python3`（标注「需已安装 ComfyUI 依赖」，优先级最低）

**Blender**

1. 已保存的 `engine.config.blenderPath`
2. 设置页 `settings.blenderPath`（老 3D 模块的配置，作为兜底来源）
3. 环境变量 `BLENDER_PATH` / `BLENDER_EXE`
4. 已知路径：`G:\Blender\blender-4.2.23-windows-x64\blender.exe`、`C:\Program Files\Blender Foundation\Blender 4.x\blender.exe` 等
5. PATH 中的 `blender`
6. 扫描常见安装根目录（`G:\Blender`、`C:\Program Files\Blender Foundation` 等）下的 `blender.exe` / `<版本号>\blender.exe`，版本号大的优先

Blender 候选会并行执行 `blender.exe --version` 读取版本（缓存 10 分钟）；ComfyUI 探测结果缓存 5 秒（配置/环境变量变化立即失效）。

## 七、进程、日志与生命周期

```
data/engines/logs/comfyui-<port>-20261124-130235-8iau.log
data/engines/logs/blender-20261124-130512-abcd.log
```

- 日志文件按「时间 + 短随机」命名，每次启动新建；自动只保留最近 30 份（同类前缀）。
- 内存另有 400 行环形缓冲，`status.logTail` 取最后 40 行；单行超过 800 字符会截断。
- ComfyUI 子进程 stdout/stderr 通过管道同时写入日志文件与环形缓冲（保留 ANSI 原始字节到文件；`logTail` 会去掉颜色控制符）；Python 强制 UTF-8，避免中文乱码。
- 停止用 `taskkill /PID <pid> /T /F` 结束进程树；随后轮询 PID 与端口，确认释放（最多 12 秒）。
- **退出清理**：后端进程退出（`exit` 事件）时只会结束「本会话自己 spawn 的」ComfyUI/Blender（同步 `taskkill`），外部实例绝不动。这是需求允许的会话级清理；进程归属只存在内存里，后端重启后原实例会被当作外部实例（`owned:false`）。
- 端口探测：`/system_stats` 能返回 `system.comfyui_version` 或 `devices` 才认定为 ComfyUI；否则若端口在 LISTEN 就按「被其它程序占用」报错。

## 八、前端对接说明（engine-ui）

前端已按本契约实现（`src/web/components/engines/engineApi.ts`），关键点：

```ts
// 页面每 3 秒轮询一次快照即可
const { config, engines } = await fetch('/api/engines').then((r) => r.json());

// 启动（全部可选；用当前配置时传 {}）
await fetch('/api/engines/comfyui/start', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
});

// 停止自己启动的；外部实例需要用户确认后 force
await fetch('/api/engines/comfyui/stop', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force: true }),
});

// 日志尾部
const { lines } = await fetch('/api/engines/comfyui/logs?lines=200').then((r) => r.json());
```

- 按钮可用状态建议：`running && owned` → 可停止；`running && !owned` → 停止按钮需二次确认并传 `force:true`（后端会先 `/interrupt` 再杀，可能结束用户手动启动的 ComfyUI，务必提示）。
- 启动按钮可禁用条件：`!installed`（未探到目录/python/blender）时仍可点，后端会用自动探测或返回中文错误，不会崩。
- `status.logTail`/`logs.lines` 都是纯字符串数组，可直接渲染；`version` 来自引擎自身（ComfyUI 为 `0.46.0`，Blender 为 `4.2.23`）。

**本地大模型（qwen27b / swift15）前端要点**：

- 快照 `GET /api/engines` 每 3 秒轮询没问题（本地模型只做轻量 HTTP 探测）；详情/统计页才用 `GET .../status?refresh=1`（**真实控制台约 2–4 秒**），点击后 loading 状态要留够。
- 启动 qwen27b/swift15 是长操作：**最多 180 秒**；按钮文案建议「启动中…（最多 3 分钟）」，期间可轮询 status；vLLM 首次冷启动可能超时报错但后台继续加载。
- 本地模型按钮不需要 `owned` 才能停止：停止走 `modelctl stop`，控制台才是 owner；`owned` 仅表示「本次后端会话由星巢启动」。
- ComfyUI 启动按钮在本地模型运行时后端会 `409`：前端可先弹确认「将先停止 Qwen/Swift」再带 `{force:true}` 重试；开始本地模型会自动停 ComfyUI，无需额外确认（后端已在 `stopped` 里回报）。
- `GET /api/engines/conflicts` 独立轮询做「显卡占用」提示条即可；`canStart.comfyui===false` 时给 ComfyUI 启动按钮加二次确认。
- 本地模型字段都可选读取：`contextTokens/vramGb/modelId/driver/maxContext/models/statusSource/gpuResident`；`lastError` 与 `logTail` 是中文，可直接展示。
- 自动接入的厂商 id 固定为 `qwen-local` / `swift-local`（`kind:'openai'`、无 API Key），设置中心里改名字/加 key 不会被下一次启动覆盖。
- 若后端版本较旧（404），前端已做降级预览；本模块交付后自动恢复，无需刷新。
- `GET /api/engines/config` 返回裸 `EngineConfig`（前端 `normalizeConfig` 兼容 `{config}` 包装）；`PUT` 返回更新后的裸配置，`engines` 为空数组时前端保留旧状态。
- 启动耗时提示：本机 CPU ComfyUI 实测 **9–21 秒**（冷/热缓存差异，均含自定义节点导入），页面文案可写「首次 10–60 秒」；90 秒仍无响应会返回 500 + 日志尾部。

## 九、真机测试记录（2026-11-24）

环境：Windows，Node v24.21.0；ComfyUI 0.46.0（`G:\ComfyUI-CPU`，venv Python 3.11.9 + torch 2.15.0+cpu）；Blender 4.2.23 LTS（`G:\Blender\blender-4.2.23-windows-x64`）。

| 验收项 | 命令 / 方式 | 结果 |
| --- | --- | --- |
| 类型检查 | `node node_modules/typescript/bin/tsc --noEmit` | **0 error** |
| 前端构建 | `node node_modules/vite/bin/vite.js build` | **成功**（≈4.3s，index JS 971.74KB / CSS 188.26KB） |
| 假引擎冒烟（含本地大模型） | `node scripts/smoke-engines.mjs` | **30/30 通过**（配置校验、detect、ComfyUI/Blender 生命周期、假 modelctl 下 qwen27b/swift15 的 start/stop/switch/status/logs、modelctl 缺失 409、status --json 表格回退、conflicts、ComfyUI↔本地模型互斥 409/force、厂商自动接入且保留用户 apiKey/name/note） |
| 真机冒烟 | `node scripts/smoke-engines.mjs --real` | **33/33 通过**（含真实 modelctl 只读解析与真实 4 项快照，不启动本地大模型） |
| 真实 ComfyUI（8195） | API `POST /comfyui/start` | 启动 **17.3s**（本次冷启动）→ `running:true`、`pid` 有效、`version:"0.46.0"`；`stop` **0.2s**，端口 8195 已释放；历史实测 9.3s（热）/ 21.1s（冷） |
| 真实 Blender（GUI） | API `POST /blender/start` | 启动 **2.8s** → `running:true`、`pid` 有效、`version:"4.2.23"`；`stop` 后进程结束（历史 1.6–2.6s） |
| 全量后端（临时 57377 + 临时 STARNEST_ROOT） | 真实 HTTP 走 `src/server/index.ts` | `GET /api/engines` 识别出 8190 上的外部 ComfyUI：`running:true, owned:false, version:"0.46.0"`；把配置切到 8195 后真实启动 **5.63s**（进程复用缓存，属热启动），`stop` **0.17s**，8195 释放；日志尾部含真实 ComfyUI 的 `Starting server` / `To see the GUI go to: http://127.0.0.1:8195` / `[星巢] ComfyUI 已就绪…` |
| **本地模型真实只读**（临时 57399 + 临时 `STARNEST_ROOT`） | 真实 `GET /api/engines`、`swift15/status?refresh=1`、`conflicts` | 4 项返回正确：`swift15 running:true pid:29396 port:8080 baseUrl:http://127.0.0.1:8080/v1 modelId:swift-1.5-iq3_xxs contextTokens:262144 vramGb:29 statusSource:"modelctl-table+http" maxContext:262144`；qwen27b 在 8000 被 mock 占用时正确判 `running:false`（不误报）；conflicts `occupants:[comfyui,swift15]`、`canStart.comfyui:false`。详见第四章 4.9 |
| 真实 Swift-1.5 API（只读） | `Invoke-RestMethod` `8080/v1/models` + `8080/health` | `id:swift-1.5-iq3_xxs`、`n_ctx:262144`、`architecture.input_modalities:[text,image]`；`/health`: `loaded:true, images:true, service:"strata", max_context:262144`。显存 27.4GB / 44–46°C / 53–58W |
| 真实控制台 status | `modelctl.cmd status` / `status --json` / `status -Json` | 控制台 v1.7.1：`status` 与人读表格一致；`--json` 被忽略（仍输出表格）、`-Json` stdout 为空（JSON 被 `modelctl.ps1` 的 `$code = Invoke-CliMain` 吞掉）→ 星巢自动回退表格解析 |
| 端口纪律 | `Get-NetTCPConnection -LocalPort 8188,8190,8195` | 8190 上用户原有实例（PID 25732）全程未动；8188 未使用；8195 测试后释放 |
| 本地大模型真实启停（ops-lab） | `modelctl start/stop` + `/v1/models` + `/v1/chat/completions` | **Qwen3.8-27B：启动 6m32s（冷，vLLM），停止 7.8s，显存 31.7/31.9GB，热态 16.6 tok/s**；**Swift-1.5：启动 50s，停止 1s，显存 27.4/31.9GB、宿主 RAM 30.4/30.8GB，关思考热态 1.81s/29.9 tok/s**。报告：`progress/local/qwen27b-verify.md`、`progress/local/swift-verify.md`；星巢侧只读互通见第四章 4.9 |

> 复现：`node scripts/smoke-engines.mjs --real`（脚本自动选择临时端口跑假引擎；真实 ComfyUI 固定 8195，Blender 用设置里的真实路径；真实控制台只做 `status` 只读解析，**不 start/stop 本地大模型**；结束自动停止进程与清理临时 root/日志）。

## 十、限制与已知问题

1. **Windows 专属实现**：停止用 `taskkill /T /F`、定位监听 PID 用 `netstat -ano`；Linux/macOS 只做了 `lsof`/进程组兜底，未真机验证（本项目当前只发布 Windows）。
2. **Blender GUI 需要交互桌面会话**：无桌面/远程无会话时 GUI 可能立即退出；启动接口会返回中文原因 + 日志尾部，此时可改用 `--background --version` 验证路径可用（冒烟脚本已内置该兜底分支）。本机桌面会话下 GUI 启动成功。
3. **外部实例归属只在本会话内**：`owned` 存在内存；后端重启后，之前由星巢启动、仍在运行的 ComfyUI 会被当成外部实例（`owned:false`，停止需 force）。如果希望跨重启接管，需要把 pid/port + 启动 token 持久化到 `data/engines/runtime.json`（下一步建议）。
4. **进程退出清理是会话级**：StarNest 后端退出时会同步杀掉「本会话自己启动」的引擎（符合需求），不是守护进程。
5. **没有崩溃自动重启 / 资源监控**：ComfyUI 崩溃只会体现在 `lastError`/`logTail`，需要用户手动重启；未采集 VRAM/CPU。
6. **启动等待上限 90 秒**：极慢磁盘 / 首次加载大量自定义节点可能超时；超时会杀掉本次 spawn 的进程并给日志尾部。本机热启动 5–10 秒。
7. **端口检查与 spawn 之间存在极小竞态**：极端情况下 spawn 后端口被抢占会以启动失败 + 日志返回，不会错误地认为成功。
8. **ComfyUI 日志文件只按数量保留 30 份**，没有按大小轮转；长时间运行的 stdout 会持续追加，磁盘紧张的用户可定期清理 `data/engines/logs/`。
9. **`--listen 127.0.0.1` 固定**：引擎只对本机开放（符合本地优先）；局域网共享需要用户自己加参数，但会被 `assertNoManagedFlags` 拦住 → 如需此能力应加专用配置项而不是放开参数。
10. 共享类型未增加 `owned` / 本地模型扩展字段（`EngineStatus` 保持最小集合）；前端如做严格类型校验，请按 `EngineStatusExtra` / `LocalModelStatusExtra` 的可选扩展读取（`src/server/services/engines/types.ts`）。
11. **本地大模型的 180 秒就绪上限**：vLLM 首次冷启动 7–10 分钟会先返回超时（进程不杀，仍在加载），前端需提示「可稍后刷新状态」；详见 4.12。
12. **控制台 `status --json` 在 v1.7.1 不可用**：星巢回退解析人读表格，控制台表格格式变化会导致状态解析失效（此时 `installed` 仍由控制台路径判断，running 由 HTTP 兜底）；控制台升级修好 JSON 后无需改星巢。
13. **本地模型状态有 3–5 秒缓存**：`GET /api/engines` / `conflicts` 轮询很快，但刚启停后立刻查可能延迟 1 个 tick 更新（stop 会主动失效缓存）。
14. **starNest 不持有本地模型进程**：所有 start/stop 都经 `modelctl`，`owned` 只是本会话标记；控制台 GUI 手动操作与星巢操作可能互相等待操作锁（控制台返回「另一个操作正在进行」时星巢透传中文错误）。

## 十一、常用命令

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'

# 类型 / 构建
& $node node_modules/typescript/bin/tsc --noEmit
& $node node_modules/vite/bin/vite.js build

# 假引擎冒烟（无副作用，临时 root 自动清理）
& $node scripts/smoke-engines.mjs

# 真机验收（真实 ComfyUI 8195 + Blender GUI，自动起停）
& $node scripts/smoke-engines.mjs --real

# 手工验证（后端 57301 由 lead 重启后生效）
curl http://127.0.0.1:57301/api/engines
curl -X POST http://127.0.0.1:57301/api/engines/comfyui/start -H "Content-Type: application/json" -d '{}'
curl "http://127.0.0.1:57301/api/engines/comfyui/status?refresh=1"
curl "http://127.0.0.1:57301/api/engines/comfyui/logs?lines=40"
curl -X POST http://127.0.0.1:57301/api/engines/comfyui/stop -H "Content-Type: application/json" -d '{}'

# 本地大模型（qwen27b / swift15）
curl "http://127.0.0.1:57301/api/engines/conflicts"
curl "http://127.0.0.1:57301/api/engines/qwen27b/status?refresh=1"
curl "http://127.0.0.1:57301/api/engines/swift15/status?refresh=1"
curl "http://127.0.0.1:57301/api/engines/qwen27b/logs?lines=100"
curl -X POST http://127.0.0.1:57301/api/engines/qwen27b/start        # 最长 180s，自动停 ComfyUI
curl -X POST http://127.0.0.1:57301/api/engines/qwen27b/switch       # 先停 ComfyUI/另一个本地模型再启动
curl -X POST http://127.0.0.1:57301/api/engines/qwen27b/stop
curl -X POST http://127.0.0.1:57301/api/engines/comfyui/start -H "Content-Type: application/json" -d '{"force":true}'  # 本地模型在跑时强制先停模型
```

## 十二、下一步建议

1. **跨重启接管**：把自启动实例的 `{engine,pid,port,startedAt,token}` 持久化，后端启动时用 `/system_stats` + pid 校验后恢复 `owned:true`，避免 dev watch 重启后误判外部实例。
2. **媒体模块联动**：`/api/media` 发现 ComfyUI 离线时可调用 `startComfy()` 自动拉起（需产品确认行为，避免后台偷偷起进程）。
3. **资源指标**：解析 `/system_stats` 的 `devices[].vram_total/vram_free` 暴露给工作台（当前只取了设备名与版本）。
4. **Blender 外部实例探测**：Windows 可用 `tasklist /v` 或窗口枚举识别用户自己的 Blender，状态页提示「检测到 1 个非星巢启动的 Blender（不会操作）」。
5. **日志查看增强**：支持 `?tail=1` 的 SSE/轮询增量（当前前端每 3 秒拉快照 + 手动刷新日志，已够用）。
6. **配置迁移**：允许把 `engine.config.blenderPath` 与 `settings.blenderPath` 双向同步（当前是「引擎配置优先，设置页兜底」，两处可能不一致）。
7. **本地模型启动进度**：把 180 秒轮询改成可配置 `waitMs` + 进度事件（或 SSE），vLLM 冷启动可让用户选择「继续等待」；同时可在启动期间直接 tail `modelctl` 日志/容器日志做进度展示。
8. **GPU 实测资源**：控制台 `gpu` 命令已能给出显存/温度/功耗，可解析后放进 `conflicts` 或 `/api/engines/{id}/status`（当前 `vramGb` 是控制台注册表的常驻估算值，不是实时值）。
9. **厂商探活联动**：本地模型启动/就绪后自动 `GET /api/providers` 测试 `qwen-local` / `swift-local` 的 `/v1/models` 可达性（目前只 upsert，不主动探活）；停止后可标注「provider 暂时离线」。
10. **控制台 JSON 修复跟踪**：若控制台升级把 `status --json` 修好（或加 `--json` 归一化），星巢无需改动会自动走 JSON 分支；建议给控制台提 issue 并保留表格回退至少一个版本。

## 附：ComfyUI 一键重启（2026-11-24 19:2x）
- POST /api/engines/comfyui/restart body 可选 {port}：内部 stopComfy(force) → 2.5s 冷却 → startComfyWithConflict，返回 {ok, restarted:true, status}；用于修复 KSampler Errno 22、显存异常。真机实测 14s。
- 引擎页 ComfyUI 卡新增「重启引擎」按钮（标题含用途说明）。

## 附：本地模型 provider 同步验收脚本（2026-11-24 20:1x）
- 
ode scripts/smoke-local-provider.mjs：在 8000 起 mock OpenAI 端点 → 调引擎 start（幂等路径）→ 验证 qwen-local provider 自动 upsert 且 prompt-enhance {providerId:'qwen27b'} 走本地端点（source=model）；--port 8080 --id swift15 验 Swift。脚本结束自动关 mock，不加载真实大模型，适合 32GB 内存机器的 CI/回归。
- 实测 6/6 通过；真机 Qwen 冷启动（6m32s）仍建议在空闲 ≥20GB 时补测。

## 附：GPU hang / 不可杀僵尸进程运维手册（2026-11-26 R50 实测）

**症状**：连续重负载（Wan2.2 i2v 227s）后 ROCm 上下文崩溃，ComfyUI 进程变为**不可杀僵尸**（`taskkill /F` 无效）并持续占用端口（8191），表现为所有任务超时、`/system_stats` 无响应。

**原因**：ROCm 在 Windows 上对长时间大显存解码（尤其 1280×704/49 帧一次 VAEDecode）不稳定；上下文崩后驱动层锁住进程，用户态无法回收。

**恢复步骤（按顺序）**：
1. **先保环境**：确认空闲物理内存 ≥12GB（用户远程控制优先），必要时停其它重引擎。
2. **换端口绕过**：`PUT /api/engines/config {comfyPort: 8192}` → 用新端口启动 ComfyUI，旧僵尸随后会自行退出。不要反复强杀僵尸（无效且耗时）。
3. **验证**：`GET http://127.0.0.1:8192/system_stats` 返回设备信息即恢复。
4. **预防**：视频生成默认用 832×480 + VAEDecodeTiled（见 `wan22-5b-i2v` 模板），避免 1280×704 单次大解码；每次重任务后冷却 30–60s。

**Errno 22 的真正根因（R50 修复）**：早期 `spawn` 用 `stdio:['ignore','pipe','pipe']`，后端重启会关闭 pipe 读端，仍在运行的 detached ComfyUI 下次写 stderr/tqdm 进度条时 `flush` 报 `OSError [Errno 22]`，表现为「每个 KSampler 都失败」。已改为子进程 stdout/stderr 直接写日志文件 fd（`fs.openSync(logFile,'a')` + `stdio:['ignore',fd,fd]`），日志尾部由 2s 定时器同步进 `state.recent`。实测重启后端后跑任务仍成功（5s），彻底解决。

**⚠️ 远程控制硬约束**：用户需全程远程查看，空闲内存底线 12GB；远程场景禁止实跑 Wan2.2/14B 视频生成，改用静态校验（见 AGENTS.md §8.6）。真实 GPU 出图只在用户明确允许且内存充足时做。

## 附：WHIRL · R9700 高速推理引擎（2026-11-26 R60–R62，评估/接入中）

**为什么**：用户指出 AMD R9700 有比 Ollama 更快的方案。GitHub 同卡实测：WHIRL 比 llama.cpp ROCm 快 79–81%（冷启动 20k token：17s vs 81s）。Ollama 底层是 llama.cpp，因此 WHIRL 有明显速度优势。

**定位**：WHIRL 只接受 `qwen35`/`qwen35moe` 架构 GGUF（27B 级），不支持 qwen3/qwen2.5vl。**不是 Ollama 的直接替换**，是互补的高速大模型引擎：
- 小模型（qwen3:4b / qwen2.5vl:3b 视觉）→ 继续走 Ollama（11434）
- 大模型（Qwen3.8-27B Q4_K_M）→ 走 WHIRL（8090，OpenAI 兼容 `/v1/chat/completions`）

**安装**：`C:/whirl/whirl-0.2.5.1-windows-x64`（Apache-2.0，原生 Windows C++/HIP，无需 WSL/Docker/ROCm SDK，路径需 ≤150 bytes）。模型 `G:/whirl-models/Qwen3.8-27B-UD-Q4_K_M.gguf`（15,764MB，unsloth，字节数与 HF 一致）。

**验证**：`whirl.exe devices` → `device 0: AMD Radeon AI PRO R9700 (gfx1201), 31.9 GiB [supported][default]`；驱动 32.0.32015.7029 满足 ≥32.0.31041.1004。首次加载会做 GPU kernel tuning（几秒，缓存到 `%LOCALAPPDATA%\whirl`）。

**启动服务**：`whirl-server.exe G:/whirl-models/Qwen3.8-27B-UD-Q4_K_M.gguf --port 8090 --device pci:3:0` → Base URL `http://127.0.0.1:8090/v1`。星巢里作为 `openai` kind provider 接入（本地端点可留空 Key）。

**⚠️ 显存互斥**（AGENTS.md §8.6）：WHIRL 27B 占 R9700 约 16–30GB 显存，与 ComfyUI 8191（SDXL/Wan）互斥——跑 WHIRL 前先停 ComfyUI，反之亦然。系统空闲内存底线 12GB 不变。

## 附：无控制台场景（笔记本 / 外部 OpenAI 兼容后端，2026-11-29 RTX 5080 实装）

**背景**：`modelctl.cmd` 是 R9700 那台桌面机负责拉起进程的壳。笔记本（或用 Ollama / LM Studio / vLLM / KVMem 自建端点）根本没有这个控制台，旧逻辑一律 409「请安装 R9700 模型控制台」，笔记本用户完全没法用。

**现在的行为**（`services/engines/localModels.ts`，`start/stop/switch` 三处都在无控制台分支里）：

| 操作 | 端点已在线 | 端点不在线 |
| --- | --- | --- |
| `start` | **接管**：探 `/v1/models`、`/health` → 同步到 `qwen-local` / `swift-local` 厂商 → 幂等返回 `ok:true, already:true`，日志写明「进程由外部管理」 | 409 中文原因 + hint（告诉你把端点跑起来再点启动，星巢会自动接管） |
| `stop` | 409 中文原因：端点仍在监听，但星巢没启动它，所以不代杀（提示去 Ollama 托盘 / 终端手动停） | **幂等成功** `ok:true, stopped:[]`（笔记本首次使用时的常态） |
| `switch` | 直接退化为 `start`（没有控制台就没有「切换」可言） | 同 `start` |

判定依据：`resolveModelCtlPath()` 指向的 `modelctl.cmd` 不存在 → 走 `adoptExternalEndpoint()`；否则维持原来的控制台流程。

**实测（RTX 5080 笔记本，2026-11-29）**：

```
POST /api/engines/qwen27b/start   → 409 {"error":"未找到本地模型控制台（modelctl.cmd）…","hint":"如果你的机器没有 R9700 模型控制台（例如 RTX 5080 笔记本…）…"}
POST /api/engines/qwen27b/stop    → ok:true（端口 8000 未监听，按幂等处理）
GET  /api/engines/qwen27b/status  → running:false / consoleOk:false / statusSource:unavailable
```

**注意**：接管的外部进程 `owned=false`，星巢不会在退出时杀掉它；显存预算仍按 `SPECS` 里的 `vramGb` 算（Qwen 28GB / Swift 27.4GB），16GB 笔记本上这两项只当「说明页」用。

### 附 2：ComfyUI pinned memory 与「空闲内存 ≥12GB」硬约束（2026-11-29 实装）

**问题**：ComfyUI 0.46 启动即把约 1/3 物理内存锁成 pinned memory（32GB 机器日志 `Enabled pinned memory 12887`）。
RTX 5080 笔记本实测：出图期间空闲物理内存 **中位 9.37GB / 最低 7.37GB**，破了 `AGENTS.md` §8.6 的 12GB 底线（问题在内存，不在显存——SDXL 只占 8.2GB 显存）。

**实测对照**（同机 sdxl-t2i 1024²/20 步）：

| 配置 | 出图期间空闲内存 | 热态出图 |
| --- | --- | --- |
| 默认（pinned memory 开） | 中位 9.37GB / 最低 7.37GB | 7.73s |
| `--disable-pinned-memory` | 17.3–17.5GB | 7.77s（噪声内） |

**现在的行为**（`services/engines/comfy.ts` → `startComfy`）：满足全部条件时**自动追加** `--disable-pinned-memory`，并在引擎日志写明原因：

1. 物理内存 **< 40GB**（大内存机器保留性能）；
2. 用户没在 `comfyArgs` 里显式写过 `--disable-pinned-memory` / `--fast-disk` / `--disable-fast-disk`；
3. ComfyUI 源码存在 `comfy/pinned_memory.py`（老版本不认这个参数，不能硬加）。

**关闭方式**：环境变量 `STARNEST_COMFY_ALLOW_PINNED=1`（整体不插手），或自己在 `comfyArgs` 写死参数。
**验证**：`GET /api/engines/comfyui/logs` 的「命令」行应看到 `--disable-pinned-memory`；`GET /api/engines/config` 的 `comfyArgs` 留空即走自动逻辑。

