# 引擎工作台 · 前端（engines-ui）交接

> owner：engine-ui / qwen-ui（前端）· 后端由 engine-lab + qwen-engine 交付（`docs/modules/engines.md`）、提示词润色由 prompt-lab 交付（`docs/modules/prompt-enhance.md`）。
> 最后更新：2026-11-24 17:35 · 状态：✅ 页面可用；本地模型（Qwen3.8-27B / Swift-1.5）两张卡 + GPU 互斥 + `POST /api/ai/prompt-enhance` 前端已接好，真实新后端（隔离实例 57303）联调通过。
> 页面：`#/engines`（侧栏「本地引擎」）、首页「本地引擎」卡、图像页「Qwen 润色提示词」。`App.tsx`/`router.ts`/`verify-ui.mjs`/`shared/types.ts` 本工单未改。
> ⚠️ 共享 57301 仍是旧进程（只有 comfyui/blender、无 `/api/engines/conflicts`、`/api/ai/*` 只有 ping）；新路由已写入源码，**重启 57301 后**本条才在共享实例生效。前端对旧后端做了 404 优雅降级。

## 一、目标与范围

让用户在工作台里直接：

1. 一键启动 / 停止本机 **ComfyUI**（完整进程）与 **Blender**（GUI），看状态、版本、路径、Python、PID、日志；
2. **页面内嵌 ComfyUI 原生界面**（iframe），直接搭工作流、调参、排队，不用另开浏览器；
3. 管理 **模板 / 自定义工作流**（查看 / 编辑 JSON、保存、另存为、新建、示例库导入、删除），与图像 / 视频页共用同一套模板；
4. 按显存分档的**推荐参数速查**（可复制），以及「去图像页生成 / 去视频页生成 / 去 3D 页」快捷入口；
5. 全部中文、统一 toast、禁止 `window.alert`；只使用设计系统 token，深色自动跟随，900px 可用；
6. **（qwen-ui 第 2 轮）** 启停 **Qwen3.8-27B**（`127.0.0.1:8000/v1`，id `qwen3.8-27b`，192K）与 **Swift-1.5 IQ3_XXS**（`127.0.0.1:8080/v1`，id `swift-1.5-iq3_xxs`，256K，带视觉），由 `C:\DSH_prj\R9700_model\控制台\tools\modelctl.cmd` 托管；
7. **GPU 互斥**：顶部提示条显示当前占卡方（ComfyUI / Qwen / Swift），启动本地模型时若有占用方先弹确认，确认后走 `switch`（后端先停占用方再启动），ComfyUI 在模型占卡时启动会 409 → 页面弹「停本地模型并启动」（带 `force:true`）；
8. 本地模型卡内提供 **curl 示例（可复制）**、**设为默认对话模型**（`PATCH /api/settings`）、日志折叠、Base URL / 上下文 / 显存 / 视觉能力展示；
9. 首页「本地引擎」卡两个启动按钮（Qwen 27B / Swift-1.5，loading + 成功后 toast 显示地址与模型名，GPU 被占时自动 `switch`）；
10. 图像页提示词工具行新增 **Qwen 润色提示词**（`POST /api/ai/prompt-enhance`，模型选择 自动 / Qwen / Swift，成功替换提示词并 toast「Qwen 已润色（模型，x.xs）」，规则兜底时 info toast 并提示去引擎页启动）。

### 写作用域（本工单只动了这些）

```
src/web/pages/Engines.tsx                  页面编排（替换占位）
src/web/pages/Dashboard.tsx                首页「本地引擎」卡（qwen-ui 第 2 轮）
src/web/pages/Image.tsx                    提示词工具行 + Qwen 润色（qwen-ui 第 2 轮）
src/web/components/engines/engineApi.ts    接口封装 / 容错解析 / 404 判定 / baseUrl 归一 / 本地模型 & 润色类型
src/web/components/engines/EngineCard.tsx  引擎卡外壳 + 状态徽标 + 元信息（本地模型元信息分支）
src/web/components/engines/EngineLogs.tsx  折叠日志面板
src/web/components/engines/ComfyAppFrame.tsx  ComfyUI iframe + 启动引导 + 兜底
src/web/components/engines/WorkflowManager.tsx 模板 CRUD / 示例导入 / 参数速查
src/web/components/engines/ComfyEngineCard.tsx ComfyUI 卡（配置 / 启停 / 日志 / iframe / 模板组合 / 409 强制启动确认）
src/web/components/engines/BlenderPanel.tsx  Blender 卡
src/web/components/engines/LocalModelCard.tsx  本地大模型卡（Qwen / Swift 共用，新增）
src/web/styles/engines.css                 模块样式（token-only）
src/web/styles/media.css                   图像页润色按钮/模型选择样式（新增尾部小节）
docs/modules/engines-ui.md                 本文档
```

未改：`App.tsx`、`lib/router.ts`、`scripts/verify-ui.mjs`、`src/shared/types.ts`、后端任何文件、`components/ComfyPanel.tsx`、`app.css`。

## 二、页面结构

```
<div className="page eng-page">
  header.eng-hero                 标题「引擎工作台」+ 说明 + 状态 chips（后端就绪 / N 个运行中 / 更新时间）+ 刷新/设置
  .eng-banner (missing|error)     后端 404 降级提示 / 网络错误重试
  <ComfyEngineCard>
    <EngineCard data-engine="comfyui">   状态徽标、版本/端口/路径/Python/Base URL/PID/启动时间、错误条、外部实例提示
      启动配置（目录 / Python / 端口 / 额外启动参数；保存 + 自动探测）
      启动 / 停止 / 强制停止 / 打开原生界面 / 刷新
      <EngineLogs id="comfyui">          折叠、刷新、复制、自动滚动、错误/警告/就绪行高亮
      快捷入口（图像 / 视频）
    </EngineCard>
    <ComfyAppFrame id="eng-comfy-app">   已运行：工具栏（URL / 刷新 / 新窗口 / 全屏）+ iframe(≥920px) + 加载/慢/被拒绝兜底
                                          未运行：3 步启动引导 + 启动按钮 + 上次失败原因
    <WorkflowManager>                    模板列表 / 示例库 / JSON 编辑器 / 另存为 / 新建 / 删除
    <Card eng-reco>                      参数速查（显存档位切换、4 类参数、复制）
  </ComfyEngineCard>
  <BlenderPanel>                   Blender 卡（状态 / 路径 / 版本、启动 GUI / 停止、日志、去 3D 页）
  .eng-foot                        本地执行 / 首次启动耗时 / CPU 出图提示
</div>
```

### 交互要点

- **状态轮询**：`GET /api/engines` 每 **3 秒**一次；`document.visibilityState !== 'visible'` 或卸载时清定时器，重新可见立即刷新。请求互斥（`inFlight`）避免堆叠。
- **统一 toast**：成功 / 失败 / 提示都走 `useToast()`；后端中文 `{ error }` 原样提示（如启动失败「无法启动 ComfyUI（Python：…）」、停止外部实例 409）。
- **加载态**：启动 / 停止 / 保存 / 探测 / 删除 / 另存均有 `loading`，按钮自动禁用防重复提交。
- **配置保存**：`PUT /api/engines/config`，字段 `comfyDir/comfyPython/comfyArgs/comfyPort`；空字符串表示清除（与后端契约一致）；端口前后端都校验 1–65535。
- **自动探测**：`POST /api/engines/detect` 只读（不落库）；前端把返回的 `config` 回填表单，用户再点「保存配置」持久化（后端设计如此）。
- **外部实例**：后端 `EngineStatus.owned=false` 表示 ComfyUI 是用户自己在外部启动的；页面显式提示「停止会被拒绝（409），需要强制停止」，普通停止失败会用中文原因 toast。
- **404 优雅降级**：`GET /api/engines` 返回 404/405 时进入「降级预览」——两张卡与模板/参数速查照常渲染，启停/配置按钮禁用，横幅说明「后端交付后自动恢复」，并且仍每 3 秒重试；一旦恢复会 toast「引擎后端已就绪」。
- **iframe**：地址优先 `status.baseUrl`，否则 `http://127.0.0.1:<port>`（再退配置端口）。
  - 工具栏：刷新（重建 iframe）/ 新窗口打开 / 全屏（`requestFullscreen` 失败时退化为页面内固定浮层，Esc 退出）。
  - 加载态：spinner「正在加载…」；12 秒未完成转「响应较慢」提示（仍保留重试 / 新窗口）。
  - 失败兜底：同源空白视为被拒绝嵌入，显示浮层「内嵌加载失败，请用新窗口打开」；跨域正常加载不误报。
  - 高度：桌面 **920px**；≤1180px 宽时 **70vh**（≥520px），iframe 最小宽度 1000px，外层横向滚动（900px 宽可用）。
  - 安全：不做 `sandbox` 限制（ComfyUI 需要剪贴板等能力），`referrerPolicy="no-referrer"`。
- **模板管理**（复用媒体模块接口，`/api/media/comfy/*`）：
  - 列表：`GET /templates`；点击行 `GET /templates/:id` 载入 JSON 编辑器；内置/自定义、图像/视频、节点数、占位符 chips。
  - 保存覆盖：`PUT /templates/:id`（body 含 `name/kind/description/workflow`）。
  - 另存为：新 id + 当前编辑器 JSON → `PUT /templates/:newId`；校验 id 格式与重复。
  - 新建：先 `POST /templates/:id`，后端未实现（404/405）时自动退化 `PUT`（媒体模块目前只有 PUT），toast 会说明走了哪条路径。
  - 示例库：`GET /examples` → 逐条「导入」→ `PUT /templates/:id { from: "example:<id>" }`。
  - 删除：仅自定义模板可删（`DELETE /templates/:id`），Modal 二次确认；内置模板按钮隐藏。
  - 参数速查：`GET /api/media/comfy/status` → `recommended.tiers`（8/16/24/32GB）切换，展示图像 / 动漫 / FLUX / 视频四组参数，单组可复制；离线时标注「ComfyUI 离线」但档位仍可看。
- **快捷入口**：ComfyUI 卡「去图像页生成 / 去视频页生成」，Blender 卡「去 3D 页」；均走 `navigate()`。
- **视觉**：只用 `--surface/--line/--text/--accent/--ok/--warn/--err/--mono` 等 token；深色由 `[data-theme='midnight']` 自动生效；无硬编码颜色（错误条半透明边框沿用既有模块的 rgba 强调色）；`window.alert`/`confirm` 均未使用。

## 三、接口清单（前端实际调用）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/engines` | 配置 + 两个引擎状态（3s 轮询） |
| PUT | `/api/engines/config` | 局部更新 ComfyUI 目录 / Python / 端口 / 参数 / Blender 路径 |
| POST | `/api/engines/detect` | 自动探测候选并回填表单（不落库） |
| POST | `/api/engines/comfyui/start` | 启动（可选 `{dir,python,args,port}`） |
| POST | `/api/engines/comfyui/stop` | 停止；`{force:true}` 强制（外部实例必须 force） |
| GET | `/api/engines/comfyui/status?refresh=1` | 单引擎状态（保留能力；页面轮询走列表） |
| GET | `/api/engines/comfyui/logs?lines=200` | 日志（兼容 `{logs}/{lines}/{log}/{text}` 返回） |
| POST/GET | `/api/engines/blender/start\|stop\|status\|logs` | Blender 同构（启动即 GUI） |
| GET | `/api/media/comfy/templates` / `:id` | 模板列表 / 详情（含 workflow） |
| PUT / POST / DELETE | `/api/media/comfy/templates/:id` | 保存覆盖 / 新建（POST→PUT 兜底）/ 删除 |
| GET | `/api/media/comfy/examples` | 示例库 |
| GET | `/api/media/comfy/status` | 在线状态 + 按显存分档推荐参数 |

后端扩展字段 `owned`（外部实例）为可选读取，不修改共享类型。

## 四、验证记录（2026-11-24）

### 4.1 静态检查

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node node_modules/typescript/bin/tsc --noEmit     # 0 error
& $node node_modules/vite/bin/vite.js build          # 成功（index JS ≈933KB / CSS ≈183KB）
& $node scripts/verify-ui.mjs --only=engines         # ✓ engines dom≈2.6k chars card=5
& $node scripts/verify-ui.mjs --only=engines --base=http://127.0.0.1:57302  # 真实后端：同样通过
```

### 4.2 契约桩 CDP 验收（后端未就绪 / 与后端解耦）

在 `.tmp/engines-ui/` 临时搭「静态托管 dist/web + 反向代理其余 /api 到 57301 + 拦截 `/api/engines*`、`/api/media/comfy/*` 返回构造数据并记录写请求」的桩服务，用 Edge headless + CDP 驱动 `#/engines`。**34/34 通过**，覆盖：

- 渲染两卡 / 状态徽标「已安装 · 未启动」/ 配置回填；
- 配置保存捕获 `PUT /api/engines/config`，body 含修改后的 `comfyPython`；
- 首次启动按契约返回 500 → 页面显示后端中文原因（`未找到 Python 解释器…`），第二次启动 → 「运行中」；
- iframe `src = http://127.0.0.1:8190`，`Page.getFrameTree` 子 frame 为 8190，`document.title = ComfyUI`（真实 ComfyUI 实例）；
- 日志面板展开 / 自动滚动默认开 / 内容来自 `/logs`；
- 模板编辑器载入 API Format JSON；另存为捕获 `PUT /api/media/comfy/templates/eng-test-copy` body.workflow；示例导入捕获 `PUT … { from: "example:<id>" }`；新建模板 POST 404 → PUT 兜底成功并出现在列表；
- 停止 → 「已安装 · 未启动」+ iframe 收起为启动引导；
- 900px：无横向溢出、配置区/模板区单列、iframe 高度 700px（70vh）、iframe 横向可滚动；
- 深色：body `rgb(20,20,19)`、卡片 `rgb(28,28,26)`、标题 `rgb(236,236,234)`（全部来自 token）；
- 无 `Runtime.exceptionThrown`、无 `console.error`、引擎/模板接口无预期外网络错误。

### 4.3 真实联调（真实 engines 路由 + 真实 ComfyUI 0.46.0）

后端交付后，用**隔离实例**做端到端联调，避免写共享库：`STARNEST_PORT=57302 STARNEST_ROOT=.tmp/engines-ui/root node --use-system-ca --import tsx src/server/index.ts`。

- `GET /api/engines` 真实返回：ComfyUI `running:true, owned:false, version:"0.46.0", port:8190, baseUrl:http://127.0.0.1:8190, path:"G:\ComfyUI-CPU\ComfyUI", pythonPath:"G:\ComfyUI-CPU\venv\Scripts\python.exe"`；Blender `installed:true, version:"4.2.23"`。
- 真实 `PUT /api/engines/config` 写入真实目录/Python/端口；真实 `POST /api/engines/detect`；真实 `GET /api/media/comfy/status`（PATCH 临时实例的 comfyui provider baseUrl→8190 后 online=true）。
- 真机 CDP 验收 **20/20 通过**：真实状态/版本/路径/Python/端口、外部实例提示、iframe 加载 8190 真实 ComfyUI（子 frame + `document.title=ComfyUI`）、真实模板列表、模板保存 PUT toast、自动探测 toast、**普通停止外部实例 → 后端 409 中文原因**且进程未被误杀、无 console 错误。
- 共享实例（57301，engine-lab 已交付并重启）只读探针 **6/6**：真实 running(8190) → iframe `http://127.0.0.1:8190/`、子 frame、`title=ComfyUI`、无页面异常。
- 进度截图（真实后端 + 真实 ComfyUI，1600 宽）：
  - `progress/pages/engines.png`（整页总览 1600×3446）
  - `progress/pages/engines-comfy.png`（iframe 内的 ComfyUI 原生界面 1600×1000）

> 说明：截图使用隔离实例（57302）是为了不写共享 SQLite 的引擎配置；接口、模板、ComfyUI 均为真实实现，仅数据根目录隔离。共享 57301 的实机页面已用只读探针验证同样的渲染与 iframe 加载。

### 4.4 人工验收步骤（建议）

1. `node scripts/dev.mjs`（或生产模式 57301）打开 `http://127.0.0.1:57301/#/engines`。
2. ComfyUI 卡应显示「运行中」或「已安装 · 未启动」；点「自动探测」→ 核对目录/Python/端口 → 「保存配置」。
3. 点「启动 ComfyUI」：等待按钮 loading 结束，toast 成功后页面内 iframe 自动出现 ComfyUI 原生界面（可拖节点、改参数、点 Queue Prompt）。
4. 在原生界面随意搭一个工作流 → 回到下方「模板 / 自定义工作流」点「另存为自定义」→ 保存 → 去「图像」页确认模板列表出现该模板。
5. 试「示例库 → 导入」「新建模板（粘贴 API Format JSON）」「删除自定义模板」；「参数速查」切换 8/16/24/32GB 并复制参数。
6. 点「停止」（若提示外部实例 409，用「强制停止」）；确认 iframe 收起为启动引导、状态回到未启动。
7. Blender 卡点「启动 Blender」→ 出现独立 GUI 窗口；点「停止」；点「去 3D 页」。
8. 顶栏切深色主题，浏览器缩到 900px 宽：页面单列、无横向溢出、iframe 可横向滚动且高度 70vh。

## 五、已知限制 / 注意事项

1. **媒体配色的 ComfyUI provider 与引擎端口解耦**：`/api/media/comfy/status` 与出图走「设置 → 厂商」的 `comfyui.baseUrl`（共享库当前仍指向 8188）；引擎工作台只负责启动进程与给出 `baseUrl`。若启动在其它端口（如 8190/8195），需要在设置页把该厂商 Base URL 改成同端口，否则「参数速查」显示离线、图像/视频页也连不上。后续可考虑后端在引擎启动后联动 provider.baseUrl（需 engine-lab + media 协商，本工单未改后端）。
2. **停止外部实例默认 409**：后端只结束「星巢自己启动」的进程；页面已提示，必须显式「强制停止」（会先中断队列再杀）。真实联调已验证不会误杀。
3. **启动 / 停止真实进程的真机手工路径**：为避免与 engine-lab 的 8195 验证进程冲突，前端真机验收覆盖了「识别外部实例 → iframe → 日志 → 停止被拒绝」；「由星巢 spawn 新 ComfyUI（CPU 启动 10–90s）」与「Blender GUI 弹出」由 engine-lab 的 `scripts/smoke-engines.mjs --real` 覆盖，前端按钮 wiring 与之同构，建议发布前人工点一次。
4. **iframe 能否嵌入取决于 ComfyUI**：当前本机 0.46.0 未设置 `X-Frame-Options`，可正常内嵌；若未来版本禁止，页面会显示兜底浮层并引导「新窗口打开」。
5. **模板新建走 POST→PUT 兜底**：媒体模块目前只实现了 `PUT /templates/:id`（幂等导入/覆盖），新建实际以 PUT 落库；toast 会说明。若后端后续补 POST，会自动改走 POST。
6. **配置保存会提交全部 ComfyUI 字段**：空字符串 = 清除（与后端契约一致）；端口留空 = 不提交该字段（沿用后端默认 8190）。
7. **日志**：外部实例没有星巢落盘日志时，`GET /logs` 返回空数组，面板回退显示 `status.logTail` 的中文说明（不会空成一片）。
8. **iframe 内是外部页面**，深浅色由 ComfyUI 自己决定（可在其设置里切换），与本页主题无关。

## 六、下一步建议（给 lead / 后续 owner）

1. 共享实例把 `comfyui` 厂商 Base URL 指到实际端口（或后端在启动引擎后同步 provider），让「参数速查 / 图像页出图」与引擎工作台端口一致。
2. 真实完整启动一次 ComfyUI（spawn）与 Blender GUI，重截 `engines.png` / `engines-comfy.png` 并补一张「启动中 loading / 启动失败中文原因」的过程图（当前进度图是运行中终态）。
3. 若需要编辑工作流时直接保存到「正在运行的 ComfyUI 用户目录」（而非模板库），可加 `Save to ComfyUI userdata`（需要后端新接口，超出本工单）。
4. 可把「模板编辑器」抽成共享组件，图像/视频页的 `ComfyWorkflowModal` 与本页存在功能重叠（本工单未改共享组件，避免冲突）。
5. 深色/900px 截图可补 `progress/qa/engines-dark.png`、`engines-narrow.png`（当前用 CDP 计算样式探针验证，未落图）。

---

# 七、2026-11-24 第 2 轮：本地模型（Qwen / Swift）+ GPU 互斥 + Qwen 润色（qwen-ui）

> 本轮目标：在引擎工作台把两个本地大模型做成与 ComfyUI / Blender 并列的「可启停、可切卡、可看日志、可复制 API 示例」的卡片；
> 首页加一键启动；图像页接 `POST /api/ai/prompt-enhance` 做提示词润色。
> 后端契约由两个并行子任务交付：qwen-engine（`docs/modules/engines.md`）、prompt-lab（`docs/modules/prompt-enhance.md`）；前端只按契约接，不动后端。

## 7.1 页面结构（本轮新增部分）

```
<div className="page eng-page">
  header.eng-hero                      标题/说明/chips（新增 GPU 占用 chip）
  .eng-banner (missing|error)          旧后端 404 降级提示（保留）
  section.eng-gpu-bar                  ★ GPU 互斥提示条：当前占用方 chip + occupants(标题/端口/≈显存)
                                         + conflicts(⚠ 原因) + hints + 「刷新互斥」（GET /api/engines/conflicts，8s 节流）
  div.eng-section-label                分区标题「本地大模型 · 文本 / 视觉 · OpenAI 兼容 8000 / 8080」
  div.eng-local-grid                   ★ 两列（≤1280px 单列）
    <LocalModelCard id="qwen27b">      Qwen3.8-27B：状态徽标、192K 上下文、约 28GB 显存、vLLM
      EngineCard(meta: 模型 ID/Base URL/上下文/显存/推理后端/端口/状态来源/PID/启动时间)
      chips: 上下文 192K / 约 28GB 显存 / vllm / 默认对话模型(已设时) / 外部实例(owned=false)
      banners: 后端未接入（旧后端） / GPU 被 X 占用 + 切换 / 运行中占显存提示 / 启动失败原因
      row: 设为默认对话模型 · 去对话页 · 复制 Base URL · modelctl 控制台 id
      折叠 API 文档：curl /v1/models + /v1/chat/completions（可复制；Swift 额外给视觉输入示例）
      <EngineLogs id="qwen27b">        折叠日志（GET /api/engines/qwen27b/logs）
    <LocalModelCard id="swift15">      同上（256K / 约 29GB / Strata / 视觉能力 chip / 8080）
  div.eng-section-label                分区标题「图像 / 3D 引擎」
  <ComfyEngineCard> <BlenderPanel>     原有卡片（ComfyUI 卡新增 409「停本地模型并启动」确认弹窗）
  div.eng-foot                         本机执行 / 加载耗时 / GPU 互斥说明
</div>
```

首页 `Dashboard` 在统计卡下方新增 `Card 本地引擎`（`eng-dash-list`）：两行 Qwen / Swift（状态 chip、Base URL · 上下文 · 显存、运行中显示模型 id、启动/去对话按钮），右上角保留「引擎工作台」入口。

图像页 `Image` 的 prompt 工具行（`.comfy-preset-row`）新增：

```
[润色：自动 ▾] [Qwen 润色提示词]   ← 与「反推提示词 / 收藏 / 词库」并列
本地模型都离线时，下面多一行 .media-polish-hint：「本地模型（Qwen / Swift / Ollama）都未检测到在线…」+「去引擎页启动」
```

## 7.2 后端契约（前端实际调用，与后端 owner 对齐）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/engines` | 固定 4 项 engines（comfyui / blender / qwen27b / swift15）+ config；本地模型额外字段 `contextTokens/vramGb/modelId/driver/consoleId/maxContext/models/gpuResident/statusSource/owned`（都已容错解析） |
| GET | `/api/engines/conflicts` | `{ gpuOwner, occupants[], conflicts[], hints[], canStart{comfyui,qwen27b,swift15}, checkedAt }`；独立接口，前端 10s 节流 + 操作后刷新 |
| POST | `/api/engines/qwen27b/start`、`/swift15/start` | 启动（模型占卡时后端 409 → 前端弹「切换并启动」确认） |
| POST | `/api/engines/qwen27b/stop`、`/swift15/stop` | 停止，释放显存 |
| POST | `/api/engines/qwen27b/switch`、`/swift15/switch` | GPU 互斥切换，后端先停 ComfyUI（force）/另一个模型；返回 `{ ok, status, stopped?, elapsedMs?, error?, hint? }` |
| GET | `/api/engines/{qwen27b,swift15}/logs?lines=200` | 日志尾部（兼容 `{lines}`/`string[]` 等形态） |
| GET | `/api/engines/{id}/status?refresh=1` | 单引擎状态（保留能力，页面轮询走列表） |
| GET | `/api/ai/status` | 润色离线提示：`{ local:{qwen27b,swift15}, ollama, defaultChat }`；接口缺失时静默（不影响按钮） |
| POST | `/api/ai/prompt-enhance` | `{ prompt, mode?, providerId?, model? }` → `{ prompt, negative?, model, providerId, elapsedMs, mode, source:'model'\|'rule'\|'cache', cached, tags?, note? }`；本地模型离线也 200 + `source:'rule'` |
| PATCH | `/api/settings` | 「设为默认对话模型」写 `defaultChatProviderId/defaultChatModel`（启动成功后后端 upsert 厂商 `qwen-local` / `swift-local`） |

前端别名选择：图像页模型选择传 `providerId: 'qwen27b' | 'swift15'`（prompt-lab 接受本地别名），「自动」则不传（后端优先级：指定厂商 → 8000/8080 → Ollama → 默认 chat → 规则）。
`engineApi.ts` 还导出了归一化工具：`LOCAL_ENGINE_DEFAULTS`、`localEngineInfo()`、`formatContextTokens()`、`fetchEngineList()`、`fetchConflicts()`、`switchEngine()`、`fetchPromptEnhance()`、`fetchPromptEnhanceStatus()`、`describePromptEnhanceError()`。

## 7.3 交互细节

- **GPU 互斥条**：`gpuOwner` 有值时整条用 warn 态（深色 token 跟随）、显示 occupants（`Qwen3.8-27B :8000 ≈28GB`）与后端 hints；旧后端（404）显示「占用未知（互斥接口未就绪）」而不是误报「显卡空闲」；错误态同理。
- **启动本地模型**：读 `/api/engines/conflicts` → 若占卡方是别人，弹 Modal「切换 GPU 给 X？会先停止当前占用方（ComfyUI 或另一个模型）」→ 确认后 `POST /:id/switch`；无冲突直接 `POST /:id/start`。切换成功后 toast 带上被停的引擎 id（`stopped[]`）+ 新 Base URL + 模型 id。
- **409 兜底**：旧后端没有 `/conflicts` 时按钮仍可点；若 `start` 抛 409（ApiError），页面同样弹切换确认（`confirmFrom='当前占用方'`）。
- **ComfyUI 反向互斥**：本地模型占卡时点 ComfyUI 启动，后端 409；`ComfyEngineCard` 捕获 409 弹「本地大模型正在占用 GPU，强制启动 ComfyUI？」→ 重试 `POST /api/engines/comfyui/start { force:true }`（后端会先停本地模型）。取消则保持模型运行。
- **设为默认对话模型**：优先从 `/api/models` 找真实厂商 id（`qwen-local`/`swift-local`，启动后由后端 upsert），找不到时用契约 id；`PATCH /api/settings` 后写 `defaultChatProviderId/defaultChatModel`、刷新模型列表；成功后按钮变「已是默认对话模型」+ chip「默认对话模型」。
- **API 文档**：折叠面板展示 `curl.exe .../v1/models` 与 `/v1/chat/completions`（PowerShell 续行反引号），Swift 附带视觉 `image_url` 示例；「复制示例」走 `copyText`（clipboard 失败自动退 document.execCommand）。
- **日志**：复用 `EngineLogs`，来源 `/api/engines/:id/logs`，空时回退 `status.logTail`；运行中卡片底部标注「日志来自 modelctl · consoleId」。
- **轮询**：引擎列表仍 3 秒轮询（页面可见时）；互斥接口 8 秒节流，启动/停止/切换后强制刷新；`switch/start/stop` 期间按钮 loading 防重复。
- **首页按钮**：loading 用 `engineBusy`（按 id 锁）；GPU 被占时先 `fetchConflicts` 再 `switchEngine`，toast 形如「已先停止 ComfyUI，Qwen3.8-27B 已启动（http://127.0.0.1:8000/v1 · qwen3.8-27b）」；已运行时按钮变「去对话」。
- **Qwen 润色**：按钮在 prompt 工具行；点击后 `POST /api/ai/prompt-enhance`（带推断的 mode：sheet→三视图、inpaint/scene→scene、ComfyUI 厂商→anime、其它 general）；成功替换提示词、负向词只在用户没写时才填；toast「Qwen 已润色（qwen3.8-27b，1.8s）」；`source==='rule'` 时用 info toast 显示兜底原因并提示去引擎页；只有 400/404/网络错误才 err toast（文案含「请先到引擎工作台启动 Qwen 27B / Swift-1.5」）。
- **模型选择**：`润色：自动 / Qwen 27B / Swift-1.5`，值传别名；离线提示只在「Qwen、Swift、Ollama 全部离线」时出现（Ollama 在线不算离线）。
- **不做**：不修改 ComfyUI 厂商 baseUrl、不在前端直接调 `modelctl`、不用 `window.confirm`。

## 7.4 样式

- `styles/engines.css` 新增 `eng-gpu-bar / eng-gpu-* / eng-section-label / eng-local-grid / eng-local-chips / eng-local-row / eng-api-doc* / eng-dash-*`；全部使用 `--surface/--line/--text/--warn-soft/--mono/--r` 等 token，无硬编码颜色（warn 边框沿用既有 rgba）。
- 断点：`≤1280px` 本地模型卡单列；`≤940px` GPU 条换行、按钮缩进；`≤640px` GPU 刷新按钮满宽、API 文档最高 200px。
- `styles/media.css` 新增 `.media-polish-group / .media-polish-model / .media-polish-hint`（与 26px 小按钮同高，≤620px 满宽）。

## 7.5 验证记录（2026-11-24 17:0x–17:3x）

### 7.5.1 静态检查

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node node_modules/typescript/bin/tsc --noEmit     # 0 error
& $node node_modules/vite/bin/vite.js build          # 成功（index JS ≈972KB / CSS ≈188KB）
& $node scripts/verify-ui.mjs --only=engines         # ✓（旧后端 57301，降级态）
& $node scripts/verify-ui.mjs --only=dashboard       # ✓
& $node scripts/verify-ui.mjs --only=image           # ✓
# 新后端（隔离实例 57303，含本轮后端路由）同样全绿：
& $node scripts/verify-ui.mjs --only=engines --base=http://127.0.0.1:57303   # ✓ engines dom≈4.3k card=7
& $node scripts/verify-ui.mjs --only=dashboard --base=http://127.0.0.1:57303 # ✓
& $node scripts/verify-ui.mjs --only=image --base=http://127.0.0.1:57303     # ✓
```

### 7.5.2 契约桩 CDP 验收（`.tmp/qwen-ui/stub-server.mjs`，静态托管 dist + 代理 /api 到 57301，拦截本地模型/互斥/润色接口）

**交互探针 4/4 通过**（`.tmp/qwen-ui/interactions.mjs`）：

- 首页「本地引擎」卡两行：Qwen 运行中（显示 `http://127.0.0.1:8000/v1 · 192K · ≈28GB · qwen3.8-27b`），Swift 已就绪未启动（视觉 chip、8080）；「引擎工作台」入口保留。
- 首页点「启动 Swift-1.5」：GPU 被 Qwen 占用 → 自动 `switch`，toast「已先停止 Qwen3.8-27B，Swift-1.5 已启动（http://127.0.0.1:8080/v1 · swift-1.5-iq3_xxs）」。
- 引擎页「设为默认对话模型」：按钮 →「已是默认对话模型」+ chip「默认对话模型」，toast「已设为默认对话模型：Qwen3.8-27B（qwen-local · qwen3.8-27b）」。
- Qwen 卡有停止按钮；Swift 卡显示「GPU 被 Qwen3.8-27B 占用：启动 Swift-1.5 会先停止它」+「切换并启动」。

截图脚本 `.tmp/qwen-ui/capture.mjs` 验证：

- 「打开 API 文档」→ `.eng-api-doc` 展开、curl 示例可见；
- 点 Swift「切换并启动」→ Modal 文案「会先停止当前占用方（Qwen3.8-27B），再启动 Swift-1.5 IQ3_XXS。调用 `POST /api/engines/swift15/switch`」；
- 图像页输入中文提示词 → 点「Qwen 润色提示词」→ 提示词被替换（masterpiece…304 字符）、负向词自动填入、toast「Qwen 已润色（qwen3.8-27b，1.8s）」、模型选择 3 项（auto/qwen27b/swift15）。

### 7.5.3 真实新后端联调（隔离实例，不写共享库、不启停 57301）

```powershell
$env:STARNEST_PORT='57303'; $env:STARNEST_ROOT='G:\GPT_prj\ai\.tmp\qwen-ui\root'
& $node --use-system-ca --import tsx src/server/index.ts
```

- `GET /api/engines` 真实返回 4 引擎：qwen27b `installed:true, running:false, baseUrl=http://127.0.0.1:8000/v1, contextTokens=196608, vramGb=28, modelId=qwen3.8-27b, driver=vllm, consoleId=qwen38-27b-vllm, statusSource=http`；swift15 同理（262144 / 29GB / strata / 8080）。
- `GET /api/engines/conflicts` 真实返回 `gpuOwner:'comfyui'`（真实 ComfyUI 占卡 8190/8191）、hints 3 条、`canStart`；页面顶部条显示「当前占用：ComfyUI」+ 两条卡按钮自动变「切换并启动」（`overflowX=0`）。
- `GET /api/ai/status` 真实返回 `local.qwen27b.online=false / local.swift15.online=false / ollama.online=true`（qwen3:8b）→ 图像页不显示离线提示（Ollama 在线）。
- `POST /api/ai/prompt-enhance`（providerId=qwen27b，真实）：HTTP 200 / 2.7s，`source:'model', providerId:'ollama', model:'qwen3:8b'`，提示词与负向词均返回；页面点击后 2.0s 内替换提示词，toast「Qwen 已润色（qwen3:8b，1.9s）」。
- 真实 Qwen3.8-27B（8000）/ Swift-1.5（8080）本轮**未启动**（避免与 ops-lab 真机启停抢显存）；启停走的是 qwen-engine 契约桩，`start/stop/switch` 的真实进程路径由 qwen-engine / ops-lab 的真机验收覆盖。

### 7.5.4 900px + 深色回归（`.tmp/qwen-ui/regression.mjs`）

| 页面 | 结果 |
| --- | --- |
| 引擎页 900×1000 / midnight | `.content` 横向溢出 **0**；本地模型卡**单列**（804px）；GPU 条 804px；body `rgb(20,20,19)` / 卡片 `rgb(28,28,26)` / 标题 `rgb(236,236,234)`（全部来自 token） |
| 图像页 900×1000 / midnight | 横向溢出 **0**；润色模型选择 112px、按钮 134px 可见；主题已切换 |

### 7.5.5 进度截图（progress/pages/）

| 图片 | 内容 / 生成方式 |
| --- | --- |
| `engines-local.png` | 引擎工作台（1600×1340）：GPU 互斥条「当前占用 Qwen3.8-27B」、Qwen 卡（运行中 / 192K / ≈28GB / vLLM / 日志折叠 / 设为默认 / **API 文档 curl 展开**）、Swift 卡（已就绪未启动 / 256K / 视觉 / 「GPU 被 Qwen 占用 → 切换并启动」）。**契约桩**（qwen-engine 契约样例）截取，展示目标运行态 |
| `engines-gpu-switch.png` | 同一页：点 Swift「切换并启动」→ 确认弹窗（会先停止占用方 + 调用 switch + 显存/上下文说明） |
| `image-qwen-polish.png` | 图像页（1600×1000）：prompt 工具行「润色：自动 ▾ / Qwen 润色提示词」、替换后的英文 tag 提示词、右下 toast「Qwen 已润色（qwen3.8-27b，1.8s）」 |

> 截图时共享 57301 仍是旧后端，因此 `engines-local.png` / `image-qwen-polish.png` 用契约桩把「Qwen 运行中 + 润色成功」的目标态渲染出来；真实新后端已在隔离实例 57303 通过同样交互验证（§7.5.3），接口字段逐项对齐。重启 57301 后无需改前端。

## 7.6 已知限制

1. **共享 57301 未重启**：源码里新路由已就绪，但旧进程只认 comfyui/blender；页面会显示「互斥接口未就绪 / 本地模型卡后端未接入」并把启动按钮置灰，重启 57301 即自动恢复（无需刷新前端代码）。
2. **前端不持有进程状态**：启停/切换完全以后端返回为准，期间 3s 轮询可能短暂显示旧状态；`start(qwen)` 后端等待上限 180s，按钮一直 loading 属正常。⚠️ 真机实测 Qwen3.8-27B 冷启动 **6 分 32 秒**（加载 28GB 权重）会超过后端 180s 等待：后端可能先返回「启动超时」，而模型随后才就绪 —— 此时点「刷新状态」/等 3s 轮询变成「运行中」即可（Swift-1.5 实测约 50s，正常返回）。
3. **`owned` 字段**：本地模型卡片显示「外部实例」仅当后端返回 `owned:false`；当前 qwen-engine 未返回该字段时按普通实例处理。
4. **截图目标态使用契约桩**：真实 Qwen 27B 需要加载 28GB 权重（与 ComfyUI 抢显存），本轮没有在截图时拉起；端到端启停由 ops-lab 真机验收。
5. **设为默认对话模型依赖厂商已注册**：厂商由后端在 `start` 成功后 upsert（`qwen-local`/`swift-local`）。未启动且模型库里也没有该厂商时按钮禁用（tooltip 说明）。
6. **图像页模式推断**：`mode` 由当前模板/预设推断（无独立 UI），想强制某种风格可先在提示词里写清；后续可加 mode 下拉。
7. **`/api/ai/status` 的 model 字段**：qwen-engine 状态里的 `models[]` 与 prompt-enhance 的本地探测是两套探测；两侧都做容错，互不影响。
8. **互相切换的时序**：`switch` 由后端串行执行（stop → start），前端只在返回后刷新；如果在切换期间用户又点另一个引擎，两个请求可能并发，后端会再串行处理（页面按钮 loading 已尽量防误触）。

## 7.7 下一步建议

1. 重启共享 57301 后端，随后用 `.tmp/qwen-ui/real-check.mjs --base=http://127.0.0.1:57301` 复验一次，并把 `engines-local.png` / `image-qwen-polish.png` 换成真实后端版本（含真实 Qwen 运行态）。
2. ops-lab 启动 Qwen3.8-27B 后，补一张「Qwen 运行中 + 对话页默认模型」截图；同时验证 `start(qwen)` 180s loading 的真实体验。
3. 若希望图像页更可控，可加 mode 选择（anime/scene/sheet）与「润色强度」，复用 prompt-enhance 已有的 `style/language` 参数。
4. `prompt-refine-tags` / `prompt-from-image` 两个后端接口已就绪，可在图像页「反推提示词」后接一步「整理标签」，或把反推改成 one-shot 的 prompt-from-image（需要 media 模块配合，当前工单未做）。
5. 首页「本地引擎」卡的启动路径目前直接 `switch` 覆盖占用方（无确认），如需要可在首页也加二次确认（与引擎页一致）。


### 8. 内存门槛展示（2026-11-24 20:2x）
- engineApi.ts 的 LocalEngineDefaults 新增 memoryGb（Qwen 20 / Swift 26），本地模型卡在显存 chip 后渲染「需空闲内存 ≥20/26 GB」警示 chip；与 /api/engines/conflicts 返回的内存快照 hints 一起，启动前即可判断当前机器能否承载。
- 后端启动守卫独立生效：内存不足直接 409（不代表前端 chip 只是提示）。
