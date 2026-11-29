# 开源语音模型选型（2026-11）· 让星巢的说话声「像人」

> 目标：给星巢找**活人感**的本地 TTS，替换掉机器味偏重的 Kokoro。
> 结论先行：**DeepSeek 与 Anthropic 都没有开放任何 TTS/语音模型**（DeepSeek 只放了 LLM 权重，Claude 只有闭源 API），
> 但开源社区里有同档次甚至更「活人」的选择，本机已落地 **IndexTTS-2（B站开源）**。
> 所有数据均为 2026-11-28 实测或官方仓库抓取，标注来源。

## 1. 先纠正前提：没有「DeepSeek 语音」「Claude 语音」

| 你以为的 | 实际情况 |
| --- | --- |
| DeepSeek 有开源语音模型 | ❌ DeepSeek 开源的是 LLM（V2/V3/R1 系列权重）。官方 App 里的语音能力来自**第三方 TTS**，没有开放权重。 |
| Claude 有开源语音模型 | ❌ Anthropic 只提供闭源 API，从未发布语音/音频模型权重。 |
| 一定有「特调模型」 | ✅ **有**，但它们是 B站、阿里、微软、字节、Resemble 等团队的开源模型，不是「DeepSeek/Claude 特调」。 |

**一个有意思的间接关系**：IndexTTS-2 里负责「文本 → 情感向量」的模块，是**用 DeepSeek-R1 蒸馏的 Qwen3-1.7B**（`qwen0.6bemo4-merge`）。
所以严格说，星巢现在这套「带感情的说话」，其情感理解部分**确实跑着 DeepSeek 蒸馏出来的模型**。

## 2. 候选池（GitHub 实测，2026-11-28）

| 仓库 | ★ Star | License | 最近推送 | 中文 | 活人感 | 本机可行性 |
| --- | --- | --- | --- | --- | --- | --- |
| [microsoft/VibeVoice](https://github.com/microsoft/VibeVoice) | 57,601 | MIT | 2026-10-08 | 一般 | ★★★★（长播客） | 1.5B 需 ~5GB，未测 |
| [2noise/ChatTTS](https://github.com/2noise/ChatTTS) | 40,047 | **AGPL-3.0** | 2026-04-10 | 好 | ★★★★（对话感、笑声/停顿） | 轻（~1GB），未测 |
| [fishaudio/fish-speech](https://github.com/fishaudio/fish-speech) | 33,903 | 自定义（权重限制多） | 2026-11-14 | 很好 | ★★★★★ | 需 CUDA 定制算子，ROCm 风险高 |
| [resemble-ai/chatterbox](https://github.com/resemble-ai/chatterbox) | 28,172 | MIT | 2026-11-04 | 弱（英文强） | ★★★★ | 12.9GB 多版本，偏英文 |
| **[index-tts/index-tts](https://github.com/index-tts/index-tts)** | **25,330** | **bilibili 模型许可** | 2026-09-29 | **很好** | **★★★★★（情感 + 时长可控）** | ✅ **已在 R9700 实测跑通** |
| [FunAudioLLM/CosyVoice](https://github.com/FunAudioLLM/CosyVoice) | 24,549 | Apache-2.0 | 2026-05-25 | 很好 | ★★★★（流式 150ms） | 备选（0.5B） |
| [SWivid/F5-TTS](https://github.com/SWivid/F5-TTS) | 15,675 | MIT | 2026-11-26 | 好 | ★★★★ | 轻，未测 |
| [SparkAudio/Spark-TTS](https://github.com/SparkAudio/Spark-TTS) | 10,978 | Apache-2.0 | 2025-04-09 | 好 | ★★★ | 较旧 |
| [boson-ai/higgs-audio](https://github.com/boson-ai/higgs-audio) | 8,394 | Apache-2.0 | 2026-06-05 | 好 | ★★★★（v3 约 4B） | 4B 偏重 |
| GPT-SoVITS | 社区约 60k（API 抓取异常） | MIT | — | 很好 | ★★★★★（1 分钟数据微调音色） | 生态最成熟，但依赖 FunASR，Windows 打包重 |

> 引用与佐证：[IndexTTS-2 中文介绍](https://cloud.tencent.com.cn/developer/article/2633036?from=15425&frompage=seopage)、
> [CosyVoice2 说明](https://cosyvoice.org/zh/cosyvoice-2)、[开源 TTS 横评](https://texttolab.com/blog/open-source-text-to-speech)、
> [Windows 各模型运行限制](https://github.com/5uck1ess/tts-bench)。

## 3. 为什么选 IndexTTS-2（B站）

1. **正是用户要的「bilibili 的语音模型」** —— Bilibili Index 团队开源，Apache 风格的自定义许可（`LICENSE` = bilibili Model Use License，个人使用明确允许，商用需按条款确认）。
2. **活人感来源明确**：
   - **零样本音色克隆**：给 5–15 秒真人样本，就用那个音色说话（不需要训练）；
   - **情感可控**：可用自然语言描述情绪（「开心」「害怕」），情感与音色**解耦**（张三是声音、李四是情绪）；
   - **时长可控**：自回归模型里首个做到精确时长（视频配音刚需）；
   - 训练数据 **55K 小时**（30K 中文 + 25K 英文）。
3. **中文表现优于 Kokoro**（Kokoro 的 zh 是 82M 小模型的次要语言，韵律平）。
4. **在 AMD ROCm 上确实能跑**（见 §4 实测），这是本机最关键的一条 —— 大多数候选（Fish Speech、CosyVoice3、dots.tts）都绑 CUDA 定制算子。

### 许可提醒（务必看清）

- IndexTTS-2 **不是 Apache-2.0**：模型卡里是 `bilibili Model Use License Agreement`。
- **个人本地使用**没问题；**商用/对外提供服务**前需要逐条确认（不许用来做违法内容、不许冒充他人等）。
- 若要「商用无顾虑」，备选是 **CosyVoice2-0.5B（Apache-2.0）**，星巢已把它留作下一顺位。

## 4. 本机实测（AMD Radeon AI PRO R9700 / ROCm）

环境拼装（这是本轮最费劲的部分，结论可复用）：

| 环节 | 做法 |
| --- | --- |
| torch | **不装 CUDA 版**：新建 `data/tts-venv`，用 `.pth` 桥接 ComfyUI 的 ROCm torch（`2.15.0+rocm10.1.0`） |
| torchaudio | ROCm 没有匹配轮子 → 自写轻量 shim（`scripts/tts-shims/torchaudio/`）：`load/save/Resample/MelSpectrogram` + **Kaldi `fbank`**（纯 torch 实现） |
| modelscope | 只用到 `AutoModelForCausalLM` → shim 到 transformers，省几百 MB |
| g2p_en | 需要 nltk 在线数据（被网络策略拦）→ shim，英文交给 Kokoro |
| whisper | `openai-whisper --no-deps`（只要 `whisper.tokenizer`） |
| MIOpen | CAMPPlus 的 BatchNorm 在 ROCm 上报 `miopenStatusUnknownError` → **说话人编码器放 CPU** 绕过（每句一次前向，开销忽略） |
| 情感分支 | 偶发 `hipErrorInvalidKernelFile` → 自动退回「无情感」重试 |

**实测数据**：

| 指标 | 数值 |
| --- | --- |
| 模型体积 | 主权重 5.49GB + 辅助（w2v-bert 4.4GB / BigVGAN 428MB / CAMPPlus 27MB / 语义编解码 169MB）≈ **10.6GB** |
| 显存占用 | **6.06GB**（fp16） |
| 冷启动 | 首次 28–33s（含加载模型 ~20s） |
| 常驻后 | 2.9s 音频 ≈ **4.8s**（RTF ≈ 1.0–1.6）；第二句起免加载 |
| 空闲内存影响 | 17.5GB → **13.8–14.4GB**（常驻时多占 ~3GB，空闲 10 分钟自动退出） |
| 中文质量 | 真人样本（LJSpeech 公有领域）克隆说中文，情绪与停顿明显比 Kokoro 自然（见 `progress/audio/indextts-zh.wav`） |

## 5. 星巢最终架构（三引擎）

```
前端 🔊 / ⏹ / 引擎+音色选择
   │
   ▼
POST /api/tts/speak { text, engine, voice, emotion }
   │
   ├─ engine=indextts → IndexTTS-2 常驻 sidecar（data/tts-venv + ROCm torch）   ← 默认，活人感
   ├─ engine=kokoro   → Kokoro 常驻 sidecar（DSH python + onnxruntime）        ← 快（RTF 0.22）
   └─ engine=sapi     → Windows System.Speech（Huihui zh-CN）                  ← 零依赖兜底
```

- 音色 = `assets/tts-voices/*.wav`（真人样本，每个文件就是一个「嗓子」）；
- 引擎/音色选择存在 `localStorage`（`tts.engine` / `tts.voice`），桌宠对话里可直接切换；
- 「打断」仍是前端 `stopTts()` + 按句流式（见 `docs/modules/tts.md`）。

## 6. 下一步建议

1. **换成中文真人样本**：当前样本是英文女声（LJSpeech 公有领域），说中文会有轻微口音。把 3–5 段中文人声 wav 放进 `assets/tts-voices/` 即可，质量会明显更好。
2. **唱/哭笑等副语言**：IndexTTS-2 支持用参考音频控制情绪，可做「开心版/撒娇版」音色包。
3. **实时性**：RTF≈1.0 适合「一句一合成」，若要边说边出，需要它的流式接口（`infer_generator`）。
4. **商用路径**：确认 bilibili 许可或切 CosyVoice2-0.5B（Apache-2.0）。
5. **ASR 对应升级**：当前语音输入还是 whisper.cpp base，可换 SenseVoice（B站/阿里系）做中文识别 + 情感。
