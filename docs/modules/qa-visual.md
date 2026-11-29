# QA · 视觉回归（宿舍 / 设置 / 对话）

> owner：restyle-life（视觉 QA 子代理）｜方式：**只读代码 + 截图**，不改源码、不启停 57301。
> 最后更新：2026-11-23 23:5x（Round 5，含整改清单）

## 0. 方法与产物

- 服务前置：`GET /api/health` → `ok`（StarNest 0.2.0，port 57301，不重启）。
- 截图脚本：`.tmp/qa/capture-qa.mjs`（Edge + CDP，`Page.captureScreenshot`；视口 1600×1200/2600 与 900×2600）。
- DOM 探针：`.tmp/qa/probe-qa.mjs`（盒模型 / 横向溢出 / 主题底色 / 懒加载图片；纯文本，不消耗图片预算）。
- 主题流程：`PATCH /api/settings {"theme":"aurora"}` → 浅色截图 → `{"theme":"midnight"}` → 深色截图 → 恢复 `aurora`（脚本 finally 保证，已确认 GET theme=aurora）。
- 图片预算：每轮最多读 2 张；读完即把结论写入本文件，后续只引用文字。
- 交付截图（`docs/screenshots/`）：
  - 浅色：`progress/qa/qa-dorm.png`（1600×2600 整页）、`progress/qa/qa-settings.png`、`progress/qa/qa-chat.png`、`progress/qa/qa-dorm-narrow.png`（900×2600）
  - 深色：`progress/qa/qa-dorm-dark.png`、`progress/qa/qa-settings-dark.png`、`progress/qa/qa-chat-dark.png`
  - 目录约定：2026-11-23 起交付图统一放 `progress/qa/`（`docs/screenshots/` 已废弃）；分析用拼图/中间产物留在 `.tmp/qa/`。

## 1. 结论总览

| 页面 | 浅色 1600 | 深色 1600 | 窄屏 900 | 结论 |
| --- | --- | --- | --- | --- |
| 宿舍 `#/dorm` | ✅ 通过（有 P2/P3 建议） | ✅ 通过（Round 3，媒体亮度 P3） | ✅ 无横向溢出 | 首屏被小屋占 66% / 52%，名册与陪伴面板需滚动 |
| 设置 `#/settings` | ✅ 通过（7 分区全检，Round 3） | ✅ 通过（Round 4） | ✅ 无横向溢出 | 7 分区卡片数 1/1/4/2/2/2/2；窄屏 `about` 需滚动 193px，其余可滚动但无横向溢出 |
| 对话 `#/chat` | ✅ 通过（空态 + 消息气泡） | ✅ 通过（空态；深色气泡 Round 5） | ⚠️ 会话列表被隐藏 | ≤940px 无会话切换入口（P2） |

探针公共结论（浅 + 深）：`pageOverflowX=false`；`content` 宽 1368/高 1131；无 `overflowEls`；无真实破图（探针报的 4 个 pet 头像经 HTTP 复核均 200 `image/webp`，属 `loading="lazy"` 未进视口误报）。

## 2. Round 1（2026-11-23 22:2x）— 宿舍整页 + 对话空态

读取：`qa-dorm.png`、`qa-chat.png`（2 张）。

### 问题清单

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-VIS-01 | P2（UX） | `Dorm.tsx` 小屋卡；`house.css` `.house-stage--embed` | 小屋 16:9 舞台 1278×719，首屏占比 **66%**（900px 下 802×451、52%）；`住客名册` 从 y=1181 开始，首屏看不到名册/陪伴面板。比例本身正确（ratio=1.78），非变形。 | 不要裁切视频（fish-house 节点用百分比定位，裁切会错位）。建议在小屋卡右上加「收起小屋」切换（默认展开，`localStorage` 记住），收起后舞台高度 0 或 120px 预览条；或首屏改为 21:9 容器并让 stage `object-fit: cover` 前先与 house-engine 确认节点坐标。 |
| QA-VIS-02 | P3 | `house.css` 主题条 `.house-theme-switcher.compact .house-theme-grid` | 10 个主题卡横向滚动：`scrollWidth=2190 / clientWidth=1250`（900px 下 2190/774），最右侧卡片被硬切，无渐隐/箭头提示（headless 隐藏滚动条，真实浏览器为细滚动条）。 | 加右侧渐隐遮罩（`mask-image`）或左右箭头按钮；补 `scroll-snap-type: x proximity`，键盘 Tab 可聚焦卡片即可。 |
| QA-VIS-03 | P2（响应式） | `app.css` @media ≤940px `.chat-side{display:none}` | 900px 下左侧会话列表隐藏，且 `chat-toolbar` 无替代入口；probe `chat-900` 仍能读到 1 个 `.conv-item`（隐藏于 DOM），用户无法切换/新建会话之外的列表入口。 | 在 ≤940px 于 `.chat-toolbar` 增加「会话」按钮，点开复用 `.chat-side` 的抽屉（遮罩 + Esc 关闭）；或把会话下拉塞进工具栏。属 core/Chat owner 改动。 |
| QA-VIS-04 | P3（数据卫生） | 对话左侧列表 | 会话标题显示「???」，预览为深雪人格消息，时间「1 小时前」——测试会话残留在交付数据里。 | 发布前跑 `scripts/reset-demo-data.mjs` 清理；或服务端建会话时对空/极短标题回落「新对话」。 |
| QA-VIS-05 | P3（观察） | 宿舍 `dorm-main` 右列 | 陪伴面板高 573，名册高 934；1600 宽下右列下方约 360px 空白（sticky 设计可接受）。 | 如需平衡：面板底部补「小屋状态/回忆」摘要，或让右列 `align-self: start` 后不再 sticky。非阻塞。 |
| QA-VIS-06 | P3（观察） | 宿舍名册 | 9 张卡排 4 列 → 第三行只剩 1 张，右侧空 3/4 行。 | 可接受；若要更均衡可固定 3 列（`minmax(200px,1fr)`）或末行居中（flex wrap）。 |
| QA-VIS-07 | info | 探针 brokenImgs | 报 `pet-assets/*-avatar.webp` 未完成——实为 `loading="lazy"` 且不在视口；HTTP 复核 200。 | 非缺陷；探针已按「懒加载误报」记录，后续只看 `naturalWidth>0` 且 `complete`。 |
| QA-VIS-08 | P2（覆盖缺口） | 对话 · 联网创作运行态 | 本轮无运行中 Agent，`.agent-card`（`data-testid=agent-run-card`）未渲染；仅静态审查 class 与 `agent.css`（107 条选择器）对齐，未能视觉确认 7 步卡片。 | 下一轮用后端 mock（`scripts/smoke-agent.mjs --no-network` 同款 mock 出图）跑一次运行态并截图；或由 agent-ui owner 提供 fixture 页。 |

### 本轮确认正常

- 宿舍：小屋卡为白卡 + 1px 细线 + 12px 圆角；stage 黑底与主题卡（video/sprite、`内置`/`使用中` chip）一致；名册 9 张卡、状态 chip（陪伴中/在房间里）、心情行、选中 1px 外环均正常；陪伴面板（头像/心情 chip/摸摸·递茶/回忆/陪聊输入）无错位。
- 对话：空态 4 张提示卡 + 联网创作示例卡（`自动识别` chip）对齐；顶部「联网创作模式 · 可点此切回普通对话」提示条与底部「联网创作 · 自动」chip 状态一致；composer 发送禁用态正常；无横向溢出。
- 深色探针：`.card` 背景 `rgb(28,28,26)`、正文 `rgb(236,236,234)`、`color-scheme: dark`，主题切换即时生效（深色整页判定见 Round 2/3）。

### 下轮计划（Round 2）

1. 读 `qa-settings.png`（浅色设置页）+ `.tmp/qa/qa-chat-conv.png`（点开会话后的气泡），判设置分区与聊天气泡。
2. 读 `qa-dorm-dark.png`（深色宿舍整页）判深浅一致性。
3. 把新问题追加到本文件；保持每轮 ≤2 张图。

### 遗留风险

- headless 下 `--hide-scrollbars` 会隐藏滚动条，主题条/长列表的滚动可见性需真实浏览器人工复核一次。
- 小屋视频依赖 `/house-media` 与主题包；若用户机器未下载素材，会回落到空态（本轮素材齐全，空态未覆盖）。

## 3. Round 2（2026-11-23 22:5x）— 设置厂商分区 + 聊天气泡

读取：`qa-settings.png`、`.tmp/qa/qa-chat-conv.png`（点开会话后的气泡，2 张）。

### 新问题 / 观察

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-VIS-09 | P3（信息密度） | `Settings.tsx` 厂商行；`settings.css .provider-row` | 单行同时有「名称 + 2 chip、URL、模型摘要、1~2 状态 chip、开关 + 3 按钮」，行高约 107px，6 行占满首屏；1600/900 均无横向溢出（probe 确认）。 | 窄屏（≤760）隐藏 `.provider-url` 或收进 title tooltip；「测试/编辑/删除」可再合并为图标按钮（删除已是图标）。非阻塞。 |
| QA-VIS-10 | P3（一致性） | `Chat.tsx` 消息区 | 用户消息有 meta「旅行者 · 1 小时前」，assistant 消息无说话人标签；assistant 为无容器 markdown（与 ChatGPT 一致），与宿舍陪聊气泡（assistant 白卡 / 用户灰泡）风格不同。 | 可选：assistant 首行复用 `.msg-head` 加模型/助手名小标签；两处场景差异可接受。 |
| QA-VIS-11 | P2（合并 QA-VIS-04） | 会话标题 | 点开会话后标题仍为「???」；实为首条用户消息就是 "???"，非渲染 bug。 | 合并 QA-VIS-04：发布前清 demo 数据；服务端标题生成加「空/纯符号 → 新对话」兜底。 |

### 本轮确认正常

- 设置：左侧 7 分区导航选中态（白底 + 细线 + 计数 chip）；信息条「25 个可用模型 / 6 个厂商 / 测试全部 / 添加厂商(primary)」一行齐；厂商行 logo、chips、switch、测试结果区在浅色下对齐；`pageOverflowX=false`；`scrollHeight=clientHeight=1131`（首屏刚好装下 providers 分区）。
- 聊天气泡：用户气泡右对齐 surface-2 圆角；assistant markdown（斜体、引用、加粗、有序列表、`476 tokens`）排版正常；工具栏 persona 选择 + 本地/人格 chip 正常；联网创作提示条与 composer 状态一致。
- 深/浅色一致性留到 Round 4 判定。

### 下轮计划（Round 3）

1. 用 CDP 采集 `?s=defaults/engines/appearance/pet/data/about` 6 个设置分区截图到 `.tmp/qa/settings-sections/`，并对每个分区做 DOM 探针（`pageOverflowX`、卡片数、`scrollHeight`）。
2. 读 `qa-dorm-dark.png`（深色宿舍整页）+ 设置 7 分区拼图（共 1 张），判深色一致性与全分区版式。
3. 追加本文件与 `.dsh-optimization-log.md`。

### 遗留风险

- 设置其他分区若含长路径（数据目录）/代码块/两列表单，可能只在窄屏溢出；Round 3 用探针在 900 宽逐分区检查。

## 4. Round 3（2026-11-23 23:0x）— 深色宿舍整页 + 设置 7 分区全检

读取：`qa-dorm-dark.png`、`.tmp/qa/settings-sections-montage.png`（7 分区拼图，2 张）。
采集：`.tmp/qa/settings-sections.mjs` → `settings-sections/<section>.png`（1600×1000）+ 1600/900 探针 JSON。

### 新问题 / 观察

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-VIS-12 | P3（规范偏差） | `dorm.css:759-768` `.dormmate.active` / `.dormmate:hover` | 选中态用 `border-color: var(--accent)` + `box-shadow: 0 0 0 1px var(--accent-soft)`；hover 有 `translateY(-2px)`。与 v2 规范「选中 = 细线加深 + 1px 外环，不要彩色边框；hover 仅边框变化」不一致。浅/深色表现一致，属实现选择。 | 若仍执行 v2 规范：`.dormmate.active { border-color: var(--line-strong); box-shadow: 0 0 0 1px var(--line-strong) }`；`.dormmate:hover { transform: none }`。由 companion owner 确认是否保留彩色选中。 |
| QA-VIS-13 | P3（观察） | 深色宿舍 · 小屋 stage | 深色外壳下 16:9 视频/封面本身为亮色画面，形成约 66% 首屏的强对比亮块；不属配色 bug（媒体内容不可主题化）。 | 可选：`[data-theme='midnight'] .house-stage--embed video/img { filter: brightness(0.92) }` 或外层加 `--surface` 描边；需产品确认，避免压暗作品观感。 |

### 本轮确认正常

- 深色宿舍：侧栏/顶栏/卡片（`rgb(28,28,26)`）、名册、陪伴面板、桌宠素材包全部随主题切换，无浅色残留块；小屋主题条暗色封面与外壳一致；`pageOverflowX=false`。
- 设置 7 分区（providers/defaults/engines/appearance/pet/data/about）：
  - 卡片数 1/1/4/2/2/2/2；所有分区 `pageOverflowX=false`（1600 与 900 双档）。
  - 1600 下仅 engines 需滚动（1571/931）；900 下 engines 1839/936、about 1129/936、data 956/936，其余不溢出。
  - `overflowEls=[]`（无横向溢出元素）、`emptyTexts=[]`（无错误空态）。
  - 外观分区主题卡小色点正常呈现 4 套主题差异（`data-theme` 取色生效：极光/午夜/樱花/森林各不同）。
- 深浅色一致性（设置）：providers 分区的浅色版与 Round 2 一致，7 分区版式无错位。

### 下轮计划（Round 4）

1. 读 `qa-settings-dark.png` + `qa-chat-dark.png`，判设置与对话的深色一致性、气泡对比度、开关/输入框/禁用按钮在深色下的可读性。
2. 追加本文件与 `.dsh-optimization-log.md`。

### 遗留风险

- 深色对话若含 markdown 代码块/引用，需单独复核（当前会话只有引用与列表）。

## 5. Round 4（2026-11-23 23:2x）— 深色设置 + 深色对话 + 对比度量化

读取：`progress/qa/qa-settings-dark.png`、`progress/qa/qa-chat-dark.png`（2 张）。
另：截图像素直方图（文本）与 WCAG 对比度计算（文本）。

### 新问题 / 观察

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-VIS-14 | **P2（可访问性）** | `app.css` 主题变量 `--text-3`（全站 tiny/muted 文本） | 对比度实测（WCAG）：浅色 `--text-3 #a5a099` 在 `--surface #fff` = **2.6:1**、在 `--bg` = 2.4:1；深色 `#6d6963` 在 `#1c1c1a` = **3.13:1**、在 `#141413` = 3.38:1。均低于 AA 正文字号 4.5:1，而它被用于 10.5–12px 的统计标签/时间戳/字段提示（宿舍统计、设置 hint、对话时间）。 | 仅调 token 即可全站修复（app.css，core owner）：浅色 `--text-3: #6e6a63`（= 现 `--text-2`，surface 5.38 / surface-2 4.69）；深色 `--text-3: #918c85`（surface 5.12 / bg 5.52 / surface-2 4.71）。若想保留层级，可用 `#767168`（surface 4.85）但 surface-2 仅 4.22，不达标。 |
| QA-VIS-15 | P3（可访问性） | 浅色 `.chip.warn` + `.agent-mode-bar` | 计算：浅色 `--warn #93650f` 在 warn-soft(12% over #fff) = **4.49:1**（差 0.01 达标）；`.agent-mode-bar` 用 `--accent #b4532f` 在 warn-soft(12% over bg) = **3.97:1**。深色同类组合 4.68/6.52 达标。 | 提示条正文改用 `--text-2`（5.38:1），accent 只留给可点链接；或把浅色 warn 调深一档（如 `#7f560c`）。属 Chat/app.css 组合样式。 |

### 本轮确认正常

- 深色设置：像素直方图仅 0.4% 亮像素（主色 `#141413` 50.8% / `#1c1c1a` 40.6%），无浅色残留块；导航选中、信息条、厂商行、开关、chip、说明条全部随主题；文字/图标清晰。
- 深色对话：空态、模式提示条、提示卡、composer、发送禁用态均正常；`新对话` 主按钮随 inks；会话列表与小屋页宠浮动图标正常。
- 深/浅色结构一致（Box 模型无变化）：设置 `settingsBar` 1600 65px、900 65px；对话 `convItems=1`、无横向溢出。

### 下轮计划（Round 5）

1. 读 `progress/qa/qa-dorm-narrow.png`（900px 窄屏宿舍）判响应式：小屋/名册列数/陪伴面板/桌宠面板。
2. 新增深色会话气泡截图（`.tmp/qa/qa-chat-conv-dark.png`，已采集）复核深色下用户/assistant 气泡对比度。
3. 收口：更新 `progress/README.md` 索引、`.tmp` 清理、输出问题清单汇总。

### 遗留风险

- QA-VIS-14/15 属全局 token/共享样式，需 core owner 在执行前确认对其它 10 个页面的视觉影响（只改 `--text-3` 与提示条文字颜色，风险低）。

## 6. Round 5（2026-11-23 23:3x）— 900px 窄屏宿舍 + 深色会话气泡

读取：`progress/qa/qa-dorm-narrow.png`（900×2600）、`.tmp/qa/qa-chat-conv-dark.png`（2 张）。

### 新问题 / 观察

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-VIS-16 | P3（窄屏） | 宿舍 · 小屋主题筛选 `house.css` `.house-theme-filter*` | 900px 下角色筛选 chips 折成两行（「角色 · 云岚」单独一行）；主题卡横向滚动截断（同 QA-VIS-02），可见 4 张 + 半张。 | 筛选区允许横向滚动 + 边缘渐隐；或 900px 以下把角色筛选收进「筛选」下拉。非阻塞（无横向溢出，probe 已验证）。 |
| QA-VIS-17 | P3（遮挡） | `PetDock` 固定右下 vs `PetPackPanel` 底部 | 900×2600 截图底部（滚动到最底时）桌宠浮层压住桌宠素材包右下的授权文本/按钮区域。 | 窄屏给 `.content` 或页面加 `padding-bottom: 88px`（现在 32px），或 `.pet-dock` 在 ≤940px 缩到小号（`settings.petSize` 已支持 s）。属 core/PetDock。 |
| QA-VIS-18 | info（通过） | 宿舍 900px | 名册 4 列（9 卡 3 行）、陪伴面板与素材包单列堆叠、侧栏收成 64px 图标栏，均无横向溢出；小屋 16:9 = 802×451 保持比例。 | 无需改动。 |

### 本轮确认正常

- 深色会话气泡：用户气泡 `surface-2` + 浅色文字、assistant markdown（斜体/引用/加粗/列表）在深色下对比正常；引用左边线、token 统计随主题；`新对话` 主按钮、conv 选中项、模式提示条均正常。
- 窄屏宿舍：小屋/名册/陪伴面板/素材包顺序与 1600 一致；`pageOverflowX=false`（probe `dorm-900` 已证）；顶部栏与图标侧栏未溢出。

### 收口状态（截至 Round 5）

- 已完成：宿舍（浅/深/900）、设置（浅/深/7 分区/900 探针）、对话（浅/深/空态/气泡/900 探针）。
- 未覆盖：联网创作 Agent 运行态卡片（需 mock 运行 fixture）、Chat 深色代码块/长表格、小屋素材空态。
- 结论：本轮周期内**未发现新的 P1**；P2 共 3 条（QA-VIS-01 小屋占首屏、QA-VIS-03 窄屏无会话切换、QA-VIS-14 全局 text-3 对比度），其余为 P3/观察。

## 7. 整改清单（按 owner 汇总，供排期）

> 截图/轮次详见上文 Round 1–5；本表为可执行清单。修完任一项后，回归对应截图即可（浅/深各一）。

### P2（建议先修）

| ID | owner（写作用域） | 动作 | 验收方式 |
| --- | --- | --- | --- |
| QA-VIS-14 | core（`src/web/styles/app.css`） | 全局 `--text-3` 对比度：浅色改 `#6e6a63`（5.38:1）或 `#767168`（4.85:1，surface-2 不达标）；深色改 `#918c85`（surface 5.12 / bg 5.52） | 复算 WCAG + `progress/qa/qa-dorm.png` / `qa-settings.png` / `qa-chat.png` 回归（tiny 文案变深一档） |
| QA-VIS-01 | companion + house-ui（`Dorm.tsx` / `house.css`） | 小屋卡加「收起小屋」切换（localStorage `dorm.house.collapsed`），或承认 66% 首屏为产品预期并记录 | 1600 首屏能看到名册标题；900 同 |
| QA-VIS-03 | core（`Chat.tsx` / `app.css`） | ≤940px 在 `.chat-toolbar` 增加「会话」抽屉入口，复用 `.chat-side` 列表 | 900px `#/chat` 可切换 2 个会话 |

### P3（排期修复或接受）

| ID | owner | 动作 |
| --- | --- | --- |
| QA-VIS-02 / 16 | house-ui | 主题/筛选条加边缘渐隐或左右箭头；窄屏筛选折叠 |
| QA-VIS-09 | settings | ≤760 隐藏 `.provider-url` 或收进 tooltip；测试/编辑按钮考虑图标化 |
| QA-VIS-10 | core（可选） | assistant 首行加 `.msg-head` 说话人标签 |
| QA-VIS-12 | companion | 若坚持 v2 规范：`.dormmate.active` 改细线加深 + 1px 外环、去掉 hover 位移 |
| QA-VIS-13 | house-ui（可选） | 深色对小屋 embed 媒体 `brightness(0.92)`，需产品确认 |
| QA-VIS-15 | core | 浅色提示条正文改 `--text-2`；`.chip.warn` 文字加深一档 |
| QA-VIS-17 | core（PetDock） | ≤940px 页面底部留 88px 或桌宠默认缩为 s |
| QA-VIS-04 / 11 | 数据卫生 | 发布前跑 `scripts/reset-demo-data.mjs`；会话标题空/纯符号回落「新对话」 |
| QA-VIS-05 / 06 | 观察 | 陪伴面板高度差、名册末行单卡——可接受，不排期 |

### 覆盖缺口（下一 QA 轮）

1. 联网创作 Agent 运行态 7 步卡片：用 `scripts/smoke-agent.mjs --no-network` 的 mock 出图跑一次真实运行，截图 `progress/qa/agent-run-*.png`（`AgentRunCard` 为 `.card.agent-card`，`data-testid=agent-run-card`）。
2. 深色 Chat 的 markdown 代码块 / 表格对比度。
3. 小屋素材缺失时的空态（隐藏 `assets/house` 或用无主题参数，验证 `.house-stage-empty`）。

### 当前结论

- 浅色/深色/900px 三档、宿舍/设置/对话三页已完成 5 轮走查：**无 P1**；P2×3、P3×8（含 2 条观察）、覆盖缺口 3 项。
- 未修改任何源码；仅新增 `progress/qa/*` 截图、`docs/modules/qa-visual.md`、日志与 README 索引。

---

## 8. 3D / house 组（restyle-3d，只读 QA）

> 覆盖：`#/3d`、`#/house`、`#/house?wallpaper=1`、`#/gallery`。方法与产物：
> - 采集脚本（一次性）：`.tmp/qa3d/capture.mjs`（Edge + CDP，浅/深各 4 张，DOM 探针 1600/1440/900 三档；深色流程 `PATCH theme=midnight` → 截图 → 恢复 `aurora`）。
> - 交付图：`progress/qa/qa-3d.png`、`qa-house.png`、`qa-house-wallpaper.png`、`qa-gallery.png` 及同名 `-dark.png`（3D 与 gallery 为 1600×1800，house/wallpaper 为 1600×1000）。
> - 图片预算：每轮最多读 2 张；结论先落文字，后续轮次只引用结论。
> - 服务：未启停 57301；`/api/health` ok；结束时 `GET /api/settings` theme=aurora。

### Round 1（2026-11-24 00:2x）— 基线：3D 状态条/引导/舞台 + 小屋 16:9/顶栏/工具条

读取：`progress/qa/qa-3d.png`、`progress/qa/qa-house.png`（2 张）。
DOM 探针：4 页 × {1600,1440,900} 浅色 + 1600 深色；宽高、溢出、比例、遮挡、纯净化、可交互元素计数。

#### 问题清单

| ID | 级别 | 页面 / 位置 | 现象 / 证据 | 修复建议（文件 / 类名） |
| --- | --- | --- | --- | --- |
| QA-3DH-01 | P3（首屏密度） | 3D `Studio3D.tsx` 引导卡 `.s3d-guide` | 引导卡高 **355.8px**（链 title 20.8 + 3 步 84 + **`.s3d-checklist` 132** + actions 41）。1600 下 `/3d` 首屏 1000px 内只能看到「脚本与渲染」卡上半，**渲染结果舞台从 y=1155 开始**（1440 为 y=1197；900 单列 stage y=1806）。 | 把 `.s3d-checklist`（安装后如何验证 4 步）改为默认收起的 `<details>`，或移入结果卡空态；可再省 130~220px。owner：studio3d（`Studio3D.tsx`/`studio3d.css`）。 |
| QA-3DH-02 | P3（数据卫生） | 3D 历史卡 `.s3d-history` | 截图时历史出现「冒烟测试渲染 · 1 小时前 · EEVEE·64 采样 / 演示 / 含脚本」，为其它代理 smoke 产生的测试任务，混进交付图。 | 交付前跑 `scripts/reset-demo-data.mjs` 或删测试任务；QA 截图前记录并清理 `media_jobs(kind='mesh')`。 |
| QA-3DH-03 | P3（方法说明） | 3D 深色 `qa-3d-dark.png` | 深色采集时其它 QA 代理并发切主题，`PATCH midnight` 后加载仍为 aurora，脚本被迫 `dataset.theme='midnight'` 补拍（探针 `forcedDark=true`）。截图有效，但与「服务端主题流程」不完全一致。 | 并发 QA 时用「PATCH → 读取校验 → 失败重试」或错峰深色轮次；本轮已在下一轮改用重试策略。 |
| QA-3DH-04 | P3（可访问性） | 小屋舞台工具条 `.house-tools`（`house.css:218`） | 工具条整体 `opacity: 0.6`，文字 `--text-2` 11px、图标为 `--text-2`，悬浮在亮色小屋顶图上；有效对比度被不透明度再打折，截图右下「休息 / 主题 / 编辑 / ♪」偏淡难读。 | `.house-tools { opacity: 0.92 }` 或只对背景/图标降不透明度、文字保持 1；也可在 hover 之外提高字号到 11.5~12px。owner：house-ui。 |
| QA-3DH-05 | P3（内容质量） | `House.tsx` 顶栏「当前主题 · default」 | 顶栏 chip 直接显示主题 **id**（`default`），而非主题名；同页底部工具条显示的是「大肥鱼的小屋」，两处叫法不一致。 | 顶栏改用 `themes.themes.find(t=>t.id===themes.activeId)?.name` 或「默认主题」文案；`House.tsx` chip 部分。 |
| QA-3DH-06 | P3（规范偏差） | 小屋控件外壳：`.house-page-bar` / `.house-page-panel` / `.house-bubble` / `.house-tools` | 控件使用 `backdrop-filter: blur(...)`、`box-shadow`（v2 设计语言禁止毛玻璃、卡片应 1px 细线无阴影）。舞台内黑底/奶油气泡属于作品风格可保留；**壳层控件**建议改用 `--surface` + `--line` 实底。 | `house.css` 上述 4 个类去掉 backdrop-filter/blur、阴影降到 `--shadow-sm` 或 0。owner：house-ui。 |
| QA-3DH-07 | info（几何通过） | `#/house` 顶栏 vs 舞台 | 1600 下顶栏 rect y=14..60、舞台 top=50 → 仅 10px 几何重叠（视觉不遮挡内容）；1440 舞台 top=95、900 顶栏换行 82px 且舞台 top=247 → 均无重叠。 | 可接受；若后续加控件注意 1600 宽下保持顶栏高度 ≤46。 |
| QA-3DH-08 | info（待压测） | `.house-bubble` 气泡 | 本轮采样时气泡处于隐藏态（live 气泡按状态出现）：DOM 内气泡在舞台内、无文字截断、与顶栏无重叠；`white-space: nowrap + ellipsis` 已具备截断兜底。900 下气泡 rect x=397~503，右下工具条在右侧，无重叠。 | 下一轮注入 60/120 字长文案做截断与遮挡压测（计划）。 |

#### 本轮确认正常

- **3D**：状态细条 42px 单行（1600/1440/900 均 `statusbarSingleLine=true`，无换行）；`pageOverflowX=false`、`contentOverflowX=false`、无文本裁切元素；两张主卡 569.7/696.3px 双栏；`cards=5`；舞台空态 300px、历史卡正常。
- **小屋**：舞台 **16:9 严格正确** —— 1600×900（ratio 1.778）、1440×810（1.778）、900×506.3（1.778），`frameFillsStage=true`，无横向溢出；顶栏 1600 单行 46px、900 换行 82px 且不与舞台重叠；主题面板 `max-height:calc(100vh-96px)+overflow:auto`（900 下内容 1547px 可滚动，横向 grid 无溢出）；画布编辑器 overlay 全屏、内容 1138×549、工具栏/视口无横向溢出、有可点击关闭按钮，且不遮挡顶栏几何区。
- **纯净度/深色**：`#/house?wallpaper=1` 在 1600/1440/900 下可交互元素 **0 个**，无顶栏/面板/编辑器/主题条，舞台填满视口（1600×1000 / 1440×1000 / 900×1000），无横向溢出；深色 4 页均无启动错误、无溢出（配色定量见 Round 2）。
- 与既有 QA 的交叉引用：小屋顶栏副标题 `.house-page-sub` 用 `--text-3`，命中 QA-VIS-14（全局 text-3 对比度不足），不重复开新条目。

#### 与上轮对比

本组首轮（基线），无上一轮；截图目录 `progress/qa/qa-3d*.png`、`qa-house*.png`、`qa-gallery*.png` 已建立，供后续轮次逐轮 diff。

#### 下轮计划（Round 2）

1. 读 `qa-house-wallpaper.png` + `qa-gallery.png`（2 张），判 wallpaper 纯净度/裁剪与 gallery 版式、空态、深色。
2. 修脚本状态泄漏：遮挡探针后强制 `about:blank → 目标 URL` 重载，保证 1440/900 探针处于默认态。
3. 气泡长文案注入压测（60/120 字）+ 深色关键元素 computed color 探针（不耗图片预算）。
4. 追加本节 Round 2，并把可执行修复建议同步到本文件整改清单（3D/house 组）。

### Round 2（2026-11-24 00:3x）— wallpaper 纯净度/裁剪、gallery 密度、深色定量、气泡压测

读取：`progress/qa/qa-house-wallpaper.png`、`progress/qa/qa-gallery.png`（2 张）。
补充探针：`.tmp/qa3d/probe2.mjs`（house 默认态三档重测、气泡 8/60/120 字注入、gallery 网格与搜索、深色 computed color）。

#### 新问题 / 观察

| ID | 级别 | 页面 / 位置 | 现象 / 证据 | 修复建议（文件 / 类名） |
| --- | --- | --- | --- | --- |
| QA-3DH-09 | P3（纯净度/裁剪） | `#/house?wallpaper=1` 舞台 `.house-page--wallpaper .house-stage-frame` | wallpaper 用 `width:100vw;height:100vh` 填满视口，视频/sprite `object-fit: cover`：1600×1000 时舞台比例 1.6（非 16:9）→ 横向裁掉约 **10%**，900×1000（比例 0.9）横向裁掉约 **49%**；主题包内嵌水印「AI 生成」被裁成只剩「成」（截图为证）。控件纯净度通过：1600/1440/900 下可交互元素 **0**、无顶栏/面板/编辑器/主题条、无横向溢出。 | 若要保证主题画面/水印不被裁：壁纸模式改 `contain`（保留 16:9，黑边用 `#07070a`）或提供 `?fit=contain|cover` 参数；若产品坚持铺满，页脚文档注明非 16:9 屏幕会裁切。owner：house-ui（`house.css .house-page--wallpaper .house-stage-frame` / `.house-video`/`.house-canvas`）。 |
| QA-3DH-10 | P3（遮挡余量） | `.house-bubble` vs `.house-tools`（900px） | 1600 下长气泡：宽度触顶 `max-width:min(82%,560px)`，60/120 字时 `truncated=true`（scrollW 780/1430 vs clientW 517），ellipsis 正常、在舞台内、与工具条不重叠。按 900 默认 rect 推算：气泡居中 x=170~730、bottom=707，右下 `.house-tools` 从 x=556、top=709 起 → **仅 2px 垂直余量**，气泡换行/加高即压住工具条。 | ≤940px 把 `.house-bubble { bottom: 66px }` 或 `.house-tools { bottom: 10px; }` 与气泡错开；或在窄屏把气泡 `max-width` 降到 70%。owner：house-ui。 |
| QA-3DH-11 | P3（信息密度） | `#/gallery` `.gallery-grid` | 1600 下网格为 **6 列 × 201.7px / gap 14**；仅 3 个产出时卡片偏小、右侧半行空；6 个产出时刚好一行。工具栏 900 下换行高 116px，无横向溢出。 | 网格 `minmax(220px, 1fr)`（1600 下 5 列）或改用 `auto-fit` 让少量产出铺开；空位可加「去生成」引导卡。owner：media（`gallery.css .gallery-grid`）。 |
| QA-3DH-12 | P3（数据卫生，合并 QA-3DH-02） | `#/gallery` / `#/3d` 历史 | gallery 首屏 3 张全是 smoke 测试产出（「冒烟测试渲染」「冒烟测试：镜头缓缓推进」「冒烟测试：星巢的一束极光」），3D 历史也有「冒烟测试渲染」；截图/交付会带出测试痕迹。 | 交付前 `scripts/reset-demo-data.mjs` 或清理 `media_jobs` + `data/media/**` 的 smoke 产物；QA 截图前记录并清理。 |
| QA-3DH-13 | info（通过） | 深色一致性（3D/house/gallery） | computed color：3D `statusbar/card/guide = rgb(28,28,26)` + `border rgba(236,236,234,.09)`、舞台 `rgb(35,35,34)`、warn chip 金色 soft；house 顶栏 92% surface + `#ececea`、品牌按钮 surface + line、工具条随主题；gallery 卡片 `rgb(28,28,26)` + line。四页深色无启动错误、无溢出、无浅色残留块。 | 无需改动；house 舞台内媒体本身亮/暗属主题素材，不做主题化。 |
| QA-3DH-14 | info（方法修正） | Round 1 house 1440/900 探针 | Round 1 的遮挡测试（面板+编辑器打开）后同 URL 导航未真正重载，导致 1440/900 探针含「面板打开态」。Round 2 用 `about:blank → #/house` 强制重载复测：`themeCards=0`、`panel/editor=false`，顶栏 46/82px、舞台比例 1.778 不变 → 原结论中「900 主题条可见」属面板态，非默认态缺陷。 | 探针脚本已在 Round 2 固化 `about:blank` 重载；后续轮次沿用。 |

#### 本轮确认正常

- **wallpaper 纯净度**：`isWallpaperClass=true`、`hasBar/hasPanel/hasEditor/hasThemeSwitcher=false`、`interactiveCount=0`（1600/1440/900），`pageOverflowX=false`；气泡存在但未显示，无控件遮挡。
- **gallery**：1600 `cards=6`（探针时其它代理又产出 3 条）、媒体全部加载（`mediaLoaded=6/6`）、`pageOverflowX/contentOverflowX=false`、无裁切元素；统计行「共 6 · 图像 2 · 视频 2 · 渲染 2」、footnote、搜索/筛选/网格-列表切换/批量操作栏齐全且对齐；900 工具栏换行不溢出。
- **house 默认态（修正后）**：三档 `frameRatio=1.778`、舞台尺寸 1600×900 / 1440×810 / 900×506.3；顶栏 46 / 46 / 82px，仅 1600 与舞台重叠 10px（视觉不遮挡）；右下工具条三档均在舞台内（x=1256~1586 / 1096~1426 / 556~886）。
- **深色**：见 QA-3DH-13；本次深色采集 `theme=midnight` 真实生效（Round 1 的 forcedDark 已复测通过）。

#### 与上轮对比

- Round 1 的 QA-3DH-04（工具条 opacity 0.6）在 Round 2 computed color 中复现（浅/深均为 0.6），**未变化**；QA-3DH-01（3D 引导卡 356px）/05（主题 id）/06（毛玻璃）源码未变，仍存在。
- Round 1 的 QA-3DH-03（3D 深色 forced）已通过：Round 2 服务端 `PATCH midnight` 真实生效后采集；QA-3DH-08（气泡待压测）已完成，结论见 QA-3DH-10。
- 新发现：QA-3DH-09（wallpaper 裁剪）、QA-3DH-10（900 气泡/工具条余量）、QA-3DH-11（gallery 密度）、QA-3DH-12（smoke 数据）。
- 无 P1/P2；本组累计 P3 ×9 + info ×5。

#### 下轮计划（Round 3）

1. 等 owner 修复后回归：wallpaper `contain` 选项/说明、house 工具条不透明度、900 气泡间距、gallery 网格、3D 引导卡折叠。
2. 读 `qa-gallery-dark.png` + `qa-house-wallpaper-dark.png`（2 张）复核深色壁纸/画廊（或按修复进度调整）。
3. 补 gallery 空态（搜索无结果/无产出）与 3D 引导卡折叠后的首屏可达性探针；收口更新整改清单。

### Round 3（2026-11-24 00:4x）— 深色视觉复核 + 成果图重框（无新问题）

读取：`progress/qa/qa-3d-dark.png`、`progress/qa/qa-gallery-dark.png`（2 张）。
另：gallery 成果图重拍为 1600×1000（浅/深，替换 Round 1 的 1800 高版本，避免下半幅空白）。

#### 新问题 / 观察

| ID | 级别 | 页面 / 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-3DH-15 | info（通过） | 3D 深色整页 | 侧栏/顶栏/状态细条/引导卡/双栏卡片/编辑器/结果卡/历史全部随主题（surface `rgb(28,28,26)`、舞台 `rgb(35,35,34)`、边框 line 0.09），无浅色残留块；`--text-3` 小字（步骤序号、空态说明）在深色为 3.1:1，命中既有 QA-VIS-14，不重复开新条目。 | 无需改动（等 QA-VIS-14 全局 token 修复后自动受益）。 |
| QA-3DH-16 | info（通过） | gallery 深色 | 卡片/搜索/筛选 chip/批量操作随主题（卡片 `rgb(28,28,26)`）；媒体缩略图为演示抽象图，亮色属内容不可主题化；无溢出、无裁切。 | 无需改动。 |
| QA-3DH-12 | P3（复现，证据增强） | gallery / 3D 历史 | 深色轮次中 gallery 已从 3 条 smoke 产出增长到 **6 条**（图像 2 / 视频 2 / 渲染 2），3D 历史出现 2 条「冒烟测试渲染」。 | 同 QA-3DH-12：交付前清 smoke 数据。 |

#### 本轮确认正常

- 深色 3D / gallery 与浅色结构一致（同 DOM 尺寸），无启动错误、无横向溢出；深色截图真实走 `PATCH midnight`（dataset 校验通过）后恢复 aurora（已确认 `GET /api/settings` = aurora）。
- 成果图统一为「首屏有效内容」构图：3D/gallery 1600×1800 → gallery 调整为 1600×1000；house/wallpaper 保持 1600×1000；8 张文件齐备于 `progress/qa/`，并已登记 `progress/README.md` 图集索引。

#### 与上轮对比

- 源码在本轮窗口内**无变化**（`studio3d.css/tsx` 23:38/23:36、`house.css` 23:36、`gallery.css` 23:22），因此 Round 1/2 的 P3 全部仍在，尚无 owner 修复可回归。
- Round 3 **未发现新的 P1/P2/P3**；新问题列表为空（仅复现与通过项）→ 本组达到「本轮无新问题」，转入等待修复回归。

### 8.1 整改清单（3D / house 组，按 owner）

| ID | owner（写作用域） | 动作 | 验收 |
| --- | --- | --- | --- |
| QA-3DH-01 | studio3d（`Studio3D.tsx`/`studio3d.css`） | `.s3d-checklist` 默认收起（`<details>`）或移入结果空态，压缩引导卡 130px+ | 1600×1000 首屏能露出结果卡标题；`qa-3d.png` 回归 |
| QA-3DH-04 / 10 | house-ui（`house.css`） | `.house-tools` opacity 0.6→≥0.92（或只降背景）；≤940px 气泡 `bottom` 与工具条错开 ≥12px | 截图对比 + 900px 长气泡不压工具条 |
| QA-3DH-05 | house（`House.tsx`） | 顶栏主题 chip 显示主题名/「默认主题」而非 id `default` | `qa-house.png` 文本检查 |
| QA-3DH-06 | house-ui（`house.css`） | 壳层 `.house-page-bar/.house-page-panel/.house-bubble/.house-tools` 去 backdrop-filter、阴影收敛（舞台内作品风格保留） | 浅/深截图 + CSS 审计 |
| QA-3DH-09 | house-ui（`house.css`） | wallpaper 模式提供 `contain` 或说明裁剪；避免主题水印被裁成单字 | `qa-house-wallpaper.png`：1600×1000 水印完整或文档声明 |
| QA-3DH-11 | media（`gallery.css`） | `.gallery-grid` 改 `minmax(220px,1fr)` 或 `auto-fit`，少量产出时卡片不过小 | `qa-gallery.png` 网格列宽 ≥220 |
| QA-3DH-12 | 数据卫生（发布流程） | 交付前跑 `scripts/reset-demo-data.mjs`，清 smoke 任务/产物 | gallery/3D 历史无「冒烟测试」 |

> 修复完成后回归方式：重跑 `.tmp/qa3d/capture.mjs`（一次性脚本，浅/深 8 张 + 三档探针），对比本文件 Round 1–3 的探针数值即可；每轮最多读 2 张图。

### Round 4（2026-11-24 02:0x）— owner 修复回归（house/wallpaper/3D）

> 本轮起交付图目录改为 `progress/qa/house-3d/`（6 张：`qa-house.png`、`qa-house-dark.png`、`qa-house-wallpaper.png`、`qa-house-wallpaper-dark.png`、`qa-3d.png`、`qa-3d-dark.png`）。
> 采集：`.tmp/qa3d/capture-round4.mjs`（house/wallpaper 1600×1000、3D 1600×1800；900×1000 探针；深色 `PATCH midnight` → 截图 → 恢复 aurora，已确认 theme=aurora）。
> 读取：`qa-house-wallpaper.png`、`qa-house.png`（2 张）。

#### 回归结论（逐条）

| ID | 上轮级别 | 本轮结论 | 证据 |
| --- | --- | --- | --- |
| QA-3DH-09 wallpaper 裁剪 | P3 | **✅ 已关闭** | wallpaper 默认 `house-fit-contain`、视频 `object-fit: contain`；1600×1000 上下出现黑边（各约 50px），16:9 画面完整、「AI 生成」水印完整、角色不裁切；`?fit=cover` 可切回铺满；纯净度仍为 `interactiveCount=0`、无顶栏/面板/编辑器。 |
| QA-3DH-05 主题 id | P3 | **✅ 已关闭** | 顶栏 chip = 「当前主题 · 大肥鱼的小屋」，与底部工具条主题名一致，不再裸露 `default`。 |
| QA-3DH-07 顶栏/舞台间距 | info | **✅ 已关闭** | 非壁纸页新增 `padding-top:64px` 安全区；1600 下顶栏 14–60、舞台 top=74 → **间距 14px**，无重叠；900 下顶栏换行 82px、舞台 top=270.9 → 间距 174.9px。 |
| QA-3DH-10 气泡/工具条余量 | P3 | **✅ 已关闭** | 900×1000 注入 120 字长气泡：气泡 bottom=701.1、`.house-tools` top=731.1 → **垂直间距 30px ≥ 20px**（上轮仅 2px）；气泡在舞台内、ellipsis 正常，无横向溢出。 |
| QA-3DH-04 工具条对比度 | P3 | **✅ 已改善关闭** | `.house-tools` opacity **0.6 → 0.85**；截图中「大肥鱼的小屋 / 休息 / 铺满 / 主题 / 编辑 / 声音」可读性明显提升且 hover 为 1。残留可选：再提至 0.92。 |
| QA-3DH-01 3D 引导卡高度 | P3 | **✅ 已关闭** | 「安装后如何验证（4 步）」改为**默认收起的 checklist**（`.s3d-checklist` 355.8→**24px**，标题+「展开」）。引导卡 1600 下 **355.8→195.7px**、900 下 **463.1→314.5px**；舞台 y 1155→**1009**（1600×1800 探针），1600×1000 首屏可露出结果卡标题。 |
| QA-3DH-06 壳层毛玻璃/阴影 | P3 | **⏳ 仍开** | `.house-page-bar` 仍 `backdrop-filter: blur(14px)`；气泡/声音提示/工具条仍保留 blur+shadow（`house.css` 147/211/242 等）。owner：house-ui。 |
| QA-3DH-11 gallery 网格密度 | P3 | **🕓 源码已改 / 待复拍** | `gallery.css` 宽屏已改 `minmax(220px, 1fr)`（≤断点为 170px）——上一轮实测 201.7px；本轮未复拍 gallery，Round 5 取证后关闭。 |
| QA-3DH-12 smoke 测试数据 | P3 | **⏳ 仍开** | 3D 历史仍出现「冒烟测试渲染」行（截图可见）；发布前需 `scripts/reset-demo-data.mjs` 清理。owner：发布流程/数据卫生。 |

#### 新发现

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-3DH-17 | P3（偶发） | `#/3d` 首屏状态请求 | Round 4 采集首次进入 `#/3d`（紧跟小屋重媒体页之后）时，状态条停在「正在检测 Blender…」>12s；脚本重载一次后 <1s 即显示「演示模式 · 未安装 Blender」。直连 `GET /api/3d/status?refresh=1` 冷探 50–90ms，非后端慢，疑浏览器连接池/媒体请求偶发占用。 | 前端对 `/api/3d/status` 增加一次自动重试或 12s 超时后展示「重试检测」按钮（`Studio3D.tsx` 的 `useAsync` 调用/状态条）；owner：studio3d。 |
| QA-3DH-18 | info | 3D 批量渲染 | `批量` / `批量选择` 按钮已随 1:48 构建上线；`three.ts` 的 `/api/3d/render/batch` 在 1:31 加入，服务 2:15 时 uptime≈31min（晚于改动）→ 路由已生效。本轮未跑批量任务以免产生测试数据。 | 下轮或 owner 自测 1 条 mock 批量并清理；QA 关注批量面板的 900px 遮挡与进度 chip。 |
| QA-3DH-19 | info（方法） | QA 脚本 | 本轮修复「3D 状态就绪」竞态：探针前轮询直到状态条离开「正在检测」，失败自动重载最多 3 次；house/3D 截图前 `about:blank` 强制重载消除面板/编辑器状态泄漏。 | 已固化在 `.tmp/qa3d/capture-round4.mjs`，后续沿用。 |

#### 与上轮对比

- **关闭 6 项**（09/05/07/10/04/01）、**源码已改待复拍 1 项**（11）、**仍开 2 项**（06 毛玻璃、12 smoke 数据）、**新发现 1 个 P3**（17 状态请求偶发）+ 2 条 info。
- 深色回归：house/3D 深色复拍（`qa-house-dark.png`、`qa-3d-dark.png`）均真实 `theme=midnight`，结构/间距与浅色一致，无浅色残留；本轮未新开深色问题。
- 无 P1/P2；本组累计 P3 ×10（含仍开 3 项）、info ×7。

#### 剩余 P3 所有者

| 剩余项 | 所有者 | 备注 |
| --- | --- | --- |
| QA-3DH-06 壳层毛玻璃/阴影 | house-ui（`house.css`） | bar/bubble/tools/sound-hint 的 backdrop-filter 与 shadow |
| QA-3DH-12 smoke 测试数据 | 发布流程（数据卫生） | 交付前清 `media_jobs` / `data/media` smoke 产物 |
| QA-3DH-17 3D 状态请求偶发卡住 | studio3d（`Studio3D.tsx`） | 一次重试或超时提示 |
| QA-3DH-11 gallery 密度 | media（`gallery.css`） | 源码已改 220px，待 Round 5 复拍关闭 |

#### 下轮计划（Round 5）

1. 复拍 gallery（浅/深，1600×1000）验证 QA-3DH-11 关闭；顺手复拍 3D 以确认 checklist 收起 + 批量按钮的稳定呈现。
2. 深色 house 气泡/工具条对比度定量、批量面板 900px 遮挡探针（不产生任务）。
3. 若 06/12/17 已修，逐条回归；否则维持清单并收口。

### Round 5（2026-11-24 02:2x）— gallery 复拍 + 批量面板探针（无新 P3）

> 交付图（`progress/qa/house-3d/`）：`qa-gallery.png`、`qa-gallery-dark.png`（1600×1000）。
> 采集：`.tmp/qa3d/capture-round5.mjs`；读取上述 2 张；theme 结束确认 aurora。
> 说明：本轮 gallery 数据已被清理到仅 1 条渲染产出，因此同时验证「单卡片 + 继续创作卡」版式。

#### 回归结论

| ID | 上轮级别 | 本轮结论 | 证据 |
| --- | --- | --- | --- |
| QA-3DH-11 gallery 网格密度 | P3 | **✅ 已关闭** | 1600 下 `grid-template-columns` 实测 5 列 × **244.8px**（上轮 201.7px）；900 下 4 列 ×190.5px（断点 minmax 170）；卡片高 258.9px，媒体加载 1/1，`pageOverflowX=false`。 |
| QA-3DH-12 smoke 测试数据 | P3 | **⬇ 降级 info（改善）** | gallery 已从 6 条 smoke 产出清理到 **1 条**（渲染 1，prompt 为单字符「x」）；3D 历史需下轮复核。发布前仍需 `reset-demo-data` 做最终清理。 |
| QA-3DH-18 批量渲染 | info | **✅ 面板可用（未提交）** | 1600×1800 下批量弹窗 760×458、完整在视口内（`fitsViewport=true`），含「批量场景描述（每行一个，最多 8 条）」textarea、「开始批量渲染」「关闭」；0 任务时提交按钮 disabled；探针前后 `GET /api/3d/jobs` 均为 1 条 → **未产生测试数据**，弹窗可正常关闭。900px 窄屏弹窗遮挡未测（`.overlay .modal` max-width 兜底，风险低）。 |
| QA-3DH-20 | info（观察） | gallery 单卡片态 | 仅 1 个产出时左侧 244.8px 卡片 + 右侧留白，下方新增「继续创作」卡（去图像/视频工作室、打开提示词库 + 产出/提示词计数），版式可接受；深色下卡片 `rgb(28,28,26)`、主按钮反色为浅色，token 跟随正常。 | 无需改动；若要更均衡可让 grid `auto-fit` 拉伸，非阻塞。 |

#### 本轮确认正常

- gallery 浅/深：工具栏（搜索、全部/图像/视频/渲染、厂商/引擎筛选、网格/列表、提示词库、刷新、批量操作）在 1600/900 均不溢出；深色无浅色残留块；卡片标题/徽章「渲染/本地/演示」/引擎·模型行齐全。
- 3D 批量面板未提交任务、关闭正常；服务器 `GET /api/3d/jobs` 前后一致（1 条），无数据污染。
- 所有截图后 theme=aurora，未启停 57301。

#### 与上轮对比

- Round 4 的 2 个「待验证」项（QA-3DH-11 网格、QA-3DH-12 数据）本轮均有结论：11 关闭、12 降级；新增 info 2 条（批量面板可用、单卡片版式）。
- **当前未关闭 P3 仅 2 项**：QA-3DH-06（house 壳层毛玻璃/阴影，owner house-ui）、QA-3DH-17（3D 状态请求偶发卡住 >12s，owner studio3d）；QA-3DH-12 转发布前清理项。
- 本组累计：P3 关闭 8 项 / 仍开 2 项 / info 9 条；无 P1/P2。

#### 下轮计划

1. 若 QA-3DH-06/17 已修 → 各做一次浅/深复拍（每轮 ≤2 图）并关闭；未修则维持文档状态。
2. 复核 3D 历史是否还有 smoke 残留（数据卫生收口）。
3. 按需补 900px 批量弹窗与 3D 历史批量选择的遮挡探针；其余页面组交由对应 QA 代理。

### Round 6（2026-11-24 03:2x）— house/3D 修复回归 + GLB 预览 / 批量历史验收

> 交付图（`progress/qa/house-3d/`，4 张）：`qa-house.png`、`qa-house-dark.png`、`qa-3d.png`、`qa-3d-dark.png`。
> 采集：`.tmp/qa3d/capture-round6.mjs`（CDP 截图 + DOM/计算样式 + 网络阻断重试 + GLB 上传 + 批量取消）；读取 `qa-house.png`、`qa-3d.png` 2 张。
> 环境：dist 1:48 后重建于 03:13、后端 03:16 重启（uptime 1.7min），新批次/模型路由已生效；结束时 theme=aurora。

#### 回归结论

| ID | 上轮 | 本轮结论 | 证据 |
| --- | --- | --- | --- |
| QA-3DH-06 壳层毛玻璃/阴影 | P3 | **✅ 已关闭** | 计算样式：`.house-page-bar` / `.house-bubble` / `.house-tools` / `.house-sound-hint` 的 `backdrop-filter` 全为 **none**；`box-shadow` 仅 `--shadow-sm`（浅 `rgba(24,21,18,.06) 0 1px 2px` / 深 `rgba(0,0,0,.35) 0 1px 2px`）；背景为 `--surface`（浅 `#fff`/深 `rgb(28,28,26)`）。c 截图观感：顶栏与右下工具条为实底白卡，无玻璃感。 |
| QA-3DH-17 3D 状态偶发卡住 | P3 | **✅ 已关闭** | 源码：`fetchJsonWithTimeout(...,8000)` + 失败 500ms 后自动重试 1 次（`Studio3D.tsx:236-310`）；状态条新增「重试检测」按钮与失败说明。网络阻断实测：阻断 `/api/3d/status*` 后共发出 **2 次**请求（自动重试生效），状态条显示「Blender 状态检测失败 … 重试检测」；解除阻断后点「重试检测」→ 状态恢复「演示模式 · 未安装 Blender」。状态条另显示「缓存 · 4s 前」提示，行为正确。 |

#### 新功能验收

| 功能 | 结论 | 证据 / 建议 |
| --- | --- | --- |
| 模型预览 · 空态 | ✅ 通过 | 选择器提示「渲染目录暂无 .glb/.gltf/.obj」；卡内 Empty「还没有可预览的模型」+ 放置路径/上传说明；无 canvas、无请求。 |
| 模型预览 · 上传 OBJ | ❌ **失败（P2）** | 用 CDP 给文件输入选择合法 OBJ 后，卡内报「预览失败：Unexpected token '#', \"# QA test \"… is not valid JSON」。根因：`Studio3D.tsx:835` 从 `previewUrl` 字符串取扩展名，而本地上传得到的是 `blob:` URL（无 `.obj` 后缀），`ext` 被解析成 UUID 片段 → 落入 `else` 分支用 **GLTFLoader** 解析 OBJ 文本。建议：优先取 `previewModel?.ext`（或把 ext 存进 state/查询参数），例如 `const ext = (previewModel?.ext ?? previewUrl.split('?')[0].split('.').pop() ?? '').toLowerCase()`，并把它加入 effect 依赖；修复后顺带用同样方式验证本地 `.glb`。 |
| 模型预览 · 重置视角 / 下载 | ⚠️ 部分通过 | 「重置视角」按钮存在且可点（无 JS 异常），「下载查看」为 `blob:` href + `download="qa-cube.obj"` 正常；但预览失败态下 canvas 为空，重置视角无实际效果。`performance` 中 `/api/assets`、`/api/upload` 请求 **0 次** → 本地上传确实不上传服务器，符合设计。 |
| 批量渲染 · 提交 / 历史列表 | ✅ 通过 | `POST /api/3d/render/batch` 2 条 → 200 返回 `batchId` + 2 个任务；`GET /api/3d/batches` 行含 `成功 2/2（完成 2）`；UI 批量弹窗出现「最近批次（内存保留 10 批）」+ 行 `981d4507 | 刚刚 · 演示 · 成功 2/2（完成 2）` + 「查看」，历史列表正常。 |
| 批量渲染 · 取消 | ✅ 通过（API） | 首次尝试因**QA 自己的请求**带 `Content-Type: application/json` 但空 body 被 Fastify 400 拒（FST_ERR_CTP_EMPTY_JSON_BODY），非应用缺陷；改用与前端一致的 `POST`（无 body）→ 200 `{ok:true,canceled:1}`，批次记录 `canceled:true`，剩余 queued 任务置 canceled。UI「取消后续」按钮仅在运行中出现（源码 `Studio3D.tsx:1983`），演示模式瞬间完成故未在 UI 捕捉。 |

#### 三档探针（1600 / 1440 / 900）

- **3D**：`pageOverflowX=false`、`contentOverflowX=false`（三档）；「生成脚本」按钮首屏均可见（y=816.5 / 816.5 / 916.4，+34 ≤1000）；引导卡高度 **195.7 / 195.7 / 300.5**（1600/1440 ≤200 ✓，**900 超 200**，见 QA-3DH-22）；卡片 6 张（状态条/引导/构思/脚本/结果/模型预览/历史中的 6 个 `.card`），无文本裁切。
- **house**：三档 `pageOverflowX=false`、舞台 ratio 1.778；顶栏 46 / **82** / 82px（1440 起换行，见 QA-3DH-23），气泡→工具条间距 14 / 14 / 22px（≥20 仅 900 达标；1600/1440 为默认短气泡位置，长文案压测在 R4 已 30px）。
- **深色一致性**：house/3D 均 `theme=midnight`、无 blur、阴影为深色 token、`--surface` 背景；3D 引导卡/生成按钮/模型卡布局与浅色一致。

#### 新发现

| ID | 级别 | 位置 | 现象 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-3DH-21 | **P2** | `Studio3D.tsx:835` 模型预览 | 本地「上传模型」后的 `.obj/.glb/.gltf` 预览必然失败：`blob:` URL 无扩展名 → 走 GLTFLoader。 | 用 `previewModel.ext` / 状态保存的 ext 决定 loader；修复后浅/深各复拍 GLB 卡一次。owner：studio3d。 |
| QA-3DH-22 | P3 | 3D 引导卡（900px） | 900 下引导卡 **300.5px > 200px** 验收线（1600/1440 已 195.7px）；3 步在窄屏竖排撑高。 | ≤940px 隐藏步骤描述或 2 列压缩；owner：studio3d。 |
| QA-3DH-23 | P3（观察） | house 顶栏（1440） | 新增「铺满」+ 主题名后，顶栏在 1440 由 46px 换行成 **82px**（1600 仍 46，900 82）；无重叠/溢出，舞台间距仍 23px+。 | 可隐藏副标题或缩 gap 保持 1440 单行；owner：house-ui。 |
| QA-3DH-12 | info（发布前） | 3D 历史 | 截图仍见 2 条「冒烟测试渲染」历史（非本轮产生）；发布前清 `media_jobs`/`data/media`。 | 数据卫生，非代码缺陷。 |

#### 清理与残留

- 本轮自测批量任务 **4 个**（2 个首批 + 2 个取消测试）均已 `DELETE /api/media/jobs/:id` 清理，activities 删除 5 条；`GET /api/3d/jobs` 回到基线 2 条（非本轮产生）。
- **已知残留**：`/api/3d/batches` 的批次记录保存在服务内存（最多 10 批，无删除接口），QA 产生 2 条空批次记录（任务已删），重启 57301 后清空；建议后续加 TTL 或删除接口。
- 未改源码、未启停 57301；结束时 theme=aurora、health ok。

#### 与上轮对比 / 剩余

- Round 5 → 6：**关闭 2 项**（QA-3DH-06、QA-3DH-17）；**新开 2 项**：QA-3DH-21（P2，GLB 本地预览 loader 误判）、QA-3DH-22（P3，900 引导卡 >200）；QA-3DH-23 观察 1 条；QA-3DH-12 维持发布前清理。
- **本组未收口**：剩余 **P2 ×1（studio3d）+ P3 ×2（studio3d / house-ui）** + 1 条发布前数据清理；无 P1。
- 下轮：GLB 修复后用浅/深各 1 张复拍关闭 QA-3DH-21；顺带 900 引导卡与 1440 顶栏回归，若全闭则写「本组收口」。

### Round 7（2026-11-24 04:2x）— 收口回归：GLB 本地上传 / 900 引导卡 / 批次 TTL·删除

> 交付图（`progress/qa/house-3d/`，4 张更新）：`qa-3d.png`（含本地上传立方体预览）、`qa-3d-dark.png`、`qa-house.png`、`qa-house-dark.png`；本轮读取 `qa-3d.png` + `qa-house.png`（2 张）。
> 采集：`.tmp/qa3d/capture-round7.mjs` + `.tmp/qa3d/batch-ttl-delete-round7.mjs`（一次性）。
> 环境：`dist` 04:17 构建（含 `Studio3D.tsx` 03:53 / `studio3d.css` 03:50 修复）；后端 04:23 重启（uptime 6min），03:46 的 `three.ts` 批次 TTL/删除接口已生效。

#### 回归结论

| ID | 上轮 | 本轮结论 | 证据 |
| --- | --- | --- | --- |
| **QA-3DH-21** GLB 本地上传预览 | P2 | **✅ 已关闭** | CDP 选择 `.tmp/qa3d/qa-cube.obj` → 模型卡出现真实 WebGL canvas（**1240×418**）+ 徽标「拖拽旋转 · 滚轮缩放 · 右键平移」，**无「Unexpected token」错误**；「重置视角」点击后 canvas 重新初始化且仍正常（badge 保留、无报错）；「下载查看」为 `blob:` href + `download="qa-cube.obj"`；网络探针 `/api/assets|/api/upload` 请求 **0 次**（本地预览不上传服务器）。根因修复位：`previewModel?.ext || extFromUrl` 选 loader（`Studio3D.tsx:851`）。 |
| **QA-3DH-22** 900px 引导卡高度 | P3 | **✅ 已关闭** | 引导卡高度 **1600=195.7 / 1440=195.7 / 900=174.1px**，三档均 **≤200px**；900 下 3 步保持并排（2 行 clamp，步骤正文仍可见 3/3）；「生成脚本」首屏可见（900 y=790.1）；`pageOverflowX/contentOverflowX=false`。 |
| **批次历史 TTL / 删除** | 上轮残留 | **✅ 通过** | 源码：`BATCH_HISTORY_TTL_MS = 2h` + `purgeBatchHistory()`（写入/读取时清理，`three.ts:317-332`）+ 新增 `DELETE /api/3d/batches/:batchId`。实测：创建 2 条批次 → `GET /batches` 1 条；UI「最近批次」行显示「成功 2/2（完成 2）」，删除按钮 title=「从历史列表删除（服务端另有 2 小时 TTL 自动清理）」；`DELETE` 返回 `{ok:true,removed:1}`，再查 **0 条**；任务记录按设计保留在 `media_jobs`（随后已清理）。TTL **2h 自然过期**无法在分钟级实测，仅源码级确认；删除路径已运行验证。 |
| **QA-3DH-23** house 1440 顶栏换行 | P3 观察 | **仍为 P3 观察（接受）** | 确认依旧 1600=**46px** / 1440=**82px** / 900=**82px**；顶栏为实底 `--surface`、chip「当前主题 · 大肥鱼的小屋」正确、无横向溢出、与舞台无重叠（安全区保留）。结论：作为 P3 观察接受，不阻塞交付；如需单行可隐藏副标题或缩 gap。 |
| QA-3DH-12 smoke 数据 | 发布前清理 | **✅ 已消解** | 本轮采集时 3D 历史为空（`jobsBefore=0`），无「冒烟测试渲染」残行；`/api/3d/batches` 也为空。 |

#### 三档探针（1600 / 1440 / 900）

- **3D**：引导卡 **195.7 / 195.7 / 174.1px**；「生成脚本」首屏可见 816.5 / 816.5 / 790.1（+34 ≤1000）；`pageOverflowX=false`、`contentOverflowX=false`；卡片 6 张、状态条正常（缓存提示正常）。
- **house**：顶栏 46 / 82 / 82px；舞台 16:9（ratio 1.778）；`pageOverflowX=false`；chip 主题名正确。
- **深色一致性**：`qa-3d-dark.png` / `qa-house-dark.png` 均 `theme=midnight`；3D 引导卡 195.7、生成按钮可见、无溢出；house 顶栏 46px 实底，与浅色结构一致。

#### 清理与残留

- 验证产生的 2 个批量任务 + 4 条 activities 已清理（`DELETE /api/media/jobs/:id` + DB 定向删除）；`/api/3d/batches` 恢复 `[]`，`jobs` 回到基线（0→0；复测批次前 1→1）。
- 未改源码、未启停 57301；结束时 `theme=aurora`、health=200。截图脚本与 OBJ fixture 留在 `.tmp/qa3d/`（一次性，最终清理时统一删）。

#### 与上轮对比 / 收口声明

- Round 6 → 7：**关闭 2 项**（QA-3DH-21 P2、QA-3DH-22 P3）+ 批次 TTL/删除通过 + smoke 数据消解；无新增 P2/P3。
- **本组收口（剩 P3 观察）**：仅保留 **QA-3DH-23**（house 顶栏 1440 换行 82px，已确认接受，owner=house-ui 可选优化）；TTL 2h 自然过期待长期观察；无 P1/P2 未关闭。
- 后续如需复跑：`node .tmp/qa3d/capture-round7.mjs`（浅/深 4 图 + 三档探针），读图仍 ≤2 张/轮。

---

# QA · 文档 / 代码 / 对话 / 画廊（owner: restyle-docs · 视觉 QA 子代理）

> **白名单小节**：本节只记录 `#/docs`、`#/code`、`#/chat`（含联网创作卡片可见性）、`#/gallery`。
> 方式：**只读源码** + Edge/CDP 截图 + 文本探针；不改源码、不启停 57301。每轮读图 ≤2 张。
> 最近更新：2026-11-23 23:5x（本轮 4 轮，含浅色/深色基线）。
> 截图：`progress/qa/qa-{docs,code,chat,gallery}.png` 与 `…-dark.png`（1600×1000，Edge CDP）
> 探针：`.tmp/qa/probe-docs-code-chat-gallery.json`（盒模型/横向溢出/关键元素）、`.tmp/qa/probe-qa-details.json`（页内细节，纯文本）
> 采集脚本：`.tmp/qa/capture-qa-docs.mjs`、`.tmp/qa/probe-qa-dcg.mjs`（临时工具，不进源码）
> 关联既有结论：QA-VIS-04/11（对话 `???` 测试会话）、QA-VIS-14（`--text-3` 对比度）、QA-VIS-15（`agent-mode-bar` 对比度）在本节页面同样复现，不重复计数。

## 1. 结论总览

| 页面 | 浅色 1600 | 深色 1600 | 结论 |
| --- | --- | --- | --- |
| 文档 `#/docs` | ✅ 通过（P3×3） | ✅ 通过（无浅色残留） | 空态版式正常；上传区 hint 居中折行参差、底部 296px 留白 |
| 代码 `#/code` | ✅ 通过（P3×1） | ✅ 通过（无浅色残留） | 空态三列底边参差 + 下半页 482px 留白 |
| 对话 `#/chat` | ✅ 通过（P3×1） | ✅ 通过（无浅色残留） | **联网创作三处入口均可见**；测试会话 `???` 未选中（继承 QA-VIS-04/11） |
| 画廊 `#/gallery` | ✅ 通过（P3×2） | ✅ 通过（无浅色残留） | 4 个产出正常、无破图；卡片偏小 + 底部 542px 留白；页脚暴露 API 路径 |

探针公共结论（浅/深完全一致）：`pageOverflowX=false`（4 页 `docScrollW=1600`、`content.sw=cw=1368`）、`bootError=""`、4/4 画廊缩略图 `complete && naturalWidth>0`、`overflowEls=[]`（对话 `conv-preview` 的 `sw=1111/cw=223` 是 `text-overflow: ellipsis` 预期截断，非溢出缺陷）。深色卡片底色 `rgb(28,28,26)`、页面底 `rgb(20,20,19)`，主题切换即时生效。

## 2. Round 1（23:44 采集 / 23:46 读图）— 对话 + 文档基线

读取：`progress/qa/qa-chat.png`、`progress/qa/qa-docs.png`（2 张）。

### 问题清单

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-DCG-01 | **P2（继承 QA-VIS-14）** | `docs-code.css` `.dropzone-hint`、`.code-status`；`Chat.tsx` composer placeholder / `.agent-mode-bar` 描述；`Gallery.tsx` 页脚 | 探针取色：docs 上传提示 `rgb(165,160,153)`（= `--text-3`）在 `--surface-2 #f1efec` 上 ≈**2.3:1**（浅）、深色 `#6d6963` 在 `#232322` ≈**2.9:1**；均为 11.5px 小字，低于 AA 4.5:1。同类实例遍及 4 页 muted 文本。 | 与 QA-VIS-14 合并修：core owner 调 `app.css` token（浅 `--text-3`→`#6e6a63`、深 `#918c85`），页面 CSS 无需改。 |
| QA-DCG-02 | P3（排版） | `Docs.tsx` 上传卡 `.dropzone-hint` | 居中折成 3 行，末行仅「地完成，不上传云端；老版 .doc/.xls/.ppt 请先另存为新格式。」，左右参差；文案偏长。 | `docs-code.css .dropzone-hint { text-wrap: balance }`（或 `text-align:left` 后保留区块居中），同时把文案压成一句「本地解析，不上传云端；老版 Office 请另存为新格式」。 |
| QA-DCG-03 | P3（留白/对齐） | `#/docs` 左右分栏空态 | 左列底边 y=628、右列 y=704 不齐；`contentBottomGap=296px`；`文档预览` 空态卡 234px vs `上传文档` 221px。 | `docs-code.css .docs-split > .stack` 允许拉伸：`.docs-split { align-items: stretch }` + 右侧预览卡 `flex:1` 吸收剩余高度；或给空态卡统一 `min-height`。 |
| QA-DCG-04 | info（通过） | 对话 · 联网创作 | 三处入口均 `visible=true`：`.agent-mode-bar`（y=164 h=35，「联网创作模式 · 可点此切回普通对话」）、`.card.agent-welcome-example`（「联网创作示例」+「自动识别」chip）、composer `.agent-mode-chip`（「联网创作·自动」）。浅色下对比度正常（提示条 accent 文字 3.97:1 属 QA-VIS-15 已记录）。 | 无需改动；联网创作**运行态**卡片（`.agent-run`/`data-testid=agent-run-card`）本轮为 0（无运行中任务），列入覆盖缺口。 |
| QA-DCG-05 | P3（数据卫生，继承 QA-VIS-04/11） | 对话左侧 `conv-item` | 仅有 1 个会话：标题「???」、预览为深雪测试消息、时间「2 小时前」；`active=false`（未自动选中），主区显示 hero 空态，易被误判为「会话丢失」。 | 发布前跑 `scripts/reset-demo-data.mjs`；Chat 初始化默认选中最近会话；服务端标题兜底「新对话」。属 core/Chat owner。 |

本轮确认正常：docs 4 卡（上传/列表/预览/动作）、`.empty` 虚线空态、`开始摘要` 禁用态、动作按钮选中 `摘要` 墨黑、模型 `.select`；chat hero 5 卡（4 提示 + 联网创作示例）、工具栏双行、composer 禁用发送、侧栏「新对话」主按钮；两页无横向溢出、无乱码。

## 3. Round 2（读图 2 张）— 代码 + 画廊基线

读取：`progress/qa/qa-code.png`、`progress/qa/qa-gallery.png`（2 张）。

### 问题清单

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-DCG-06 | P3（留白/网格） | `#/code` 空态三栏；`docs-code.css .code-workbench` | 卡片底边参差：工作区 y≈494 / 编辑器+运行输出 y≈518 / AI 助手 y≈410；`contentBottomGap=482px`，下半页大片空白（深色下更显空）。 | 给 `.code-workbench { min-height: calc(100vh - 176px) }` 并让中列 `.stack` 的「运行输出」卡 `flex:1`（或 `align-content:start` + 三列卡片 `min-height` 对齐）；空态可加「最近文件 / 示例」占位。属 docs-code owner。 |
| QA-DCG-07 | P3（密度/留白） | `#/gallery` 网格区 | 4 个产出卡片宽约 196px（1600 宽下首行只占左 1/2），`gridRect h=227`，`contentBottomGap=542px`；卡片偏小、下方大面积空。 | `Gallery.tsx` 网格 `minmax(220px, 1fr)` 起步（大屏 5-6 列更饱满），或空区加「生成更多 / 最近提示词」引导；`align-content:start` 保持顶部对齐。属 media-lab owner。 |
| QA-DCG-08 | P3（文案） | `Gallery.tsx` 页脚 | 页脚文案「共 N 个产出 · 数据来自 /api/media/gallery」把内部接口路径暴露给最终用户。 | 改为「共 N 个产出 · 本地生成物」；接口路径仅 dev 模式或 `title` 提示。 |
| QA-DCG-09 | info（通过） | 画廊筛选/视图 | 筛选条完整：搜索框、类型 chips（全部/图像/视频/渲染 + 计数）、厂商/引擎 `.select`、网格/列表/提示词库/刷新、全选/清空/删除所选、卡片 hover 信息；缩略图 SVG 正常加载，无破图。 | 无（列表视图、提示词库、预览弹窗未在本轮图像覆盖，列入缺口）。 |

本轮确认正常：代码页三栏结构、路径输入 + 上级按钮、`.empty` 两处空态、终端深色语义块、AI 面板 5 动作按钮（解释选中墨黑）、模型选择；画廊筛选条与卡片信息层级、批量操作区；均无横向溢出。

## 4. Round 3（读图 2 张）— 深色：文档 + 画廊

读取：`progress/qa/qa-docs-dark.png`、`progress/qa/qa-gallery-dark.png`（2 张）。

### 新问题 / 观察

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-DCG-10 | P3（深色可读性，合并 QA-DCG-01） | 深色 docs hint / gallery 页脚 / 排序副文案 | 深色下 `--text-3` 在 `--surface-2` 上仅 ≈2.9:1，hint 与页脚显得发灰；浅色同源问题已在 QA-DCG-01 记录。 | 同 QA-DCG-01（改全局 token），无页面级修复。 |
| QA-DCG-11 | info（通过） | 深色 docs / gallery | 无浅色残留块：卡片 `#1c1c1a`、页面 `#141413`、虚线空态边框随主题、`开始摘要` 禁用态、`.empty` 图标、画廊筛选条/缩略图卡片边框均正常；缩略图本身为亮色作品内容（非主题缺陷）。 | 无需改动。 |

对比上一轮（Round 2 → 3）：未出现深色回退；文档/画廊深浅结构一致（Box 模型无变化），未新增独立问题。

## 5. Round 4（读图 2 张）— 深色：代码 + 对话

读取：`progress/qa/qa-code-dark.png`、`progress/qa/qa-chat-dark.png`（2 张）。

### 新问题 / 观察

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-DCG-12 | P3（深色可读性，合并 QA-DCG-01） | 深色 code 路径 placeholder / `.code-status`；chat composer placeholder / `.agent-mode-bar` 描述 | 深色下 11-11.5px 文本仍为 `--text-3`（≈3.1:1），placeholder 与状态行偏暗；`联网创作` 提示条正文（warn-soft 之上）同 QA-VIS-15。 | 同 QA-DCG-01；`agent-mode-bar` 正文可换 `--text-2`（QA-VIS-15 同款建议）。 |
| QA-DCG-13 | info（通过） | 深色 code / chat | 无浅色残留：代码编辑器/卡片/终端/侧栏全部随主题；`创建示例文件` 主按钮反色正常；chat hero、模式条、composer、侧栏选中项、桌宠浮层均正常；`agent-mode-chip` 可见。 | 无需改动。 |

对比上一轮（Round 3 → 4）：深浅两套下 4 页结构一致；未发现新的 P1/P2 独立问题；P2 仅剩继承的全局 `--text-3` 对比度（QA-VIS-14）。

## 6. 覆盖缺口与下一轮计划

覆盖缺口：
1. **有数据态未覆盖**：当前 `docs=0`、`workspace` 为空，上传/解析/预览/流式摘要结果、编辑器打开文件/运行输出/AI 补丁结果均只有空态截图（历史证据见 `progress/pages/docs.png`、`code.png` 与本文件上一 owner 的截图，非本轮 1600×1000）。
2. **联网创作运行态**未触发：`.agent-run`/`data-testid=agent-run-card` 为 0；仅确认静态三入口可见。
3. 画廊：列表视图、提示词库、图片预览弹窗未做本轮图像/探针覆盖。
4. 对话：已有会话消息态未覆盖（`msgCount=0`，hero 空态）。

下一轮（Round 5）计划（需 lead 确认是否允许创建并清理临时数据，不碰源码）：
1. `POST /api/docs/paste` 建一份临时文档 → 拍「预览 + 动作 + 流式摘要结果」浅/深各 1 张，拍完 `DELETE /api/docs/:id`。
2. `PUT /api/code/file` 建 `qa_round5.js` → 打开 `#/code?path=qa_round5.js`，点「运行」+「解释当前文件」，拍浅/深各 1 张，拍完删除。
3. 画廊点开「预览」弹窗，拍浅色 1 张；联网创作用 `scripts/smoke-agent.mjs --no-network` mock 跑一次运行态再拍。
4. 若 lead 要求，另加 1440×900 / 900px 窄屏探针（不增图片预算）。

## 7. 本轮收口声明

- 未修改任何源码；仅新增 `progress/qa/qa-{docs,code,chat,gallery}*.png`（8 张）、`.tmp/qa/*` 探针脚本与 JSON，以及本节内容。
- 截图主题流程：`PATCH /api/settings {"theme":"midnight"}` 拍深色 → finally `{"theme":"aurora"}`；已确认 `GET theme=aurora`。
- 未启停 57301；`GET /api/health` → `ok`。
- `qa-chat.png` / `qa-chat-dark.png` 由本节刷新（与上一 owner 同位置、同命名）；其余文件未覆盖。

## 8. Round 5（2026-11-24 0:04–0:06）— 文档「有数据态」：预览 + 流式摘要结果

临时数据：`POST /api/docs/paste` 建 `QA-R5-临时文档.md`（537B/248 字，拍完已删）。另存在其它 agent 的 `联网创作-95式-*.md`（未动）。
读取：`.tmp/qa/qa-docs-result.png`、`.tmp/qa/qa-docs-result-dark.png`（2 张，1600×1100）。

### 新问题 / 观察

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-DCG-14 | P3（控件一致性） | `Docs.tsx:924` 结果卡工具行 + `docs-code.css .dc-export-select` | 新增「导出格式」`.select.dc-export-select`（26px、1px `--line-strong`）与两个 ghost 按钮并排时边框过淡，浅/深色下都更像纯文本；`:focus` 外环存在但常态无 affordance。 | 保持 26px 高度，但常态边框加深（`border-color: var(--line-strong)` 已是；可改 `--line-strong` 或外层 `background: var(--surface-2)`），或改为「导出 ▾」按钮 + 菜单；属 docs-code owner。 |
| QA-DCG-15 | P3（可滚动性提示） | `docs-code.css .doc-text`（预览区） | 预览固定 `max-height: 36vh`（1100 高时 ≈396px），1905 字文档在框内**内部滚动**；因未超 `PREVIEW_CHARS=8000` 不出现「展开全文」，截图上看不到滚动条（headless `--hide-scrollbars`）。真实浏览器有细滚动条，可接受但无提示。 | 可选：预览框底部加渐隐遮罩；或 `max-height: 42vh`；非阻塞。 |
| QA-DCG-16 | info（通过） | 文档有数据态 | 列表 2 行（选中白底+细线+极轻阴影）、`.doc-icon` MD、预览 MD 等宽 12px + surface-2、动作按钮/模型选择器、流式摘要完成（`摘要 / 1,159 tokens / 演示引擎 · Nest Pro` chips，`dc-caret` 结束后消失）、导出格式 3 项（md/txt/json）；深浅色一致，无横向溢出。 | 无需改动。 |

对比上一轮（Round 4 → 5）：空态结论不变；有数据态首次覆盖，未发现 P1/P2 独立问题，仅 2 条 P3。

## 9. Round 6（0:08–0:10）— 代码「有数据态」：编辑器 + 运行输出 + AI 结果

临时数据：`PUT /api/code/file qa_r5.js`（215B，拍完已删）。读取：`.tmp/qa/qa-code-run.png`、`-dark.png`（2 张，1600×1500）。

### 新问题 / 观察

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-DCG-17 | P3（横向可读性） | 代码页右栏 `.ai-result .md pre`（`docs-code.css` 未覆盖，走 app.css `.md pre`） | 336px 右栏内 AI 结果的代码块横向溢出（`overflow:auto`），1600 宽下需横向滚动；截图右侧像被裁切，只在 hover 出现「复制」按钮。 | 可选：`.code-ai-col .md pre { font-size: 11.2px }`；或在 AI 结果卡加「展开/复制」整块操作；属 docs-code owner。 |
| QA-DCG-18 | P3（超大视口留白） | `docs-code.css .code-editor`（`height:34vh`） | 1600×1500 下编辑器高 510px 而内容仅 4 行，出现大面积空白；1000 高视口无此问题。 | 可选：`height: clamp(320px, 34vh, 460px)` 或按内容 `rows` 自适应；非阻塞。 |
| QA-DCG-19 | info（通过） | 代码有数据态 | 文件树选中行白底细线、编辑器等宽 12.5px、`保存`（禁用）/`运行`（墨黑）层级、运行成功 chip `退出码 0 · 60ms`、终端深色语义块、`复制/清空` ghost、AI「解释」结果 Markdown + 「分析类结果」提示条、无补丁时不渲染空 patch-box；深浅色一致，无横向溢出。 | 无需改动。 |

对比上一轮（Round 5 → 6）：两页有数据态均正常；新增的「运行输出复制」「补丁提示条」等功能与 v2 视觉兼容。

## 10. Round 7/8（0:17–0:21）— 刷新基线 + 深色复核（防源码漂移）

原因：Round 1/2 截图（23:44）早于 `Chat.tsx`（23:57）、`Gallery.tsx`（23:45:30）的改动；`dist` 于 0:14:35 重建后重拍整套。
读取：刷新后的 `progress/qa/qa-code.png` + `qa-code-dark.png`（Round 7，2 张）、`qa-chat.png` + `qa-chat-dark.png`（Round 8，2 张）。

### 新问题 / 观察

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-DCG-20 | info（无回归） | 刷新后的 code / chat | 与 Round 2/4 一致：无新视觉缺陷；代码页 482px 留白（QA-DCG-06）、对话「???」未选中（QA-DCG-05）、`--text-3` 低对比（QA-DCG-01/12）均仍在。 | 无新增；沿用对应建议。 |
| QA-DCG-21 | info（时机） | 构建/源码时间差 | 重拍时 `dist`=0:14:35，而 `Code.tsx` 于 0:16:08 又被 docs-code owner 修改 → 当前 `qa-code*.png` 反映 0:14 构建，可能落后 1 个小版本；本轮未再触发 build（QA 只读约定）。 | 下一轮在 docs-code owner 停手并重建后再重拍 code/chat；或由 lead 统一构建后通知 QA 复拍。 |

对比上一轮（Round 2/1 与 7/8）：重拍无回退；对话联网创作三入口在刷新版仍可见（`agent-mode-bar` / `agent-welcome-example` / composer chip）。

## 11. 第二轮收口（本轮累计）

- 累计读图：8（Round 1-4）+ 2（Round 5）+ 2（Round 6）+ 4（Round 7/8）= **16 张，均 ≤2 张/轮**；另有文本探针若干（不占图片预算）。
- 交付截图：`progress/qa/qa-{docs,code,chat,gallery}.png` 与 `…-dark.png`（1600×1000，0:17 版，最新构建）；有数据态分析图在 `.tmp/qa/qa-docs-result*.png`、`.tmp/qa/qa-code-run*.png`（1600×1100/1500）。
- 未修改源码；临时数据（1 文档 + 1 工作区文件）已清理；主题 finally 恢复 `aurora`；未启停 57301。
- 剩余覆盖缺口：画廊列表/提示词库/预览弹窗、对话已有消息态、联网创作运行态卡、900px 窄屏、Docs/Code 有数据态在 1000 高视口的首屏构图。
- 下一轮计划：画廊三态（列表/提示词库/预览弹窗）浅色截图各 1 张（读 2 张/轮）+ 对话点开会话后的消息态浅/深；联网创作用 `scripts/smoke-agent.mjs --no-network` mock 跑一次运行态。

---

# QA · 图像 / 视频 / 画廊 / 小屋（owner: qa-media · media 组视觉 QA 子代理）

> **白名单小节**：只覆盖 `#/image`、`#/video`、`#/gallery`、`#/house`。
> 方式：**只读源码** + Edge/CDP 截图 + DOM 文本探针；不改源码、不启停 57301；每轮读图 ≤2 张。
> 产物目录：`progress/qa/media/`（2026-11-24 起本组专用；`progress/qa/` 根目录的旧图已被其他 agent 覆盖，不再作为 media 组基线）。
> 截图：`qa-image.png` / `qa-video.png` / `qa-gallery.png` / `qa-house.png` + `…-dark.png`（1600×1000，浅色 aurora / 深色 midnight，拍完恢复 aurora）。
> 探针：`.tmp/qa/probe-media-round<N>.json`（盒模型/溢出/数量）、`.tmp/qa/probe-media-interactions.json`（模板/recommended/筛选/预览）、`.tmp/qa/probe-ref-jobs.json`（深链专项）。
> 采集脚本：`.tmp/qa/capture-media-qa.mjs`、`.tmp/qa/probe-media-interactions.mjs`、`.tmp/qa/probe-ref-jobs.mjs`（临时工具，不进源码）。
> 关联既有结论：画廊相关 `QA-DCG-07`（页脚暴露内部接口）、`QA-DCG-08`（底部大留白）由本节复核并归口 media-lab；深色 `--text-3` 对比沿用 `QA-VIS-14`。

## 1. 结论总览（Round 1 · 2026-11-24 00:38 复拍）

| 页面 | 浅色 1600 | 深色 1600 | 结论 |
| --- | --- | --- | --- |
| 图像 `#/image` | ✅ 通过（P3×3，CTA 不被遮挡） | ✅ 通过（同构，低对比沿用全局 token） | ComfyUI 引擎条 99px、套用推荐后 +49px，主按钮仍完整在视口（y 840→928 / 1000） |
| 视频 `#/video` | ✅ 通过（P3×2） | ✅ 通过 | SVG 分支 `<img>` 正常（1280×720）；页高 827，无溢出；帧率 hint 换行待修 |
| 画廊 `#/gallery` | ⚠️ 通过但有 P2/P3（QA-DCG-07/08 复现） | ⚠️ 同浅色 | 6 卡单行 201.7px/列、底部留白 **542.2px**、页脚仍暴露 `/api/media/gallery` |
| 小屋 `#/house` | ✅ 结构通过（待读图确认顶栏压字） | ✅ 通过 | 默认舞台 1600×900=16:9 精确；`?wallpaper=1` 全屏 1600×1000(1.6) 且隐藏顶栏 |

公共探针（浅+深）：4 页 `documentElement.scrollWidth=1600/1600`（**无横向溢出**）、控制台 error 0、`data-theme` 与预期一致（8/8 张 `themeOk=true`）。

## 2. Round 1（2026-11-24 00:38，build 00:27）— 刷新基线复拍

读取：`progress/qa/media/qa-gallery.png`、`progress/qa/media/qa-image.png`（2 张）。
探针：CTA/盒模型 `.tmp/qa/probe-media-round2.json`；交互 `.tmp/qa/probe-media-interactions.json`；深链 `.tmp/qa/probe-ref-jobs.out.txt`。

### 新问题 / 观察

| ID | 级别 | owner | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- | --- |
| QA-MEDIA-04 | **P2（深链失效）** | media-lab（+ core/agent） | `Gallery.tsx` 未解析 `?job=`；`AgentRunCard.tsx` L358 跳 `/gallery?job=` | 打开 `#/gallery?job=<id>` 后：hash 保留、`cards=6`、`previewOpen=false`、`selectedCards=0` —— 用户从「查看作品」进来没有任何定位/高亮。 | `Gallery.tsx` 读取 `params.get('job')` 后 `setPreviewKey` 打开对应产出（或筛选到该 job 并滚动高亮）；或把 AgentRunCard 跳转改成 `/image?job=`（图像页已支持）。 |
| QA-MEDIA-01 | P2（留白，QA-DCG-08 复现） | media-lab | `Gallery.tsx` 页面 / `gallery.css .gallery-page` | 6 卡仅 1 行 385px 高，`content.bottom - page.bottom = 542.2px` 空白（截图 458→1000 全空）。 | 低条目态给「空区引导」：如页脚上方加「继续创作」卡（跳图像/视频）+ 最近作品 or 提示词库入口；或 `.gallery-page{min-height:100%}` + 底部引导块，避免大块留白。 |
| QA-MEDIA-02 | P3（文案，QA-DCG-07 复现） | media-lab | `Gallery.tsx` L512-513 `.gallery-footnote` | 页脚 `共 6 个产出 · 数据来自 /api/media/gallery` 把内部接口暴露给最终用户。 | 改「共 6 个本地生成物」或「共 6 个产出 · 本地存储」；接口路径只在 dev/title。 |
| QA-MEDIA-03 | P3（密度，QA-DCG-08 关联） | media-lab | `gallery.css` L89-93 `.gallery-grid` | `minmax(188px,1fr)` 在 1280 内容宽下出 6 列，实测卡宽 **201.7px**（截图中标题/元信息很快截断）。 | 采纳 lead 建议 `minmax(220px,1fr)`（→5 列≈244.8px）或 4 列；同步 ≤760px 断点保持 160px。 |
| QA-MEDIA-05 | P3（冗余信息） | media-lab | `ComfyPanel.tsx` `.comfy-offline` 渲染条件；Image/Video 表单顶部 | 引擎条已显示「ComfyUI 未检测到设备」，下方又出现虚线块「ComfyUI 离线 参数区仍可用 · 启动指引」（42px，两处重复），增加左栏高度。 | offline 时只保留其一：把「启动指引」收进 popover/details 或放进 `.comfy-bar` 的离线 chip tooltip；默认不渲染 `.comfy-offline` 摘要块。 |
| QA-MEDIA-06 | P3（对齐） | media-lab | `Video.tsx` L578 帧率 `Field hint` | hint「1–60，ComfyUI 模板 {{FPS}} 会用它」只在右列下方换行成 2 行，导致「时长/帧率」行高不一致（截图 690–720 双行，左列下方空）。 | hint 移到 `.media-params` 外层（整行 `.field-hint`）或用输入框 `title`；或两列都带等高 hint。 |
| QA-MEDIA-07 | P3（截断） | media-lab | `Image.tsx` `.media-note` 引擎提示 | 演示引擎提示被省略号截断（「…并标注『演示模式』，…」），无展开入口；ComfyUI 选中时同样会截断长说明。 | 去掉 line-clamp 或加 `title`/「详情」popover；或按 provider 精简为 1–2 行短句。 |
| QA-MEDIA-08 | P3（层级） | media-lab | `Image.tsx` L537 / `Video.tsx` L526：`ComfyEngineBar` 在 `.media-form` 第一项 | 引擎状态条位于标题为「生成参数」的卡片内顶部，信息层级高于提示词；ComfyUI 面板与参数表单位于同一视觉层级。 | 移到卡片外（`.media-pane` 顶部状态条）或默认折叠为一行，展开再显示模板/工作流。 |
| QA-MEDIA-09 | P3（技术文案） | media-lab | `ComfyPanel.tsx` `.comfy-bar` 行 | 状态文字「显存 — · ckpt 0 · 队列 0/0」对普通用户不可读，11.5px `--text-3` 对比也低。 | 界面用「未检测到显卡 / 未加载模型」；队列 >0 时才显示 `0/0`；原始值放 tooltip。 |
| QA-MEDIA-10 | P3（深色对比） | core（app.css token） | 深色 `.comfy-bar` 次文本 / `.media-note` / gallery 页脚 | 深色 `--text-3` 在 `--surface-2` 上约 2.9:1（沿用 QA-VIS-14 / QA-DCG-01），本轮不重复计数。 | 同全局 token 修复；页面级无需改。 |
| QA-MEDIA-11 | info（通过） | — | 图像页 ComfyUI 推荐链路 | 选模板 `sdxl-t2i` 后显示「12 个占位符 · 纯文生图 … 推荐 1024×1024 · 28 步」；点「套用推荐」→ 宽高 1024、步数 28、CFG 7、batch 2，toast「已套用推荐参数…」；engine bar 99→148.3px，主按钮 889.6–927.6 **仍在视口内**。 | 无。 |
| QA-MEDIA-12 | info（通过） | — | 深链 / 参考图 | `#/image?ref=/media/...svg` → refThumbs=1 且缩略图 src 正确；`#/image?job=j_...` → 舞台载入该任务（prompt 不填充，符合「查看作品」语义）；画廊卡片 hover「参考」（title=用作图像参考图）→ 跳 `#/image?ref=…` 并预填 1 张；预览（图像条目）动作含「用作参考图」。 | 小建议：点参考图会同时弹「已复制链接」+「已从画廊填入参考图」两条 toast，去重为一条。 |
| QA-MEDIA-13 | info（通过） | — | 画廊筛选/预览 | 类型 segmented 点「视频」→ 统计变「共 2 / 视频 2」、卡片 2；厂商/引擎 `.select` 可用；预览弹窗 1038×655.8，chips 演示引擎/本地/演示模式，分区「提示词/元信息/关键参数/参数 JSON」，Esc 关闭；图像条目预览含「用作参考图」。 | 无（列表视图/提示词库留给 Round 2）。 |
| QA-MEDIA-14 | info（待确认） | house-ui | `House.tsx` / `house.css` | 默认：舞台 1600×900（ratio 1.7778），顶栏 y14–60 与舞台 y50 重叠 10px；`?wallpaper=1`：1600×1000（1.6）全屏并隐藏顶栏；两种模式 `.house-page-panel` 均未渲染（可能需点「主题面板」展开，或未实现）。 | Round 2 读 `qa-house.png` 确认顶栏是否压字；再点「主题面板」验证抽屉/面板是否存在。 |
| QA-MEDIA-15 | info（覆盖缺口） | — | 视频动图分支 | SVG 分支正常（`<img>` 1280×720 → 832×468.9，卡片头「演示模式 · SVG 动画预览」）；GIF/WebP 动图无 fixture，未实拍。 | Round 2 用临时 gif fixture 验证（生成后删除，不留在 data/）。 |

### 本轮确认正常

- 图像页：ComfyUI 引擎条 + 模板 + 套用推荐**不遮挡主按钮**（CTA y 840–878；选模板+推荐行后 890–928，均 <1000）；4 列参数（步数/CFG/批量/种子）紧凑；参考图行内上传；历史 2 条 + 画廊 2 张在首屏。
- 视频页：页高 827（此前 914 且 content 溢 31px，本轮已收敛）；CTA 805–843 可见；队列 1 条含 16:9/时长/演示 chip；舞台 16:9 SVG `<img>`。
- 画廊：筛选条完整（搜索/类型/厂商/引擎/网格-列表/提示词库/刷新/全选/删除所选）；6 卡无破图；预览可键盘 Esc 关闭；类型筛选实时更新统计。
- 小屋：默认舞台 16:9 精确（1600×900），wallpaper 模式全屏并隐藏 chrome；无横向溢出。
- 深色：8 张 `themeOk=true`；无 console error；无横向溢出。

### 与上一轮对比（00:12 基线 → 00:38 复拍）

- 构建：`dist` 23:47→0:27:48，`Image.tsx` 0:13、`Video.tsx` 0:23 的改动已包含。
- 图像页：CTA y 887.1→840.3（↑47px），页面 953.8 不变；Comfy 条 99px 不变。
- 视频页：页高 914.4→827.1，CTA 892.6→805.3；content 滚动溢出 31px→0（此前 1600×1000 底部被裁）。
- 画廊：条目 3→6（其他 agent smoke/comfy 数据），但**卡宽 201.7px、底部留白 542.2px、页脚接口文案三项均未变**（QA-DCG-07/08 仍在）。
- 新增验证：套用推荐链路、`?ref/?job` 深链、画廊筛选/预览/用作参考图、`/gallery?job=` 失效（新问题 QA-MEDIA-04）。
- 结论：本轮无回归；media-lab 侧 3 项（QA-MEDIA-01/02/03 + 04）建议优先修。

### 下轮计划（Round 2）

1. 读图 2 张：`progress/qa/media/qa-video.png` + `qa-house.png` → 确认视频帧率 hint 对齐、小屋顶栏压字/主题面板。
2. 文本探针：小屋「主题面板/编辑画布」按钮交互与面板尺寸；画廊列表视图 + 提示词库 + 三种类型预览；ComfyUI 工作流 JSON 弹窗尺寸/滚动。
3. 视频 GIF/WebP 分支：用临时 fixture 生成一个 `image/gif` 产出验证 `<img>` 分支，拍完删除。
4. 深色读图 2 张（image-dark + gallery-dark）核对对比度与卡片边框。
5. 回归 QA-MEDIA-01/02/03/04 的修复状态（若 media-lab 已改）。

### 覆盖缺口

- 视频 GIF/WebP 动图分支、任务运行中（queued/running）进度条视觉。
- 提示词库弹窗、列表视图、预览左右切换/批量删除确认框。
- 小屋主题面板/编辑画布/无素材空态。
- 900px 窄屏媒体页。

### Round 2（2026-11-24 01:2x–01:4x，截图 build 01:31:15）— 交互三态 + GIF 分支 + 深色对比 + 修复回归

**读取**：`qa-video.png`、`qa-house.png`（2 张，01:03 快照，用于任务 1）；本轮读图预算 2/2 用完，其余结论来自 CDP 文本探针与 01:33 复拍图的盒模型。01:33 已复拍 8 张（浅+深），当时 build 01:31:15；其后 owner 仍在改（media.css 01:32、ComfyPanel 01:40、dist 01:33:59），见 QA-MEDIA-18。

#### 任务 1：帧率 hint 与小屋顶栏

- **帧率 hint 已修**：视频页「时长/帧率」两列等高（字段高 59.2px），不再出现右列 2 行 hint；说明移入 `title="视频帧率 1–60；…ComfyUI 会注入模板 {{FPS}}"`（可发现性略降，P3 观察）。
- **小屋顶栏不压字**：舞台 y=74（1600×900，16:9 精确），顶栏 pill y=14–60 → 与舞台有 14px 间距、不重叠；顶栏下方是壁纸画面，无文字被遮。点「主题面板」后右侧抽屉 **560×904**（10 个主题/角色筛选/导入/导出）出现，无遮字、无横向滚动。

#### 修复回归（Round 1 问题 → 当前）

| ID | 状态 | 证据（build 01:31） |
| --- | --- | --- |
| QA-MEDIA-01 底部留白 | ✅ 基本修复 | 有数据 11 卡 3 行 → page 高 1098.8px（自然滚动、无留白）；空态有「去图像/去视频工作室」CTA，留白 542.2→**394px**（仍偏大，降级 P3 观察）。 |
| QA-MEDIA-02 页脚接口文案 | ✅ 修复 | 页脚改为「共 11 个产出 · **本地生成物 · 仅本机可见**」，不再出现 /api/media/gallery。 |
| QA-MEDIA-03 卡片密度 | ✅ 修复 | `gallery.css L94` → `minmax(220px,1fr)`；实测 **5 列、卡宽 244.8px**（原 6 列/201.7px）。断点 760px 由 160→170px。 |
| QA-MEDIA-04 `?job` 深链 | ✅ 修复 | `#/gallery?job=<id>` → `previewOpen=true`、标题「作品详情/视频」；源码 Gallery.tsx L92-104 以 `previewKey` 定位（无高亮/滚动，但可用）。 |
| QA-MEDIA-05 离线双重提示 | ✅ 修复 | `.comfy-offline` 默认不再渲染；离线信息并入引擎条「未检测到本地引擎 · 显存未知 · 模板 5 套 · 启动指引（折叠）」。 |
| QA-MEDIA-06 帧率 hint 折行 | ✅ 修复 | 同上「任务 1」；视频页 `.media-note` 也不再渲染。 |
| QA-MEDIA-07 引擎提示截断 | ✅ 修复 | 图像/视频页 `.media-note` DOM 均为 null，信息由引擎条承载。 |
| QA-MEDIA-08 引擎条层级 | ✅ 修复 | 引擎条移出「生成参数」卡，成为 `.media-left` 顶部独立块（image bar x=276,y=72.8,w=368,h=106；表单卡 y≈179），标题层级恢复。 |
| QA-MEDIA-09 ComfyUI 技术文案 | 🟡 部分修复 | 「未检测到本地引擎 / 显存未知」替代 ckpt 0；保留「模板 5 套」等，可接受。 |
| QA-MEDIA-10 深色 `--text-3` | ✅ 修复（core token） | midnight `--text-3=#918c85`：surface **5.12**、surface-2 **4.71**、bg **5.52**、chip **6.32**，全部 ≥ AA 4.5；image/gallery 深色复拍 themeOk。 |
| QA-MEDIA-14 小屋顶栏/面板 | ✅ 通过 | 见任务 1；另 `?wallpaper=1` 仍为 1600×1000 全屏隐藏 chrome。 |
| QA-MEDIA-15 GIF/动图分支 | ✅ 通过（fixture） | 上传 1×1 gif 到 `/api/assets` → CDP 拦截注入 `kind=video, mime=image/gif` 任务 → 舞台渲染 **`<img>`**（natural 1×1）、队列缩略图 `<img>`、meta「1 × 1 · image/gif」；fixture 已 DELETE（GET→404），无残留。 |

#### Round 2 新问题 / 观察

| ID | 级别 | owner | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- | --- |
| QA-MEDIA-16 | P3（内部实现外露） | media-lab | `ComfyPanel.tsx` 工作流弹窗 `.comfy-foot-hint` | 弹窗底部直接写「读写 GET / PUT / DELETE /api/media/comfy/templates/:id · 内置模板可被同名 id 覆盖…」——与 QA-DCG-07 同类的接口/实现细节曝露。 | 改为用户语义「内置模板可被同名自定义覆盖，删除覆盖文件即恢复内置」；HTTP 动词/端点只留 dev/title。 |
| QA-MEDIA-17 | P3（破图/数据卫生） | media-lab | `GalleryMedia` / `/api/media/gallery` | 01:19、01:33 两次截图各命中 **2 条 404**：画廊缩略图引用已被清理的旧产出文件（fallback 或空白）。 | `img onError` 回退 `.gallery-media-fallback`；后端 gallery 过滤不存在文件；QA 前 `reset-demo-data`。 |
| QA-MEDIA-18 | info（流程风险） | lead/owner | 构建-截图时序 | 本轮 dist 连续重建（00:58/01:10/01:20/01:27/01:33），owner 在 build 后继续改（media.css 01:32、ComfyPanel 01:40）；QA 图反映 build **01:31:15**，最新 build 01:33:59 起可能含未拍到的改动。 | 约定「owner 冻结 → lead 构建 → QA 复拍」窗口；QA 图索引标注 build 时间，避免误判回归。 |
| QA-MEDIA-19 | P3（空态留白观察） | media-lab | 画廊空态 `.gallery-page` | 空态虽有双 CTA，但页面仅 ~400px 高，底部仍留 394px 空白。 | 可接受；若要更紧凑，空态垂直居中或页脚 `margin-top:auto`。 |
| QA-MEDIA-20 | info（通过） | — | 画廊三态 + ComfyUI 弹窗 | 列表视图 8 行（首行 74px）；提示词库弹窗 860×536（空态文案完整、无滚动）；视频预览 `mode-svg` + `<img>`、Esc 关闭；ComfyUI 工作流弹窗 920×686、模板 6 项、JSON 626×380（scrollH 1695 内部滚动正常）。 | 无（提示词库有数据态、预览左右切换待下轮）。 |
| QA-MEDIA-21 | info（通过） | — | CTA 遮挡复核 | build 01:31：图像 CTA y=801.3–839.3、视频 CTA 766.3–804.3，均在 1000 视口内；引擎条在卡外（106px）不再挤占表单，主按钮完整可见。 | 无。 |

#### 与 Round 1 对比

- 修复确认 **8 项**（M01/02/03/04/05/06/07/08）；部分修复 1 项（M09）；全局 token 修复确认 1 项（M10）；小屋与 GIF 覆盖补齐（M14/15）。
- 画廊：8→11 条数据（图像 7/视频 4）、5 列 244.8px、新页脚文案、空态由 542.2→394px 且有 CTA；`?job` 深链从失效变可用。
- 新增 P3×3（M16/17/19）+ 流程风险 1 条（M18）；**无新增 P1/P2**。
- 未覆盖：900px 窄屏媒体页、提示词库有数据态、预览左右切换/批量删除确认框、任务 queued/running 进度视觉、深色预览弹窗。

#### 下轮计划（Round 3）

1. 等 lead 统一构建并通知后复拍 8 张（避免 build 漂移），读 2 张：`qa-gallery.png` + `qa-image-dark.png`（核对新文案/密度/深色引擎条）。
2. 900px 窄屏：image/video/gallery 横向溢出与 CTA。
3. 提示词库有数据态（收藏 2 条后）+ 预览左右切换/Esc/删除确认。
4. QA-MEDIA-16/17/19 回归；按其建议在截图索引标注 build 时间（M18）。

### Round 3（2026-11-24 05:1x–06:0x，最终截图 build 05:49:39）— 新面板/排序标签/窄屏 + 回归

**取数说明**：本组读图 2/2 为 05:1x 快照（build 05:05:40，早于「模型分组/队列」接线）；最终交付已在 **build 05:49:39** 复拍 9 张（浅/深/900 窄屏），新面板与 CTA 结论以文本探针（`.tmp/qa/probe-round3b.json`）为准。05:30 的首轮复拍被 05:49 构建覆盖（`capture-round3.json` 记录最终 build）。
**新增功能接线状态**：Image/Video 均已出现「模型分组」「队列」按钮；Image 有「提示词模板」下拉，Video 尚无（见 M28）。

#### 重点检查结果

| 项 | 结果 |
| --- | --- |
| ComfyUI 模型分组选择器 | ✅ 可见：Image `.comfy-models-btn`；弹层「ComfyUI 模型分组」820×466.9（x390,y266.5），6 个 tab（Checkpoint/UNET/LoRA/VAE/CLIP/ControlNet，离线计数 0），空态「没有 Checkpoint…」；900 视口下弹层 820 宽在 x=40 仍完整可见（insideViewport=true）。 |
| 提示词模板预设填入 | ✅ 功能通过：3 个模板（动漫角色插画 / 动漫场景 / 角色立绘），选择后自动填正负提示词 + toast「已套用提示词模板…」；尺寸/步数联动见字段变化。**但把 CTA 推出首屏（M22）**。 |
| 模板/预设是否遮挡 CTA | ⚠️ **压边/出屏（M22，P2）**：build 05:49 下 image 默认 submit y=962.7–1000.7（**底部超出 0.7px，视觉贴边**），套用预设后 y=1036–1074（完全出首屏）；视频页 y=954.7–992.7（可见）。引擎条本体在卡外（103px），增高来自新增「提示词模板」字段与提示词库工具行。 |
| 队列面板 / 清空弹窗 | 🟡 入口已接线：image/video `.comfy-queue-btn` 均可点；队列弹窗 780×307.6（x410,y346.2），分区「运行中 0 / 没有运行中」「等待中 0 / 没有等待中」，按钮「清空队列 / 刷新 / 关闭」。**清空二次确认**：源码有 420 宽确认弹窗（`open && confirmClear`），但自动化点击「清空队列」后 800ms 内未见第二个 modal（bundle 已含「确认清空」文案）→ 需人工/下轮复核（M24，降级 P3 观察）。 |
| 画廊排序下拉 | ✅ 通过：`排序方式` select 4 项（最新优先 / 尺寸大→小 / 引擎 A→Z / 任务耗时 长→短）；切「尺寸」后首卡变化（冒烟测试渲染），统计不变（共5/图像3/视频1/渲染1）。 |
| 画廊标签管理 | ✅ 通过：提示词库弹窗 900×792，含标签编辑器（`.gallery-tag-editor`）、按标签筛选行（`.gallery-tag-filter`）、批量加标签、每条标签展示；注入 2 条带标签 fixture 后渲染正确、无内部滚动，fixture 已清理。 |
| 批量创作入口 | ℹ️ 画廊未发现（`batchCreate=[]`）；「批量创作」仅存在于 Chat 页（AgentBatchModal），media 组不覆盖 → 见 M26。 |

#### 回归（Round 2 遗留）

- **M16 修复**：工作流弹窗页脚改为「模板可导入、另存为自定义模板或删除…内置模板可被同名自定义模板覆盖…」，`/api/` 暴露=**false**；弹窗 920×760。
- **M17 修复**：`GalleryMedia` 已实现 `onError` 回退（`.gallery-media-fallback`，文案「文件已清理」，title 含原 URL）；对缩略图派发 error 后 fallbackCount=1，破图被占位替换。
- **M19 修复**：拦截 gallery 为空后空态 page 883.2、`whitespace=44`（原 542.2）、页脚贴底、双 CTA（去图像/去视频工作室）。
- M01/02/03 持续通过：页脚「共 N 个本地生成物 · 仅本机可见」、5 列/244.8px；有数据时新增「继续创作」面板（含去图像生成/去视频/打开提示词库）。

#### 900px 窄屏

- 三页 `docOverflowX=false`；image submit y=826.5–864.5、video 737.6–775.6 均在视口内；gallery 4 列 190.5px；Image 模型分组弹层 820 宽在 900 视口内（x=40）。页面纵向高度增加属单列堆叠预期。

#### Round 3 新问题 / 观察

| ID | 级别 | owner | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- | --- |
| **QA-MEDIA-22** | **P2（CTA 压边/出屏）** | **media-lab** | `Image.tsx` / `Video.tsx` 左栏（提示词模板字段 + 提示词库工具行） | build 05:49：image 默认 submit y=962.7–1000.7（底部 0.7px 出界、视觉贴底），套用预设后 y=1036–1074（完全不可见）；video 954.7–992.7 可见。Round 2 为 801/766。 | 模板字段与「收藏/填入提示词库」行合并或折叠；负向提示词默认折叠；生成按钮吸底；修复后回归 1600×1000 与 900 窄屏。 |
| **QA-MEDIA-24** | P3（待复核：清空确认） | **media-lab** | `ComfyPanel.tsx` ComfyQueueModal | 队列入口与弹层已通过；源码有「清空 ComfyUI 队列？」420 宽二次确认（取消/确认清空），但自动化点击「清空队列」后未见第二个 modal（bundle 含「确认清空」文案，CDP 点击时序/事件待排除）。 | 人工点击复核清空确认是否出现；若未出现，检查 `setConfirmClear(true)` 事件链与 overlay 嵌套。 |
| QA-MEDIA-23 | P3（内部接口外露） | media-lab | 新弹层 footer：`ComfyModelsModal` / `ComfyQueueModal` | 模型分组 footer「数据源 GET /api/media/comfy/models…」、队列 footer「数据源 GET /api/media/comfy/status…」——M16 修复后新面板再次暴露内部端点。 | 同 M16：只保留用户语义（「模型只读，可复制名称」「清空会转调 ComfyUI 队列」），HTTP/路径仅 dev/title。 |
| QA-MEDIA-25 | P3（留白观察） | media-lab | `gallery.css` 有数据态 `.gallery-page`/页脚 | 有数据时「继续创作」面板（y≈478–543）与页脚（y≈916）间约 370px 空白；空态已修复（44px）。 | 页脚紧跟内容或页脚区补提示；与空态行为统一。 |
| QA-MEDIA-26 | info（入口归属） | lead / agent-ui | 画廊「批量创作」 | `batchCreate=[]`，画廊只有批量选择/删除/导出 Markdown；批量创作入口在 Chat（AgentBatchModal）。 | 确认是否需要在画廊加「批量创作」入口；若不需要，请在交接文档标注归属，避免 QA 误判缺失。 |
| QA-MEDIA-27 | info（构建漂移） | lead/owner | 截图时序 | 最终 9 张图基于 build **05:49:39**（capture-round3.json）；构建仍在继续（06:17:05 又重建，Image 05:10/Video 05:30/ComfyPanel 05:04 之后仍可能有改动）。 | 冻结→构建→复拍；截图索引标注 build（README 已加）。 |
| QA-MEDIA-28 | info（功能不对称） | media-lab | `Video.tsx` 表单 | Video 已有模型分组/队列按钮，但**没有**「提示词模板」下拉（Image 有 3 个预设）；两页能力不一致。 | 若视频也支持 prompt-presets，补齐下拉；若仅图像支持，请在交接文档说明。 |

#### 与 Round 2 对比

- 新功能：模型分组弹层、提示词模板预设、队列入口/弹层、画廊排序、标签管理、900 窄屏均通过；M16/M17/M19 三项回归**全部修复**。
- 回归：新增 **P2×1**（M22 CTA 压边/套预设出屏）；P3×2（M23 新弹层 API 文案、M24 清空确认待复核）、留白观察 1（M25）、归属/不对称/流程各 1（M26/M28/M27）。
- 未覆盖：队列面板有任务态（离线队列空）、模型分组有数据态、提示词库重命名/合并真实点击、深色新弹层对比、预览左右切换/批量删除确认框。

#### 下轮计划（Round 4）

1. 待 lead 冻结构建后复拍 9 张，读 2 张：`qa-image.png`（新面板+CTA 修复）与 `qa-video.png`（Video 接线状态）。
2. 复测 M22（CTA 回到首屏）/M24（队列入口与清空确认）/M23（footer 文案）。
3. 深色新弹层（模型分组/队列/提示词库）对比与 900 窄屏弹层滚动。
4. 提示词库重命名/合并/批量打标签真实交互；模型分组 tab 切换与复制名称。

### Round 4（2026-11-24 08:1x，冻结前，截图 build 08:09:48）— 定向回归 + 弹窗深色/900 + 发布复拍清单

**读取**：`qa-image.png`、`qa-video.png`（2/2，build 08:09:48；当次 bundle `index-Bv4IPKso.js`，08:32 重建 hash 未变故仍有效）。
**交付**（10 张）：`qa-image.png/-dark/-narrow`、`qa-video.png/-dark/-narrow`、`qa-gallery.png`、`qa-image-models.png/-dark/-narrow`；`capture-round4.json` 记录 build 与 13 次截图，3 张无效队列截图（离线无入口）已删除。

#### 定向回归结果

| ID | 状态 | 证据 |
| --- | --- | --- |
| **QA-MEDIA-22 CTA 首屏** | ✅ **修复** | 新增 `.media-submit-bar`（`position: sticky`）：image 默认 submit y=794.4–832.4；套用提示词模板后 y=877.7–915.7（prompt 268 字/负向 404 字）；video y=923.9–961.9；900 窄屏 image 756.6–794.6、video 833.8–871.8 —— 全部 **bottom<1000**。 |
| **QA-MEDIA-23 footer 内部接口** | 🟡 部分修复 | 模型分组弹层可见文案已改为「模型清单只读；可复制名称后填到模板字段或提示词补充里。」（`visibleApi=false`，端点仅保留在 title）；**队列弹层因入口缺失未复验**（见 M24）。 |
| **QA-MEDIA-24 清空二次确认** | ❌ 未复验 | 离线 build 下 `.comfy-queue-btn`=0，`.comfy-bar` 仅 启动指引/模型0/套用推荐/刷新/工作流 JSON，无队列入口 → ComfyQueueModal 与「清空 ComfyUI 队列？」420 宽确认弹窗无法触发（源码仍在）。 |
| **QA-MEDIA-25 画廊留白** | ✅ **修复** | 有数据 8 卡：page 825.9；`.gallery-cta` bottom 852.3 → `.gallery-footnote` top 870.3（**gap 18px**）；content 底留白 101.3（可滚动），不再出现 ~370px 空洞。 |
| **QA-MEDIA-28 Video 模板下拉** | ✅ **修复** | `select[aria-label="提示词模板"]` 存在（4 选项），选「动漫角色插画（含 95 式示例）」后自动填正/负提示词 + toast；与 Image 一致，安全词 chip 同行展示。 |

#### 弹窗深色 / 900px

- 模型分组弹层：820×490（x390,y254.8），6 tab（Checkpoint/UNET/LoRA/VAE/CLIP/ControlNet，离线均 0），空态含 CPU 提示；深色对比：footer hint **5.12**、tab/title **14.43**；900 视口内 820×490 位于 x=40、无内部滚动。
- 队列弹层：离线不可达（见 M24），深色确认截图未产出（`qa-image-queue*` 已删）。

#### 新问题 / 观察（本轮无新 P2）

| ID | 级别 | owner | 位置 | 现象 / 证据 | 建议 |
| --- | --- | --- | --- | --- | --- |
| QA-MEDIA-29 | P3（条件渲染未文档化） | **media-lab** | `ComfyPanel.tsx` EngineBar 队列入口 | 上一 build 可见 `.comfy-queue-btn`，当前离线 build 完全消失（bar 无「队列 x/y」），QA 无法覆盖队列面板/清空确认；若在线才显示，需文档说明并在 QA 时开 ComfyUI 或提供 mock。 | offline 也保留入口（置灰 + tooltip「未连接，队列不可用」），或提供 `?mockQueue=1` 供验收；恢复后补拍 queue/confirm。 |
| QA-MEDIA-30 | info（通过） | — | 图像/视频新布局 | 提示词模板 + 安全词 chip + 收藏/词库 合并为一行；负向提示词默认折叠（image）「（可选，点击展开）」；sticky 主按钮；深色/900 均正常。 | 无。 |

#### 发布级复拍清单（media 组，冻结后执行）

> 触发条件：冻结后 build hash 变化，或补拍队列/小屋。每张拍完恢复 `aurora`，图注写 build 时间。

| 优先级 | 图片 | 内容/验收点 |
| --- | --- | --- |
| P0 | `progress/qa/media/qa-image.png` + `-dark` | 图像页：sticky CTA、模板行/安全词、引擎条、历史/画廊；深浅 |
| P0 | `progress/qa/media/qa-video.png` + `-dark` | 视频页：模板下拉、时长/帧率、队列；深浅 |
| P0 | `progress/qa/media/qa-gallery.png` + `-dark` | 画廊：7–9 卡、排序/标签入口、CTA、页脚（gap≈18 验收） |
| P1 | `qa-image-narrow.png` / `qa-video-narrow.png` / `qa-gallery-narrow.png` | 900px：无横向溢出、CTA 在视口、画廊 4 列 |
| P1 | `qa-image-models.png` / `-dark` / `-narrow` | 模型分组弹层：6 tab、空态、深色对比、900 视口 |
| P1 | `qa-image-queue*.png`（**待补**） | 队列弹层 + 清空二次确认；离线不可达，需 ComfyUI 在线或入口恢复后再拍 |
| P2 | `qa-house.png` + `-dark` | 小屋（`house.css 04:54` 后有改动，当前图仍为 01:33/01:34 版） |
| 收尾 | — | 图注 build、主题 aurora、`.tmp/qa` 临时图（qa-image-clear-confirm 等）删除 |

#### 与 Round 3 对比

- 修复确认 3 项（M22/M25/M28）、部分修复 1 项（M23）、未复验 1 项（M24 条件渲染）；新增 P3×1（M29）+ info（M30）；**无新增 P1/P2**。
- 交付图新增模型分组弹层 3 张；清空无效队列截图 3 张。
- 收口（冻结前）：media P0 页面全部通过；遗留 M24/M29（队列入口与清空确认）、M23 queue footer；覆盖缺口：有数据模型分组、提示词库重命名/合并、深色队列确认、预览左右切换/批量删除确认。

---

# QA · docs-code-chat-gallery 组（owner: restyle-docs · Round 9-10，2026-11-24 0:38–0:52）

> 只读源码 + 截图；不改源码、不启停 57301。**新目录约定**：本组交付图统一写 `progress/qa/docs/`（`progress/qa` 根目录不再新增，旧图保留）。
> 每轮读图 ≤2 张：本轮 3 轮共读 6 张（contrast 2 / agent-run 2 / narrow 2）。
> 产物：`progress/qa/docs/qa-{docs,code,chat,gallery}.png`、`…-dark.png`（1600×1000）、`qa-{docs,code,chat}-narrow.png`（900×1000）、`qa-agent-run.png`、`qa-agent-run-dark.png`（1600×2200）。
> 探针：`.tmp/qa/probe-qa-v2.json`（computed color + WCAG 对比度 + 窄屏盒模型）、`.tmp/qa/probe-agent-run.json`（运行态卡片 DOM）。
> 脚本：`.tmp/qa/capture-qa-v2.mjs`、`.tmp/qa/capture-agent-run.mjs`（临时工具，未入库）。

## Round 9 — `--text-3` 修复验证（探针实测 computed color）+ 新目录复拍

### 对比度实测（WCAG，背景按 alpha 链合成；文本 11.5–12px 小字要求 ≥4.5:1）

| 主题 | `--text-3` 实际值 | 代表实例（computed color → 背景 → 对比度） | 结论 |
| --- | --- | --- | --- |
| aurora 浅色 | `#6f6a63` = `rgb(111,106,99)` | docs `.dropzone-hint` → surface-2 → **4.67**；`.chip` → bg → 4.98；chat `.agent-mode-bar`/`.tiny.muted` → 4.96；code `.empty .tiny` → 5.36；gallery `.tiny.muted` → 5.52；`.textarea::placeholder` → 5.36 | ✅ 全部 ≥4.5 |
| midnight 深色 | `#918c85` = `rgb(145,140,133)` | docs `.dropzone-hint` → surface-2 → **4.71**；chat `.agent-mode-bar`/muted → 5.52；code `.empty .tiny` → 5.12；gallery muted/chip → 5.52–6.83；`.textarea::placeholder` → 5.12 | ✅ 全部 ≥4.5 |

结论：lead 的 token 修复**有效**；此前 QA-DCG-01/10/12/20 的 `--text-3` 低对比实例（4 页的 hint/muted/chip/placeholder）全部关闭。

### 本轮新问题

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-DCG-22 | **P2（深色可访问性）** | `Chat.tsx` composer 的裸 `<textarea>`（无 `.textarea` 类）+ `app.css` 无 `.composer textarea::placeholder` 规则 | 探针取 `::placeholder` computed color = **`rgb(117,117,117)`**（浏览器 UA 默认，不随 token）：浅色白底 4.61（勉强过），深色 `#1c1c1a` 上 **3.70:1，未达 AA**；而设置页/文档页的 `.textarea::placeholder` 已是 `--text-3`（5.36/5.12）。 | 在 `app.css` 补 `.composer textarea::placeholder { color: var(--text-3); }`（或给 composer textarea 加 `.textarea` 类）；core/Chat owner 一行即可修，建议随下个构建生效。 |

### 本轮确认正常

- 4 页深浅色复拍：`pageOverflowX=false`、无 boot-error、卡片/线框/按钮层级一致；浅色 docs 上传 hint 文案已被 docs-code owner 缩短为 2 行居中（**QA-DCG-02 修复**）；深色 chat 图像与上一轮逐像素一致（说明 0:14 构建起 token 已生效，无回退）。
- 新目录 `progress/qa/docs/` 落盘 13 张图（4 页 × 浅/深 + 3 页窄屏 + 运行态 2 张）。

## Round 10 — 联网创作运行态卡片（CDP 拦截构造 SSE，真实渲染）

**方法**：`Fetch.enable` 拦截 `POST /api/agent/illustration` → 返回构造 SSE（log + 7 步 running/done + sources + references + prompt + image + done）；同时拦截 `/qa-fixture/*` 返回 640×640 SVG（参考图/成品）与 `/api/docs/paste` 返回假 DocRecord（避免真实写库）。Chat 真实走 `streamAgentIllustration` 并渲染 `.agent-card`。拦截计数：agent=2、fixture=6、docs=2；主题 aurora→midnight→恢复 aurora。

**布局核对（`.tmp/qa/probe-agent-run.json`，浅/深一致）**：
- 卡片 `.card.agent-card[data-status=done]`：760×1461，内部 `scrollWidth 758 ≤ clientWidth 758`（无横向溢出）；消息容器 scrollTop=0 完整展示。
- 头部：`联网创作 · 演示引擎 · 完成 · 00:46` + 右侧「重试」；进度条 `role=progressbar aria-valuenow=7 aria-label="已完成 7/7 步"`。
- 7 步全部 done（parse/search/browse/extract/prompt/generate/verify，含可折叠「详情」）；运行日志 9 条折叠。
- 4 个 section 齐全：参考来源 2 条（域名右对齐）、参考立绘 2 张（640×640，naturalWidth>0，点击放大）、提示词（摘要 + 正向/负向/风格 4 行 + 5 标签 + 4 个复制按钮）、生成插画 1 张（640×640 + 在画廊/图像工作室打开 + 打开原图）。
- 归档提示：绿色 `已归档到文档工作室` 状态条正常；`job_qa_mock` mono 徽标右对齐。
- 深色：卡片/提示词区/绿色状态条全部跟随主题，无浅色残留块；参考图与成品为 mock SVG 内容（亮/暗画面属素材本身）。

**观察（P3/非阻塞）**：
1. 卡片头部耗时「1ms」是本次 mock 瞬时返回的产物（真实流水线有真实耗时），非 UI 缺陷。
2. 「已归档到文档工作室」在绿色状态条与下一行说明里重复出现，可合并为一处（信息冗余）。
3. 运行卡片高 1461px，1600×1000 首屏需滚动（真实场景合理）；建议保持现状。

**覆盖缺口**：真实网络/真实 ComfyUI 路径、停止/重试/错误态未截图（只读 QA 不触发真实生成）。

## Round 11 — 900px 窄屏（docs / code / chat）

**探针结果（浅色，900×1000，`.tmp/qa/probe-qa-v2.json`）**：

| 页面 | pageOverflowX | 侧栏 | 布局折叠 | 内容滚动 | overflowEls |
| --- | --- | --- | --- | --- | --- |
| docs | false | 64px | `.docs-split` 单列 804px | 1192/936（需滚 256px） | [] |
| code | false | 64px | `.code-workbench` 单列 804px | 1363/936（需滚 427px） | [] |
| chat | false | 64px | `.chat-side` 变为 off-canvas 抽屉（translateX(-102%)）+ 新增 `.chat-side-toggle`「会话」按钮 | 936/936（首屏无滚动） | [] |

**结论**：三页窄屏均无横向溢出；**QA-VIS-03 已修复**（窄屏有「会话」抽屉入口）；docs/code 内容自然纵向滚动，chat 首屏完整。

**观察（P3）**：900px 下桌宠浮层（右下）会压住 docs「文档动作」卡右下区域（同 QA-VIS-17 家族，core/PetDock）；docs/code 首屏需滚动属正常。

## 与上一轮对比（本组 Round 8 → Round 9/10/11）

- 对比度：上一轮遗留的 P2 `--text-3` 已修复（拖拽提示/muted/chip/placeholder 4.67–6.83），**唯一残留**是 chat composer 裸 textarea placeholder（QA-DCG-22，深色 3.70，P2）。
- 布局：docs 上传 hint 折行（QA-DCG-02）已修复；code/gallery 的留白与卡片密度（QA-DCG-06/07）本轮未变化，仍为 P3；gallery 数据已增至 6 个产出（图像2/视频2/渲染2），截图已刷新。
- 联网创作：从「仅静态入口可见」升级为**运行态卡片完整验证**（7 步/来源/参考图/提示词/成品/归档），无布局问题。
- 无新增 P1；新增 P2×1（QA-DCG-22）、P3×2（归档提示冗余、900px 桌宠遮挡）；修复确认 2 项（`--text-3`、上传 hint）、修复确认 1 项（QA-VIS-03 窄屏会话入口）。

## Round 12 — 构建漂移复拍（当前 build 0:57:01）+ 运行态新发现

**触发**：Round 9/10 截图（0:39–0:46，基于 build 0:27:48）之后，`Docs.tsx 0:34`、`Code.tsx 0:45`、`AgentRunCard.tsx 0:47`、`docs-code.css 0:49`、`Chat.tsx 0:54` 继续被 owner 修改，dist 于 **0:57:01** 重建 → 全套 13 张交付图于 **1:00** 重新拍摄（`progress/qa/docs/`，浅/深/窄屏/运行态全部刷新），本轮再读 2 张（docs 浅 + agent-run 浅）。

### 复拍复核

- 对比度：`--text-3` 实测与 Round 9 完全一致（浅 4.67–5.38、深 4.71–6.83），token 修复稳定；**QA-DCG-22（chat composer UA placeholder 深色 3.70:1）仍存在**，未修。
- 窄屏：900px 三页 `pageOverflowX=false`、sidebar 64px、docs/code 单列 804px、chat 抽屉结构不变（与 Round 11 数据一致）。
- 数据状态变化（非缺陷）：演示数据被清理 → 对话侧栏显示「还没有会话」、画廊 `共 0 个产出`（空态）。因此 **QA-DCG-05（`???` 测试会话）已随数据清理消失**；**QA-DCG-07（画廊卡片密度）在当前 0 数据下不可见**，需有数据时复测；空态截图已交付。

### 本轮新问题

| ID | 级别 | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- |
| QA-DCG-23 | **P2（视觉/无障碍）** | `AgentRunCard.tsx:199` `<span class="agent-sr-only" aria-live="polite">` + `agent.css` | build 0:57 中该「屏幕阅读器专用」播报文案**可见地渲染在卡片上方**：`qa-agent-run.png` 卡片上沿出现一行「联网创作已完成，共 7 步」（`.agent-sr-only` 规则直到 `agent.css:716`，该文件 1:01:58 才补上）→ 属于 CSS 缺失窗口期的真实可见缺陷。 | 规则已在源码补上（clip/1px 隐藏）；**需要重建 dist 后复拍 `qa-agent-run*.png` 确认消失**；建议把 `.agent-sr-only` 提升为全局通用类放 `app.css`，避免各模块重复遗漏。Owner：agent-ui / core。 |
| QA-DCG-24 | P3（文案） | `AgentRunCard.tsx:405-409` `.agent-param-note` | 生成插画区新增「已带 job 参数」提示 + title「画廊页尚未消费」——把内部深链实现与未完成状态暴露给用户，且视觉上像一个小按钮（无障碍读作 link 语境）。 | 改为用户价值文案：「在画廊中定位本次结果」；若画廊尚未消费 `?job=`，建议暂不显示该提示或改为 dev-only。Owner：agent-ui。 |
| QA-DCG-25 | info（状态播报） | 卡片上方「联网创作已完成，共 N 步」 | 与 QA-DCG-23 同源：该行是 `liveStepText` 的 aria-live 播报，设计意图是屏幕阅读器专属；视觉可见属 CSS 缺失窗口期。 | 同 QA-DCG-23，重建后确认。 |

### 复拍后的运行态结构（build 0:57 版本，`.tmp/qa/probe-agent-run.json`）

- `.agent-card` 760×**1495**（较上一版 +34px，来自新增播报 span/参数提示），`sw 758 ≤ cw 758` 无横向溢出；7 步 done、4 个 section、参考来源 2 / 参考立绘 2 / 提示词 4 行 + 5 标签 / 成品 1 张；深色同构。
- 侧栏会话空态、「共 0 个产出」空态均正常展示；无浅色残留块。

### 与上一轮（Round 9–11）对比

- 修复确认：`--text-3`（4 页）、上传 hint 折行、QA-VIS-03 窄屏会话入口、`???` 测试会话（随数据清理）。
- 仍遗留：QA-DCG-22（composer placeholder 深色 3.70，P2）；QA-DCG-06/07（留白/密度，P3，数据态波动需复测）；新增 QA-DCG-23（P2，源码已修待重建复拍）、QA-DCG-24（P3 文案）。
- 交付图基准：**dist 0:57:01 + 数据清理后**；`.agent-sr-only` 修复（1:01:58）尚未进构建，下一轮构建后只需复拍 `qa-agent-run*.png` 即可收口。

## Round 13 — 收口复拍（当前 build 1:10:44，2026-11-24 1:12–1:21）

**触发**：dist 于 1:10:44 重建（包含 `agent.css` 的 `.agent-sr-only` 修复与 `AgentRunCard.tsx 1:09:53` 更新）。按最新构建重拍全部 13 张交付图：4 页 × 浅/深（1:16）、agent-run 浅/深（1:12）、gallery-dark（1:21，主题竞争重试校验后校正）；每张落盘前校验 `data-theme` 与 `--text-3` 计算值。

### 复核结果

| 条目 | 状态 | 证据 |
| --- | --- | --- |
| QA-DCG-23（`.agent-sr-only` 播报文案可见） | ✅ **已关闭** | 1:12 复拍：卡片上方「联网创作已完成，共 7 步」已消失，卡片高度回到 **1461**（此前 1495）；`agent.css:716` 的 clip 规则生效。 |
| QA-DCG-24（「已带 job 参数」文案） | ⚠️ 仍存在（P3） | 生成插画区仍显示该 `.agent-param-note`（title 仍写「画廊页尚未消费」）；建议改用户价值文案或 dev-only。 |
| QA-DCG-22（composer placeholder 深色 3.70:1） | ⚠️ 仍存在（P2） | 复拍未变；`app.css` 补 `.composer textarea::placeholder { color: var(--text-3) }` 即可。 |
| `--text-3` 修复 | ✅ 稳定 | 浅 `#6f6a63` 4.67–5.38；深 `#918c85` 4.71–6.83（gallery-dark 校正后同为深色 token）。 |
| 900px 窄屏 | ✅ 无回退 | docs/code/chat `pageOverflowX=false`、sidebar 64、docs/code 单列 804、chat 抽屉。 |
| 运行态卡片 | ✅ 结构完整 | 760×1461、7 步 done / 4 section / 来源 2 / 立绘 2 / 提示词 4 行+5 标签 / 成品 1，无横向溢出；深色同构。 |
| 数据态 | ℹ️ 已清空 | docs=0、conversations=0、gallery=0、agent runs=0（演示数据被清理，空态截图交付；QA-DCG-05 已随之关闭）。 |

### 过程注意（非缺陷）

- 本轮期间其它 agent 多次 `PATCH /api/settings` 切主题并重建 dist（0:57→1:10），导致第一次 dark gallery 截图混入浅色主题；已用「PATCH → 校验 `data-theme`/`--text-3` → 截图 → 恢复 aurora」重试流程校正。后续 QA 可复用该带校验的截图方式。
- 当前最终 `theme=aurora`；本轮只读源码，截图/探针/本节为唯一写入。

### 与 Round 12 对比

- 修复确认：QA-DCG-23（P2，已关闭）。
- 遗留：QA-DCG-22（P2）、QA-DCG-06/07（P3，随数据态复测）、QA-DCG-24（P3）。
- 无新增问题；4 页 + 窄屏 + 运行态在当前构建下均无回归。

## Round 14 — 回归验收（构建 2026-11-24 02:34:32，截图 02:36–02:40）

> 图注：本轮所有截图对应 **dist `index-DDXJygMU.js` / `index-DyLG_vVW.css`（2026-11-24 02:34:32）**；写入 `progress/qa/docs/`。
> 本轮读图 2 张（`qa-docs.png`、`qa-code.png`），其余用 DOM/computed-style 探针（`.tmp/qa/probe-qa-round14.json`、`probe-round14-states.json`、`probe-agent-run.json`）。

### 逐条回归（lead 指定清单）

| ID | 结论 | 证据（本轮实测） |
| --- | --- | --- |
| QA-DCG-02（上传 hint 折行） | ✅ **关闭** | `.dropzone-hint` computed `text-wrap: balance`；16:10 宽下 2 行均衡居中（440px/39px），色 `--text-3` 对比 4.67（浅）/4.71（深）。 |
| QA-DCG-03（文档空态列高/底部空白） | ✅ **关闭（页面级）** | `.docs-split` `align-items: stretch` + `.docs-preview-col min-height: clamp(360px,58vh,620px)`；页面 `bottomGap=-37px`（原 +296px 大空白消失，页面自然滚动 37px）。左列内容少时列内仍留白，属两栏布局惯例，非缺陷。 |
| QA-DCG-06（代码页 482px 空白/三列参差） | ✅ **关闭（页面级空白）**，⚠️ **新增 P3** | `bottomGap=23px`（原 482px）；但 `align-items: stretch` 使空态「工作区」卡被拉伸到 **904px**（内容仅 ~400px），三列视觉失衡 → 见新问题 **QA-DCG-26**。 |
| QA-DCG-07（画廊卡片密度/留白） | ✅ **关闭** | `.gallery-grid` `repeat(auto-fill, minmax(220px,1fr))` + `gap:14px` + `align-content:start`；3 个产出卡宽 **245px**（原 196px），页面 `bottomGap=44px`。 |
| QA-DCG-14（导出格式选择器） | ✅ **关闭** | `.dc-export-select`：h=26 / w=137 / border `rgba(29,28,26,0.17)` / bg `#fff` / font 11.5px；与 ghost 按钮并列有清晰边框。 |
| QA-DCG-15（预览滚动无展开入口） | ✅ **关闭** | `.doc-text` h=440（`clamp(240px,40vh,520px)`），scrollH 1347；出现「展开全文（共 2,009 字）」+ 提示「预览区超出高度可滚动…」；点击后 `doc-text expanded` h=1349 / maxHeight none。 |
| QA-DCG-17（AI 代码块横向裁切） | ✅ **关闭** | AI 结果新增「代码块自动换行」开关；`.ai-result .md pre` whiteSpace=pre / overflowX=auto / maxWidth=100%（可横向滚动不裁切）；切换后 `ai-result wrap-code` → pre-wrap + word-break: break-word。 |
| QA-DCG-18（代码编辑器固定 vh 留白） | ✅ **关闭** | `.code-editor-wrap` 620px（clamp 320–620，1500 高视口被 620 限制）；行号槽 gutter 52px / 24 行；textarea 618px，字号 12.5/行高 21.25；无内容溢出。 |
| QA-DCG-22（chat composer placeholder 深色对比） | ❌ **仍开（P2）** | composer 裸 `<textarea>` 无 `::placeholder` 规则：computed `rgb(117,117,117)`；浅色白底 **4.61**（勉强）、深色 `#1c1c1a` **3.70**（未达 AA）。修：`app.css` 加 `.composer textarea::placeholder { color: var(--text-3) }`。Owner：core/Chat owner。 |
| QA-DCG-24（「已带 job 参数」文案） | ✅ **关闭** | `.agent-param-note` 现为「在画廊中定位本次结果」，title「打开创作画廊并定位本次结果」。 |
| QA-DCG-23（sr-only 播报文案可见） | ✅ **仍关闭** | 新构建下 `.agent-sr-only` computed：`position:absolute; 1×1; clip:rect(0,0,0,0); overflow:hidden; visibleInFlow=false`；运行态卡 760×**1517**（7 步/4 section/参考 2/成品 1，无横向溢出），文案「联网创作已完成，共 7 步」不可见。 |

### 本轮新发现（P3）

| ID | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- |
| QA-DCG-26 | `docs-code.css .code-workbench`（`align-items: stretch` + `.code-editor-col min-height`） | `qa-code.png`：空态左列「工作区」白卡被拉到 **904px** 高，虚线空态内容只占顶部 ~400px，下方约 500px 空白；中/右列分别在 518/410 结束，视觉重心失衡。 | 把 `.code-workbench` 改回 `align-items: start`，仅保留 `.code-editor-col { min-height: clamp(...) }`；或给 `.code-workbench > .card { align-self: start }`。页面仍有编辑器列 min-height 撑住，不会回到 482px 空白。Owner：docs-code owner。 |
| QA-DCG-27 | `docs-code.css .doc-text` | 预览含超长无空格串（如持久化 Markdown 里的 `data:image/svg+xml;charset=utf-8,...`）时横向溢出：窄屏探针 `overflowEls` 命中 `.doc-text`；`white-space: pre-wrap` 无法断长 token。 | `.doc-text { overflow-wrap: anywhere; word-break: break-word; }`（保持 `pre-wrap` 与内部横向滚动即可）。Owner：docs-code owner。 |

### 900px 窄屏（三页再探针）

| 页面 | pageOverflowX | 侧栏 | 布局 | 内容滚动 | overflowEls |
| --- | --- | --- | --- | --- | --- |
| docs | false | 64px | 单列 804px | 1383/936 | `.doc-text`（内部横向，见 QA-DCG-27） |
| code | false | 64px | 单列 804px | 1363/936 | [] |
| chat | false | 64px | 抽屉：`.chat-side` flex（off-canvas）+ `.chat-side-toggle` flex | 936/936 | [] |

### 运行态（新构建复拍，构造 SSE）

卡片 760×1517（无横向溢出）、7 步全 done、4 section、参考来源 2 / 参考立绘 2（640×640 已加载）/ 提示词 4 行+5 标签 / 成品 1；浅/深一致。`qa-agent-run.png` / `qa-agent-run-dark.png` 已更新（02:40）。

### 与 Round 13 对比

- **关闭 9 项**：DCG-02/03/06(页面级)/07/14/15/17/18/23/24（含 23 复核仍关）。
- **仍开 1 项**：DCG-22（P2，owner core/Chat）。
- **新增 2 项 P3**：DCG-26（代码空态左列拉伸）、DCG-27（doc-text 长串横向溢出）。
- 无 P1；`--text-3` 对比度、窄屏、运行态、深浅色一致性均无回退。

### 剩余待修（汇总）

| ID | 级别 | 修复点 | Owner |
| --- | --- | --- | --- |
| QA-DCG-22 | P2 | `src/web/styles/app.css` `.composer textarea::placeholder { color: var(--text-3) }`（或给 composer textarea 补 `.textarea` 类） | core / Chat owner |
| QA-DCG-26 | P3 | `src/web/styles/docs-code.css` `.code-workbench` 对齐策略（`align-self: start` / `align-items: start`） | docs-code owner |
| QA-DCG-27 | P3 | `src/web/styles/docs-code.css` `.doc-text { overflow-wrap: anywhere; word-break: break-word }` | docs-code owner |


## life 组（restyle-life · 2026-11-24 03:0x）— 新构建回归：宿舍省电/换肤/小事件 + 设置小屋诊断 + 聊天移动端抽屉

> 新构建包含：宿舍省电收起/换肤广播/桌宠小事件、设置小屋运行时诊断组 + 导入差异 + 分类清理、聊天移动端抽屉 + 联网创作、`--text-3` 与 composer placeholder 修复、house 壳层去 blur。
> 本组截图目录：`progress/qa/life/`（1600×1000 浅/深各 3 页 + 900×1000 三页 + 抽屉态 + 设置数据分区浅/深）。

### life-1 采集与 token 断言（Round A）

- 浅色 1600×1000：`life/dorm.png`、`life/settings.png`、`life/chat.png`
- 深色 1600×1000（拍前 `PATCH midnight`）：`life/dorm-dark.png`、`life/settings-dark.png`、`life/chat-dark.png`，拍后恢复 `aurora`（GET 确认）。
- **computed token 校验（PASS）**：浅色 `--bg #f7f6f4` / `--surface #ffffff` / `--text-3 #6f6a63` / color-scheme `light`；深色 `--bg #141413` / `--surface #1c1c1a` / `--text-3 #918c85` / color-scheme `dark`，8/8 断言通过。
- 900×1000：`life/{dorm,settings,chat}-900.png`、`life/chat-drawer-900.png` 全部产出，三页 `pageOverflowX=false`、`overflowEls=[]`。
- 补充：`life/settings-data.png`（浅）与 `life/settings-data-dark.png`（深），覆盖小屋运行时诊断组。

### life-2 Round A 读图（dorm.png + settings.png）

- **宿舍**：小屋卡新增头部行「会动的小屋 · 主题：大肥鱼的小屋」+「收起」「全屏壁纸」；收起后 HouseStage 卸载（probe：`stageMounted=false`、`videos=0`、暂停条「小屋已暂停（收起省电） · 点击展开继续」、刷新后仍保持 `is-collapsed`，持久化通过）；角色筛选 10 个 chip 单行；主题条 10 张卡。**首屏仍以 16:9 小屋为主（1000 高时 stage 719px，firstFoldPct=84%）**，但因新增收起开关，QA-VIS-01 降级为 P3 可接受（建议窄屏默认收起）。
- **设置**：厂商区新增「搜索厂商 / 模型 / 地址… 6/6」+ 分组「本地引擎 3 个」「云端 API 3 个」（可收起），行高 102px；信息条 65px；7 分区导航正常。新增搜索+分组后 `scrollHeight=1090/931`，需滚动 159px（可接受）。
- 继续观察：固定桌宠在 1600×1000 下遮挡右下角可点区域（宿舍主题卡、设置最后一行厂商操作区）→ 见 life-5（QA-VIS-17 / L1）。

---

# QA · docs-code-chat-gallery 组 · Round 15 — 收口验收

> **图注（build 时间）**：本轮截图对应 dist `index-DcgJRSQ2.js` / `index-Dk6OZRD_.css`，构建时间 **2026-11-24 03:30:18**；截图 03:43–03:46（4 页浅/深 + 运行态）。
> 截图后 dist 于 03:48/03:50 又被其它 agent 重建（Gallery/Dorm/Settings/Studio3D 等模块变更）；本组三项修复所在文件 `app.css`（02:44:35）与 `docs-code.css`（03:03:12）未再变化，故结论不受影响，但 gallery 截图可能落后一小版（见备注）。
> 本轮读图 2 张：`qa-code.png`（DCG-26）、`qa-agent-run.png`（DCG-23）；其余为 DOM/computed-style 探针（`.tmp/qa/probe-qa-round15.json`、`probe-agent-run.json`）。900px 窄屏上一轮已全绿，本轮未重跑。

## 定向验证（lead 指定 3 项 + DCG-23 回归）

| ID | 结论 | 实测证据 |
| --- | --- | --- |
| QA-DCG-22（composer placeholder 深色对比） | ✅ **关闭** | `::placeholder` computed：浅色 `rgb(111,106,99)` / `#fff` = **5.36**；深色 `rgb(145,140,133)` / `#1c1c1a` = **5.12**（均 ≥4.5）；`app.css:2096 .composer textarea::placeholder { color: var(--text-3) }` 生效。 |
| QA-DCG-26（代码空态三列被拉高） | ✅ **关闭** | `.code-workbench` computed `align-items: start`；空态卡高 **[421, 274, 157, 337]**（原「工作区」卡 904 → 现 421）；列高 [421, 620, 337]；页面 `bottomGap=23px`；`qa-code.png` 复核左列不再拉伸。 |
| QA-DCG-27（doc-text 超长串横向溢出） | ✅ **关闭** | 临时文档含 520 字符 data URI：`.doc-text` `scrollWidth=clientWidth=630`、`horizontalOverflow=false`、`canScrollLeft=false`、`pageOverflowX=false`；computed `overflow-wrap:anywhere` / `word-break:break-word`（`docs-code.css:838`）。临时文档已删除（docs=0）。 |
| QA-DCG-23（sr-only 播报文案可见） | ✅ **仍关闭** | `.agent-sr-only` computed `position:absolute; 1×1; clip:rect(0,0,0,0); overflow:hidden; visibleInFlow=false`；运行态卡 760×1517、7 步/4 section/参考 2/成品 1；`qa-agent-run.png` 卡上方无播报文案。 |

## 复拍结果（4 页浅/深 + 运行态，build 03:30:18）

- **docs**：空态 `bottomGap=23px`（无大空白）；上传 hint 2 行均衡；浅/深一致。
- **code**：`align=start`，空态卡高见上；`qa-code.png` 三列不再失衡；浅/深一致。
- **chat**：placeholder 浅 5.36 / 深 5.12；浅/深一致。
- **gallery**：浅色 **6 个产出**（卡宽 245px，`minmax(220px,1fr)` + `align-content:start`，密度修复可见），深色 **0 个产出**（外部 agent 在两次截图之间清空了 media，空态）→ **数据漂移，非缺陷**；页脚「共 N 个产出 · 本地生成物 · 仅本机可见」。
- **运行态**：`qa-agent-run.png` / `-dark.png` 更新（03:45–03:46），卡片 760×1517、7 步全 done、参考来源 2 / 参考立绘 2（640×640）/ 提示词 4 行+5 标签 / 成品 1；无横向溢出。

## 新问题

- **无新增 P2/P3**。
- 观察（非缺陷）：① gallery 浅色 6 条 / 深色 0 条，源于其它 agent 期间清空 media（如需同态交付，待数据稳定后增量复拍即可）；② 运行态卡新增「已写入当前会话」归档条，与「已归档到文档工作室」并列，两条绿色状态条信息略重复（P3 观察，不阻塞）；③ 截图后 dist 又被重建（其它模块），gallery 若需最新版建议冻结后增量复拍。

## 收口声明

**✅ 本组收口（docs-code-chat-gallery）**

- DCG-22 / DCG-26 / DCG-27 **全部关闭**；DCG-23 复核仍关闭；本轮无新增 P2/P3。
- 累计回归清单（Round 1–15）中本组剩余项：**无**（历史 P3 观察项如桌宠遮挡、gallery 数据态波动均记录在案，不属本组阻塞）。
- 本轮未修改任何源码；仅新增 `progress/qa/docs/*` 截图、`.tmp/qa/*` 探针与本节内容；主题已恢复 aurora，未启停 57301。
- 后续建议：若 docs/code/chat/gallery 或 Agent 卡片再有功能级改动，只需按本文件同一套探针做**增量复拍**（≥2 张图/次即可）。

### life-3 Round B–E 读图与复拍

- **Round B**（`life/chat.png` + `life/dorm-dark.png`）：浅色对话空态/模式条/composer placeholder 均正常（占位符已用 `--text-3`，实测浅 5.36:1、深 5.12:1）；会话标题已变为「联网创作 · 少女前线 95式」（原「???」问题关闭）。深色宿舍：小屋头部/主题条/名册/收起按钮全量跟随主题，无浅色残留块。
- **Round C**（`life/settings-dark.png` + `life/settings-data.png`）：深色设置厂商分组一致；数据分区 4 张卡（本机目录 / 小屋运行时 / 备份与重置 / 数据维护）全部新语言。小屋运行时诊断组实测：`主题 10（内置 10 · 精灵图 9 · 视频 1 · 节点 70）`、`当前主题 大肥鱼的小屋`、`loopEndAwait/pendingTarget/returnTo`、`SSE clients`、`缓存命中 94%`、节点历史表 + 自动活动（关闭/5/15/30 分钟）分段按钮；`GET /api/house/stats` 数据驱动，无溢出。
- **Round D**（`life/chat-drawer-900.png` + `life/dorm-900.png`，首轮为深色）：抽屉从左侧滑出（280×1000），覆盖顶栏与「会话」按钮；宿舍 900 宽主题卡 4 张 + 「← 左右滑动查看更多主题 →」提示；角色筛选 chips 折 2 行（云岚单独一行）。
- **Round E**（浅色 900 复拍 + 读图）：`life/{dorm,settings,chat}-900.png` 与 `life/chat-drawer-900.png` 已用浅色重拍（深色版另存 `*-900-dark.png`）。浅色抽屉同样无遮罩/关闭按钮；宿舍 900 下固定桌宠压住第 4 张主题卡的「激活/导出」按钮。
- 文本探针补充（`life-probe3`）：设置数据维护卡含「图像任务 0 个 / 视频任务 0 个 / 3D 渲染任务 0 个」+「清理图像/清理视频/清理3D 渲染/清空全部媒体任务」；备份与重置含「下载设置 JSON / 复制 JSON / 选择 JSON 导入」（file input `accept=application/json,.json`）；宿舍换肤入口为桌宠素材面板「目标住客 + 当前皮肤 chip（当前：默认 SVG 立绘）」+ PetDock `data-skin` 同步。

### life-4 回归结果（对手 Round 1–5 清单）

| ID | 原级别 | 状态 | 证据 / 说明 |
| --- | --- | --- | --- |
| QA-VIS-01 小屋占首屏 | P2 | **部分关闭 → P3 接受** | 新增「收起」省电开关：点击后 HouseStage 卸载、`videos=0`、暂停条「小屋已暂停（收起省电） · 点击展开继续」，刷新后仍保持 `is-collapsed`（localStorage 持久化通过）。默认展开时 1000 高视口仍占 84%，建议 ≤900 宽或 ≤1100 高默认收起（可选）。 |
| QA-VIS-02 / 16 主题条滚动提示 | P3 | **关闭** | 900px 实测 `mask-image` 渐隐生效 + 文案「← 左右滑动查看更多主题 →」；筛选 chips 折行无横向溢出（chips 2 行属样式观察，保留 P3）。 |
| QA-VIS-03 窄屏无会话入口 | P2 | **关闭** | `.chat-side-toggle` 在 ≤940px 显示（62×28），点击后 `.chat-side.chat-side-open` x=0/w=280/h=1000，点会话后自动关闭（probe 6 步全通过）。 |
| QA-VIS-04 / 11 会话标题「???」 | P2 | **关闭** | 会话标题现为「联网创作 · 少女前线 95式」；两条会话标题重复（P3 观察，非渲染缺陷）。 |
| QA-VIS-08 Agent 运行态未覆盖 | P2（覆盖缺口） | **转其他 QA 覆盖** | 共享 QA 文档中 agent-ui 组已有「CDP 构造 SSE 真实渲染」Round 10，life 组不再重复开项。 |
| QA-VIS-09 厂商行密度 | P3 | **仍开（已改善）** | 新增搜索框 + 本地/云端分组（可收起），行高仍 102px、首屏需滚动 159px；可接受，保留 P3。 |
| QA-VIS-10 assistant 无说话人 | P3 | 仍开（未复测） | 本轮未点开会话气泡（留待下一轮或按需）。 |
| QA-VIS-12 选中态彩边 | P3 | **仍开** | probe：`.dormmate.active` 计算值浅色 `rgb(180,83,47)`、深色 `rgb(217,119,87)`，仍为 accent 彩边（与 v2 规范偏差，等 companion owner 决定）。 |
| QA-VIS-13 深色媒体亮度 | P3 | **壳层 blur 关闭** | `.house-stage`/frame `backdrop-filter: none`（去 blur 生效）；深色下媒体仍亮（观察项保留，建议可选 `brightness(.92)`）。 |
| QA-VIS-14 `--text-3` 对比度 | P2 | **关闭** | computed：浅 `#6f6a63`（5.36 / 4.96 / 4.67）、深 `#918c85`（5.12 / 5.52 / 4.71），全部 ≥4.5:1；token 断言 8/8 PASS。 |
| composer placeholder | P2 | **关闭** | placeholder 计算色 = `--text-3`（浅 5.36:1 / 深 5.12:1）。 |
| QA-VIS-15 浅色 warn 文字 | P3 | **部分关闭** | 模式条正文改 `--text-3` 后 4.96/5.52 通过；`chip.warn` 浅色仍 4.38:1（差 0.12），保留 P3。 |
| QA-VIS-17 桌宠遮挡 | P3 | **仍开（范围扩大）** | 1600：压住宿舍主题卡 / 设置最后一行厂商操作区；900：压住 `.pet-pack-grid`（重叠 148×101）和第 4 张主题卡按钮；`content` 底 padding 仍 32px。 |
| 换肤 / 小事件（新功能） | — | **部分验证** | 换肤：PetPackPanel 目标住客 + 皮肤 chip + PetDock `data-skin` 广播代码/入口存在（未实际分配皮肤，避免改数据）；小事件：PetDock 10% 概率/10 分钟节流（代码审阅 + 未触发）。 |
| 小屋省电（新功能） | — | **通过** | 收起/展开/持久化/暂停条/视频卸载全部实测。 |

### life-5 新发现问题（life 组，点名 owner）

| ID | 级别 | owner | 位置 | 现象 / 证据 | 修复建议 |
| --- | --- | --- | --- | --- | --- |
| **QA-VIS-L1** | **P2** | core（`Chat.tsx` / `app.css`） | 移动端会话抽屉 | 打开抽屉后**没有任何可见关闭方式**：抽屉 z=70 覆盖顶栏与 `.chat-side-toggle`（toggle 位于 84,74，被 0–280px 抽屉盖住）；无遮罩、无 Esc 监听、无关闭按钮；唯一退出路径是点某条会话（会顺带切换会话）。900px 浅/深截图均复现。 | ① 抽屉加 `.chat-side-mask` 遮罩（点击关闭，`z-index: 65`）；② header 右侧加关闭 X；③ `useEffect` 监听 Esc → `setMobileSideOpen(false)`。改动小、无数据影响。 |
| QA-VIS-L2 | P3 | core（`Chat.tsx` / `agent.css`） | `.agent-mode-chip` 浅色 | `--accent #b4532f` on `--accent-soft`(10% over bg) 实测 **4.05:1**（<4.5，11.5px 可点文本）；深色 4.9:1 通过。 | 浅色下 chip 文字改 `--text` 或 `--text-2`（保留 accent 图标/边框），或把 accent-soft 底改 `surface-2`。 |
| QA-VIS-L3 | P3 | 数据卫生 | 对话列表 | 两条会话标题完全相同「联网创作 · 少女前线 95式」，难以区分。 | 标题生成加「· 2」或保留时间后缀；测试数据可在发布前清理。 |
| QA-VIS-L4 | P3 | settings | 数据分区 | 小屋运行时卡片信息密度高（chips + 3 子块 + 历史表 + 分段按钮），1600×1000 首屏只看到上半；窄屏滚动 2432px。 | 可接受（诊断组），建议默认折叠历史表「最近节点历史」为 details。 |

### life-6 剩余待修与覆盖缺口

**待修（按优先级）**
1. **QA-VIS-L1（P2，core）抽屉无关闭** —— 唯一新 P2，建议本轮修。
2. QA-VIS-17（P3，core/PetDock）桌宠遮挡：窄屏给 `.content` 加 `padding-bottom: 120px`，或 ≤940px 桌宠默认 s 号 / 半透明。
3. QA-VIS-15 + L2（P3，core/agent.css）`chip.warn` 浅色 4.38、`agent-mode-chip` 浅色 4.05。
4. QA-VIS-12（P3，companion）选中态彩边 vs v2 规范。
5. QA-VIS-09（P3，settings）行高/密度；L3 重复标题；L4 诊断卡折叠。

**覆盖缺口**
- 「选择 JSON 导入」的文件选择 + 差异确认弹窗未实际点开（只读验证了按钮与 `accept`）。
- 换肤实际分配后的 PetDock 同步、小事件气泡概率触发未实测（避免改数据/随机不稳定）。
- 900×1000 深色截图已存 `life/*-900-dark.png`，未逐张读图（几何与浅色一致，深色一致性已由 1600 深色覆盖）。

### life-7 life 组结论

- 本轮构建（宿舍省电/换肤/小事件、设置小屋诊断组/导入差异/分类清理、聊天移动端抽屉、`--text-3` 与 placeholder 修复、house 去 blur）**逐项复拍 + 探针验证**：浅/深 1600 三页 + 900 三页 + 抽屉态 + 设置数据分区，共 16 张图；三页 `pageOverflowX=false`、无 overflow 元素。
- **无 P1**；1 条新 P2（QA-VIS-L1 抽屉无关闭）；已关闭 5 条旧 P2（QA-VIS-14/placeholder/03/04/11）与 2 条 P3（02/16），1 条部分关闭（01），1 条转其他 QA（08）。
- 剩余 P3 5 条 + 覆盖缺口 3 项，均不影响当前可交付性。

### life-8 QA-VIS-L1 修复验证 + 缺口覆盖（2026-11-24 04:3x，构建 04:07:35）

**验证方式**：Edge+CDP（`life-fix8.mjs` / `life-event8.mjs`），900×1000 浅/深抽屉逐操作断言 + 设置 JSON 导入差异弹窗（CDP `DOM.setFileInputFiles`）+ 换肤 API→PetDock `data-skin` + 桌宠小事件（运行时注入 `Math.random=0.01` 强制命中 10% 分支，测后清理测试记忆）。未改源码、未重启 57301、结束时 theme=aurora。

#### 1) 移动端抽屉（QA-VIS-L1）— 关闭

| 步骤 | 断言结果 | 结论 |
| --- | --- | --- |
| 初始 | `open=false`、无 mask、toggle 可见（84,74,62×28）、close 按钮在抽屉外不可见 | ✅ |
| toggle 打开 | `open=true`；`.chat-side-mask` 出现：`display:block`、`z=65`、`rgba(10,8,6,.38)`、覆盖 900×1000；抽屉 280×1000（z=70）；关闭 X 可见（233,15，34×28，`aria-label=关闭会话列表`） | ✅ |
| 点 mask | `open=false`，mask 移除，抽屉滑回 x=-286 | ✅ |
| Esc | `open=false`，mask 移除 | ✅ |
| 点会话 | `open=false`，消息渲染（messages=1） | ✅ |
| 深色（midnight）打开 | 同上：mask block/z65、关闭 X 可见、抽屉 280×1000；scrim 与深色主题协调 | ✅ |

截图：`progress/qa/life/chat-drawer-900.png`（浅色，遮罩+关闭 X+新对话按钮）、`progress/qa/life/chat-drawer-900-dark.png`（深色）。

#### 2) 覆盖缺口

- **JSON 导入差异弹窗**：`progress/qa/life/settings-import-diff.png`。CDP 选择 `import-sample.json` 后弹出「确认导入设置」（640px）：6 个字段 diff 行（称呼 旅行者→QA 导入样例、助手语气 warm→concise、Blender 路径（空）→… 共 3 项「覆盖」，主题/对话模型/桌宠大小「相同」）+「文件里还有 1 个厂商配置，不会创建或覆盖厂商与 API Key」提示 + 取消/确认按钮；点击取消后弹窗关闭、**未写入任何设置**（modalClosed=true，settings 未变）。
- **换肤 → PetDock 同步**：`progress/qa/life/dorm-skin-petdock.png`。`PUT /api/dorm/skins {roommateId:'shenxue', packId:'dsh'}` → 200；宿舍页 `.pet-dock[data-skin='dsh']` + canvas 存在；随后 `PUT packId:null` 还原 → `data-skin=''`。API 复核 `GET /api/dorm/skins` = `{}`（未留测试数据）。
- **小事件气泡触发态**：`progress/qa/life/pet-event-bubble.png`。运行时注入 `Math.random=0.01` 点击桌宠一次：`starnest.pet.randomEventAt` 写入；气泡文案先为点击台词「结论先说。」，随后切换为事件台词「……这段代码我看了三遍，替你脸红。」；`/api/dorm/memories` 写入「小屋随机事件：……」，截图后按 `at` DELETE 清理（memories 已恢复空）。

#### 3) 新观察（均为 P3，不阻塞）

- 遮罩 `background: rgba(10, 8, 6, 0.38)` 为硬编码色值（与既有 `.overlay` 一致）；若要严格 token 化可后续统一到 `color-mix`。
- 小事件气泡出现在桌宠上方，1600×1000 宿舍页会轻微压住「小屋主题包」头部行右侧（仅气泡 7 秒生命周期）。
- 两条会话标题仍完全同名（QA-VIS-L3，数据卫生）。

#### 4) 剩余 P3 与 owner

| ID | owner | 内容 |
| --- | --- | --- |
| QA-VIS-17 | core（PetDock）+ 布局 owner | 固定桌宠遮挡：1600 宿舍主题卡/设置厂商操作区、900 `.pet-pack-grid`（重叠 148×101）与第 4 张主题卡按钮；建议窄屏 `.content` 加底部留白或桌宠默认 s 号。 |
| QA-VIS-L2 | core（`Chat.tsx` / `agent.css` / `app.css`） | `.agent-mode-chip` 浅色对比度 4.05:1（<4.5）；建议文字改 `--text`/`--text-2` 或底色改 `surface-2`。 |
| QA-VIS-L3 | core（`Chat.tsx` 标题生成）/ 数据 | 两条会话标题同为「联网创作 · 少女前线 95式」，建议加序号/时间后缀并清理测试会话。 |
| QA-VIS-L4 | settings | 小屋运行时卡片信息密度高（chips + 3 子块 + 历史表 + 分段按钮），建议「最近节点历史」默认折叠。 |
| QA-VIS-09 | settings | 厂商行高 102px、搜索+分组后首屏仍需滚动 159px（已改善，可接受）。 |
| QA-VIS-10 | core（Chat） | assistant 消息无说话人标签（可选）。 |
| QA-VIS-12 | companion | `.dormmate.active` 仍为 accent 彩边；按 v2 规范应细线加深 + 1px 外环。 |
| QA-VIS-15 | core（app.css / agent.css） | 浅色 `chip.warn` 文字对比度 4.38:1（差 0.12）；模式条正文已修复。 |

#### 5) life-8 结论

- **QA-VIS-L1（P2）已关闭**：遮罩点击 / Esc / 关闭 X / 点会话四条关闭路径全部实测通过，浅深色一致；`toggle` 不再被遮挡。
- life 组**无剩余 P1/P2**；剩余 P3 共 6 条（17/L2/L3/L4/09/10/12/15 中 17/L2 为本次点名，其余为既有）+ 观察 3 条。
- 覆盖缺口全部补齐：JSON 导入差异弹窗、换肤 PetDock 同步、小事件气泡触发态；测试数据已还原（skins 空、memories 空、设置未改、theme=aurora）。

---

# QA · docs-code-chat-gallery 组 · Round 16 — 跨页一致性（chat / gallery / dorm / settings）

> **图注（build 时间）**：截图对应 dist `index-B62ywYls.js` / `index-C2cacR-d.css`，构建时间 **2026-11-24 04:45:59**；截图 04:50。为让 Chat「批量创作」入口进入构建，我在 04:41:33 执行过一次 `vite build`（源码只读，仅刷新构建产物），随后其它 agent 于 04:45:59 重建，截图基于后者；截图后 dist 又于 04:59:25 重建（其它模块），如需发布级证据可增量复拍。
> 本轮读图 **2 张**：`qa-chat.png`、`qa-gallery.png`；dorm/settings 用探针（dorm 截图 1600×2400 已覆盖「今日小屋」卡；settings 在 `data` 分区滚动到「小屋运行时」卡）。
> 产物：`progress/qa/docs/qa-chat.png`、`qa-gallery.png`、`qa-dorm.png`、`qa-settings.png`；探针 `.tmp/qa/probe-round16.json`、`probe-gallery-tags.json`。

## 跨页一致性（浅色 + 深色 token 探针）

| 指标 | chat | gallery | dorm | settings | 结论 |
| --- | --- | --- | --- | --- | --- |
| 卡片背景（浅/深） | `#fff` / `rgb(28,28,26)` | 同左 | 同左 | 同左 | ✅ 全站 token 一致 |
| 卡片描边 | `rgba(29,28,26,.09)` / 深 `rgba(236,236,234,.09)` | 同左 | 同左 | 同左 | ✅ |
| 圆角 | 12px | 12px | 12px | 12px | ✅ |
| 页面栅格间距 | flush | 18px | 18px | 18px | ✅ |
| `.card-title` 字号/字重 | 13/600 | 13/600 | 13/600 | **13.5/600** | ⚠️ settings 偏大 0.5px（P3） |
| 横向溢出 | false | false | false | false | ✅ |
| 深色白色残留块（面积>2000） | 0 | 0 | 0 | 0 | ✅ 无硬编码浅色 |
| CTA 可见 | 「批量创作」toolbar top=122 ✅ | 工具栏/继续卡按钮全可见 ✅ | 今日小屋 4 按钮可见 ✅ | 运行时卡刷新/复制可见 ✅ | ✅（dorm/settings 需正常滚动） |

## 页面检查要点

- **chat**：`批量创作` ghost 入口在工具栏右侧可见（title「一次为最多 5 个角色生成插画（逐条顺序执行）」）；历史会话 3 条（标题/预览/时间/置顶/删除）均正常；无 active 会话 → hero 空态（`qa-DCG-05` 同源观察）；运行态批量卡片 0（无进行中批次）；联网创作提示条/composer 正常；无横向溢出。
- **gallery**：工具栏 2 行（搜索 / 类型 chips / 厂商 / 引擎 / **排序（最新优先·尺寸·引擎·耗时）** / 网格·列表 / 提示词库 / 刷新 + 全选·清空·导出·删除所选）；5 个产出卡（245px，3 chips/卡）；「继续创作」卡含 primary「去图像工作室生成」+ ghost「去视频工作室」「打开提示词库」；页脚「共 5 个产出 · 本地生成物 · 仅本机可见」。
- **dorm**：「今日小屋」卡 `.dorm-today` 184px 高，top=1222（1600×1000 首屏外，属既有 QA-VIS-01 P3）；小屋舞台 719px；今日小屋 4 按钮（保存此刻 / 去小屋 / 大肥鱼的小屋 / 让 TA 们聊两句）；5 张卡、无横向溢出；深色 token 正常。
- **settings**：「小屋运行时」卡位于 `data` 分区（3 个诊断块，标题「小屋运行时 诊断在线 刷新」）；滚动到卡后 CTA 可见；无横向溢出；深色 token 正常。

## 新发现（全部 P3/观察，**无 P2**）

| ID | 级别 | 位置 | 现象 / 证据 | 建议 + owner |
| --- | --- | --- | --- | --- |
| QA-X1 | P3（信息架构） | 画廊主页面 | 主画廊工具栏与卡片均**无标签条**（`tagLike=[]`）；标签管理只在「提示词库」弹窗内（`.gallery-tag-editor` / `.gallery-tag-row`，「标签（可选，用于分类筛选）」「批量加标签」）。 | 若产品预期主画廊有标签筛选，需 media-lab 在工具栏补 tags chips；若设计如此，在 README/提示词库入口文案中说明。Owner：media-lab。 |
| QA-X2 | P3（一致性） | `settings.css` `.card-title` | 设置页卡片标题 13.5px，其余三页 13px（浅/深都一样）。 | 统一为 13px（或反之全站 13.5），Owner：settings。 |
| QA-X3 | P3（冗余） | 画廊工具栏 + 「继续创作」卡 | 「提示词库」入口出现两次（工具栏 ghost + 继续卡 ghost）。 | 保留主入口、把卡片按钮改为次级文字链或去掉。Owner：media-lab。 |
| QA-X4 | P3（层级） | `Chat.tsx` `.chat-toolbar` | 「批量创作」为 ghost 文本，与「系统提示 / 隐藏思考」同组；功能是主操作但视觉权重低（浅色下可发现）。 | 可加 chip/图标提升可发现性，或与「联网创作」分组。Owner：agent-ui。 |
| QA-X5 | 观察 | 对话侧栏 | 有 3 条历史会话但均非 active，首屏为 hero 空态（未自动选中最近会话），与 `QA-DCG-05` 同源。 | 可默认选中最近会话或保留现状。Owner：core/Chat。 |
| QA-X6 | 观察 | 宿舍首屏 | 「今日小屋」卡 top=1222，1600×1000 首屏不可见（小屋 stage 719px 占位），属既有 QA-VIS-01 P3（可通过收起小屋缓解）。 | 沿用既有建议。Owner：companion。 |

## 深色 token 复核（探针，不出图）

4 页 dark：卡片 `rgb(28,28,26)`、描边 `rgba(236,236,234,.09)`、圆角 12px、`whiteBgInDark=0`、`pageOverflowX=false`；dorm 内容 3158/1331、settings 1756/931（正常滚动）。**无浅色硬编码残留。**

## Round 16 结论

- **跨页一致性通过**：4 个新功能页在卡片层级/间距/描边/圆角/CTA/深浅色 token/横向溢出上一致；**未发现 P2**（无需点名紧急修复）。
- 新记录 6 条 P3/观察（QA-X1~X6，均非阻塞，owner 已标注）。
- 说明：本轮只读源码；为捕捉「批量创作」新入口刷新过一次构建产物（04:41），截图基于其后 04:45:59 的构建；此后 04:59 又有其它模块重建，若需要发布级跨页证据建议冻结后增量复拍这 4 张。

---

# QA · docs-code-chat-gallery 组 · Round 17 — 批量创作完成态 / PetDock / 抽屉 / 标题去重 / 画廊标签条

> **图注（build 时间）**：截图对应 dist `index-BUq5xVN8.js`，构建时间 **2026-11-24 05:49:39**；截图 06:01:37–06:01:50。截图后 06:21 由其它模块重建（`index-Ly7T4IH0.css`，主 JS 内容哈希未变），如需发布级证据可冻结后增量复拍。
> 本轮读图 **2 张**：`qa-chat.png`（批量完成态）、`qa-gallery.png`（标签快捷条）；PetDock/抽屉/批量卡结构用探针（`.tmp/qa/probe-round17.json`、`probe-petdock.json`）。
> 批量卡使用 **CDP 桩**（拦截 `POST /api/agent/illustration/batch`、`GET /api/agent/batches/:id`、`/qa-fixture/*`），不写后端数据；用于标题去重的 2 条同名临时会话已删除。

## 任务验证结果

| 任务 | 结果 | 证据 |
| --- | --- | --- |
| 1) chat 浅色 + 批量完成态 | ✅ 通过 | 工具栏「批量创作」可见（title「一次为最多 5 个角色生成插画」）；桩提交后卡 `data-status=done`，「已完成 3/3 完成 · 06:01」，3 项 succeeded（缩略图/1 条来源/0 参考图/演示引擎/在画廊中定位/复制来源链接/步骤详情），footer「写入当前会话」「保存为文档」，`aria-label="批量进度 3/3"`；无横向溢出。 |
| 2) PetDock 覆盖区域命中 | ✅ 遮挡修复生效 / ⚠️ 交互回归（P2） | 探针：`.pet-dock`、`.pet-stage` computed `pointer-events: none`，`.pet-tools` auto；`elementFromPoint` 立绘中心/左上 → `div.messages`（`hitPage=true`），工具区 → `button.pet-tool`（预期）。**但立绘点击/拖动/右键菜单全部不可达**，详见 QA-R17-P2。 |
| 3) 会话标题「· 2」去重 | ✅ 通过 | 连续创建 2 个同名会话 → 返回「QA-R17 去重测试」「QA-R17 去重测试 · 2」（`server/routes/chat.ts uniqueTitle`）；截图侧栏可同时看到两条；临时会话已删。 |
| 4) 900px 抽屉 浅/深 | ✅ 通过 | 900px `.chat-side-toggle` display=flex；点击后 `.chat-side-open`、遮罩 `rgba(10,8,6,.38)`；遮罩点击关闭 ✓、Esc 关闭 ✓；深色抽屉 `rgb(28,28,26)`、无横向溢出；浅/深截图各一。 |
| 5) 画廊标签快捷条（WIP） | ✅ 已上线可用 | `.gallery-tag-quickbar`：「提示词标签 全部 军装2 立绘2 日系1」+「点击筛选关联作品，并与提示词库筛选联动」；排序 3 个 select（厂商/引擎/排序方式）+「降序」按钮；9 个产出、无横向溢出。 |

**截图**：`progress/qa/docs/qa-chat.png`（1600×2200）、`qa-gallery.png`（1600×1000）、`qa-chat-narrow.png` / `qa-chat-narrow-dark.png`（900×1000，抽屉展开态）。

## 新发现

| ID | 级别 | 位置 | 现象 / 证据 | 建议 + Owner |
| --- | --- | --- | --- | --- |
| **QA-R17-P2** | **P2（交互回归）** | `PetDock`：`app.css .pet-dock/.pet-stage { pointer-events:none }` | 桌宠立绘区域不再接收指针事件：点击说话/拖动换位/右键菜单全部不可达（真实右键在立绘中心无 `.pet-context-menu`）；`.pet-tools` 默认 `opacity:0`，只有把鼠标移到**不可见的 78×24 工具区**才变 `opacity:1`（悬停立绘中心仍为 0）→ 💬 按钮实际不可发现，桌宠由可交互降级为纯装饰。探针：`probe-petdock.json`（stagePE=none、toolsOpacity=0、afterHoverStage.opacity=0、contextMenuOnStage=false）。 | 容器保持 `pointer-events:none` 的同时，对立绘 ` .pet-sprite`/`.pet-stage` 内容恢复 `pointer-events:auto`（仅占立绘范围），或**常显** 💬 工具按钮/把工具区默认可见；若产品确认接受「纯装饰」，请把该决定记入 HANDOVER 并降级 P3。Owner：**core / PetDock**。 |
| QA-R17-01 | P3（布局） | `Chat.tsx` hero 容器 `style={{ margin:'auto' }}` + hero 条件未排除 batchRuns | 批量卡出现后 hero 仍渲染，`margin:auto` 吃掉剩余空间：hero 与批量卡间约 **475px** 空白，批量卡被推到消息区底部（`qa-chat.png` 可见）。 | hero 条件加 `!batchRuns.length`（或 batch 出现时隐藏 hero）；或 hero 改 `margin:'0 auto'`。Owner：agent-ui。 |
| QA-R17-02 | P3（文案） | `AgentBatchCard` 头部 batch id | 显示「batch **tch_qa_r17**」（`slice(-10)` 把 `batch_` 前缀截断成 `tch_`），辨识度低。 | 改为 `batch_qa_r17`（slice(-8)）或完整 id。Owner：agent-ui。 |
| QA-R17-03 | P3（数据卫生） | 对话侧栏 | 残留乱码标题「???????????,????????????」与两条旧「联网创作 · 少女前线 95式」重名数据（非本次去重逻辑问题）。 | 发布前执行 `scripts/reset-demo-data.mjs`。Owner：lead/data。 |
| QA-R17-04 | P3（密度，可选） | 批量卡每项 | 每项重复「在画廊中定位本次结果 / 复制来源链接」×3 行，密度略高。 | 折叠进「步骤详情」或 hover 显示。Owner：agent-ui（可选）。 |

## 剩余 P3 与 owner（本组）

| ID | 级别 | Owner | 说明 |
| --- | --- | --- | --- |
| QA-R17-P2 | **P2（待确认取舍）** | core / PetDock | 立绘交互/右键菜单不可达 + 💬 不可发现（若接受纯装饰则降 P3 并记录） |
| QA-R17-01 | P3 | agent-ui | hero 与批量卡之间 475px 留白 |
| QA-R17-02 | P3 | agent-ui | batch id 截断显示 |
| QA-R17-03 | P3 | lead/data | 测试会话乱码/重名数据 |
| QA-R17-04 | P3 | agent-ui | 批量项操作重复（可选） |
| QA-X1~X4（Round 16） | P3 | media-lab / settings / agent-ui | 标签条位置、settings 标题字号、提示词库入口重复、批量入口层级 |

## Round 17 结论

- 批量创作入口与完成态卡片、900px 抽屉（遮罩/Esc/深色）、会话标题「· 2」去重、画廊标签快捷条**全部通过**。
- **新增 1 个 P2**：PetDock 因立绘 `pointer-events:none` + 工具条默认透明导致桌宠交互不可达/不可发现，需 core/PetDock 确认取舍（已在本文点名）。
- 另记 4 条 P3；本轮只读源码，临时会话已清理，主题恢复 `aurora`，未启停 57301。

---

# QA · docs-code-chat-gallery 组 · Round 18 — PetDock 修复复核 + 冻结前最后回归

> **图注（build 时间）**：截图对应 dist 构建 **2026-11-24 07:04:23**（截图 07:06:11–07:06:19）；随后 07:07:59 又有其它模块重建（`index-CXmSWfPL.js`），冻结后按文末「发布级复拍清单」重拍即可。
> 本轮读图 **2 张**：`qa-chat.png`、`qa-gallery.png`；PetDock 交互与抽屉用探针（`.tmp/qa/probe-round18.json`）。批量卡沿用 CDP 桩（同 Round 17），无后端写入。

## PetDock 修复复核（QA-R17-P2 → ✅ 关闭）

| 检查 | 结果 |
| --- | --- |
| computed | `.pet-dock` PE=none、`.pet-stage` PE=**auto**、`.pet-tools` PE=auto、工具默认 `opacity: 0.55`、3 个按钮 |
| 立绘命中 | `elementFromPoint` 立绘中心 → **`canvas.pet-sprite`**（`inStage=true / inSprite=true`）✅ |
| 点击说话 | 左键点击 → `.pet-bubble` 出现，文案「结论先说。」✅ |
| 右键菜单 | 右键 → `[data-testid=pet-context-menu]` 打开，按钮「💬 打开聊天 / 🎨 换肤 ▸ / 🏠 回宿舍 / 🙈 隐藏桌宠」✅ |
| 工具常显/可点 | 默认 `opacity=0.55`（悬停→1），工具中心 `elementFromPoint` → `button.pet-tool`（title「说句话」），点击出现气泡 ✅ |

结论：**遮挡修复与交互/可发现性同时满足，QA-R17-P2 关闭**（本组历史 P2 清零）。

## 复拍结果

- **chat 浅色（批量完成态 + PetDock 常显工具）**：`qa-chat.png`（1600×2200）——卡 `done`、3/3 完成、3 项 succeeded（来源/缩略图/步骤详情）、footer「写入当前会话/保存为文档」，无横向溢出。
- **gallery 浅色（标签快捷条 + 排序）**：`qa-gallery.png`（1600×1000）——「提示词标签 全部 军装2 立绘2 日系1 + 联动说明」；厂商/引擎/排序 3 个 select；7 项产出；无横向溢出。
- **900px 抽屉**：`qa-chat-narrow.png`（900×1000，展开态）——`chat-side-open`、遮罩 `rgba(10,8,6,.38)`、遮罩点击关闭=true、无横向溢出。

## 回归 QA-R17-01 / QA-R17-02（仍未修，agent-ui WIP）

| ID | 状态 | 证据（本轮实测） |
| --- | --- | --- |
| QA-R17-01（hero 与批量卡空白） | ❌ 仍开（P3） | `heroVisible=true`、`heroBottom=962`、`cardTop=1449` → **gap=486px**；`qa-chat.png` 中 hero 与批量卡之间大片留白、卡被推到底部。源码 `Chat.tsx`（mtime 4:38）hero 仍 `margin:'auto'` 且条件未排除 `batchRuns`。Owner：agent-ui。 |
| QA-R17-02（batch id 截断） | ❌ 仍开（P3） | 头部/徽标文本「batch **tch_qa_r17**」（`AgentBatchCard.tsx:142 slice(-10)`，mtime 4:15）。Owner：agent-ui。 |

→ 均非阻塞；发布前由 agent-ui 决定修复或列入已知问题。

## 本轮新问题

- **无新增 P2/P3**。（沿用观察：批量项操作链接重复 R17-04；会话列表测试/乱码数据 R17-03。）

## 发布级复拍清单（冻结后执行）

| 优先级 | 图片 | 页面 / 状态 | 复拍方式 |
| --- | --- | --- | --- |
| P0 | `progress/qa/docs/qa-chat.png` | `#/chat` + 批量完成态（CDP 桩 POST/GET batch + `/qa-fixture`）+ PetDock 常显 | `.tmp/qa/capture-round18.mjs`（或 round17） |
| P0 | `qa-gallery.png` | `#/gallery` + 提示词标签条（seed `starnest.gallery.prompts`）+ 排序 | 同上脚本 gallery 段 |
| P0 | `qa-chat-narrow.png` / `qa-chat-narrow-dark.png` | 900×1000 抽屉展开（遮罩/Esc），浅/深 | 同上 drawer 段 + PATCH midnight |
| P1 | `qa-docs.png` / `qa-docs-dark.png` | `#/docs`（若 `docs-code.css` 有更新则必须重拍） | `.tmp/qa/capture-round14/15.mjs` |
| P1 | `qa-code.png` / `qa-code-dark.png` | `#/code`（同上） | 同上（数据态用临时文件+删除） |
| P1 | `qa-agent-run.png` / `qa-agent-run-dark.png` | `#/chat` + 构造 SSE（7 步/来源/参考/成品） | `.tmp/qa/capture-agent-run.mjs` |
| P2 | `qa-dorm.png` | `#/dorm` 1600×2400（今日小屋卡） | `.tmp/qa/capture-round16.mjs` |
| P2 | `qa-settings.png` | `#/settings?s=data` 滚动到「小屋运行时」卡 | 同上 |
| P2 | `qa-gallery-dark.png` | 同 P0，深色 | PATCH midnight → 同脚本 |
| P3 | `qa-chat-dark.png` | `#/chat` 整页深色（批量卡完成态可选） | 同上 |

**复拍前置**：冻结构建并记录 dist `index-*.js/css` hash 与时间；数据先清理（docs=0、workspace 空，画廊可按需 seed demo）；全部图写入 `progress/qa/docs/` 并更新 `progress/README.md` 索引；主题统一 aurora 收尾；复拍后跑 `node scripts/verify-ui.mjs --only=docs/code/chat/gallery`（或逐页）确认无白屏/布局崩坏。

## Round 18 结论（冻结前最后一轮）

- **PetDock P2 关闭**；chat 批量完成态、画廊标签条、900px 抽屉复拍通过；**QA-R17-01/02 仍开（P3，agent-ui）**；本轮无新增问题。
- 本组剩余 P3：R17-01（hero 留白）、R17-02（batch id 截断）、R17-03（测试/乱码会话数据）、R17-04（批量项操作重复，可选）+ Round 16 的 QA-X1~X4（标签条位置/settings 字号/入口重复/批量入口层级）。
- 发布级截图以冻结后按上表复拍为准；本轮只读源码、未启停 57301、主题恢复 `aurora`、无临时数据残留。

### life-9 Round 9（2026-11-24 06:30 build）— 宿舍安全区/回忆筛选/冷却/💬 + QA-VIS-17 回归

**采集**（`life-round9.mjs` / `life-round9b.mjs` / `life-round9c.mjs` / `life-round9d.mjs`，均 Edge+CDP，未重启 57301）：
- `progress/qa/life/dorm.png`、`dorm-dark.png`（1600×1200 浅/深）
- `progress/qa/life/dorm-900.png`（900×2600 浅，含角色筛选、体检筛选、今日小屋、回忆筛选、安全区；拍前已清理 QA 夹具）
- `progress/qa/life/settings-local.png`（1600×1200，本地引擎 / Ollama 状态）
- 深色拍前 PATCH midnight 并校验 token（`--bg #141413` / `--surface #1c1c1a` / `--text-3 #918c85` / scheme=dark），拍后恢复 aurora（GET 确认）。

#### 1) QA-VIS-17 桌宠遮挡：**部分关闭（仍有 P3 残留）**

| 场景 | 结论 | 证据 |
| --- | --- | --- |
| 容器空白区 | 不再拦截 | `.pet-dock` computed `pointer-events:none`；dock 内非 sprite 区域命中页面元素 |
| 底部安全区（max scroll） | **通过** | `.dorm-page` padding-bottom：1600→96px、900→112px；dorm/settings/chat 三页 max-scroll 审计 `coveredCount=0`（无按钮/卡片与 dock 相交） |
| 主题卡按钮（900） | **仍遮挡** | 滚动「千问」卡「激活」按钮到 dock 带：按钮 rect(764,911,44×28)，`elementFromPoint(786,925)` → `CANVAS.pet-sprite`（`interceptedByPet=true`） |
| 主题卡按钮（1600） | **仍遮挡** | 「月见」卡「导出」按钮 rect(1486,1111,62×28)，`elementFromPoint(1517,1125)` → `CANVAS.pet-sprite` |
| 名册右列卡（900） | **仍遮挡** | 第 4 列「灵犀」卡 rect(683,795,183×260)，卡中心 (801,925) → `CANVAS.pet-sprite` |
| 设置厂商操作区 / 聊天发送按钮 | 通过（无几何重叠） | 1600 设置滚动后无重叠；900 聊天发送按钮 (789,947) 在 dock 上方，无遮挡 |

- 根因：`.pet-dock` 已是 `pointer-events:none`，但 **`.pet-stage` 仍为 `pointer-events:auto`**（`app.css:1731`），精灵本体（152×116）依旧拦截其覆盖区域的点击，且 stage 承担点击说话/拖拽。若产品目标是「完全不遮挡」，需把 stage 改为 `pointer-events:none` 并把「说话/拖拽」只保留在 💬/工具或菜单（会失去直接点精灵说话与拖拽）。
- 缓解现状：安全区已覆盖页面底部场景；P3 建议保留为已知取舍，或给 stage 加 `pointer-events:none` + 长按菜单移动。
- 💬 工具：hover 后 `.pet-tools` opacity `0.55→1`，真实鼠标点击 💬 后 `.pet-bubble` 出现「别熬夜，脑子会掉帧。」（PASS）；工具常态半透明可见。

#### 2) 回忆筛选 5 类 + 计数（PASS）

注入 4 条 qa 夹具（chat/housemate/moment/random）后：
- 计数：**全部 4 / 聊天 1 / 室友互动 1 / 小屋时刻 1 / 随机事件 1**。
- 逐类点击：每类 active 切换正确，列表仅显示对应类型（类型徽章 + 文本一一对应）；回到「全部」恢复 4 条。
- 测试后按 `at` 删除夹具，`GET /api/dorm/memories` 复核为空（`memoryAfter` 全 0）。

#### 3) 冷却倒计时（PASS）

- 点击今日小屋「让 TA 们聊两句」→ 约第 5 秒按钮变「**冷却中 20s**」（`countdownVisible=true`），900 截图亦可见「冷却中 16s」倒计时；20s 后恢复可点。
- 产生的 qianwen/yuejian「室友互动」回忆与 4 条夹具已在测试后按 `at` 删除；`memoryAfter` 为空。

#### 4) 今日小屋 / 保存此刻（PASS）

- 今日小屋卡存在：主题缩略图加载成功、当前节点 chip、在场住客 chip、3 条气泡记录、保存此刻/去小屋按钮。
- 点击「保存此刻」→ toast「已把此刻记进回忆（未安装 html2canvas，图片截图降级为文字）」；新增 1 条 type=moment 回忆（测试后已删除）。`POST /api/dorm/moment` 截图分支因未安装 html2canvas 走文字降级，属预期降级路径。

#### 5) L2 / L3 / L4 回归

| ID | 状态 | 证据 |
| --- | --- | --- |
| QA-VIS-L2（agent-mode-chip 对比度） | **仍开（P3）** | computed：浅色 color `rgb(180,83,47)`、bg `rgba(180,83,47,.1)`（11.5px）→ 4.05:1，仍 <4.5；CSS 未变。 |
| QA-VIS-L3（重复会话标题） | **仍开（P3）** | 4 条会话中两条同名「联网创作 · 少女前线 95式」；另有一条标题为乱码符号（数据卫生问题）。 |
| QA-VIS-L4（小屋诊断卡密度） | **仍开（P3）** | 设置→数据→小屋运行时卡：`details=0`（最近节点历史未折叠），卡高 672px/首屏仅上半。 |
| 既有 P3 | 仍开 | QA-VIS-09（厂商行密度）、10（assistant 说话人）、12（选中态 accent 彩边）、15（chip.warn 浅 4.38）。 |

#### 6) 新功能补充验证

- **Chat 批量创作**：工具栏「批量创作」按钮存在；点击打开「批量角色插画」Modal（角色/指令每行一个、模型选择、填入示例/清空提示词），取消可关闭（PASS）。
- **Settings 本地引擎(Ollama) 同步**：导航新增第 8 项「本地引擎」；Ollama 卡存在并自动检测：当前无 Ollama 厂商 → 显示 warn 引导「还没有 Ollama 厂商：请到…添加 Ollama 预设」+ `ollama serve` / `pull` 指南；「同步本地模型」按钮仅在检测在线时出现（当前不可见，属合理降级）。ComfyUI 卡显示离线/6 模板/队列 0，toast 提示安装路径（PASS，引导清晰）。
- **深色**：`dorm-dark.png` 与浅色结构一致，token 正确，无浅色残留块；主题结束已恢复 aurora。

#### 7) life-9 结论与剩余 P3（owner）

- **无 P1/P2**；QA-VIS-17 由「仍开」→ **部分关闭**：底部安全区（96/112px）与容器 pointer-events 已修复底部/空白区遮挡，但 `.pet-stage` 精灵本体仍拦截主题卡按钮（900 激活 / 1600 导出）与名册右列卡，属 P3 已知取舍。
- 剩余 P3：**QA-VIS-17**（core/PetDock，stage pointer-events 与布局）、**QA-VIS-L2**（core：Chat/agent.css，4.05:1）、**QA-VIS-L3**（core：Chat 标题生成/数据，重复+乱码标题）、**QA-VIS-L4**（settings：诊断卡历史折叠）、QA-VIS-09（settings）、QA-VIS-10（core）、QA-VIS-12（companion）、QA-VIS-15（core）。
- 测试数据已全部还原：`GET /api/dorm/memories` 全空、theme=aurora、未改源码、未重启 57301。

---

# QA · docs-code-chat-gallery 组 · Round 19（发布候选）— 5 项修复验证 + 冻结前复拍

> **图注（build 时间）**：截图对应 dist `index-vwGsZb3n.js` / `index-DwugN_ny.css`，构建 **2026-11-24 08:41:47**；截图 08:44:55–08:45:03。本轮读图 **2 张**（`qa-chat.png`、`qa-gallery.png`）；其余用探针（`.tmp/qa/probe-round19.json`）。批量卡使用 CDP 桩（id `batch_b711a9c4d`），无后端写入。

## 一、5 项修复定向验证

| # | 修复项 | 结论 | 实测证据 |
| --- | --- | --- | --- |
| 1 | hero 与批量卡空白 | ✅ **关闭** | hero 条件已加 `!batchRuns.length`：`heroAbsent=true`；卡片顶部距消息区顶部 **28px**（目标 28px）；截图可见卡上移、无大留白。 |
| 2 | batch id 显示 | ✅ **关闭** | 头部显示「batch_**b711a9…**」，`title` 为完整 `batch_b711a9c4d`（`shortBatchId()` 生效）；短 id（如 `batch_qa_r17`）完整显示。 |
| 3 | 批量项操作折叠 | ✅ **关闭** | 每项 1 个 `<details class="agent-batch-more">`（summary「更多」），来源/参考/步骤收进折叠，行内仅保留主链接；密度明显下降。 |
| 4 | `agent-mode-chip` 对比度 | ✅ **关闭** | computed `color: rgb(29,28,26)`（`--text`）在 `accent-soft` 叠 bg 上 **13.85:1**（原 accent 色 3.97:1）。 |
| 5 | PetDock「穿透模式」开关 | ⚠️ **功能可用，但存在 P2 单向陷阱** | 右键菜单含「🖱️ 穿透模式（不挡点击）」；点击后 `.pet-stage` PE=none、`localStorage['starnest.pet.clickThrough']=true`、立绘中心 `elementFromPoint` 命中页面内容（穿透生效）。**但开启后无法再打开菜单**（详见 QA-R19-P2）。 |

## 二、⚠️ 本轮新发现 P2（阻塞发布就绪）

### QA-R19-P2（P2，交互死胡同）— PetDock 穿透模式开启后无法通过 UI 关闭

- **位置**：`src/web/components/PetDock.tsx`（`clickThrough` / `toggleClickThrough` / 右键菜单唯一入口）。
- **现象**：开启穿透后 `.pet-stage` 全部 `pointer-events:none`，右键/长按立绘不再触发菜单；`.pet-tools` 仅「说句话/去宿舍/收起桌宠」三个按钮，**没有菜单或穿透开关入口** → 无法执行菜单里的「🖱️ 关闭穿透模式」；且状态写入 `localStorage`，刷新后仍保持穿透。用户只能清站点数据/开发者工具恢复，属于交互死胡同。
- **修复建议（Owner：core / PetDock）**：
  1. 穿透模式下在 `.pet-tools` **常显**一个「🖱️ 穿透中」toggle 按钮（`pointer-events:auto`），点击关闭穿透；或
  2. 工具条永久增加「菜单」按钮（打开同一 context menu）；或
  3. 至少「穿透」不持久化（刷新自动复位）作为兜底。
  推荐 1（体验最好、改动最小）。
- **发布判定**：修复前**不能宣布「docs-code-chat-gallery 组发布就绪」**；其余 4 项修复已通过，本轮无其它 P1/P2。

## 三、复拍结果（chat / gallery / 900 抽屉）

- **chat**：`progress/qa/docs/qa-chat.png`（1600×2200）——批量完成态 + PetDock 常显工具；hero 隐藏、gap 28px、id「batch_b711a9…」、每项「更多」折叠；无横向溢出。
- **gallery**：`qa-gallery.png`（1600×1000）——标签快捷条「提示词标签 全部 军装2 立绘2 日系1」、排序 3 个 select、11 个产出；无横向溢出。
- **900 抽屉**：`qa-chat-narrow.png`（900×1000）——展开、遮罩 `rgba(10,8,6,.38)`、遮罩点击关闭=true；无横向溢出（未读图，探针为准）。

## 四、本轮 P1/P2 结论与剩余 P3

- **P1：无。P2：1 个新增（QA-R19-P2，core/PetDock）**；其余 5 项修复中 4 项关闭、第 5 项功能可用但缺退出路径。
- **发布状态：候选 — 待 QA-R19-P2 修复并重建后复拍即可宣布「发布就绪」。**
- 本组剩余 P3：QA-R17-03（测试/乱码会话数据，lead/data）、QA-X1（标签条位置，media-lab/产品确认）、QA-X2（settings `.card-title` 13.5px，settings）、QA-X3（提示词库入口重复，media-lab）、QA-X4（批量入口层级，agent-ui，可选）。R17-01/02/04 已关闭。

## 五、最终发布级复拍清单（冻结后执行）

| 优先级 | 图片 | 页面 / 状态 | 复拍方式 |
| --- | --- | --- | --- |
| P0 | `progress/qa/docs/qa-chat.png` | `#/chat` + 批量完成态（CDP 桩）+ PetDock（**确认穿透模式已关闭**） | `.tmp/qa/capture-round19.mjs` |
| P0 | `qa-gallery.png` | `#/gallery` + 标签快捷条（seed `starnest.gallery.prompts`）+ 排序 | 同上 |
| P0 | `qa-chat-narrow.png` / `qa-chat-narrow-dark.png` | 900×1000 抽屉展开（遮罩/Esc），浅/深 | 同上 + PATCH midnight |
| P1 | `qa-docs.png` / `qa-docs-dark.png` | `#/docs`（若 docs-code.css 有更新必须重拍） | `.tmp/qa/capture-round14/15.mjs` |
| P1 | `qa-code.png` / `qa-code-dark.png` | `#/code`（同上，数据态用临时文件+删除） | 同上 |
| P1 | `qa-agent-run.png` / `qa-agent-run-dark.png` | `#/chat` + 构造 SSE（7 步/来源/参考/成品） | `.tmp/qa/capture-agent-run.mjs` |
| P2 | `qa-dorm.png` | `#/dorm` 1600×2400（今日小屋卡） | `.tmp/qa/capture-round16.mjs` |
| P2 | `qa-settings.png` | `#/settings?s=data` 滚到「小屋运行时」 | 同上 |
| P2 | `qa-gallery-dark.png` | 同 P0，深色 | PATCH midnight → 同脚本 |
| P3 | `qa-chat-dark.png` | `#/chat` 整页深色（批量完成态可选） | 同上 |

**前置**：① 等 QA-R19-P2 修复 + 冻结；② 清理测试数据（docs=0、workspace 空、画廊按需 seed）；③ 全部写入 `progress/qa/docs/` 并更新 `progress/README.md` 索引；④ 主题 aurora 收尾；⑤ 复拍后跑 `node scripts/verify-ui.mjs`（docs/code/chat/gallery）确认无白屏/布局崩坏。

### life-10（发布候选 · 2026-11-24 08:36 build）— chip 对比度 / PetDock 穿透模式 / 剩余 P3 回归

**采集**（`life-round10.mjs`、`life-round10b/c/d.mjs`；Edge+CDP；未重启 57301；结束 theme=aurora）：
- `progress/qa/life/dorm.png`、`dorm-dark.png`（1600×1200 浅/深，build 08:36）
- `progress/qa/life/settings-local.png`（本地引擎 / Ollama + ComfyUI 状态）
- `progress/qa/life/settings-data.png`（数据与目录；小屋运行时历史已折叠）

#### 1) agent-mode-chip 对比度（QA-VIS-L2）— **关闭**

computed：`color: rgb(29,28,26)`（`--text`）on `background: rgba(180,83,47,.1)`；按页面底色 `rgb(247,246,244)` 合成有效背景 `rgb(240,230,224)` → **13.85:1**（此前 4.05:1），11.5px 文本 ≥4.5 通过。

#### 2) PetDock 穿透模式 — **核心可用，但发现 1 条新 P2**

| 步骤 | 实测 |
| --- | --- |
| 右键立绘 → 菜单 | 菜单出现（196×163），含「🖱️ 穿透模式（不挡点击）」项（182×28） |
| 合成鼠标点击菜单项 | 菜单关闭，但 `clickThrough` 仍为 `null`（未切换）；记录 pointerdown/click 目标为空元素——疑似窗口 `pointerdown` 关闭菜单与菜单项 click 竞争 |
| 同 tick 程序化 `item.click()` | ✅ 切换成功：`localStorage['starnest.pet.clickThrough']=true`、`.pet-stage` computed `pointer-events:none` |
| 开启后立绘区域 | ✅ `elementFromPoint(dock 中心)` → **BUTTON（页面主题角色筛选 chip）**，不再命中 `pet-sprite` |
| 💬 工具 | ✅ hover 后工具可见，真实点击 💬 触发气泡「结论先说。」 |
| **退出路径（重新关闭）** | ❌ 右键立绘/工具区均打不开菜单（菜单唯一入口是 `.pet-stage` 的 contextmenu，此时 pointer-events:none）；300ms 后仍无菜单，`canDisableFromUI=false`。状态持久化（localStorage），页面重载后仍处于穿透，只能清 localStorage/开发者工具恢复。 |
| 清理 | QA 通过 `localStorage.removeItem` + reload 恢复 `stagePE=auto`。 |

- **结论**：穿透模式**默认关闭、默认行为不受影响**；开启后主体功能正常（不挡点击 + 💬 可用），但**没有 UI 退出路径**，且鼠标激活疑似被 pointerdown 关闭竞争吞掉。评为 **P2**（新功能自陷，发布前建议修）。
- 建议（core/PetDock）：
  1. 菜单关闭逻辑加 `if (menuRef.current?.contains(event.target)) return;`，或给菜单项 `onPointerDown={e => e.stopPropagation()}` 兜底；
  2. 穿透开启时在 `.pet-tools` 提供常驻「退出穿透」按钮（或在 dock 角落显示「穿透中」chip，点击退出）；
  3. 或把 contextmenu 监听挂到 `.pet-dock` / `.pet-tools`（tools 仍 `pointer-events:auto`），让右键菜单在穿透态可达。

#### 3) 剩余 P3 回归（life-9 → life-10）

| ID | 状态 | 证据 / 说明 |
| --- | --- | --- |
| QA-VIS-17 桌宠遮挡 | **部分关闭（仍 P3）** | 穿透模式开启后立绘不再拦截（命中页面 BUTTON）；但默认仍拦截主题卡按钮/名册右列卡；且开启后无法 UI 退出（新 P2）。 |
| QA-VIS-L2 chip 对比度 | **关闭** | 13.85:1（见上）。 |
| QA-VIS-L3 重复/乱码会话标题 | **仍开（P3）** | 4 会话中 2 条同名「联网创作 · 少女前线 95式」，另有 1 条乱码标题「???????????,????…」；owner=core/Chat 数据卫生。 |
| QA-VIS-L4 小屋诊断卡密度 | **关闭** | 小屋运行时卡新增「最近节点历史 最近 13 条 · 展开」折叠（`details=1`），卡高 672→**474px**；截图 settings-data.png 可见。 |
| QA-VIS-09 厂商行密度 | **仍开（P3）** | 7 行厂商、首行 102px；信息条 65px；搜索+分组已改善但首屏仍需滚动。owner=settings。 |
| QA-VIS-10 assistant 说话人标签 | **仍开（P3）** | 点开会话：user `.msg-head`=「旅行者3 小时前」，assistant `.msg-head` 为空；owner=core/Chat。 |
| QA-VIS-12 住客卡选中态彩边 | **仍开（P3）** | `.dormmate.active` computed `border-color: rgb(180,83,47)` + accent-soft 外环（v2 规范要求细线加深+1px 外环）；owner=companion。 |
| QA-VIS-15 浅色 chip.warn 对比度 | **关闭** | `--warn` 现为 `#7a520c`；`.chip.warn`（CC BY-NC-SA 4.0）computed `rgb(122,82,12)` on `rgba(147,101,15,.12)` → **5.9:1**（此前 4.38）。 |

#### 4) 其他确认

- 深色 dorm：token 校验通过（`--bg #141413` / `--surface #1c1c1a` / `--text-3 #918c85` / scheme=dark），结构与浅色一致；主题结束恢复 aurora。
- 设置「本地引擎」：8 个分区导航；Ollama 卡在无厂商时显示引导（warn）+ `ollama serve` / `pull` 提示，ComfyUI 离线/8 模板/队列 0；「同步本地模型」仅检测在线时出现（合理降级）。
- `settings-data.png`：小屋运行时折叠历史、诊断 chips、自动活动分段、导入差异入口、数据维护分类清理均在；无横向溢出。

#### 5) 最终 life 组复拍清单（发布后/修 P2 后执行）

1. 浅色：`dorm.png`（1600×1200）、`settings-local.png`、`settings-data.png`、`chat.png`（空态+联网创作条）
2. 深色：`dorm-dark.png`（PATCH midnight → 校验 `--bg/--surface/--text-3/color-scheme` → 截图 → 恢复 aurora）
3. 窄屏 900：`dorm-900.png`（含筛选/今日小屋/安全区）、`chat-drawer-900.png` + `-dark`（遮罩/关闭 X/Esc/点会话）
4. 桌宠：`pet-event-bubble.png`（强制小事件）、穿透模式开关（修 P2 后补 `dorm-penetration.png`）
5. 设置：`settings.png`（厂商分组）、`settings-data-dark.png`；聊天：`chat-conv.png`（气泡）、批量创作 Modal
6. 复跑探针：L2/L4/L15 对比度与折叠断言、回忆筛选计数、冷却倒计时、安全区 max-scroll `coveredCount=0`

#### 6) life-10 结论

- **P1：0；P2：1**（新功能 PetDock 穿透模式开启后无法从 UI 关闭 + 鼠标激活疑似被 pointerdown 竞争吞掉；默认关闭，不影响未使用用户）。
- **不写「life 组发布就绪」**：待 core/PetDock 修 P2 并回归后，可签「life 组发布就绪」。P3 剩余 5 条（17/L3/09/10/12），均有 owner，不影响主流程。
- 测试数据未改动（仅 localStorage 穿透开关已清、theme=aurora、无新增回忆）；未改源码、未重启 57301。

---

# QA · docs-code-chat-gallery 组 · Round 20（发布就绪判定）

> **图注（build 时间）**：截图对应 dist `index-C-NsZXbu.js` / `index-Bp77OKau.css`，构建 **2026-11-24 10:23:45**；截图 10:30:41–10:31:01。本轮读图 **2 张**（`qa-chat.png`、`qa-gallery.png`）；其余为探针（`.tmp/qa/probe-round20.json`）。自动选会话/人格消息头用 2 条临时会话（含 persona `shenxue`）播种，验证后已删除（conv 回 0）。

## 一、6 项修复定向验证（5 项关闭 + 1 项未完成）

| # | 修复项 | 结论 | 实测证据 |
| --- | --- | --- | --- |
| 1 | Chat 自动选中最近会话 | ✅ 关闭 | 播种「较早/最近」两条会话后打开 `#/chat`：`activeConv="QA-R20 最近会话"`、`hero=false`、`msgCount=1`（自动加载消息）。 |
| 2 | assistant 消息头显示人格名 | ✅ 关闭 | assistant `.msg-head` = **「深雪 刚刚」**（会话 persona=`shenxue`，`loadConversation` 恢复 personaId 后渲染人格名）。 |
| 3 | agent-mode-chip 对比度 | ✅ 关闭 | computed `color: rgb(29,28,26)`（`--text`）在 `accent-soft` 叠 bg 上 **13.85:1**。 |
| 4 | 设置分区标题 13px | ✅ 关闭 | `settings-section-head`「数据与目录…」fontSize **13px** / 600；`.card-title` 也是 13px。 |
| 5 | 宿舍选中态柔和 | ✅ 关闭 | `.dormmate.active`：border `rgba(29,28,26,.17)`（line-strong）、外环 `0 0 0 1px` 同色、背景 `accent-soft`、`transform: none`（无彩色边框/位移）。 |
| 6 | 媒体 CTA 吸底 | ✅ 关闭 | `#/image` `.media-submit-bar`：`position: sticky`、`bottom: 0`、z=6，1600×1000 下 rect 811–865 **完整可见**。 |
| 7 | 桌宠穿透模式可经工具条 🖱️ 关闭 | ❌ **未完成（P2 仍在）** | 开启穿透后 `.pet-tools` 仍只有 3 个按钮（说句话/去宿舍/收起桌宠），**无 🖱️ 关闭入口**（`canCloseViaToolbar=false`）；`.pet-stage` PE=none 后右键菜单不可再打开 → 仍无法通过 UI 关闭（细节见下）。 |

## 二、P1/P2 判定与阻塞项

### QA-R19-P2（P2）— 仍开：PetDock 穿透模式「工具条关闭」未落地

- **证据**：源码 `PetDock.tsx`（mtime 8:09）中穿透开关仍**只有右键菜单一个入口**（`toggleClickThrough` ↔ 菜单项）；`.pet-tools` 渲染固定 3 个按钮（346–356 行）。本轮 build 10:23:45 已包含该源码，实测 `toolbarButtons=[说句话,去宿舍,收起桌宠]`、`canCloseViaToolbar=false`、开启后 `stagePE=none` 且右键无菜单。
- **影响**：开启穿透后用户无法通过 UI 关闭（状态持久化 localStorage），仍属交互死胡同。另一个 QA 组（life）也独立报告了同一 P2。
- **修复建议（Owner：core / PetDock）**：在 `.pet-tools` 增加常显（或 `clickThrough` 时显示）的第 4 个按钮：
  `<button className="pet-tool" title="关闭穿透模式" onClick={toggleClickThrough}>🖱️</button>`；
  或加「菜单」按钮打开同一 context menu。修复后重建，预计 1 次探针（点击 🖱️ → `stagePE=auto` + `localStorage=false`）+ 1 张截图即可闭环。
- **发布判定**：P1=0，P2=1（上述）→ **暂不能输出「docs-code-chat-gallery 组发布就绪」**；其余 5 项修复均通过且无新问题。

## 三、复拍截图（3 张）

- **chat（有历史自动选中）**：`progress/qa/docs/qa-chat.png`（1600×1000）——侧栏「QA-R20 最近会话」高亮、assistant 头「深雪」、toolbar "深雪 人格" chip、PetDock 工具常显；无横向溢出。
- **gallery**：`qa-gallery.png`（1600×1000）——标签快捷条「提示词标签 全部 军装2 立绘2 日系1」、排序 3 个 select、4 个产出；**第 2 张渲染卡显示 `.gallery-media-fallback`「点击预览」**（媒体文件缺失时 fallback 正常，属数据/media P3 信息，非布局缺陷）；无横向溢出。
- **900 抽屉**：`qa-chat-narrow.png`（900×1000）——展开、遮罩 `rgba(10,8,6,.38)`、当前会话保持一致；无横向溢出。

## 四、剩余 P3（本组）

- QA-R17-03（测试/乱码会话数据）：本轮验证时 conv=0，未再出现；仍建议发布前不 seed 测试会话。Owner：lead/data。
- QA-X1（标签条位置，media-lab/产品确认）、QA-X2（已关闭）、QA-X3（提示词库入口重复，media-lab）、QA-X4（批量入口层级，agent-ui，可选）。
- 新信息：画廊某渲染卡媒体文件缺失 → `.gallery-media-fallback` 正常；建议 media-lab 清理失效产出或补占位图（P3 info）。

## 五、最终发布级复拍清单（冻结后；等 QA-R19-P2 修复）

| 优先级 | 图片 | 页面/状态 | 复拍方式 |
| --- | --- | --- | --- |
| **P0（阻塞）** | —— | 先验证 PetDock 工具条 🖱️ 可关闭穿透（探针 + 1 图） | 新增探针：开启→点工具按钮→`stagePE=auto` |
| P0 | `progress/qa/docs/qa-chat.png` | `#/chat` + 历史会话自动选中 + 人格消息头（可用临时会话播种后清理） | `.tmp/qa/capture-round20.mjs` |
| P0 | `qa-gallery.png` | `#/gallery` 标签快捷条 + 排序（seed `starnest.gallery.prompts`） | 同上/round19 |
| P0 | `qa-chat-narrow.png` / `qa-chat-narrow-dark.png` | 900×1000 抽屉展开（遮罩/Esc） | 同上 + PATCH midnight |
| P1 | `qa-docs.png` / `-dark`、`qa-code.png` / `-dark` | docs/code（文件未再变可复用 Round 15 图） | `.tmp/qa/capture-round14/15.mjs` |
| P1 | `qa-agent-run.png` / `-dark` | 构造 SSE 运行态卡 | `.tmp/qa/capture-agent-run.mjs` |
| P2 | `qa-dorm.png`、`qa-settings.png` | 今日小屋卡 / 小屋运行时卡 | `.tmp/qa/capture-round16.mjs` |
| P2 | `qa-gallery-dark.png`、`qa-chat-dark.png` | 深色复拍 | PATCH midnight → 同脚本 |

**前置**：① 修复 QA-R19-P2 并重建；② 清理测试数据（本轮临时会话已删，conv=0）；③ 图写 `progress/qa/docs/` 并更新 `progress/README.md` 索引；④ 主题 aurora 收尾；⑤ `node scripts/verify-ui.mjs` 校验 docs/code/chat/gallery 无白屏。

## Round 20 结论

- 6 项修复中 **5 项关闭**（自动选会话/人格消息头/chip 对比度/设置标题 13px/宿舍选中柔和/媒体 CTA 吸底），**1 项未落地**：PetDock 穿透模式工具条关闭入口（QA-R19-P2 仍开，P2）。
- **P1=0，P2=1** → **本轮不能判「docs-code-chat-gallery 组发布就绪」**；待 core/PetDock 按上述一行改动修复 + 重建后，1 轮定向复核即可签「发布就绪」。
- 本轮只读源码、未启停 57301、主题恢复 aurora、临时会话已清理、无其它数据残留。

### life-11（发布就绪判定 · 2026-11-24 10:23 build）— 穿透双向复核 + 最终回归

**采集**（`life-round11.mjs` / `life-round11b.mjs`；Edge+CDP；未重启 57301；结束 theme=aurora、测试会话已删除）：
- `progress/qa/life/dorm.png`、`dorm-dark.png`（1600×1200 浅/深）
- `progress/qa/life/settings-local.png`（本地引擎 / Ollama + ComfyUI）
- `progress/qa/life/settings-data.png`（数据与目录 / 小屋运行时折叠）

#### 1) 桌宠穿透模式双向 — **❌ P2 仍未修复（构建与描述不符）**

当前服务构建：`index-C-NsZXbu.js`（2026-11-24 10:23:45）；PetDock 源码 mtime 2026-11-24 08:09:28。
构建产物与源码中 `.pet-tools` 仍为 3 个按钮：`💬 说句话 / 去宿舍 / 收起桌宠`，**没有 🖱️「关闭穿透」工具**；右键菜单项仍为「🖱️ 穿透模式（不挡点击）」唯一开关。

| 步骤 | 实测 |
| --- | --- |
| 右键立绘 → 菜单 | ✅ 菜单出现，含「🖱️ 穿透模式（不挡点击）」 |
| 开启（程序化 click） | ✅ `clickThrough=true`、`.pet-stage` computed `pointer-events:none` |
| 开启后立绘区域 | ✅ dock 中心 `elementFromPoint` → **BUTTON（页面内容）**，不再命中 pet-sprite |
| 工具条 | ❌ 仍只有 3 项（`closeToolFound=false`）；无 🖱️ 关闭入口 |
| 开启后右键菜单 | ❌ `menuInEnabled.menu=false`（stage 已穿透，菜单唯一入口不可达）；立绘/工具右键均无法再开 |
| 结果 | 状态写入 `starnest.pet.clickThrough=true` 并持久化；**无 UI 退出路径**，只能清 localStorage。QA 已恢复 |
| 💬 | ✅ 开启态下 💬 仍可触发气泡 |

**结论：life-10 的 P2（单向陷阱）仍在**。推测 lead 所述「工具条 🖱️ 关闭」修复未同步到 PetDock.tsx / 未重构建；请 owner 确认后重跑构建。

#### 2) 本轮其他修复验证 — 全部 PASS

| 项 | 结果 |
| --- | --- |
| 宿舍选中态柔和（QA-VIS-12） | ✅ `.dormmate.active`：border `rgba(29,28,26,.17)`（line-strong）、background `rgba(180,83,47,.1)`（accent-soft）、box-shadow 0 0 0 1px line-strong、transform none → **关闭** |
| assistant 消息头显示人格名（QA-VIS-10） | ✅ 构造会话（persona=深雪）后 `.msg-head` =「旅行者 刚刚」/「深雪 刚刚」→ **关闭** |
| Chat 自动选中最近会话 | ✅ 造 2 条临时会话后打开 `#/chat`：容器默认激活「QA11-B 最新会话」并加载 2 条消息（无需点击）；测试会话已 DELETE，剩余 0 |
| agent-mode-chip（L2） | ✅ computed color `rgb(29,28,26)`（上一轮实测 13.85:1，未回退） |
| 小屋运行时折叠（L4） | ✅ `details=1`、卡高 474px（「最近节点历史 7 条 · 展开」） |
| chip.warn（QA-VIS-15） | ✅ 保持 `--warn #7a520c` / 实测 5.9:1（未回退） |
| 会话标题 L3 | ✅ 当前会话数据已清零（0 条），本轮 2 条测试标题唯一；无重复/乱码 → 数据卫生层关闭（代码仍以首条消息生成标题，相同首句仍可能同名，属预期，保留观察） |
| 深色 dorm | ✅ token 校验通过（`--bg #141413 / --surface #1c1c1a / --text-3 #918c85 / scheme=dark`），无浅色残留 |

#### 3) 剩余问题（life-11）

| ID | 状态 | owner | 说明 |
| --- | --- | --- | --- |
| **P2 · PetDock 穿透模式无 UI 退出** | **仍开** | core/PetDock | 工具条无 🖱️ 关闭按钮；开启后右键菜单不可达；localStorage 持久化 |
| QA-VIS-17 桌宠默认遮挡 | 仍开（P3） | core/PetDock + 布局 | 默认 `.pet-stage` pointer-events:auto，主题卡按钮/名册右列卡仍会被拦截；穿透模式可缓解但开关有 P2 |
| QA-VIS-09 厂商行密度 | 仍开（P3） | settings | 当前 6 行、首行 102px；搜索+分组已改善，可接受 |
| QA-VIS-L3 会话标题 | 关闭（数据层） | core/数据 | 数据已清；代码仍按首条消息生成标题，建议发布后观察 |
| 其他 | 关 | — | L2 / L4 / L10 / L12 / L15 均关闭 |

#### 4) 发布判定

- **P1：0；P2：1（穿透模式单向陷阱）**。
- **暂不判定「life 组发布就绪」**：需 PetDock owner 把 🖱️ 关闭入口落到 `.pet-tools`（穿透态显示）+ 菜单关闭守卫（`if (menu.contains(target)) return;`），重构建后按下列清单复测即可签发布。
- 修复后最小复测：① nil 态右键开菜单→开启→stage PE none→**工具条出现 🖱️→点击关闭**→stage PE auto→右键菜单可再开；② 穿透态 💬 可触发气泡；③ 刷新后状态持久化正确；④ 主题卡/名册 elementFromPoint 关闭前后对照。
- 最终 life 组复拍清单沿用 life-10 第 5 节（dorm 浅/深、settings local/data、900 抽屉、穿透双向、pet 事件、回忆筛选/冷却/安全区）。

> 备注：本轮发现修复说明与构建不一致，已同步 lead；除此之外 life 组无 P1/P2，主流程可交付。

---

# QA · docs-code-chat-gallery 组 · Round 21（发布就绪）

> **图注（build 时间）**：复核对应 dist `index-Cc6qqqWx.js` / `index-Bp77OKau.css`，构建 **2026-11-24 10:34:19**；截图 10:36:10。本轮读图 **1 张**（`qa-chat.png`），其余为探针（`.tmp/qa/probe-round21.json`）。

## 一、QA-R19-P2 最终闭环（✅ 关闭）

| 步骤 | 实测结果 |
| --- | --- |
| 初始 | `.pet-stage` PE=**auto**、工具条 3 个按钮（说句话/去宿舍/收起桌宠）、`localStorage` 穿透=null |
| 右键立绘 → 菜单 | 菜单打开 ✓（含「🖱️ 穿透模式（不挡点击）」） |
| 开启穿透后 | `.pet-stage` PE=**none**、`localStorage=true`、工具条 **4 个按钮**（新增「🖱️ 关闭穿透模式」，`aria-label=关闭穿透模式`）、`elementFromPoint` 立绘中心命中页面内容（穿透生效） |
| 点击工具条「🖱️」 | `.pet-stage` PE=**auto**、`localStorage=**false**`、工具条回到 **3 个按钮**（关闭按钮消失） |
| 右键菜单恢复 | 菜单重新打开 ✓，5 项：💬 打开聊天 / 🎨 换肤 / 🖱️ 穿透模式（不挡点击）/ 🏠 回宿舍 / 🙈 隐藏桌宠；Esc 可关闭 ✓ |

→ **穿透模式现在可开可关、双向可达，QA-R19-P2 关闭，发布阻塞清除。**

## 二、发布就绪判定

- **P1 = 0，P2 = 0**：本组历史 P2（QA-R17-P2 PetDock 交互不可达、QA-R19-P2 穿透单向陷阱）均已关闭；Round 20 已验证的 5 项修复（自动选会话/人格消息头/chip 13.85/设置标题 13px/宿舍选中柔和/媒体 CTA 吸底）未回退。
- **结论：✅「docs-code-chat-gallery 组发布就绪」（2026-11-24 10:36）**。
- 剩余仅 P3/观察（不阻塞发布）：QA-X1 标签条位置（media-lab/产品确认）、QA-X3 提示词库入口重复（media-lab）、QA-X4 批量入口层级（agent-ui，可选）、QA-R17-03 测试数据建议清理（lead/data）、画廊个别失效产出的 `.gallery-media-fallback`（media-lab 清理或补占位图）。

## 三、最终发布级复拍清单（冻结后按此产出发布截图）

| 优先级 | 图片（`progress/qa/docs/`） | 页面/状态 | 复拍方式 |
| --- | --- | --- | --- |
| P0 | `qa-chat.png` | `#/chat` 默认态（本轮已更新，build 10:34:19）；发布版可另拍「历史会话自动选中 + 人格消息头」 | `.tmp/qa/capture-round20.mjs`（播种后清理） |
| P0 | `qa-gallery.png` | `#/gallery` 标签快捷条 + 排序（seed `starnest.gallery.prompts`） | `.tmp/qa/capture-round19/20.mjs` |
| P0 | `qa-chat-narrow.png` / `qa-chat-narrow-dark.png` | 900×1000 抽屉展开（遮罩/Esc），浅/深 | 同上 + PATCH midnight |
| P0 | PetDock 穿透双向验证 | 开启→工具条 🖱️→关闭→菜单恢复（本轮探针即可作为发布证据，可另存 1 张穿透态图） | `.tmp/qa/capture-round21.mjs` |
| P1 | `qa-docs.png` / `-dark.png`、`qa-code.png` / `-dark.png` | docs/code（若对应源文件未变可复用 Round 15 图） | `.tmp/qa/capture-round14/15.mjs` |
| P1 | `qa-agent-run.png` / `-dark.png` | 构造 SSE 运行态卡 | `.tmp/qa/capture-agent-run.mjs` |
| P2 | `qa-dorm.png`、`qa-settings.png` | 今日小屋卡 / 小屋运行时卡 | `.tmp/qa/capture-round16.mjs` |
| P2 | `qa-gallery-dark.png`、`qa-chat-dark.png` | 深色复拍 | PATCH midnight → 同脚本 |

**执行前置**：冻结构建并记录 dist hash/时间；清理测试数据（docs=0、workspace 空、conv 按需、画廊数据确定）；截图统一写 `progress/qa/docs/` 并更新 `progress/README.md` 索引；主题 aurora 收尾；复拍后跑 `node scripts/verify-ui.mjs`（docs/code/chat/gallery）确认无白屏。

## 四、收口声明

- 本轮只读源码、未启停 57301；主题 `aurora`；`localStorage['starnest.pet.clickThrough']=false`；无数据残留（conv=0）。
- **docs-code-chat-gallery 组 QA 周期至此收口：发布就绪。** 若冻结后仍有相关源码变更，仅需按上表做增量复拍 + 一次 `verify-ui` 即可。

### life-11 签核（2026-11-24 10:34 build `index-Cc6qqqWx.js`）— 穿透模式双向复测通过

> 说明：上一版 life-11 测试的是 10:23 旧构建；本次用**当前构建**（服务 HTML 已指向 `assets/index-Cc6qqqWx.js`，dist 10:34:19 / PetDock 源码 10:33:49）重新验证。

| 复测步骤 | 实测结果 |
| --- | --- |
| ① 右键立绘 → 菜单 | ✅ 菜单出现；含「🖱️ 穿透模式（不挡点击）」项（182×28） |
| ② 开启穿透 → 工具条 🖱️ | ✅ `clickThrough=true`、`.pet-stage` PE=`none`、dock 中心 `elementFromPoint` → **BUTTON（页面内容）**；`.pet-tools` 由 3 项变 **4 项**，出现「关闭穿透模式」🖱️（title/aria 均为关闭穿透模式，24×24，display:grid、opacity:1 可见） |
| ③ 点击 🖱️ | ✅ **真实鼠标点击**后 `localStorage['starnest.pet.clickThrough']="false"`、`.pet-stage` PE=`auto`、工具条回到 3 项、dock 中心重新命中 `pet-sprite`（可交互） |
| ④ 关闭后右键菜单 | ✅ 右键立绘菜单可再次打开（`menu=true`） |
| 附加 · 穿透态 💬 | ✅ 穿透态下点击 💬 仍触发气泡「别熬夜，脑子会掉帧。」 |
| 附加 · 刷新持久化 | ✅ 开启后刷新页面仍保持 `clickThrough=true / PE=none / 4 项工具`；点击 🖱️ 可关闭并恢复 `PE=auto` |

- **判定：life 组发布就绪**（`life-11 发布就绪`）。P1=0、P2=0；life-10 的「单向陷阱」P2 已关闭。
- 唯一残余提示（P3/真机复核项）：在 headless+CDP 下，**合成鼠标点击右键菜单项**仍未切换（菜单关闭但 state 不变；历史同现象，疑似 pointerdown 关闭竞争）。本次先以同 tick 程序化 `item.click()` 进入穿透态再完成 ③④，其余链路全部真实鼠标/真实点击验证。建议发布前用真实鼠标人工点一次「穿透模式」入口（若真机也失败，可给菜单项加 `onPointerDown={e => e.stopPropagation()}` 兜底，不影响已通过的关闭链路）。
- 剩余 P3（不阻塞发布）：QA-VIS-17 桌宠默认遮挡（可用穿透模式缓解）、QA-VIS-09 厂商行密度；L2/L3/L4/L10/L12/L15 均已关闭。
- 最终图集：`progress/qa/life/` 20 张（dorm 浅/深、settings local/data、900 抽屉、回忆筛选/冷却/💬、导入差异、换肤同步、小事件气泡、窄屏等），清单见 `progress/README.md`。
