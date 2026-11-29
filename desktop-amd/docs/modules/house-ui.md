# 小屋前端 · fish-house 同构（house-ui）

> owner：house-ui 子任务 · 最后更新：2026-11-24（SSE 故障注入自愈提示、编辑器撤销/重做、素材库管理、主题 warnings 筛选）
> 写作用域（独占）：`src/web/pages/House.tsx`、`src/web/components/house/**`、`src/web/styles/house.css`、`src/web/pages/Dorm.tsx`、本文件
> 只读依赖：`src/shared/types.ts`（`HouseTheme / HouseFlowNode / HouseMaterial / HouseLiveState / HouseThemeSummary`）、`src/web/lib/router.ts`、`src/web/components/ui.tsx`、`src/web/lib/pets.tsx`（素材库桌宠源）、`src/web/styles/app.css`、`src/server/routes/house.ts` 与 `src/server/services/house/*`（由 house-engine 实现）
> 不改：`App.tsx`、`lib/router.ts`、`styles/app.css`、其它页面/组件、后端、`package.json`、`shared/**`
> 进度截图：`progress/house/house.png`（浅色）、`progress/house/house-dark.png`（midnight）、`progress/house/house-editor.png`（画布编辑器：素材库/撤销重做/缩放）、`progress/qa/house-3d/qa-house.png`（QA 复拍）、`progress/qa/house-3d/qa-house-wallpaper.png`（`?wallpaper=1` contain）

---

## 0. 一句话

星巢「小屋壁纸」页把开源项目 [jiuchai/fish-house](https://github.com/jiuchai/fish-house)（MIT）的**壁纸运行时**忠实移植成 React 同构组件：双图层视频/精灵图交叉淡化、循环衔接点回报、静音自动播放兜底、气泡淡入淡出、SSE 状态驱动；并加上主题包切换、zip 导入导出与节点画布编辑器，接入 9 位住客的 AI 角色主题。

---

## 1. 文件与页面结构

```
src/web/
├─ pages/
│  ├─ House.tsx                  # 小屋壁纸独立全屏页（App.tsx 无壳路由 #/house）
│  └─ Dorm.tsx                   # 宿舍页：顶部 HouseStage(embed) + ThemeSwitcher(compact)，下方名册/陪伴/回忆/聊天/素材
├─ components/house/
│  ├─ houseApi.ts                # 全部 /api/house/** 调用 + SSE 订阅/3s 重连（online/可见性立即唤醒）+ 主题变更广播
│  ├─ HouseStage.tsx             # 核心运行时（双图层 / 交叉淡化 / 上报 / 气泡 / 自动播放兜底 / 下一节点预取 / sprite 音效）
│  ├─ ThemeSwitcher.tsx          # 主题卡片面板 + useHouseThemes()（列表/激活/导入/导出/删除/角色筛选/新建/复制/素材体检筛选）
│  └─ CanvasEditor.tsx           # 节点图画布编辑器（缩放平移 / 撤销重做 / 素材库管理 / 素材 warnings 角标）
└─ styles/house.css              # 舞台/面板/编辑器/宿舍嵌入样式（控件沿用 app.css token）
```

### 1.1 `#/house`（独立全屏，无侧栏/顶栏外壳）

| URL 参数 | 行为 |
| --- | --- |
| `?theme=<id>` | 固定主题。若与当前激活主题不同 → **预览模式**：拉主题详情，从第一个循环节点开始播，不接收 live state、不上报、不影响激活运行时；若正好等于激活主题 → 正常实时模式 |
| `?wallpaper=1` | 隐藏顶栏、右下角控件、声音提示、主题面板/编辑器入口，只留 16:9 舞台 + 气泡（OBS 浏览器源 / 桌面壁纸） |
| `?sound=1` | 默认开声（否则沿用 localStorage `fish_house_sound` 记忆） |
| `?fit=cover\|contain` | 画面适配：`cover` 铺满裁切、`contain` 完整显示留黑边（覆盖本地记忆）；不带参数时普通页默认 cover、`?wallpaper=1` 默认 contain |

正常模式布局：

- 舞台：`min(100vw, (100vh-80px)*16/9)` 居中、黑底 letterbox；非壁纸模式上下留出顶栏安全距离（1600×1000 实测顶栏底 60px / 舞台顶 74px，间距 14px）；
- 顶栏（毛玻璃 + 设计 token）：`小屋壁纸` 品牌、`当前主题 · <主题名>` / `固定主题 · <主题名>` chip、「跟随当前主题」、`主题面板`、`编辑画布`、`返回星巢`；
- 右下角极简工具条（HouseStage 内）：SSE 状态点、主题名、节点 label、`完整/铺满` 切换、`主题`、`编辑`、声音按钮、「点我开声音」提示；opacity 0.85（hover 1）；
- 主题面板：右侧浮层卡片面板（`ThemeSwitcher`：角色筛选 chip、新建空白主题、导入/导出/删除），空态提示「导入 fish-house 主题包」；
- 画布编辑器：`CanvasEditor` Modal（滚轮缩放、空白拖拽平移、重置视图）。

### 1.2 `#/dorm`（宿舍页）

```
Card.dorm-house-card
├─ HouseStage mode="embed" themeId={activeThemeId}   # 16:9，高度由 aspect-ratio 自适应父容器
└─ .dorm-house-themes
   ├─ 头部：会动的小屋 · 主题包 / 住客们的日常 / 全屏壁纸
   └─ ThemeSwitcher compact（一行横向滚动主题卡片，可激活/导入/导出/删除/编辑）
下方：住客名册（9 位）、陪伴面板（档案/摸摸/递茶/回忆/聊天）、桌宠素材包面板
```

已删除：旧的 CSS 房间大场景（`house-scene` 系列渲染代码）、20s `/api/dorm/house` 轮询 tick 与场景内角色渲染。`styles/dorm.css` 里的旧房间类按交接约定保留但不再使用。
保留：住客名册、陪伴面板、回忆时间线、聊天窗、桌宠素材包面板、档案编辑。
旧 `/api/dorm/house/interact` 仍被「摸摸/递茶」调用（兼容旧后端），但返回值不再驱动场景。

---

## 2. 运行时语义（HouseStage）与 fish-house 的对应关系

参考文件：`.tmp/fish-house/web_live_app.js`（必须对照阅读）。逐条映射：

| fish-house（web_live_app.js） | HouseStage 实现 | 说明 |
| --- | --- | --- |
| `#videoA/#videoB` 双 `<video class="pet-video">` | 两个 `.house-layer`，每个内含 `<video class="house-video">` + `<canvas class="house-canvas">` | 每层同时支持 video / sprite 两种素材，切换时复用同一层 |
| `playClip(raw)`：新层 `src/loop/muted/volume=0/preload=auto` | `playVideo(state, src, key)` | `clientWidth/Height` 由 CSS `object-fit:cover` 处理 |
| `waitForFrame`（readyState≥3 或 loadeddata/canplay/playing，4s 超时）+ `nextPaint`（双 rAF） | 同名同义 | 新层有可播放帧才淡入，避免黑底/白底闪一帧 |
| `next.zIndex=2; prev.zIndex=1`，opacity 0→1 | `showLayer(next, prev, instant)` | 新层在上、旧层垫底；第一段 `instant` 直接出现，之后按 `crossfade_ms` 淡入 |
| `fadeAudio(from,to,ms)` 音量交叉 0↔1 | 同名同义（仅 video 层） | 交叉淡化时新片声音 0→1、旧片 1→0 |
| `setTimeout(..., fade+80)` 后清旧层 `src/pause` | `finishPrev`（`fade+80ms`；若期间又切节点则不误清当前层） | 快速连切时用 `active === prevIndex` 守卫 |
| `timeupdate`：`lastT>0 && t+0.5<lastT` → 回报 `loop_end` | 同名同义，附带 `node_id` | 只在 `node_loop` 视频上挂监听 |
| sprite：无参考（web_live_app 只支持视频） | 双 `<canvas>` + rAF 逐帧绘制 | 按 `material.frameWidth/Height/columns/rows/frameCount/fps`，`object-fit:cover` 等比铺满居中裁切；每轮帧循环结束回报 `loop_end`；一次性 sprite 停在末帧 |
| `reportPlaying(node_id)`：真正 `play()` 后才回报 | 视频在 `play()` + 双 rAF 后；sprite 在首帧绘制后 | 后端用于面板高亮，避免提前高亮 |
| `playWithSound`：带声音失败（`NotAllowedError`）→ 静音播 + 提示 | 同名同义 | 静音开关写 localStorage `fish_house_sound`（`'1'/'0'`），提示 8s 后自动收起 |
| 点击舞台重试播放 | `onFrameClick → retryPlayback()` | 视频暂停/被拦截时重新 `play()` |
| `renderBubble`：`state.bubble` + `bubble_until`（秒→毫秒） | 同名同义，但契约中 `bubble_until` **已是毫秒** | `config.show_bubble === false` 时不显示；新文案先隐藏一帧再淡入；到期定时淡出 |
| `connectLive()` WebSocket + onclose 3s 重连 | `subscribeHouseLive()`：EventSource `/api/house/live/stream` + 3s 重连；`online` / `visibilitychange` 时**立即重连** | SSE 消息 `{type:'state',state}` / `{type:'config',config}`；15s 心跳由后端发；工具条状态点显示 live/reconnecting |
| `applyState`：seq 去重；节点 key 变化才 `playNode` | 同名同义，key=`node_id|素材指纹` | 同节点仅气泡/时长变化时只更新 label，不重播 |
| `applyConfig`：更新 crossfade/themeName，重渲染气泡 | 同名同义 | 另接受 `show_bubble` / `themeId` / `themeName` |
| `boot`：先 config.json → state.json → 连 WS | `boot()` 相同顺序 | 后端不可用时显示空态（「还没有配置好小屋：<后端错误>」） |

### 2.1 图层 / 上报细节

- **交叉淡化时长**：`config.crossfade_ms`（默认 400，后端限制 0–5000），写 CSS 变量 `--house-fade` + 内联 `transition` + audio ramp 共用；`prefers-reduced-motion: reduce` 时缩短为 `min(crossfade, 120)ms`，功能不变（CDP 实测 120ms）。
- **`playing`**：视频真正开始播放（`play()` resolve 后再过两帧）或 sprite 首帧画完时，`POST /api/house/live/report {type:'playing', node_id}`。**固定主题预览模式不上报**。
- **`loop_end`**：
  - 视频：`timeupdate` 中 `currentTime` 比上次回退 > 0.5s → 回报（即首尾衔接点，后端在衔接点切下一节点）；
  - sprite：每轮 `frameIndex` 归零时回报（1 次/轮）；
  - 仅循环节点上报；固定主题预览模式不上报。
- **素材 URL**：视频/封面后端已改写为 `/house-media/themes/<id>/...` 或 `/pet-assets/...` 绝对 URL；前端 `absoluteAsset()` 仅对老的相对路径兜底拼接 `/house-media/`。
- **sprite canvas**：内部像素 = `舞台尺寸 × min(dpr,2)`，`ResizeObserver` 监听容器尺寸重算并重绘当前帧；`data-house-canvas="ready|idle"` 便于自动化断言。

### 2.2 固定主题预览（`?theme=<id>`）

1. 启动先拉 `config.json`，若 `config.themeId !== themeId` → 进入预览；
2. `GET /api/house/themes/:id` 拿对外版主题，取**第一个循环节点**（role ∈ wait/phone/both/work 且 loop）→ `HouseFlowNode` 合成一个 `HouseLiveState`；
3. 使用该主题自己的 `settings.crossfade_ms / show_bubble`；
4. `previewRef=true`：忽略 SSE `state` 帧、跳过所有 `report`，避免污染激活主题的运行时；
5. 若该主题随后被激活（收到 `config.themeId === themeId` 或手动激活广播）→ 自动切回实时模式。

### 2.3 主题激活广播

`ThemeSwitcher` 激活/导入/删除/新建成功后 `window.dispatchEvent(new CustomEvent('starnest:house-theme'))`；`HouseStage` 监听后重新拉 `config.json + state.json`。因此 House 页、宿舍页里同时打开多个舞台也会一起刷新。

### 2.4 下一节点素材预取（消除切节点空档）

- 节点稳定播放 900ms 后，前端用 `GET /api/house/themes/:id`（按主题 id 缓存 Promise）取一次画布；
- 以当前节点为 from，取**前 2 条出边**的 to 节点，预取其素材：
  - video：创建隐藏 `<video class="house-prefetch" muted playsinline preload="auto">` 并 `load()`，让浏览器缓存分段；
  - sprite：`new Image()` 预解码 WebP；
- 只在实时模式预取（固定主题预览不预取），预取失败静默忽略；自动清理旧预取元素（最多 2 个），切换主题/卸载时释放；
- 舞台 DOM 有 `data-house-prefetch="scheduled|ready:N"` 便于自动化断言。

### 2.5 sprite 音效（material.audio）

- sprite 节点进入时若 `material.audio` 存在且声音开关为开：用单例 `<audio class="house-sprite-audio">` 播放（一次性、不循环，音量 1）；
- 与全局静音开关联动：关闭声音 → `pause()`；重新开声 → 对当前 sprite 节点重新 `play()`；
- 带声播放被浏览器拦下（`NotAllowedError`）时自动静音 + 顶部「点我开声音」提示，点按钮后重试；
- 视频节点 / 切节点 / 卸载时停止并清空 audio 的 src；音频加载失败不影响画面。

### 2.6 SSE 重连加固与自愈提示

- 断线后 3s 定时重连（与 fish-house 的 WebSocket 节奏一致）；
- 浏览器触发 `online` 或页面重新可见（`visibilitychange → visible`）时**立即重连**，不必等满 3s；
- 重连成功后后端会先补发当前 `state` + `config`，画面无缝恢复；
- 舞台 `data-house-live="connecting|live|reconnecting"`，右下角工具条小圆点绿=已连接、琥珀闪烁=重连中；
- **自愈提示**：断线时左上角出现琥珀色「实时状态断开，正在重连…」（`data-house-live-notice="reconnecting"`），重连成功切换为绿色「已恢复实时状态」并在 6s 后自动消失，两态都可点 × 关闭；正常连接不显示任何提示；
- **重连补拉**：重连 `onopen` 后立即 `GET state.json + config.json`，与断线瞬间的 seq / 节点指纹 / 气泡基线对比；若落后则应用并提示「已恢复并同步最新状态」（`synced`）；若 SSE 自带首帧已先到，则仅做对比、不重复应用。

---

## 3. API 使用（严格按后端契约）

| 前端调用 | 端点 | 用途 |
| --- | --- | --- |
| `houseApi.themes()` | `GET /api/house/themes` | 列表 `{themes, activeId}` |
| `houseApi.theme(id)` | `GET /api/house/themes/:id` | 对外版 `HouseTheme`（编辑器 / 固定主题预览） |
| `houseApi.importTheme(file)` | `POST /api/house/themes/import`（FormData `file`=zip） | 导入 fish-house 主题包，返回 `{id, theme, warnings}` |
| `houseApi.updateTheme(id, theme, as?)` | `PUT /api/house/themes/:id[?as=newId]` | 保存画布 / 另存为 |
| `houseApi.deleteTheme(id)` | `DELETE /api/house/themes/:id` | 删除自定义主题（激活中/内置会被后端拒绝并回显中文错误） |
| `houseApi.activateTheme(id)` | `POST /api/house/themes/:id/activate` | 激活（显式 `Content-Type: application/json` + `{}`，避免 Fastify 对空 POST 回 415） |
| `houseApi.exportUrl(id)` | `GET /api/house/themes/:id/export` | 浏览器 `<a download>` 下载 zip |
| `houseApi.liveConfig()` | `GET /api/house/live/config.json` | crossfade / show_bubble / themeId / themeName |
| `houseApi.liveState(themeId?)` | `GET /api/house/live/state.json` | 初始状态（后端目前不支持 theme 参数，固定主题走主题详情预览） |
| `subscribeHouseLive()` | `GET /api/house/live/stream`（SSE） | 实时 state/config，断线 3s 重连 |
| `houseApi.report(body)` | `POST /api/house/live/report` | `playing` / `loop_end` |
| `houseApi.bubble(body)` | `POST /api/house/live/bubble` | 预留（手动气泡/清空，编辑器暂未接 UI） |
| `houseApi.event(body)` | `POST /api/house/live/event` | 预留（`user_message/activity/goto`，供聊天联动/调试使用） |

`houseApi.request()` 在非 2xx 时优先读取后端 `{error}` 中文原文抛 `Error`，编辑器错误条与 toast 都展示后端原文。

---

## 4. 主题面板（ThemeSwitcher + useHouseThemes）

- 卡片：封面（`/house-media` 或 `/pet-assets`）、名称、`video|sprite` chip、`N 节点` chip、`内置` chip、`角色 · <住客名>` chip（`meta.charId` → `shared/characters.ts` 的 `ROOMMATE_BY_ID`）、描述；
- 操作：激活（激活中显示「重新激活」）、编辑（House 页传入 `onEdit`）、导出 zip、删除（仅非内置，`confirm` 二次确认）；
- **按 AI 角色筛选**：头部下方角色 chip 行（`全部 N` + 每个 `charId` 对应住客名）；点卡片上的「角色 · X」chip 也可直接筛选；筛选后只显示该角色的主题，空结果有「显示全部主题」出口；
- **新建空白主题**：`新建主题` → 生成 2 节点默认画布（`wait_1` 循环等待 → `action_1` 一次性动作，1 条连线）→ `PUT /api/house/themes/<activeId>?as=theme_<base36>`；成功后刷新列表并广播，可直接打开编辑器加素材；
- **复制为新主题**：卡片上的复制按钮 → `POST /themes/:id/duplicate`（后端复制整个主题目录含素材文件，默认命名「X 副本」）；若遇到旧后端 404/405 自动回落 `GET 详情 → PUT ?as=copy_<base36>` 兼容；成功后 toast 并广播；
- **素材体检筛选**：面板「体检筛选 · 只看素材问题」→ 按需并发 `GET /themes/:id` 拉每套主题的 warnings（懒加载，未开启不请求），只显示有问题的主题并在封面右上角显示红色 `⚠ N`（title 为完整 warning 列表）；空结果提示「没有检测到素材问题的主题」；
- 导入：隐藏 `<input type=file accept=".zip">` + 「导入 zip」，**支持把 zip 直接拖进主题面板**（dragover 虚线高亮 + 「松开导入 fish-house 主题包 zip」提示）；成功后 toast 显示 id，后端 `warnings` 在面板内以可关闭的提示条列出；非 zip 文件会提示错误；导入/导出的文件路径与安全解压由后端负责；
- 空态：「还没有小屋主题 → 导入 fish-house 主题包（zip：theme.json + videos/ + 可选精灵图）」；筛选空态：「这个角色还没有专属小屋」；
- 错误：列表读取失败展示后端原文 + 重试（`刷新`）；新建/删除失败展示后端原文；
- 宿舍页传 `compact`：卡片横向滚动、隐藏描述。

---

## 5. 画布编辑器（CanvasEditor）

- **撤销 / 重做**：编辑操作入栈（最多 20 步）：`Ctrl/Cmd+Z` 撤销、`Ctrl/Cmd+Shift+Z`（或 `Ctrl+Y`）重做，工具栏也有「↶ 撤销 / ↷ 重做」按钮（不可用时禁用）；一次节点拖拽只记 1 步；输入框/下拉聚焦时让浏览器处理原生撤销；保存/另存成功后清空撤销栈；
- **素材库左列**：显示 `config.library` 全部条目（名称、video/sprite、引用节点数、缩略图）；「添加素材」支持粘贴 URL（http(s)/data:/`/pet-assets/`/`/house-media/`/主题内相对路径）、从桌宠素材（`/api/pets`）选动作生成 sprite 素材、或**上传本地图片/视频**（`POST /themes/:id/assets`，multipart + name/kind；图片 ≤20MB、视频 ≤200MB，后端校验扩展名/文件头并自动追加 library；成功后本地合并条目并刷新 warnings/infos，不产生未保存状态）；「替换」修改视频地址并**同步所有引用节点**；「删除」调用 `DELETE /themes/:id/assets/:name`，被引用时后端 409 → 弹「素材正被使用」列表（节点名 + `跳转选中`，视频键也列出），普通错误在表单内展示；所有本地编辑都进撤销栈；
- **warnings 定位**：点节点右上角红色角标或工具条「⚠ N 素材提示」→ 选中对应节点、画布平移到节点居中（按 board 比例 × transform 换算）、右侧表单闪一下高亮；未匹配节点的 warning 仍在提示面板展示；
- **未使用角标**：`infos`（如「素材库条目未被节点使用：名称（id）」）解析后，在素材库条目名称旁显示「未使用」角标，右侧提示面板同时列出 infos；
- **未保存关闭提醒**：与加载/保存时的快照比对 `dirty`；关闭（× / Esc / 关闭按钮）时若有修改，弹「有未保存的修改」确认框，可选「继续编辑」或「放弃修改」；关闭时释放本地预览 blob URL；
- **素材体检角标**：`GET /api/house/themes/:id` 返回 `{ ...theme, warnings }`（house-engine 提供）；编辑器按 warning 文案匹配节点 id / 节点名，把对应 warning 挂到节点卡右上角红色数量角标（`title` 展示完整列表）；未匹配到节点的 warning 显示在工具条「⚠ N 素材提示」与右侧提示面板；保存/另存后重新拉一次详情刷新角标；
- **加载**：`GET /api/house/themes/:id` → 归一化 `config.flow.nodes/edges/library`，同时读取 `warnings`；
- **画布**：逻辑坐标 `1000×620`（节点 156×56），按容器宽度百分比定位；SVG `viewBox 0 0 1000 620` 画贝塞尔连线（右/左边中点 + 箭头 marker），连线可点击选中；
- **缩放 / 平移**：画布外层为固定 16:10 视口，内层 board 用 `transform: translate() scale()`；滚轮以鼠标位置为中心缩放（0.4×–2.5×，原生监听 + `preventDefault`），空白处拖拽平移，`100%` 按钮/「重置」恢复；节点拖拽的坐标换算基于 board 的 `getBoundingClientRect()`，缩放后仍精确；
- **交互**：拖拽节点改 `x/y`（Pointer Capture，clamp 到画布内）；点击选中（右键也选中）；「添加连线」后依次点起点→终点（重复连线提示、不允许自连）；选中节点右上角 × 或工具栏「删除节点」；删除连线；点空白同时清空选中/取消连线；
- **表单**：`label / role(wait|action|phone|both|transition) / loop / prompt / duration / 素材（config.library）`，显示节点 id、坐标、素材摘要（video / sprite·N 帧 / 空）；连线表单可编辑 `label`；
- **工具条**：素材库下拉 + `添加节点`、`添加连线`、删除、缩放控件（− / 百分比 / ＋ / 重置）、节点/连线计数；
- **校验**：至少 1 个节点、至少 1 个 loop 节点、edge 的 from/to 必须存在；校验失败在底部提示并阻止保存；
- **保存**：`PUT /themes/:id`（整份 `HouseTheme`，外部 URL 由后端 `toStoredTheme` 还原为相对路径）；`另存为` 输入新 id → `PUT ?as=<id>`（后端校验 id 格式/重名，错误原文展示）；
- **错误展示**：底部 `.house-canvas-footer-note`：error（红）/ warn（黄）/ ok（绿）三态 + toast。

---

## 6. 样式与设计系统

- 控件全部使用 `app.css` token（`--surface/--line/--text/--accent/--r/--shadow-sm…`），深色模式（`midnight`）自动跟随；**QA-3DH-06：房屋壳层不再使用 `backdrop-filter` 与重阴影**——气泡/声音提示/工具条/顶栏/主题面板统一改为 `background: var(--surface)` + `border: 1px solid var(--line/-strong)` + `box-shadow: var(--shadow-sm)`（`grep backdrop-filter src/web/styles/house.css` 为 0）；CDP 实测 midnight 下顶栏/面板/卡片背景为 `rgb(28,28,26)`、文字 `rgb(236,236,234)`；
- 舞台内部允许自有氛围：黑底 letterbox、奶油色空态卡、深色毛玻璃气泡、白色工具条（`color-mix` + `backdrop-filter`）；
- **画面适配**：`.house-fit-cover` / `.house-fit-contain` 控制 video `object-fit`；sprite canvas 绘制同步用 `max`（cover）/`min`（contain）缩放，切换即时重绘当前帧、并写 localStorage `fish_house_fit`；
- 16:9：非壁纸页 `min(100vw, (100vh-80px)*16/9)` 居中（给顶栏留 14px 安全间距）；embed 模式 `.house-stage--embed { height:auto }` + `.house-stage-frame { aspect-ratio:16/9 }`，实测 1278×719；`?wallpaper=1` 时舞台铺满窗口，contain 由黑边补齐；
- 响应式：≤900px 编辑器单列；≤1024px 气泡上移到 76px、工具条右下 14px（900×1000 实测气泡与工具条间距 30px）；≤640px 顶栏换行、面板全宽、气泡更窄；
- `prefers-reduced-motion`：淡化 120ms、气泡圆点/提示动画关闭。

---

## 7. 验证记录（2026-11-23，两轮自主迭代）

后端 `http://127.0.0.1:57301`（house-engine 已实现并重启）；Edge headless CDP（临时探针 `.tmp/probe.mjs` / 截图脚本 `.tmp/shot.mjs`，最终清理）。
> 本轮素材上传/删除/复制新接口验证使用**临时实例**（`STARNEST_ROOT=.tmp/house-test-root` + `STARNEST_PORT=57302`，与 57301 数据隔离），验证后已停止并清理；57301 旧进程等待主控重启后即可真实联调（前端代码已按契约接好，旧后端会自动回落兼容路径/显示 404 文案）。

| 项 | 命令 / 方式 | 结果 |
| --- | --- | --- |
| 类型检查 | `node node_modules/typescript/bin/tsc --noEmit` | 0 error |
| 构建 | `node node_modules/vite/bin/vite.js build` | 成功（JS ~636KB / CSS ~116KB，含其它模块样式） |
| UI 文本校验（浅色） | `node scripts/verify-ui.mjs --only=house` / `--only=dorm` | 均 ✓；house dom=89、dorm dom=1833/card=4 |
| 深色模式 | `PATCH /api/settings {"theme":"midnight"}` → 上述两条 → 改回 aurora | 均 ✓（已恢复 aurora） |
| 主题列表 | `GET /api/house/themes` + 面板 DOM | 10 个主题（default video + 9 sprite 角色主题），`activeId=default`；卡片渲染 10 张、导入 1 个按钮、导出/激活各 10 个 |
| 激活后 state 合法 | `POST .../doudou/activate`（JSON body） | `{themeId:doudou, node_id:rest, node_role:wait, node_loop:true, material.type:sprite}`；UI 激活后舞台切 sprite，切回 default 恢复 video |
| SSE 2 帧 | 页面内 `new EventSource('/api/house/live/stream')` 收集 | 收到 `state`（node=phone_loop）+ `config`（themeId=default），count=2 |
| 视频上报 | CDP Network 抓 `/api/house/live/report` | 12s 内：`playing(rest)` → `loop_end(rest)`（视频回退检测）→ 后端切节点 → `playing(phone_pickup)`；同一节点不再重复 `playing`（seq/key 去重修复后实测 1 次） |
| 交叉淡化 | 触发 `POST /live/event {type:'goto'}`，rAF 采样两层 opacity | 新层 z=2 从 0.07→…→1，旧层 z=1 保持 1 后清零；`--house-fade=400ms` 中间态 16 帧 |
| sprite 分支 | 激活 doudou 后站台 DOM | 2 个 canvas 中 1 个 `display:block`、`data-house-canvas=ready`、尺寸 1600×900、中心区域 alpha 6400/6400、两帧颜色不同（rAF 在动）；sprite `loop_end` 后后端推进节点，无 console error |
| 气泡 | `POST /api/house/live/bubble {"text":"验证气泡淡入"}` | 0.6s 后 `.house-bubble.show`=true、opacity=1；3.2s 后 show=false、opacity=0（bubble_until 毫秒到期淡出） |
| 自动播放兜底 | 无用户手势打开页面 | 带声 `play()` 被拦截 → 静音播放 + `点我开声音`；点声音按钮后 video.muted=false、localStorage `fish_house_sound=1`、提示消失 |
| 减少动效 | CDP `Emulation.setEmulatedMedia prefers-reduced-motion:reduce` | `--house-fade=120ms`、图层 transition 0.12s，节点切换仍正常 |
| 固定主题预览 | `#/house?theme=doudou`（激活 default） | `data-house-preview=1`、sprite canvas ready、badge「预览主题」、Network 无任何 `/report`；`?theme=default`（=激活主题）为实时模式 preview=0 |
| 无效固定主题 | `#/house?theme=nope` | 空态「还没有配置好小屋：主题不存在」，不崩溃、不偷偷播放激活主题 |
| 壁纸模式 | `#/house?wallpaper=1` | 无顶栏/工具条/声音提示，body 仅气泡文案 + 舞台；仍正常上报 playing |
| 画布编辑器 | 点击「编辑画布」 | Modal 标题「编辑画布 · 大肥鱼的小屋」、7 节点 / 9 连线、保存/添加节点/添加连线按钮、表单字段齐全、无 console error |
| 画布交互 | 合成 PointerEvent | 点选 `rest` 后右侧表单出现、节点高亮；拖拽 `left 8%→22.6%`；「添加节点」7→8；「添加连线」9→10；取消 loop 后底部出现「⚠ 至少保留一个循环播放节点（loop）」 |
| 画布保存 | 点击「保存」 | `PUT /api/house/themes/default` 200，捕获完整 theme JSON（外部 URL），主题仍 7 节点/内置 |
| 导入导出实测 | `GET .../default/export` → curl `-F file=@zip` 导入 → `PUT ?as=tmp-copy` → GET → DELETE 两个副本 | 导出 zip 8.37MB/9 文件（cover+7 视频+theme.json）；导入得 `default-2`（0 warnings、7 节点、非内置）；另存 `tmp-copy` 7 节点/9 连线；删除后主题数恢复 10，`activeId=default` |
| 宿舍页 | CDP DOM | embed 舞台 1278×719（16:9）、compact 主题卡 10 张、名册 9 张、住客名册/陪伴面板/回忆/聊天/素材面板均在；无 console error |
| **下一节点预取** | 打开 `#/house`（active=default），Network 抓包 5s | 900ms 后 `GET /api/house/themes/default`；随后请求 `phone_pickup` 与 `computer_go` 两段 mp4；DOM 出现 2 个 `video.house-prefetch`，`data-house-prefetch=ready:2` |
| **sprite 音效** | 临时导入 1297B 主题（1 个 sprite 节点 + `voice.wav`，0 warnings）并激活 | `material.audio` 解析为 `/house-media/themes/sprite-audio-test/voice.wav`；页面出现 `audio.house-sprite-audio`；点声音按钮后音频播放至 `currentTime=0.6 / ended=true`；提示消失；无 console error；测试主题已删除 |
| **角色筛选** | 主题面板 | 10 个筛选 chip（`全部 10` + 9 个住客角色）；点「角色 · 豆豆」→ 卡片 10→1；点「全部」→ 1→10 |
| **新建空白主题** | 点「新建主题」 | `PUT /api/house/themes/default?as=theme_xxx` 成功；新主题 2 节点/1 连线/`wait_1` loop/settings 400；列表 10→11；删除后恢复 10（无残留） |
| **画布缩放 / 平移** | CDP 合成 WheelEvent + PointerEvent | 滚轮 −420 → 缩放 100%→188%（`scale(1.87761)`）；空白拖拽 → `translate(12.2px,-47.3px)`；点 100% → 复位 `scale(1)/translate(0)`；节点数量不变 |
| **深浅色成果截图** | `.tmp/shot.mjs`（1600×1000，captureScreenshot） | `progress/house/house.png`（浅色）、`progress/house/house-dark.png`（midnight）；像素抽检：浅色顶栏 (255,255,255)、深色顶栏 (28,28,26)、深色舞台中心 (114,129,160)、letterbox (7,7,10)；已登记 `progress/README.md` |
| **SSE 重连加固** | 代码审查 + 页面状态 | 3s 定时重连 + `online`/`visibilitychange` 立即唤醒；`data-house-live` 与工具条圆点区分 live/reconnecting；headless 下 EventSource 不立即感知断网，未做故障注入（列为后续） |
| **拖拽导入 zip** | 在主题面板合成 `DragEvent`（DataTransfer 带 `drop-ui-test.zip`） | `dragover` 时面板出现虚线高亮 + 「松开导入 fish-house 主题包 zip」；drop 后列表 10→11、toast「已导入主题「default-2」」、提示消失；无 console error；测试主题已删除 |
| **QA P3-1 cover/contain** | 1600×1000 / 900×1000 打开 `?wallpaper=1`；以及 `?fit=cover` | `data-house-fit=contain`、video `object-fit: contain`（不裁切）；`?fit=cover` 覆盖为 `cover`；普通页工具条「铺满/完整」切换 → `data-house-fit` 与 video object-fit 同步变化并写 localStorage；sprite canvas 同步按 `min/max` 重绘 |
| **QA P3-2 顶栏重叠** | 1600×1000 DOM 量距 | 顶栏 bottom=60、舞台 top=74 → **间距 14px**（原重叠约 10px） |
| **QA P3-3 工具条对比度** | computed style | `.house-tools` opacity **0.85**（hover 1） |
| **QA P3-4 顶栏主题名** | DOM 文案 | chip 显示「当前主题 · 大肥鱼的小屋」（不再显示 id `default`）；固定主题同样显示主题名 |
| **QA P3-5 窄屏安全间距** | 900×1000 显示气泡后量距 | 气泡 bottom 76、工具条 bottom 14 → **间距 30px**（原约 2px）；1600×1000 气泡/工具条可见时间距 10–14px |
| **QA-3DH-06 去模糊/重阴影** | `grep backdrop-filter src/web/styles/house.css` + CDP computed style | **backdrop-filter = 0 处**；顶栏/气泡/工具条/主题面板统一 `background: var(--surface)`（浅色 `rgb(255,255,255)` / midnight `rgb(28,28,26)`）、`blur: none`、`box-shadow: var(--shadow-sm)`；声音提示同 token；深浅截图可读 |
| **顶栏主题名** | DOM 文案 | chip = 「当前主题 · 大肥鱼的小屋」；`?theme=` 固定主题显示对应主题名（不再出现 id `default`） |
| **画布节点素材角标** | 临时 `warn-test` 主题（`wait_1` 引用 `videos/missing-rest.mp4`）→ 打开编辑器 | `GET /themes/warn-test` 返回 `warnings: ["素材不存在（节点 wait_1 的 video）：…"]`；工具条「⚠ 1 素材提示」；`wait_1` 节点显示红角标「1」，`title` 为完整 warning；2 节点、无 console error；测试主题已删除 |
| **复制为新主题** | 点击主题卡复制按钮 | 主题 10→11，生成 `copy_xxx`（名称「大肥鱼的小屋 副本」、7 节点），toast「已复制为…」；删除副本后恢复 10 |
| **QA 复拍** | `.tmp/shot.mjs`（1600×1000） | `progress/house/house.png`、`progress/house/house-dark.png`、`progress/qa/house-3d/qa-house.png`；像素抽检：浅色顶栏 (235,241,237)、深色顶栏 (37,47,39)、深色工具条 (31,33,36)、舞台中心一致；读图 2 张确认实心 surface 与深色可读性 |
| **SSE 断线故障注入 E2E** | CDP `Network.setBlockedURLs(['*api/house/live/stream*'])` 从加载前拦截 8s，随后解除并等待 4.6s | 拦截中：`data-house-live=reconnecting` + 提示「实时状态断开，正在重连…」；重连请求时间点 173/3174/6175/**9176ms**（解除后约 1.1s 连上，≤3s）；恢复后：`live`、node=rest/theme=default/video 播放，提示变「已恢复实时状态」，点 × 后 `NOTICE_DISMISSED=true`、无 console error |
| **编辑器撤销 / 重做** | CDP 合成拖拽 + `KeyboardEvent(Ctrl+Z / Ctrl+Shift+Z)` | 拖拽 wait_1 `left 26%→37.7%`，撤销回 `26%`、重做回 `37.7%`；初始撤销/重做按钮禁用，拖拽后撤销可用；一次拖拽只产生 1 步；输入框聚焦时不拦截原生撤销 |
| **保存清空撤销栈** | 编辑临时主题后点「保存」 | `PUT` 成功后撤销/重做按钮都回到 disabled，footer「画布已保存」；临时主题已删除 |
| **素材库管理** | 临时主题（2 个 library 条目 + 节点引用） | 左列显示 2 条（名称/video/「1 节点引用」）；添加 URL 素材 2→3（名称「URL测试素材」）；添加桌宠素材 3→4（sprite「蓝毛小女仆 · 点击回应-傲娇生气」）；删除被引用素材被阻止并提示「素材「测试视频A」被节点 循环等待（wait_1） 引用…」；替换 m_test2 后提示「已替换素材「测试视频B」」且引用保持 |
| **主题 warnings 筛选** | 主题面板「只看素材问题」 | 创建含缺失视频的临时主题后：卡片 11→**1**（仅 warn-ui），封面角标 `⚠ 1`（title=素材不存在…），按钮文案「只看素材问题（1）」，关闭筛选恢复 11；临时主题已删除 |
| **本轮截图** | `.tmp/shot.mjs` | `progress/house/house.png`（正常页，无自愈提示）、`progress/house/house-editor.png`（编辑器：左素材库 7 条 / 撤销重做禁用 / 画布 7 节点 9 连线 / 缩放控件）；读图 2 张确认布局无遮挡 |
| **warnings 角标定位** | 临时主题（wait_1 缺视频），点节点角标 / 工具条素材提示 | 选中 `wait_1`、右侧表单显示该节点（`wait_1`）、表单 flash 高亮、画布平移使节点中心与视口中心偏移 **(0,0)**；工具条「⚠ 1 素材提示」同逻辑 |
| **未保存关闭提醒** | 拖拽节点（dirty）后点 × | 弹出第二层 Modal「有未保存的修改」；「继续编辑」→ 回到编辑器；再次关闭 →「放弃修改」→ 两层 Modal 全部关闭；干净状态关闭不弹确认 |
| **本地文件上传（编辑期）** | 文件模式选择 PNG（DataTransfer 模拟） | 素材库 3→4，最后一条「local-preview.png · sprite · 未引用 · 本地预览」；点保存被拦截并提示「有 1 个「本地预览」素材尚未上传…」；删除后恢复 3 条、blob 释放；同步走 `URL.revokeObjectURL` |
| **重连补拉差异** | 拦截流 8s，期间 `POST /live/bubble` 制造 seq 变化 | 恢复后提示 `synced`「已恢复并同步最新状态」，气泡更新为断线期间新文案并显示；SSE 尝试 145/3146/6146/9147ms，恢复 ≤3s |
| **本轮截图（定位/上传）** | `.tmp/shot.mjs`（`?theme=ui-test2` + 点角标 + 本地文件模式） | `progress/house/house-editor.png`：节点 wait_1 选中居中（红框 + 警告角标 1）、左侧本地文件上传按钮与说明、右侧节点表单；读图 1 张确认；临时主题已删除 |
| **真实素材上传** | 临时后端实例 57302（`STARNEST_ROOT=.tmp/house-test-root`）+ CDP 文件选择 PNG | `POST /api/house/themes/default-copy/assets` 成功：素材库 7→8，条目「e2e-upload · sprite · 未引用 · 未使用」；后端 warnings/infos 刷新；无 console error；临时实例已停止、临时数据已清理 |
| **删除素材 409 冲突** | 删除被节点引用的 `m_7953da58` | 弹出「素材「休息循环」正被使用」：行「休息 rest + 跳转选中」、视频键 `rest`；点跳转后 `selected=rest`、冲突弹窗关闭；素材未被删除 |
| **未使用角标（infos）** | 上传后读取 `infos: ["素材库条目未被节点使用：e2e-upload（m_…）"]` | 素材条目显示「未使用」角标 + 右侧提示面板列出 infos；删除后角标消失 |
| **复制为新主题新接口** | 主题面板点复制（临时实例） | 新主题 id 为 `default-copy-copy`（后端命名），toast「已复制为…」；走 `POST duplicate`（旧 PUT 兼容路径仍在，404/405 时回落） |
| **本轮截图（冲突/上传）** | `.tmp/house-e2e.mjs`（临时实例上传 PNG → 删除被引用素材 → 截图） | `progress/house/house-editor.png`：冲突弹窗（引用节点 休息 rest + 跳转选中 + 视频键）叠加在编辑器上，背景左列可见上传后的「未使用」素材；读图 1 张确认 |

清理：测试导入的 `default-2`/`tmp-copy`/`sprite-audio-test`/`theme_mwtd…` 均已删除；激活主题恢复 `default`；settings 恢复 `aurora`；`.tmp/` 探针、截图脚本与测试 zip/源码目录在轮次结束时删除；截图只写 `progress/house/`（`docs/screenshots` 已废弃）。

---

## 8. 已知限制 / 与 fish-house 的差异

1. **sprite 音频是「一次性音效」**：进入节点时播放一遍 `material.audio`（不循环、不做音量淡入淡出），受全局静音开关控制；内置 9 套 sprite 主题引用的桌宠动作目前 `audio` 均为 `null`，需要带音效的精灵图素材包才会触发。
2. **固定主题预览是「静态预览」**：不接收 SSE state、不上报 playing/loop_end、不预取下一节点，因此不会自动沿画布流转；激活该主题后才进入完整运行时。
3. **wallpaper 模式隐藏声音提示**：按「只留舞台+气泡」的要求，OBS 场景不显示可点击控件；需要声音请用 `?sound=1` 或预先写入 localStorage `fish_house_sound=1`（浏览器自动播放策略仍可能静音）。
4. **非循环视频不主动上报结束**：与 fish-house 一致，一次性节点由后端按 node.duration 定时推进（sprite 一次性素材停在末帧，同样由后端计时）。
5. **SSE 断线仅状态点提示**：3s 自动重连 + online/可见性立即重连，断线期间保留最后一帧、不弹错误；故障注入测试尚未自动化（headless 下 EventSource 不会立即报 error）。
6. **编辑器能力边界**：不支持撤销/重做、素材库增删、连线 label 的富文本；画布缩放 0.4×–2.5× 但没有 minimap；保存内置主题会重写该主题文件（后端保留 builtin 标记）。
7. **主题面板/编辑器入口重复**：House 顶栏与右下角工具条都有入口（右下角仅正常模式显示），属于有意的可达性冗余；宿舍页只保留「全屏壁纸」入口 + 内联主题卡。
8. **`state.character`（角色名/头像）暂未上图**：数据已解析，后续可在气泡旁显示住客头像（`character.avatar`）。
9. **预取是「预测式」的**：只按当前节点前 2 条出边预取；若后端这次走向第 3 条出边或直接 goto 到远处节点，仍会冷启动。预取会多占 1–2 段视频的带宽/内存，已限制最多 2 个隐藏 video。
10. **首次切节点的黑帧兜底**：预取命中后基本无空档；预取未命中时仍沿用 fish-house 的「等新层可播放帧再淡入」，不会露黑底但会有最长 4s 的等待超时兜底。
11. **cover/contain 的取舍**：`cover` 在非 16:9 窗口会裁掉边缘（QA 反馈 1600×1000 约 10%、900×1000 约 49%），`contain` 会留黑边；`?wallpaper=1` 默认 contain 以保完整画面，OBS 场景可用 `?fit=cover` 或普通页工具条切换后记忆（localStorage `fish_house_fit`）；壁纸模式按「只留舞台+气泡」不显示切换按钮。
12. **画布缩放与节点拖拽**：缩放 0.4×–2.5×；节点拖拽依赖 board 的 `getBoundingClientRect()` 换算，缩放后仍精确；没有 minimap。
13. **素材 warnings 的节点归属是启发式**：按 warning 文案包含节点 id（优先）或节点名匹配；匹配不到的显示在工具条/提示面板，不会丢。warning 是只读体检结果，刷新编辑器/保存后更新，不会阻止保存。
14. **复制主题只复制主题包数据**：新主题沿用原素材引用（后端 `?as=` 只写 theme.json，不复制视频文件），删除原主题会让副本素材失效；复制会追加「副本」后缀，可再改名。
15. **撤销栈是「编辑会话内」的**：保存/另存后清空，关闭编辑器即丢弃；一次拖拽合并为一步；20 步上限。
16. **素材库支持远程 URL 但不做离线校验**：后端 `warnings` 会跳过 http/data 引用，远程视频离线时播放会失败；`/pet-assets/` 是唯一预置的本地精灵图来源，暂不支持上传新文件（需走主题包导入）。
17. **warnings 筛选按需请求 N 个主题详情**（10 套默认主题约 10 次 GET，打开面板且开启筛选时才发生），主题变化后自动重拉；卡片角标只在筛选开启后出现。
18. **素材上传走主题后端**：`POST /api/house/themes/:id/assets`（图片 ≤20MB/视频 ≤200MB，扩展名+文件头校验，自动追加 library 并写 `assets/`）；上传会把文件持久化到主题目录，故不受「未保存」保护（编辑器上传后同步更新保存快照）；若 57301 尚未升级到带该接口的后端，上传会显示后端 404 文案，等待重启即可。
19. **重连补拉的「已同步」判定基于断线基线**：若断线期间状态变化已由重连 SSE 首帧送达，仍会显示「已恢复并同步最新状态」以告知已对齐，但不会重复播放节点。
20. **复制主题现在会复制素材文件**（`POST duplicate` 复制整个主题目录）；旧后端兼容路径仍只写 theme.json、引用原主题素材，删除原主题会使副本素材失效。

---

## 9. 后续建议

1. 预取增强：命中率统计 + 学习后端选路（最近一次实际走向）动态调整预取目标；空闲时预取备用出边。
2. 编辑器：撤销/重做（命令栈）、素材库管理（从主题包追加/删除素材）、节点右键菜单、画布 minimap、缩放适配窗口。
3. 主题包体验：拖拽 zip 到面板、导入进度条、warnings 详情弹窗、封面缺失时的自动截图。
4. 聊天联动：接 `POST /api/house/live/event {type:'user_message'}` 到 Chat/宿舍聊天发送动作；气泡旁展示 `character.avatar`。
5. SSE 故障注入 E2E：用 CDP `Network.setBlockedURLs` 拦 `live/stream` → 解除 → 断言 3s 内重连并恢复 state（需先让探针脚本支持）。
6. 把 `.tmp/probe.mjs` 中的断言固化成 `scripts/verify-house.mjs`（需 core owner 同意后放到 scripts/）。
7. sprite 音效增强：按动作配置循环/音量包络、音频预加载（避免首次进节点被自动播放策略拦）。

---

## 10. 与后端（house-engine）的边界

- 前端只消费契约里的端点，不直接读 `data/house/**`、不解析 zip；
- 主题 id/节点 id/角色枚举/边校验由后端 `services/house/store.ts` 做权威校验，前端只做即时提示；
- `loop_end` 的推进策略（等衔接点、选边、游走）全部在后端 `services/house/engine.ts`，前端只负责「播到衔接点就上报」；
- 后端重启后 `ensureHouseEngine()` 会恢复激活主题与上次 state，前端刷新即恢复画面（无需额外状态同步）。
