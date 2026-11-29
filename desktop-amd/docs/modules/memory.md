# 长期记忆模块

> 最后更新：2026-11-29 ｜ 状态：**可用（API + 桌宠对话注入）**，UI 管理页待做
> 相关：`src/server/services/memory.ts`、`src/server/routes/memory.ts`、`src/server/routes/companion.ts`（桌宠对话注入）

## 1. 设计（沿用既有 AIRI 轻方案，本模块是在原实现上**追加**，未推翻）

| 决策 | 理由 |
| --- | --- |
| **不用向量库/embedding** | 单机单用户、量级 10³–10⁴；SQLite 关键词 + 重要度 + 新鲜度足够，零额外依赖 |
| 索引行（≤60 字）+ 正文（≤500 字） | 注入时只给索引，模型按需引用；正文最多带 2 条，控制 token |
| 重要度 1–5 × 新鲜度 | 30 天内满权，90 天后降到 0.5，长期不用的记忆自然沉底 |
| 墓碑软删除（`deleted_at`） | 可恢复，不物理删，避免上下文断链 |
| 归属 `roommate_id`（`'all'` 为通用） | 避免不同人格记忆串味 |
| 注入预算 1200 字（约 800 tokens） | 桌宠对话 1–3 句回复，预算要给对话本身留空间 |

表结构（既有，未改）：`memories(id, roommate_id, kind, summary, body, importance, created_at, last_used_at, deleted_at)`。
`kind ∈ preference | fact | event | milestone | correction | observation`。

## 2. 本轮新增的能力（在原服务上追加）

| 函数 | 作用 |
| --- | --- |
| `searchMemories(roommateId, query, limit)` | **关键词相关性检索**：中文 2 字滑窗 + 英文单词，命中数×2 + 重要度×新鲜度排序；池子取最近 500 条 |
| `buildMemoryBlock(roommateId, query, {budgetChars})` | 按当前这句话检索并拼**注入块**（索引行 + 最多 2 条正文，默认 1200 字预算） |
| `touchMemories(ids)` | 标记被使用，驱动新鲜度衰减 |
| `extractCandidates(text)` | 规则抽取：显式「记住/别忘」、喜好/厌恶、自称名字、重要日期、约定、纠正 |
| `autoRemember(roommateId, text)` | 只写 importance ≥4 的高置信候选 |
| `restoreMemory(id)` / `memoryStats()` | 恢复软删除 / 统计（总数、有效数、按类型） |

## 3. 桌宠对话注入（已改）

`POST` 桌宠对话在拼 prompt 时：

```
按当前这句话检索 → buildMemoryBlock(...)
  ├─ 命中：注入「按需引用，不要生硬复述」的记忆块，并 touch 这些记忆
  └─ 未命中：退回 buildMemoryContext（全量重要记忆），避免"什么都想不起来"
```

原文案（`【你记得的事】（按需引用，不要生硬罗列）`）保持不变，只是内容更聚焦。

## 4. API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/memory?roommateId=&limit=` | 列表 + 统计 |
| GET | `/api/memory/stats` | 统计 |
| POST | `/api/memory` | 新增 `{roommateId?, summary(2–60字), body?, kind?, importance?}`；同摘要自动跳过 |
| POST | `/api/memory/search` | `{roommateId, query, limit?}` 关键词检索 |
| POST | `/api/memory/extract` | `{userText}` **dry-run** 抽取候选（不写库） |
| POST | `/api/memory/auto` | `{roommateId, userText}` 抽取并写入高置信候选 |
| POST | `/api/memory/context` | `{roommateId, query, budgetChars?}` 预览注入块（调试/验收用） |
| DELETE | `/api/memory/:id` | 软删除 |
| POST | `/api/memory/:id/restore` | 恢复 |

## 5. 实测（2026-11-29，UTF-8 经 node fetch 验证）

| 用例 | 结果 |
| --- | --- |
| 新增两条（偏好 + 事件） | 200，`stats.byKind={preference:1}` |
| 重复插入同摘要 | 返回 `相同内容已存在，跳过` |
| `search「深夜」` | 命中「主人喜欢深夜写代码」 |
| `context` 查询「今晚写代码好累」 | 注入块：`- [preference] 主人喜欢深夜写代码` + `· 详情：经常凌晨还在改项目`（51 字） |
| 规则抽取 5 例 | 「记住我对花生过敏」→[fact]i5；「我喜欢听 City Pop」→[preference]i4；「我叫小林」→[fact]i5；「我生日是 5 月 20 日」→[event]i4；「不是周三，是周四开会」→[correction]i5 |
| `auto` 写高置信 | 从「记住我对花生过敏，另外 6 月 1 日要体检」写入 1 条 |
| 软删除 → 恢复 | 有效数 3 → 2 → 3 |
| 测试数据清理 | 已全部删除，开发库 `memories` 归零 |
| 门禁 | `tsc` 0、`verify-all` **9/9 exit 0** |

> 踩坑记录：曾误把既有 `services/memory.ts`（164 行、初始提交里就有）整个覆盖 —— 已 `git checkout` 还原，
> 改为**只追加**。教训：写文件前先确认目标是否已存在实现（`write` 报 "Updated file" 就是危险信号）。

## 6. 下一步

1. UI：设置页或宿舍页加「记忆管理」卡片（列表 / 搜索 / 手动加 / 遗忘 / 恢复 / 统计）
2. 记忆**主动回忆**：桌面陪伴定时用当前窗口标题/时间触发展开（如「你上次说…」）
3. 记忆**去重合并**：同义摘要合并（如「主人喜欢咖啡」「主人爱喝美式」）
4. 与皮套表情联动：重要日期/情绪记忆 → 皮套表情切换

## 7. UI：记忆管理页（`#/memory`）

侧边栏「生活 → 记忆」。左侧「手动记一条」（摘要/正文/类型/重要度/归属）+ 统计（按类型分布）；
右侧记忆列表（类型徽标、★重要度、相对时间、归属、展开正文、遗忘按钮）+ 检索框。

实测（headless Edge）：
- 种入 3 条 → 页头 `有效 3 / 含遗忘 3`，列表 3 条且摘要正确，类型徽标 `事件 1 / 观察 1 / 偏好 1`
- 检索「毕业设计」→ **命中 1 条**（只显示命中项），toast「检索「毕业设计」命中 1 条」
- 点「遗忘」→ 有效 3 → 2，`stats.active=2`
- 截图：`progress/pages/memory-page.png`

修复记录：
1. `listMemories` 原来默认 `'all'` 会**过滤掉其它归属**（`shared`/具体住客都看不到）→ 改为「不传 = 全部，传了 = 通用 + 该住客」；
2. 检索接口原来要求 `roommateId` 必填，前端没传导致 400 → 改为可选（空 = 搜全部归属）；
3. 检索结果原来与全量列表合并（命中 1 条却显示 3 条）→ 改为**只显示命中项**，「清除」恢复全量。

## 8. 主动回忆（到点自己想起来）

`src/server/services/proactive.ts`：扫 `event` / `milestone` 记忆里的「M 月 D 日」，
距今 **0–2 天**（可配 `horizonDays`）→ 生成提醒；同一条记忆**同一天只提醒一次**（kv `proactive.sent`，保留 60 天）。

| 接口 | 说明 |
| --- | --- |
| `GET /api/proactive?roommateId=&horizonDays=` | 返回 `due`（今天未提醒的）、`all`（含已提醒）、`text`（可直接展示的一段话） |
| `GET /api/proactive/text?roommateId=&limit=` | 只要那段话（无则空串），供对话/气泡使用 |
| `POST /api/proactive/ack {memoryId}` | 标记已提醒/已忽略（当天不再出现）；不存在 → 404 |

接入点：
1. **桌宠对话**：把到期项作为「你想起的事（可以主动提一句，但别生硬）」拼进 system prompt；
2. **宿舍气泡** `/api/dorm/pet/proactive`：上下文里加入「明天就到「X」了」（去掉“别忘了”语气词）；
3. **记忆页**：「主动回忆」卡片逐条显示（今天/明天/N 天后 + 摘要 + 已提醒按钮），点完即消失。

实测：无到期 → 空；写入「明天去医院复查」→ `due` 1 条、`text=明天就到「…」了，别忘了`；
「5 天后婚礼」被 2 天窗口排除；`ack` 后 `due` 归零且再 GET 仍为 0；非法 memoryId → 404；
页面显示「明天 / 11 月 30 日去医院复查」并点「已提醒」后变空（截图 `progress/pages/memory-proactive.png`）。

## 9. 去重合并

| 接口 | 说明 |
| --- | --- |
| `GET /api/memory/duplicates?roommateId=&threshold=` | 疑似重复分组（`score` 相似度、`primaryId` 建议保留项、`items`） |
| `POST /api/memory/merge {ids[2..20], primaryId?}` | 合并：保留重要度最高/最早创建的一条，正文按句去重拼接（≤500 字），其余**软删除**；只给 1 条 → 400 |

相似度算法（短中文摘要专用）：
1. 去掉常见停用双字词（`主人/喜欢/爱喝/爱吃/爱听/爱看/特别/非常/觉得/记得`），避免它们占满 n-gram；
2. 中文按 **2 字滑窗**切词、英文按单词；
3. 用**包含度** `交集 / min(|A|,|B|)`（不是 Jaccard）——中文摘要长度差大，Jaccard 会把相似项算得过低（实测 0.18）；
4. 只有 `kind` 相同（或双方都是 `preference`/`fact`）才比较；默认阈值 **0.4**。

实测：三条「喜欢喝咖啡 / 爱喝美式咖啡 / 喜欢咖啡不加糖」→ 检出 1 组（相似度 57%），合并后保留重要度最高的
「主人爱喝美式咖啡」，正文变成「不加糖不加奶。早上必点冰美式」，有效数 3→2，再检测 0 组；
非法（只给 1 条）→ 400。UI：记忆页「疑似重复（N 组）」卡片，点「合并」即生效（截图 `progress/pages/memory-dedupe.png`）。

已知局限（保守设计）：把「主人喜欢喝咖啡」与「爱喝美式咖啡」放在同组时，贪心分组只会合并到一个簇，
可能出现**漏合并**（宁可漏、不要错并）。下一步可改成并查集 + 两两全比较。