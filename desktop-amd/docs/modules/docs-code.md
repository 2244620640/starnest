# 文档工作室 + 代码工作室 · 模块交接文档

> owner：docs-code 模块（写作用域见 `AGENTS.md` 第 4 节）
> 最后更新：2026-11-23（第 2 轮，完整实现）
> 5 分钟接手指南：先看第 1 节职责与第 2 节 API，再看第 4 节「依赖与限制」和第 6 节「已知问题」。

## 1. 模块职责与文件清单

| 功能 | 说明 | 文件（全部归本模块独占） |
| --- | --- | --- |
| 文档上传 / 解析 / 入库 / 动作 / 导出 | 本地解析 PDF、Word、Excel、PPT、文本，落库 `documents` 表，调用模型做摘要/大纲/翻译/重写/抽取/问答，结果导出 Markdown | `src/server/routes/docs.ts`、`src/server/services/extract.ts`、`src/server/services/office.ts` |
| 代码工作区 | `workspace/` 文件树、读写、备份、运行脚本（py/js/ts）、AI 辅助（解释/审查/重构/测试/补全，可选补丁） | `src/server/routes/code.ts` |
| 文档工作室页面 | 上传区 + 列表 + 预览 + 动作工具条 + 结果区 | `src/web/pages/Docs.tsx` |
| 代码工作室页面 | 文件树 + 编辑器 + 运行输出 + AI 面板 | `src/web/pages/Code.tsx` |
| 两个页面专属样式 | 拖拽区、列表、补丁框、工作台三栏布局、响应式断点 | `src/web/styles/docs-code.css` |

`index.ts` 已注册 `docsRoutes` 与 `codeRoutes`（**不要自己 listen / 不要重复注册**）。
页面签名：`export default function DocsPage(_props: { params: URLSearchParams })`（Code 同）。

## 2. 后端 API 一览

所有返回均为 JSON；业务错误统一 `reply.code(4xx).send({ error: '中文说明' })`；不抛英文堆栈。

### 2.1 文档（`src/server/routes/docs.ts`）

| 方法 | 路径 | 请求 | 响应要点 |
| --- | --- | --- | --- |
| GET | `/api/docs` | — | `DocSummary[]`：`id,name,mime,size,kind,createdAt,chars,hasText,warning?,preview,meta` |
| GET | `/api/docs/:id` | — | `DocRecord`（含完整 `text`）；404 中文提示 |
| POST | `/api/docs` | `multipart/form-data`，字段名 `file`（可多个） | `{ documents: DocRecord[], failed: [{name,error}] }`；单文件失败不影响其它文件 |
| POST | `/api/docs/paste` | JSON `{ name?, text }` | `DocRecord`（`kind` 由文件名推断，默认 txt；meta.source='paste'） |
| PATCH | `/api/docs/:id` | JSON `{ text?, name? }` | 更新后的 `DocRecord`；补正文时会清掉 `meta.warning` |
| DELETE | `/api/docs/:id` | — | `{ ok, id }`，同时删除上传原文件与 assets 记录 |
| POST | `/api/docs/:id/transform` | JSON `{ action, instruction?, targetLang?, providerId?, model?, docText? }`，action ∈ summarize/outline/translate/rewrite/extract/ask | `{ text, chunks, usage, truncated, partials?, provider: {id,name,model,label,demo} }` |
| POST | `/api/docs/:id/transform/stream` | 同上（参数完全一致） | **SSE**：`meta` →（可选 `progress`）→ `delta`* → `done`；错误为 `error` 事件。`done.data = { text, chunks, usage, truncated, provider }`。客户端断开即中止上游请求 |
| POST | `/api/docs/:id/export` | JSON `{ format?: 'md'\|'txt'\|'json', content, includeSource?, name?, action?, instruction?, usage?, provider? }` | `{ url: '/api/exports/<编码文件名>', name, format, bytes, chars, includedSource }`；`includeSource:true` 时 md/txt 追加「原文对照」区块（最多 2 万字），json 增加 `sourceText/sourceTextChars/includedSource` |
| POST | `/api/docs/estimate` | JSON `{ text }` | `{ chars, tokens, chunks }`（前端暂未用，留给统计/提示） |

要点：
- **上传解析失败不返回 500**：落库 `text=''`，原因写进 `documents.meta.warning`，前端提示「可粘贴正文」。
- **transform 分块策略**：>24000 字用 `chunkText(text, 8000)` 切块，最多 20 块；逐块调用后做一次「总编」汇总；汇总失败则退化为分块拼接并加提示。`usage` 为多轮累加。
- **模型选择**：`providerId/model` → 设置里的 `defaultDocProviderId/defaultDocModel` → `defaultChatProviderId/defaultChatModel` → 任意启用厂商；都没有才 503。`mock` 演示引擎永远可用（响应里 `provider.demo=true`，前端标注「演示引擎」）。
- `ask` 动作必须带 `instruction`（问题），否则 400；文档无正文时 422 + `hint`。
- DocRecord 定义在 `src/shared/types.ts`，本轮未改共享类型。

### 2.2 代码（`src/server/routes/code.ts`）

所有路径参数都是**相对 `workspace/` 的相对路径**，服务端用 `resolveInside(PATHS.workspace, rel)` + `..` 黑名单 + `realpath` 符号链接校验，越界一律 400/403。

| 方法 | 路径 | 请求 | 响应要点 |
| --- | --- | --- | --- |
| GET | `/api/code/ping` | — | `{ ok, module:'code', implemented:true }` |
| GET | `/api/code/tree` | `?path=`（默认根） | `{ path, parent, workspace:'workspace', entries:[{name,path,type,size?,ext?,mtime?}], total, truncated, hidden }`；目录优先排序；只列目录 + 文本文件；最多 500 项 |
| GET | `/api/code/file` | `?path=` | `{ path,name,size,ext,language,encoding,content,mtime,runnable,runner }`；>512KB → 413，二进制 → 415 |
| PUT | `/api/code/file` | JSON `{ path, content }` | `{ ok, path, size, chars, created, backup? }`；自动建目录；覆盖前备份到 `data/backup/code/` |
| DELETE | `/api/code/file` | `?path=`；目录加 `&recursive=1` | 文件：`{ ok, path, type:'file', backup? }`；目录：必须 `recursive=1`，整目录打 zip 备份到 `data/backup/code/` 后删除，返回 `{ ok, path, type:'dir', backup, files, bytes }`；>50MB 目录拒绝打包 |
| POST | `/api/code/mkdir` | JSON `{ path }` | `{ ok, path, created }`；递归建目录，已存在目录幂等返回 `created:false`；同名文件 400 |
| POST | `/api/code/rename` | JSON `{ from, to }` | `{ ok, from, to, type:'file'\|'dir', backup? }`；目标已存在 409、移动到自身内部 400、路径穿越 400；文件改名先备份 |
| POST | `/api/code/apply-preview` | JSON `{ path?, diff }` | 支持**多文件补丁**（一个 patch 内多个 `---/+++` 段落，可用 `a/`、`b/` 前缀）：单文件返回 `{ ok, content, appliedHunks, rejectedHunks, added, removed, conflicts, originalChars, resultChars, multi:false, files, totals }`；多文件返回 `{ ok, multi:true, files:[{path,exists,ok,appliedHunks,rejectedHunks,added,removed,conflicts,originalChars,resultChars}], totals }`；**只在内存合并、绝不写盘** |
| POST | `/api/code/apply` | JSON `{ path?, diff, baseContent? }` | 真实写盘，支持多文件：逐文件备份后写入；任一文件冲突/无可应用 hunk → 409 且**整批不写**；写盘中途失败会回滚已写文件；单文件兼容返回 `{ ok, path, backup, appliedHunks, added, removed, ... }`，多文件返回 `{ ok, multi:true, files:[{path,backup,added,removed,bytes}], totals }` |
| POST | `/api/code/copy` | JSON `{ from, to }` | 复制文件/目录（目标必须不存在，目录递归复制并跳过符号链接，>50MB 拒绝）：`{ ok, from, to, type, files, bytes }` |
| POST | `/api/code/run` | JSON `{ path }` | `{ ok, stdout, stderr, code, durationMs, timedOut, command, path, runner, timeoutMs }`；脚本失败也是 200（`ok:false`） |
| POST | `/api/code/assist` | JSON `{ path, action, instruction?, providerId?, model? }`，action ∈ explain/review/refactor/tests/complete | `{ text, action, path, patch?: {type:'diff'|'replace', content, path}, usage, provider, truncated }` |

要点：
- **运行规则**：`.py` → `python`（可用 `STARNEST_PYTHON` 指定解释器）；`.js/.mjs/.cjs` → 当前 Node；`.ts/.mts` → `node --import <项目 node_modules/tsx/dist/loader.mjs>`（用绝对 file URL，避免 cwd 解析问题）；其它扩展名 400。超时 30s，用 `taskkill /T /F`（Windows）或 SIGKILL 杀进程树；stdout/stderr 各截断 200k 字符。
- **隐藏项**：`.git`、`node_modules`、`__pycache__`、`.venv`、所有以 `.` 开头的名字等；`hidden` 返回被隐藏数量。
- **备份**：文件名 `ISO时间戳-相对路径`（`/` 替换为 `__`），目录 `data/backup/code/`。
- **AI 补丁解析**：优先取 ```` ```diff ```` 代码块（unified diff）；其次匹配「完整文件如下 / 完整文件 / whole file / full file」后的代码块作为整文件替换；解析不到只返回文本。当前无自动 apply diff 能力（整文件替换由前端「填入编辑器」）。
- **活动记录**：保存/新建/删除/运行/AI 动作都写 `activities`（kind=`code`），供首页动态。

## 3. 前端文件与状态

### `src/web/pages/Docs.tsx`
- 状态：文档列表（`DocSummary[]`）、当前文档详情（`DocRecord`）、上传中/拖拽中、动作 `action`、指令、目标语言、模型 `ModelSelection`、结果 `TransformResponse`、导出链接、粘贴正文、删除确认 Modal。
- 布局：顶部统计 chips（文档数 / 已抽取 / 总字数）+ 左列（上传拖拽卡 + 列表卡）+ 右列（预览卡 + 动作卡 + 结果卡）。
- 细节：预览最多显示 8000 字可展开；无正文时展示 `meta.warning` + 粘贴框（PATCH 补正文）；结果用 `Markdown` 渲染，支持复制与导出（导出后自动触发 `<a download>` 下载并显示链接）；空态/骨架屏/错误重试齐全；支持 `#/docs?doc=<id>` 深链。
- **流式生成（2026-11-23 自动迭代）**：动作默认走 `POST /api/docs/:id/transform/stream`，用 `fetch` + `ReadableStream` 逐帧解析 SSE：`meta` 显示模型/分块数、`progress` 显示「分块 i/N → 汇总中」、`delta` 每 ~80ms 节流刷新 Markdown、`done` 收尾写入 usage/provider；生成中显示「取消」按钮（`AbortController`），取消后保留已生成部分并加一句说明；切换文档会中止旧流（`runSeq` 防串台）。流不可用（老后端 404 / 代理不支持 SSE）时自动回退一次性接口。
- 上传：`uploadFiles('/api/docs', files)`，响应按 `{documents, failed}` 解析（`lib/api.ts` 里该函数声明返回 `Attachment[]`，这里用 `as unknown as` 断言，**没有改共享 lib**）。

### `src/web/pages/Code.tsx`
- 状态：文件树（path/entries）、当前文件（`FileResponse`）、编辑器内容与 dirty、保存/运行中、运行结果、AI 动作与结果、新建 Modal、删除/未保存确认 Modal。
- 布局：三栏 `.code-workbench`（250px 树 / 自适应编辑器 / 340px AI），≤1400px AI 面板落到下一行，≤1080px 全单列。
- 细节：面包屑 + 路径输入（回车先尝试按文件打开，失败按目录跳转）+ 上一级；`Ctrl+S` 保存（全局监听 + 编辑区 Tab 缩进两格）；保存/运行后调用 `POST /api/dorm/progress {kind:'code'}`（失败静默）；运行输出显示状态/退出码/耗时/命令；AI 面板展示补丁框（复制补丁 / 整文件替换可「填入编辑器」）；空工作区给「创建示例文件」（写 `hello.py`）；支持 `#/code?path=xxx` 深链。
- 保存前若 dirty 直接运行会自动先保存。

### `src/web/styles/docs-code.css`
复用 `app.css` 变量与类（`card/doc-item/doc-text/file-tree/file-row/code-editor/terminal-out/...`），只新增页面专属：`.docs-split`、`.dropzone`、`.doc-warning`、`.docs-model-row`、`.code-workbench`、`.code-crumbs`、`.code-tree-scroll`、`.code-empty`、`.patch-box`、响应式断点。**未改 app.css**。

## 4. 依赖与限制

| 格式 | 解析方式 | 解析到什么程度 |
| --- | --- | --- |
| txt / md / csv / json / 代码 | 直接解码，UTF-8 优先，失败回退 GBK；UTF-16LE 兜底 | 全文；二进制文件给 warning |
| docx | `mammoth.extractRawText`（按需动态 import） | 正文字符；表格/图片文字不保证；扫描版 Word 无正文 |
| xlsx | SheetJS `read` + 每个 sheet `sheet_to_csv` | 所有工作表拼成带 `## 工作表：名称（N 行）` 的文本；meta 记录 `sheetCount/sheets[{name,rows,cols}]/totalRows`；公式取缓存值 |
| pptx | `fflate.unzipSync` 解 `ppt/slides/slideN.xml`，按 `<a:p>` → `<a:t>` 抽文字并解码 XML 实体 | 幻灯片正文 + 标题；备注页、图表数据、SmartArt 不解析 |
| pdf | `pdfjs-dist/legacy/build/pdf.mjs` 的 `getDocument`（动态 import），逐页 `getTextContent` | 文本层逐页抽取，meta 记录 `pages/parsedPages`；扫描版/图片型 PDF 无正文（给 warning）；最多 300 页 |
| .doc / .xls / .ppt / rtf / wps | 不解析 | 明确提示「另存为新格式或粘贴正文」 |

- 单文档正文上限 400,000 字（超出截断并在 meta 标记）；上传 >50MB 只登记不解析；multipart 全局上限 128MB / 12 个文件。
- 解析器全部**动态 import**，服务启动不加载 mammoth/xlsx/pdfjs；首次解析对应格式会有 100-500ms 冷启动开销（实测 docx≈160ms、xlsx≈80ms、pptx≈10ms、pdf≈470ms）。
- 代码工作区文件上限 512KB（读取/AI）；写入允许到 400 万字符；运行超时 30s。
- **没有新增任何依赖**，全部使用 package.json 里已有的 mammoth / xlsx / pdfjs-dist / fflate / zod / fastify。

## 5. 本轮验证结果（2026-11-23）

- `tsc --noEmit` → 0 error；`vite build` → 成功。
- 后端路由级冒烟：`app.inject()`（不监听端口）**42/42 通过**：多格式上传解析、列表/详情、transform 六动作（mock）、长文档 4 块分块、导出+文件落盘、粘贴/改文/删除、坏 docx 不 500、无正文 422；code tree/读写/备份/运行 py+js+ts/assist/不支持扩展名/非零退出码/路径穿越拦截。
- 真实 57301 验证：上传 md 解析、`/api/docs/paste`、summarize、导出并 curl 下载（200, text/markdown）、workspace PUT→GET→run→DELETE（中文文件名 OK）、assist。
- 无头截图：`#/docs`、`#/code`、`#/docs?doc=`、`#/code?path=` 布局正常，无白屏。

### 第 3 轮（2026-11-23 · 自动迭代）

- `tsc --noEmit` → 0 error；`vite build` → 成功（本轮期间根 `package.json` 曾被写入 UTF-8 BOM 导致全项目构建失败，已由核心模块 owner 修复）。
- `node scripts/verify-ui.mjs --only=docs` / `--only=code` → 1/1 通过（57301）。
- SSE 接口断言（`.tmp` 临时脚本，已删除）：15/15 通过 —— meta→delta×N→done 顺序、delta 拼接与 done.text 一致、usage/provider 存在、长文档 4 块 progress(chunk)×4 + progress(merge)、客户端 abort 取消后服务仍健康、ask 缺问题 400、不存在文档 404、非法 action 400、非流式接口兼容。
- 浏览器端到端（CDP 读 DOM 文本，无截图）：13/13 通过 —— 生成中状态、取消按钮出现、结果区文本逐步增长（14→130→238）、完成后显示模型/演示引擎且取消按钮消失、点击取消有 toast 反馈且保留已生成部分。
- 说明：headless 下高频 `Runtime.evaluate` 采样会干扰 React 调度提交，验证脚本已改为 900ms 低频采样；这不是产品缺陷（单次读取可稳定看到完成态）。

### 第 3 轮（2026-11-23 · 自动迭代 Round 2：导出多格式 + OCR/表格元信息 + 代码页输出增强）

- `tsc --noEmit`：我的文件 0 error（全项目其它模块当时有 `services/browser/wiki.ts`、`web/components/house/CanvasEditor.tsx` 的在改错误，不属本模块）；`vite build` 成功。
- `node scripts/verify-ui.mjs --only=docs` / `--only=code` → 1/1 通过（57301；导出/OCR 等新后端接口用独立 57399 后端验证，未启停 57301）。
- 接口断言（`.tmp` 临时脚本，已删除）：**15/15 通过** ——
  - xlsx：`meta.sheetCount=3`、`sheets[{name,rows,cols}]`、`totalRows=7`、`totalCols=6`；
  - 扫描版 PDF：`text=''`、`meta.needsOcr=true`、`meta.pages=1`、`meta.ocrHint` 与中文 warning；
  - 导出 md/txt/json：扩展名、`/api/exports/` 下载 200、txt 去 Markdown 标记、json 含 `source.docId/source.name/action/provider/usage.totalTokens/content/exportedAt`；
  - 错误路径：非法 format 400、文档不存在 404。
- 浏览器 DOM 探针（无截图）：PDF 预览头部 `431 B · 0 字 · 4 分钟前 · 1 页` + `需 OCR` chip + 标题「扫描版 PDF：需要 OCR 或粘贴正文」；XLSX 头部 `5.9 KB · 124 字 · 3 个工作表 · 共 7 行 / 6 列`，列表行带 `· 3 表`。
- 成果截图（Edge + CDP，已更新到仓库）：`docs/screenshots/docs.png`、`docs/screenshots/code.png`；自查无白屏/布局崩坏。

### 第 4 轮（2026-11-23 · 自动迭代 Round 3：编辑器行号 + 工作区目录操作 + diff 预览 + aria-live + QA P3）

- `tsc --noEmit` → 0 error；`vite build` → 成功；`verify-ui --only=docs/--only=code` → 通过。
- 接口断言（独立 57399 后端，未启停 57301）：**16/16 通过** —— mkdir（新建/幂等/穿越拒绝）；rename（文件+备份、内容不丢、同路径 400、目标已存在 409、穿越 400、目录改名、移入自身 400）；apply-preview（可应用 + `+2/-1` 统计 + 不写盘、上下文冲突识别、文件不存在 404、非 diff 文本 `ok=false`）。
- 浏览器 E2E（CDP，无截图读图）：**16/16 通过** —— 行号槽行数==代码行数、滚动 `translateY` 同步、当前行号高亮、Tab 增两格 / Shift+Tab 反缩进、改名弹窗+树刷新、新建文件夹、**拦截 assist 返回构造 diff** → 补丁区 →「应用 diff 预览」弹窗统计（`可完整应用 / 1 个 hunk / +2 行 / -1 行`）→ 确认填入编辑器（脏标记、未写盘）、流式结果区 `aria-live=polite` + 生成中 `aria-busy=true` 完成后移除。
- QA P3 修复（QA-DCG-03/02/14/15/06/17/18）几何复核 **13/13 通过**：
  - docs/code 空态两列/三列底边对齐（差值 ≤2px）、页面底距内容底 296px → **23px**（`.docs-page/.code-page` 首屏高度 + grid `1fr` 行 + 列 stretch + 预览列 min-height）；
  - 上传提示 `text-wrap: balance` + 文案精简；导出选择器边框 `--line-strong`；
  - 文档预览高度 `clamp(240px,40vh,520px)` + 可展开/收起提示；编辑器高度 `clamp(320px,44vh,620px)`；
  - 代码空态新增「运行示例」（一键建 hello.py 并运行，输出落终端区）；
  - AI 结果代码块 `overflow-x:auto` + 「代码块自动换行」开关（Switch）。
- 成果截图（新约定）：`progress/pages/docs.png`、`progress/pages/code.png`（docs 展示 clamp 预览 + 动作区；code 展示行号槽/当前行高亮/改名入口/运行示例空态）。

### 第 5 轮（2026-11-23 · 自动迭代 Round 4：diff 写盘 / 目录删除 / 轻量语法高亮 / OCR 自动分段）

- `tsc --noEmit` → 0 error；`vite build` → 成功；`verify-ui --only=docs/--only=code` → 通过。
- 综合断言（独立 57399 后端 + CDP）：**25/25 通过**：
  - `POST /api/code/apply`：真实写盘 + 备份、`baseContent` 陈旧 → 409、冲突 → 409 不写；
  - 目录删除：缺少 `recursive=1` → 400；带参数 → zip 备份（`files=2`）后删除、树与接口一致；
  - DCG-26 复核：code 空态三列高度 `[171,620,337]`（不再被拉平/拉高），`.doc-text` 的 `overflow-wrap:anywhere` 保留未回退；
  - 语法高亮：开关渲染着色层、token 统计（keyword 5 / string 3 / number 2 / comment 3+）、textarea 文字透明、滚动同步（`pre.scrollTop == ta.scrollTop`）；
  - UI「应用到文件」：diff 预览弹窗 → 应用到文件 → 编辑器刷新且无脏标记、磁盘内容已写入；
  - 目录删除 UI：确认弹窗标题/文案含「打包成 zip」→ 确认后树与接口一致删除；
  - OCR 自动分段：空正文文档显示「自动分段」开关；粘贴 4 行 OCR 文本保存后落库为 4 段（段落间空行）。
- 成果截图：`progress/pages/docs.png`（OCR 引导 + 自动分段开关 + 粘贴框）、`progress/pages/code.png`（轻量语法高亮开启 + 行号槽 + 当前行高亮 + 目录/文件操作入口）。
- **说明**：lead 修的 DCG-26（`.code-workbench align-items: start`）与 DCG-27（`.doc-text overflow-wrap:anywhere`）本轮只验证、未回退。

### 第 6 轮（2026-11-23 · 自动迭代 Round 5：多文件 diff / copy / 导出原文对照 / 高亮扩展）

- `tsc --noEmit` → 0 error；`vite build` → 成功；`verify-ui --only=docs/--only=code` → 通过。
- 接口 + UI 综合断言（独立 57399 后端 + CDP）：**21/21 通过**：
  - 多文件 diff：预览识别 2 文件（`totals` 2 hunk / +2 / -2）→ 应用后两文件都更新且各有备份；冲突补丁预览 `ok=false` 逐文件标注、应用 409 且**整批未写**（文件 C 内容保持原样）；
  - copy：文件复制内容一致、目录复制 5 个文件、目标已存在 409、路径穿越 400；
  - 导出原文对照：md 含「## 原文对照」+ 原文、json 含 `includedSource/sourceText/sourceTextChars`、未勾选时不附原文；
  - 高亮扩展：Rust 文件 token（关键字 6 / 字符串 2 / 注释 2）；大文件 71k 字符自动降级为「只给注释/字符串」（keywords=0、numbers=0、comments=1201）且状态栏显示「性能模式」；
  - UI：复制弹窗落盘副本、多文件 diff 预览弹窗列出 2 文件 → 应用到文件后两文件都写入、导出区有「原文对照」开关与格式下拉。
- 成果截图：`progress/pages/code.png`（Rust 高亮 + 行号 + 复制/改名入口 + 目录树）、`progress/pages/docs.png`（生成结果 + 导出区「原文对照」开关 + Markdown 下拉 + 导出按钮）。

## 6. 已知问题 / 下一步建议

1. **`POST /api/docs` 响应结构变更**：由 `DocRecord[]` 改为 `{ documents, failed }`。已确认全仓无其它调用点；若后续有调用方需同步。
2. ~~**transform 非流式**：长文档多轮调用期间前端只有一个 spinner，没有进度百分比/取消按钮。建议改为 SSE 流式或返回 jobId 异步轮询。~~ **✅ 已解决（2026-11-23）**：新增 `/api/docs/:id/transform/stream`（SSE）与前端逐段渲染 + 取消；旧 `/transform` 保留兼容。
3. **PDF 只有文本层**：扫描版 PDF 需要 OCR（未装依赖）。建议后续接入本地 OCR（如 tesseract）或让用户粘贴正文（现有兜底）。
4. **pptx 不读备注页**、xlsx 不保留公式与合并单元格样式；如有需要可在 `office.ts` 扩展（备注页 XML 在 `ppt/notesSlides/`）。
5. **代码编辑器是 textarea**：无行号/语法高亮/补丁自动 apply。建议下一步接 CodeMirror/Monaco（需评估包体积），并实现 unified diff 的自动 apply（目前整文件替换可一键填入）。
6. **运行沙箱**：只限制在 workspace 内 + 30s 超时，**不是安全沙箱**：脚本仍可访问文件系统/网络。若要多用户或不可信代码，需接容器/WASM 隔离。
7. **工作区没有"新建目录/重命名/移动"**：目录靠写文件时自动创建；删除只支持文件。建议补 `POST /api/code/mkdir`、`POST /api/code/move`。
8. **模型默认值**：transform/assist 优先用设置里的 doc 默认模型；`ModelPicker` 选过之后无法在 UI 上恢复成「跟随默认设置」（allowEmpty 的选项只在初始为空时生效）。可考虑加一个「恢复默认」小按钮。
9. **`/api/code/ping`** 是给集成检查用的轻量接口，可保留。
10. 验证脚本在 `.tmp/`（临时，不提交）：本轮用 `.tmp/dc-autoround/{test-sse.mjs, ui-sse.mjs, cleanup-docs.mjs}`；验证完已删除。复跑方式：用 node 绝对路径启动一个独立后端（`STARNEST_PORT=57399`）+ `node .tmp/.../test-sse.mjs http://127.0.0.1:57399`；UI 断言用 CDP 读 DOM 文本，禁止截图。

## 7. 进展（Progres Log）

### 2026-11-23 自动迭代（Round 1）：文档动作 SSE 流式 + 取消

- **改动**
  - `src/server/routes/docs.ts`：新增 `POST /api/docs/:id/transform/stream`（SSE：`meta` / `progress` / `delta` / `done` / `error`；15s 心跳；`reply.hijack()` 直写；客户端断开即 `AbortController.abort()` 中止上游并停止写入；单块直出 delta，长文档先分块再流式汇总，汇总失败退化为分块拼接）。抽出 `transformBodySchema` / `promptParts()` / `planTransform()` 供流式与非流式共用，减少两处校验漂移；`/transform` 行为与返回结构完全保持兼容。
  - `src/web/pages/Docs.tsx`：动作主链路改为流式渲染（fetch + ReadableStream 逐帧解析 SSE，80ms 节流刷新 Markdown）；`meta`/`progress` 显示模型、分块数与「分块 i/N / 汇总中」；生成中显示「取消」按钮（AbortController），取消/中断后保留已生成部分并附说明；切换文档时中止旧流（`runSeq` 序号防串台）；流不可用时自动回退旧 `/transform`。
  - `src/web/styles/docs-code.css`：新增 `.dc-caret`（流式光标；仅用 `--accent` token，`prefers-reduced-motion` 下关闭动画）。
- **验证**：tsc 0 error；vite build 成功；`verify-ui --only=docs` / `--only=code` 通过；SSE 接口 15/15；浏览器 E2E 13/13（详见第 5 节第 3 轮记录）。
- **遗留（下轮候选，Round 1 未做；Round 2 已清掉 1/2/4）**
  1. ~~导出目前只支持 Markdown~~ **✅ 已解决（Round 2）**：`format: md|txt|json`，前端结果卡导出下拉。
  2. ~~代码工作室运行输出只有「清空」，缺「复制输出」；AI 补丁解析失败缺显式提示~~ **✅ 已解决（Round 2）**：运行输出「复制 + 清空」；AI 面板无补丁时显示可读原因（并区分分析类/补丁类动作）。
  3. ~~工作区缺「新建文件夹 / 重命名」~~ **✅ 已解决（Round 3）**：`POST /api/code/mkdir`、`POST /api/code/rename`（文件先备份、目录不做整目录备份、resolveInside + 自身内部/目标已存在校验）。
  4. ~~扫描版 PDF 只在 `meta.warning` 文本里提示~~ **✅ 已解决（Round 2）**：结构化 `needsOcr/pagesWithText/emptyPages/ocrHint`；xlsx `totalCols` 与前端预览头部/列表展示。
  5. ~~无障碍细化：流式结果区可加 `aria-live="polite"`~~ **✅ 已解决（Round 3）**：结果区 `aria-live="polite"` + 生成中 `aria-busy`。
  6. 编辑器行号 ✅（Round 3 行号槽 + 当前行高亮）；**语法高亮仍未做**（textarea 方案，需评估 CodeMirror/Monaco 依赖体积）。
  7. 根目录 `.dsh-optimization-log.md` 按 lead 本轮硬约束未改动，进展记录在本文件；跨轮接手以本文件为准。

### 2026-11-23 自动迭代（Round 2）：导出多格式 + PDF OCR 引导 + xlsx 元信息 + 代码页输出增强

- **改动**
  - `src/server/routes/docs.ts`：`POST /api/docs/:id/export` 支持 `format: md|txt|json`（默认 md，向后兼容）：md 原样导出；txt 用轻量 `markdownToPlainText()` 去掉标题/强调/链接/引用标记；json 输出结构化数据（`exportedAt / format / action / instruction / provider / usage / source{文档 id、名称、kind、size、chars、createdAt、pages/sheetCount/sheets/totalRows/totalCols/slides/needsOcr/warning} / content`）。文件名仍 `safeName(data.name||文档名) + 时间戳 + 正确扩展名`，写 `data/exports/`，返回可下载 URL；非法格式 400、文档不存在 404。
  - `src/server/services/office.ts`：PDF 解析新增 `pagesWithText / emptyPages / needsOcr / ocrHint`（无文本层时 `needsOcr=true` + 明确「需 OCR 或粘贴正文」warning；混合页给出「有 N 页无文本」提示）；xlsx meta 新增 `totalCols`（每 sheet 的 `rows/cols` 保持）。
  - `src/web/pages/Docs.tsx`：结果卡新增导出格式下拉（Markdown / 纯文本 / JSON，带 title 说明），导出请求带上 action/instruction/usage/provider；列表「未抽取」标记对扫描版 PDF 显示「需 OCR」；预览头部显示 `N 页（M 页有文字）`、`N 个工作表 · 共 R 行 / C 列`（sheet 明细放 title tooltip），扫描版展示专用引导框（3 条可执行建议 + 粘贴框）。
  - `src/web/pages/Code.tsx`：「运行输出」卡新增「复制」（stdout+stderr）与原有「清空」；AI 面板在无补丁时显示可读提示 —— 重构/补全说明「需要 ```diff 或『完整文件如下』」，其它动作说明「分析类结果不含补丁」。
  - `src/web/styles/docs-code.css`：`.dc-export-row/.dc-export-select`（下拉尺寸）、`.doc-warning-list`（OCR 引导列表）、`.patch-hint`（补丁缺失提示）。
- **验证**：见第 5 节「第 3 轮」；截图 `docs/screenshots/docs.png`（扫描版 PDF 的「需 OCR」引导 + xlsx「3 表」）与 `docs/screenshots/code.png`（`_shot/demo.py` 编辑器 + 运行输出 + AI 面板）；截图生成后用 CDP 读 DOM 文本复核 **10/10 通过**（「需 OCR」chip 与引导标题、列表 `3 表`、编辑器标题、运行输出/AI 面板存在、无 boot-error）。
- **下一步**：编辑器行号/轻量高亮（下轮）；工作区新建文件夹/重命名；流式结果区 `aria-live`；导出增加「仅摘要 / 含原文对照」选项。

### 2026-11-23 自动迭代（Round 3）：编辑器行号 / 目录操作 / diff 预览 / aria-live / QA P3

- **改动**
  - `src/server/routes/code.ts`：新增 `POST /api/code/mkdir`（递归建目录、已存在目录幂等）、`POST /api/code/rename`（文件/目录改名或移动；文件先备份到 `data/backup/code/`；目标已存在 409、移动进自身内部 400、路径穿越 400）、`POST /api/code/apply-preview`（unified diff 解析 + 内存合并，返回 `ok/appliedHunks/rejectedHunks/added/removed/conflicts/content`，**绝不写盘**；上下文不匹配的 hunk 记冲突并用 ±80 行就近搜索匹配）。
  - `src/web/pages/Code.tsx`：编辑器行号槽（与 textarea 同字号/行高，`onScroll` 同步 `translateY`，当前光标行高亮）；Tab / Shift+Tab（无选区插入/删除 2 空格，有选区整块缩进/反缩进）；文件树「新建文件夹」按钮与每行「改名」（文件+目录，刷新树/当前文件路径联动）；「应用 diff 预览」→ Modal 展示 `可完整应用/冲突`、hunk 数、`+/-` 行数与合并结果预览，确认后只填入编辑器（dirty，不写盘）；空态「运行示例」一键建 hello.py 并运行；AI 结果「代码块自动换行」开关；运行输出「复制/清空」。
  - `src/web/pages/Docs.tsx`：流式结果区 `aria-live="polite"` + `aria-busy`；预览高度 clamp 后按「字数或行数」显示「展开全文/收起」；上传提示文案精简。
  - `src/web/styles/docs-code.css`：首屏高度（`.docs-page/.code-page` min-height + grid 1fr 行）让两页列填满可视区、列底边对齐；`.doc-text` 高度 `clamp(240px,40vh,520px)`；编辑器 `clamp(320px,44vh,620px)`；`.dropzone-hint` `text-wrap:balance`；`.dc-export-select` 边框 `--line-strong`；`.ai-result .md pre` 横向滚动 + `.wrap-code`；行号槽/改名按钮/diff 弹窗样式。
- **验证**：第 4 轮记录（API 16/16、UI E2E 16/16、QA 几何 13/13、tsc/build/verify-ui 全绿）；截图 `progress/pages/docs.png`、`progress/pages/code.png`。
- **遗留 / 下一步**：~~语法高亮~~（✅ Round 4 轻量正则着色已做，CodeMirror 方案仍可作后续升级）；~~diff 自动 apply 到磁盘~~（✅ Round 4 `POST /api/code/apply`，备份+陈旧校验+冲突拒绝）；~~工作区删除目录~~（✅ Round 4 zip 备份后删除）；导出「仅摘要/含原文对照」选项；`progress/README.md` 索引由核心模块统一维护（本模块只写图片）。

### 2026-11-23 自动迭代（Round 4）：diff 写盘 / 目录删除 / 轻量语法高亮 / OCR 自动分段

- **改动**
  - `src/server/routes/code.ts`：
    - `POST /api/code/apply`：解析 unified diff 后真实写盘；写前 `backupFile`；`baseContent` 与磁盘不一致 → 409「文件内容已变化」；无可应用 hunk / 有冲突 → 409 且不写；返回 `appliedHunks/added/removed/bytes/backup/content`。
    - `DELETE /api/code/file` 支持目录：必须 `?recursive=1`，用 fflate `zipSync` 把整目录打包到 `data/backup/code/<stamp>-<name>.zip`（跳过符号链接、>50MB 拒绝打包）后 `rmSync` 删除，返回 `type:'dir', files, bytes, backup`。
  - `src/web/pages/Code.tsx`：
    - 编辑器「轻量语法高亮（实验）」开关（默认关）：正则单遍着色 js/ts/py/json（关键字/字符串/数字/注释），`<pre>` 覆盖层 + textarea 透明文字 + 滚动同步；只用设计 token 配色，无新依赖，超 12 万字符自动跳过着色。
    - diff 预览弹窗新增「应用到文件」：调用 `/api/code/apply` 写盘（带 `baseContent` 陈旧校验）后自动 `openFile` 刷新编辑器；「填入编辑器」保留（不写盘）。
    - 文件树目录行新增删除入口；删除弹窗按类型显示「删除目录」确认文案（整目录 zip 备份），删除当前选中文件/所在目录时联动清空/回上级。
  - `src/web/pages/Docs.tsx`：OCR 引导新增「已 OCR 文本自动分段」——`autoParagraph()` 按句末标点/短行拆段补空行，粘贴框上方 Switch（默认开）并实时显示预计段数；保存时落库为分段文本。
  - `src/web/styles/docs-code.css`：高亮覆盖层/`tok-*` token 配色/高亮开关/`.doc-paste-tools`；保留 lead 的 DCG-26/27 修复。
- **验证**：见第 5 节第 5 轮（综合 25/25）；截图 `progress/pages/docs.png`、`progress/pages/code.png`。
- **下一步**：~~diff 预览支持多文件补丁~~（✅ Round 5）；~~高亮扩展 go/rs/java/sh/sql~~（✅ Round 5）；~~导出「仅摘要 / 含原文对照」~~（✅ Round 5 原文对照）；目录批量选择/删除；diff 冲突手动合并 UI。

### 2026-11-23 自动迭代（Round 5）：多文件 patch / 复制 / 导出原文对照 / 高亮扩展

- **改动**
  - `src/server/routes/code.ts`：
    - 多文件 patch：新增 `splitPatch()`（识别 `--- a/x` / `+++ b/x` 文件段落，`/dev/null`、引号、时间戳容错）+ `applyPatchToFiles()`（逐文件 `resolveInside`/realpath 校验、存在则读原内容、不存在按新建处理、逐文件内存合并）；`/apply-preview` 支持无 `path` 的多文件补丁并返回 `files + totals`，单文件保持旧字段兼容；`/apply` 两阶段（先全量内存校验，全部可应用才逐文件备份+写盘；任一冲突 409 整批不写；写盘中途失败回滚已写文件）。
    - `POST /api/code/copy`：文件/目录复制，目标必须不存在，目录递归复制（跳过符号链接、>50MB 中止并清理半成品）。
  - `src/web/pages/Code.tsx`：
    - diff 预览弹窗支持多文件：显示文件清单（路径 / `+N/-M` / 可应用/冲突）、整批冲突警告；「应用到文件」多文件成功后刷新当前文件与目录树，toast 汇总文件数与 +/- 行。
    - 文件树每行新增「复制」（弹窗填目标路径），与「改名 / 删除」并列。
    - 语法高亮扩展到 go / rust / java / shell / sql（注释规则按语言区分：`//`、`/* */`、`#`、`--`）；性能保护：>60k 字符自动降级为仅注释/字符串着色并提示「性能模式」，>120k 字符跳过着色。
  - `src/web/pages/Docs.tsx` + `src/server/routes/docs.ts`：导出新增「原文对照」开关（`includeSource`）：md/txt 追加原文区块（上限 2 万字 + 截断说明），json 增加 `includedSource/sourceText/sourceTextChars`。
  - `src/web/styles/docs-code.css`：多文件 diff 文件清单样式、`.dc-source-toggle`、导出行换行、复制按钮悬停态。
- **验证**：见第 5 节第 6 轮（21/21）；截图 `progress/pages/code.png`（Rust 高亮）、`progress/pages/docs.png`（结果 + 原文对照开关）。
- **下一步**：diff 冲突手动编辑/逐 hunk 选择；复制/移动支持同名覆盖确认；高亮增加到 kotlin/swift；多文件 patch 支持删除/新建文件头（`/dev/null` 目前按空文件处理）。
