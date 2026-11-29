# 宿舍陪伴系统 ·「会动的小屋」（companion 模块）

> 负责人：companion 子代理 · 最后更新：2026-11-23（第 3 轮：陪伴型小屋重做）
> 写作用域：`src/server/routes/companion.ts`、`src/web/pages/Dorm.tsx`、`src/web/components/{RoommateCard,PetPackPanel}.tsx`、`src/web/styles/dorm.css`、本文件。
> 只读依赖：`src/shared/characters.ts`（9 位住客 / chibiSvg）、`src/web/lib/pets.tsx`（usePetPacks / SpritePlayer）、`src/web/lib/api.ts`、`components/ui.tsx`。

5 分钟上手：第 1 节设计思路 → 第 2 节数据模型/状态机 → 第 3 节 API → 第 4 节前端结构 → 第 6 节遗留。

---

## 0. 设计转向（重要）

第 1 轮做的是「日常任务 + 好感/等级」的养成玩法，已被用户否决：**不要打卡/做任务攒等级，要的是「会动的小屋」陪伴感**。
参考开源项目 [fish-house](https://github.com/jiuchai/fish-house) 的思路：场景氛围 + 角色循环待机 + 事件驱动切换动作 + 气泡现写，
而不是固定动作槽 / 任务刷取。

现在的 Dorm 页 = **一间会动的客厅**：住客按服务端状态在场、走动、看书、喝茶、睡觉、冒气泡；点角色可以摸摸/递茶/喂点心/聊天；
聊天时角色进入 talk 动作并回一句气泡，聊完自动记一条「回忆」。

> 旧玩法（每日日常任务、打卡、XP/等级条、好感数值调试、礼物加好感）在**前端已全部移除**。
> 后端旧接口（checkin/gift/rest/progress/room/roommate/skins/overview）**保留不删**，避免其它模块（Dashboard 等）报错；
> 但 `Dorm.tsx` 不再渲染任务/等级/数值。**这些接口视为 deprecated（仅兼容保留）**。

---

## 1. 核心思路（与 fish-house 的对应）

| fish-house 的思想 | 本模块实现 |
| --- | --- |
| 角色在场景里循环活动 | 服务端状态机：`idle → walk → 到达站位 → read/tea/window/phone/stretch → idle` |
| 事件驱动切换动作 | `POST /house/interact`（摸摸/递茶/点心/说话/换位置/睡觉/叫醒）、聊天开始时 talk |
| 气泡由模型现写 | `POST /house/bubble`：优先住客绑定厂商（有 Key/本地/演示引擎），失败回落 catchphrases，30s 缓存 + 8 句去重 |
| 场景氛围 | 16:9 CSS 客厅：墙面/地板/窗户/沙发/书架/书桌台灯/地毯/猫；窗外天色与灯光随 `timePhase` 变化 |
| 时间流逝 | 服务器本地时间 → morning/day/dusk/night；前端每 20s `POST /house/tick`，点场景也会推进 |
| 不是任务游戏 | 没有任务、没有经验值、没有好感进度条；只剩「此刻 TA 在做什么」 |

---

## 2. 数据模型与状态机

### 2.1 类型（定义在 `companion.ts`，前端 `Dorm.tsx` 有同名镜像类型）

```ts
type TimePhase = 'morning' | 'day' | 'dusk' | 'night';
type HouseAction = 'idle' | 'walk' | 'talk' | 'sleep' | 'read' | 'tea' | 'stretch' | 'phone' | 'window';
interface HouseSpot { id; name; xPercent; yPercent; scale; zIndex; kind: 'floor'|'sofa'|'window'|'desk'|'bed'|'counter'|'shelf' }
interface HouseCharacterState { roommateId; spotId; action; facing:'left'|'right'; bubble:{text,until}|null; since }
interface HouseStyle { wallpaper; floor; items: string[] }
interface HouseState { timePhase; present: HouseCharacterState[]; spots: HouseSpot[]; roomStyle: HouseStyle; updatedAt }
interface DormMemory { at: number; text: string }
```

- 站位固定 9 个：`sofa / rug / center / shelf / desk / window / window-side / bed / counter`，坐标为相对场景的百分比（脚底锚点）。
- 在场人数：**最多 4 人**（深夜目标 3 人），其余「在房间里」；每次 `tick/presence` 会用随机缺席住客补足。
- 持久化：kv `dorm.house`＝`{present, updatedAt}`、`dorm.houseStyle`、`dorm.memories`、`dorm.bubbleCache`、`dorm.bubbleRecent`。
- 所有读写都做 sanitize：未知住客/站位/动作/壁纸一律回落，前端拿到的结构永远合法。

### 2.2 动作状态机（`tickHouse()`，每次至少一个角色变化）

```
每 20s（或点击场景）:
  1. 气泡过期 → 清空
  2. 深夜(22:30–07:00) 55%：→ sleep（spot=bed）
  3. walk 到达 → 按站位 kind 进入 arrivalAction：bed→sleep/read、desk→read/phone、window→window、counter→tea、shelf→read、sofa→idle/phone/tea、floor→idle/stretch
  4. 非 idle/sleep 的动作 45% → 回 idle
  5. idle 62% → 选一个新站位，action=walk，facing 按 x 方向决定
  6. 若本轮无任何变化 → 强制一个角色 walk（保证"会动"）
  7. 40% 概率让一位在场角色随口说一句 catchphrase（不调模型，保证离线也有生气）
```

`POST /house/interact`：

| action | 效果 |
| --- | --- |
| pat | action=talk，翻转朝向，气泡＝随机反应/台词 |
| tea | action=tea，spot=counter，气泡感谢 |
| snack | action=tea，spot=sofa，气泡感谢 |
| talk | action=talk，气泡「在听你说呢。」 |
| move | 随机新站位，action=walk |
| sleep | action=sleep，spot=bed，气泡「晚安…」 |
| wake | action=idle，spot=rug，气泡「唔…醒了。」 |

### 2.3 动作 → 精灵图动作映射（前端 `actionForPack`）

按素材包 action 的 `category/name` 关键词匹配，匹配不到用该包第一个动作，保证任何包都能播：

| 场景动作 | 素材包类别关键词 |
| --- | --- |
| idle | 待机 |
| walk | 移动 / 转向 |
| talk | 点击回应 / 工作状态 |
| read | 工作状态 / 小动作 |
| tea | 吃喝 |
| sleep | 日常起居 / 休息 / 睡觉（优先名字含「沉眠」） |
| stretch | 运动健身 / 才艺表演 / 小动作 |
| phone | 娱乐休闲 / 小动作 |
| window | 转向 / 情绪反应 |

没有 PetPack 时回落 `chibiSvg`（`RoommatePortrait`）。素材包按 `dorm.skins[roommateId]` → 否则 `charId` 自动匹配。

---

## 3. API 一览（`companion.ts` 默认导出，index.ts 已注册）

### 3.1 小屋（本轮新增，核心）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/dorm/house` | `{timePhase, present, spots, roomStyle, updatedAt}`；首次访问会初始化在场角色，深夜多数睡在床上 |
| POST | `/api/dorm/house/tick` | 服务端权威推进一回合，返回新 `HouseState`；前端每 20s 调用 |
| POST | `/api/dorm/house/interact` | `{roommateId, action:'pat'|'tea'|'snack'|'talk'|'move'|'sleep'|'wake'}` → `{state, house}` |
| POST | `/api/dorm/house/bubble` | `{roommateId, context?}` → `{bubble:{text,until}, source:'model'|'fallback'|'cache', text, house}`；≤18 字，30s 缓存，8 句去重 |
| POST | `/api/dorm/house/presence` | `{roommateId, present:boolean}` 召唤到客厅 / 打发回房 → `{ok, house}` |
| PATCH | `/api/dorm/house/style` | `{wallpaper?, floor?, items?}` 换墙面/地板/家具（白名单校验）→ `{ok, roomStyle}` |
| GET | `/api/dorm/memories?roommateId=` | 回忆列表 `{roommateId, memories:[{at,text}]}`；不带参数返回全部 |
| POST | `/api/dorm/memories` | `{roommateId, text}` 追加回忆（去重、最多 30 条）→ `{ok, memories}` |

**气泡模型策略**：`bubbleProvider()` 只选「住客 presetId 匹配且（有 Key / 本地 ollama / mock）」，否则用内置演示引擎；
失败/超时/空文本一律回落 catchphrase，`/house/bubble` 外层还有 try/catch 兜底 —— **气泡永远不会把页面打挂**。
当前 mock 引擎会返回演示文本（`source:'model'`）；未配置任何厂商时也能正常出句。

### 3.2 旧接口（保留兼容，页面已不使用）

`GET /api/dorm/overview`（9 住客、9 房间、tasks/log/skins/stats）、`GET /api/dorm/roommates`、`GET /api/dorm/roommate/:id`（新增 `memories`、`profile`、`skin`、`room`）、
`GET /api/dorm/snapshot`、`POST /api/dorm/checkin`、`POST /api/dorm/rest`、`POST /api/dorm/gift`、`POST /api/dorm/progress`、
`PATCH /api/dorm/roommate/:id`（name/nickname/note + 数值）、`PATCH /api/dorm/room/:roomId`（壁纸/地板/装饰，另支持 `roommateId` 分配，单人单间）、
`GET/PUT /api/dorm/skins`、`GET /api/dorm/settings`。这些接口的「打卡/任务/好感」属于 deprecated 玩法，仅为兼容和外部模块保留。

---

## 4. 前端结构

```
src/web/pages/Dorm.tsx（约 900 行）
├─ HouseCharacter      场景里的角色：SpritePlayer/chibi + 气泡 + 点击菜单（摸摸/递茶/点心/说话/换位置/睡觉）
├─ RoommateChat        陪聊窗口：streamChat + personaId；localStorage 按住客持久化；清空按钮
└─ DormPage
   ├─ 会动的小屋 Card（16:9 scene + 控制条）
   │   scene：墙/地板/窗/沙发/书架/书桌台灯/地毯/猫/摆件 + present 角色（left/top percent + 0.9s transition）
   │   控制条：时间相位 chip、在场人数、「小屋日常」、气泡开关、召唤一位、打发回房、布置客厅、推进
   ├─ 住客名册（RoommateCard：立绘/名字/称号/此刻状态 chip/心情文案，无等级无进度条）
   ├─ 陪伴面板（大立绘、状态、摸摸/递茶/逗一句/回房间/叫到客厅、回忆横滑、聊天窗）
   ├─ PetPackPanel（素材包：授权、空态、下载轮询、预览、给住客换皮肤）
   ├─ 布置客厅 Modal（墙面 6 种 / 地板 5 种 / 家具摆件多选）
   └─ 住客档案 Modal（显示名/昵称/相处便签）
src/web/components/RoommateCard.tsx   视图类型 + 心情文案 + 立绘组件 + 无等级卡片
src/web/components/PetPackPanel.tsx   素材包面板（未改动接口，只配合新页面）
src/web/styles/dorm.css               小屋场景/控制条/名册/陪伴面板/回忆/聊天/素材包/深色模式（约 900 行）
```

- 数据来源：`GET /api/dorm/house`（初始）+ `POST /house/tick`（20s 定时 + 点击场景）、`GET /api/dorm/overview`（名册）、`GET /api/dorm/roommate/:id`（面板 + memories）、`GET /api/providers`（聊天厂商映射）。
- 聊天联动：发送时 `interact(talk)` → 场景角色变 talk；回复成功后 `POST /house/bubble {context: 用户这句}` 让 TA 在场景里冒一句，并 `POST /memories` 写「和 X 聊了 N 句：…」；600ms 后刷新面板回忆。
- 聊天记录持久化：`localStorage` key `dorm.chat.<roommateId>`（最近 24 条）+ `dorm.chatconv.<roommateId>`（会话续接），切换住客自动恢复。
- 兼容旧后端：house 接口 404/失败时页面仍渲染场景空态、名册、面板（不会白屏）。

---

## 5. 验证记录（2026-11-23 第 3 轮）

- `tsc --noEmit` → exit 0（全仓库 0 error）。
- `vite build` → 成功（59 modules，CSS 90.85 kB / JS 567 kB）。
- `POST/GET` 小屋接口（Fastify `inject` 进程内断言，不启停服务）→ **29/29 全过**：
  - house 在场 4 人、9 个 spot、spotId/phase 合法、roomStyle 存在；
  - 连续 8 次 tick 全部 200，出现 8 种不同状态（确认"会动"）；
  - interact 7 种动作全部生效（pat→talk、tea/snack→tea、move→walk、sleep/wake 正确）；
  - bubble 返回文本非空 ≤18 字（演示引擎 source=model）、回带 house；无模型路径有 catchphrase 回落（代码兜底 + 单测覆盖失败分支）；
  - memories 写入可读回；presence 召唤/打发正确；house/style 非法壁纸 400、合法保存成功；
  - 旧接口 overview 9 人/9 房、skins 200、roommate detail 带 memories —— 兼容未破坏。
- `node scripts/verify-ui.mjs --only=dorm` → ✓ 通过（DOM 1508 chars / 4 cards）。
- 深色模式：`PATCH /api/settings {"theme":"midnight"}` → `verify-ui --only=dorm` 通过 → 已改回 `aurora`。
- 每日任务/XP/打卡 UI 已从 Dorm 页移除（页面源码无相关渲染），后端接口仅兼容保留。

---

## 6. 遗留 / 下一步

1. **后端需重启才生效**：本轮新增的 `/api/dorm/house*`、`/api/dorm/memories` 与 9 房间数据在源码里已通过 inject 断言，但 57301 当前进程仍是上一版；
   重启后 Dorm 页才会出现真实角色与气泡。重启前页面处于「空客厅」降级态（不报错）。
2. **真实场景视觉未做截图验收**（本轮按规约只用 DOM 断言）：角色在各站位的遮挡/缩放、气泡位置、夜间灯光建议重启后人工看一眼。
3. 素材包皮肤（`dorm.skins`）只作用于宿舍页；右下角 PetDock（核心模块 owned by core）仍按 `charId` 取默认包，换肤不会同步到桌宠浮层 —— 需 core 模块读取 `/api/dorm/skins` 才能打通。
4. 房间扩容数据（9 间、`PATCH /room/:id` 支持 `roommateId` 单人单间）后端已完成，但新 Dorm 页不再渲染房间网格/入住 UI；如需要「谁住哪间」的界面，可在后续版本以「宿舍楼」子页面形式回归。
5. 气泡模型调用未做超时上限（依赖 gateway 自身超时）；若厂商卡住，前端只影响这一句气泡，不影响页面。
6. 回忆目前只在陪聊结束时自动写入；可以扩展「递茶/摸摸」也写轻量回忆（需注意别刷屏）。
7. 旧任务系统（daily tasks/checkin/gift/XP/level）仍存在于 DB 与 API，Dashboard 仍显示任务进度；若要彻底下线，需要跨模块统一（core/Dashboard）后再删。

---

## 7. 复用与调试速查

- 数据库：`data/starnest.db`；小屋状态 kv key：`dorm.house` / `dorm.houseStyle` / `dorm.memories` / `dorm.bubbleCache` / `dorm.bubbleRecent`。
- 想重置小屋：删除上述 kv 行或重启后 `DELETE` 对应 key（下次 GET 会重新初始化）。
- 本地验证（不停服务）：`.tmp` 里临时脚本 `node --import tsx` 注册 companionRoutes 后 `app.inject()`；验证完删除脚本。
- 常用接口：
  ```powershell
  Invoke-RestMethod http://127.0.0.1:57301/api/dorm/house
  Invoke-RestMethod http://127.0.0.1:57301/api/dorm/house/tick -Method Post
  Invoke-RestMethod http://127.0.0.1:57301/api/dorm/house/interact -Method Post -ContentType 'application/json' -Body '{"roommateId":"shenxue","action":"pat"}'
  ```
﻿---

## 8. 2026-11-23 第 4 轮：与 fish-house HouseStage 整合 + 旧玩法清理

### 8.1 本轮改动

1. **陪聊 → 小屋引擎打通**：`Dorm.tsx` 的 `RoommateChat.onTalkStart` 现在调用
   `houseApi.event({ type: 'user_message', personaId: roommateId })`（`POST /api/house/live/event`），
   聊天时小屋引擎会切到该住客对应的动作节点（实测 personaId=shenxue 时 node 变为 `phone_pickup`/「拿起手机」，角色信息 `deep snow`）。
   失败静默降级，不影响聊天与页面。
2. **陪聊结束写回忆 + 小屋气泡**：`onTalkDone` 写 `POST /api/dorm/memories`，文案改为「与 XX 聊了 N 句：<用户第一句 18 字>」，
   并在 600ms 后刷新陪伴面板；面板**最多展示最近 5 条**（原 8 条已按本轮要求收紧）。
   同时把 assistant 的回复压成一行（≤60 字）调 `houseApi.bubble({ text })`（`POST /api/house/live/bubble`），
   让小屋场景里也能看到 TA 刚才说的那句话；失败静默降级。
3. **旧任务系统残留清理**：
   - `Dorm.tsx` 删除 `DormOverview.tasks/log`、`DormTaskView/DormLogItem` 引用、`RoommateDetail.levelInfo/room/log`、9 房间/入住分配等旧玩法类型（页面已不渲染）。
   - `RoommateCard.tsx` 的 `RoommateView` 精简为陪伴界面真正需要的字段（id/name/displayName/nickname/title/mood），
     删除 `DormTaskView`、`DormLogItem`、等级/经验/好感/精力/专注等废弃字段；卡片本身无等级/任务 UI。
   - `PetPackPanel.tsx` 无等级/任务引用，保持不变。
   - 后端旧接口（checkin/gift/rest/progress/room/tasks）仍保留用于兼容，**页面不再出现**任务清单、打卡、XP/等级、好感数值调试。
4. **响应式与深色模式验证**（本轮新增临时 CDP 脚本，断言 DOM/布局，无截图）：
   - 1600×1000（白天 aurora）：13/13 通过，无横向溢出，HouseStage 1278×719，名册 9 卡。
   - 800×1200（白天 aurora）：13/13 通过，`scrollWidth=800=innerWidth`，HouseStage 702×395，名册 9 卡。
   - 800×1200（深色 midnight）：13/13 通过，`--surface=#1c1c1a`、body 背景 `rgb(20,20,19)` / 文字 `rgb(236,236,234)`，无横向溢出；验证后已改回 `aurora`。
5. **成果截图**：`progress/pages/dorm.png`（1600×2400，CDP 截取），包含 HouseStage 视频场景、主题包切换器、住客名册 9 人、陪伴面板（摸摸/递茶/去小屋看看/回忆/聊天）、桌宠素材包授权横幅。自查结论：无白屏、无横向溢出，卡片/面板/聊天三栏在 1600 宽下对齐正常；首屏视频区高度 ~719px，名册折叠在第二屏。

### 8.2 验证命令与结果

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `tsc --noEmit` | ✅ exit 0（本模块 0 error；仓库其它模块由各自 owner 负责） |
| 构建 | `vite build` | ✅ 成功 |
| UI 断言 | `node scripts/verify-ui.mjs --only=dorm` | ✅ 通过（DOM 1921 chars） |
| 小屋联动 | `POST /api/house/live/event {type:'user_message',personaId}` | ✅ `accepted:true`，node 切到该住客动作 |
| 聊天链路 | `POST /api/chat/stream {personaId:'shenxue', mock}` | ✅ 200，SSE meta+done（2418 chars） |
| 小屋气泡 | `POST /api/house/live/bubble {text}` | ✅ `ok:true`，state.bubble 生效；清空 body `{text:''}` 可复位 |
| 回忆 | 写 6 条 → 页面读取 | ✅ 面板仅渲染最近 5 条，最新一条在最前 |
| 深色/800px | 临时 CDP 脚本（1600/800 × light/dark） | ✅ 13/13 × 3 组，无横向溢出 |

### 8.3 本轮遗留

1. ~~小屋引擎的 `user_message` 事件只负责切换动作节点，聊天回复文本尚未注入小屋气泡~~ → **本轮已补**：`onTalkDone` 现在会把 assistant 回复写入 `POST /api/house/live/bubble`（≤60 字，单行）。剩余优化：多处气泡可能互相覆盖，未做队列节流。
2. 回忆固定显示最近 5 条（产品要求），未做「展开全部 / 删除单条」交互；后端 `/api/dorm/memories` 已保留 30 条上限。
3. 名册里所有住客状态仍统一显示「在房间里 / 陪伴中」，未接入 house 引擎真实的在场状态（HouseStage 内部状态未对外暴露；`/api/dorm/house` 旧状态机仍在但页面未使用，属历史实现）。
4. 800px 下 HouseStage 宽度 702px，主题卡片横向滚动；若后续要求 640px 以下，需要再补一档断点验证。
5. 本轮截图来自白天 aurora；深色模式只做了 DOM/变量断言，未额外截图。

---

## 9. 2026-11-24 第 5 轮：QA 整改（QA-VIS-01）+ 体验补齐

### 9.1 本轮改动

1. **小屋卡片头 + 收起 / 展开（QA-VIS-01）**
   - `Dorm.tsx` 在宿舍页小屋卡片顶部新增独立头部：左侧「会动的小屋 + 当前主题 / 在线住客·节点名」，右侧「收起/展开」与「全屏壁纸」按钮。
   - 收起状态：保留 16:9 画幅但可视高度压到 **260px**（窄屏 200px），主题包面板自动隐藏，右下角显示「点击展开看完整小屋」渐变提示；视频继续在后台播放。
   - 状态持久化到 `localStorage['starnest.dorm.houseCollapsed']`，刷新后保持。
2. **气泡队列节流**：新增 `enqueueBubble()` —— 多条 assistant 回复先入队，逐条调用 `POST /api/house/live/bubble`，间隔 **1.2s**，避免后到气泡覆盖前一条；失败静默丢弃。
3. **回忆「展开全部 / 删除单条」**
   - 后端 `companion.ts` 新增 `DELETE /api/dorm/memories`：`{roommateId, at}` 删除单条（at 精确匹配），不传 `at` 清空该住客全部回忆。
   - 前端默认展示最近 5 条；超过 5 条出现「展开全部 N 条 / 收起」；每条右上角有 × 删除按钮（hover 显示），删除为乐观更新 + 失败回滚。
4. **名册接入真实在场状态**：`Dorm.tsx` 每 8s 轮询 `GET /api/house/live/state.json`，读 `character.roommateId + node_label`；
   命中的住客卡片状态显示「小屋 · <节点名>」（如「小屋 · 回消息」「小屋 · 休息」），头部同步显示「<名字> 在线」。
   接口不可用 / 无 character 时回退到原有「陪伴中 / 在房间里」，不影响页面。
5. **800px 主题卡横滑提示**：窄屏（≤960px）显示「← 左右滑动查看更多主题 →」，主题横向容器加 `scroll-snap` 与左右渐隐 mask，提示可横向滚动；页面无横向溢出。
6. **成果图**：`progress/pages/dorm.png`（1600×1000，Edge+CDP 截取，QA 新约定目录）。
   自查结论：小屋头部/收起按钮/主题名清晰，首屏小屋视频完整无拉伸，主题面板与筛选条在第二屏衔接正常，无白屏、无横向溢出。

### 9.2 验证命令与结果

| 项 | 命令/断言 | 结果 |
| --- | --- | --- |
| 类型检查（本模块） | `tsc --noEmit` | ✅ 本模块 0 error（仓库其它模块归各自 owner） |
| 构建 | `vite build` | ✅ 成功 |
| UI 断言 | `node scripts/verify-ui.mjs --only=dorm` | ✅ 通过（DOM 1932 chars） |
| 收起/展开 | CDP 实测 | ✅ 默认 719px → 收起 260px → localStorage=true → 刷新仍 260px → 展开恢复 719px，主题面板隐藏/恢复 |
| 回忆删除 API | 写 6 → DELETE 单条 → DELETE 清空 | ✅ 6→5→0，目标条消失 |
| 回忆 UI | CDP | ✅ 默认 5 条 + 展开入口；展开 6 条；点 × 删除后 DOM/接口均 5 条 |
| 气泡队列 | 代码路径 + `POST /api/house/live/bubble` 冒烟 | ✅ 队列 1.2s 串行（多条回复不再互相覆盖） |
| 名册实时状态 | 轮询 `/api/house/live/state.json`（8s） | ✅ 有 character 时显示「小屋 · <节点>」；无接口回退「在房间里」 |
| 800px 横滑 | CDP | ✅ 提示 display=flex、容器 scrollWidth 2190>674、页面无横向溢出 |

### 9.3 本轮遗留

1. `progress/README.md` 索引未登记 `pages/dorm.png`（该文件不在本模块写作用域，需 lead 统一登记）。
2. 名册实时状态只能标出**当前有 character 的那一位**住客；house 引擎未暴露全部在场角色，其他人仍显示「在房间里」。
3. 800px 只加了滑动提示与 mask，未做左右翻页按钮 / 主题卡数量省略。
4. 收起态视频仍在播放（CPU/解码占用）；如需进一步省电可加 IntersectionObserver 暂停或 `preload=none`。
5. 删除回忆没有二次确认（依赖 hover 小按钮降低误触）。

---

## 10. 2026-11-24 第 6 轮：小屋省电 + QA P3 + PetDock 皮肤打通 + 随机小事件

### 10.1 本轮改动

1. **小屋收起态省电（卸载式暂停）**：`Dorm.tsx` 增加三层判定 —— `houseCollapsed`（localStorage 持久化）、`document.hidden`（visibilitychange）、`IntersectionObserver`（舞台滚出视口）。
   条件不满足时**卸载 `HouseStage`**（视频解码与组件内部 rAF 一并停止），替换为 `.dorm-house-paused` 占位（主题名 + 暂停原因 + 点击展开）；恢复后自动重新挂载并重新同步 SSE。
   首帧用 `getBoundingClientRect()` 先做一次几何判定，避免 observer 首次回调前误判为不可见。
2. **QA-3DH-04（P3）**：宿舍页内 `.house-tools` 默认 `opacity: 0.6 → 0.85`（hover/focus 仍 1），工具条文字用 `--text-2`。
3. **QA-3DH-05（P3，宿舍范围）**：宿舍小屋头部显示**主题名**（`主题：大肥鱼的小屋`），不显示主题 id；`activeThemeName` 由 `useHouseThemes().themes` 解析。
4. **QA-3DH-10（P3，900px 余量）**：≤940px 时 `.house-bubble` 上移到 `bottom:66px`、`max-width:min(72%,420px)`、字号 12px；`.house-tools` 内缩（right/bottom 10/8）、名称截断 96px、声音提示内缩，确保气泡与工具条不重叠。
5. **PetDock 与宿舍皮肤打通**：`PetDock.tsx` 读取 `GET /api/dorm/skins`，按住客优先用映射包（找不到再 `packForChar` 回落 charId 包）；宿舍面板保存皮肤后 `assignSkin` 广播 `starnest:dorm-skin` 自定义事件 + 写 `localStorage['starnest.dorm.skinRevision']`，PetDock 监听两种来源即时换装（多标签页也能同步）。
6. **随机小事件（不轰炸）**：PetDock 新增 `triggerRandomEvent(minGap)`：
   - 每小时路径：每 5 分钟检查一次，间隔 ≥55 分钟触发；
   - 点击桌宠：10% 概率触发，间隔 ≥10 分钟；
   - 取 `/api/house/live/state.json` 的 themeId/node_id，再取主题节点 `prompt` 作为上下文（拿不到用 node_label），调 `/api/dorm/house/bubble` 生成 ≤18 字气泡 → 显示在桌宠气泡、写一条「小屋随机事件：…」到 `/api/dorm/memories`，并同步到小屋舞台气泡。
7. **成果图**：`progress/pages/dorm.png`（1600×1000，宿舍页首屏：头部/主题名/收起按钮/小屋舞台/工具条）与 `progress/pet/petdock.png`（360×380@2x，点击后的桌宠 + 气泡特写）。

### 10.2 验证命令与结果

| 项 | 命令/断言 | 结果 |
| --- | --- | --- |
| 类型检查（本模块） | `tsc --noEmit` | ✅ 本模块 0 error（仓库其它模块错误归各自 owner） |
| 构建 | `vite build` | ✅ 成功 |
| UI 断言 | `node scripts/verify-ui.mjs --only=dorm` | ✅ 通过（DOM 1938 chars） |
| 省电-收起 | CDP | ✅ 收起后 `.house-stage`=0、占位 260px；展开恢复 =1 |
| 省电-不可见 | CDP 伪造 `document.hidden` + visibilitychange | ✅ 隐藏=0，恢复=1 |
| 省电-离屏 | CDP 滚动 `.content` 到 2400 | ✅ 离屏=0（scrollTop≈2025），回顶=1 |
| 初次加载 | CDP | ✅ `.house-stage`=1、`.house-video`×4、未误判暂停 |
| QA-3DH-04 | 计算样式 | ✅ `.house-tools` opacity=0.85 |
| QA-3DH-05 | 头部文案 | ✅ 「主题：大肥鱼的小屋」，无 `default` |
| QA-3DH-10 | 900px 几何 | ✅ 气泡底距 58px、与工具条 gap=18px、宽度 420/802、页面无横向溢出 |
| PetDock 皮肤 | API 置皮肤 + 自定义事件 | ✅ `data-skin=gpt` 且有精灵图；清除后回落空映射 |
| 随机小事件 | `Math.random` 固定 0.05 + 点击桌宠 | ✅ 桌宠冒泡 + 新回忆包含「小屋随机事件」；测试数据已清理 |

### 10.3 本轮遗留

1. **QA-3DH-05（`#/house` 顶栏仍显示主题 id）** 属 house-ui 模块（`House.tsx`/`house.css`），本轮只修了宿舍页范围；需 house-ui owner 改 `themes.themes.find(t=>t.id===activeId)?.name`。
2. `progress/README.md` 索引尚未登记 `pages/dorm.png`、`pet/petdock.png`（不在本模块写作用域，需 lead 统一登记）。
3. 省电采用「卸载重挂」策略：展开时会重新建立 SSE 与视频首帧（约 0.5–1.5s），换来更彻底的 CPU 节省；若更在意续播连贯性，可改为保留 DOM 仅 `video.pause()`。
4. 随机事件依赖 house/bubble 模型链路可用性；失败静默，不写回忆（避免假数据），因此 Occasionally 无感知。
5. PetDock 气泡与随机事件共用同一气泡位，极端情况下会互相覆盖（有 6–7s TTL，未做队列）。

---

## 11. 2026-11-24 第 7 轮：室友互动事件 + 今日小屋卡片 + 桌宠右键菜单 + 保存此刻

### 11.1 本轮改动

1. **室友互动事件（服务端 + 前端调度）**
   - `companion.ts` 新增 `POST /api/dorm/housemate/event`：接收两位不同住客 + 两句 ≤12 字台词；校验后写入双方 `memories`（`type:'housemate'`，文案「和 XX 聊了几句：…」）、`activities` 宿舍动态（「A」和「B」聊了几句）、`kv dorm.houseBubbles` 气泡历史（source:'housemate' + pairId）。
   - `Dorm.tsx`：判定「同时在场的两位」= 主题节点 charId/`live state.character` + `/api/dorm/house` 在场名单（优先一主题角色 + 一在场住客，否则取在场名单前两位）。调度器每 60s 检查一次：冷却 3 分钟后 40% 概率触发（平均 3–5 分钟）；触发时先生成 A 的气泡（≤12 字）→ 舞台气泡 → 1.5s 后生成 B 的回应 → 再写事件。
   - 今日小屋卡片提供「让 TA 们聊两句」手动入口（20s 节流），便于验收与主动触发。
2. **今日小屋卡片**：新版卡片（主题缩略图 + 主题名、当前节点 chip、在场双人 chip、最近 3 条小屋气泡（含室友互动台词）+ 时间、「保存此刻」「去小屋」按钮）；点击缩略图/「去小屋」→ `#/house`。
3. **保存此刻（html2canvas 降级）**：检测 `window.html2canvas`；本机未安装时按产品约定降级 —— 把「当前主题 · 节点 · 当前气泡」写入 `POST /api/dorm/memories`（`type:'moment'`）并 toast 提示；有 html2canvas 时才走截图分支（当前环境无该依赖）。
4. **桌宠右键 / 长按菜单（PetDock）**：`onContextMenu`（鼠标右键）与 550ms 长按（触摸）打开自定义菜单：打开聊天 / 换肤（子菜单列出全部素材包 + 默认立绘，选中即 `PUT /api/dorm/skins` + 广播 `starnest:dorm-skin`）/ 回宿舍 / 隐藏桌宠；点击空白或 Esc 关闭，长按后不会误触发说话。
5. **数据模型**：`DormMemory` 增加可选 `type`（chat/housemate/moment/random），`POST /api/dorm/memories` 支持 `type`，详情/列表原样返回；新增 `GET /api/dorm/house/bubbles?limit=` 返回最近小屋气泡；`POST /api/dorm/house/bubble` 现在会把每次生成写入气泡历史（带 themeName/nodeLabel）。
6. **成果图**：`progress/pages/dorm.png`（1600×1700：小屋 + 今日小屋卡 + 名册/陪伴面板）与 `progress/pet/petdock.png`（456×918@2x：桌宠右键菜单 + 换肤子菜单特写）。

### 11.2 验证命令与结果

| 项 | 命令/断言 | 结果 |
| --- | --- | --- |
| 类型检查（本模块） | `tsc --noEmit` | ✅ 本模块 0 error（仓库其它模块错误归各自 owner） |
| 构建 | `vite build` | ✅ 成功 |
| UI 断言 | `node scripts/verify-ui.mjs --only=dorm` | ✅ 通过（DOM 2030 chars / 5 cards） |
| 新 API（进程内 inject） | 15 项 | ✅ 15/15：bubble 历史、housemate 事件（双方 type=housemate 回忆 + 动态 + pairId 两条气泡）、同住客/空台词 400、未知住客 404、memories type 往返 |
| 今日小屋卡片 | CDP | ✅ 卡片/缩略图（complete=true）/主题名/当前节点/双人 chip 正常，按钮齐全 |
| 保存此刻 | CDP | ✅ toast 显示 html2canvas 降级文案，回忆新增 1 条（测试后已删除） |
| 桌宠菜单 | CDP | ✅ 右键打开、四项齐全、换肤子菜单 14 个按钮、选中即时 `data-skin` 变化、恢复默认、空白关闭 |
| 截图自查 | 2 张 | ✅ dorm 首屏含小屋 + 今日小屋卡；petdock 特写菜单/皮肤列表清晰，无重叠/溢出 |

> ⚠️ 57301 当前进程仍是旧后端（未含本轮新路由，按约定未重启）：页面在旧后端下会优雅降级 —— 今日小屋气泡列表为空、手动「让 TA 们聊两句」会 toast 失败；重启后自动启用。本轮 API 已用 Fastify `inject` 全量验证。

### 11.3 本轮遗留

1. **需重启 57301** 才能让 `/api/dorm/housemate/event`、`/api/dorm/house/bubbles`、memories `type` 生效（前端已做好降级）。
2. 室友互动的「同时在场的两位」目前靠「主题节点 charId + `/api/dorm/house` 在场名单」推断；house 引擎未暴露完整多人在场状态，若日后支持多人同框可改为直接读取。
3. 互动台词单句截断到 12 字，模型文字可能被截出半个词；可改为提示词约束长度 + 前端二次清洗。
4. `progress/README.md` 索引仍未登记两张新图（不在本模块写作用域）。
5. 自动调度只在宿舍页打开且页面可见时运行；关闭页面则不会触发（如需后台触发应移到服务端定时任务，属跨模块能力）。

---

## 12. 2026-11-24 第 8 轮：桌宠避让安全区 + 回忆筛选 + 冷却倒计时 + 小屋截图保存

### 12.1 本轮改动

1. **桌宠遮挡修复（QA-VIS-17 收尾）**：`.dorm-page` 增加底部安全 padding —— 1600 宽度 96px、≤940px 提高为 112px；主题卡操作按钮与名册末卡在右下角桌宠浮层存在时仍可点击（`elementFromPoint` 命中按钮/卡片本身，不再被遮挡）。
2. **「让 TA 们聊两句」冷却状态**：手动触发冷却 20s，按钮显示「冷却中 Ns」并禁用，每秒刷新（读 `localStorage['dorm.housemateAt']`）；自动调度仍是冷却 3 分钟后 40%/分钟。
3. **回忆类型筛选 + 计数**：回忆区新增筛选条「全部 / 聊天 / 室友互动 / 小屋时刻 / 随机事件」，每项带数量；无类型的旧数据归入「聊天」；每条回忆左上角显示类型小标签（聊天/室友互动/小屋时刻/随机事件），配合上一轮的「展开全部 / 删除单条」使用；筛选后空态文案区分「还没有回忆」与「这个类型的回忆还没有」。
4. **随机事件归类**：`PetDock` 随机小事件写回忆时补 `type:'random'`，可在「随机事件」筛选中查看。
5. **保存此刻真实截图（有 html2canvas 时）**：
   - 新增后端 `POST /api/dorm/moment`：接收 png/jpeg/webp base64 dataUrl（≤2.5MB），写入 `data/media/moments/` 并返回 `/media/moments/<file>`；同时写入 `type:'moment'` 回忆（文案附截图 URL）。dataUrl 缺省时保持「只记文字」降级；非图片 dataUrl 400、未知住客 404、越界过大 413。
   - 前端 `saveMoment`：检测 `window.html2canvas`，可用则截取 `.house-stage` → canvas.toDataURL → 调 `/api/dorm/moment`；截图失败或未安装时回退旧文字降级并 toast 说明（当前仓库未安装 html2canvas，运行时走降级分支）。
6. **成果图**：`progress/pages/dorm.png`（1600×2100）：小屋 + 主题卡 + 今日小屋（3 条气泡/节点/双人 chip）+ 名册/陪伴面板与回忆筛选条。

### 12.2 验证命令与结果

| 项 | 命令/断言 | 结果 |
| --- | --- | --- |
| 类型检查（本模块） | `tsc --noEmit` | ✅ 本模块 0 error（仓库其它模块错误归各自 owner） |
| 构建 | `vite build` | ✅ 成功 |
| UI 断言 | `node scripts/verify-ui.mjs --only=dorm` | ✅ 通过（DOM 2133 chars / 5 cards） |
| 截图保存 API（inject） | 8 项 | ✅ 8/8：PNG 落盘 + `/media/moments` URL + moment 回忆（含 URL）、非图片 400、未知住客 404、无 dataUrl 文字降级 200、测试文件已清理 |
| 安全区 1600px | CDP | ✅ padding-bottom=96px；主题卡「重新激活」elementFromPoint 命中按钮；名册末卡命中卡片内头像 |
| 安全区 900px | CDP | ✅ padding-bottom=112px；同上两项命中 |
| 冷却倒计时 | CDP | ✅ 写入 housemateAt 后按钮变「冷却中 20s」且 disabled |
| 回忆筛选 | CDP | ✅ 5 个筛选项渲染、切换「室友互动」active 且空态文案正确 |
| 截图自查 | 1 张 | ✅ 今日小屋 3 条气泡、筛选条计数、名册/面板无重叠，页面无横向溢出 |

### 12.3 本轮遗留

1. **html2canvas 未安装**：截图分支代码与后端保存链路已就绪并用合成 PNG 验证，但「真实页面截图」未在运行时跑通；若要启用需 `pnpm add html2canvas`（新增依赖需产品确认），否则保持文字降级。
2. 小屋气泡历史当前不去重：同一句重复生成会出现多条（截图可见 3 条同文案），可在 `appendHouseBubbles` 加「最近 3 条同文本去重」。
3. 「冷却中」只覆盖手动按钮；自动调度冷却（3 分钟）不显示倒计时（避免与手动 20s 混淆）。
4. `progress/README.md` 索引仍未登记本轮图（不在本模块写作用域）。
5. 回忆类型筛选计数基于最近 30 条上限，更早的历史不可见（后端上限约束）。

---

## 13. 2026-11-24 第 9 轮：真实截图「保存此刻」+ 回忆缩略图/灯箱

### 13.1 本轮改动

1. **真实截图（html2canvas@1.4.1，用户已批准）**
   - `Dorm.tsx` 的 `saveMoment` 改为**动态** `import('html2canvas')`（Vite 单独产出 `html2canvas.esm-*.js` 201KB chunk，不增大首屏主包）；
   - 截取 `.house-stage`：`backgroundColor` 取计算样式（透明时回落 `#141413`）、`scale=min(2,dpr)`、`useCORS:true`、`logging:false`；
   - `toDataURL('image/jpeg', 0.9)` → `POST /api/dorm/moment`；若返回 413（>2.5MB）自动按 **0.75 → 0.6** 降质重试；
   - 成功：toast「已保存此刻到回忆」，并用返回的 memories 即时更新详情（避免额外请求）；失败：回退写文字 moment 回忆 + 提示具体原因。
   - 按钮 loading 覆盖整个过程（实测 0.5–2s），且与「让 TA 们聊两句」互斥（任一方 busy 时另一方禁用）。
2. **后端 `GET /api/dorm/moments`**：返回最近的小屋时刻（按住客过滤、倒序、最多 20 条），每项含 `url` 与 `exists`（文件是否仍在），供页面/验收查询。
3. **缩略图与灯箱**
   - 回忆条目：文案中的 `/media/moments/...` 自动渲染 16:9 缩略图（点击开灯箱）；
   - 今日小屋：最新一张截图以胶囊缩略图（「小屋此刻」）出现，点击同样开灯箱；
   - 灯箱为 Modal + 大图（`.dorm-lightbox-img`，最大 70vh）；
   - 删除回忆只删 kv 里的记录，**不删后端文件**（已实测）。
4. **成果图**：`progress/pages/dorm-moment.png`（1600×1400，灯箱打开态：小屋截图 + 右下 toast「已保存此刻到回忆」，背景可见今日小屋缩略图与回忆条）。

### 13.2 真机验证（Edge + CDP，未启停 57301）

| 项 | 断言 | 结果 |
| --- | --- | --- |
| 类型检查 | `tsc --noEmit` | ✅ exit 0（全仓库本轮绿） |
| 构建 | `vite build` | ✅ 成功；html2canvas 独立 chunk 201KB（按需加载） |
| UI 断言 | `verify-ui --only=dorm` | ✅ 通过 |
| 点击保存 | toast/缩略图轮询 | ✅ toast=「已保存此刻到回忆」，回忆缩略图 1 张、今日小屋缩略图 1 张 |
| 图片解码 | `.dorm-memory-thumb img` | ✅ naturalWidth=1278 / naturalHeight=719、complete=true（JPEG） |
| 线上接口 | `POST /api/dorm/moment` | ✅ 200，落盘 `data/media/moments/*.jpg` |
| 图片可打开 | `GET /media/moments/...` | ✅ 200 `image/jpeg` |
| 灯箱 | 点缩略图 | ✅ `.dorm-lightbox-img` 打开、naturalWidth>0、可见 |
| 回忆删除 | DELETE 后检查文件 | ✅ 回忆删除成功，截图文件仍在（符合要求） |
| console | Runtime/Log 监听 | ✅ 无 console 错误 |
| GET moments | 进程内 inject | ✅ 200、倒序、`exists` 标记、roommateId 过滤 |
| 测试清理 | 回忆 + 文件 | ✅ 全部清理；`data/media/moments` 无残留 |

> ⚠️ 线上 57301 进程仍是本轮改动前的版本：`POST /api/dorm/moment` 已在线（实测），但**新增的 `GET /api/dorm/moments` 返回 404**，需重启后端后生效（前端不依赖该接口，仅验收/查询用）。

### 13.3 本轮遗留

1. **`GET /api/dorm/moments` 需重启 57301 生效**（路由在源码中，已 inject 验证）。
2. html2canvas 对 `<video>` 的帧捕获依赖同源与浏览器实现：本次实测成功（截到视频当前帧）；若个别浏览器截出黑底，属库限制，已有文字降级兜底。
3. 截图文件通过 `/media/moments/` 直接积累，没有自动清理/配额（长期使用需加「按时间/数量轮转」或删除回忆时可选删文件）。
4. 删除回忆不删文件是当前产品选择；若要做「彻底删除」，需给回忆删接口加 `?withFile=1` 并做路径安全校验。
5. `progress/README.md` 索引仍未登记 `dorm-moment.png`（不在本模块写作用域）。

## 附：桌宠工程绑定对话（2026-11-27 R65）

**能力**：界面内桌宠（PetDock）与桌面桌宠（PetWindow）都能「📁 绑定工程」——粘贴本机路径或点最近目录（最多 8 个），绑定后对话带上工程上下文。

**API**（`src/server/routes/companion.ts`）：
- `GET /api/dorm/pet/workspaces` → `{ ok, recent:[{path,name,at}], current, home, workspace }`
- `POST /api/dorm/pet/workspace` `{path}` → 只读校验 + 记住 → `{ ok, workspace:{path,name,entries,hasReadme,skipped} }`
- `POST /api/dorm/pet/chat` 增加可选 `workspace` 字段：后端用 `workspaceBrief()` 只取**目录结构 + README 摘要（≤1200 字）**注入 system 提示，**不读源码原文、不发源码给模型**。

**前端状态**：界面内 `pet.workspace`，桌面独立 `pet.workspace.desktop`（localStorage）；两者共享后端最近目录列表。

**隐私**：只传结构摘要；最近目录存 `kv` 表 `dorm.pet.workspaces`；不存在的目录自动从列表过滤。

## 附：长期记忆（2026-11-27 R73，AIRI 轻方案）

**从「写日记」升级为「模型真会读的记忆」**。原来的 `dorm.memories` 只写不读、仅供 UI 展示；新表 `memories` 才是模型上下文来源。

**表结构**（`src/server/db.ts`）：`memories(id, roommate_id, kind, summary≤60, body≤500, importance 1-5, created_at, last_used_at, deleted_at)`，索引 `(roommate_id, deleted_at, importance DESC, last_used_at DESC)`。不引 pgvector/FTS（单机暴力排序足够）。

**服务** `src/server/services/memory.ts`：
- `addMemory()` 同住客同摘要去重；`listMemories()` 列表；`recallMemories()` 按 importance×新鲜度取 top（90 天未用降权 0.5）；`forgetMemory()` 墓碑软删；`buildMemoryContext()` 拼注入块（索引行全给 + 正文最多 2 条，≤6000 字）；`suggestMemoryFromText()` 从「记住/我喜欢/我叫」等句式抽取。
- 注入点：`/api/dorm/pet/chat` 的 system 提示（在人格与人设之后、工程摘要之前）。
- 沉淀来源：① 用户「记住/偏好」句式（自动）② observe 真看图观察（importance 2，标题猜测不入）③ 手动 API。
- 归属隔离：每条记忆属于某住客或 `all`（通用），不串人格。

**API**（与 UI 回忆分开，避免破坏宿舍页）：
- `GET /api/dorm/long-memories?roommateId=&limit=`
- `POST /api/dorm/long-memories` `{roommateId?, kind?, summary(≤60必填), body?, importance?}`
- `DELETE /api/dorm/long-memories` `{id}`（墓碑软删）

**验证**：tsc 0；测试后端实测写入/去重/对话自动沉淀偏好/软删均通过，测试数据已清理。
