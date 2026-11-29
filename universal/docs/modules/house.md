# 小屋后端引擎（house · fish-house 同构）

> 模块 owner：`house-engine`（后端）· 前端 owner：`house-ui`
> 参考实现：<https://github.com/jiuchai/fish-house>（MIT，已下载到 `.tmp/fish-house/`：
> `core_flow.py` 状态机权威逻辑、`core_themes.py` 主题应用、`api_content.py` 画布接口、`web_live_app.js` 壁纸运行时）
> 目标：把「会动的小屋」做到**主题包格式与运行时语义同构**，并扩展支持 **AI 角色 sprite 主题包**切换。
> 最后更新：2026-11-24 08:25（第 7 轮：主题素材上传/删除 API + 素材体检 infos + 主题复制 API + `progress/house/assets-api.png`）。

---

## 1. 它是什么 / 文件在哪

小屋 = **一张节点图画布 + 一个直播运行时**：

- 前端（壁纸页）拉 `config/state`，播放 `state.node_video`（视频主题）或按 `state.material` 播放 WebP 精灵图（sprite 主题），
  循环视频播到首尾衔接点时 `POST /live/report {type:'loop_end'}`；
- 后端状态机据此推进节点、生成气泡、广播 SSE；
- 聊天联动时调用导出的 `notifyUserMessage()`，小屋角色会走去「回消息」节点。

| 文件 | 作用 |
| --- | --- |
| `src/server/services/house/types.ts` | 内部类型、常量（上限/超时/角色映射）、`HouseError`、SSE 客户端与请求体类型 |
| `src/server/services/house/store.ts` | 主题仓库：扫描/归一化校验/URL 双向改写/导入安全解压/导出 zip/保存/删除/首次种子 |
| `src/server/services/house/market.ts` | URL 导入抓取层：http(s) 下载（60s/200MB）、错误码分类、远程市场目录启发式解析 |
| `src/server/services/house/spriteThemes.ts` | 从 `assets/pets/index.json` 生成 9 套 sprite 主题（动作分类映射 + 7 节点画布） |
| `src/server/services/house/engine.ts` | 运行时状态机：节点推进、loop_end / 定时器、模型选路、气泡、`user_message` 走动、kv 持久化、SSE 广播 |
| `src/server/routes/house.ts` | 13 个 HTTP / SSE 接口（见第 5 节），替换原占位文件 |
| `scripts/make-house-themes.mjs` | 可选工具：手动重跑/强制刷新 9 套 sprite 主题（复用 `spriteThemes.ts`，非 tsx 环境自动用 `node --import tsx` 重拉自己） |
| `assets/house/themes/default/` | 随包内置的官方视频主题（theme.json + 7 mp4 + cover.jpg，来自 fish-house `default_theme.zip`） |
| `data/house/themes/<id>/` | 运行时主题目录（首次启动自动播种；对外 `/house-media/themes/<id>/...`） |

依赖的既有接线（**本轮未改**）：`src/server/index.ts` 注册 `houseRoutes` 与静态目录 `/house-media/`→`data/house`（支持 Range）；
`src/server/env.ts` 的 `PATHS.house / houseThemes / builtinHouseThemes`。

---

## 2. 与 fish-house 对照表

### 2.1 概念

| fish-house（Python + AstrBot 插件） | 本实现（StarNest 后端） |
| --- | --- |
| `flow` 画布置于插件配置里 | 画布存进主题包 `config.flow`，每个主题一套 |
| `themes_dir` 安装主题 zip | `data/house/themes/<id>/`，导入即解压到此处 |
| 运行时单例（一个直播页） | 进程内单例引擎（一个「小屋」），SSE 广播给所有页面 |
| WebSocket `/ws` 推 state/config | **SSE** `GET /api/house/live/stream`（`data:` 帧，15s 注释心跳） |
| `/state.json`、`/config.json` 公开静态文件 | `GET /api/house/live/state.json`、`/api/house/live/config.json` |
| 封面复制到 `public/themes/covers/` | 直接用 `/house-media/themes/<id>/cover.*` |
| 视频统一提到 `video_dir` 并写 config | 视频留在主题目录内，按需改写 URL（不复制、不重复占空间） |
| 气泡每次进节点由模型现写、3 秒 | 同语义（见 2.4），失败回落 `node.prompt → node.label` |

### 2.2 字段

`theme.json`（`schema: 1`）结构完全沿用 fish-house：

```jsonc
{
  "schema": 1,
  "meta": { "id", "name", "author", "description", "version", "created_at", "cover",
            // ↓ StarNest 扩展（fish-house 会忽略，可正常导入）
            "charId", "kind": "video|sprite", "builtin": true },
  "config": {
    "actions":   [{ "key", "label", "hint", "loop" }],
    "videos":    { "rest": "videos/xxx.mp4" },          // 相对路径（磁盘）/ 绝对 URL（API）
    "audio":     { "rest": false },
    "durations": { "rest": 12.096 },
    "library":   [{ "id", "name", "video", "duration", "material"? }],
    "flow": {
      "nodes": [{ "id", "label", "role", "loop", "prompt", "duration",
                  "video", "audio", "media_id", "x", "y",
                  "material" }],                        // material 为 StarNest 扩展
      "edges": [{ "id", "from", "to", "label" }]
    },
    "settings": { "crossfade_ms": 400, "show_bubble": true }
  }
}
```

节点 `material` 扩展（二选一）：

```ts
{ type: 'video',  src, duration, audio? }
{ type: 'sprite', webp, frameWidth, frameHeight, columns, rows, frameCount, fps, audio? }
```

### 2.3 角色（`role`）与循环语义（严格对齐 fish-house `core_flow.py`）

| role | 含义 | 典型 loop | 推进方式 | 本实现细节 |
| --- | --- | --- | --- | --- |
| `wait` | 循环待机，等事件 | true | 只有事件（activity / user_message / goto）才会离开 | 起点优先取第一个 `wait`；**不会自己走**（对齐 fish-house：wait 没有 idle 定时器） |
| `phone` | 回消息（循环一轮后继续） | true | `duration*1000 + 150ms` 定时器，自动按出边继续 | 即使 loop=true 也只播一轮就切（fish-house `flow_goto` 同款） |
| `both` | 干活 + 可回消息 | true | 60s 空闲后自动走下一步；事件可提前切 | idle 期间收到聊天消息会重新进节点刷新空闲计时 |
| `action` | 一次性动作 | false | `duration*1000 + 150ms` 定时器 | 播完自动走第一条出边 |
| `transition` | 过场 / 走动 | false | 同上 | 无出边时回退最近 `wait` |

`loop_end` 语义（第 2 轮修正）：**只有在「正在等待切换目标」时才消费**（fish-house `_loop_end_await`）。
从 `wait`/`both` 这类循环节点切出（activity / user_message / 事件）时，先记下目标节点，等前端在循环视频
首尾衔接点回报 `loop_end` 再切；其它时候前端回报的 `loop_end` 一律忽略（`ignored:true`），不会误推进。
兜底：如果前端一直不回报（例如壁纸页没开），会在「当前节点一轮时长 + 1s」后强制执行，避免卡死。

fish-house 旧角色名会自动归一：`rest→wait`、`work→both`、`work_loop→both`、`both_done/work_done→both(loop=false)`、
`phone_loop→phone`、`phone_pickup→action`、`phone_putdown/move→transition`；未知角色按 `action` 处理并返回 warning。

### 2.4 事件对照

| fish-house 事件 | 本实现 | 说明 |
| --- | --- | --- |
| WS `{type:'playing', node_id}` | `POST /live/report {type:'playing', node_id?}` | 仅记录（内存 `lastPlaying`），不推进、不广播 |
| WS `{type:'loop_end'}` | `POST /live/report {type:'loop_end', node_id?}` | **仅在等待切换目标时消费**；否则 `advanced:false, ignored:true`；带 `node_id` 且与当前不符时也忽略 |
| 空闲超时 60s 走向下一步 | 引擎 `scheduleIdle()` | 仅 `both` 角色；`STARNEST_HOUSE_IDLE_TIMEOUT_MS` 可在测试中缩短 |
| `_start_walk` / `_flow_advance_after` | 引擎 `walkPath` + `advanceAfter()` | 聊天联动逐节点走，不跳节点 |
| 入节点 `_bubble_after_enter` | 引擎 `scheduleBubble()` | 模型现写（10s 超时）→ 失败回落 `node.prompt → 角色通用句 → node.label`；`bubble_until = now+3000`；离线 mock 的套话（「演示引擎/你刚才说的是/接入模型」等）会被识别为无效并回落 |
| `queue_goto` / `flow_goto` | `POST /live/event {type:'goto', targetNodeId}` | 直接跳节点（清空游走/等待） |
| 多出边模型选目标 | `chooseEdge()` | `gateway.complete`，2s 超时/失败回落第一条边；`activity` 事件也走这里 |
| 聊天消息 → 走向手机 | `user_message` 事件 / `notifyUserMessage()` | 仅在 personaId 与主题 `meta.charId` 匹配时触发，见第 7 节 |

---

## 3. 素材目录与种子

```
assets/house/themes/default/      随包内置视频主题（只读资源）
  ├─ theme.json  ├─ cover.jpg  └─ videos/*.mp4 (7)
assets/pets/index.json            桌宠素材索引（9 角色 × 6 动作，webp 精灵图）
data/house/themes/<id>/           运行时主题（可写）
  ├─ theme.json                   ← 磁盘上素材路径一律相对路径
  ├─ videos/…  cover.jpg           ← 导入的主题素材
  └─ （sprite 主题只有 theme.json，素材直接引用 /pet-assets/…）
```

对外静态地址：`/house-media/themes/<id>/<相对路径>` → `data/house/themes/<id>/<相对路径>`（支持 Range，视频可拖动）。

**首次启动种子**（`store.ensureHouseStore()`，在路由注册时执行一次/进程）：

1. `assets/house/themes/default/` → `data/house/themes/default/`（含 7 个 mp4 + 封面），并给 `theme.json` 打 `meta.builtin=true`；
2. 读取 `assets/pets/index.json`，为 9 个角色各生成 `data/house/themes/<charId>/theme.json`（`builtin:true, kind:'sprite'`，**不复制素材**）；
3. 资源缺失时写一个「空小屋」兜底主题（只有 1 个 `rest/wait` 节点），保证 API 永远可用；
4. kv 无 `house.activeThemeId` 时默认激活 `default`（不存在则取列表第一个）。

重复启动是幂等的：已有主题文件不会被覆盖（用户对内置 sprite 主题的手工编辑会保留）。

### 3.1 sprite 主题生成映射（`spriteThemes.ts`）

charId 映射沿用 `scripts/fetch-pets.mjs` 的 `CHAR_MAP`：
`gpt→xingye, claude→yunlan, gemini→shuangshuang, qwen→qianwen, glm→lingxi, kimi→yuejian, grok→doudou, dsh→shenxue, dsh1→xiaowo`。

| 节点 | 动作分类优先链 | role / loop | duration |
| --- | --- | --- | --- |
| `rest` 休息 | 待机 | wait / loop | `frameCount/fps` |
| `phone_pickup` 拿起手机 | 点击回应 | action / once | 同上 |
| `phone_loop` 回消息 | 点击回应 → 工作状态 | phone / loop | 同上 |
| `phone_putdown` 放下手机 | 转向 → 移动 | transition / once | 同上 |
| `computer_go` 去电脑 | 移动 | transition / once | 同上 |
| `computer_loop` 玩电脑 | 工作状态 | both / loop | 同上 |
| `computer_rest` 电脑回休息 | 移动 | transition / once | 同上 |

- 分类缺失时按位次兜底（例：`dsh1` 素材包没有「待机/点击回应/工作状态」分类，7 个节点会复用其 6 个动作），保证每个节点 `material` 字段完整、`duration > 0`；
- 节点图与默认主题相同：7 节点 + 9 连线（含 `phone_putdown → computer_go` 捷径）；
- `meta.cover` 用该素材包的 `avatar`（`/pet-assets/<pack>/<pack>-avatar.webp`）；`meta.charId` 用于气泡人格；
- 手动重建：`node scripts/make-house-themes.mjs`（只补缺失）/ `--force`（覆盖）/ `--dry-run`（只打印映射）。

---

## 4. 主题包格式与路径规则

### 4.1 导入（`POST /api/house/themes/import`，multipart `file`）

- 输入：fish-house 导出的 `.zip` / `.fishtheme`（magic `PK` 校验，不看文件后缀）；
- 也支持 `POST /api/house/themes/import-url` 从 http(s) URL 下载同一格式的包（复用本节全部安全校验，见 5.6）；
- zip 内布局：**根目录 `theme.json`** + 素材（官方包为 `videos/*.mp4`，也接受 `cover.jpg/png/webp`）；
- 安全解压：
  - 拒绝 `..` / `.` 路径段、绝对路径、盘符路径、符号链接（fflate 不落 symlink）；
  - 只允许白名单扩展名：`mp4/webm/mov/m4v/ogv`、`jpg/jpeg/png/webp/gif/avif/bmp`、`mp3/m4a/aac/wav/ogg/flac/opus`；
    zip 内除根部 `theme.json` 外不允许其它 `.json`；
  - 单文件 ≤ 200MB、解压总量 ≤ 500MB、条目数 ≤ 600；
  - 忽略 `.DS_Store` / `__MACOSX/` / `._*`（计入 warnings）；
  - 先内存解压 + 校验 schema，再写 `.staging-*` 目录 → `rename` 成正式目录；任何失败都不留半成品；
- id：优先 `meta.id`，否则 zip 文件名；经 `safeName` + 仅 ASCII `[A-Za-z0-9_.-]{1,80}` 规范化；冲突自动加 `-2/-3/...`；
  导入主题一律 `meta.builtin=false`（可删除）；
- 返回 `{ id, theme, warnings }`，`theme` 为**对外版本**（素材绝对 URL）；缺失素材会进 warnings。

### 4.2 校验（导入与 PUT 共用 `normalizeTheme`）

- `schema` 必须为 `1`；必须有 `config.flow.nodes`；
- 节点：id `[A-Za-z0-9_.-]{1,64}` 且唯一；**节点数 ≤ 200**；至少 1 个 `loop` 节点；`duration / x / y` 数值化；
- 连线：`from/to` 必须指向存在的节点（否则 400）；id 重复自动加后缀；连线数 ≤ 800；
- 素材库：id 唯一、≤ 200 条；`video` 与 `material` 至少一个存在；
- 路径安全：所有素材引用只能是「主题目录内相对路径」/ `http(s)`/`data:`/`blob:`/`/pet-assets/…`；`C:\…`、`\\server\…`、`..`、其它应用绝对路径一律 400；
- 未知 role / 缺失素材 / 非法 material 等降级为 warning（不致命），但结构性错误一律 400 中文报错；
- **素材体检（只警告不阻塞）**：导入/保存后检查引用素材——
  - sprite 素材 / sprite 主题封面：`/pet-assets/...` 到 `assets/pets/` 下找文件，缺失 → `素材不存在（节点 x 的 sprite）：/pet-assets/...`；
  - video 素材：主题目录内文件必须存在且 **> 0 字节**，否则 `素材是空文件（节点 x 的 video）：videos/...`；
  - sprite 主题的节点没有 `material`（含 webp 被归一化丢弃）→ 提示「精灵图主题的节点 x 没有 sprite 素材」；
  - 远程 `http(s)/data/blob` 地址无法离线校验，跳过；
  - warning 最多返回 12 条，随 `{ warnings }` 一起返回给前端，不影响导入/保存结果。

### 4.3 导出（`GET /api/house/themes/:id/export`）

- 把 theme.json 里 `/house-media/themes/<id>/…` 绝对 URL **还原为相对路径**，连同主题目录下全部素材打成 zip（`<id>.zip`）；
- 因此导出的包可以直接被 fish-house 导入；默认主题包（9 文件，约 7.5MB 视频）已做「导出 → 再导入」往返验证；
- sprite 主题导出后只有 theme.json，`material.webp` 仍是 `/pet-assets/...`（StarNest 内部可再导入；脱离 StarNest 不可用，见限制）。

### 4.4 URL 双向改写对照

| 用例 | 磁盘（theme.json） | API（GET 详情 / state / SSE） |
| --- | --- | --- |
| 节点/素材库视频 | `videos/a.mp4` | `/house-media/themes/<id>/videos/a.mp4` |
| 封面 | `cover.jpg` | `/house-media/themes/<id>/cover.jpg` |
| sprite material | `material.webp = /pet-assets/dsh/…` | **原样** `/pet-assets/dsh/…` |
| PUT 请求体 | 可传绝对 URL | 保存前剥回相对路径（`/house-media/themes/**` → 相对） |

`PUT ?as=<newId>` 另存为时，若 body 里仍引用源主题的 `/house-media/themes/<源id>/…` 素材，会把对应文件复制到新主题目录（视频可继续用）。

---

## 5. API 契约

所有错误统一 `{ error: '中文说明' }`；状态码 400（参数/校验）、404（不存在）、409（重名）、413（上传过大）、500。

### 5.1 主题管理

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| GET | `/api/house/themes` | – | `{ themes: HouseThemeSummary[], activeId }` |
| POST | `/api/house/themes/import` | multipart `file` | `{ id, theme, warnings: string[] }` |
| POST | `/api/house/themes/import-url` | `{ url, name? }` | `{ id, theme, warnings, sourceUrl, filename, size }`；失败带 `code` 分类（见 5.6） |
| GET | `/api/house/market?url=` | – | `{ sourceUrl, count, items, warnings }`：远程目录候选列表（启发式解析，见 5.6） |
| GET | `/api/house/themes/:id` | – | `HouseTheme`（素材全部绝对 URL）+ `warnings[]`（需修）+ `infos[]`（素材库未被节点使用等提示） |
| PUT | `/api/house/themes/:id` | `HouseTheme`；`?as=<newId>` 另存 | `{ ok, id, created, theme, warnings }` |
| POST | `/api/house/themes/:id/duplicate` | `{ name? }` | `{ id, theme, warnings, infos }`：复制主题目录与素材为新主题（前端可直接替代 PUT ?as=） |
| POST | `/api/house/themes/:id/assets` | multipart `file` + 可选 `name`/`kind` 字段（或 query） | `{ asset, warnings, infos }`：写入 `assets/` 并自动追加 `config.library` |
| DELETE | `/api/house/themes/:id/assets/:name` | – | `{ deleted, file, libraryId, warnings, infos }`；被节点/视频键引用 → 409 `{code:'conflict', references, videoKeys?}` |
| DELETE | `/api/house/themes/:id` | – | `{ ok, id }`；内置/激活中 → 400 |
| GET | `/api/house/themes/:id/export` | – | `application/zip`，`Content-Disposition: attachment; filename="<id>.zip"` |
| POST | `/api/house/themes/:id/activate` | – | `{ ok, id, config, state }`（重置到起点节点并广播） |

`HouseThemeSummary`：`{ id, name, author?, description?, version?, cover?, builtin, charId?, kind: 'video'|'sprite', nodeCount, updatedAt }`。
列表排序：`default` 置顶 → 内置 → 非内置（按 theme.json mtime 倒序）。

### 5.2 运行时

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| GET | `/api/house/live/config.json` | – | `{ crossfade_ms, show_bubble, themeId, themeName }` |
| GET | `/api/house/live/state.json` | – | `HouseLiveState`（未初始化会惰性初始化） |
| GET | `/api/house/stats` | `?limit=&offset=`（历史分页） | 诊断统计：主题/节点、当前主题、运行时、缓存、最近节点历史（见 5.3） |
| GET | `/api/house/settings` | – | 自动 idle 设置（见 5.5） |
| PATCH | `/api/house/settings` | `{ autoActivityMs: number \| null }` | 校验 0/5/15/30 分钟档 → 写 kv → 热生效 → 返回当前设置 |
| GET | `/api/house/live/stream` | – | SSE：见 5.6 |
| POST | `/api/house/live/report` | `{ type:'playing'\|'loop_end', node_id? }` | `{ ok, advanced, ignored?, state }`；`loop_end` 仅等待切换目标时消费 |
| POST | `/api/house/live/event` | `{ type:'user_message'\|'activity'\|'goto', personaId?, targetNodeId?, text? }` | `{ ok, accepted, advanced?, pending?, edgeId?, state }` |
| POST | `/api/house/live/bubble` | `{ text?, nodeId? }` | `{ ok, state }`；空 `text` 清空；`nodeId` 不匹配当前节点 → 409 |
| GET | `/api/house/ping` | – | `{ ok, module:'house', implemented:true }`（兼容旧探测） |

`HouseLiveState`（`src/shared/types.ts` 已定义）：`{ seq, themeId, themeName, character?, node_id, node_label, node_video, node_loop, node_role, material?, bubble, bubble_until, updatedAt }`。

- `node_video`：视频节点的绝对 URL；**sprite 节点为 `''`**，前端应使用 `state.material`（`type:'sprite'`）；
- `material`：进入节点时按当前节点合成，video 主题也会给出 `{type:'video', src, duration, audio}`，前端可统一按 material 播放；
- `character`：主题 `meta.charId` 对应住客（`name/personaId/roommateId/avatar`），sprite 主题的 avatar 来自桌宠素材包；
- `bubble_until`：毫秒时间戳，约 `生成时刻 + 3000`。

### 5.3 诊断统计 `GET /api/house/stats`

支持 `?limit=&offset=` 对节点历史分页（`offset` 从最新往回跳过；页内仍按时间正序，最后一条=最新）。

```ts
{
  generatedAt: number;
  themes: { total; builtin; sprite; video; nodeTotal };
  active: { themeId; themeName; nodeCount; edgeCount; kind: 'video'|'sprite'; charId? };
  runtime: {
    node_id; node_label; node_role; node_loop; seq; bubble; bubble_until; updatedAt;
    clients;                 // 当前 SSE 连接数
    pendingTarget: string|null;  // 等待衔接点时要切去的节点
    loopEndAwait: boolean;       // true 时下一帧 loop_end 会被消费
    walkPath: string[];          // 聊天联动剩余走动路径
    returnTo: string|null;       // 被 user_message 叫走后要返回的来源节点
    scheduledAdvance: boolean;   // 是否挂着自动推进/衔接定时器
    idleDeadline: number;        // both 空闲推进截止时间（0=没有）
    lastPlaying?: { node_id; at };
    autoActivity: {               // 自动 idle activity（模拟小鱼自己找事做）
      enabled: boolean; intervalMs: number; lastAt: number;
      nextAt: number; nextAtIso: string|null;   // ISO 便于 UI 直接展示
      count: number; lastEdgeId?: string;
    };
  };
  cache: {                       // 主题 JSON 读取缓存（mtime+size 失效）
    summaryEntries; themeEntries;
    listHits; listMisses;        // 列表 summary 命中/未命中
    themeHits; themeMisses;      // 单主题读取命中/未命中
    invalidations;               // 保存/导入/删除/激活触发的失效次数
  };
  history: Array<{ seq; node_id; node_label; node_role; at;
                   source?: 'enter'|'auto_activity'|'return';
                   edgeId?: string; returnedTo?: string }>; // 分页后的历史
  historyTotal: number;          // 未分页前总条数（最多 20）
  historyLimit: number;          // 本次 limit（1..100，默认 20）
  historyOffset: number;         // 本次 offset
}
```

用途：壁纸页/设置页展示「小屋此刻」诊断信息、排查状态机卡住、验收脚本断言（如 `loopEndAwait`、`cache.listHits`）。
历史只保存在运行时内存（重启从 kv 恢复当前节点后重新累计），不写库，避免无意义增长。

### 5.4 自动 idle activity（可选，默认关闭）

模拟「小鱼自己找事做」：**无用户事件 N 后自动触发一次 activity**（选一条出边、按 fish-house 语义等衔接点后切换），
并把这次选择写进 `stats.history`（`source:'auto_activity'` + `edgeId`）。

| 开关 | 说明 |
| --- | --- |
| `PATCH /api/house/settings`（推荐，设置页用） | 写 kv 并热生效，见 5.5 |
| 环境变量 `STARNEST_HOUSE_AUTO_ACTIVITY_MS` | 最高优先级（测试/临时开启），单位毫秒 |
| kv `house.autoActivityMs` | 次优先；PATCH 写入这里 |
| 都没设置 | **默认关闭**（0） |

- 每次用户交互（发消息、activity、goto、手动气泡、激活/保存主题）都会重置计时；
- 正在等循环衔接点 / 聊天走动 / 回场中 / 已预约切换时跳过本轮，稍后重试；
- 当前节点没有出边时跳过（不记录历史），避免刷屏；
- `stats.runtime.autoActivity` 暴露 `enabled/intervalMs/lastAt/nextAt/nextAtIso/count/lastEdgeId`。

### 5.5 设置 `GET/PATCH /api/house/settings`

设置页「小鱼多久自己找事做」用的接口：只开放 **0 / 5 / 15 / 30 分钟** 四档（对应 `0/300000/900000/1800000` ms）。

```ts
// GET → HouseSettings
{
  autoActivityMs: number | null;  // kv 里保存的值；null=未设置
  effectiveMs: number;            // 实际生效（env > kv > 0）
  enabled: boolean;
  source: 'env' | 'kv' | 'default';
  envMs: number | null;           // 环境变量覆盖值，设置页可提示「被 env 覆盖」
  updatedAt: number;              // kv 行更新时间
  presets: [{ minutes: 0|5|15|30, ms: number, label: '关闭'|'5 分钟'|... }];
}

// PATCH body
{ "autoActivityMs": 900000 }     // 写入 kv 并立即热生效（重排自动 idle 计时）
{ "autoActivityMs": null }       // 清除 kv，继承 env/默认
```

- 非档位值（如 `1234` / 字符串）→ 400 中文错误；缺字段 → 400；
- 环境变量存在时 `source='env'`、`effectiveMs=envMs`，但 kv 值仍会被保存（供设置页显示）；
- 返回体始终是更新后的完整 `HouseSettings`。

### 5.6 URL 导入与远程市场

**`POST /api/house/themes/import-url`**：`{ "url": "https://…/default_theme.zip", "name": "可选显示名" }`

- 仅允许 `http(s)`（本地 `http://127.0.0.1:8099` 也能用；`file:` / `data:` / `javascript:` → 400 `code:'url'`）；
- 服务端 fetch：**60s 超时、200MB 上限**（流式累计；测试可用 `STARNEST_HOUSE_IMPORT_TIMEOUT_MS` /
  `STARNEST_HOUSE_IMPORT_MAX_BYTES` 缩小）；跟随重定向后仍要求 http(s)；
- 下载后校验 PK 头，再**复用 multipart 导入的同一套安全逻辑**（zip 白名单/路径穿越/schema/theme.json/大小限制），
  成功后返回 `{ id, theme, warnings, sourceUrl, filename, size }`；
- `name` 可覆盖主题显示名；`sourceUrl` 会写入 `theme.json` 的 `meta.sourceUrl`（fish-house 会忽略该扩展字段，
  导出/再导入会保留），`meta.author` 原样保留；`GET /themes` 的 summary 同时返回 `sourceUrl` / `author`；
- 失败统一 `{ error, code }`：

| code | HTTP | 含义 |
| --- | --- | --- |
| `url` | 400 | 地址为空/非法/协议不允许 |
| `network` | 502 | DNS、连接、TLS、fetch 失败 |
| `http` | 502 | 远端返回非 2xx（如 404） |
| `timeout` | 504 | 下载超过 60s（或测试阈值） |
| `size` | 413 | 超过 200MB 上限（Content-Length 或实际字节） |
| `format` | 400 | 不是 zip / 缺 theme.json / JSON 或 schema 不合法 |
| `security` | 400 | 路径穿越、绝对路径、非法扩展名等安全拦截 |

**`GET /api/house/market?url=<目录 JSON>`**：拉取远程市场目录（15s / 5MB 上限），启发式兼容
`{themes:[…]}` / `{pets:[…]}` / `{items:[…]}` / 纯数组 / `{themes:{id:obj}}`，条目字段兼容
`url/download/zip/package/file`、`name/title/label`、`author/artist`、`cover/thumb/image`、`version`、`tags/category`；
相对 URL 会按目录地址转绝对。返回 `{ sourceUrl, fetchedAt, count, items:[{id?,name,author?,description?,version?,url?,cover?,tags?}], warnings }`；
解析不了的条目跳过并写 warnings（例如缺下载地址）。

> 安全边界：这是本地单人工作台，URL 由用户显式触发，允许 127.0.0.1/局域网（方便自建主题仓库）；
> 服务不做公网暴露，也不自动安装市场候选（前端需用户确认后再调 import-url）。文档已注明风险。

### 5.7 主题素材与复制

**`POST /api/house/themes/:id/assets`**（multipart 单文件，字段 `file`；可选 `name`/`kind` 字段或同名 query 参数）

- 白名单：图片 `png/jpg/jpeg/webp/gif/avif/bmp`（→ sprite material）、视频 `mp4/webm/mov/m4v/ogv`（→ library video）；
  **扩展名 + 文件头双校验**（图片 magic / 视频 ftyp·webm·ogg），不符 → 400 `format`；非法扩展名 → 400 `security`；
- 大小：**图片 ≤20MB、视频 ≤200MB**（可用 `STARNEST_HOUSE_ASSET_MAX_IMAGE_BYTES` / `_VIDEO_BYTES` 测试缩小）；
  multipart 单次上传上限取两者较大者（路由内单独设置，不受 index.ts 128MB 全局限制约束）；
- 文件名经 `safeName` 清洗、重名自动加 `-2` 后缀；写入 `data/house/themes/<id>/assets/<file>`；
- 图片会解析 PNG/GIF/JPEG/WEBP 宽高，生成单帧 sprite material（`columns/rows/frameCount=1, fps=1`）；
  视频写入 `library[].video`（duration 暂记 0，可在画布填写）；
- 自动追加 `config.library` 条目并写回 theme.json（缓存失效），返回
  `{ asset:{libraryId,name,kind,file,url,size,mime,width?,height?}, warnings, infos }`。

**`DELETE /api/house/themes/:id/assets/:name`**：`name` 可用**素材库条目 id**或**文件名**（`assets/x.mp4` 的 x.mp4）。

- 节点 `media_id` / `video` / material 引用、或 `config.videos` 键引用该文件时返回
  **409 `{ code:'conflict', references:[{node_id,node_label}], videoKeys? }`**，且不删除；
- 解除引用后删除：移除 library 条目、删除文件（若没有其它条目复用），返回 `{ deleted:true, file, libraryId, warnings, infos }`。

**`POST /api/house/themes/:id/duplicate`** `{ name? }`：复制主题目录下全部文件（videos/cover/assets）为新主题，
`meta.id` 为新 id、`meta.builtin=false`、默认名为「<原名> 副本」；`name` 可自定义（ASCII 直接作为 id，中文会规范为安全 id）。
返回 `{ id, theme, warnings, infos }`。前端现有 `PUT ?as=` 保持兼容。

**素材体检**（详情/上传/删除都返回）：

- `warnings`（需修）：素材缺失/空文件、sprite 主题节点缺 material、路径不合法；
- `infos`（仅提示）：**`config.library` 中未被任何节点引用的条目**（`素材库条目未被节点使用：名称（id）`），
  方便画布编辑器提示清理，不阻塞任何操作。

### 5.8 SSE 帧格式

```text
data: {"type":"state","state":{…HouseLiveState…}}\n\n
data: {"type":"config","config":{…HouseLiveConfig…}}\n\n
: keep-alive\n\n            ← 每 15s 一条注释心跳
```

- 新客户端连上先补 `state` 再补 `config`，之后所有状态变化广播；
- 客户端断开（`req.raw` close/error）自动清理订阅与心跳；写失败自动摘除；
- 用 `EventSource` 即可消费（不需要 event 名，走 `onmessage`）。

---

## 6. 状态机（文字图 · 第 2/5 轮按 fish-house 修正）

```
                    ┌──────── activity（模型选边）/ user_message（persona 匹配）/ goto ────────┐
                    ▼                                                                          │
  ┌─────────────────────────────┐  循环节点（wait/both）                                  ┌──────────┐
  │ 当前节点 current             │  1. 先记下 pendingTarget（不立刻切）                    │ 进入目标 │
  │ wait  → 只等事件，不自走     │  2. 等前端 loop_end（循环衔接点）──────────────────────▶│ 节点     │
  │ phone → 播一轮自动按出边继续 │  3. 兜底：一轮时长+1s 仍没 loop_end 就强制切            └──────────┘
  │ both  → 空闲 60s 自动走下一步│  非循环/phone：播完当前这轮后直接切 ──────────────────────┘
  │ action/transition → 播完就走 │
  └─────────────────────────────┘
              │ 推进时：
              ├─ 有走动路径（聊天联动）→ 走下一跳（不跳节点）
              ├─ _return_to（回完消息）→ 有向路径存在就沿最短路径逐跳走回来源节点
              ├─ 0 条出边 → 反向 BFS 最近 wait，回退；找不到就原地
              ├─ 1 条出边 → 直接进入
              └─ ≥2 条出边 → 模型选一条（2s 超时/失败回落第一条）
```

规则汇总：

1. **初始化**：取第一个 `wait` 节点（没有则第一个 `loop` 节点，再没有则第一个节点），`seq=1`，异步生成气泡；kv 有同主题的 `house.state` 时恢复上次节点/气泡/seq 并重新挂节点定时器。
2. **wait**：只等事件（`activity` / `user_message` / `goto`），不自己走（对齐 fish-house：wait 没有 idle 定时器）。
3. **phone**：即使 `loop=true`，也按「播一轮（`duration+150ms`）后按出边继续」推进，不等 loop_end。
4. **both**：进入即挂 60s 空闲定时器（`STARNEST_HOUSE_IDLE_TIMEOUT_MS` 可测试缩短），空闲到点自动走下一步；期间收到聊天消息会重新进入节点、重置空闲计时。
5. **action / transition**：`duration*1000+150ms` 定时器到点自动推进。
6. **loop_end 只在等待切换目标时消费**：`loopEndAwait=true` 时切到 `pendingTarget`（并继续走剩余 `walkPath`）；否则返回 `ignored:true`，不影响状态。
7. **多出边**：`gateway.complete` 让模型只回边 id（上下文含当前节点 label/prompt 与各出边 label），**2s 超时 / 解析失败 / 无可用厂商** → 回落第一条边。`activity` 事件同款（返回 `edgeId`、`pending`）。
8. **user_message**：仅当 personaId 与主题 `meta.charId` 完全一致才触发（否则立即 `arrived:false, reason:'persona_mismatch'`）；BFS 找最近 `phone/both`：
   - 已在 phone/both → 重进当前节点，立即 `already_reply`；
   - 找不到 → 立即 `no_reply_node`（不再空等 10s）；
   - 找到 → 循环节点先等本轮衔接点（`loopEndAwait`），之后逐节点走过去；到达 resolve(true)，超时 `timedOut:true`；
   - **回场 `_return_to`**：触发走动时记下来源节点 `returnTo`；离开 phone/both 时若存在到来源节点的有向路径，
     按最短路径逐节点走回，到达时 `history` 追加 `source:'return', returnedTo:<来源id>`；没有路径则清掉标记按普通出边走。
9. **0 出边** → 反向 BFS 找最近 `wait` 节点回退；找不到就原地留下。
10. **seq**：所有状态变化 `seq++` 并写 kv、广播 SSE；进入节点时记录到 `history`（最近 20 条，stats 可查）。
11. **气泡**：进入节点即广播 state（`bubble:''`），随后异步生成并再次广播；`bubble_until = now+3000`；最近 8 句去重；
    生成结果若是离线模板/系统说明（`演示引擎`、`你刚才说的是`、`接入模型` 等）视为失败，回落
    `node.prompt → 角色通用句（wait「发会儿呆…」/ phone「看看手机…」/ both「手头这点活…」/ action「动一下…」/ transition「换个地方…」）→ node.label`；
    手动 bubble 作废进行中的异步生成（但不影响节点定时器）。

---

## 7. 聊天联动入口（chat.ts 已接线 · persona 严格匹配）

`src/server/services/house/engine.ts`：

```ts
export function notifyUserMessage(personaId?: string): Promise<{
  arrived: boolean;
  node_id: string;
  timedOut: boolean;
  reason?: 'persona_mismatch' | 'no_reply_node' | 'already_reply' | 'timeout' | 'superseded' | 'no_engine';
}>;
```

`routes/chat.ts`（其它 owner 的接线，本轮未改）在用户发消息后调用：

```ts
if (personaId) await Promise.race([notifyUserMessage(personaId), sleep(3000)]);
```

行为（第 2 轮修正）：

- **persona 严格匹配**：只有 `personaId === 当前主题 meta.charId` 才走动；主题没有 `charId`（如官方默认视频主题）或
  persona 不匹配时**立即 resolve `arrived:false, reason:'persona_mismatch'`**，不会因为「和深雪聊天」而让「云岚的小屋」走动；
- 已在 phone/both → 重进当前节点（刷新气泡），立即 `already_reply`；
- 没有可达的 phone/both → 立即 `no_reply_node`（不再空等 10s）；
- 找到路径 → 循环节点先等本轮循环衔接点（前端 `loop_end`）再切，之后逐节点走过去（不跳节点）；
  到达 resolve(true)；超时（默认 10s，`STARNEST_HOUSE_MSG_TIMEOUT_MS` 可测试缩短）resolve `timedOut:true`；
- **回场**：触发时记录来源节点（`stats.runtime.returnTo` 可查）；回完消息离开 phone/both 后，若有向路径存在，
  会沿最短路径逐节点走回来源节点（`stats.history` 记录 `source:'return', returnedTo`）；
- 同时会把 `personaId` 带给气泡生成与 `state.character`，画面切到对应住客。

---

## 8. 数据与持久化

| kv key | 内容 | 写入时机 |
| --- | --- | --- |
| `house.activeThemeId` | 当前激活主题 id | 激活主题 / 首次初始化 |
| `house.state` | 最近一次 `HouseLiveState`（JSON） | 每次状态变化（节点切换、气泡、手动气泡） |
| `house.autoActivityMs` | 自动 idle activity 间隔（毫秒，可选） | 未来设置页写入；未设置默认关闭 |

**主题读取缓存**（`store.ts`）：`listThemes()` 的 summary 与 `readThemeStored()` 的归一化主题都按
`theme.json` 的 **mtime + size** 缓存；保存/导入/删除/激活会显式失效，外部脚本直接改文件也能靠 mtime 自动发现。
实测重复列表命中 200/200 次、平均 0.42ms/次（10 套主题）。命中统计见 `GET /api/house/stats.cache`。

重启后 `ensureHouseEngine()`：读 `house.activeThemeId` → 载入主题 → `house.state` 里 `themeId` 匹配且节点仍存在时恢复
（节点被删则回落到起点节点；气泡过期则清空并重新生成）。集成测试用子进程验证过「新进程恢复节点 + seq」。

---

## 9. 验证记录（真跑；图片证据统一放 `progress/house/`）

环境：Windows / Node v24.21.0 / `tsc` 5.9 / vite 7.3.8；本机 node 路径
`%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`。

### 9.1 类型检查与构建

```powershell
& $node node_modules/typescript/bin/tsc --noEmit        # → 0 error（全项目）
& $node node_modules/vite/bin/vite.js build             # → ✓ built in 2.14s
                                                        #    index-*.js 862.13 kB (gzip 269.60 kB)
```

> 复查备注（05:30）：house 模块全程 0 error；全仓 tsc 在检查窗口被其它 owner 正在改的 `Gallery.tsx`
> 短暂带红，收口后复跑 **0 error**；`vite build` 通过。后端不参与 vite 构建。

> 复查备注（03:05）：本轮期间其它 owner 的 `Docs.tsx` / `Video.tsx` / `Gallery.tsx` 等 WIP 曾让全仓 `tsc` 短暂转红；
> 对方收口后复跑 **`tsc --noEmit` 0 error、`vite build` 成功（1.90s；773.25KB JS / gzip 245.17KB）**，
> house 模块全程 0 error，后端不参与 vite 构建。

### 9.2 集成测试（临时 `STARNEST_ROOT` + `app.inject` + 临时端口 SSE）

```powershell
$env:STARNEST_ROOT=.tmp/house-verify/root
$env:STARNEST_PETS_DIR=assets/pets
& $node --import tsx .tmp/house-verify/run.mjs
# → 361 通过 / 0 失败（约 37s）
```

第 7 轮新增断言（素材上传/删除/复制）：

- **上传**：PNG → 200、`asset.kind='sprite'`、从图片头解析宽高 1×1、文件真实写入 `assets/`、`config.library` 自动追加
  （详情里 material.webp 改写为绝对 URL）；MP4（真实视频）→ `kind='video'`、library.video；上传返回 `warnings/infos`；
- **名称/冲突**：同名再次上传自动加后缀、`name` 覆盖素材名；
- **校验**：`.exe` → 400 `security`；扩展名与文件头不符 → 400 `format`；图片传 `kind=video` → 400；
  `STARNEST_HOUSE_ASSET_MAX_IMAGE_BYTES=50` 时 PNG → 413 `size`；
- **删除引用冲突**：节点 `media_id` 引用视频后 DELETE → 409 `conflict` + `references` 含 `rest`；
  解除引用后 DELETE → 200 且文件/条目移除；支持按**素材库 id**删除；未引用 PNG 直接删除成功；
- **infos**：新素材未被节点使用时详情 `infos` 标记「素材库条目未被节点使用」；
- **复制主题**：`POST /themes/default/duplicate` → id=`default-copy`、名称带「副本」、builtin=false、7 个视频全部复制；
  `{name:'asset-copy'}` → id/name 均为 asset-copy。

第 6 轮新增断言（本地 8099/http 模拟服务 + 隔离实例真跑）：

- **URL 导入成功**：`POST /import-url` 导入官方 default_theme.zip → 200、id=`7ce22364d7`、返回 `sourceUrl/filename/size`；
  `theme.meta.sourceUrl` 落盘、`GET /themes` summary 返回 `sourceUrl`；
- **author / name**：带 author 的 zip → `meta.author` 持久化 + 列表 `author`；`name` 覆盖生效；
- **错误分类**（HTTP 状态 + code）：`file:` → 400 `url`；远端 404 → 502 `http`；非 zip → 400 `format`；
  路径穿越 zip → 400 `security`；连接失败 → 502 `network`；超过大小上限 → 413 `size`；下载超时 → 504 `timeout`；
- **市场目录**：`GET /market?url=` 解析 `{themes:[…]}` 式目录 → 2 个候选，name/author/url/cover（相对转绝对）/tags 正确，
  缺下载地址条目进 warnings；非 JSON → 400 `format`；缺 url → 400 `url`；连接失败 → 502 `network`。

第 5 轮新增断言：

- **设置 API**：`GET /api/house/settings` 默认 `autoActivityMs=null/effectiveMs=0/source=default`，presets = 0/5/15/30 分钟；
  `PATCH 300000` → kv 生效 + `source=kv` + 引擎热生效（stats.autoActivity.intervalMs=300000、nextAt/nextAtIso 正确）；
  `PATCH 0` 关闭；`PATCH 1234/字符串/缺字段` → 400；`PATCH null` 清 kv 回默认；环境变量存在时 `source=env` 且 `envMs` 暴露；
- **`_return_to` 回场**：被 user_message 从 `rest` 叫到 `phone` 后，`stats.runtime.returnTo='rest'`；phone 播一轮后
  按有向路径逐节点回到 `rest`，`stats.history` 出现 `source:'return', returnedTo:'rest'`，回到后 `returnTo=null`；
- **详情 warnings**：`GET /themes/:id` 返回 `warnings[]`；默认主题素材齐全为空；引用缺失视频的主题 warnings 含
  「素材不存在」与具体路径；
- **stats 分页 / ISO**：`historyTotal/historyLimit/historyOffset` 正确；`?limit=5&offset=0` 页尾=当前节点，
  `offset=5` 返回更早一页且不重叠；非法 `limit/offset` 回落默认；`autoActivity.nextAtIso` 与 `nextAt` 一致。

第 4 轮新增断言：

- **主题缓存**：连续 20 次 `GET /themes` → `cache.listHits +200`（10 套 × 20 次全部命中）、`listMisses` 0 增长、
  平均 **0.42ms/次**；保存新主题后 `invalidations` 增加且新主题首次列表 miss；激活主题也强制失效（新鲜读盘）；
- **素材体检**：引用缺失视频的 zip 导入 200 + `素材不存在` warning；空文件视频 → `素材是空文件` warning；
  sprite 坏 `/pet-assets/...` → 保存 200 + warning；sprite 主题节点缺 material → `没有 sprite 素材` warning；
  全部「只警告不阻塞」；
- **自动 idle activity**：env 300ms 开启 → 定时触发、`stats.runtime.autoActivity.count≥1`、`lastEdgeId` 有值、
  `history` 里出现 `source:'auto_activity'` + edgeId、循环节点上先 `loopEndAwait` 等衔接点再切、等待期间不重复触发；
  kv `house.autoActivityMs` 同样生效；关闭后 `enabled:false / nextAt:0`；
- **stats**：`cache` / `runtime.autoActivity` 字段存在且默认关闭。

覆盖点（每个都是真实断言）：

- 种子：`default` 主题 + 7 视频 + 封面已拷贝；列表 10 套（default + 9 sprite），`activeId=default`，封面/种类/节点数正确；
- 详情 URL：`meta.cover`、`config.videos`、`node.video`、`library[].video` 全部 `/house-media/themes/default/...`；
- 9 套 sprite 主题：7 节点 / 9 连线 / role+loop 映射 / `material` 字段完整 / `duration>0` / `/pet-assets/...`；
- 导入官方 zip：id 取 `meta.id`（`7ce22364d7`）、落盘 9 文件、磁盘 theme.json 保持相对路径；
- 导出：zip 9 文件、`Content-Disposition`、绝对 URL 已还原相对路径；**导出包再导入**成功、id 冲突加 `-2`；
- 非法导入：非 zip / 缺 theme.json / 路径穿越 / schema=2 / 非法扩展名 → 全 400、主题数不变、无 `.staging` 残留、无穿越文件写出；
- 激活 sprite 主题：`config.themeId`、回到起点 `rest`、`state.material.type=sprite`、`activeId` 持久化；
- 删除保护：激活中 400、内置 400、不存在 404；普通主题删除后目录移除；
- 另存为：`?as=` 创建新主题并复制被引用视频、URL 指向新目录；同名 409；路径穿越 URL 400 且不落盘；
- 状态机（fish-house 语义，第 2 轮）：初始 `rest/wait`；**无待切目标时 loop_end 被忽略**（`advanced:false, ignored:true`，节点不变）；
  `activity` 多出边回落第一条（`e_rest_phone`）且 `pending:true`，`loop_end` 切换到 `phone_pickup`；一次性节点
  4.064s+150ms 后自动进 `phone_loop`；`phone` 循环节点播一轮后自动离开；`both` 节点空闲超时（测试缩短到 350ms）自动走下一步；
  `0 出边` 回退最近 `wait`；无 `wait` 可回退时原地停留；多出边 activity 走选中分支；`playing` 不推进；非法 report type 400；
- `user_message`：**persona 不匹配立即 false（<200ms）且不走动**；无 `charId` 的主题同样拒绝；无回消息节点立即
  `no_reply_node`；匹配时循环节点先等 `loop_end`（`stats.pendingTarget` = 第一跳），逐节点走到 phone 后 resolve；
  已在 phone 时 `already_reply`；300ms 超时路径 `timedOut:true`；HTTP 事件不阻塞且可完整走到 phone；
- `stats`：主题/节点总数与列表一致、active 节点/连线数、`runtime.loopEndAwait/pendingTarget/scheduledAdvance` 正确；
  22 次 goto 后历史裁剪为最近 20 条、最后一条为当前节点；
- 气泡：非空且 ≤12 字、`bubble_until ≈ updatedAt+3000`、连续进同节点两次文本不重复、手动设置/清空、`nodeId` 不匹配 409、
  手动气泡不会取消一次性节点计时器；**离线 mock 套话（「演示引擎」等）不会出现在气泡里**（回落节点文案/角色通用句）；
- SSE：临时端口 `fetch` 读 2 帧 → 第 1 帧 `state`、第 2 帧 `config`，随后 abort；
- kv：`house.state` / `house.activeThemeId` 已写入；**子进程重启**从同一 kv 恢复节点 `computer_loop` + `seq`（33→33）。

### 9.3 真实入口独立实例（临时端口 + 临时 root，非 57301）

```powershell
& $node .tmp/house-verify/live-check.mjs
# → 15 通过 / 0 失败（临时端口 57463）
```

覆盖：`src/server/index.ts` 真实启动、health、themes 10 套、首次种子 7 视频、state 初始 wait、config、
**静态 `/house-media` 视频 Range（206 / 100 字节 / Content-Range）**、SSE 2 帧；结束后进程与端口已清理（无 574xx 监听残留）。

### 9.4 官方验收脚本 `scripts/smoke-house.mjs`

两种跑法，结果一致：

```powershell
# ① 隔离实例（临时 STARNEST_ROOT + 随机端口，不影响用户环境；耗时 ≈2.7s）
& $node .tmp/house-verify/smoke-temp.mjs
# → scripts/smoke-house.mjs 全部通过 10/10，exit=0

# ② 真实 57301（05:34:40 已由协作方重启，加载第 6 轮代码；耗时 ≈1.5s）
& $node scripts/smoke-house.mjs
# → 全部通过 · 10/10（第 7 轮素材/复制接口待下次重启生效，隔离实例已等价验收）
```

覆盖（真实 HTTP，不是 inject）：主题列表、config/state/stats、SSE 2 帧、fish-house zip 导入、
`activity` 选路 + `loop_end` 切换、persona 匹配/不匹配的聊天联动、气泡 3s、sprite material、导出 zip、清理测试主题。

### 9.5 真实 57301 只读验证

> 说明：57301 已于 05:34:40 由协作方重启，加载第 6 轮代码（第 7 轮素材/复制接口需下次重启生效）
> 按约束本人未启停该服务，只做只读 GET 与官方验收脚本：

```powershell
& $node .tmp/house-verify/live-57301.mjs
# → 28 通过 / 0 失败
```

- 主题列表 11 套（default + 9 sprite + 其它 owner 手工导入的 `warn-test`「缺素材测试小屋」，未清理他人测试数据）；
  `activeId=default`，默认主题 + 9 套 sprite 齐全；
- `GET /api/house/themes/default` 200，cover 已改写为 `/house-media/themes/default/cover.jpg`，`warnings=[]`（素材齐全）；
- `GET /api/house/settings` 200 → `{autoActivityMs:null, effectiveMs:0, enabled:false, source:'default', presets:0/5/15/30 分钟}`；
- `GET /api/house/live/config.json` 200（`themeId=default`、`crossfade_ms=400`、`show_bubble=true`）；
- `GET /api/house/live/state.json` 200（`node_id=rest`、`node_video` 绝对 URL）；
- `GET /api/house/live/stream` 200，读到 2 帧：`state` + `config`，随后 abort；
- 静态视频 `Range: bytes=0-99` → 206 / 100 字节；
- `GET /api/house/stats` 200 → 主题/节点统计、`cache.listHits` 命中、`runtime.autoActivity`、`historyTotal` 分页字段；
- 首次启动种子已在真实 `data/house/themes/` 落地：`default/`（7 mp4 + 封面）+ 9 套 sprite `theme.json`。

### 9.6 生成脚本

```powershell
$env:STARNEST_ROOT=.tmp/house-script-check; $env:STARNEST_PETS_DIR=assets/pets
& $node scripts/make-house-themes.mjs --dry-run   # 打印 9 套映射（动作/frameCount/fps/role）
& $node scripts/make-house-themes.mjs             # 写入 9 套
& $node scripts/make-house-themes.mjs             # 再跑：写入 0 套，跳过 9 套
```

测试后临时目录已清理，未污染真实 `data/`。

### 9.7 主题拼图（`progress/house/themes-montage.png`）

按新约定「成果图统一放 `progress/`，旧 docs/screenshots 废弃」：

```powershell
& $node .tmp/house-verify/montage.mjs
# → 10 套主题 · 图片加载 10/10 · progress/house/themes-montage.png · 715.6KB · 1600×678
```

做法：`GET /api/house/themes` 取 10 个 cover（默认视频主题 `cover.jpg` + 9 套 `/pet-assets` 头像）→ 5×2 HTML 网格
（主题名 / VIDEO|SPRITE / 节点数 / charId / 内置标记）→ Edge headless + CDP `Page.captureScreenshot` 整页截图；
脚本与中间 HTML 留在 `.tmp/house-verify/`，成品登记在 `progress/README.md` 的当前图集里。

### 9.8 引擎诊断面板（`progress/house/engine-stats.png`）

```powershell
& $node .tmp/house-verify/stats-shot.mjs
# → 主题 11 / 节点 73 / 当前 walk / 缓存命中 44 / autoIdle true / 输出 1600×838（≈89KB）
```

做法：真实入口 + 临时 `STARNEST_ROOT` + 临时端口起隔离实例 → 建一个短时长演示主题跑「user_message 叫走 → 回场」 +
`activity` 选路 → `PATCH /api/house/settings` 打开 15 分钟档 → 预热主题缓存 → 读 `GET /api/house/stats?limit=8`
与 `GET /api/house/settings` → 渲染深色诊断面板（主题/节点、当前节点、缓存命中、自动 idle + nextAt ISO、运行时、
设置档位 chips、最近 8 条历史含 `auto idle` / `return` 来源标签）→ Edge + CDP `Page.captureScreenshot`。
成品登记在 `progress/README.md`；隔离实例与临时 root 在脚本结束时清理。

### 9.9 URL 导入 / 市场结果图（`progress/house/import-url.png`）

```powershell
& $node .tmp/house-verify/import-url-shot.mjs
# → 成功导入 2 个 · 错误分类 5 类 · 市场候选 2（warnings 1）
#   本地服务 http://127.0.0.1:8099 · 输出 1600×591（≈89KB）
```

流程：本地 **8099** 托管官方 `default_theme.zip`、带 author 的 `authored.zip`、`market.json`、坏包/404/非 zip；
起真实入口隔离实例 → 调 `import-url`（成功 + url/http/format/security/network 错误）、`GET /themes`（sourceUrl/author）、
`GET /market` → 把真实 JSON 渲染成结果面板 → Edge + CDP 截图。8099 被其它进程占用时会自动换随机端口（脚本与测试均容错）。

### 9.10 主题素材 API 结果图（`progress/house/assets-api.png`）

```powershell
& $node .tmp/house-verify/assets-api-shot.mjs
# → 上传 2 个（png=sprite, mp4=video）· library 2 条 · 删除冲突 409 references 1 · 复制 default-copy
#   输出 1600×621（≈86KB）
```

流程：隔离实例 → `PUT ?as=` 建测试主题 → multipart 上传 PNG（解析宽高）与真实 MP4 → `GET /themes/:id` 看
library 自动追加 + warnings/infos → 节点引用视频后 `DELETE` 触发 **409 + references** → 解除引用后删除成功 →
`POST /duplicate` 复制默认主题 → 真实 JSON 渲染结果面板 + Edge/CDP 截图；成品登记 `progress/README.md`。

---

## 10. 已知限制 / 刻意差异

1. **loop_end 只在等待切换目标时消费**（对齐 fish-house `_loop_end_await`）：`wait` 不会自己走，必须先有事件
   （`activity` / `user_message` / `goto`）预约目标，前端在循环衔接点回报 `loop_end` 后才切；这会让「没人操作时角色一直待在 rest」，
   是 fish-house 的原始气质（不是 bug）。但若前端根本没开（没有 `loop_end` 来源），引擎会在「一轮时长 + 1s」后强制切换兜底。
2. **wait 没有「自己逛」的 idle**：只有 `both`（工作/干活）有 60s 空闲自动推进；如果希望 idle 时角色自己换动作/场景，
   需要前端定时发 `activity`（或在 3. 的主题设置里加 wait idle 开关）。
3. **`notifyUserMessage` 严格 persona 匹配**：主题 `meta.charId` 为空（官方默认视频主题）时聊天联动不会触发；
   要联动需切到对应 AI 角色 sprite 主题（9 套内置主题都有 `charId`）。
4. **聊天联动到达可能跨一轮循环**：从 `wait` 切出要等当前循环播到衔接点（官方默认 rest 12s），而 `chat.ts` 只 race 3s，
   因此聊天回复可能先开始、角色随后才走到手机——这是 fish-house 的「先播完这一轮」语义；要更快可把 `chat.ts` 的 race 调大。
5. **SSE 是进程内单例广播**：一个后端只有一间小屋；所有页面看到同一状态（与 fish-house 单例一致）。多开浏览器不会各自独立。
6. **`playing` / `stats.history` 只存内存**：进程重启后丢失；history 重启后从当前节点重新累计。
7. **sprite 主题不可移植**：导出只有 theme.json，`material.webp` 指向 `/pet-assets/...`；脱离 StarNest 的 fish-house 无法播放。
8. **sprite 节点 `node_video` 为空**：前端必须读 `state.material`；video 主题两者都有。
9. **导入总大小受上层限制**：`index.ts` 的 multipart `fileSize` 是 128MB，因此「单文件 200MB」实际上限是 128MB（zip 本身）；解压后总量 500MB 限制仍然生效。
10. **PUT `?as` 依赖 body 里的源主题 URL**：只有 body 仍带 `/house-media/themes/<源id>/...` 时才会复制素材；前端若已把 URL 清空/改成相对路径，新主题可能缺素材（会返回 warnings）。
11. **主题读取缓存**：summary + 归一化主题按 `theme.json` 的 mtime+size 缓存；保存/导入/删除/激活会显式失效，
    外部脚本直接改文件靠 mtime 发现（极端情况下「同一毫秒 + 同 size」的写入可能读到旧值，重启或调用 `invalidateThemeCache()` 即可）。
12. **自动 idle activity 默认关闭**：需 `STARNEST_HOUSE_AUTO_ACTIVITY_MS`（优先）或 kv `house.autoActivityMs` 打开；
    它触发的是后端「选边 + 等衔接点」的 activity，不等于用户交互，且当前节点无出边时会跳过。
13. **素材体检是启发式**：只校验本地主题文件与 `assets/pets`；远程 `http(s)`、跨主题 `/house-media` URL 不校验；
    缺失/空文件只进 `warnings`，不阻塞导入/保存。详情 `GET /themes/:id` 每次都会现算 warnings（10 套主题 + 几十次 stat，
    开销可忽略），前端可用它做节点角标。
14. **设置接口只开放 0/5/15/30 分钟四档**（`0/300000/900000/1800000`）：为设置页省去自由输入的错误面；
    `PATCH null` 表示清除 kv 继承默认；环境变量存在时 kv 仍可写但**以 env 为准**（`source:'env'`、`envMs` 会返回）。
15. **`_return_to` 回场要求存在有向路径**：从 phone/both 离开时 BFS 找回到来源节点的路径，有则逐节点走回并在 history
    记录 `source:'return', returnedTo`；没有路径就清掉标记、按普通出边走（不会瞬移）。
16. **调试环境变量**：`STARNEST_HOUSE_MSG_TIMEOUT_MS`（聊天联动等待超时，默认 10s）、`STARNEST_HOUSE_IDLE_TIMEOUT_MS`
    （both 空闲推进，默认 60s）、`STARNEST_HOUSE_AUTO_ACTIVITY_MS`（自动 idle，默认关闭）仅供测试/临时开启；生产用设置接口。
17. **服务需要重启一次才能加载新代码**（后端没有 HMR）：57301 已于 05:34:40 重启加载第 6 轮代码；
    第 7 轮素材/复制接口需下次重启生效（本轮用隔离实例完成等价验收），本地再改后端同理。
18. **URL 导入的安全边界**：只允许 http(s)，但**不做公网/内网白名单**（本地 8099/局域网自建仓库可用）；
    请求由用户显式触发、仅在本地单人工作台使用；服务本身不要暴露到公网。下载落盘前仍会走完整的 zip 安全校验
    （路径穿越/绝对路径/扩展名/schema/解压大小），安全类错误 code=`security`。
19. **市场目录是启发式解析**：兼容 `themes/pets/items/数组/字典` 与常见字段名，但不同上游格式可能解析不出下载地址；
    解析失败的条目只进 warnings，不影响其它条目；候选**不会自动安装**，前端需用户确认后调 import-url。
20. **sourceUrl 是可移植的扩展字段**：写入 `theme.json` 的 `meta.sourceUrl`（fish-house 忽略），导出/再导入会保留；
    恶意包若带伪造 sourceUrl 也只是展示信息，不会自动访问（下载仍由用户显式触发）。
21. **素材上传的格式边界**：图片按「扩展名 + magic」识别，上传的静态图会生成**单帧** sprite material
    （columns/rows/frameCount=1、fps=1，宽高从 PNG/GIF/JPEG/WEBP 头解析）；多帧精灵图请走主题包或后续「帧参数编辑」。
    视频按容器头校验（mp4/mov ftyp、webm、ogg），**duration 记录为 0**，需要画布/节点自己填时长（播放器会按实际视频长度播）。
22. **上传大小与全局 multipart**：路由为素材上传单独设置 200MB 上限（覆盖 index.ts 的 128MB 全局值）；图片仍受 20MB 限制。
    `STARNEST_HOUSE_ASSET_MAX_IMAGE_BYTES` / `_VIDEO_BYTES` 仅测试用。
23. **删除素材只允许删「assets/ 下」的文件**：节点/视频键引用时 409 不删；被多个素材库条目共享的文件会保留到最后一条删除。
24. **复制主题会复制整个主题目录**（含 videos/cover/assets）：带大视频的主题复制会产生等量磁盘占用；
    适合画布/素材级复用，不适合大批量克隆。

---

## 11. 下一步建议

1. **画布/主题编辑器接素材 API**（后端已就绪）：素材库面板「上传文件」→ `POST /assets`；条目角标展示 infos（未被节点使用）；
   删除时若 409 用 `references` 高亮节点；「复制为新主题」改调 `POST /duplicate`（PUT ?as= 保留兼容）。
2. **前端 URL 导入 / 主题市场 UI**：输入框 + 错误 `code` 文案 + 市场候选卡片（cover/author/version/tags），确认后调 import-url；
   设置页把 `autoActivityMs` 四档接上。
3. **把 `stats` 接进 UI**：壁纸调试面板展示「当前节点 / 等待衔接点 / returnTo / 自动 idle / 缓存命中 / 分页历史」。
4. **素材进阶**：sprite 帧参数编辑（columns/rows/frameCount/fps）、视频时长探测（ffprobe 或浏览器回调写回）、
   上传进度；多选上传/拖拽。
5. **主题市场进阶**：候选封面预览、版本更新检测（对比 `meta.version`）、下载进度反馈。
6. **画布编辑器增强**：视频上传直传主题目录（复用本轮的 assets API 即可）。
7. **多主题活动**：如果以后要「宿舍每个房间一间小屋」，需要把引擎单例改成按 `roomId` 的 Map（SSE 也要带房间 id）。
8. **回场可视化**：`return` 走回过程可在 UI 显示「往回走」状态；`stats.runtime.returnTo` 已暴露。

---

## 12. 排查清单

| 现象 | 检查点 |
| --- | --- |
| `GET /api/house/themes` 404 | 服务是否重启过（旧进程没有新路由）；`index.ts` 是否仍注册 `houseRoutes` |
| 主题列表少 / 没有 sprite | `data/house/themes/` 是否可写；`assets/pets/index.json` 是否存在（`pnpm pet:fetch`） |
| 视频 404 | 主题目录 `videos/*.mp4` 是否随包导入；URL 前缀是否 `/house-media/themes/<id>/` |
| 气泡一直为空 | 是否有可用聊天厂商（默认 mock 即可）；看后端日志 `house route failed`；离线兜底会回落 `node.prompt/label` |
| 状态不推进 | 先看 `GET /api/house/stats`：`loopEndAwait=true` 说明在等衔接点（前端要 `report loop_end`）；`scheduledAdvance=true` 说明定时器在跑；`wait` 节点只等事件，需发 `activity`/`user_message`/`goto` |
| 聊天联动不走动 | `stats.active.charId` 与 `personaId` 是否一致（严格匹配）；主题未绑定角色时不会触发 |
| SSE 收不到 | 反代是否缓冲（需 `X-Accel-Buffering: no`，已加）；`EventSource` 是否连的 `/api/house/live/stream` |
| 导入 400 | 看返回的中文 `error`；官方包需根目录 `theme.json`、素材在白名单扩展名内 |

排查用脚本（临时目录，已被 gitignore，可复跑）：

```powershell
& $node --import tsx .tmp/house-verify/run.mjs          # 全量集成（临时 root，361 项）
& $node .tmp/house-verify/smoke-temp.mjs                # 官方 smoke-house 指向临时实例（10 项）
& $node .tmp/house-verify/live-check.mjs                # 真实入口独立实例（临时端口，15 项）
& $node .tmp/house-verify/live-57301.mjs                # 对 57301 只读（28 项）
& $node .tmp/house-verify/montage.mjs                   # 10 套主题拼图 → progress/house/themes-montage.png
& $node .tmp/house-verify/stats-shot.mjs                # 引擎诊断面板 → progress/house/engine-stats.png
& $node .tmp/house-verify/import-url-shot.mjs           # URL 导入/市场结果 → progress/house/import-url.png
& $node .tmp/house-verify/assets-api-shot.mjs           # 素材 API 结果 → progress/house/assets-api.png
```
