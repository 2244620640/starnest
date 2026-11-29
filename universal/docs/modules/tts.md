# 语音合成 TTS（IndexTTS-2 / Kokoro / SAPI）

> 负责人：核心壳 ｜ 最后更新：2026-11-28
> 写作用域：`src/server/services/{tts,ttsSidecar}.ts`、`src/server/routes/tts.ts`、`scripts/{indextts,kokoro}-sidecar.py`、`scripts/tts-shims/**`、`src/web/lib/tts.ts`
> 选型背景与横向对比见 [`docs/research/tts-models-2026-11.md`](../research/tts-models-2026-11.md)

## 0. 一句话

桌宠/陪伴的回复可以**用真人音色念出来**（IndexTTS-2 零样本克隆，B站开源），并且**能被打断**：
用户发新消息、开口说话、点 ⏹ 都会立刻静音并取消后台合成。要速度时可切 Kokoro。

## 1. 三引擎

| 引擎 | 定位 | 依赖 | 显存/内存 | 实测速度 |
| --- | --- | --- | --- | --- |
| **IndexTTS-2**（默认） | **活人感**：真人样本克隆 + 情感 + 时长可控 | `data/tts-venv`（桥接 ComfyUI 的 ROCm torch）+ 自写 torchaudio shim | 显存 **6.06GB**、常驻多占 ~3GB 内存 | 冷启动 28–33s（含加载 ~20s）；常驻后 2.9s 音频≈**4.8s** |
| **Kokoro** | 轻快：长文本快速播报 | DSH 运行时 python（`kokoro-onnx` + `misaki[zh]`） | 显存 ~0、内存 ~0.5GB | RTF≈0.22，7.5s 音频≈**2.4s** |
| **SAPI** | 兜底：零依赖 | Windows System.Speech（Huihui zh-CN） | — | ~1s |

**引擎优先级**：`auto` = IndexTTS-2 → Kokoro → SAPI（任一不可用自动降级）。

## 2. 音色 = 真人参考样本

- 目录：`assets/tts-voices/*.wav`（5–15 秒真人语音，wav/mp3/flac）
- 每个文件就是一个「嗓子」；IndexTTS-2 零样本克隆，**不需要训练**
- 当前内置 3 段 **LJSpeech 公有领域** 英文女声（说中文会有轻微口音）
- **建议**：换成你自己的中文真人样本（或授权音源），活人感会明显更好
- 命名建议：`ref-zh-female-01.wav` / `ref-zh-male-01.wav`（`zh` 会自动识别语言）

## 3. API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/tts/status` | 引擎可用性、`ready`（sidecar 是否常驻）、音色列表、路径 |
| POST | `/api/tts/speak` | `{text(1–2000), engine?: auto\|indextts\|kokoro\|sapi, voice?, speed?, lang?, emotion?, emotionAlpha?, id?}` |
| POST | `/api/tts/cancel` | `{id}` 取消（删半成品；常驻 sidecar 不杀） |
| GET | `/api/tts/audio/:file` | 取 WAV |
| POST | `/api/tts/prune` | 清理旧音频（保留 40 个） |
| GET | `/api/tts/sapi` | 系统音色 |

`voice` 取值：`ref:<文件名>`（IndexTTS-2 真人样本）或 Kokoro 音色 id（`zf_xiaobei` 等）或 `sapi:<音色名>`。

## 4. 前端：按句流式 + 打断

`src/web/lib/tts.ts`：

| 能力 | 说明 |
| --- | --- |
| `speakStream(text)` | **按句切分**，播第 1 句时并行合成第 2 句（预取深度 1）→ 首句出声不用等整段 |
| `speakTts(text)` | 单句版（短回复用） |
| `stopTts()` | 暂停 + 清 src + token+1 + `POST /api/tts/cancel`；**三个触发点**：发新消息、`VoiceInputButton onStart`、点 ⏹ |
| `getTtsEngine/setTtsEngine` | 引擎偏好（localStorage `tts.engine`） |
| `getTtsVoice/setTtsVoice` | 音色偏好（`tts.voice`） |
| `splitSentences(text)` | 中英文标点切句 + 短句合并 + 超长二次切（按逗号） |

UI：桌宠对话输入栏有 `🔊/🔇`、`⏹`、以及 `语音 [引擎] [音色]` 两个下拉；主对话页工具栏有 `🔊 语音` / `⏹ 停止朗读`。

> 踩坑：**不要监听 `audio.pause`** —— 切 `src` 时浏览器异步触发 `pause`，会把刚开始播的新句误标为已停止。

## 5. 环境拼装（ROCm 关键点，复用时照抄）

```
data/tts-venv/                 ← 新 venv（Python 3.11，来自 ComfyUI 的基础解释器）
  Lib/site-packages/_comfy_rocm_torch.pth   ← 一行：G:\ComfyUI-ROCm\venv\Lib\site-packages
data/tts-engine/index-tts-main/            ← 官方仓库
data/tts-engine/checkpoints_2/             ← 主权重 + hf_cache/（辅助权重）
scripts/tts-shims/torchaudio/              ← 自写 shim（load/save/Resample/MelSpectrogram/kaldi.fbank）
scripts/tts-shims/modelscope/              ← AutoModelForCausalLM → transformers
scripts/tts-shims/g2p_en/                  ← 空壳（英文交给 Kokoro）
```

必须钉住的版本：`transformers==4.52.1`、`tensorboard==2.11.2` + `protobuf==3.20.3`（audiotools 要求 <3.20）、
`--no-deps` 装 `descript-audiotools` 与 `openai-whisper`（避免拉 CUDA 版 torch）。

ROCm 两个坑：
1. **CAMPPlus 的 BatchNorm** 报 `miopenStatusUnknownError` → sidecar 里把说话人编码器 `.to('cpu')`；
2. **情感分支**偶发 `hipErrorInvalidKernelFile` → 服务端自动退回「无情感」重试。

## 6. 常驻 sidecar

- `scripts/indextts-sidecar.py` / `scripts/kokoro-sidecar.py`：stdin/stdout 每行 JSON
- 启动先发 `{"event":"ready","voices":[...]}`，加载中发 `{"event":"status"}`
- Node 端 `src/server/services/ttsSidecar.ts`：懒启动、串行请求、请求超时 180s、
  **空闲自动退出**（Kokoro 5 分钟 / IndexTTS-2 10 分钟，可用 `STARNEST_TTS_IDLE_MS` / `STARNEST_INDEXTTS_IDLE_MS` 调），
  崩溃后下次请求自动重启

## 7. 资源与并发（硬约束）

- IndexTTS-2 显存 6GB + ComfyUI SDXL 约 8GB = 14GB；**本机 32GB 显存够，但预算设 12GB 时会超**
- 实测常驻时空闲内存 17.5GB → **13.8GB**（仍 ≥12GB 安全线）；若同时开 ComfyUI 出图需先停 TTS（等它空闲自动退出，或重启后端）
- 默认策略：TTS 空闲自动卸载，不长期占显存

## 8. 部署

「部署与预算」里有 **IndexTTS-2（5.85GB 主权重）** 与 **Kokoro（356MB）** 两项；
IndexTTS-2 的辅助权重（w2v-bert / BigVGAN / CAMPPlus / 语义编解码，约 5GB）在**首次加载时自动从 hf-mirror 下载**（`HF_ENDPOINT` 已设）。

## 9. 已知限制 / 下一步

1. RTF≈1.0，适合「一句一合成」；要边说边出需接 `infer_generator` 流式接口。
2. 中文音质取决于参考样本；当前只有英文样本，建议补中文真人样本。
3. 情感标签在 ROCm 上不稳定（已自动降级），CUDA 上应正常。
4. 没有音量/语速 UI（API 支持 `speed`）。
5. 主对话页只有 🔊/⏹，没有引擎选择（引擎跟桌宠共用 localStorage 偏好）。

## 10. NVIDIA（CUDA）笔记本实测（2026-11-29，RTX 5080 Laptop 16GB）

**结论**：IndexTTS-2 在 CUDA 上可用，且**不需要** ROCm 那两个兜底（CAMPPlus 的 `.to('cpu')`、情感分支 hipError 回退）——它们留着无害。

| 场景 | 数字 |
| --- | --- |
| `setup-tts.ps1` 自检 | `torch 2.9.1+cu128`、`cuda_available=true`、`device=RTX 5080 Laptop GPU`、`gpu_matmul=ok` |
| Kokoro 中文 | 2.5s 音频 / 2.6s 合成 |
| IndexTTS-2 首句 | **47.5s**（含 ~40s 载入） |
| IndexTTS-2 热态 | **4.1s** 出 2.3s 音频（RTF≈1.7，比 ROCm 那台略慢，可接受） |
| 显存 | 常驻约 6GB（含桌面显示共 8.7GB）；与 ComfyUI SDXL（8GB）**二选一** |

**四道坎（都已在侧修好，换机先看这段）**

1. **辅助权重下载被离线开关挡住**：host 从带 `HF_HUB_OFFLINE=1` 的终端启动后端时，`huggingface_hub` 直接报 `LocalEntryNotFoundError … outgoing traffic has been disabled`。
   → `ttsSidecar.ts` 的 indextts env 现在显式 `HF_HUB_OFFLINE=0`（要真离线可用 `STARNEST_INDEXTTS_OFFLINE=1` 关掉）。
2. **Xet 仓库被重定向到 `cas-bridge.xethub.hf.co`**，国内读超时 → sidecar 加 `HF_HUB_DISABLE_XET=1`，走普通 HTTP 从 `HF_ENDPOINT`（默认 hf-mirror）下。
3. **官方仓库不在部署页里**：`data\tts-engine\index-tts-main` 要 `git clone --depth 1 https://github.com/index-tts/index-tts.git`。
4. **部署清单漏了 10 个「少一个就报错」的配套文件**：`feat1.pt`/`feat2.pt`（缺 → `FileNotFoundError`）、`qwen0.6bemo4-merge/{config,generation_config,tokenizer,tokenizer_config,vocab,merges,special_tokens_map,added_tokens}`（缺 → `Unrecognized model`）。`deploy.ts` 与 `deploy-items.json` 已补齐。
5. `descript-audiotools` 用 `--no-deps` 装，缺的 **`argbind`** 会让 IndexTTS 载入报 `No module named 'argbind'` —— `setup-tts.ps1` 已把它和 `einops` 一起补进依赖表。
