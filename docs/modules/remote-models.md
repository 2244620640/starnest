# 本地大模型部署与真机验收（remote-models）

> owner：ops-lab（本地模型真机启停与端到端验收）
> 最后更新：2026-11-24 17:1x（Qwen3.8-27B / Swift-1.5 双后端真机拉起 + 接口验收；星巢引擎 API 联调**等待 qwen-engine 交付**）
> 状态：**✅ 两个后端均可真实启停、OpenAI 兼容接口实测可用；GPU 已恢复为 ComfyUI（8191）可用状态。**
> 相关文件：控制台 `C:\DSH_prj\R9700_model\控制台`（v1.7.1，PowerShell 5.1）
> 证据：`progress/local/qwen27b-verify.png`、`progress/local/swift-verify.png`（另有同名 `.md` 源文）

---

## 1. 两个后端总览（唯一事实来源：`控制台\config\models.json`）

| 项 | Qwen3.8-27B MXFP4 | Swift-1.5 IQ3_XXS |
|---|---|---|
| 控制台 id | `qwen38-27b-vllm` | `strata-swift-15` |
| 引擎 / 形态 | vLLM + radiance，WSL2 Docker（原生 Linux 容器） | Strata（`strata.exe`），**原生 Windows** 进程 |
| OpenAI 端点 | `http://127.0.0.1:8000/v1` | `http://127.0.0.1:8080/v1` |
| 模型 id（API `model`） | `qwen3.8-27b` | `swift-1.5-iq3_xxs` |
| 上下文 | **196,608（192K）**（模型上限 262,144） | **262,144（256K）** |
| KV / 推测解码 | fp8 KV · dflash ×7（草稿模型 w4a16） | int8 KV · MTP ×4（min-p 0.50）· `--spec 6` |
| 显存占用（实测） | **~28 GB**（引擎自报加载 16.81 GiB + KV 8.8 GiB） | **~27.4 GB**（引擎自报剩余 2.2 GB） |
| 内存占用（实测） | WSL VM 占用宿主 RAM（pinned 2.37 GiB + 页缓存） | 进程树工作集 ~15 GB，宿主 RAM 总计 ~30 GB |
| 权重 | 21.1 GB（主权重 19.8 GB 5 shards + 草稿 1.3 GB，Quark MXFP4） | 83.8 GB（GGUF 76.0 + MTP 6.9 + 视觉 0.9）+ 专家包 44.5 GB 按需映射 |
| 启动耗时（实测） | **6 分 32 秒**（冷启动，`modelctl` 口径） | **50 秒**（本次；历史热启动 27 s） |
| 停止耗时（实测） | 7.8 秒 | 2.4 秒 |
| 自带网页界面 | `http://127.0.0.1:8000/docs`（Swagger） | `http://127.0.0.1:8080/?lang=zh` |
| 视觉 | 内置（27 层，hidden 1152） | mmproj（CPU 卸载） |
| 并发 | `--max-num-seqs 8`；192K 满上下文 KV 只够 **1.05 路** | 专家缓存 + MTP，实测并发未压测 |

**单卡互斥是硬约束**：32 GB 显存同一时间只能常驻一个（且不能和 ComfyUI GPU 同时跑）。

---

## 2. 控制台命令行速查（`tools\modelctl.cmd`，PowerShell 5.1）

```bat
tools\modelctl.cmd                        :: 状态（默认）
tools\modelctl.cmd status                 :: 两个后端状态 + 显卡
tools\modelctl.cmd ls                     :: 列出模型 id
tools\modelctl.cmd doctor [<id>]          :: 环境体检（运行时/文件/端口/依赖；不加载模型）
tools\modelctl.cmd info <id>              :: 详情（进程/内存/profile/容器/模型实参）
tools\modelctl.cmd gpu                    :: 显存/温度/功耗/PCIe
tools\modelctl.cmd start <id> [-TimeoutSec N] [-NoWait]   :: 启动并等待就绪（自动停其它）
tools\modelctl.cmd stop <id> | stop all   :: 停止
tools\modelctl.cmd switch <id>            :: 切换（先停其它再启动）
tools\modelctl.cmd restart <id>           :: 重启
tools\modelctl.cmd chat [<id>] "问题"      :: 一次性问答（省得自己拼 HTTP）
tools\modelctl.cmd logs <id> [-Follow]    :: 看日志
tools\modelctl.cmd reconfigure <id>       :: 从模板重建 Strata 运行配置
```

退出码：`0` 成功 / `1` 失败 / `2` 用法错误 / `3` 未就绪。
`modelctl.cmd start` 默认按 `models.json` 的 `readyTimeoutSec` 等（Qwen 1800 s、Swift 1500 s）；**单卡互斥**由 `settings.json` 的 `singleResident:true` 保证——启动一个会先停另一个。
注意：**没有 `status --json`**（CLI 只输出人类可读文本；需要 JSON 时用 `info`/`gpu` 的文本解析或直接打 HTTP）。

---

## 3. Qwen3.8-27B MXFP4（vLLM + radiance，WSL2 Docker）

### 3.1 启动链路

```
modelctl.cmd start qwen38-27b-vllm
  → Ensure-WslKeepalive: Start-Process wsl.exe -d QwenUbuntu -- sleep infinity（隐藏窗口，钉住发行版）
  → systemctl reset-failed radiance.service        （清掉上次失败的 StartLimit 状态）
  → wsl.exe -d QwenUbuntu -- systemctl start radiance.service
  → radiance.service (Type=simple) 执行 C:\DSH_prj\R9700_model\Qwen3.8_27B_Q4\deployment\start.sh
  → 前台 docker run --rm --name radiance ... -p 8000:8000 <镜像> <vLLM 参数>
  → 轮询 GET http://127.0.0.1:8000/v1/models 直到返回模型 id
```

关键参数（`deployment\start.sh` 里是**字面量**，控制台用正则解析，改动要保留写法）：

```
--model /models/qwen38-mxfp4-sharded --quantization quark --served-model-name qwen3.8-27b
--max-model-len 196608 --max-num-seqs 8 --gpu-memory-utilization 0.85 --kv-cache-memory-bytes 9448928051
--kv-cache-dtype fp8 --attention-backend R4D_HYBRID --max-num-batched-tokens 2048 --enforce-eager
--enable-auto-tool-choice --tool-call-parser qwen3_xml --reasoning-parser qwen3 --enable-prefix-caching
--speculative-config {"method":"dflash","model":"/models/qwen38-dflash2-w4a16","num_speculative_tokens":7,...}
```

- 镜像：`ghcr.nju.edu.cn/slybase/vllm-sly-radiance:1.12.0-rocm10.1`（缺失时 start.sh 自动 `docker pull`，最多 3 次）
- 权重运行副本：`/opt/radiance/models`（ext4，**优先**）；项目目录 `C:\DSH_prj\R9700_model\Qwen3.8_27B_Q4\models` 只是同步源（`deployment/sync-models.sh`）
- WSL 发行版：`QwenUbuntu`；systemd 单元：`radiance.service`；容器：`radiance`
- 停止：`systemctl stop radiance.service`，失败则 `docker rm -f radiance`，再等 8000 端口释放

### 3.2 健康检查

| 检查 | 判据 |
|---|---|
| 就绪 | `GET http://127.0.0.1:8000/v1/models` 返回 `data[0].id == qwen3.8-27b`（`max_model_len:196608`） |
| `/health` | HTTP 200，body 为空字符串（vLLM 特性，正常） |
| 运行中 | `wsl -d QwenUbuntu -- systemctl is-active radiance.service` = `active` |
| 遥测 | `/metrics`（Prometheus：`vllm:*`，含 TTFT、KV 占用、推测解码接受率） |
| 显存 | 控制台 `modelctl gpu`（Windows 侧汇总）/ vLLM 启动日志的 `Initial free memory` |

### 3.3 日志路径

| 类型 | 路径 |
|---|---|
| 控制台模型日志 | `控制台\logs\model-qwen38-27b-vllm.log`（`systemctl start` 的 stdout/stderr） |
| 引擎真实日志 | `wsl -d QwenUbuntu -- journalctl -u radiance.service -f` |
| 容器日志 | `wsl -d QwenUbuntu -- docker logs -f radiance` |
| 控制台总日志 | `控制台\logs\console.log` |

### 3.4 已知坑（本次实测）

1. **WSL 一开机就自动拉起模型**：`radiance.service` 是 `enabled`（`WantedBy=multi-user.target`）。任何 `wsl -d QwenUbuntu ...`（包括 `modelctl doctor`、`modelctl info`）都会启动发行版 → systemd 自动 start → 显卡被占。**要真正冷启动计时，先 `wsl --terminate QwenUbuntu`**。
2. **WSL 需要常驻会话**：没有 `wsl.exe` 会话时 WSL 会自己关机、unit 随之停止。控制台用隐藏 `wsl.exe -d QwenUbuntu -- sleep infinity` 保活（`settings.json` 的 `vllmKeepalive:true`）。
3. **`docker run -d` 在这套 WSL2 上静默 exit 255**：单元必须是 `Type=simple` + 前台 `docker run`，不要改。
4. **`StartLimitIntervalSec=900 / StartLimitBurst=3`**：连续失败 3 次后 `systemctl start` 直接 failed；控制台会 `reset-failed`，手工排障也要先 reset。
5. **9p 读权重会卡死**：18 GiB 检查点走 9p 可能进不可中断 IO（Windows 睡眠/恢复后尤其），会把整个 WSL VM 卡到 `WSAETIMEDOUT`。权重必须走 ext4 运行副本。
6. **启动慢是常态**：容器 ~35 s + 模型加载 41 s + KV/引擎初始化 129 s + 编译/cudagraph 捕获 ~2 min ≈ 6–10 分钟。等待期间 8000 可能已由 `wslrelay` 监听但 API 未就绪，**端口被占不等于冲突**。
7. **满上下文并发只有 1.05 路**：`GPU KV cache size: 207,288 tokens`，长上下文场景等于单并发。
8. **思考模式**：默认 reasoning；不传 `chat_template_kwargs:{"enable_thinking":false}` 且 `max_tokens` 小时会只出思考、`content:null`。
9. **WSL 内没有 `rocm-smi`**：`rocm-smi` 报 `Driver not initialized (amdgpu not found in modules)`——WSL2 走 `/dev/dxg` 直通，没有 amdgpu 内核模块。显存只能用 Windows 侧计数器或 vLLM 日志。
10. **冷启动后第一次 decode 很慢**（TTFT 5.1 s），第 2 次起恢复正常（0.29–0.58 s）。

---

## 4. Swift-1.5 IQ3_XXS（Strata，原生 Windows）

### 4.1 启动链路

```
modelctl.cmd start strata-swift-15
  → pythonw.exe "%USERPROFILE%\AppData\Local\Strata\terminal\current\strata.py" serve
        --profile %LOCALAPPDATA%\Strata\install\strata-swift-iq3_xxs.json
        --host 127.0.0.1 --port 8080
  → pythonw（无控制台，隐藏启动）拉起 strata.exe 引擎 + strata-vision.exe（视觉）
  → 轮询 GET http://127.0.0.1:8080/v1/models 直到返回 swift-1.5-iq3_xxs
```

Profile（唯一权威启动参数，由模板 `控制台\config\profiles\strata-swift-iq3_xxs.template.json` 生成）：

```
--pack <项目>\models\packs\swift-iq3_xxs        --native ...\swift-IQ3_XXS\*.gguf（70.7 GB）
--ple-gguf <同一 GGUF>                          --expert-profile ...\Strata\terminal\0.1.54\data\expert-profile.bin
--expert-cache auto --prefill auto              --spec 4 --spec-min-p 0.5
--mtp ...\models\mtp\rt                         --max-context 262144 --kv int8
--resident-experts --vision                     （视觉 mmproj，CPU 卸载）
```

- 引擎版本：Strata Terminal **0.1.54**（`%LOCALAPPDATA%\Strata\components\engine\0.1.54-windows-x86_64-hip-rx9070\`）
- 停止：结束 supervisor（pythonw/python）+ `strata.exe` + `strata-vision.exe` 进程树，等 8080 释放
- 项目搬家/引擎升级后：`modelctl.cmd reconfigure strata-swift-15` 重建 profile（自动备份到 `控制台\backups\`）

### 4.2 健康检查

| 检查 | 判据 |
|---|---|
| 就绪 | `GET http://127.0.0.1:8080/v1/models` 返回 `data[0].id == swift-1.5-iq3_xxs`（`meta.n_ctx:262144`、`status.value:loaded`） |
| `/health`（Strata 专有） | `{"status":"ok","max_context":262144,"model":"swift-1.5-iq3_xxs","images":true,"loaded":true,"service":"strata"}` |
| 遥测 | `/metrics` 返回 **JSON**（`live/engine/hardware/requests/totals/conversation_cache`），含 `vram_free_mib`、专家缓存、MTP 接受率 |
| 进程 | `modelctl info strata-swift-15` 看 3 个进程 + 内存 |
| 网页界面 | `http://127.0.0.1:8080/?lang=zh` |

### 4.3 日志路径

| 类型 | 路径 |
|---|---|
| 引擎运行日志（权威） | `%LOCALAPPDATA%\Strata\install\strata-swift-iq3_xxs.log` |
| 控制台模型日志 | `控制台\logs\model-strata-swift-15.log`（pythonw 无 stdout，内容少） |
| 运行配置 profile | `%LOCALAPPDATA%\Strata\install\strata-swift-iq3_xxs.json` |

### 4.4 已知坑（本次实测）

1. **profile 是产物不是源码**：不要手改 install 下的 json，改模板 + `reconfigure`。
2. **必须杀整棵进程树**：只杀 `pythonw` 会留下 `strata.exe`/`strata-vision.exe` 继续占卡。
3. **启动后要预热**：本次启动后前 1–3 次请求 TTFT **25–37 秒**（`/metrics` 里 `first_engine_token_s` 同样 25–37 s，`hardware.disk_read_mb ≈ 330 MB/s`），是专家缓存/页缓存冷 + 读盘；预热一次后 TTFT 0.09–0.48 s、速度 30–56 tok/s。
4. **思考模式**：同样输出 `delta.reasoning_content`；不关思考且 `max_tokens` 小时正文为空。
5. **内存比显存更极限**：宿主 RAM 30.8 GB，Swift 运行期用掉 ~30.4 GB（进程树工作集 15.2 GB + 页缓存），Windows 已启用内存压缩；此时宿主只剩 ~0.9 GB 空闲。
6. **视觉 CPU 卸载**：mmproj 在 CPU，图片理解可用但吃 CPU/内存。
7. 就绪前 8080 不监听（连接直接断开），健康探测要容忍失败。

---

## 5. 互斥关系：两个模型 + ComfyUI GPU + Ollama

### 5.1 结论

**必须互斥，且调度器要在外部强制**（不能指望 ComfyUI 自己发现显存不足）。

| 组合 | 实测结果 | 原因 |
|---|---|---|
| Qwen(8000) + Swift(8080) | ❌ 不可能同时常驻 | 28 + 27.4 GB > 31.9 GB；控制台 `singleResident` 启动时先停另一个 |
| Qwen/Swift + ComfyUI GPU(8191) | ⚠️ **ComfyUI 服务能启动（17 s），但一旦加载 SDXL 就会崩/卡** | 模型常驻时宿主 RAM 仅剩 0.9 GB、显存只剩 ~2.2 GB；SDXL 需 ~7–10 GB 显存 |
| Qwen/Swift + Ollama(`qwen3:8b`) | ❌ 冲突 | Ollama 常驻 self-report **10 GB** 显存（runner 进程还占 ~10 GB 内存）；启动 Swift 前必须 `ollama stop qwen3:8b` |
| Qwen/Swift + **遗留 CPU 版 ComfyUI(8190)** | ❌ 内存冲突 | 该遗留进程（`G:\ComfyUI-CPU`，`--cpu`）常驻提交 **10–17.8 GB** 虚拟内存，是 11-24 下午多次系统 OOM 报警的头号元凶 |
| **任意模型 + 宿主也在跑游戏/加速器** | ❌ 2026-11-24 18:01:31 实际发生**系统 OOM** | 30.8 GB 物理内存下：WSL VM 14.7 GB + Steam++ 4.3 GB + 游戏 1.7 GB → DSH 自身（仅 1.5–2 GB）被 OOM kill（0xE0000008） |

### 5.2 关键实测（Spark/共存观察，只读，未跑 SDXL 生成）

Swift 常驻时（显存 27.4 GB 已用、宿主 RAM 只剩 0.88 GB），经星巢引擎 API `POST /api/engines/comfyui/start {port:8191}` 启动 ComfyUI：

- ✅ ComfyUI 0.46.0 **启动成功（17 s）**，`/system_stats` 设备识别正常；
- ⚠️ `system.ram_free = 0.88 GB`（SDXL 加载 + 动态 VRAM 暂存需要数 GB 内存 → 会剧烈换页）；
- ⚠️ **`devices[0].vram_free = 31.7 GB`（假空闲）**：ComfyUI（DXCore/WDDM 查询）**看不到** vLLM/Strata 通过 ROCm/HIP 占用的显存。也就是说它会「以为显存充足」而直接加载 SDXL，随后在驱动层失败/卡死——**没有任何自保护**；
- 结论：**互斥必须由星巢/控制台在外部调度**（启动本地模型前停 ComfyUI；启动 ComfyUI 前停本地模型）。

> 附注：Windows GPU 性能计数器（`GPUAdapterMemory.DedicatedUsage`）在模型停止后会残留「幽灵占用」（本次 Swift 停止后仍报 11.9 GB，多为已死进程的旧计数）；判断真实空闲以 ComfyUI `/system_stats.vram_free` 或模型自身 `/metrics` 为准。

### 5.2b 真实系统 OOM 事件（2026-11-24，血泪证据）

Windows 事件日志 **2004（Resource-Exhaustion-Detector）** 连续报警 5 次，最后一次直接把 DSH 杀掉：

| 时间 | 系统诊断的最大虚拟内存占用者 |
|---|---|
| 17:01:48 | vmmemWSL 10.9 GB · `python.exe`(遗留 CPU ComfyUI) 10.3 GB · `llama-server`(Ollama) 10.3 GB |
| 17:09:59 | **strata.exe 30.0 GB** · llama-server 10.2 GB · python.exe 10.1 GB（Swift + Ollama + CPU ComfyUI 同时在场） |
| 17:36:11 | python.exe 17.8 GB · vmmemWSL 17.2 GB · 游戏 1.67 GB |
| 17:53:16 | python.exe 17.8 GB · vmmemWSL 17.2 GB · 游戏 1.67 GB |
| **18:01:31** | **vmmemWSL 14.7 GB** · Steam++ 4.27 GB · 游戏 1.67 GB → 崩溃码 `0xE0000008`（Windows OOM kill），DSH 被杀后自动重启 |

结论（按重要性排序）：

1. **30.8 GB 物理内存才是真正的瓶颈**，不是 32 GB 显存。Swift 运行期进程树+页缓存≈30 GB，Qwen 的 WSL VM 峰值提交≈14.7 GB，都与其它程序叠加后爆掉。
2. **单机只允许一个重引擎常驻**：启动本地大模型前，除停 ComfyUI(8191)/另一个模型外，还要停 **Ollama runner**、**遗留 CPU ComfyUI(8190)** 以及游戏/加速器。
3. 17:53 那次 `python.exe(25732)` 17.8 GB 与 18:01 的 Steam++ 4.3 GB 都不是本任务的进程，但它们让“看起来还有 16 GB 空闲”的机器实际已接近 OOM。

### 5.3 本次收尾状态

Swift 停止（2.4 s）→ ComfyUI 保持在线（引擎 API `running:true, owned:true`，8191）→ 用星巢媒体 API 真实出图验证 GPU 已恢复：

```json
POST /api/media/image {"providerId":"comfyui","prompt":"a tiny red apple ...","width":512,"height":512,"steps":4,"cfg":5,"seed":42}
→ 200，12.8 s，/media/images/out_cb203fbb8ab54da9.png（178 KB）
→ ComfyUI 日志：SDXL 4896MB + CLIP 1560MB + VAE 318MB 载入，Prompt executed in 11.75 s
```

---

## 6. 星巢引擎 API 接入（qwen27b / swift15）——✅ 已交付，Swift 全通过 / Qwen 受资源限制

### 6.1 交付与验收结果（2026-11-24 17:2x–18:0x 实测）

qwen-engine 在 17:2x 交付并重启 57301 后，以下接口全部上线：`/api/engines`（4 项：comfyui/blender/qwen27b/swift15）、`/api/engines/conflicts`、`/api/engines/{qwen27b|swift15}/start|stop|switch|status|logs`、`/api/ai/{status,prompt-enhance,prompt-refine-tags,prompt-from-image}`。

| 能力 | Swift-1.5 | Qwen3.8-27B |
|---|---|---|
| `POST /api/engines/{id}/start` | ✅ **200，38.3 s 就绪**（`hint: 启动耗时 38.3 秒`） | ❌ 180 s 后返回「启动超时」；后端实际仍在加载（见下）→ 两次启动均 vLLM 初始化 OOM |
| `GET …/status?refresh=1` | ✅ `running=true, owned=true, port=8080`，logTail 有「后端已就绪」 | 加载期 `running=false`；OOM 后 unit inactive |
| 幂等 start | ✅ `already=true`（15 ms） | — |
| Provider 自动同步 | ✅ **`swift-local`**：enabled、openai、`baseUrl=http://127.0.0.1:8080/v1`、模型 `swift-1.5-iq3_xxs`、capabilities `chat,code,vision` | ❌ 未同步（start 未成功走完 sync；`qwen-local` 未出现） |
| 真实对话（星巢网关 `/api/chat/complete`） | ✅ 22.6 s，中文正文 178 tokens | ❌ 未到该步 |
| `POST /api/ai/prompt-enhance` | ⚠️ `source=rule`（60 s 超时回退），规则兜底 prompt/negative/tags 完整 | ❌ 未到该步 |
| `POST /api/ai/prompt-refine-tags` | ✅ 12 ms | — |
| `POST /api/ai/prompt-from-image` | ⚠️ 400（绝对 URL 不被接受；应传 `/media/...` 或 data URL） | — |
| `POST /api/engines/{id}/stop` | ✅ 3.8 s，`running=false` | — |
| `GET /api/engines/conflicts` | ✅ 结构完整：`gpuOwner`/`occupants`/`conflicts`/`hints`/`canStart`/`modelctlInstalled` | 同左 |

**Qwen 两次失败（vLLM 原始错误，`journalctl -u radiance.service`）**：

```
torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 680.00 MiB.
GPU 0 has a total capacity of 31.72 GiB of which 6.87 GiB is free.
Of the allocated memory 22.54 GiB is allocated by PyTorch...
  File ".../rdna_hybrid_w4a16.py", line 1463, in process_weights_after_loading
    w_q_skinny = pack_skinny_int4(unpacked)
RuntimeError: Engine core initialization failed.
=== radiance exited: 1 ===
```

- 尝试 1：17:31:02 Swift stop → 仅 5 s 后启动 Qwen → 17:36:13 OOM（free 6.87 GiB）。
- 尝试 2：17:48:08 停 ComfyUI 后按计数器判断「显存已 ≤6 GB」→ 启动 → 17:53:18 同样 OOM（free 6.48 GiB）。
- 对照成功案例：16:49 那次 GPU 已空闲数分钟、vLLM 报 `Initial free memory 28.83 GiB` → 一次成功（6m32s）。
- **判据**：刚停过 ComfyUI（SDXL 7–10 GB）/Swift（27.4 GB）后要等 **≥30–60 s** 让显存/驱动状态真正回收，且 Windows 计数器不可信（会残留旧计数）。

> 完整时间线、事件日志与修复建议：`progress/local/engine-api-verify.png`（源文 `.md`）。

### 6.2 契约要点（本次实测确认）

1. `modelctl` 仍是唯一启停入口；星巢通过 `modelctl.cmd start <id> -NoWait` 发起，再用 `/health` + `/v1/models` 交叉验证（不会 taskkill 控制台进程）。
2. 引擎 id：`qwen27b` / `swift15`（对应控制台 id `qwen38-27b-vllm` / `swift-strata-swift-15`… 实为 `strata-swift-15`），provider id：`qwen-local` / `swift-local`（`kind:openai`）。
3. **`LOCAL_START_TIMEOUT_MS = 180_000`**（`src/server/services/engines/types.ts`）：Swift 38 s 内完成没问题；**Qwen 冷启动 6m32s 必然超时**，接口会返回「启动超时…但后端进程/端口仍在，可稍后用 status?refresh=1 查看」，之后需再调一次 `start`（幂等分支）才能触发 provider 同步。
4. **prompt-enhance 对本地目标超时 60 s**（`timeoutForTarget`，可用 `STARNEST_PROMPT_ENHANCE_TIMEOUT_MS` 覆盖到 ≤180 s）：思考模型（Swift/Qwen）1400 maxTokens 容易超时 → 回退 `source=rule`。
5. 单卡互斥由星巢 + 控制台双层保证：`start` 前自动 `stop comfyui(force)` + 停另一个本地模型；`comfyui/start` 在本地模型运行时默认 409，需 `force:true`。

### 6.3 遗留问题与重试清单

**遗留（需要 qwen-engine / 后续轮次处理）**

| 优先级 | 问题 | 建议 |
|---|---|---|
| P0 | Qwen 切换后立即启动 → vLLM `pack_skinny_int4` OOM | 停模型/ComfyUI 后强制冷却 30–60 s，并用 `modelctl gpu`（<6 GB）+ 端口空闲双重确认再启动 |
| P0 | `LOCAL_START_TIMEOUT_MS=180s` < Qwen 冷启动 6m32s | 提到 600–900 s，或改「202 + 后台就绪」语义；超时分支应继续异步同步 provider |
| P1 | prompt-enhance 本地 60 s 超时 → 规则兜底 | 设 `STARNEST_PROMPT_ENHANCE_TIMEOUT_MS=180000`，或对本地模型 `enable_thinking:false` + 降 maxTokens |
| P1 | 30.8 GB 宿主内存被遗留进程吃满（CPU ComfyUI 10–17.8 GB、Ollama runner 10 GB） | 启动本地模型前一并停掉；18:01:31 已发生一次系统 OOM（DSH 被杀） |
| P2 | `/api/ai/prompt-from-image` 只接受星巢内相对 URL/data URL | 文档化；WD14 依赖 ComfyUI 在线 |

**重试清单（开机/内存干净后照做）**

```powershell
# A. 先确认机器干净：无 8190 遗留 ComfyUI、无 Ollama runner、无游戏/加速器
#    modelctl status 应为「常驻：无」；modelctl gpu 显存占用 < 6 GB
Invoke-RestMethod -Uri http://127.0.0.1:57301/api/engines/conflicts   # gpuOwner 应为空

# B. 引擎 API 启动 Qwen（返回「启动超时」属预期；先只管进程）
Invoke-RestMethod -Uri http://127.0.0.1:57301/api/engines/qwen27b/start -Method Post -TimeoutSec 300
# C. 轮询到 running=true（≤7 分钟）
Invoke-RestMethod -Uri 'http://127.0.0.1:57301/api/engines/qwen27b/status?refresh=1'
# D. 就绪后再 start 一次（幂等），触发 qwen-local provider 同步；然后：
#    /api/providers → qwen-local；/api/chat/complete；/api/ai/prompt-enhance（需先调大超时）
# E. 停止 → 等 30–60s → 起 ComfyUI：POST /api/engines/comfyui/start {port:8191}
```

---

## 7. 真机验收记录（2026-11-24）

### 7.1 直连模型端点验收（`modelctl` 启停，OpenAI 兼容接口）

| 项目 | Qwen3.8-27B MXFP4 | Swift-1.5 IQ3_XXS |
|---|---|---|
| 启动命令 | `modelctl.cmd start qwen38-27b-vllm` | `modelctl.cmd start strata-swift-15` |
| 启动耗时 | **6 分 32 秒**（WSL 开机口径 7 分 54 秒） | **50 秒** |
| 停止耗时 | 7.8 秒 | 2.4 秒 |
| `/v1/models` | ✅ `qwen3.8-27b` / 196608 | ✅ `swift-1.5-iq3_xxs` / 262144 |
| `/health` | ✅ 200（空 body） | ✅ 200（含 max_context/loaded/images） |
| 中文流式问答 | ✅ 热态 TTFT **0.29 s** / 3.5 s 出 58 token（16.6 tok/s）；思考模式 TTFT 0.58 s / 25.3 tok/s | ✅ 关思考 TTFT **0.48 s** / 1.8 s 出 54 token（29.9 tok/s）；预热后 55.3 tok/s |
| 显存 | 28.8 → 31.7 GB 汇总（引擎 16.81 GiB + KV 8.8 GiB） | 27.4 GB（引擎自报剩余 2.2 GB） |
| 温度/功耗 | 空闲 35–38 °C / 40–52 W；加载峰值 53 °C / 119 W | 49 °C / 50 W |
| 主机内存 | 30.0/30.8 GB（WSL VM） | 30.4/30.8 GB（内存压缩已启用） |
| 证据 | `progress/local/qwen27b-verify.png` | `progress/local/swift-verify.png` |
| 收尾 | 停止 → 显存回落；WSL terminated | 停止 → 进程树清空，RAM 回 15.2 GB |

### 7.2 星巢引擎 API 联调（部分完成；Qwen 真机联调因内存不足推迟）

qwen-engine 于 17:2x 交付并重启 57301，接口全部上线。实测结果（完整数据见 `progress/local/engine-api-verify.png`）：

- **Swift-1.5 全流程通过**：`POST /api/engines/swift15/start` 200 / 38.3 s 就绪 → `status` `running/owned=true` → `/api/providers` 自动出现 **`swift-local`**（`baseUrl=http://127.0.0.1:8080/v1`，模型 `swift-1.5-iq3_xxs`，能力 `chat,code,vision`）→ `/api/chat/complete` 星巢网关真实中文对话 22.6 s → `prompt-enhance` 因本地 60 s 超时回退 `source=rule` → `prompt-refine-tags` 通过 → `stop` 3.8 s。
- **Qwen3.8-27B 经引擎 API 两次启动均失败**：`POST /api/engines/qwen27b/start` 在 180 s 后返回「启动超时」；vLLM 在 `pack_skinny_int4` 阶段 `torch.OutOfMemoryError`（`total 31.72 GiB / free 6.87 GiB`、第二次 `free 6.48 GiB`），`radiance served exited: 1`。对照：16:49 直启成功那次 GPU 已空闲数分钟、`Initial free memory 28.83 GiB`。
- **18:01:31 发生系统级 OOM**：Windows 事件 2004 判定虚拟内存不足，DSH 被 OOM kill（崩溃码 `0xE0000008`），WSL/Qwen/ComfyUI/57301 全部退出；操作系统/硬件本身没有故障，重启后一切正常。
- **推迟决定**：18:1x 机器恢复后空闲物理内存仅 **14.7 GB**（总 30.8 GB），而 Qwen 的 WSL VM 峰值提交约 13.6–14.7 GB、Swift 进程树+页缓存约 30 GB。按负责人指令，**停止一切真实启停测试**，Qwen 的星巢 API 端到端联调（start→status→qwen-local→chat/enhance）**推迟到内存环境改善后再做**；本轮只做只读验证：
  - `GET /api/engines` → 4 项（comfyui running，qwen27b/swift15 installed 未运行，modelId 正确）
  - `GET /api/engines/conflicts` → `gpuOwner=comfyui`，hints 正常
  - `GET /api/ai/status` → `mode=local-first`、qwen27b/swift15 `online=false`、`swift-local` provider 仍持久化
  - `POST /api/ai/prompt-enhance` → `source=rule`（97 ms，note：本机端点未响应/Ollama 未启动/默认厂商是演示引擎）
  - ComfyUI 8191 在线、`/system_stats` 可读（`vram_free=31.7 GB`，`ram_free=14.75 GB`）

### 7.3 操作规则（由本次 OOM 复盘得出，必须遵守）

1. **同一时间只开一个重引擎**：Qwen(WSL)、Swift、ComfyUI GPU(8191)、Ollama 四者任意两个同时常驻都可能 OOM；启动一个前停掉其它。
2. **Swift 需要 ≥28 GB 空闲物理内存**：实测运行期宿主 RAM 30.4/30.8 GB（进程树工作集 15.2 GB + 页缓存），空余 <2 GB 时不要启动。
3. **Qwen 需要 WSL，不能与 ComfyUI 同跑**：WSL VM 峰值提交 14.7 GB；启动前停 ComfyUI（SDXL 7–10 GB 显存）+ Ollama runner，并确认 `wsl -l -v` 与 GPU 状态。
4. **切换后必须冷却 30–60 s**：刚停掉的模型/ComfyUI 显存不会立即回收，Qwen 会因 `pack_skinny_int4` 找不到连续显存而 OOM。
5. **别用 Windows 显存计数器判断「空了」**：进程退出后计数会残留；以「等待 + `modelctl gpu` 稳定 <6 GB」或模型自身日志为准。
6. **遗留重内存进程要先处理**：CPU 版 ComfyUI(8190) 曾提交 10–17.8 GB、Ollama runner 约 10 GB——它们不是本任务进程，但会让 30.8 GB 的机器在「看起来还有 16 GB」时爆掉（事件 2004 记录：17:09 strata 30 GB + llama-server 10.2 GB + python 10.1 GB 同时在场）。

---

## 8. 排障速查

| 现象 | 处理 |
|---|---|
| `modelctl start qwen...` 4 分钟还没就绪 | 正常（冷启动 6–10 分钟）；看 `journalctl -u radiance.service -f` 是否在加载/编译 |
| systemd 报 `Job for radiance.service failed` | `wsl -d QwenUbuntu -- systemctl reset-failed radiance.service` 后重试 |
| Qwen 启动后很快又没了 | WSL 没有常驻会话被自动关机：确认 `settings.json.vllmKeepalive:true`、看 `keepalive: pid=...` |
| 8000 端口被占但 API 不通 | `wslrelay` 在启动期先绑端口，属正常；等 `/v1/models` |
| 显存不足 | 先停另一模型 / `ollama stop qwen3:8b` / 停 ComfyUI 8191；`modelctl status` 看谁常驻 |
| Swift 启动后首字几十秒 | 专家缓存冷，先发一条预热请求；确认真在跑 `modelctl info strata-swift-15` |
| 8080 无响应但进程在 | 就绪前不监听；等 `/v1/models`，或看 `%LOCALAPPDATA%\Strata\install\strata-swift-iq3_xxs.log` |
| 操作锁残留（「另一个操作正在进行」） | 确认无进程在跑后删 `控制台\state\operation.lock` |
| ComfyUI 起不来（8191） | `POST /api/engines/comfyui/stop {"force":true}` 后重启；日志 `data/engines/logs/comfyui-*.log` |
| 显存数字对不上 | Windows 计数器有幽灵残留；以 ComfyUI `/system_stats.vram_free`、模型 `/metrics` 为准 |

---

## 9. 与星巢/DSH 的关系（现状）

- **星巢**：引擎工作台目前只托管 ComfyUI/Blender；本地大模型接入（qwen27b/swift15 引擎 + provider 自动同步 + prompt-enhance）由 qwen-engine 子任务交付，**本文件 §6 是验收口径**。
- **DSH（DeepSeek Harness）**：控制台 README §9 已支持把两个后端作为 OpenAI 兼容 provider 写进 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`（`local-qwen` :8000 / `strata` :8080），改完需重启 DSH。
- **硬规则**：启动本地模型前停 ComfyUI；用完必须把 GPU 恢复为 **ComfyUI 可用状态**（停模型 → 引擎 API 起 8191 → 确认 `running:true`）。
