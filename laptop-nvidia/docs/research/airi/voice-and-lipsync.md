# AIRI 语音全链路 + 口型/表情驱动 解构

> 目标仓库：`moeru-ai/airi`（Project AIRI），MIT，TypeScript，51,837 stars，`pushed_at = 2026-11-27T08:48:08Z`，default branch `main`。
> 抓取方式：Node `fetch --use-system-ca` 直取 `api.github.com` / `raw.githubusercontent.com`，用 `git/trees/main?recursive=1`（8,184 条路径，未截断）做全量路径检索。
> 本文所有结论都标注了证据路径；**没有读到实现的地方一律写「未验证」**，不做推测性补全。

---

## 0. 一句话结论

AIRI 把「语音」拆成 **音频坐标系统（PCM + sourceId/frame）**、**事件化策略层（VAD 证据 → 规则 → 命令）**、**文本流式 TTS 管线（intent/segment/sequence 保序）** 三段，段与段之间只传可序列化数据；打断不是「停一个播放器」，而是**新增一次 input 顺带 cancel 掉 turn 的 playback group（带 100ms 淡出）并等待静音回执后才开麦**；口型则被隔离成「wlipsync 音频 worklet → AEIOUS 权重 → 各渲染器自己映射」（Live2D 写 `ParamMouthOpenY`，VRM 写 `aa/ee/ih/oh/ou`），渲染器相关代码不进入 lipsync 包。

---

## 1. 分层图：麦克风 → VAD → ASR → LLM → TTS → 播放/口型

```
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ ① 采集 packages/audio  (browser 适配层, Web Audio)                            │
 │   microphoneSource(constraints) / mediaStreamSource / audioNodeSource        │
 │   → AudioSource.open(signal) → ReadableStream<PcmBlock>                      │
 │   PcmBlock = { range:{sourceId,startFrame,endFrame}, sampleRate, channels[] } │
 └───────────────────────────┬──────────────────────────────────────────────────┘
                             │ 一个麦克风被多方消费（VAD / ASR / 电平表 / 频谱）
 ┌───────────────────────────▼──────────────────────────────────────────────────┐
 │ ② 共享与切片 packages/pipelines-audio                                        │
 │   AudioInput: 多订阅者 / historyMs 回放 / retain() lease / 每订阅 maxBufferedMs│
 │   capture(input,{from}) → Capture{stream,started,done,finish,cancel}  (gap 检查)│
 │   observe()/observeLevel()/spectrum.ts(fft.js) → AudioWindow 窗口             │
 └──────────┬──────────────────────────────────┬────────────────────────────────┘
            │ 16kHz 512 样本窗口                │ 连续 PCM 区间
 ┌──────────▼───────────────┐     ┌────────────▼─────────────────────────────────┐
 │ ③ VAD（Signal 层）       │     │ ④ ASR（Signal 层，可流式）                    │
 │ stage-ui/src/workers/vad │     │ provider-inference → xsai TranscriptionProvider│
 │ Silero via               │     │ 本地: sherpaw(wasm+worker) / Web Speech      │
 │ @huggingface/transformers│     │ 云端: OpenAI-compatible /audio/transcriptions │
 │ (onnx-community/         │     │ 流式拼装: stage-ui/composables/audio/        │
 │  silero-vad, fp32)       │     │  voice-input-transcription-chain.ts          │
 │ + band-gate.ts 噪声底门控│     └────────────┬─────────────────────────────────┘
 └──────────┬───────────────┘                  │ transcript 文档（可被 rewrite/判定）
            └──────────────┬───────────────────┘
                           ▼
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ ⑤ Policy（纯规则，事件进事件出）packages/core-agent/src/voice/policy/rules.ts │
 │   createSpeechActivityRule (阈值/最短语音/静音上限/预卷)                      │
 │   createPauseRule → pausedSignal                                             │
 │   createEndJudgementRule (endJudged + readAt 时效) → seal                     │
 │   输出 VoiceCommand = begin | seal | cancel | interrupt                       │
 └───────────────────────────┬──────────────────────────────────────────────────┘
                             │ 文本进入 core-agent
 ┌───────────────────────────▼──────────────────────────────────────────────────┐
 │ ⑥ LLM packages/provider-inference                                            │
 │   ProviderDefinition → ProviderInstance（xsai 家族）                          │
 │   GenerationRequest.protocol = 'chat-completions' | 'responses'               │
 │   流式 token → core-agent/src/voice/output/response.ts                        │
 │   speech-transformation/：markdown / math / money / token 预处理器            │
 └───────────────────────────┬──────────────────────────────────────────────────┘
                             │ IntentHandle.writeLiteral() / writeSpecial() / writeFlush()
 ┌───────────────────────────▼──────────────────────────────────────────────────┐
 │ ⑦ TTS 编排 packages/pipelines-audio/src/speech-pipeline.ts                   │
 │   createSpeechPipeline({ tts, ttsMaxConcurrent=4, playback })                 │
 │   processors/tts-chunker.ts 切句 (reason: boost|limit|hard|flush|special)     │
 │   timeline.ts 单轨保序；priority.ts 四级优先级；sequence 序号对齐              │
 └───────────────────────────┬──────────────────────────────────────────────────┘
                             │ PlaybackItem<TAudio>{ audio, text, intentId, sequence }
 ┌───────────────────────────▼──────────────────────────────────────────────────┐
 │ ⑧ 播放 packages/pipelines-audio/src/playback.ts + managers/playback-manager.ts│
 │   PlaybackDriver{ nowMs, play(clip), output?:LiveAudioSource, connect?(node) }│
 │   PlaybackGroup: enqueue / finish / stop({fadeMs}) → PlaybackReceipt          │
 │   PlaybackManager: maxVoices / overflowPolicy / steal-oldest / steal-priority │
 │   浏览器实现 packages/audio/src/browser/audio-output.ts（AudioBufferSource    │
 │   背靠背调度 + gain.linearRampToValueAtTime(0) 淡出）                          │
 └──────────┬──────────────────────────────────┬────────────────────────────────┘
            │ connect(node) 把播放音频接进 worklet │
 ┌──────────▼───────────────┐     ┌────────────▼─────────────────────────────────┐
 │ ⑨ 口型                    │     │ ⑩ 表情/动作                                   │
 │ model-driver-lipsync     │     │ LLM 内联 special token                       │
 │ wlipsync worklet         │     │ pipelines-audio/src/llm-streaming-control/    │
 │ → AEIOUS → AEIOU 权重    │     │  parsers: tokenAct / tokenDelay / tokenCall   │
 │ Live2D: ParamMouthOpenY  │     │ → SpeechPipeline.onSpecial → SpeechOutput     │
 │ VRM: aa/ee/ih/oh/ou      │     │   .onSpecial → 舞台表情                       │
 └──────────────────────────┘     └───────────────────────────────────────────────┘
```

### 各环节落点与选型证据

| # | 环节 | 包 / 文件 | 实现选型（依赖名） |
| --- | --- | --- | --- |
| ① | 麦克风/文件源 | `packages/audio/src/browser/sources.ts`、`packages/audio/src/encoding/media-file.ts` | Web Audio `AudioWorklet`；解码用 `mediabunny`；重采样 `@alexanderolsen/libsamplerate-js` |
| ② | PCM 共享/切片/窗口 | `packages/pipelines-audio/src/audio-input.ts`、`capture.ts`、`observe.ts`、`spectrum.ts` | `fft.js`（频谱）、`@proj-airi/stream-kit`（Scope/PushStream）、`clustr`、`nanoid` |
| ③ | VAD | `packages/stage-ui/src/workers/vad/silero-vad-model.ts`、`silero-vad.worker.ts`、`packages/stage-ui/src/libs/voice/band-gate.ts` | `@huggingface/transformers` 加载 `onnx-community/silero-vad`（fp32，state 张量 `[2,1,128]`，512 样本 @16kHz），跑在 Web Worker，RPC 用 `@moeru/eventa/adapters/webworkers`；另有 `onnxruntime-web` 在 `apps/stage-web/package.json` |
| ④ | ASR | `packages/provider-inference/src/providers/local/sherpaw-transcription/*`、`providers/cloud/openai-audio`、`providers/local/browser-web-speech-api` | `@xsai/stream-transcription`、`@sherpaw/asr`、Web Speech API、Apple Speech（Electron main，`apps/stage-tamagotchi/src/main/services/airi/apple-speech-transcription`） |
| ⑤ | 策略/状态机 | `packages/core-agent/src/voice/policy/rules.ts`、`engine.ts`、`events.ts`、`controller.ts` | 纯函数规则 + `@moeru/eventa` 事件（id 前缀 `proj-airi:voice:`）+ `stream-kit.createQueue` 强制事件序 |
| ⑥ | LLM 网关 | `packages/provider-inference/src/types.ts`、`generation.ts`、`providers/*` | xsai 家族（`@xsai/generate-text`、`@xsai/model`、`@xsai-ext/providers`）、`model-bank`、`zod`/`valibot` |
| ⑦ | TTS 编排 | `packages/pipelines-audio/src/speech-pipeline.ts`、`processors/tts-chunker.ts`、`timeline.ts` | 原生 `ReadableStream` + `AbortController`；并发上限默认 4 |
| ⑧ | 播放 | `packages/pipelines-audio/src/playback.ts`、`managers/playback-manager.ts`、`packages/audio/src/browser/audio-output.ts`、`browser/playback.ts` | Web Audio `AudioBufferSourceNode` 按 `context.currentTime` 背靠背调度 |
| ⑨ | 口型 | `packages/model-driver-lipsync/src/**`（依赖仅 `wlipsync`） | `wlipsync` = 基于 AudioWorklet 的语音频谱→viseme 权重 |
| ⑩ | 表情/动作 | `packages/pipelines-audio/src/llm-streaming-control/**`、`packages/model-driver-magic-live2d`、`packages/motion-driver-magic` | 内联 token 解析器；MAGIC = VAR / AR-HMM 程序化动作生成 |

### 两个容易误认的包

- **`model-driver-mediapipe`** 不是口型包，是**动捕包**。输出 `PerceptionState`（`packages/model-driver-mediapipe/src/types.ts`）：`pose.landmarks2d/worldLandmarks`、`hands[{handedness,landmarks2d,score}]`、`face.landmarks2d`、`quality{fps,latencyMs,backend:'mediapipe',mode:'split-tasks'}`。依赖 `@mediapipe/tasks-vision` + `@pixiv/three-vrm`。**输出是 landmark，不是 blendshape**（`FaceState` 只有 `landmarks2d`，没有 blendshape 字段）。见第 3.4 节。
- **`model-driver-magic*`** 不是口型也不是 LLM 驱动，是**程序化待机动作合成**。`packages/motion-driver-magic/README.md`：「MAGIC means Markovian Animation Generator with Illusory Conditioning」，`fit(sequence,{method:'var',order:12})` → `toGenerator()` → `crossfade(idleGenerator, speakingModel.toGenerator())`。`packages/model-driver-magic-live2d/src/driver.ts` 把生成的帧经 `filter.ts` 变成 Live2D `pose.ts` 的 `neutralPose/poseFromValues`。它的 `speaking` profile 可以跟说话状态 crossfade，这才是它跟语音的唯一接口。

---

## 2. 全双工 / 打断（barge-in）

### 2.1 状态机在哪：五层角色 + 纯函数规则

设计写在仓库 ADR `docs/ai/adr/2026-10-16-voice-input-layers.md`（标题：*Split voice input into capture, signals, policy, runtime, and projection*）。它把语音输入拆成五个角色，**角色之间只传可序列化的事件和命令**：

| 角色 | 拥有什么 | 契约 |
| --- | --- | --- |
| Capture | 麦克风、帧坐标、历史、pre-roll、播放 | 命令进，PCM 出；不做任何决策 |
| Signal | 一次预测（VAD / KWS / speaker / ASR / 结束判定） | 音频窗口或文档进，证据事件出 |
| **Policy** | 一次输入何时开始/结束/取消 | `(state, event) => { state, events, commands }` |
| Runtime | 执行命令与副作用 | 命令进，事件出 |
| Projection | UI / trace 只读视图 | 事件进，视图出 |

关键设计（同一 ADR）：

- 所有语音事件是 `@moeru/eventa` 事件，id 前缀 `proj-airi:voice:`；契约在 `packages/core-agent/src/voice/policy/events.ts`。
- **事件没有传输层顺序保证，引擎自己用 `stream-kit` 的 `createQueue` 排成一条队列**，规则发出的事件/命令都排到队尾。
- 慢信号（如「用模型判断这句话说完没有」）必须带 `readAt`（各证据种类的 revision 计数快照），规则发现 `readAt` 里任一 revision 变了就丢弃这次判定 —— 这替代了旧的 `detectEnd`/`endProposal`。
- 命令只有四种：`begin` / `seal` / `cancel` / `interrupt`（`packages/core-agent/src/voice/policy/types.ts`，ADR 内联定义）。同一输入内第一个 `seal` 或 `cancel` 生效，后来的忽略。
- **规则里没有定时器**：静音上限按 `speech-activity` 事件的帧数累计（每个窗口都会到达），所以规则是纯函数，可测试、可搬去 worker/服务端。

实现落点：
- `packages/core-agent/src/voice/policy/rules.ts` —— 三条一等规则（`createSpeechActivityRule` / `createPauseRule` / `createEndJudgementRule`）。
- `packages/core-agent/src/voice/policy/engine.ts` —— 规则调度 + revision 记账。
- `packages/core-agent/src/voice/controller.ts` —— Runtime：`execute(command)` → `beginInput/seal/cancel/interrupt`。
- `packages/stage-ui/src/composables/audio/voice-controller.ts` —— Vue 绑定层（`markRaw`/`shallowRef`/`onScopeDispose`），把 `VoiceController` 挂到设备与 Pinia。

**VAD 规则的实际参数**（`packages/core-agent/src/voice/policy/rules.ts`）：

```ts
export const DEFAULT_SPEECH_THRESHOLD = 0.6
// threshold 0.6：首次开口要过 0.6
// 已在语音段内时只需 threshold * 0.3 = 0.18（迟滞，防止句中掉字）
minSpeechMs  = 300    // 短于 300ms 判为噪声，cancel
silenceMs    = 1200   // 累计静音 1200ms → seal
preRollMs    = 360    // 语音起点前回卷 360ms（从 AudioInput 历史里取）
```

`createPauseRule`：静音累计到 `pauseMs`（默认 1200）且已有转写文本时发 `pausedSignal` —— 这是**「可能在说完了」的软信号**，交给 `end-judge` 插件问模型，而不是硬切。`createEndJudgementRule` 收到 `endJudged === 'complete'` 且 `readAt` 仍然新鲜才发 `seal`。

注意「唤醒词」路径的差别：`start: { kind: 'after-silence' }` 会**等播放静音之后**才开始采集；`speech-onset` 路径则带 pre-roll 回卷。

### 2.2 怎么打断 TTS：完整调用链（带行号）

这是全仓库最值得抄的一段。打断不是独立的「stop」，而是**新输入自带的副作用**：

```
VAD 窗口 score >= threshold（且 echo gate 判定 accepted）
  └─ speechActivitySignal  (range, durationMs, score, accepted, discontinuity, wake)
      └─ createSpeechActivityRule.reduce()  →  commands:[{ type:'begin', input }]
          input.interruptTurns = target().interruptTurns   ← 谁要被闭嘴，由调用方给定
              └─ controller.execute('begin') → controller.beginInput()
                  └─ new SpeechInputAttempt(...).start()
                      └─ packages/core-agent/src/voice/input/attempt.ts:152
                         if (options.interruptTurns.length)
                           owner.interrupt({ turns, cause: 'speech-input' })
                         └─ packages/core-agent/src/voice/controller.ts:271 interrupt()
                             fadeMs = this.options.fadeMs ?? 100        // ← 默认 100ms 淡出
                             response.interrupt(cause, fadeMs)
                             └─ packages/core-agent/src/voice/output/response.ts:576
                                interrupt(cause, fadeMs) {
                                  this.outcome = 'interrupted'
                                  this.stop(cause, fadeMs)
                                }
                                stop(reason, fadeMs) {
                                  this.silence = this.playback.stop({ fadeMs })   // ① 先装淡出
                                  this.streams.forEach(s => s.cancel(reason))     // ② 再掐生产者
                                  this.intent?.cancel(reason)
                                }
                                ├─ PlaybackGroup.stop({fadeMs})
                                │   └─ AudioOutput.stop({fadeMs})  packages/audio/src/browser/audio-output.ts
                                │       gain.cancelScheduledValues(now)
                                │       gain.setValueAtTime(gain.value, now)
                                │       gain.linearRampToValueAtTime(0, now + fadeMs/1000)
                                │       nodes.forEach((_, src) => src.stop(end))
                                │       → resolve PlayedAudio{throughMs, interval}  （按音频时钟，不靠 UI 定时器）
                                └─ speech-pipeline cancelIntent()
                                    controller.abort(reason) → TTS fetch/ws 中断
                                    playback.stopByIntent(intentId, reason)
                                    → 未完成的 sequence 记为 null，占位不让序号错位
                      └─ attempt.ts:159  await interruption.silenced    ← ★ 等静音回执之后才真正开始采集
```

**四个必须注意的细节**（都有代码证据）：

1. **`fadeMs` 默认 100ms**（`controller.ts:273`），淡出是 Web Audio 的 `linearRampToValueAtTime`，A 类「硬切」是 `stop({fadeMs:0})`（`response.ts:567 cancel()` 用 0）。
2. **先淡出、后中断生产者**（`response.ts:587-590` 的注释就写着「The group installs its fade before stream cancellation requests individual clip stops」）—— 顺序反了会先丢包再淡出，听感是「戛然而止」。
3. **等 `interruption.silenced` 才开麦**（`attempt.ts:152-159`）。这是 AIRI 对回声的第一道工程防线：不自欺地一边放一边听。
4. **打断本身是可持久化事件**：`interruption.ts` 里 `VoiceInterruptionEvent{eventId, turn, cause, playback}`，`controller.ts:309 notifyInterruption()` 调 `recordInterruption` 落库，`done` 里返回 `'acknowledged' | 'queued' | 'failed'` —— 打断不是「UI 状态」，而是**进入对话历史的真实事件**（否则模型会以为自己是话没说完被打断的，而不是被人插话）。

### 2.3 回声（self-echo）怎么处理

先说清事实：**仓库里没有独立的 AEC 包**（全量路径检索 `aec` / `echo-cancel` / `self-hear` 均 0 命中）。ADR 把「echo cancellation」列为 *Device only* 角色，但实现是分散的、且偏「回避」而非「消除」。查到四道防线：

| 防线 | 位置 | 机制 |
| --- | --- | --- |
| ① 浏览器原生 AEC | `packages/audio/README.md` 示例 `microphoneSource({ audio: { echoCancellation: true } })` | 交给 `getUserMedia` 的 `echoCancellation` 约束（Chrome/Electron 用系统 AEC3）—— 实现细节在 UA 里，AIRI 未自己实现 |
| ② 打断后等静音再开麦 | `core-agent/src/voice/input/attempt.ts:152-159` | `await interruption.silenced` 拿到 `PlaybackReceipt`（音频时钟级）后才 `speech-onset` 采集 |
| ③ 采后抑制窗口 | `apps/stage-tamagotchi/src/renderer/utils/voice-input-suppression.ts` | `shouldSuppressVoiceInput({assistantSpeaking, suppressedUntil})`：TTS 播放中全程抑制；TTS 停后 `assistantSpeechCooldownDeadline()` 再冷却 **800ms**（`DEFAULT_ASSISTANT_SPEECH_INPUT_COOLDOWN_MS`）防止尾音 |
| ④ 频带噪声底门控 | `packages/stage-ui/src/libs/voice/band-gate.ts` | `VoiceBandGate`：噪声底快降慢升（0.25s 下落 / 每秒最多 0.02 上升），迟滞开合（+7dB 开 / +3dB 关），**必须持续 60ms 才开**（键盘敲击比两个频谱 hop 短），输出 smoothstep 0..1；该值就是 VAD 证据里的 `accepted` |

也就是说：`speechActivitySignal.accepted` 为 false 时，即使 score 过阈值也**不会** `begin`（`rules.ts` 里 `if (!accepted) return state`）—— 这是「别被自己的声音触发」的最后一道闸。

> **未验证**：②与④之间是否有「播放中的音频参考信号做主动相减」的自适应消除；代码里没有 `AudioWorklet` 形式的 NLMS/AEC 实现。`apps/stage-tamagotchi/src/main/*` 是否用系统级 loopback 做参考信号，未读到（`packages/electron-screen-capture` 只用于系统音频**采集**做口型，见 3.3）。

### 2.4 顺带一个反例：播放层的「抢话」策略

`packages/pipelines-audio/src/managers/playback-manager.ts` 提供 `maxVoices`、`maxVoicesPerOwner`、`overflowPolicy: 'queue' | 'reject' | 'steal-oldest' | 'steal-lowest-priority'`、`ownerOverflowPolicy: 'reject' | 'steal-oldest'`。默认 `maxVoices=1`、`overflowPolicy='queue'`、`ownerOverflowPolicy='steal-oldest'`。
含义：**默认只有一个「嗓子」**；同一 owner 的新音频会抢掉最老的，不同 owner 排队。多角色同时说话（宿舍场景）要先想清楚这里。

---

## 3. 口型同步方案

### 3.1 lipsync 包暴露什么（模型无关）

`packages/model-driver-lipsync/package.json` 的 `dependencies` 只有 **`wlipsync`** 一项 —— 没有 vue、没有 three、没有 pixi。exports 分成三个入口（刻意隔离副作用）：

| 入口 | 文件 | 内容 |
| --- | --- | --- |
| `.`（默认） | `src/live2d/index.ts` | `createLive2DLipSync(audioContext, profile, options)` Live2D 助手 |
| `./live2d` | 同上 | 同上（显式子路径） |
| `./shared/wlipsync` | `src/shared/wlipsync/vowel-driver.ts` | **纯逻辑**：`createWLipSyncVowelDriver()`、`WLIP_SYNC_VOWELS`、`wlipsyncProfile`；README 明确「has no Web Audio side effects. Node-based tools and tests can import it safely」 |
| `./runtime/wlipsync` | `src/runtime/wlipsync/index.ts` | `createWLipSyncNode(audioContext, profile)` → 浏览器专用 AudioWorkletNode |

**输入 = 音频（不是文本，不是 viseme 表）**，**输出 = 五个元音权重 + 一个嘴开合标量**：

```ts
// packages/model-driver-lipsync/src/live2d/index.ts
export interface Live2DLipSync {
  node: Awaited<ReturnType<typeof createWLipSyncNode>>   // AudioWorkletNode，把播放音频接进来
  getVowelWeights: () => Record<'A'|'E'|'I'|'O'|'U', number>  // 已从 AEIOUS 重映射，并按音量缩放
  getMouthOpen: () => number                            // 0..1，取最大元音权重
  connectSource: (source: AudioNode) => void
}
export interface Live2DLipSyncOptions {
  cap?: number                  // 默认 0.7，避免嘴张太大
  volumeScale?: number          // 0.9
  volumeExponent?: number       // 0.7，压峰
  mouthUpdateIntervalMs?: number// 40ms ≈25fps，避免抖
  mouthLerpWindowMs?: number    // 120ms，平滑
}
```

原始 worklet 输出是 **AEIOUS 六个值**（`RAW_KEYS = ['A','E','I','O','U','S']`），`S` 被视为静音/闭口，重映射到小 `I` 以避免硬跳变（`RAW_TO_VOWEL`）。

`./shared/wlipsync` 的纯驱动（VRM/MMD 共用）做了更多「表演」处理（`src/shared/wlipsync/vowel-driver.ts`）：

- 音量门：`amplitude = min(volume*0.9, 1) ** 0.7`；`amplitude < 0.04` 或最大权重 `< 0.05` 判静音；
- **160ms 迟滞**：即使瞬时静音，`now - lastActiveAt > 160` 才真正闭口（防止词间闭合成抽帧）；
- 只保留 **winner（主元音，上限 0.7）+ runner（次元音，上限 0.35×0.6）**，其余清零 —— 比「五个值都发」看起来更自然；
- 指数平滑：张嘴 50/s、闭嘴 30/s（`1 - exp(-rate*dt)`），最后整体 ×0.7。

README 明确了包边界（这是给下游的硬约束）：

> 「The package does not write weights to VRM expressions or MMD morphs. Each renderer owns that mapping.」
> 「Do not add Vue, Three.js, VRM, or MMD dependencies to this package.」

### 3.2 怎么接到 Live2D

链路：**TTS 播放音频 → `playback.connect(node)` → wLipSync worklet → mouthOpen → `ParamMouthOpenY`**。

`PlaybackDriver` 专门留了 hook（`packages/pipelines-audio/src/playback.ts`）：

```ts
/** Connect a node of the platform graph to the mixed audio, after the fades of each clip.
 *  Use it for consumers that need a graph node, such as a lip sync worklet. */
connect?: (node: TNode) => () => void
```
> 注释直接点名 lip sync worklet —— 说明这是**设计时就为口型预留的口子**，而且接的是「每段 clip 淡出之后」的混合信号（所以打断时口型会跟着淡出自然闭合，不需要额外处理）。

Live2D 侧的写入点（`packages/stage-ui-live2d/src/components/scenes/live2d/Model.vue`）：

```ts
// :404
coreModel.setParameterValueById('ParamMouthOpenY', mouthOpenSize)
// :505  作为 motion 的 final 插件，优先级压过 idle motion
motionManagerUpdate.register(useMotionUpdatePluginLipSync(mouthOpenSize, nowSpeaking), 'final')
// :551-552  另一路受控参数
coreModel.setParameterValueById('ParamMouthOpenY', modelParameters.value.mouthOpen)
coreModel.setParameterValueById('ParamMouthForm',  modelParameters.value.mouthForm)
```

`packages/stage-ui-live2d/src/stores/model-parameters.ts` 里 `defaultModelParameters` 含 `mouthOpen: 0`、`mouthForm: 0`（另有 angle/eye/brow/cheek/bodyAngle/breath 等一整套标准参数）。

**最有意思的一条**：Live2D 的口型可以不吃 TTS 音频，而吃**系统音频回环**。`apps/stage-tamagotchi/src/renderer/features/live2d/system-audio-lipsync.ts` 用 `getDisplayMedia({video:true,audio:true})` 拿桌面音频（Electron 侧 `@proj-airi/electron-screen-capture`），剥掉视频轨只留音轨，接 `createLive2DLipSync`，然后每帧 `getMouthOpen()` 发给上层。里面还有两段很务实的「修补」：

- `shapeMouthOpen()`：迟滞 0.035/0.08 + `normalized**0.72*1.65` 强调 + S 曲线，把分析器的软输出拧成可看的嘴型；
- `applySustainedMouthClosure()`：**故意在持续张大时随机插入 40–100ms 的强制闭口**。注释原话：「This deliberate short closure breaks up unnaturally sustained system-audio mouth openings… Remove it when the lipsync analyzer provides reliable short-term mouth-closure timing.」—— 这是「频谱类口型不可避免会把连续词糊成一张嘴」的真实工程兜底，抄的时候别以为它是 bug。

### 3.3 怎么接到 VRM

`packages/stage-ui-three/src/composables/vrm/lip-sync.ts` `useVRMLipSync(audioContext, connectSpeech, speechActive)`：

```ts
const VRM_EXPRESSION_BY_VOWEL = { A:'aa', E:'ee', I:'ih', O:'oh', U:'ou' }
// 每个渲染帧
const weights = vowelDriver.update(node, delta)      // 用 ./shared 的纯驱动
for (const vowel of WLIP_SYNC_VOWELS)
  vrm.expressionManager.setValue(VRM_EXPRESSION_BY_VOWEL[vowel], weight)
```
- `connectSpeech` 就是上层从 `AudioPlayback.connect` 传下来的一次性连接函数，`watch([lipSyncNode, connectSpeech])` 里 `onCleanup(connect(node))`。
- `speechActive === false` 时 `vowelDriver.reset()` 并 `releaseVisemes()` 归零 —— 防止「不说话了嘴还张着」。
- `ownsVisemes` 标记：如果别人（情绪系统）也在写 expression，本模块不抢所有权。

MMD 同理：`packages/stage-ui-mmd/src/composables/mmd/lip-sync.ts`（未细读，仅确认存在）。

### 3.4 mediapipe 输出的是 landmark，不是 blendshape

- 契约在 `packages/model-driver-mediapipe/src/types.ts`，`FaceState` 只有 `{ hasFace?, landmarks2d? }` —— **没有 blendshape / ARKit 52 通道**。
- `packages/model-driver-mediapipe/src/backends/mediapipe.ts` 用 `@mediapipe/tasks-vision`，`mode: 'split-tasks'`，单目标人物（`maxPeople: 1`），`run(frame, jobs, now)` 按需跑 `pose|hands|face`，每类可单独设 Hz。
- 面向 VRM 的转换在 `src/three/pose-to-vrm.ts`：把 pose landmark 变成 `VrmPoseTargets = Partial<Record<'hips'|'spine'|'chest'|...|'rightLowerLeg', {dir, pole}>>`（**骨骼方向 + 极向量**，不是旋转角），带 `axis` 镜像重映射、`confidence.minVisibility/minPresence` 门控、`stabilize.previousForward` 防 180° 翻转。`src/three/apply-pose-to-vrm.ts` 负责写进 VRM humanoid。
- 所以：**面部表情不走 mediapipe**。想用摄像头做表情，需要自己从 `face.landmarks2d` 几何推算（嘴角/眼睑距离），或另接 MediaPipe FaceLandmarker 的 blendshape 输出 —— AIRI 里没做（`viseme`/`blendshape` 全量路径检索 0 命中）。

### 3.5 表情/动作的真正入口：LLM 内联 special token

口型跟「说了什么」无关，只跟音频有关。**表情跟文本/语义有关的钩子在这里**：

- `packages/pipelines-audio/src/llm-streaming-control/parsers/`：`tokenAct()`（动作/表情标记）、`tokenDelay()`（停顿秒数）、`tokenCall()`（CALL 回调，带 manifest 提示词）。
- `speech-pipeline` 把文本流里的 special 当作 `TextToken.type='special'`，切片时保序（`timeline.ts` 单 `speech` 轨），最终发 `SpeechPipeline.onSpecial`。
- `packages/core-agent/src/voice/output/response.ts:267` `pipeline.on('onSpecial', segment => output.onSpecial?.(segment.special))`；`SpeechOutputEvent` 里也有 `playback-end` 之后的位置关系保证（「The chunker orders it after the audio before it」）。
- 控制字符用 Unicode 私用区 `\uE000` 做位置标记（`response.ts` 的 `controlMarker`），避免 markdown 转换丢位置。

亦即在 AIRI 里，「说这句话时挑眉」= LLM 输出 `[[act:...]]` 之类的 token → 被 chunker 定位到音频之后 → 舞台收到 `onSpecial`。**文本与音频的时间对齐靠 sequence，不靠时间戳猜测**。

### 3.6 TTS 文本前置处理（口型之外但同链路）

`packages/core-agent/src/voice/output/speech-transformation/`：
- `preprocessor/math/`、`preprocessor/money/`、`preprocessor/token/{path,address,tokens}`、`markdown.ts`、`language.ts`、`segmenter.ts`（`MarkdownSegmenter`）。
- 把公式念成话：`packages/speech-transformer-math`（KaTeX 解析 → MathJSON → 四语言措辞，README：「It is a rule system. It has no speech pipeline, no model, and no network」），化学 `\ce{}` 由 `packages/speech-transformer-chem` 作为它的 extension（`mhchemparser`）。
- 这层存在的原因：直接 `speak(markdown)` 会把 `**`、`$x^2$`、`1,234.56` 念成噪音。**星巢若直接 TTS Markdown，这就是必然踩的坑**。

---

## 4. 供应商抽象（provider-inference）

### 4.1 接口形态

核心类型：`packages/provider-inference/src/types.ts` → `ProviderDefinition<TConfig, TId>`。结构（节选真实字段）：

```ts
export interface ProviderDefinition<TConfig = Record<string, unknown>, TId extends string = string> {
  id: TId
  order?: number
  tasks: string[]                          // ['text-to-speech'] / ['speech-to-text','asr',...]
  name / nameLocalize({t}) / description / descriptionLocalize({t})
  icon? / iconColor? / iconImage?
  isAvailableBy?: () => MaybePromise<boolean>   // 运行时能力探测（WebGPU/Worker/wasm/桌面）
  requiresCredentials?: boolean                  // 本地服务设 false
  configuredBy?: 'user' | 'authentication'
  createProviderConfig: (ctx) => MaybePromise<$ZodType<TConfig>>  // ★ zod v4 schema，同时驱动设置页 UI
  onboardingFields?: (ctx) => MaybePromise<ProviderOnboardingField[]>
  createProvider: (config: TConfig) => MaybePromise<ProviderInstance>   // ★ 真正的适配器
  extraMethods?: {
    listModels? / listModelCatalog? / loadModel?
    listVoices?: (config, provider, model?, signal?) => Promise<VoiceInfo[]>   // ★ TTS 音色目录
    voiceCatalogConfig?: (config) => Record<string, unknown>                    // 缓存指纹
  }
  validators?: { validateConfig?[], validateProvider?[] }        // 探活（connectivity/model_list/chat_completions）
  capabilities?: {
    chat?:    { generation?: GenerationCapabilities, reasoning? }
    vision?:  { concurrentReads: number }
    transcription?: { protocol:'websocket'|'http'|'native', generateOutput, streamOutput, streamInput }
    speech?:  { transport: 'rest' | 'bidirectional-ws', voicesByModel? }   // ★
  }
}
```

`ProviderInstance` 直接复用 **xsai 家族**类型（`@xsai-ext/providers/utils`）：`ChatProvider` / `SpeechProvider` / `TranscriptionProvider` / `EmbedProvider` / `ModelProvider`，以及 `*WithExtraOptions` 变体。

`capabilities.speech.transport` 的语义（types.ts 原文注释，值得抄）：

- `rest`（默认）：宿主开一个 `pipelines-audio` 的 `IntentHandle`，**按 segment 逐段**调 provider 的 `speech()`。所有 OpenAI 形态的 HTTP TTS 都是这个。
- `bidirectional-ws`：宿主为整个 LLM intent 开**一条**流式 TTS WebSocket，把 LLM 原始 token 块直接转发，**不做客户端切句**；provider 的 `speech()` 在此路径不使用。
- 设计意图写得很直白：「a future provider (ElevenLabs streaming, OpenAI Realtime Voice, etc.) only needs to set this flag」。

注册表：`providers/registry.ts` 的 `defineProvider()` + `createProviderRegistry()`（重复 id 直接 throw，按 `order`/`name` 稳定排序）；`providers/index.ts` 导出 `portableProviderDefinitions` 数组，注释明确：

> 「Definitions that can load without Vue, Pinia, persistence, or Electron.」

`packages/provider-inference/README.md` 也划了界：这个包「runs in Node.js and Browser runtimes」，**不管**配置持久化 / Vue 视图 / Pinia / 认证 / Electron 原生 provider（那些留在 `@proj-airi/stage-ui`）。

### 4.2 怎么新增一个本地 TTS / ASR：三个现成模板

**模板 A：本地 HTTP TTS（最适合星巢）—— `providers/local/index-tts-vllm/index.ts`，全文只有 3.4KB，五步收官：**

```ts
// ① zod schema 就是设置页表单
const indexTtsConfigSchema = z.object({
  baseUrl: z.string().default('http://localhost:11996/tts/'),
  model:   z.string().default('IndexTTS-1.5'),
})
// ② createProvider 只返回一个"请求描述"，不是客户端实例
createProvider(config) {
  return { speech: () => ({ baseURL: config.baseUrl, model: config.model }) }
}
// ③ extraMethods.listVoices 拉音色列表
listVoices: async (config) => {
  const voices = await (await fetch(`${config.baseUrl}audio/voices`)).json()
  return Object.keys(voices).map(v => ({ id:v, name:v, provider:'index-tts-vllm',
    languages:[{code:'cn',title:'Chinese'},{code:'en',title:'English'}] }))
}
// ④ validators 探活（5s 超时，GET /audio/voices）
// ⑤ 注册进 providers/index.ts 的 portableProviderDefinitions
tasks: ['text-to-speech'], requiresCredentials: false
```

**这条路径跟星巢几乎同构**：IndexTTS 官方走 vLLM 部署，默认 `localhost:11996/tts/`；星巢已有 vLLM(8000) 的运维经验，加一个 11996 的 vLLM 服务即可。

**模板 B：本地流式 ASR（wasm + worker）—— `providers/local/sherpaw-transcription/index.ts`：**
- `createSherpawTranscriptionDefinition(host)` 是**工厂**而非直接 export：宿主注入 `{ models, workerURL, fetchModel, getInterfaceLanguage, isMobile }`，包本身不下载模型。
- `isAvailableBy: () => host.models.length > 0 && typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined'` —— 能力声明式。
- `capabilities.transcription = { protocol:'native', generateOutput:false, streamInput:true, streamOutput:true }`。
- `createProvider` 里 `await import('./runtime')` **懒加载**，Node 端 import 定义不会触发 wasm。
- README 说明默认模型选择策略（中文/英文桌面用 X-ASR，移动端用 Paraformer）。

**模板 C：OpenAI 兼容 ASR/TTS —— `providers/cloud/openai-audio/index.ts`（11.5KB，一个文件四个 provider）**：`providerOpenAIAudioSpeech`、`providerOpenAIAudioTranscription`、`providerOpenAICompatibleAudioSpeech`、`providerOpenAICompatibleAudioTranscription`。**whisper.cpp / faster-whisper / XTTS / GPT-SoVITS 只要暴露 `/v1/audio/transcriptions` 或 `/v1/audio/speech`，就零代码接入**，只填 baseUrl。

### 4.3 一次 TTS 请求实际长什么样

`GenerationProvider.generation(model, options)` 只负责**选协议**并返回请求配置（`GenerationRequest = {protocol:'chat-completions',config} | {protocol:'responses',config,webSearch}`）；`generation.ts` 里还有 `openAIProtocols`（默认 `responses`）与 `compatibleProtocols`（默认 `chat-completions`）两套默认，以及 `supportsResponsesAudioInputEndpoint()`（只对 `openrouter.ai/api/v1` 开 `input_audio`，因为 OpenAI 官方 Responses 拒收音频）—— 这类「按 endpoint 白名单开能力」的写法，比按模型名猜能力可靠得多。

---

## 5. 可复用度评估（目标栈：React 19 + Vite + Fastify + Electron）

### 5.1 先看硬事实：这些包几乎都不在 npm 上

逐个查了 `package.json` 的 `private` 字段 + `registry.npmjs.org`：

| 包 | `private` | npm 上存在？ | 结论 |
| --- | --- | --- | --- |
| `@proj-airi/pipelines-audio` | **true** | 404 | 只能抄源码 |
| `@proj-airi/audio` | **true** | 404 | 只能抄源码 |
| `@proj-airi/model-driver-lipsync` | **true** | 404 | 只能抄源码 |
| `@proj-airi/model-driver-mediapipe` | **true** | — | 只能抄源码 |
| `@proj-airi/provider-inference` | **true** | 404 | 只能抄源码 |
| `@proj-airi/speech-transformer-math` / `-chem` | **true** | — | 只能抄源码 |
| `@proj-airi/motion-driver-magic` / `model-driver-magic-live2d` | **true** | — | 只能抄源码 |
| `@proj-airi/core-agent` / `@proj-airi/stage-ui` | **true** | — | 只能抄源码 |
| **`@proj-airi/stream-kit`** | undefined | **200，latest 0.15.5** | **可以 `npm i`** |
| **`@proj-airi/better-ws`** | undefined | — | **可以装**（未查 npm，仅 private 未设） |

推论：**「嵌入」= 把那几个目录 copy 进 `src/vendor/airi/` 或做成 pnpm workspace 子包**，不是装依赖。这反而是好事——AIRI 用 `catalog:` / `workspace:*` 协议，直接装包会拖进整个 monorepo 的 catalog 解析。

### 5.2 逐包判定（框架无关 vs 绑 Vue）

| 包 | 依赖里的框架痕迹 | 复用判定 | 证据 |
| --- | --- | --- | --- |
| `stream-kit` | **deps 为空 `{}`** | ✅ **直接可用**（还是 npm 包） | `package.json`、README：「no UI, audio, or provider dependency」 |
| `pipelines-audio` | 无 vue/pinia；只有 `fft.js`/`clustr`/`nanoid`/`eventa` | ✅ **核心可直搬**（React 也能用，全是 `ReadableStream` + `AbortController`） | README：「It does not depend on a UI」「Do not use it for Vue or Electron lifecycle state」；`package.json` 无 peerDependencies |
| `audio` | `peerDependencies: { vue: ">=3" }`，**但源码里没有 vue import**（`src/browser/sources.ts` 只 import stream-kit/nanoid） | ✅ 可搬，注意两点：① `import CaptureWorkletURL from './capture.worklet?worker&url'` 是 **Vite 专有语法**（星巢用 Vite，OK；用 tsc 直编会挂）② `mediabunny` 需要一起装 | `src/browser/sources.ts` 的 import 列表；`package.json` peer |
| `model-driver-lipsync` | deps 只有 `wlipsync` | ✅ **最干净的一个**，`./shared/wlipsync` 是纯逻辑、Node 可 import；`./runtime/wlipsync` 才碰 Web Audio | README 的「When not to use it」三条禁令 |
| `speech-transformer-math` / `-chem` | `katex` / `mhchemparser` | ✅ 直接可用（纯规则） | README：「any project can use it」 |
| `provider-inference` | 无 vue；依赖 xsai 全家桶 + `unspeech` + `model-bank` + `zod` | ✅ 定义层可搬；**但它只出「配置 + 实例」**，真正发请求要靠 xsai（React 端照样能用） | README：「runs in Node.js and Browser runtimes」「Do not use this package for … Vue views, Pinia state」 |
| `better-ws` | `crossws`/`h3`/`srvx` | ⚠️ 它是给 AIRI 的 h3/crossws 服务端用的；星巢是 **Fastify**，语义可抄（重连策略、peer 存活），代码别搬 | `package.json` deps |
| `core-agent/src/voice/policy` | 纯函数（事件进、命令出） | ✅ **规则层可直接抄**，是最好的「可测试状态机」范本 | ADR：「The policy is a pure function of events」「can move to a worker or a server without a rewrite」 |
| `core-agent/src/voice/controller` + `output/response` | `@moeru/eventa` + `nanoid` | ⚠️ 结构可抄，但 eventa 是 AIRI 自家事件总线，React 项目要换成自己的 emitter | `controller.ts` imports |
| `stage-ui`（`composables/audio/*`、`stores/*`） | **Pinia + Vue ref/markRaw/onScopeDispose** | ❌ **强绑 Vue**，只能读思路 | `composables/audio/voice-controller.ts`：`markRaw`/`shallowRef`/`onScopeDispose`/`useSettingsAudioDevice` |
| `stage-ui-live2d` | `pixi-live2d-display` + `pinia` + `.vue` SFC | ❌ 绑 Vue + pixi；**但 `Model.vue` 里那 20 行 `setParameterValueById` 清单可以直接抄** | `package.json` deps 里 `pinia`/`vue`/`pixi-live2d-display` |
| `stage-ui-three` | `three` + `@pixiv/three-vrm` + Vue composables | ❌ 绑 Vue；`lip-sync.ts` 的映射表（5 行）可抄 | `composables/vrm/lip-sync.ts` imports `reactive/shallowRef/watch` |
| `stage-layouts` | Vue | ❌ 但 `use-chat-interruption.ts` 值得读 | 路径存在 |
| `model-driver-mediapipe` | `@mediapipe/tasks-vision` + `three` + `@pixiv/three-vrm`，**无 vue** | ✅ 可搬（纯 TS），但它是动捕不是口型 | `package.json` |

### 5.3 Electron 特殊项（星巢已有桌宠，这块相关）

- `apps/stage-tamagotchi/src/main/services/airi/apple-speech-transcription/index.ts` —— macOS 原生 ASR（**未读实现，未验证**）。
- `packages/electron-screen-capture` —— 系统音频回环采集（`getDisplayMedia` + `desktopCapturer`），用于「用系统声音驱动口型」。星巢的 Electron 壳 `apps/desktop/main.cjs` 若要做同款，需要在 `webPreferences` 与 `session.setDisplayMediaRequestHandler` 上配合 —— **未验证 AIRI 具体怎么配**（没读该包源码）。
- `packages/electron-eventa`、`electron-vueuse`：事件总线跨进程封装，React 项目用 IPC 自己写即可。

### 5.4 一个被低估的可复用资产：`packages/testing-audio`

`packages/testing-audio/README.md` 第一行就是完整回声：

```
input.wav -> virtual microphone -> VAD -> ASR -> LLM -> TTS -> playback -> UI
```

它用 Playwright 的 fake microphone + 自带 audio-aware 的 `describe/it/expect`，把**录音文件当真人说话**跑通整条链路，还有 `cases/wake-word/`、`cases/wake-word-routing/`、`cases/wake-word-second-pronunciation/` 等现成用例。
→ 对星巢：语音功能最容易烂在「改一行 VAD 参数，效果全变但没人知道」。这种 **wav → 虚拟麦 → 全链路断言** 的回归装置，比多接一个 TTS 供应商更值钱。

---

## 6. 给「星巢」的落地建议（加语音输入 + 语音回复 + 口型）

### 6.0 星巢现状与 AIRI 的映射

| 星巢现状 | AIRI 对应物 | 差距 |
| --- | --- | --- |
| React 19 + Vite 7 + TS | Vue 3 + Vite + Pinia | 只能抄 `pipelines-audio` / `stream-kit` / `lipsync` 等框架无关包 |
| Fastify 5 + SSE（`src/server/gateway.ts` 统一网关） | `provider-inference` + xsai | 星巢网关是「自家流式封装」，**不需要 xsai**；语音只在「边缘」接 OpenAI 兼容端点即可 |
| 本地 Qwen27B(vLLM:8000) / Swift-1.5(:8080) 对话 | `GenerationProvider` | 已有，不动 |
| ComfyUI 出图 | 无 | 无关 |
| 桌宠 PetDock/PetWindow + 宿舍/fish-house | `stage-ui-live2d` + `stage-layouts` | 星巢是 React DOM/SVG 立绘（`characters.ts` 的 `chibiSvg`），**不是 Live2D** → 口型要降级实现 |
| `/api/companion/input` 独立输入 + `observe` 读屏 | `core-agent` 语音输入层 | **这是最强的复用点**：语音输入天然是「另一种独立输入」，走同一条路由最省 |
| `data/starnest.db`（node:sqlite） | — | 打断事件需要落库（AIRI 用 `recordInterruption`） |

### 6.1 最小可行路径（MVP：能对着桌宠说话、它出声回、嘴会动）

**总工期估算：单人 6–9 人日**（不含 TTS/ASR 服务端部署，那部分 1–2 人日另计）。分四步，每步都能单独上线、单独回滚。

#### Step 1（0.5 人日）服务端：两个 OpenAI 兼容的「哑管道」

星巢 `src/server/routes/` 新增 `voice.ts`，只做转发，**不碰现有 gateway**：

```
POST /api/voice/asr   → 转发到本地 whisper 服务 /v1/audio/transcriptions（multipart）
POST /api/voice/tts   → 转发到本地 TTS 服务 /v1/audio/speech，返回 audio/mpeg 流
GET  /api/voice/health → 两个上游的探活（照抄 index-tts-vllm 的 validators 思路：5s 超时 + 明确中文错误）
```

- 依赖：**零新依赖**（Fastify 原生 `request.file()` 需 `@fastify/multipart`，若已有则复用）。
- ASR 选型建议：`whisper.cpp` 的 `server` 或 faster-whisper，暴露 OpenAI `/v1/audio/transcriptions`；中文小模型 `ggml-small` 起步。
- TTS 选型建议（按落地难度排序）：
  1. **最快**：`GPT-SoVITS` / `CosyVoice` 社区 OpenAI 兼容封装；
  2. **与星巢 vLLM 经验同构**：**IndexTTS + vLLM**（AIRI 直接给了 provider 模板，默认 `localhost:11996/tts/`，`GET /audio/voices` 返回音色表）；
  3. 不推荐先上：云端 ElevenLabs（违反本地优先，且 `data/` 隐私边界要重审）。
- 风险：**显存**。星巢硬约束是同一时间只开一个重引擎、空闲内存 ≥12GB。Qwen27B(vLLM) 常驻 + TTS/ASR 同时跑会撞车 → 见 6.3。

#### Step 2（2–3 人日）前端：麦克风 + VAD + ASR 回路（**先不接 LLM**）

这一步的验收标准是「说一句话，`/api/companion/input` 收到文本」，不涉及任何语音输出。

```
src/web/lib/audio/  （新建，纯 TS，框架无关，可直接从 AIRI 抄）
  pcm-source.ts      ← 抄 packages/audio/src/browser/sources.ts 的 microphoneSource
  audio-input.ts     ← 抄 packages/pipelines-audio/src/audio-input.ts（多订阅 + history 回放，约 300 行）
  vad-client.ts      ← 抄 silero-vad.ts + worker 模式（@huggingface/transformers 加载 onnx-community/silero-vad）
  band-gate.ts       ← 抄 packages/stage-ui/src/libs/voice/band-gate.ts（约 100 行，纯数学，最划算）
  speech-rule.ts     ← 抄 core-agent policy/rules.ts 的 createSpeechActivityRule（阈值 0.6 / 0.18 / 300ms / 1200ms / 360ms 预卷）
```

- **必须新装依赖**：`@huggingface/transformers`（含 onnxruntime-web）。这是**唯一一处硬新增**，约 10–20MB wasm + 模型文件，按需从 `onnx-community/silero-vad` 拉。
- 与星巢现有约定的一致性：音频帧坐标用 `{sourceId, frame}`（对应 AIRI 的 `PcmBlock`），**不要**用 `AudioBuffer` 时间戳裸传 —— 这是后面做打断/回卷的地基。
- **关键取舍**：VAD 一定要放 **Web Worker**（ARCH 里 Silero 12.5MB 模型跑主线程会卡桌宠动画）。
- 收起/不说话时**必须**能真正关麦（`AudioInput` 最后一个订阅者退出即 `source.open` 的 `AbortSignal` 释放，照抄这个生命周期，别写 `stream.getTracks().forEach(stop)` 散落各处）。

#### Step 3（2 人日）语音回复 + 打断

```
src/web/lib/voice/
  speech-pipeline.ts  ← 抄 pipelines-audio/src/speech-pipeline.ts（470 行，核心；ttsMaxConcurrent=4）
  tts-chunker.ts      ← 抄 processors/tts-chunker.ts（切句策略，16KB，含 boost/limit/hard/flush 四种边界）
  playback.ts         ← 抄 pipelines-audio/src/playback.ts + audio/src/browser/audio-output.ts（淡出在这）
```

- **接星巢已有的 SSE 对话流**：现有 `gateway.ts` 已经在流式吐 token → 把它接成 `IntentHandle.writeLiteral()/writeEnd()`，不需要改对话逻辑。
- **打断接线（最重要的一段，抄 AIRI 的顺序）**：
  1. VAD 说「有人在说话」→ **先** `playback.stop({fadeMs: 100})`；
  2. **再** `abort()` 掉 TTS 请求与 SSE 的 reader；
  3. **等** `silenced` 回执（音频时钟级，不是 `setTimeout`）；
  4. **然后**才开麦 + 360ms 预卷；
  5. 打断事件写进 `starnest.db`（新增一张 `voice_interruptions` 表：`event_id/turn_id/cause/played_ms/at`），并**作为一条系统消息进对话上下文** —— 否则模型不知道自己被打断过，下一句会接错。
- **回声**：MVP 阶段用 AIRI 的「回避三件套」就够了（浏览器 `echoCancellation:true` + 播完 800ms 冷却 + 频带 gate），**不要**一上来自己写 AEC。
- 踩坑预警：星巢 PetWindow 是独立 BrowserWindow，**`AudioContext` 必须在用户手势里创建/`resume()`**（AIRI 的 `capture.ts` 注释也强调「Start this in the click handler. getUserMedia starts before the first await」）。

#### Step 4（1–2 人日）口型（星巢版，**不抄 Live2D，抄「包边界」**）

星巢桌宠是 `src/shared/characters.ts` 的 `chibiSvg` 立绘 + `PetDock/PetWindow`，**没有 Live2D 也没有 VRM**。所以正确做法是抄 AIRI 的**接口设计**而不是它的渲染代码：

```
src/web/lib/lipsync/
  analyse.ts   ← 抄 wlipsync 的思路：AnalyserNode(fftSize 1024, smoothing 0.8) 取频谱
              （若不想引 wlipsync 依赖，先用「音量 + 3 段频带能量」近似 A/I/U 三档）
  mouth.ts     ← 抄 model-driver-lipsync/src/shared/wlipsync/vowel-driver.ts 的表演处理：
                 winner+runner 只留两个、上限 0.7/0.35、160ms 静音迟滞、开 50/s 关 30/s 指数平滑
  svg-mouth.ts ← 映射到 chibiSvg 的嘴部 path：mouthOpen 0..1 → 嘴高；mouthForm → 嘴角弧度
```

- 接入点用 AIRI 的 `playback.connect(node)` 思路：**把 AnalyserNode 挂在「打断淡出之后」的节点上**，这样打断时嘴型跟着淡出自然闭合，不需要额外状态机。
- 若只做「音量驱动张嘴」（不做元音区分）：**半天**就能有 80% 的观感，建议先上这个，再迭代。
- 若后续要上 Live2D：直接抄 `Model.vue:404` 那行 `setParameterValueById('ParamMouthOpenY', x)`，参数名是 Live2D Cubism 标准，不用猜。
- **务必抄这个补丁**：`applySustainedMouthClosure()` —— 持续张嘴时随机插 40–100ms 闭口，否则「连续说话」看起来像嘴卡住。这是 AIRI 用注释认领的工程债，也是观感分水岭。

### 6.2 依赖清单（新增）

| 依赖 | 用途 | 体积/风险 | 可否避免 |
| --- | --- | --- | --- |
| `@huggingface/transformers`（+ onnxruntime-web） | Silero VAD | ~wasm + 模型；Worker 里跑 | 可换 `@ricky0123/vad-web`；不建议砍 |
| `wlipsync` | 元音级口型 | 小（AudioWorklet） | **MVP 可不装**，先用音量近似 |
| `@fastify/multipart` | ASR 上传 | 极小 | 若已有则零新增 |
| — | 播放/管线/状态机 | **零新增**（全是原生 Web Audio + ReadableStream） | — |

> 星巢 `AGENTS.md` §5 要求「不新增依赖前先问」——上表就是给这个问题的答案：**真正绕不过的只有 VAD 一项**。

### 6.3 风险清单（按「会真的炸」排序）

| 风险 | 具体表现 | 缓解（有 AIRI 先例） |
| --- | --- | --- |
| **显存/内存打架** | Qwen27B(vLLM) 常驻 + TTS + ASR 同时加载 → 违反星巢「空闲 ≥12GB、同时只开一个重引擎」硬约束，重演 2026-11-24 的 OOM | ASR 用 `whisper.cpp`（CPU/量化，不抢显存）；TTS 优先 CPU 可跑的 GPT-SoVITS；**TTS 用独立进程按需起停 + 冷却 30–60s**（星巢既有纪律）；先不做流式 TTS，用「整句合成」降峰值 |
| **回声自激** | 桌宠出声 → 麦克风听到 → 再次触发对话，无限循环 | AIRI 四道防线（见 2.3）；**其中「等 silenced 再开麦」和「800ms 冷却」是必做项**，二者任一缺失都会自激 |
| **首 token 延迟破坏「全双工」感** | Qwen27B 首 token 若要 1.5s+，用户会觉得「它没在听」 | AIRI 用 `SpeechPipeline` 的 segment 流式（第一句切出来就合成）；星巢必须**边收 SSE 边切句**，不能等整段回答。切句直接用 `tts-chunker.ts` |
| **VAD 中文/环境误触发** | 风扇、键盘声被当成说话 | `band-gate.ts`（60ms 最短开合 + 噪声底自适应）+ `minSpeechMs=300`；先把 `silenceMs` 调到 1200，别急着降到 600 |
| **Electron 权限与手势** | PetWindow 里 `getUserMedia` 被拒 / `AudioContext` suspended | 麦克风权限在主窗口申请一次并持久化；播放节点在用户点击「开始陪伴」时创建 |
| **口型与音频不同步** | 嘴动但没声 / 声停嘴还张 | 用 `speechActive` 显式门控（抄 `useVRMLipSync` 的 `speechActive.value === false → reset()`），不要靠「音量小于阈值」隐式判断 |
| **打断后上下文错乱** | 模型以为自己说完了，接着答上一句 | 打断事件必须落库 + 进上下文（AIRI 的 `VoiceInterruptionEvent`）；这是最容易漏、修起来最贵的一条 |
| **框架迁移成本** | 直接照抄 `stage-ui` 会拖进 Vue/Pinia | 只抄「列在 5.2 表里 ✅ 的行」；`stage-ui` 一律只读思路 |

### 6.4 如果只做一件事

**先抄 `pipelines-audio/src/speech-pipeline.ts` 的「intent / segment / sequence」三级结构 + 打断顺序（淡出→abort→等静音→再开麦），把口型和 VAD 都放后面。**
理由：语音功能 90% 的「智能感」来自「能不能被随时打断且不炸」，而这部分是纯 TypeScript、零框架依赖、约 500 行、可直接搬。VAD 与口型都可以先用粗糙实现顶上（阈值 + 音量），但打断顺序错了会自激、会卡死、会污染上下文，返工成本最高。

---

## 7. 未验证清单（诚实边界）

以下内容**没有**读到实现，任何下游引用都应重新核实：

1. `apps/stage-tamagotchi/src/main/services/airi/apple-speech-transcription/index.ts` 的实现（仅确认路径存在、package.json 有引用）。
2. `packages/electron-screen-capture` 的 Electron 侧 `setDisplayMediaRequestHandler` 配置 —— 系统音频口型能否在星巢的 `apps/desktop/main.cjs` 里复现，取决于这一处。
3. `packages/stage-ui-mmd/src/composables/mmd/lip-sync.ts`（仅确认存在）。
4. `@proj-airi/better-ws` 是否在 npm 上（只确认 `private` 未设）。
5. `model-driver-magic-live2d` 的 `filter.ts` 具体滤波参数（只读了 `driver.ts` 的接口形状）。
6. AIRI 是否有「播放中参考信号做主动回声消除」的实现 —— 全量路径检索 `aec`/`echo-cancel` 0 命中，判断为**没有**，但未逐文件确认。
7. `packages/stage-ui/src/workers/vad/silero-vad.worker.ts` 的窗口调度细节（只读了 `silero-vad.ts` 与 `silero-vad-model.ts` 的契约）。
8. 本章对星巢工作量的估算（6–9 人日）是工程判断，**不是**从代码量推导的严格结果。
