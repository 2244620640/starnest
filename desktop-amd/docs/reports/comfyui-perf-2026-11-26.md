# ComfyUI 补齐模型后 · 实机性能与收益报告（2026-11-26）

> 测试环境：**AMD Radeon AI PRO R9700（gfx1201，31.9GB 显存）原生 ROCm**，ComfyUI 0.46.0，
> 引擎 `G:/ComfyUI-ROCm/ComfyUI` 端口 8192，启动参数 `--use-pytorch-cross-attention --fp16-unet --fp16-text-enc --fp16-vae`。
> 系统物理内存 30.79GB。用户远程控制常驻占用约 10GB（固定），本次测试把自身消耗控制在 20GB 内、空闲内存始终 ≥10GB。

## 一、测试结论速览

| 工作流 | 规格 | 结果 | 耗时 | 显存峰值 | 系统 RAM 增量 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| `flux-t2i` | 1024×1024 / 20 步 / cfg1 | ✅ 成功，PNG 2.4MB | **42s** | **26.3GB** / 31.9 | ≈4.4GB（19.7→15.3 free） | 补齐的 FLUX 4 模型全部可用 |
| `wan-t2v`（14B 双模型） | 832×480 / 96 帧 / 20 步 | ⚠️ 可跑但**极慢**，主动中断 | 5/10 步用 10min13s（≈126s/步），预计全程 ~40min | 20.2GB | ≈1.5GB | 14B 双模型 + 96 帧，非实用配置 |
| `wan22-5b-t2v` | 832×480 / 96 帧（4s@24fps） | ✅ 成功，MP4 282KB | **215s**（3m35s） | **16.2GB** | ≈3.8GB | 实用的视频生成配置 |

**关键结论：补齐的 7 个模型都已被 ComfyUI 正确识别；FLUX 文生图与 Wan2.2 5B 视频都能端到端跑通并产出文件。**

## 二、模型可见性校验（测试前）

通过 `GET /system_stats` 的 `object_info` 校验 7 个补齐模型：

| 模型 | 加载器 | 可见 |
| --- | --- | --- |
| flux1-dev-fp8.safetensors | UNETLoader | ✅（修正后） |
| ae.safetensors | VAELoader | ✅ |
| clip_l.safetensors | DualCLIPLoader | ✅ |
| t5xxl_fp8_e4m3fn.safetensors | DualCLIPLoader | ✅ |
| wan2.2_t2v_high/low_noise_14B_fp8 | UNETLoader | ✅ |
| wan_2.1_vae.safetensors | VAELoader | ✅ |

⚠️ **发现并修复的放置错误**：`flux1-dev-fp8.safetensors` 初版放在 `models/checkpoints/`，但 `UNETLoader` 只扫描 `models/unets/` 与 `models/diffusion_models/` → 已移到 `diffusion_models/` 并重启引擎后可见。这是本次实机测试才发现的问题（离线文件校验无法发现）。

## 三、逐项测试详情

### 3.1 FLUX 文生图（flux-t2i）✅

- 调用：`POST /api/media/image` `{providerId:'comfyui', templateId:'flux-t2i', prompt:'...', params:{width:1024,height:1024,steps:20,cfg:1}}`
- 结果：`status=succeeded`，`meta.templateId=flux-t2i`，`starnest-flux_00001_.png`，2,397,751 bytes → `/media/images/out_d99c1258102444e5.png`
- 资源：显存从 31.7GB free 降到 5.6GB free（**占用 26.3GB**）；RAM free 19.7→15.3GB（增量 4.4GB）
- 耗时：**42s**（含模型加载 ~4s）
- 踩坑：`model:'flux-t2i'` 不会选模板，必须用 `templateId`；第一次误用 `model` 跑成了 SDXL（已识别并重跑）。

### 3.2 Wan2.2 14B 文生视频（wan-t2v）⚠️ 可跑但极慢

- 调用：`POST /api/media/video` `{templateId:'wan-t2v', ...}`（video API 用顶层 `duration`/`aspect`/`fps`，默认 4s@24fps=96 帧）
- 结果：模型加载成功、采样正常推进（日志 `0/10`→`5/10`），但 **≈126s/步**，第一段采样 10 步就 10min13s，两段合计预计 ~40min。
- 星巢 API 290s 轮询超时先返回 failed（progress 0.88），ComfyUI 队列仍在跑；为避免长时间占用 GPU 影响远程，在取得 5/10 步性能数据后通过引擎重启清理（非强杀，无僵尸）。
- 资源：显存占用 20.2GB，RAM 增量仅 1.5GB（18.2GB free，稳定）。
- **判断**：14B 双模型 + 96 帧属"能跑但不实用"配置。实用视频请走 5B（见 3.3）或减小帧数/步数。

### 3.3 Wan2.2 5B 文生视频（wan22-5b-t2v）✅

- 调用：`POST /api/media/video` `{templateId:'wan22-5b-t2v', params:{timeoutSec:260}}`
- 结果：`status=succeeded`，`/media/videos/out_634557a703054e76.mp4`，282,111 bytes，4s@24fps
- 资源：显存占用 16.2GB；RAM free 19.6→17.8GB（增量 3.8GB）
- 耗时：**215s**（3m35s）
- 与 R50 历史实测对比：832×480/49 帧/20 步 = 134s；本次 96 帧（约 2 倍帧数）215s，符合线性增长。

## 四、时间收益（GPU vs CPU 基线）

| 任务 | CPU 基线（本机历史实测） | R9700 GPU 本次 | 提速 |
| --- | --- | --- | --- |
| SDXL 1024²/20 步 | **731s**（12m11s，36.85s/步） | ~6s（R50 历史实测同配置） | **≈122×** |
| 四视图角色设定图（charturn LoRA） | 8.5min/张 | 12–24s/张（历史实测） | ≈21–42× |
| FLUX 1024²/20 步 | 无 CPU 基线（FLUX CPU 不实用） | **42s**（本次） | — |
| Wan2.2 5B 视频 | 无 CPU 基线 | **215s**（96 帧）/ 134s（49 帧） | — |

结论：GPU 相对 CPU 的出图收益在 **20–120 倍**区间，模型补齐后 FLUX/视频链路也能复用这套 GPU 加速。

## 五、内存与远程控制安全

- 用户远程控制常驻 ~10GB（固定），本次测试全程空闲内存 **15.3–19.7GB**（≥10GB 新底线），未挤占远程余量。
- 显存峰值 26.3GB（FLUX）< 31.9GB，无 OOM、无 ROCm 崩溃、无僵尸进程；14B 任务用引擎重启而非强杀清理。
- 测试后队列清空、产物落盘、ComfyUI 引擎保持在线（8192）。

## 六、待改进 / 建议

1. **API 参数易踩坑**：`POST /api/media/image|video` 选模板必须用 `templateId`（`model` 字段会被忽略并静默回落到默认 SDXL）；video 的 `duration/fps/aspect` 是顶层字段，`width/height/steps` 放 `params` 不生效。建议前端/文档强化提示。
2. **14B 视频不实用**：wan-t2v 模板默认 96 帧太重，建议把推荐参数改为 49 帧/12 步或引导用户走 5B。
3. **FLUX 模型目录**：`flux1-dev-fp8.safetensors` 已从 checkpoints 移到 diffusion_models（UNETLoader 可见），`docs/modules/comfyui.md` §18.1 的目录表需同步更正。
