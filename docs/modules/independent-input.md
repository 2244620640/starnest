# 智能陪伴 · 独立输入（independent-input 模块）

> 负责人：核心壳 · 最后更新：2026-11-26（R51，收口 + 实机验证）
> 写作用域：`src/server/routes/companion-input.ts`、`src/server/services/independentInput.ts`、`src/web/pages/Companion.tsx`、`src/web/styles/companion.css`、`assets/independent-input/**`、本文件。

## 0. 来源与授权

接入上游 [dongcaodeliyu/dsh-independent-input](https://github.com/dongcaodeliyu/dsh-independent-input)（**MIT**），
只复用其中「输入层」：`assets/independent-input/sidecar.ps1`（79KB，Windows PowerShell 5.1 STA 常驻进程），
通过 UIA / 窗口消息操作目标窗口。LICENSE / NOTICE 已随包放在 `assets/independent-input/`。

**核心承诺**：AI 的光标与点击只作用于指定 hwnd 的窗口，**不移动主人的真实鼠标、不抢键盘焦点**；
`physical` 模式在星巢恒定禁用；总开关默认关闭，用户随时 Ctrl+Alt+Q 暂停。

## 1. 数据模型

`kv` 表 key = `companion.input`，值为 `IndependentInputSettings`：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 总开关；关闭时引擎不启动，所有动作返回 409 |
| `cursorMode` | `companion` | `companion` 常显 AI 光标 / `clean` 动作后收起 |
| `cursorHoldMs` | `2600` | clean 模式收起前停留（300–10000） |
| `cursorSize` | `64` | AI 光标边长（24–192） |

引擎是进程级单例 `IndependentInputEngine`；`applySettings` 在已运行时热更新光标参数，不重启 sidecar。
协议：按行 JSON，请求 `{ id, cmd, ...args }` → 响应 `{ id, ok, result | error }`，启动先发 `{event:'ready'}`；
首次启动要编译 C#（约 2–5s），启动超时 30s。截图落 `data/independent-input/shots/shot-<时间戳>.png`。

## 2. API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/companion/input` | 可用性、运行态、设置、动作列表、热键、截图目录 |
| PATCH | `/api/companion/input` | 更新设置（`enabled`/`cursorMode`/`cursorHoldMs`/`cursorSize`） |
| POST | `/api/companion/input/action` | 执行动作：`status/windows/capture/click/type/key/scroll/drag/move/pause/resume/overlay`；`click/type/key/scroll/drag` **必须带 hwnd**；`mode=physical` 直接 400 |
| GET | `/api/companion/input/windows` | 列出可操作窗口（含 hwnd / 进程 / 矩形 / foreground） |
| GET | `/api/companion/shots/:file` | 截图（文件名正则 `^shot-\d{6,}\.png$`，no-store） |
| POST | `/api/companion/observe` | `{useModel?, speaker?}`：读前台窗口+截图，配了模型就给「在做什么 + 一句建议」，否则回落本地模板 |

隐私：截图只写本机；只有用户主动点「看一眼」时，窗口标题（不含截图）才发给用户自己配置的模型厂商。
`observe` 的 `useModel:false` 分支完全本地，不触发任何厂商调用。

## 3. 前端

`#/companion`（侧栏「智能陪伴」，group 生活）。三段式：看屏幕（只读）→ 给建议 → 代操作（选 hwnd 后执行）。
AI 光标模式/大小可现场调；最近 30 条动作本机记录。页面用 `resolvePetDisplayName` 让说话人显示成当前的 AI 模型名。

## 4. 实机验证记录（R51，2026-11-26）

- `PATCH enabled:true` → `running` 由 sidecar 启动；`POST action {action:'status'}` →
  `foreground.title=WorkBuddy`、`hotkeyRegistered:true`、`paused:false`，真实光标未动。
- `GET /api/companion/input/windows` → 4 个真实窗口（WorkBuddy / 千问 / DeepSeek Harness / 文件资源管理器）含 hwnd 与矩形。
- `POST /api/companion/observe {useModel:false}` → 161ms，`window=WorkBuddy`、`shot=/api/companion/shots/shot-…png`、`observation=你正在用「WorkBuddy」。`
- 验证后 `PATCH enabled:false` 恢复默认；测试截图已删除。
- `tsc --noEmit` 0；`vite build` 成功；`verify-ui` 14/14。

## 5. 已知限制 / 下一步

1. `useModel:true` 的模型建议分支未跑真实厂商 API（避免无谓调用）；逻辑走 `gateway.complete`，复用对话模型选择。
2. sidecar 是 Windows 专用；非 Windows 环境 `available:false`，页面显示降级提示。
3. UIA 对某些自绘窗口（游戏 / Electron 画布）点击可能需截图确认；返回文案会提示「建议截图确认」。
4. 语音输入（Web Speech API / 本地 Whisper）尚未接入，列为后续轮次候选。
