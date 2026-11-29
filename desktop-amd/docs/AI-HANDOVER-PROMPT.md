# 接手提示词（给另一台笔记本上的 AI）

> 使用方法：在另一台笔记本（如 RTX 5080 那台）把一个 AI 助手打开，**整段粘贴本文 §1 的提示词**。
> 本文**不含任何密钥**——密钥如何拿到见 §3（安全说明）。
> 最后更新：2026-11-29

---

## 1. 直接粘贴给 AI 的提示词（复制这一段）

```text
你是接手「星巢 StarNest」项目的新 AI 开发者。请先读完下面信息，再按「第 1 步」开始，不要凭想象改代码。

## 项目是什么
星巢 StarNest 是一个**完全本地优先的私人 AI 工作台**：统一接入本地模型（vLLM/Ollama/Swift）与厂商 API，
提供对话、文档、代码、图像、视频、3D、桌宠与宿舍陪伴，以及「按设备性能设定 + 自由组合模型/工作流方案」的部署框架。

## 仓库
- GitHub（public）：https://github.com/2244620640/starnest
- 主分支：main；作者统一为 starnest-dev（noreply 邮箱）
- 本机 22 端口可能被封，SSH 走 ssh.github.com:443（仓库里有配置说明）

## 技术栈（单包 + apps 目录，不是完整 monorepo）
- 前端：React 19 + Vite 7 + TypeScript（hash 路由、手写设计系统 src/web/styles/app.css）
- 后端：Fastify 5 + node:sqlite + SSE（src/server）
- 共享领域模型：纯 TS（src/shared）
- 桌面端：Electron 38（apps/desktop：主窗口 + 桌宠透明窗口 + 小屋壁纸）
- 移动端：PWA（apps/mobile：同一套 src/web，base './'，产物 dist/mobile）
- 构建：pnpm；Node >= 22.12

## 目录（详见 docs/REPO-LAYOUT.md）
apps/desktop  桌面壳（main.cjs/preload.cjs/electron-builder.yml）
apps/mobile   移动端入口（vite.config.ts + PWA manifest + mobile.css）
src/shared    类型与厂商目录、角色设定
src/server    路由 routes/*、业务 services/*（ComfyUI/Blender/语音/部署/浏览器 Agent…）
src/web       页面 pages/*（15 页）、组件 components/*、lib/*
scripts/      构建与验收脚本
assets/       catalog(可部署清单 JSON)/house/tts-voices/independent-input
docs/         HANDOVER 状态板、modules/*、research/*、reports/*

## 必须遵守的规则（项目 AGENTS.md 里也有）
1. 导入一律带 .ts/.tsx 后缀；共享代码用相对路径（不要用路径别名，服务端不认）。
2. 后端路由格式：export default async function xxxRoutes(app: FastifyInstance) {}，由 src/server/index.ts 注册。
3. 数据访问直接写 SQL（node:sqlite），表结构变更用 CREATE TABLE IF NOT EXISTS / ALTER TABLE，并写进 docs/HANDOVER.md。
4. 用户输入路径必须过 resolveInside(root, rel)；API 错误统一 reply.code(4xx).send({ error: '中文说明' })。
5. 界面文案、注释、日志用中文；变量/函数名用英文。
6. **禁止用 PowerShell 双引号字符串写 TS/JS 源码**（模板字面量会被插值破坏）——用编辑器/写文件工具。
7. 改动前先读 docs/HANDOVER.md 与 docs/REPO-LAYOUT.md；改完更新 HANDOVER 对应模块状态。

## 构建与验收（改完必须跑）
$node = <本机 Node 可执行文件路径>   # 没有全局 node 时用绝对路径
& $node node_modules/typescript/bin/tsc --noEmit        # 必须 0 错误
& $node node_modules/vite/bin/vite.js build             # 网页版
& $node node_modules/vite/bin/vite.js build --config apps/mobile/vite.config.ts   # 移动端
& $node scripts/verify-all.mjs                          # 全量门禁（9 步：类型/构建/UI 13 页/冒烟/小屋/提示词/部署预算/Qwen/Swift）
& $node scripts/verify-deploy.mjs                       # 部署与预算专项（24 条断言）
& $node scripts/build-all.mjs                           # 整合构建（web+mobile+server）

## 当前状态（2026-11-29）
- 已完成：部署与预算框架（清单 JSON 数据源/自由组合/多方案/下载队列+续传+重试+镜像+磁盘预检+持久化/启动自愈）、
  硬件与系统探测（不依赖 ComfyUI，注册表取真实显存）、语音闭环（IndexTTS-2 + Kokoro + SAPI，按句流式 + 打断）、
  仓库重构（apps/desktop + apps/mobile + 整合构建）
- 待办（按优先级）：见 docs/HANDOVER.md 与 docs/research/roadmap-2026-11-29.md
  1) 3D 打印链路（切片器识别：OrcaSlicer/PrusaSlicer/Cura/BambuStudio；Blender→STL→切片→gcode）
  2) 直播虚拟形象（皮套）：VRM/Live2D 选型、透明窗口播送、语音驱动口型
  3) 移动端原生壳（Capacitor，webDir=dist/mobile）
  4) AI 陪伴增强（记忆、连续对话、屏幕理解长期化）

## 第 1 步（现在做）
1. git clone 到本地，pnpm install（注意：pnpm v11 需要 pnpm-workspace.yaml 里的 allowBuilds，仓库已配好）
2. 跑上面「构建与验收」全部命令，确认 tsc 0 / verify-all 9/9 / verify-deploy 24/24
3. 读 docs/HANDOVER.md → 领一个「待办」项，先在 HANDOVER 记录计划，再改代码
4. 每轮结束：更新 docs/HANDOVER.md 与 .dsh-optimization-log.md，跑门禁，本地提交（未经用户同意不要 push）

## 红线
- 不要把 API Key / token / 私钥写进仓库或日志（仓库是 public）
- 不要删除 data/ 下用户数据；不要在远程控制场景下跑满显存
- 大改前先说明方案与风险，等用户确认
```

---

## 2. 为什么提示词里不带密钥

- 这个仓库是 **public**：任何提交进仓库的 token / 私钥等于**公开泄露**（GitHub 会扫到并可能自动吊销）。
- 接手 AI 拿到的是**代码**，不需要密钥也能读、改、跑测试；只有 **push** 才需要权限。
- 因此：**密钥单独通过安全通道给**（U 盘 / 你本人口述 / 密码管理器），不要写进任何会被提交的文件。

## 3. 密钥怎么给（三选一，按安全度排序）

### 方式 A：给笔记本单独生成一把 SSH key（推荐）

仓库主人（你）在笔记本上执行：

```powershell
# 1. 生成笔记本专用 key
ssh-keygen -t ed25519 -C "starnest-laptop" -f $env:USERPROFILE\.ssh\starnest_laptop_ed25519

# 2. 把公钥内容加到 GitHub：https://github.com/settings/ssh/new
Get-Content $env:USERPROFILE\.ssh\starnest_laptop_ed25519.pub
```

然后告诉接手 AI：仓库地址 + 「我的 SSH 公钥已加到 GitHub」即可，私钥永远留在笔记本本地。

> 若 22 端口被封，在 `~/.ssh/config` 写：
> ```
> Host github.com
>   HostName ssh.github.com
>   Port 443
>   User git
> ```

### 方式 B：Fine-grained PAT（只给最小权限）

GitHub → Settings → Developer settings → Personal access tokens → Fine-grained：
- Repository access：只选 `starnest`
- Permissions：`Contents: Read and write`（只需推送代码）
- 有效期：7 天

用法**不要**写进仓库，而是设成环境变量或交给凭据管理器：

```powershell
# 临时用（不写入任何文件）
$env:GIT_ASKPASS = ''   # 避免弹窗
git push https://x-access-token:<你的token>@github.com/2244620640/starnest.git main
```

用完立刻 Revoke。

### 方式 C：只读克隆（最小风险）

如果只是让 AI 读代码、跑测试、做方案，**不需要写权限**：

```powershell
git clone https://github.com/2244620640/starnest.git
```

改完的补丁可以用 `git diff > patch.diff` 传回来，由你在有权限的机器上应用。

## 4. 交接时最好一起给的东西

| 文件 / 信息 | 说明 |
| --- | --- |
| `docs/HANDOVER.md` | 状态板 + 下一步（每轮更新） |
| `.dsh-optimization-log.md` | 逐轮改动与验证证据（Round 1–14+） |
| `docs/REPO-LAYOUT.md` | 目录分布与三端构建 |
| `docs/modules/*.md` | 各模块交接文档（deploy / tts / comfyui / media / studio3d …） |
| `docs/research/*.md` | 选型调研（AIRI 解构、TTS 模型选型、ComfyUI 工作流） |
| 本机 `Node 路径` / `pnpm 路径` | 如果笔记本没有全局 Node，需要告知绝对路径 |
| 是否已装 ComfyUI / Python 3.11 / 语音 venv | 影响能不能跑端到端验证 |
