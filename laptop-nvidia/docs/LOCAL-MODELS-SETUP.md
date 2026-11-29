# 本地大模型接入与安全操作指南（Qwen3.8-27B / Swift-1.5）

> 本章对应 `C:\DSH_prj\R9700_model` 控制台管理的两个本机后端；星巢通过「引擎工作台」把它们当成本地引擎启动/停止/切换，并在启动成功后自动同步为 OpenAI 兼容厂商（`qwen-local` / `swift-local`），对话、文档、代码、提示词润色、Agent 都可直接使用。
>
> 真机数据（ops-lab 2026-11-24 实测）：Qwen 冷启动 **6 分 32 秒**、Swift **50 秒**；两者都与 ComfyUI GPU 硬互斥；本机 30.8GB 内存，**同一时间只保留一个重引擎**。

---

## 1. 两个后端一览

| 项 | Qwen3.8-27B MXFP4 | Swift-1.5 IQ3_XXS |
| --- | --- | --- |
| 控制台 id | `qwen38-27b-vllm` | `strata-swift-15` |
| 推理形态 | vLLM + radiance，WSL2 Docker | Strata 原生 Windows |
| API | `http://127.0.0.1:8000/v1` | `http://127.0.0.1:8080/v1` |
| 模型 id | `qwen3.8-27b` | `swift-1.5-iq3_xxs` |
| 上下文 | 196,608（192K） | 262,144（256K） |
| 视觉 | 内置 | mmproj（CPU 卸载） |
| 显存 | ~28GB（峰值 31.7/31.9GB） | ~27.4GB |
| 宿主内存 | WSL VM（约 14GB） | 进程树约 30GB |
| 启动（冷） | 6m32s | 50s |
| 停止 | 7.8s | 2.4s |
| 星巢自动同步的厂商 | `qwen-local` | `swift-local` |

控制台目录：`C:\DSH_prj\R9700_model\控制台`（v1.7.1），命令行 `tools\modelctl.cmd`。

---

## 2. 在星巢里使用（推荐）

1. 打开星巢 → 左侧「**本地引擎**」。
2. 顶部会显示 **GPU 占用方 / 内存快照**：
   - 启动 Qwen 需要 **≥20GB 空闲物理内存**；
   - 启动 Swift 需要 **≥26GB**；
   - 不足时后端会直接 409 拒绝（中文原因），且**不会先把 ComfyUI 停掉**。
3. 点 **「启动 Qwen 27B」/「启动 Swift-1.5」**：
   - 若 ComfyUI 正在跑，弹确认「会先停止 ComfyUI 回收显存」；
   - 冷启动期间按钮 loading；Qwen 约 6–7 分钟，Swift 约 1 分钟；
   - 成功后自动出现 `qwen-local` / `swift-local` 厂商，并 toast 提示 Base URL。
4. 到「对话 / 图像 / 文档 / 代码 / Agent」选择该厂商即可使用；图像页的「Qwen 润色提示词」「参考图→提示词」会自动优先使用在线的本地模型。
5. 用完点 **「停止」**；要回到出图就启动 ComfyUI（引擎页或首页按钮）。

---

## 3. 命令行方式（控制台）

```bat
cd /d C:\DSH_prj\R9700_model\控制台
tools\modelctl.cmd status            :: 两个后端状态 + 显卡
tools\modelctl.cmd start qwen38-27b-vllm    :: 启动并等待就绪
tools\modelctl.cmd start strata-swift-15
tools\modelctl.cmd stop qwen38-27b-vllm
tools\modelctl.cmd stop strata-swift-15
tools\modelctl.cmd gpu               :: 显存/温度/功耗
tools\modelctl.cmd logs qwen38-27b-vllm
tools\modelctl.cmd chat qwen38-27b-vllm "用一句话介绍你自己"
```

> 控制台 v1.7.1 的 `status --json` 实际会被吞掉（已知问题）；星巢已自动回退解析人读表格，不影响使用。

---

## 4. 资源互斥与稳定性

- **单卡互斥**：32GB 显存同一时间只能常驻一个重引擎（Qwen 或 Swift），且不能与 ComfyUI SDXL 同跑。
- **内存互斥**：Swift 约 30GB 宿主内存，Qwen 的 WSL VM 约 14GB；本机 30.8GB 物理内存，必须在有足够空闲时启动。
- 星巢的自动处理：
  - 启动本地模型 → 自动 `stop comfyui force`（先释放显存），等待端口释放 + GPU 冷却 8s 再启动；
  - 启动 ComfyUI 时若有本地模型在跑 → 默认 409，确认后带 `force` 先停模型；
  - 启动前内存不足 → 409 + 中文提示，不误停现有引擎。
- **已知故障处理**：
  - ComfyUI 出图报 `KSampler Errno 22` / `VAEDecode CUDA OOM` → 引擎页点「**重启引擎**」（约 14s）；仍失败则先释放内存。
  - DSH 桌面端崩溃（renderer oom）→ 重启 DSH 应用即可；这不是星巢后端数据损坏，先确认没有多个重引擎同时运行。
  - Qwen 切换后首次加载偶发 vLLM OOM（显存未真正回收）→ 等 30–60s 再启动，或 `tools\modelctl.cmd gpu` 确认显存已回落。

---

## 5. 验收（不需要真机加载大模型）

```powershell
# 两个后端各跑 6 项：mock 端点 → 引擎 status → start 幂等 → provider 同步 → 提示词走本地端点
node scripts/smoke-local-provider.mjs
node scripts/smoke-local-provider.mjs --port 8080 --id swift15

# 或一次性全量验收（8 步，含上面两侧）
node scripts/verify-all.mjs
```

真机端到端（Qwen 6m32s / Swift 50s）建议在空闲 ≥20GB 时补测，步骤见 `docs/modules/remote-models.md` §6.3。

---

## 6. 常见问题

| 现象 | 原因/处理 |
| --- | --- |
| 启动按钮提示「可用内存不足」 | 关游戏/浏览器等；Qwen ≥20GB、Swift ≥26GB 空闲后重试 |
| 启动后对话选不到模型 | 到「设置 → 厂商」刷新；或看引擎页是否显示「已就绪·未启动」 |
| 8000/8080 有端口但星巢显示未运行 | 引擎 status 会做 HTTP 交叉验证；可能是残留进程，`modelctl.cmd stop <id>` 后重启 |
| 同时开 Qwen + ComfyUI 整机卡死/OOM | 违反资源互斥；先停一个。星巢会在启动时尝试自动让出显存，但内存仍需人工保证 |
| Swift 启动后宿主内存只剩 1GB | 正常现象（约 30GB 工作集），此时不要再开浏览器/游戏/ComfyUI |
