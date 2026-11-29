# Project AIRI · 舞台渲染 / 角色驱动 / 布局 解构报告

> 抓取时间：2026-11-27 19:00–19:40（Asia/Shanghai）
> 抓取方式：`api.github.com/repos/moeru-ai/airi/git/trees/main?recursive=1`（一次拿全 8184 个路径）+
> `raw.githubusercontent.com/moeru-ai/airi/main/<path>` 定点取文件（Node `fetch`，`--use-system-ca`）。
> 版本基线：`main` 分支，root 版本 `0.15.4`（与 `packages/stage-ui/package.json` 一致）。
> 结论均给出「包名 / 文件路径 / 依赖名」级证据；凡未亲眼读到的写「未验证」。
>
> 覆盖包：`stage-ui`、`stage-ui-live2d`、`stage-ui-three`、`stage-ui-mmd`、`stage-ui-spine`、`stage-ui-tachie`、
> `stage-layouts`、`stage-pages`、`stage-shared`、`ui-transitions`、`timeline-canvas`、`ui-timeline`、
> `model-driver-lipsync`、`model-driver-magic-live2d`、`motion-driver-magic`；
> 应用侧 `apps/stage-web`、`apps/stage-tamagotchi`、`apps/stage-pocket`。

---

## 0. 结论速览

1. **AIRI 没有统一的 `StageModel` 接口，也没有渲染后端插件注册表。** `stage-ui` 定义的是**一个枚举 + 一张格式表 +
   一组约定**：`StageModelRenderer = 'live2d' | 'vrm' | 'spine' | 'tachie' | 'mmd' | 'godot' | 'disabled'`
   （`stage-ui/src/stores/settings/stage-model.ts:13`），由 `DisplayModelFormat → renderer` 的 `switch` 推导出来
   （同文件 `:94-115`）。真正的"热插拔"发生在**模型（DisplayModel）层面**，而不是渲染器层面。
2. **`Stage.vue` 是"配电盘"**：一个 822 行的组件里 `v-if` 五个渲染器、五个 `ref`、五套 props，靠**命名约定**统一——
   每个后端都提供 `canvasElement()` / `captureFrame()` / `setEmotion(name, intensity)`，仅此而已。
   没有任何 TypeScript `interface Renderer` 约束它们。
3. **Live2D = `pixi-live2d-display@^0.4.0` + `@pixi/*@^6.5.10`**（不是自研接入，仓库里有 266 行
   `patches/pixi-live2d-display.patch`）；Cubism Core 不进仓库，构建期由 `@proj-airi/unplugin-live2d-sdk`
   的 `DownloadLive2DSDK()` 下载。
4. **VRM = `three@^0.185.1` + `@pixiv/three-vrm@^3.5.5` + TresJS（`@tresjs/core@^5.8.3`，Vue 声明式 three）**，
   口型走 `wlipsync` AudioWorklet → AEIOU → VRM blendshape `aa/ee/ih/oh/ou`；弹簧骨/物理直接由 three-vrm 的
   `springBoneManager` 承担，没有自研物理。
5. **最值得抄的两个设计**（详见 §7.4）：①**「格式表 → 渲染器适配器」+ 三层通道（情绪 / 动作 / 口型）的注册
   与分派方式**；②**「参数所有权（ownership）」模型**——口型、表情、待机动作、触摸反应各自声明自己"拥有"哪些参数，
   冲突时按相位让位（Live2D 的 pre/layer/final 插件链、VRM 的 viseme 让位是最干净的实现）。
6. 桌面侧：`apps/stage-tamagotchi` 用 `transparent:true + frame:false + hasShadow:false`、`setAlwaysOnTop(true,'screen-saver')`、
   `setIgnoreMouseEvents(true,{forward:true})` + 主进程光标 + 渲染进程命中测试实现点击穿透。
   **星巢桌宠在这些点上已基本对齐**（`apps/desktop/main.cjs:304-331`、`src/web/pages/PetWindow.tsx:132-185`）。

---

## 1. 舞台抽象：`stage-ui` 到底定义了什么

### 1.1 包拓扑（依赖方向，非推测，来自各 `package.json`）

```
                        ┌─────────────────────────────┐
                        │        stage-ui (0.15.4)     │  ← 聚合层：Stage.vue / 设置 / 角色卡 / 聊天 / 语音
                        │  "Shared core for stage"     │
                        └──────────────┬──────────────┘
        ┌──────────────┬───────────────┼────────────────┬──────────────┐
        ▼              ▼               ▼                ▼              ▼
 stage-ui-live2d  stage-ui-three   stage-ui-mmd   stage-ui-spine  stage-ui-tachie
   (Pixi + Live2D)  (three + VRM)  (three-mmd)    (spine-webgl)   (Pixi 立绘)
        │              │               │
        └──────────────┴───────────────┴──► model-driver-lipsync (wlipsync)
                                          model-driver-magic-live2d
                                          motion-driver-magic
```

证据：`packages/stage-ui/package.json` 的 `dependencies` 里同时列了
`@proj-airi/stage-ui-live2d` / `-three` / `-mmd` / `-spine` / `-tachie`（workspace:^），
以及 `@proj-airi/model-driver-lipsync`、`@proj-airi/model-driver-magic-live2d`、`@proj-airi/motion-driver-magic`、
`@proj-airi/timeline-canvas`、`@proj-airi/ui-timeline`。
注意：`stage-ui` 的 `exports` 里 `"./components/scenes"` 只转出了 `WidgetStage`、`ViewControlSlider`、
`Live2DScene`、`TachieScene`（`stage-ui/src/components/scenes/index.ts`），其余后端由 `Stage.vue` 内部静态 import。

> 架构含义：**后端是编译期耦合、运行期单选**。任何用了 `stage-ui` 的应用都会把 5 个后端打进 bundle
> （这也是 `apps/stage-web/package.json` 只需显式声明 live2d + three 两个的原因：其余经 `stage-ui` 传递依赖进来）。

### 1.2 模型注册：`DisplayModelFormat → renderer` 表

这是全套系统唯一的"注册表"，在 `stage-ui/src/stores/settings/stage-model.ts`：

```ts
export type StageModelRenderer = 'live2d' | 'vrm' | 'spine' | 'tachie' | 'mmd' | 'godot' | 'disabled' | undefined

function resolveBuiltInStageModelRenderer(model?: DisplayModel): BuiltInStageModelRenderer {
  switch (model.format) {
    case DisplayModelFormat.Live2dZip:      return 'live2d'
    case DisplayModelFormat.VRM:            return 'vrm'
    case DisplayModelFormat.SpineZip:       return 'spine'
    case DisplayModelFormat.TachieZip:      return 'tachie'
    case DisplayModelFormat.PMXZip:
    case DisplayModelFormat.PMXDirectory:
    case DisplayModelFormat.PMD:            return 'mmd'
    default:                                return 'disabled'
  }
}
```

格式枚举（`stage-ui/src/stores/display-models.ts:20-29`）：

| `DisplayModelFormat` | 值 | 归属渲染器 |
| --- | --- | --- |
| `Live2dZip` | `live2d-zip` | live2d |
| `Live2dDirectory` | `live2d-directory` | live2d |
| `VRM` | `vrm` | vrm |
| `SpineZip` | `spine-zip` | spine |
| `TachieZip` | `tachie-zip` | tachie |
| `PMXZip` / `PMXDirectory` / `PMD` | `pmx-zip` / `pmx-directory` / `pmd` | mmd |

`DisplayModel` 只有两种载体（同文件 `:31-53`）：`{type:'file', file: File}` 与 `{type:'url', url: string}`；
加载时统一归一化成 blob URL 或原 URL（`stage-model.ts:192-202`，`URL.createObjectURL` + `revokeObjectURL` 生命周期管理）。
每个渲染器还有**自己的设置作用域**（`settingsScopeByRenderer`，`:17-23`）：
`live2d→'live2d'`、`vrm→'three'`、`mmd→'mmd'`、`spine→'spine'`、`tachie→'tachie'`，
即"设置按模型 id 隔离"（`setActiveDisplayModelForSettings(scope, model.id)`，`:208-210`）。

同一 store 还有 `setStageModelRenderer()` / `restoreBuiltInStageModelRenderer()`（`:221-227`）：
允许临时把渲染器切成 `godot`（占位实验），再恢复成格式推导值。这是**唯一的手动覆盖入口**。

### 1.3 角色侧：`AvatarModelReference<TType, TConfig>`

真正带类型的"模型接口"在 `packages/core-character/src/avatar-model.ts`（纯 TS，无渲染依赖）：

```ts
export const avatarModelTypes = ['live2d','vrm','mmd','spine','tachie'] as const

export interface AvatarModelReference<TType extends AvatarModelType = AvatarModelType, TConfig = unknown> {
  readonly id: string
  readonly displayModelId: string   // 指向 DisplayModel
  readonly type: TType
  readonly config: TConfig          // 类型专属配置契约
}
```

- Live2D 给了真实 `TConfig`：`Live2DAvatarModelConfig { controls: Live2DControlPolicy }`，
  `Live2DControlPolicy = { disabledExpressions: string[], disabledMotions: string[] }`
  （`stage-ui-live2d/src/types/avatar-model.ts`）——**角色级"禁用某表情/某动作"的白名单机制**。
- 其余四个后端是**空配置占位**：`UnconfiguredAvatarModelReference<'vrm'|'mmd'|'spine'|'tachie'>`
  = `AvatarModelReference<T, Record<string, never>>`（`stage-ui/src/types/avatar-model.ts`）——
  即 vrm/mmd/spine/tachie **还没有"角色级模型配置"契约**，配置全在全局设置 store 里。

> 这是 AIRI 自身的一处**未完成**：类型系统只对 Live2D 做了能力声明（哪些动作/表情可以用），
> 其余后端无法按角色限制能力。抄的时候要补齐这一点。

### 1.4 `Stage.vue`：配电盘式编排

`packages/stage-ui/src/components/scenes/Stage.vue`（822 行）。结构非常直白：

```ts
const vrmViewerRef   = ref<InstanceType<typeof ThreeScene>>()
const live2dSceneRef = ref<InstanceType<typeof Live2DScene>>()
const spineSceneRef  = ref<InstanceType<typeof SpineScene>>()
const tachieSceneRef = ref<InstanceType<typeof TachieScene>>()
const mmdSceneRef    = ref<InstanceType<typeof MMDScene>>()

defineExpose({
  canvasElement,            // 按 renderer 分派到对应 ref
  captureFrame,             // 同上
  readRenderTargetRegionAtClientPoint,   // 只有 VRM 实现
  setExpression,            // 只有 VRM 实现
})
```

模板里是 5 个 `v-if`（`:696-785`），每个后端一套 props。**各后端的"共同契约"是隐式的**：

| 约定 | live2d | vrm(three) | mmd | spine | tachie |
| --- | --- | --- | --- | --- | --- |
| `v-model:state` (`pending/loading/mounted`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| `:model-src` / `:model-id` / `:paused` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `:background-url`（画进同一 canvas，便于一次 readback） | ✅ | ✅ | ✅ | ✅ | ✅ |
| `canvasElement()` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `captureFrame()` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `setEmotion(name, intensity)` | ✗（走 motion 通道） | ✗（走 expression 通道） | ✅ | ✅ | ✅ |
| `setExpression(name, intensity)` | ✗ | ✅ | ✗ | ✗ | ✗ |
| `@error` / `@touch` / `@vrm-interact` | error+touch | error+vrm-interact | error | error | error |

结论：**AIRI 用"约定 + 类型断言"代替接口**。`stage-ui-mmd/README.md` 自己写得很清楚：

> "The package exposes the same scene contract as the other renderers, so it is wired through
> `@proj-airi/stage-ui`'s `Stage.vue` automatically when the selected model resolves to the `mmd` renderer"

### 1.5 三条驱动通道

#### 通道 A：情绪（emotion）——一次分派、五种落点

`Stage.vue` 用一个 `createQueue<EmotionPayload>` 统一处理，内部按 renderer 分支（`:265-290`）：

```ts
if (renderer === 'vrm')   await vrmViewerRef.value!.setExpression(EMOTION_VRMExpressionName_value[emotion], intensity)
else if (renderer === 'live2d') currentMotion.value = { group: EMOTION_EmotionMotionName_value[emotion] }
else if (renderer === 'spine'|'tachie'|'mmd') xxxSceneRef.value?.setEmotion(emotion, intensity)
```

情绪词表是全局 9 值枚举（`stage-ui-live2d/src/constants/emotions.ts`）：
`happy / sad / angry / think / surprised / awkward / question / curious / neutral`。
每个后端各有一张"情绪 → 原生标识"映射表：

| 后端 | 映射表 | 目标命名 |
| --- | --- | --- |
| Live2D | `EMOTION_EmotionMotionName_value` | motion **group** 名（`Happy`/`Sad`/`Angry`/`Think`/`Surprise`/`Awkward`/`Question`/`Curious`，`neutral → 'Idle'`） |
| VRM | `EMOTION_VRMExpressionName_value` | VRM blendshape 名（`happy`/`sad`/`angry`/`surprised`，`think/awkward/question/neutral` 为 `undefined`） |
| MMD | `MORPH_CANDIDATES`（`mmd/src/constants/morphs.ts`） | 逻辑槽位 → **候选名有序数组**（`smile: ['笑い','にこり','わらい','smile']`） |
| Spine | `EMOTION_SpineAnimationName_value` | 动画名 + `SPINE_IDLE_TRACK` |
| Tachie | `isTachieEmotion` / `DEFAULT_TACHIE_EMOTION` | 图片名（`neutral` 必备） |

> **MMD 的"逻辑槽位 + 候选名解析"是这套系统里最实用的细节**：MMD 模型 morph 名作者乱写，
> 它不硬编码单一名字，而是给每个槽位一个候选数组，加载后取"第一个存在的"。
> 这个模式可以原样搬到任何"素材命名不统一"的场景。

#### 通道 B：动作/表情（act）——LLM 直接下指令

链路上游是 LLM 标记：`stage-ui/src/constants/prompts/live2d-act.ts` 生成 system prompt 片段，
只允许**模型真实存在的** expression/motion 名（由 `controls/manifest.ts` 从 zip 里扫描 `.exp3.json` / 动作文件得出）：

```
Set a timed expression with this format: <|ACT {"expression":{"name":"<name>","duration":3}}|>
Restore the model expression with this format: <|ACT {"expression":null}|>
Play a motion with this format: <|ACT {"motion":"<fileName>"}|>
```

下游在 `Stage.vue:319-355`：`streamingControl.onSignal(signal => ...)`，`signal.type === 'act'` 时
`normalizeActPayload()` → `live2d.motions.execute(act.motion)` / `live2d.expressions.execute(act.expression)`；
若给了 `act.emotion` 且没有显式 motion，则回落到情绪队列。`signal.type === 'delay'` 直接 `sleep`。
另外 `onBeforeSend` 会先切 `EmotionThinkMotionName`（思考动作）。

非 Live2D 后端**只有情绪通道**，没有逐动作指令（`act.motion` 分支被 `if (renderer === 'live2d')` 包住）。

#### 通道 C：口型（lip-sync）——两种物理实现

| 后端 | 实现 | 数据流 |
| --- | --- | --- |
| Live2D | **单值口型**（`mouthOpenSize` scalar） | `createLive2DLipSync()` → `getMouthOpen()` (0–1) → `requestAnimationFrame` 轮询 → `mouthOpenSize` ref → props → `setParameterValueById('ParamMouthOpenY', v)` |
| VRM | **元音口型**（AEIOU 权重） | `createWLipSyncNode()` 作为 AudioWorklet 挂在语音 Gain 上 → `vowelDriver.update()` → `expressionManager.setValue('aa'|'ee'|'ih'|'oh'|'ou', w)` |
| MMD | **元音口型** | 同 VRM，落到 morph 槽位 `vowelA/I/U/E/O` |
| Spine / Tachie | **无** | 只有图片/动画切换 |

Live2D 的轮询参数（`Stage.vue:207`）：`{ mouthUpdateIntervalMs: 50, mouthLerpWindowMs: 50 }`。
VRM/MMD 走 WebAudio 直连（`voice.connectSpeechNode(node)`，`Stage.vue:391-392`），不经过 JS 每帧轮询，延迟更低。

> **为什么 Live2D 用标量而 VRM 用元音？** Live2D 标准参数里只有 `ParamMouthOpenY`（张嘴幅度）与
> `ParamMouthForm`（嘴型），没有 a/i/u/e/o 五元音通道；而 VRM/MMD 都有元音 blendshape，所以能上真口型。
> 想让 Live2D 也有元音级口型，只能用自定义参数或运行时切 `ParamMouthForm`——AIRI 没做（未验证是否有其它分支）。

### 1.6 跨窗口同步（多舞台共存）

- 选中项通过 `pinia-plugin-synced` 在窗口间同步：selection store 声明 `{ synced: { state: true } }`
  （`stage-ui/src/stores/settings/stage-model.ts:25-42`）。
- "谁是说话者"用角色声明：`syncedRoles.speechPlayer = 'speech-player'`
  （`stage-ui/src/libs/pinia/synced-context.ts`），`Stage.vue:147` 用
  `usePiniaSynced().addRole(syncedRoles.speechPlayer)` 抢占该角色——**同一个回复只会被一个舞台实例朗读**。
- 字幕/呈现用 `BroadcastChannel`：`airi-caption-overlay`、`airi-chat-present`（`Stage.vue:187-193`），
  另有 `airi-stores-stage-ui-live2d` 用于 Live2D 视图刷新（`live2d/src/stores/model-parameters.ts:41`）。

### 1.7 小结：热插拔的真实层级

| 层级 | 是否可热插拔 | 证据 |
| --- | --- | --- |
| 模型文件（换一个 Live2D/VRM/MMD…） | ✅ 运行时切换，`updateStageModel()` 有并发保护与 URL 回收 | `stage-model.ts:133-219` |
| 渲染后端（live2d ↔ vrm ↔ …） | ⚠️ 只能切到**已编译进包的**后端；靠枚举 + `v-if` | `stage-model.ts:94-115`、`Stage.vue:696-785` |
| 第三方新增后端（不改 stage-ui 源码） | ❌ 无注册 API | 全仓库无 `registerRenderer` 类接口（在 stage-ui 抓取范围内未验证到） |
| 角色级能力限制（禁用某些动作/表情） | ✅ 仅 Live2D | `Live2DControlPolicy` |
| 无渲染器时的"外部引擎" | 🟡 `godot` 是占位（只渲染一个 Callout「Godot Stage (experimental) is running...」） | `Stage.vue:786-805` |

---

## 2. Live2D 接入

### 2.1 选型与版本（证据：`packages/stage-ui-live2d/package.json` + `pnpm-workspace.yaml` catalog）

| 依赖 | 版本 | 作用 |
| --- | --- | --- |
| **`pixi-live2d-display`** | **`^0.4.0`**（**被 patch**：`patchedDependencies: pixi-live2d-display: patches/pixi-live2d-display.patch`） | Live2D 模型/动作/表情/物理/注意力控制器 |
| `@pixi/app` `@pixi/core` `@pixi/display` `@pixi/sprite` `@pixi/ticker` `@pixi/loaders` `@pixi/math` `@pixi/settings` `@pixi/runner` `@pixi/utils` `@pixi/interaction` `@pixi/extensions` `@pixi/constants` | 全部 `^6.5.10` | **PixiJS v6 分模块**（不是 v7/v8 单包） |
| `pixi-filters` | `^4.2.0` | 阴影/滤镜 |
| `jszip` | catalog | 从 `.zip` 读模型包 |
| `@lemonneko/crop-empty-pixels` | `0.1.1` | 裁掉透明边，算模型包围盒 |
| `three` | `^0.185.1` | **只借了 `MathUtils`**（`composables/live2d/animation.ts:4`）做随机/插值 |
| `culori`、`animejs`、`es-toolkit` | — | 主题取色、补间 |

`pixi-live2d-display@0.4.0` 的 `peerDependencies` 是 `@pixi/core|math|utils|sprite|display|loaders: ^6`
（npm registry 实测）→ **这套方案被锁死在 Pixi v6**，不能升 v8。这是引入时最大的技术债。

补丁做了什么（`patches/pixi-live2d-display.patch`，266 行，读到的前几处）：
1. 找 settings 文件时排除 `items_pinned_to_model.json`（VTube Studio 导出的干扰文件）；
2. `settings.validateFiles()` 不再对 `webkitRelativePath` 做 `encodeURI`（避免中文/空格路径校验失败）；
3. 其余为 `dist/*.es.js` 与 `dist/*.js` 的多处同源修正（仅读了文件前段，**未逐条核对全部 266 行**）。

### 2.2 Cubism Core 从哪来（**许可关键点**）

- 仓库里**没有** `live2dcubismcore.min.js`；`pixi-live2d-display` 自身也不带 Cubism Core。
- 三个应用（web / tamagotchi / pocket）的 Vite 配置都注册了同一个插件：
  ```ts
  import { DownloadLive2DSDK } from '@proj-airi/unplugin-live2d-sdk/vite'
  // plugins: [ ..., DownloadLive2DSDK(), ... ]
  ```
  证据：`apps/stage-web/vite.config.ts:28,288`、`apps/stage-tamagotchi/electron.vite.config.ts:26,384`、
  `apps/stage-pocket/vite.config.ts:31,195`。
- 该插件在 npm 上的描述就是 **"Vite plugin to download Live2D SDK"**（`@proj-airi/unplugin-live2d-sdk@0.1.7`，
  MIT，仓库 `proj-airi/unplugin-live2d-sdk`）。配套的 `optimizeDeps.exclude` 里列了一串 `@framework/*`
  （`live2dcubismframework`、`cubismmoc`、`cubismmodelsettingjson`、`cubismeyeblink`、`cubismbreath`…），
  说明 `pixi-live2d-display/cubism4` 编译的是 **Cubism Framework 源码**。
- 另外两个 `Download()` 预置模型：`hiyori_free_zh.zip` / `hiyori_pro_zh.zip`（来自 `dist.ayaka.moe`）。

> **结论（重要）**：AIRI 的 MIT 只覆盖它自己的代码。**Live2D Cubism Core / Framework 是 Live2D Inc. 的专有软件**，
> 由构建期下载、"你部署即你同意其许可"。AIRI 并没有（也无法）"绕过"许可——它只是**不把专有二进制放进 MIT 仓库**。
> 任何要引入 Live2D 的项目都必须自己去 Live2D 官网接受条款（条款细节与收入门槛**未验证**，以官网当期版本为准）。
> 详见 §7.2。

### 2.3 加载流程（`.model3.json` 目录/zip）

`stage-ui-live2d/src/utils/live2d-zip-loader.ts`：

```
Blob/URL(.zip)
  └─ JSZip.loadAsync(data, { decodeFileName })        // 自定义解码：VTube Studio 老包文件名非 UTF-8
      └─ 过滤 __MACOSX / ._* 垃圾条目
      └─ filePaths.find(isSettingsFile)
            isSettingsFile: .endsWith('.model3.json') || .endsWith('.model.json')   // Cubism4 / Cubism2
            ├─ 找到 → sanitizeModelSettingsText()      // 把 FileReferences.Physics/Pose/DisplayInfo = null 删掉
            └─ 找不到但有 .moc3 → createFakeSettings() // 用 moc 名拼一个合成 model3.json（容错）
      └─ 顺带抽取元数据：.cdi3.json（display info）、*.exp3.json（表情清单）
      └─ mergeDiscoveredControlsIntoSettings()         // 把扫到的表情/动作补进 settings
      └─ ZipLoader.zipReader / createSettings 被整体替换（覆写 pixi-live2d-display 的静态方法）
```

拿到 URL 后由 `Model.vue` 创建实例（`stage-ui-live2d/src/components/scenes/live2d/Model.vue:370-371`）：

```ts
const live2DModel = new Live2DModel<PixiLive2DInternalModel>()
await Live2DFactory.setupLive2DModel(live2DModel, { url: modelSource, id: modelId }, { autoInteract: false })
```

要点：
- **`autoInteract: false`** —— 关掉库自带的交互，自己实现 focus/hit-test（见 2.6）；
- 之后接管三样内部对象：`internalModel.coreModel`（参数）、`internalModel.motionManager`（动作）、
  `internalModel.eyeBlink`（**被置 null 后自管**，`Model.vue:576-577`）；
- `disableLive2DSdkBreath(internalModel)` —— `delete internalModel.breath`，让 Cubism 自带的呼吸让位给 AIRI 自己的曲线
  （`composables/live2d/motion-manager.ts:70-72`）；
- 包体校验另有一套 `utils/live2d-validator.ts`（18KB，读前段确认存在结构/参数/贴图校验，**未逐条读**）。

### 2.4 Pixi 舞台参数（`components/scenes/live2d/Canvas.vue`）

```ts
Live2DModel.registerTicker(Ticker); extensions.add(TickerPlugin); extensions.add(BatchRenderer)
pixiApp.value = new Application({
  width: props.width * props.resolution,   // resolution 默认 2（超采样）
  height: props.height * props.resolution,
  backgroundAlpha: 0,                      // 透明背景
  preserveDrawingBuffer: true,             // 为了 captureFrame() 截图
  autoDensity: false, resolution: 1,       // 分辨率自己算，不用 pixi 的
})
pixiApp.value.stage.scale.set(props.resolution)
pixiApp.value.stage.sortableChildren = true          // 背景/模型靠 zIndex 分层
app.ticker.maxFPS = maxFps                            // 0 = 不限帧
// 背景图也画进这个 canvas（Sprite），而不是 CSS 背景层
// → "一次 readback 就是整幅画面"
```

渲染异常被 `installRenderGuard()` 包住：`app.render()` 抛错 → `ticker.stop()` + `emit('error')` → 上层显示
`stage-render-error.vue` 重试面板。

### 2.5 参数通道（`Param*` 全表）

`Model.vue` 直接写 Cubism 标准参数（每行都有 `setParameterValueById`，`:537-557`）：

| AIRI 字段 | Cubism 参数 | 典型范围 |
| --- | --- | --- |
| `angleX/Y/Z` | `ParamAngleX/Y/Z` | -30..30 |
| `leftEyeOpen/rightEyeOpen` | `ParamEyeLOpen` / `ParamEyeROpen` | 0..1 |
| `leftEyeSmile` | `ParamEyeSmile` | 0..1 |
| `leftEyebrowLR/rightEyebrowLR` | `ParamBrowLX` / `ParamBrowRX` | -1..1 |
| `leftEyebrowY/rightEyebrowY` | `ParamBrowLY` / `ParamBrowRY` | -1..1 |
| `leftEyebrowAngle/rightEyebrowAngle` | `ParamBrowLAngle` / `ParamBrowRAngle` | -1..1 |
| `leftEyebrowForm/rightEyebrowForm` | `ParamBrowLForm` / `ParamBrowRForm` | -1..1 |
| **`mouthOpen`** | **`ParamMouthOpenY`** | 0..1（模型定义；代码 clamp 到 0–100，见下） |
| `mouthForm` | `ParamMouthForm` | -1..1 |
| `cheek` | `ParamCheek` | 0..1 |
| `bodyAngleX/Y/Z` | `ParamBodyAngleX/Y/Z` | -10..10 |
| `breath` | `ParamBreath` | 0..1 |
| （眼动，非上表） | `ParamEyeBallX/Y` | -1..1 |
| （头部/注视，由 `focusController` 驱动） | — | — |

`ParamEyeBallX/Y` 由 `useLive2DIdleEyeFocus()` 写（`composables/live2d/animation.ts`）：
随机 saccade 间隔 + `focusController.focus()` + `MathUtils.lerp(..., 0.3)` 平滑。
默认值表在 `stores/model-parameters.ts:15-38`。

⚠️ **观察到一处隐含缩放**：`mouthOpenSize` prop 被 `Math.max(0, Math.min(100, ...))` 夹紧（`Model.vue:154`），
而口型驱动给的 `getMouthOpen()` 是 **0–1**。对 `ParamMouthOpenY` 标准范围 0..1 的模型，行为是对的；
对把该参数定义成 0..100 的模型才需要放大。这属于"按模型参数范围走"的约定，**未验证是否有模型因此口型过小**。

### 2.6 口型与"参数所有权"（这套设计最值得学）

**驱动侧**（`model-driver-lipsync/src/live2d/index.ts`）：

```
AudioContext ──► wlipsync AudioWorkletNode ──► { A,E,I,O,U,S, volume }
                         │  S 并入 I（避免硬切）
                         ▼
    weights[v] = clamp(rawV * (volume*0.9)^0.7, 0, cap=0.7)
    getMouthOpen() = max(weights)          ── 50ms 更新 / 50ms 线性平滑（Stage 传入值）
```

**消费侧**是一个**插件链**（`composables/live2d/motion-manager.ts`）。`motionManager.update` 被整体 hook，
在固定相位调用插件（`MotionManagerPluginContext` 里带 `timeDelta`、`handled`、`markHandled()`）：

| 相位 | 插件 | 职责 |
| --- | --- | --- |
| `pre` | `useMotionUpdatePluginBreathControl` | 手动呼吸曲线（覆盖已 `delete` 的 SDK breath） |
| `pre`/`layer` | `useMotionUpdatePluginsBeatSync` | 节拍同步（`beat-sync.ts`） |
| `layer` | `useMotionUpdatePluginIdleFocus` / `IdleDisable` | 待机眼动/焦点 |
| `layer` | `useMotionUpdatePluginAutoEyeBlink` | 自动眨眼（SDK eyeBlink 已被撤掉） |
| `layer` | `useMotionUpdatePluginLightSquint` | 光照眯眼 |
| `layer` | `useMotionUpdatePluginExpression` | 表情 |
| `layer` | `useMotionUpdatePluginManualControl` | 用户手动姿态（devtools 摇杆/关键帧） |
| **`final`** | **`useMotionUpdatePluginLipSync`** | **口型，最后写，压过一切** |
| `final` | `useMotionUpdatePluginTouchReaction` | 触摸反应（**加法**叠加，不覆盖） |

`useMotionUpdatePluginLipSync` 的细节（`:791-845`）是"所有权"思想的最佳样本：

```ts
RELEASE_DURATION_MS = 200   // 说完后 200ms smoothstep 把口型混回动作曲线
HANDOFF_HOLD_MS     = 500   // 之后 500ms 强制闭嘴，防止 idle 动作的静止嘴型立刻把嘴撑开
// 说话中：setParameterValueById('ParamMouthOpenY', mouthOpenSize)
// 释放中：读取本帧 motion+expression 已写入的值，按 smoothstep 混合
// 交接后：写 0 直到 hold 结束，然后彻底放手
```

> 这是我在整个仓库里看到最"工程化"的一段：**不是简单地 `if (speaking) set(mouth)`，
> 而是定义了"谁在哪一帧拥有这个参数、什么时候交还、交还时如何避免跳变"**。
> 换到任何渲染后端（包括 sprite 的嘴部替换）都能直接套用。

`useMotionUpdatePluginTouchReaction` 采用**加法**而非赋值（`ctx.model.setParameterValueById(id, base + delta)`），
所以"摸头"能叠加在待机动作/MAGIC 姿态/手动姿态之上。

### 2.7 动作/表情执行上下文

`contexts/live2d.ts` 定义每个舞台实例一个隔离运行时：

```ts
export interface Live2DContext {
  expressions: Live2DExpressionsContext   // execute / resetExecution / setPreviewExpressions / definitions
  motions: Live2DMotionsContext           // execute(motion) → boolean（是否命中）
  beginModelLoad(): void
  setModel(internalModel): void
  dispose(): void
}
createLive2D({ controlPolicy })  // controlPolicy 来自角色卡的 Live2DControlPolicy
```

- 表情上下文会读 `getParameterDefaultValueById()` 作为归零基线（`contexts/live2d.ts:41-53`），
  避免"重置表情后参数错位"；
- `controlPolicy` 同时过滤 expression（按 `name`）与 motion（按 `fileName`）——**模型能提供 ≠ 角色允许用**。
- 动作优先级用库里的 `MotionPriority`（`Model.vue:25` import）。

`controls/manifest.ts` 负责**从模型包发现可控项**：扫 `.exp3.json` / 运动文件 / `model3.json` 的
`FileReferences.Expressions` & `Motions`，产出 `Live2DExpressionControl[] | Live2DMotionControl[]`，
既供 ACT prompt（§1.5 通道 B），也供设置面板列表。

---

## 3. VRM / three 接入

### 3.1 选型（`packages/stage-ui-three/package.json`）

| 依赖 | 版本 | 说明 |
| --- | --- | --- |
| `three` | `^0.185.1`（`@types/three ^0.185.4`） | 渲染核心 |
| **`@pixiv/three-vrm`** / `-animation` / `-core` | **`^3.5.5`**（npm 最新 3.6.0，MIT，peer `three >=0.137`） | VRM 加载/humanoid/lookAt/springBone/MToon |
| **`@tresjs/core`** / `@tresjs/cientos` / `@tresjs/post-processing` | `^5.8.3` / `^5.8.1` / `^3.7.4` | **TresJS = Vue 版 three 声明式封装**（相当于 React 的 R3F） |
| `postprocessing` | `^6.39.4` | 后处理底层 |
| `culori` | — | 主题色/描边色 |

**不是 `@pixi/three`，也不是 pixi + three 混合**：Live2D 与 VRM 是两条完全独立的渲染栈
（Pixi/WebGL vs three/WebGL），由 `Stage.vue` 二选一挂载。

### 3.2 加载与实例生命周期

`composables/vrm/loader.ts`（单例 GLTFLoader）：

```ts
loader = new GLTFLoader()
loader.register(parser => new VRMLoaderPlugin(parser, { mtoonMaterialPlugin }))  // 自定义 MToon 子类
loader.register(parser => new VRMAnimationLoaderPlugin(parser))                  // .vrma 待机动画
```

自定义 `AiriMToonMaterialLoaderPlugin` 只为实验性 "全材质补描边"（`AIRI_ALL_OUTLINE = false`，默认关）。

实例管理（`ThreeScene` + `components/Model/VRMModel.vue` + `vrm-instance-cache.ts`，见 `stage-ui-three/README.md`）：
- **离屏预备 + 提交**：新模型先在离屏加载，ready 后才 commit 进活动场景（避免白屏/闪烁）；
- **缓存**：脱离的实例按 `scopeKey + modelSrc` 缓存为 `ManagedVrmInstance`，HMR/重挂载不深销毁；
- **确定性销毁**：切模型时清空当前 scope 的缓存 + `VRMUtils.deepDispose(scene)`；
- **两路就绪信号合成**：`scenePhase: pending → loading → binding → mounted`，`sceneTransactionDepth`
  计数（VRM 加载 + OrbitControls 初始化），谁后到谁完成 binding；
- 切模型时**保留用户的相机偏移与视角**（`cacheHit` + `model-switch` 事务原因），只把原点投影到新模型。

### 3.3 表情系统：状态表 + 权重所有权

`composables/vrm/expression.ts`（382 行），核心是一张写死的情绪表：

| 情绪 | blendshape（满权重值） | blendDuration |
| --- | --- | --- |
| happy | `happy` 0.7（@0.3s）+ `aa` 0.2 | 0.4s |
| sad | `sad` 0.7 + `oh` 0.15 | 0.4s |
| angry | `angry` 0.7 + `ee` 0.3 | 0.3s |
| surprised | `surprised` 0.8 + `oh` 0.4 | 0.15s |
| neutral | `neutral` 1.0 | 0.6s |
| think / relaxed | `think` 0.7 / `relaxed` 0.7 | 0.5s / 0.4s |

设计要点（都有注释说明，来自 issue #590 的踩坑）：
1. **满权重不写 1.0 而写 0.7–0.8**——"笑太过/太生硬"；
2. **过渡从"当前实际值"起 lerp，而不是先归零**（`setEmotion` 先快照 `getValue()`）；
3. **morph 所有权**：`ownedExpressionNames()` 只包含情绪表引用到的 morph；眨眼/动画驱动的 morph 绝不被写 0；
   `trackedExpressionNames` 额外兜住"离场情绪的尾帧归零"，避免卡表情；
4. **viseme 让位**：`VISEME_NAMES = {aa,ee,ih,oh,ou}`，说话时 `update(delta, { skipVisemes: true })`，
   表情过渡继续推进但不动嘴；说完后再用 `blendDuration` 平滑把嘴接回表情；
5. `isEmoteActive` 只把"影响眼区的 morph"算作活跃，从而决定是否抑制程序化眨眼（嘴部 morph 不抑制眨眼）。

### 3.4 口型（`composables/vrm/lip-sync.ts`）

```ts
const VRM_EXPRESSION_BY_VOWEL = { A:'aa', E:'ee', I:'ih', O:'oh', U:'ou' }
createWLipSyncNode(audioContext, wlipsyncProfile)   // 同一个 wlipsync 包
vowelDriver.update(node, delta)                      // → Record<A|E|I|O|U, number>
vrm.expressionManager.setValue('aa', w)              // 逐元音写，>0.01 视为活跃
```

`ownsVisemes` 标志保证"不说话了就把嘴归零并交还"，与 §3.3 的 `skipVisemes` 成对。

### 3.5 物理 / 弹簧骨 / 人形

帧循环里逐项计时（`VRMModel.vue:466-540`，全部走 `measureFrameStep(tracingEnabled, ...)` 便于 trace）：

```ts
mixer.update(delta)                 // 待机 .vrma 动画
vrm.humanoid.update()               // 人形骨骼归一化
vrm.lookAt.update(delta)            // 视线
blink.update(vrm, delta, { suppress: isEmoteActive })   // 程序化眨眼 + 眼动 saccade
vrm.springBoneManager.update(delta) // ★ 弹簧骨物理（头发/裙摆），three-vrm 自带
```

- **弹簧骨不需要自己写物理**：`@pixiv/three-vrm` 的 `springBoneManager` 直接吃 VRM 的 springBone 配置；
  AIRI 只额外把名字以 `VRMC_springBone_collider` 开头的碰撞体 mesh 隐藏（`VRMModel.vue:643`）。
- 头部锚点：`vrm.humanoid.getNormalizedBoneNode('head')` 用来挂气泡/字幕（`head-anchor.ts` 在 Live2D 侧同理）。
- 交互：`@vrm-interact` 事件（head / leftFoot / rightFoot → 分别触发 happy / relaxed / surprised），
  450ms 冷却（`Stage.vue:125-143`）；hit-test 与 render-target 读回在 `composables/hit-test.ts`、
  `composables/render-target.ts`（另有 `@pmndrs/pointer-events` 的注释痕迹，`VRMModel.vue:1040`）。

### 3.6 相机 / 光照 / 后处理（`components/ThreeScene.vue`）

| 项 | 实现 |
| --- | --- |
| 渲染入口 | `<TresCanvas>`（TresJS），`ACESFilmicToneMapping` |
| 相机 | `new PerspectiveCamera()`；`stores/camera.ts`：`DEFAULT_CAMERA_FOV = 40`、`DEFAULT_CAMERA_DISTANCE = 1`、`position {0,0,-1}`（"距离"是用户可调项，position 为内部态） |
| 光照 | `DirectionalLight`（位置/朝向/强度/颜色全部可调）+ `AmbientLight` + `HemisphereLight`（天/地色） |
| 环境 | `components/Environment/SkyBox.vue` + 内置 HDRI `assets/sky_linekotsi_23_HDRI.hdr`；天空盒做**环境光探针** |
| IBL | `composables/shader/ibl.ts`：从天空盒算 Spherical Harmonics（`nprIrrSH`），`injectDiffuseIBL(mat)` 注入 MToon；`createIblProbeController()` 管探针更新 |
| 后处理 | `EffectComposerPmndrs` + `HueSaturationPmndrs`（主题色相偏移） |
| 阴影 | 有 `shadowMap` 相关代码（未逐行确认开启策略） |

### 3.7 性能可观测

`stage-ui-three/trace` 提供本地 Eventa 上下文 + 引用计数的开关，事件包括：
three render info、three hit-test readback、**VRM update 帧分解**、VRM load start/end/error、VRM dispose start/end、
以及 renderer 内存与场景快照。桌面端可桥接到其它渲染窗口（`apps/stage-tamagotchi/src/renderer/bridges/stage-three-runtime-trace.ts`）。

---

## 4. 立绘 / MMD / Spine

### 4.1 Tachie（立绘）—— **不是分层，是"一情绪一整图"**

（**勘误**：`docs/research/airi/README.md:102` 写的"分层立绘"不准确。）

`stage-ui-tachie/README.md` 明写：
> "Tachie scene rendering for characters represented by a small set of complete, static emotion images."
> "Do not use it for layered sprites, rigged animation, lip-sync, or parameterized eye and body tracking."

包格式 `.tachie.zip`：

```
character.tachie.zip
├── neutral.png        ← 必需
├── happy.webp
└── surprised.jpg
```

- 支持的情绪名：`neutral / happy / sad / angry / think / surprised / awkward / question / curious`（**大小写不敏感**），
  缺的回落 `neutral`；允许一层包裹目录；**所有图必须同像素尺寸**；扩展名不参与协议（内容能被浏览器解码即可）。
- 实现（`components/scenes/tachie/model.vue`）：**Pixi + 一张 `Sprite`**，`Map<TachieEmotion, Texture>` 换 texture；
  `containScale = min(w/modelW, h/modelH) * scale`；`DropShadowFilter`（`pixi-filters`）做主题色投影，
  `themeColorsHueDynamic` 时用 `requestAnimationFrame` 动态改阴影色。
- 依赖：`@pixi/app|core|extensions|sprite`（v6）、`pixi-filters`、`fflate`（解 zip）、`culori`。
  **比 Live2D 轻**（没有 Cubism、没有 jsdom 级解析）。
- 另有 `utils/tachie-archive.ts`（`MAX_TACHIE_ARCHIVE_BYTES` 上限）与 `tachie-preview.ts`。

> 对星巢的意义：**这就是"PNG 序列帧"的最近邻升级路径**——如果不想承担 Live2D 许可，
> 把 sprite 序列帧按"情绪 → 整图"重组，就能得到 AIRI 级别的情绪表达，代码量极小（Pixi 或 Canvas 均可）。

### 4.2 MMD

依赖：`@moeru/three-mmd@0.2.0-beta.3`（PMX/PMD 加载、VMD、IK、付与(append-bone)、toon/描边、统一 update 顺序）+
`@moeru/three-mmd-physics-ammo@0.2.0-beta.3`（Bullet/Ammo.js **WASM，懒加载**）+ `three` + `jszip`。

`stage-ui-mmd/README.md` 声称与 Live2D/VRM "feature parity"：

| 能力 | 实现 |
| --- | --- |
| 模型 | `.pmx` / `.pmd`，zip（模型+贴图）或裸 URL |
| 物理 | Bullet 刚体 + 6-DOF 弹簧关节（头发/裙摆），运行时可开关；仅在活动模型挂载后才初始化 Ammo WASM |
| 骨骼 | CCD IK + 付与(append-bone)传播 |
| 动作 | VMD 导入（存 IndexedDB，跨窗口同步）、循环待机、单次预览、删除、情绪→动作映射 |
| 口型 | wlipsync → 元音 morph（`あいうえお`，`MORPH_CANDIDATES` 解析 + 每槽可覆盖） |
| 表情 | morph 交叉淡入（`EmotionMorphState { influences, blendDuration }`） |
| 注视 | camera / cursor / disabled 三模式 + 待机 saccade + 程序化眨眼 |
| 设置 | 变换、FOV、环境光+方向光、albedo glow、render scale、物理重力、逐材质透明度 |

expose：`canvasElement() / captureFrame() / setEmotion() / listMorphs() / listMotions()`。

### 4.3 Spine

依赖：`@esotericsoftware/spine-webgl@~4.2.0` + 两个别名包
`@esotericsoftware/spine-webgl-4-0`（`npm:...@~4.0.31`）、`-4-1`（`npm:...@~4.1.56`）。
运行时版本探测（`utils/spine-version.ts`）后加载对应 runtime；`updateSpineWorldTransform()` 抹平三版签名差异
（4.0/4.1 无参，4.2 用 `Physics.update`），拒绝跨 runtime 的 skeleton。

**许可硬约束（原文引用 `stage-ui-spine/README.md`）**：
> "**You must hold a valid Spine Editor license (Essential, Professional, or Enterprise) to develop with this package.**
> The Spine Runtimes … requires each developer integrating the runtimes to hold their own Spine Editor license …
> End users of a shipped product that uses Spine animations do not need their own Spine license."

即：**开发者必须有 Spine 编辑器授权**，最终用户不需要。包自身代码 MIT，但 runtime 是 Spine Runtimes License。

---

## 5. 布局层与周边包（`stage-layouts` / `stage-pages` / `stage-shared` / transitions / timeline）

| 包 | 真实职责（README/结构证据） | 与"舞台渲染"的关系 |
| --- | --- | --- |
| `stage-layouts` | **页面布局**：`layouts/{default,home,plain,settings,stage}.vue` + `components/Layouts/{Header,InteractiveArea,MobileInteractiveArea}.vue` + `components/Backgrounds/{Provider,SakuraPetal,Line1,TicTacToe}.vue` + 自适应输入框几何（`browser/adaptive-input*.ts`） | 提供"舞台外面那一圈"（背景、头栏、交互区），**不含渲染**。`layouts/stage.vue` 只有 154 字节（几乎空壳） |
| `stage-pages` | **路由级共享页面**：`pages/settings/**`（providers/airi-card/hearing/models…）、`pages/devtools/**`、`pages/v2/**`。应用各自用 Vite router 扫这个目录 | 设置页复用；舞台的"模型设置面板"（`stage-ui/src/components/scenarios/settings/model-settings/*.vue`，含 live2d/vrm/mmd/spine/tachie 五个面板）在 `stage-ui` 而非 `stage-pages` |
| `stage-shared` | **运行时中立的共享契约**：`model-assets`（模型清单/下载状态/存储适配器）、`presence-bubble`（脑内气泡状态机 painter/placement/clock）、`screen-ambient-light`（屏幕取色 → 环境光）、`webgpu/detect`、`cover-fit`、`global-shortcut`、`godot-stage`、`composables/*local-storage`、`perf/tracer` | ★ `cover-fit.ts`（背景 cover 计算）、`screen-ambient-light`（把桌面颜色打进模型光照）、`presence-bubble`（角色头顶气泡）都是渲染直接相关但**与后端解耦**的部分 |
| `ui-transitions` | 纯过渡动画组件：`StageTransitionGroup.vue`、`SlideTransition`、`BubbleWaveOutTransition`、`FantasyFallTransition`、`MultipleBlocksRevealTransition`、`RectanglesRotateTransition`、`SlopeSlideTransition`、`ArrowTransition`（名字 → 舞台切换动画，`stage-web/src/pages/index.vue` 里 `stageTransition: { name: 'bubble-wave-out' }`） | 场景切换观感，与渲染后端无关 |
| `timeline-canvas` | **框架无关的 Canvas2D 时间线绘制**：`IntervalColumn`/`PointColumn`（typed array 列，二分找可见区）、`SeriesPyramid`（min/max 金字塔做包络）、`hitInterval/hitPoint`、`drawTimelineRow`。README 给的基准：100 万区间 zoomed-out 7.5ms、hit 0.001ms | 用于 **IO tracer / 动作关键帧编辑器**，不参与角色渲染 |
| `ui-timeline` | Vue 版时间线：`headless/`（时间轴行为 + 键盘 + a11y item list）+ 默认皮肤 `Timeline`，内部用 `timeline-canvas` 的 `drawTimelineRow` | 同上；Live2D 动作 devtools（`stage-ui/src/features/devtools/motion/live2d/**`：摇杆、关键帧编辑器、录制、回放）就建在这套上 |

> 结论：**"布局"与"渲染"在 AIRI 里是彻底解耦的**。`stage-layouts` 只管 HTML/CSS 布局与背景，
> `ui-transitions` 只管过场，`timeline-canvas`/`ui-timeline` 只服务调试工具。
> 这类"把 devtools/时间线抽成独立无框架包"的做法，对星巢的价值远大于直接抄组件。

---

## 6. 性能与桌面集成

### 6.1 渲染栈：**WebGL，不是 WebGPU**

| 后端 | 图形 API | 证据 |
| --- | --- | --- |
| Live2D | **WebGL**（PixiJS v6 renderer） | `new Application({...})`，Pixi v6 只有 WebGL |
| VRM/MMD | **WebGL2**（three `WebGLRenderer`，经 TresJS） | `ThreeScene.vue` 的注释直接写 `import type { WebGLRenderer }` |
| Spine | **WebGL**（`@esotericsoftware/spine-webgl`） | 依赖名即证据 |
| 立绘 | **WebGL**（Pixi sprite） | 同上 |

WebGPU 在仓库里的位置是**推理**而非渲染：`stage-shared/src/webgpu/detect.ts` 封装 `gpuu/webgpu` 做能力探测
（vendor/architecture/device、fp16、VRAM 估算 `maxBufferSize*4` 启发式，带 provenance），
供 `@huggingface/transformers` 这类本地模型用。
**未验证**是否存在 WebGPU 渲染路径（在 stage 相关包内未发现 `WebGPURenderer`）。

### 6.2 性能开关（都是"每后端一套"）

| 开关 | Live2D | VRM | Spine | MMD | Tachie |
| --- | --- | --- | --- | --- | --- |
| 渲染倍率 | `live2dRenderScale`（默认 **2**） | （未验证，TresCanvas dpr） | `spineRenderScale` | render scale | render scale |
| 限帧 | `live2dMaxFps`（0=不限） | — | `spineMaxFps` | — | — |
| 暂停 | `paused` prop（`Stage.vue` 用于设置面板打开时暂停） | ✅ | ✅ | ✅ | ✅ |
| 待机动作开关 | `live2dIdleAnimationEnabled` | idle `.vrma` | `spineIdleAnimationEnabled` | ✅ | — |
| 阴影 | `live2dShadowEnabled` | shadowMap | — | — | `shadowEnabled` + 主题色 |
| 其它 | `live2dAutoBlinkEnabled`、`live2dEyeTracking`、`live2dMotionDriver: 'magic'\|'universal'` | — | `spinePremultipliedAlpha`、`spineDefaultMixDuration` | 物理/IK 开关、重力 | — |

注意 `preserveDrawingBuffer: true`（Live2D）是为了 `captureFrame()` 截图——**这本身有性能代价**，
在星巢如果要截图功能要权衡（可选：只在需要时重建 context 或改用 `toBlob` 的逐帧钩子）。

### 6.3 透明窗口 / 置顶（`apps/stage-tamagotchi/src/main/windows/shared/window.ts`）

```ts
export function transparentWindowConfig() {
  return { frame: false, titleBarStyle: isMacOS ? 'hidden' : undefined, transparent: true, hasShadow: false }
}
export function blurryWindowConfig() { return { vibrancy: 'hud', backgroundMaterial: 'acrylic' } }  // 毛玻璃
export function setWindowAlwaysOnTop(window, flag, relativeLevel = 1) {
  if (isMacOS || isWindows) window.setAlwaysOnTop(true, 'screen-saver', relativeLevel)  // 屏幕保护级
  else window.setAlwaysOnTop(true)                                                      // Linux 只用标准级
}
```

各窗口实际用法（逐个文件 grep 得到）：

| 窗口 | 关键配置 |
| --- | --- |
| `windows/main` | `transparentWindowConfig()` + `setVisibleOnAllWorkspaces(true)`；**从透明/穿透开始，说话时才显示** |
| `windows/caption`（字幕/跟随时浮窗） | `transparentWindowConfig()` + `setIgnoreMouseEvents(true,{forward:true})`，跟随模式切换穿透 |
| `windows/inlay`（语音条） | 透明 + `skipTaskbar: true` + `setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true})` + `setIgnoreMouseEvents(true,{forward:true})`；"页面在自己绘制的区域把指针要回来" |
| `windows/controls-menu` | 透明 + `skipTaskbar` + `setIgnoreMouseEvents(true)`（菜单显示期间才可交互） |
| `windows/desktop-overlay` | 独立 overlay 契约（`window-contract.ts` + rpc） |

另有 `packages/electron-native-backdrop`：**macOS 14+ 原生分区毛玻璃**（每个区域一个原生 backdrop 层，
最多 256 区域 / 每区域 8 clip，模糊半径固定 16pt，用私有 API 运行期探测；Windows/Linux 只构建 JS 入口、
构造时抛 unsupported）。这是"透明窗口里画真毛玻璃"的方案，**Windows 用不上**。

### 6.4 点击穿透（最值得星巢对照的部分）

**主进程**：`setIgnoreMouseEvents(true, { forward: true })` —— `forward` 让鼠标移动事件仍送达渲染进程，
渲染进程才能做命中测试再决定要不要"要回指针"。

**渲染进程**（`apps/stage-tamagotchi/src/renderer/composables/use-chat-floating-click-through.ts`，10KB）：

```
光标位置 ← 主进程（useElectronRelativeMouse / useElectronMouse），不是 DOM 事件
            ↓（原因：穿透窗口在 Linux 收不到鼠标事件；Wayland 下光标信号还会僵死 #2521）
document.elementFromPoint(x,y)  ← 命中测试（穿透状态下依然可用）
            ↓
isPaintedAt(el)：沿祖先链找"画了背景且没有被 opacity:0 / visibility:hidden 藏掉"的元素
            ↓
要指针（不穿透）的判定（任一成立）：
  · 窗口未置顶且无 passiveArea
  · 指针按下中（拖拽/选区/改大小）
  · 有打开的 dialog/menu
  · 元素或祖先带 data-takes-pointer
  · 光标下有"被绘制"的东西
  · 光标在 handJitter(8px) 内没移动过且之前命中过（防抖，保证滚轮还能滚）
            ↓
setIgnoreMouseEvents([!next, { forward: true }])  ← 仅在状态变化时调用
```

配套细节：`passiveArea` 用 `inert` 让"不该可点"的区域连键盘焦点也拿不到（命中测试时临时解除 `inert` 一次）；
`dismissOverlays()` 用连按 Escape 关掉 reka-ui 弹层；Wayland 直接**放弃穿透**保持可交互（宁可不透明也不要"点不到"）。

> 星巢现状对照（`src/web/pages/PetWindow.tsx:132-185`）：已经做了**更强的**逐像素 alpha 命中测试
> （`ctx.getImageData(px,py,1,1).data[3] > 8`，`willReadFrequently`），加上菜单/气泡/拖拽例外和 16s 兜底复位。
> 与 AIRI 相比只差两点：① 没有 `forward: true` 之外的"主进程光标"来源（Windows 上 `mousemove` 够用）；
> ② 没有把"遮挡/指针移出"统一成状态机（现在是 30ms 节流 + 兜底）。**这块不需要改，已经达标。**

---

## 7. 给「星巢」的落地建议

### 7.1 星巢现状核对（代码级，2026-11-27）

| 事实 | 证据 |
| --- | --- |
| React 19 + Vite 7 + Fastify 5 + node:sqlite，单包非 monorepo | `package.json` |
| **`three ^0.180.0` 已在依赖里**（3D 页在用） | `package.json` dependencies |
| 无 pixi、无 Live2D、无 three-vrm、无 TTS | `package.json` 无相关依赖 |
| 桌宠 PetWindow：`transparent:true`、`alwaysOnTop:true`、`setAlwaysOnTop(true,'screen-saver')`、`setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true})`、`skipTaskbar`、`hasShadow:false`、`setIgnoreMouseEvents(true,{forward:true})` + IPC `pet:set-ignore-mouse` + 主进程轮询光标做拖拽 | `apps/desktop/main.cjs:304-331, 409-451` |
| 渲染进程：逐像素 alpha 命中测试 + 菜单/气泡/拖拽例外 + 16s 兜底 | `src/web/pages/PetWindow.tsx:132-185` |
| 桌宠表现：`SpritePlayer`（640×360 拼贴表按 fps 画到 canvas，DPR≤2，尊重 `prefers-reduced-motion`） | `src/web/lib/pets.tsx:65-164` |
| **`SpritePlayer` 被 4 处复用**：PetWindow / PetDock / PetPackPanel / RoommateCard | `src/web/pages/PetWindow.tsx:436`、`components/PetDock.tsx:451`、`components/PetPackPanel.tsx:280`、`components/RoommateCard.tsx:53` |
| 情绪只有 `mood: idle/happy/sleepy/focus/sad/excited` → **按中文动作分类名**挑动作 | `src/web/lib/pets.tsx:46-63`、`PetWindow.tsx:19,235` |
| **对话只有文字气泡，没有语音、没有口型** | `PetWindow.tsx:238-243, 260-283`（`speak()` 只是随机台词进气泡） |

### 7.2 Live2D 可行性 + 许可（**必须明确提示**）

**技术可行性：高。**
- `pixi-live2d-display@0.4.0` 是 MIT，peer 要求 `@pixi/* ^6`，所以在星巢里需要新增 **pixi v6 分模块**依赖
  （`@pixi/app core display sprite ticker loaders math settings` 等，约 13 个包；或直接用 `pixi.js@6` 单包——
  **后者与 pixi-live2d-display 的 peer 不匹配，未验证**，建议照 AIRI 用分模块）。
- React 侧没有现成封装可抄（AIRI 是 Vue SFC）：要自己写一个 `useLive2D(canvasRef)` hook
  （建 `Application` → `Live2DModel.from(url)` → `registerTicker` → RAF/`ticker` 驱动），代码量约 200–300 行。
- 模型格式：`.model3.json` 目录或 zip（AIRI 的 zip 兜底逻辑见 §2.3，值得直接照抄思路：
  `isSettingsFile` + `fakeSettings` + 排除 `items_pinned_to_model.json`）。
- 星巢有 Electron 的文件系统权限 → 模型包放本地目录比 web 更省事，不需要 zip（用 `file://` 或自定义协议）。

**许可风险：高，且不能靠"自研接入"规避。**
1. **Cubism Core 是专有软件**：`live2dcubismcore.min.js` 不在 MIT 仓库里，AIRI 靠
   `@proj-airi/unplugin-live2d-sdk` 构建期下载。任何分发都必须遵守 **Live2D Cubism 的软件许可**
   （含收入门槛 / 发布许可等条款，**具体数字与条款版本未验证，务必以 live2d.com 当期文本为准**）。
   > 顺带纠正：`docs/research/airi/README.md:158` 说"AIRI 自研 pixi 接入正是为绕开该限制"——**不成立**。
   > AIRI 用的是 `pixi-live2d-display`（不是自研），且仍然依赖 Cubism Core，没有绕开任何许可。
2. **模型素材另有授权**：示例模型 `hiyori_free_zh` / `hiyori_pro_zh` 来自 Live2D 官方样例（其"免费/专业"指的是
   Cubism 的样例授权等级），**不能因为"仓库里有"就当可商用**。
3. **星巢是私人本地工具**：不进商业分发时风险显著降低，但**"私人"不等于"免许可"**——一旦把桌宠打包发出去
   （`dist-desktop/Setup.exe`、或公开 repo），就需要按 Cubism 条款处理。**建议：先把许可问题问清楚再动手**，
   或走 §7.6 的替代路线。

**结论**：Live2D 技术上 2–4 天可跑通（见 §7.5），但**许可决策应该先于编码**。若星巢短期不出分发包，
可以做"本地私有实验"，同时在代码里把渲染后端做成可替换（见 §7.4），避免被锁死。

### 7.3 VRM / three 可行性

**技术可行性：最高，增量最小。**
- 星巢已有 `three@0.180`；`@pixiv/three-vrm@3.6.0` 是 **MIT**，peer `three >= 0.137` → **直接可用，无需升级 three**。
- 不需要 TresJS（那是 Vue 生态）；React 侧两条路：
  ① 命令式（直接用 three + 自己写 RAF，最省依赖，与 AIRI 的 `VRMModel.vue` 逻辑一一对应）；
  ② `@react-three/fiber`（声明式，但会引入 R3F 生态与 React 19 兼容问题，**未验证**）。**建议走 ①**。
- 得到的能力（与 AIRI 同级）：VRM 加载（`GLTFLoader` + `VRMLoaderPlugin`）、
  **弹簧骨物理白送**（`vrm.springBoneManager.update(delta)`）、humanoid、lookAt（鼠标跟随）、
  程序化眨眼、情绪 blendshape、`.vrma` 待机动画。
- 代价：VRM 模型体积（通常 5–30MB）+ 桌宠窗口尺寸小（152px）时 3D 反而糊 → **需要一个"小窗 3D 是否值得"的判断**。
  现实建议：**小屋/宿舍页先上 3D（大展示面）**，桌宠窗口继续用 2D。
- 许可：VRM 模型各自有 VRM 公共许可/使用条件（avater 用途、再分发），代码侧 three/three-vrm 都是 MIT，干净。

### 7.4 最值得照搬的 2 个设计（+ 3 个次级）

#### ★ 设计 1：**「格式表 → 渲染器适配器」+ 三层通道**

不要照抄 `Stage.vue` 的 `v-if` 配电盘，但一定要抄它的**数据形状**：

```ts
// 星巢版建议（React，纯类型，无渲染依赖）
export type PetRenderBackend = 'sprite' | 'tachie' | 'live2d' | 'vrm'      // 逐步扩展
export type PetAssetFormat  = 'sprite-atlas' | 'tachie-zip' | 'live2d-zip' | 'vrm'

export interface PetModelRef<T extends PetRenderBackend = PetRenderBackend> {
  id: string
  backend: T
  format: PetAssetFormat
  source: { kind: 'url'; url: string } | { kind: 'file'; path: string }
  /** 后端专属配置（照抄 AvatarModelReference.config 的思路） */
  config: BackendConfig[T]
}

/** 适配器契约：AIRI 缺一个显式 interface，星巢补上 */
export interface PetRenderer {
  readonly backend: PetRenderBackend
  mount(canvas: HTMLCanvasElement, model: PetModelRef): Promise<void>
  unmount(): void
  /** 通道 A：情绪（映射到原生动作/表情/morph/换图，由适配器自己决定） */
  setEmotion(name: PetEmotion, intensity?: number): void
  /** 通道 B：动作（可选能力，不支持就 return false） */
  playMotion?(name: string): Promise<boolean>
  /** 通道 C：口型——标量口径（0..1），由适配器决定是 ParamMouthOpenY 还是 aa/ee/ih/oh/ou */
  setMouth(open: number): void
  captureFrame?(): Promise<Blob>
  dispose(): void
}
```

关键点（都是 AIRI 用血换来的）：
- **情绪走统一 9 值枚举，适配器各带一张映射表**（§1.5 通道 A 的表就是模板）；
- **动作名不硬编码**：抄 MMD 的「逻辑槽位 + 候选名数组」，模型加载后解析出"这个模型实际有什么"，
  再把这个清单喂给 LLM 的 ACT prompt（`formatLive2DActPrompt` 的思路）——**LLM 只能说模型真的有的动作名**；
- **口型统一成 0..1 标量通道**（sprite 也能用：嘴部图层缩放/替换嘴型帧），别一上来就 AEIOU 五通道；
- 能力位可选（`?`），这样 sprite 后端天然满足接口，**先落地再增强**。

#### ★ 设计 2：**「参数所有权」模型（尤其口型的释放/交接）**

抄 `useMotionUpdatePluginLipSync` 的三段状态机（§2.6）：

```
speaking      → 每帧写 mouth = lipsync 值，同时把 release 计时器重置为 200ms、hold = 500ms
release       → mouth = lerp(强制值, 渲染器自己算出的基线, smoothstep)（200ms 内）
hold          → 强制 0（500ms），防止待机动作把嘴撑开
idle          → 放手，让待机/表情重新拥有嘴
```

星巢版落地（无需 Live2D 也能用）：

```ts
// src/web/lib/petsMouth.ts —— 与渲染后端无关的"嘴的仲裁器"
type MouthOwner = 'idle' | 'speech' | 'emote'
// speech 拥有时 idle 的嘴部曲线被跳过；speech 结束时先交接再放手
```

配合 VRM 的"viseme 让位"（§3.3-4）与"morph 所有权"（只写自己拥有的 morph，绝不写 0 别人），
就能避免"说完话嘴一直张着""切表情卡住"这两类**一定会遇到**的 bug。

#### 次级（值得做但不急）

3. **`presence-bubble`（头顶气泡状态机）**：`stage-shared/src/presence-bubble/{clock,placement,painter,follow,advance}.ts`
   —— 气泡有自己的时钟与推进逻辑，与渲染后端无关，星巢的 `bubble` 现在是 `setTimeout`，可抄状态机化。
4. **`screen-ambient-light`（屏幕取色 → 环境光）**：`stage-shared/src/screen-ambient-light/*`，
   把桌面主色打进模型阴影/光照，桌宠"融入桌面"的关键观感。
5. **模型 zip 加载的容错链**：`isSettingsFile` → `sanitizeModelSettingsText`（删 `null` 字段）→
   `createFakeSettings`（只有 `.moc3` 也能跑）→ 中文文件名自定义解码。**素材来源不可控时，这层容错决定成败**。

### 7.5 最小可行路径（MVP）

> 前提：先定许可，再写代码。以下按"许可 OK"与"许可不 OK"两条路给。

#### 路线 A：VRM 3D 桌宠/宿舍（**推荐先做，1–2 天可看效果**）

| 步骤 | 内容 | 产出/验收 |
| --- | --- | --- |
| A1 | `pnpm add @pixiv/three-vrm @pixiv/three-vrm-animation`（MIT，three 0.180 满足 peer） | 依赖装好，`tsc --noEmit` 通过 |
| A2 | 写 `src/web/lib/vrmPet.ts`：`GLTFLoader` + `VRMLoaderPlugin` 加载 `.vrm`，`vrm.humanoid.update()` + `springBoneManager.update(delta)` + 眨眼 + `lookAt` 跟随鼠标 | 宿舍页出现一个会呼吸、会眨眼、会看鼠标的 3D 住客 |
| A3 | 情绪：抄 §3.3 的 `emotionStates` 表（值取 0.7–0.8，带 blendDuration），接到现有 `mood` 六值 | `mood=happy/sad/sleepy/focus` 有可见表情变化 |
| A4 | 光照/相机：Directional + Ambient + `ACESFilmicToneMapping`，FOV≈40，相机距离 1m 级别 | 观感不"塑料" |
| A5 | 把 `SpritePlayer` 调用点包一层 `<PetAvatar backend=...>`，默认 sprite，可切 vrm | 4 处调用点零改动 |

- **工作量**：1–2 天（A1–A3），3 天含 A4/A5 打磨。
- **风险**：模型素材（自备 VRM 或 VRoid 生成）；小窗口 3D 清晰度；显卡占用（桌宠窗口常驻 WebGL 上下文，
  建议 `document.hidden` 时降帧到 15fps）。**注意 AGENTS.md §8.6：同时只开一个重引擎**，
  桌宠常驻 WebGL 与 ComfyUI/Qwen 抢显存要观察。

#### 路线 B：Live2D（**技术 2–4 天，但许可前置**）

| 步骤 | 内容 | 风险 |
| --- | --- | --- |
| B1 | **法务/条款**：确认 Live2D Cubism 许可适用范围（是否仅自用、是否随分发包发布） | ⛔ 阻塞项，未解决不要写码 |
| B2 | 依赖：`@pixi/app @pixi/core @pixi/display @pixi/sprite @pixi/ticker @pixi/loaders @pixi/math @pixi/settings` + `pixi-live2d-display@^0.4.0`（全部 v6 线）；Cubism Core 用**手动放置**（把 `live2dcubismcore.min.js` 放 `public/lib/`，`index.html` 引入）——星巢是本地应用，不必上 `DownloadLive2DSDK` 构建期下载 | pixi6 与 React 19 无冲突（无 React 绑定），但**不能升 pixi8** |
| B3 | `src/web/lib/live2dPet.ts`：`Application({backgroundAlpha:0, preserveDrawingBuffer:true, resolution: devicePixelRatio})` + `Live2DModel.from(src, {autoInteract:false})` + `ticker.maxFPS=30` | 200–300 行 |
| B4 | 情绪 → motion group（照抄 `EMOTION_EmotionMotionName_value` 约定，模型没有的动作要降级到 Idle） | 素材命名不统一 → 抄 MMD 候选名解析 |
| B5 | 口型：现在**没有 TTS** → 先用"伪口型"（按 LLM 流式 token 到达的节奏 + 包络噪声驱动 `setMouth`），等 TTS 落地再接真 `wlipsync` | 见下 |
| B6 | 落在 `PetRenderer` 接口后面，`sprite` 仍为默认；设置里可切 | — |

- **工作量**：B2–B4 约 2–3 天；B5 伪口型半天；真口型要等 TTS（`wlipsync@1.3.1` 是 MIT，可抄 AIRI 的
  `createLive2DLipSync` 参数：`cap 0.7 / volumeScale 0.9 / exponent 0.7 / interval 40–50ms / lerp 50–120ms`）。
- **风险**：① 许可（最高）；② pixi v6 锁死；③ 模型素材授权；④ Electron 透明窗口里 WebGL 背景必须真透明
  （`backgroundAlpha:0` + 窗口 `transparent:true` 已验证可行，星巢 PetWindow 已透明）；⑤ 打包体积 +1–2MB（不含模型）。

#### 路线 C：**tachie 式"一情绪一整图"（0.5 天，零许可风险）**

如果只是想先甩掉"序列帧只能演一套动作"的限制：把精灵表按 `mood` 切成 6 张整图（或直接截取现有序列帧首帧），
按 `neutral/happy/sleepy/focus/sad/excited` 做**交叉淡入**（Canvas 两层 `globalAlpha` 过渡，30 行代码）。
效果不如 Live2D，但**当天可见**，且完全对齐 AIRI 的 tachie 设计（§4.1）。

#### 推荐顺序

```
C（0.5 天，立刻改善） → A（1–2 天，3D 能力，无许可风险） → B（2–4 天，但必须先解决许可）
```

### 7.6 不建议照搬

| 项 | 原因 |
| --- | --- |
| Vue SFC / Pinia / TresJS / UnoCSS 全套 UI | 星巢 React 19 + 自研设计系统，改写成本 > 收益（引用 `README.md:190` 已有结论，**且本次解构证明了 AIRI 的表现层逻辑大量藏在 SFC 里**，只能"读逻辑重写"） |
| `Stage.vue` 的 `v-if` 配电盘 + 隐式约定 | 星巢调用点只有 4 个，正好是**补显式接口**的最佳时机，别继承"靠命名约定"的债 |
| `pinia-plugin-synced` / Eventa / BroadcastChannel 跨窗口同步 | 星巢三窗口各司其职，不需要"谁当 speakers"的选举 |
| `godot` 渲染后端占位 | `Stage.vue:786-805` 只是个 Callout 占位，无实际实现 |
| `electron-native-backdrop` | macOS 私有 API，Windows 不可用 |
| `timeline-canvas` + Live2D devtools（摇杆/关键帧/录制） | 属于"调动作的工具链"，星巢没有自制动捕需求前不值得 |
| 5 后端全上 | 每多一个后端 = 多一套设置面板 + 一套加载容错 + 一套素材授权，星巢只需要 2 个（sprite/tachie → 加 vrm 或 live2d 之一） |

---

## 8. 与 `docs/research/airi/README.md` 的三处勘误

| 位置 | 原文 | 本次证据 |
| --- | --- | --- |
| `README.md:57` | "`stage-ui-live2d` 仅 `@pixi/*` 全家桶…**没有 `pixi-live2d-display`** → 自研 pixi 侧 Live2D 接入" | ❌ `stage-ui-live2d/package.json` 明确有 `"pixi-live2d-display": "catalog:"`，catalog 值为 `^0.4.0`，且 `pnpm-workspace.yaml` 有 `patchedDependencies: pixi-live2d-display: patches/pixi-live2d-display.patch` |
| `README.md:158` | "AIRI 自研 pixi 接入正是为绕开该限制（Cubism 许可）" | ❌ 用的就是 `pixi-live2d-display` + Cubism Core（构建期由 `@proj-airi/unplugin-live2d-sdk` 下载），**没有绕开许可**，只是不把专有二进制放进 MIT 仓库 |
| `README.md:102` | "`stage-ui-tachie`（分层立绘）" | ❌ 原文："complete, static emotion images"；"Do not use it for layered sprites" —— 是**一情绪一整图**，不是分层 |

> 这三处修正会直接影响星巢的选型结论（尤其"许可已被绕开"这个假设），建议同步修订。

---

## 9. 证据索引（本次实际读取的文件）

**stage-ui**
`packages/stage-ui/package.json`、`README.md`、`src/types/avatar-model.ts`、
`src/stores/settings/stage-model.ts`、`src/stores/display-models.ts`、`src/stores/live2d.ts`、`src/stores/three.ts`、
`src/components/scenes/Stage.vue`、`src/components/scenes/index.ts`、`src/constants/prompts/live2d-act.ts`、
`src/libs/pinia/synced-context.ts`

**stage-ui-live2d**
`package.json`、`README.md`、`src/index.ts`、`src/types/avatar-model.ts`、`src/constants/emotions.ts`、
`src/contexts/{live2d,expressions,motions}.ts`、`src/controls/{policy,manifest}.ts`、
`src/composables/live2d/{index,live2d,animation,motion-manager}.ts`、`src/stores/model-parameters.ts`、
`src/utils/{live2d-zip-loader,live2d-validator}.ts`、
`src/components/scenes/Live2D.vue`、`src/components/scenes/live2d/{Canvas,Model}.vue`

**stage-ui-three**
`package.json`、`README.md`、`src/index.ts`、`src/stores/camera.ts`、
`src/composables/vrm/{loader,expression,lip-sync}.ts`、`src/components/ThreeScene.vue`、
`src/components/Model/VRMModel.vue`

**stage-ui-mmd / -spine / -tachie**
`package.json` ×3、`README.md` ×3、`src/index.ts`（mmd/tachie）、
`src/composables/mmd/lip-sync.ts`、`src/constants/morphs.ts`、`src/components/scenes/{tachie/model,tachie/canvas,spine/Model,spine/Canvas}.vue`

**驱动 / 共享**
`model-driver-lipsync/{package.json,README.md,src/index.ts,src/live2d/index.ts}`、
`model-driver-magic-live2d/README.md`、`motion-driver-magic/{README.md,src/shared/channels.ts}`、
`stage-shared/{package.json,README.md,src/webgpu/detect.ts}`、
`core-character/src/avatar-model.ts`

**布局 / 周边**
`stage-layouts/{package.json,src/layouts/stage.vue}`、`stage-pages/README.md`、
`ui-transitions/README.md`、`timeline-canvas/README.md`、`ui-timeline/README.md`

**应用侧**
`apps/stage-web/{package.json,vite.config.ts,src/pages/index.vue}`、
`apps/stage-tamagotchi/{package.json,electron.vite.config.ts}`
+ `src/main/windows/shared/window.ts`、`src/main/windows/{main,caption,inlay,controls-menu}/index.ts`、
`src/main/services/electron/window-backdrop.ts`、`src/main/windows/desktop-overlay/index.ts`、
`src/renderer/composables/{use-chat-floating-click-through,use-stage-painted-mask,window-backdrop}.ts`、
`apps/stage-pocket/{package.json,vite.config.ts}`

**根**
`pnpm-workspace.yaml`（catalog 版本表）、`patches/pixi-live2d-display.patch`（前 50 行）、
整仓 git tree（8184 路径，用于目录发现）

**npm registry 实测**：`@pixiv/three-vrm@3.6.0`（MIT，peer `three>=0.137`）、
`@pixiv/three-vrm-animation@3.6.0`、`pixi-live2d-display@0.4.0`（MIT，peer `@pixi/* ^6`）、
`wlipsync@1.3.1`（MIT）、`@proj-airi/unplugin-live2d-sdk@0.1.7`（MIT，"Vite plugin to download Live2D SDK"）

**未验证 / 未读到**
- `ui-timeline` 与 `timeline-canvas` 的完整源码（仅读了 README）；
- `stage-ui/src/libs/avatar-touch/`、`composables/use-character-activation.ts` 等调用细节；
- `live2d-validator.ts`（18KB）与 `patches/pixi-live2d-display.patch`（266 行）的逐行内容；
- three 后处理管线是否默认开启 Bloom/描边；`shadowMap` 是否启用；
- 是否存在 WebGPU 渲染路径（在 stage 相关包内未发现）；
- Live2D Cubism 许可的具体收入门槛/条款版本（须查 live2d.com 当期文本）。
