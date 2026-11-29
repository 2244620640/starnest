# 本地推理引擎 · Ollama 本地大模型接入

> owner：本地推理引擎验证（ComfyUI + Ollama）
> 最后更新：2026-11-24（Ollama 静默安装 + qwen3:0.6b + 星巢 SSE 实测 + 双引擎并发）
> 状态：✅ **真机可用**：Ollama 0.40.17 已安装并自动启动，`qwen3:0.6b` 已拉取，GPU 加速实测 **100% GPU / 242 tok/s**；星巢 `ollama` 厂商已通过 API 写入并验证流式对话；与 ComfyUI 0.46.0（CPU）同时在线并发各跑一次成功。
> 相关成果图：`progress/local/ollama-chat.png`、`progress/local/local-engines.png`

---

## 1. 本次验证结论（真实数据）

| 项目 | 结果 |
| --- | --- |
| 安装 | OllamaSetup（1.73GB）`/VERYSILENT /NORESTART` 静默安装到用户目录，安装器自动创建开始菜单/启动项；`ollama serve` 监听 `127.0.0.1:11434` |
| 版本 | **0.40.17**（Windows x64） |
| 模型 | **qwen3:0.6b**（522MB，拉取耗时约 1 分钟，国内网络实测 20–44 MB/s） |
| GPU 加速 | **100% GPU**（`ollama ps`；R9700 上模型 4.31GB 全部驻留显存，context 32768） |
| 吞吐（GPU） | prompt **624 tok/s**、eval **242 tok/s**（qwen3:0.6b，短文本） |
| 星巢流式对话 | SSE 事件：19 段 `delta` + 129 段 `reasoning`（qwen3 思考过程）+ `usage` + `done`；首字 2.76s、总 2.85s；中文回复「我是星巢私人AI工作台的助手，服务旅行者。欢迎来到星巢！」 |
| 双引擎并发 | Ollama 对话 2.62s 完成的同时，ComfyUI（0.46.0 CPU）627ms 出图成功，两者互不阻塞 |
| 厂商写入 | 通过 `PATCH /api/providers/ollama` 写入 `baseUrl=http://127.0.0.1:11434`、models 含 `qwen3:0.6b`（未直接改数据库） |

> 小模型说明：qwen3:0.6b 适合验证链路与低配/快速响应；中文知识、指令遵循明显弱于 7B+ 模型。日常对话建议再拉 `qwen3:8b`（约 5GB）或 `llama3.2:3b`。

---

## 2. 安装（Windows）

### 2.1 一键静默安装（本次使用的方式）

```powershell
# 1) 下载官方安装器到 .tmp（curl 若报 schannel 吊销检查失败，加 --ssl-no-revoke）
curl.exe --ssl-no-revoke -L --fail -o .tmp\OllamaSetup.exe https://ollama.com/download/OllamaSetup.exe

# 2) 静默安装（Inno Setup 参数；安装到 %LOCALAPPDATA%\Programs\Ollama，无需管理员）
Start-Process .tmp\OllamaSetup.exe -ArgumentList '/VERYSILENT','/NORESTART','/SUPPRESSMSGBOXES' -Wait

# 3) 确认安装 + 启动
& "$env:LOCALAPPDATA\Programs\Ollama\ollama.exe" --version
& "$env:LOCALAPPDATA\Programs\Ollama\ollama.exe" serve     # 前台启动（或由托盘 app 自动拉起）
```

- 安装器会创建启动项 `Ollama.lnk`（shell:startup），登录后自动启动托盘 + 本地服务；
- 需要开机服务化可选：`ollama app.exe` 托盘常驻即可，官方不提供 Windows 服务安装；
- 默认监听 `127.0.0.1:11434`，只允许本机访问（安全默认）；要局域网访问用环境变量 `OLLAMA_HOST=0.0.0.0:11434`（不建议裸奔）。

### 2.2 目录与环境变量

| 内容 | 默认位置 / 变量 |
| --- | --- |
| 程序 | `%LOCALAPPDATA%\Programs\Ollama\`（`ollama.exe`、`ollama app.exe`） |
| 模型权重 | `<用户名>\.ollama\models\`（可改 `OLLAMA_MODELS`） |
| 服务端口 | `127.0.0.1:11434`（可改 `OLLAMA_HOST`） |
| 日志 | 托盘菜单 → View logs（`%LOCALAPPDATA%\Ollama\server.log`） |
| 卸载器 | `%LOCALAPPDATA%\Programs\Ollama\unins000.exe` |

---

## 3. 模型管理

```powershell
$ollama = "$env:LOCALAPPDATA\Programs\Ollama\ollama.exe"

& $ollama pull qwen3:0.6b        # 本次使用：522MB，链路验证首选
& $ollama pull qwen3:8b          # 日常中文对话推荐（约 5GB，32G 显存轻松）
& $ollama pull llama3.2:3b       # 备选（英文/通用）
& $ollama pull qwen2.5:0.5b      # 网络差/极小体积兜底（约 400MB）

& $ollama list                   # 已安装模型
& $ollama ps                     # 正在加载的模型 + PROCESSOR（100% GPU / 100% CPU）+ 显存占用
& $ollama rm qwen3:0.6b          # 删除模型（释放磁盘）
& $ollama show qwen3:0.6b        # 模型参数/模板
```

- 拉取慢时可重试（断点续传）；国内网络本次实测 522MB 约 1 分钟；
- 验证服务：`curl http://127.0.0.1:11434/api/tags` 应返回 `{"models":[...]}`；
- 首次推理会加载模型（本次 ~1.7s 冷加载），之后常驻显存/内存；`OLLAMA_KEEP_ALIVE` 可控制驻留时间（默认 5 分钟）。

---

## 4. 接入星巢（通过 API 写厂商，不改数据库）

星巢内置 `ollama` 预设（`kind: ollama`，网关直接走 `POST {baseUrl}/api/chat` 流式）。安装模型后需要把真实模型 id 写进厂商配置：

```powershell
# 1) 读取现有厂商（拿到 models 数组，避免覆盖已有模型）
$providers = Invoke-RestMethod http://127.0.0.1:57301/api/providers
$ollama = $providers | Where-Object { $_.id -eq 'ollama' }

# 2) 把新模型加进去（本次已执行，结果 models = qwen3:0.6b, qwen3:8b, llama3.2:3b, deepseek-r1:7b）
$models = @(@{ id='qwen3:0.6b'; label='Qwen3 0.6B 本地'; capabilities=@('chat') }) + @($ollama.models)
$body = @{ baseUrl='http://127.0.0.1:11434'; enabled=$true; models=$models } | ConvertTo-Json -Depth 6
Invoke-RestMethod -Uri http://127.0.0.1:57301/api/providers/ollama -Method Patch -ContentType 'application/json' -Body $body
```

- 之后在「设置 → 模型与厂商 → Ollama（本地）」或对话页模型选择器即可看到 `Qwen3 0.6B 本地`；
- 前端/接口通话模型 id 必须与 `ollama list` 完全一致（含 tag，如 `qwen3:0.6b`）；
- 聊天接口无需 API Key（本地）；若改端口，同步改 `baseUrl`。

### 4.1 星巢对话接口实测（SSE）

```powershell
# 建会话（providerId=ollama, model=qwen3:0.6b）
$conv = Invoke-RestMethod -Uri http://127.0.0.1:57301/api/conversations -Method Post -ContentType 'application/json' `
  -Body (@{ title='本地 Ollama 测试'; providerId='ollama'; model='qwen3:0.6b' } | ConvertTo-Json)

# 流式对话（SSE，逐事件返回）
curl.exe -N -X POST http://127.0.0.1:57301/api/chat/stream -H "Content-Type: application/json" `
  -d "{\"conversationId\":\"$($conv.id)\",\"providerId\":\"ollama\",\"model\":\"qwen3:0.6b\",\"content\":\"你好！请用中文简单介绍一下你自己\"}"
```

事件顺序：`meta`（conversationId/messageId）→ 若干 `reasoning`（qwen3 思考，可能没有）→ 若干 `delta`（正文增量）→ `usage`（token 统计）→ `done`（完整 content）。本次实测：`delta=19`、`reasoning=129`、`done ✓`、中文回复、2.85s。

> 若回复看起来「空」：qwen3 这类推理模型可能把 token 都花在 `reasoning` 上（默认思考模式），调大 `maxTokens` 或换非推理模型；星巢前端会把思考过程折叠显示。

---

## 5. 双引擎并发

同一台机器（R9700 / 32G）同时跑：

- Ollama：`qwen3:0.6b` GPU 推理对话；
- ComfyUI：`G:\ComfyUI-CPU` 的 0.46.0（CPU 模式，端口 8188）LoadImage→SaveImage 回环。

两者都通过星巢 `/api/chat/stream` 与 `/api/media/image` 各跑一次：**ComfyUI 627ms 出图、Ollama 2.62s 完成中文回复，互不阻塞**（实测数据见 `progress/local/local-engines.png`）。

> 说明：Ollama 走 GPU、ComfyUI 走 CPU，显存/内存不冲突；若 ComfyUI 也切 GPU（ROCm/ZLUDA），二者会争抢显存，建议用 ComfyUI 的 `--reserve-vram` 或排队错峰。

---

## 6. 故障排查

| 现象 | 处理 |
| --- | --- |
| `无法连接 127.0.0.1:11434` | `ollama serve` 没起：托盘图标退出后重开，或命令行启动；查端口 `Get-NetTCPConnection -LocalPort 11434` |
| `ollama pull` 卡住/超时 | 网络问题：重试（断点续传）、换镜像/代理；国内下载慢可先拉 0.5B 小模型；磁盘需 ≥5GB 余量 |
| 拉取报 `file does not exist` / 403 | 模型名不对（要带 tag，如 `qwen3:0.6b`）或该 tag 已下架；`ollama list` 确认 |
| 聊天返回「模型不存在」 | 星巢厂商 models 里没有该 id：PATCH `/api/providers/ollama` 补上（见第 4 节） |
| 回复为空/只有思考 | qwen3 思考模式占用 token：调大 `maxTokens`、换 `llama3.2:3b` / 非推理模型 |
| 推理很慢（`ollama ps` 显示 100% CPU） | GPU 未加速：更新 Ollama 到最新版（Windows AMD 走自带 ROCm/Vulkan 后端），确认显卡驱动；32G 显存建议 7B fp16 以内 |
| 显存被 Ollama 长期占用 | 默认 5 分钟自动卸载；`ollama ps` 看 `UNTIL`，或设置 `OLLAMA_KEEP_ALIVE=0`（立即卸载）/`-1`（常驻） |
| 端口冲突 | `OLLAMA_HOST=127.0.0.1:11435` 启动，并同步改星巢厂商 baseUrl |
| 被防火墙/代理拦截 | Ollama 只需本机回环；系统代理若开启全局模式，为 `127.0.0.1`/`localhost` 加直连例外 |
| 服务日志 | 托盘 → View logs；或 `%LOCALAPPDATA%\Ollama\server.log` |

---

## 7. 卸载 / 关闭

```powershell
# 停掉托盘与服务：托盘图标右键 Quit Ollama；或结束进程
Stop-Process -Name 'ollama app','ollama' -Force -ErrorAction SilentlyContinue

# 官方卸载器（静默）
& "$env:LOCALAPPDATA\Programs\Ollama\unins000.exe" /VERYSILENT /NORESTART

# 手动清理模型（卸载器默认保留模型，避免误删几十 GB）
Remove-Item "$env:USERPROFILE\.ollama" -Recurse -Force      # 全部模型/日志，确认不需要再删

# 删除启动项（安装器创建的）
Remove-Item "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\Ollama.lnk" -ErrorAction SilentlyContinue

# 星巢侧：删除厂商（或仅禁用）
Invoke-RestMethod -Uri http://127.0.0.1:57301/api/providers/ollama -Method Delete
```

---

## 8. 当前状态与下一步

- **当前保持可用**：Ollama `127.0.0.1:11434` 在线，`qwen3:0.6b` 已安装（GPU 加速），星巢 `ollama` 厂商 enabled、models 含实际 id；对话页有演示会话「【本地 Ollama】qwen3:0.6b 真机测试」（`progress/local/ollama-chat.png`）。
- **下一步建议**：
  1. 拉 `qwen3:8b` / `qwen2.5:7b` 做日常中文对话对比（32G 显存可全 GPU）；
  2. 星巢设置页加「Ollama 模型自动发现」：调 `/api/tags` 同步模型列表，免手工 PATCH；
  3. 对话页显示 `ollama ps` 的 GPU/CPU、tok/s 指标（模型页/状态条）；
  4. 与 ComfyUI 的 GPU 模式一起跑时做显存排队策略（目前 ComfyUI 为 CPU，Ollama 独占 GPU）。
- 相关文档：ComfyUI 侧见 `docs/modules/comfyui.md`；本地引擎状态图见 `progress/local/local-engines.png`。

---

## 9. 星巢设置页联动（2026-11-24 第 7 轮，settings 模块交付）

设置中心已接入本地引擎体验，本文件前面「下一步建议 2（自动发现模型）」已完成：

1. **模型与厂商 → 本地厂商行「同步本地模型」**：仅 Ollama / 本机 OpenAI 兼容端点（LM Studio / vLLM）显示。流程：`POST /api/providers/:id/test`（Ollama 分支返回 `status.models` 实际已安装模型，并新增 `version` 字段）→ 合并去重（保留已有自定义、label 用模型名、能力按名字推断）→ `PATCH /api/providers/:id {models}` → toast + 刷新全局模型。实测：Ollama 在线时同步 2 个实际模型，配置里 4 个模型全部保留（新增 0 / 更新 2）。
2. **测试结果 chip**：本地厂商测试成功后追加显示 `status.message`（如「Ollama 在线，已安装 2 个模型」），失败显示错误。
3. **新「本地引擎」小节**（设置左侧导航）：Ollama 状态卡（在线/离线、`v0.40.17` 版本、已安装模型 chips、`ollama serve` / `ollama pull qwen3:0.6b` / GPU 提示、重新检测、同步模型）与 ComfyUI 状态卡（在线/离线、版本、模板/checkpoint/队列、显存、重新检测）并列，进入小节自动检测一次。
4. **后端配套**：`src/server/routes/providers.ts` 对 Ollama 测试补 `version`（读 `/api/version`，失败静默）；其余接口未改。
5. **已知限制**：同步只增不删（远端已删除模型不会从配置移除，避免误删自定义）；Ollama 需先启动服务（`ollama serve` / 托盘）才能同步；ComfyUI 与本服务同时占用显存时的排队策略仍未做。
6. 相关截图：`progress/pages/settings.png`（本地引擎小节 + 同步 toast）。

## 附：Qwen 本地小模型（2026-11-26 R59）

Ollama（`C:/Users/<用户名>/AppData/Local/Programs/Ollama/ollama.exe`，服务需 `ollama serve` 常驻）已装模型：

| 模型 | 大小 | 用途 | 星巢能力 |
| --- | --- | --- | --- |
| qwen3:0.6b | 0.5GB | 极速小对话 | chat |
| qwen3:4b | 2.5GB | 轻量对话 | chat |
| qwen3:8b | 4.9GB | 主力对话 | chat |
| qwen2.5vl:3b | 3.2GB | **视觉**（读图 / 图片理解） | chat + vision |
| llama3.2:3b / deepseek-r1:7b | — | 兼容保留 | chat / chat+reasoning |

已注册进 `ollama` provider（`PATCH /api/providers/ollama`）。`inferLocalModelCapabilities` 自动把 `qwen.*vl` 识别为 vision，可在对话页 ModelPicker 直接选视觉模型传图。

## 附：R9700 更快推理引擎 WHIRL（2026-11-26 R60，评估中）

用户指出 AMD R9700（gfx1201）有比 Ollama 更快的方案。GitHub 实测（同卡）：

| 方案 | 特点 | R9700 实测 |
| --- | --- | --- |
| **WHIRL**（tsaipifong/whirl-llm，Apache-2.0） | 原生 Windows C++/HIP，无需 WSL/Docker/ROCm SDK；OpenAI API `/v1/chat/completions` | 比 llama.cpp ROCm **快 79–81%** |
| hipml | Rust HIP kernels | prefill +17%，仅 27B |
| llama-cpp-rdna-boosts | llama.cpp fork | prefill +33–74% |

**关键约束**：WHIRL 只接受 `qwen35`/`qwen35moe` 架构 GGUF（27B 级，如 Qwen3.8-27B Q4_K_M），**不支持** qwen3:4b / qwen2.5vl:3b。所以它是**互补的高速大模型引擎**，不是 Ollama 的直接替换：小模型走 Ollama，大模型走 WHIRL。

已验证：`whirl.exe devices` 正确识别 `AMD Radeon AI PRO R9700 (gfx1201), 31.9 GiB [supported][default]`；驱动 32.0.32015.7029 满足要求。WHIRL 装在 `C:/whirl/whirl-0.2.5.1-windows-x64`（路径需 ≤150 bytes）。qwen35 GGUF 下载后作为 OpenAI 兼容 provider 接入（端口 8090）。
