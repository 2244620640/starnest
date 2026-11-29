# 两机同步与开发指南（本机 R9700 ←→ RTX 5080 笔记本）

> 目标：在**两台机器上同步推进**星巢源码开发，而不是只拷一个成品。
> 交付物（`dist-desktop/` 下）：
>
> | 文件 | 体积 | 用途 |
> | --- | --- | --- |
> | `StarNest-source-0.2.0.zip` | 10.7MB | **源码树**（292 个文件，不含 .git）→ 解压即开发 |
> | `StarNest-repo-0.2.0-withgit.zip` | 21.7MB | 源码 + **完整 git 历史** → 解压就是一个可用仓库，直接双向同步 |
> | `StarNest-repo-0.2.0.bundle` | 10.6MB | git bundle（完整历史）→ `git clone` 用它，适合 U 盘/网盘传输 |
> | `StarNest-0.2.0-green-win64.zip` | 241.5MB | 绿色版成品（免安装、可直接跑、代码明文可改） |

---

## 1. 笔记本首次准备（一次性）

### 1.1 装 Node 22 + pnpm

```powershell
# Node 22 LTS（>=22.12，package.json engines 要求）
winget install OpenJS.NodeJS.LTS
# 重开终端后
node -v            # 应 >= v22.12
corepack enable
corepack prepare pnpm@latest --activate
```

国内网络建议加镜像（一次性）：

```powershell
npm config set registry https://registry.npmmirror.com
```

### 1.2 拿到源码（三种方式，选一种）

**方式 A（推荐，长期同步）：GitHub 远端 + clone（已就绪）**

仓库已发布：**https://github.com/2244620640/starnest**（public，13 commits，294 文件）

```powershell
# 本机（R9700）已配好 origin，直接推
cd G:\GPT_prj\ai
git push

# 笔记本
git clone https://github.com/2244620640/starnest.git D:\StarNest
cd D:\StarNest
```

笔记本首次推送前先配凭据（二选一）：

```powershell
# ① SSH（推荐，配一次长期用）：把公钥加到 https://github.com/settings/ssh/new
ssh-keygen -t ed25519 -C "starnest-laptop"     # 已有可跳过
Get-Content "$env:USERPROFILE\.ssh\id_ed25519.pub"   # 复制这行去网页添加
git remote set-url origin git@github.com:2244620640/starnest.git

# ② HTTPS + PAT：首次 push 时把 token 当密码粘贴（Windows 凭据管理器会记住）
```

> ⚠️ 不要把 PAT 写进远程 URL 或提交到仓库；本机发布脚本用的是一次性 URL，不会落盘。

**方式 B：bundle（无网络/U 盘传）**

```powershell
# 笔记本
git clone D:\transfer\StarNest-repo-0.2.0.bundle D:\StarNest
cd D:\StarNest
git remote add origin <以后要用的远端>   # 可选
```

**方式 C：withgit.zip（最省事）**

解压 `StarNest-repo-0.2.0-withgit.zip` 到 `D:\StarNest`，它自带 `.git`，`git log` 能看到初始提交，可以直接继续提交。

### 1.3 装依赖并跑起来

```powershell
cd D:\StarNest
pnpm install
pnpm typecheck      # 必须 0
pnpm dev            # 后端 57301 + 前端 5173
```

浏览器开 `http://127.0.0.1:5173`；只想跑生产版：

```powershell
pnpm build
pnpm start          # http://127.0.0.1:57301
```

### 1.4 桌面壳（可选）

```powershell
pnpm desktop:start          # 开发模式起 Electron
pnpm desktop:bundle         # 打后端单文件 + 前端
node node_modules/electron-builder/cli.js --win --config apps/desktop/electron-builder.yml --dir
```

### 1.5 语音环境（要 TTS 才需要）

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup-tts.ps1
```

会自动识别 NVIDIA 并装 **cu128**（RTX 50 系必须），建 `%APPDATA%\StarNest\data\tts-venv`。
AMD 机器用 `-ComfyVenv "G:\ComfyUI-ROCm\venv"` 桥接 ROCm torch；只要快不要「像人」用 `-KokoroOnly`。

---

## 2. 日常同步流程（两机分工）

**核心原则：一次只在一台机器上动同一批文件。**

```powershell
# 开工前（无论哪台机器）
git pull --rebase

# 做改动（建议开分支，避免直接冲突）
git switch -c feat/xxx
# … 改代码 …
pnpm typecheck && pnpm build      # 提交前必过

# 收工
git add -A
git commit -m "feat: 说明改动"
git push
```

另一台机器接手：

```powershell
git pull --rebase
pnpm install        # 仅当 package.json / pnpm-lock.yaml 变了才需要
```

### 冲突预防清单

| 场景 | 做法 |
| --- | --- |
| 两台都想改同一文件 | 用分支 + PR/MR，或者约定「UI 改动只在笔记本做，引擎/后端只在本机做」 |
| 改完忘了拉 | 每次开新任务前先 `git pull --rebase` |
| 装/删了依赖 | **必须**把 `pnpm-lock.yaml` 一起提交，否则另一台会跑偏 |
| 改了数据表结构 | 在 `docs/HANDOVER.md` 记「接口变更」，另一台同步后跑一次启动自检 |
| 大文件（模型/截图） | **不要提交**：`data/`、`progress/`、`assets/pets/`、`dist*/` 都在 `.gitignore` 里 |

### 两台机器环境差异（重要）

| 项 | 本机 R9700（ROCm） | 笔记本 5080（CUDA） |
| --- | --- | --- |
| 引擎端口 | ComfyUI **8192**（8191 被僵尸进程占过） | 默认 **8188** |
| torch | 桥接 ComfyUI 的 ROCm torch（`data/tts-venv/_comfy_rocm_torch.pth`） | 官方 `cu128` 轮子 |
| torchaudio | 用 `scripts/tts-shims/torchaudio` 垫片 | 官方包（垫片仍在但会被覆盖，无害） |
| 显存预算 | 12GB（32GB 卡） | 建议 12GB（16GB 卡，留 25%） |
| 视频生成 | Wan2.2 可跑（需 16GB+，谨慎） | **不建议**（会 OOM） |
| 配置存哪 | `%APPDATA%\StarNest\data\starnest.db` | 同左（**不进仓库**，各自独立） |

> 所以：**代码共享，配置和模型各自独立**。不要试图同步 `%APPDATA%\StarNest`，容易覆盖数据库。

---

## 3. 仓库里有什么 / 没什么

**有（292 个文件，约 14MB）**

```
src/                前端 + 后端 + 共享领域模型（144 个文件）
desktop/            Electron 壳（main.cjs / preload.cjs / loading.html / builder 配置）
scripts/            构建、验收、截图、启动、语音 sidecar、setup-tts.ps1（45 个）
assets/             house 主题（8MB）、independent-input（光标+sidecar）、tts-voices（真人样本）
docs/               AGENTS/HANDOVER/INDEX、modules/*、research/*（AIRI 解构、TTS 选型）、reports/*
用户采集的项目可用开源网址/   开源项目清单
根：package.json / pnpm-lock.yaml / tsconfig.json / vite.config.ts / start.cmd / README.md
```

**没有（需各自准备或自动获取）**

| 缺什么 | 怎么得到 |
| --- | --- |
| `node_modules` | `pnpm install` |
| `data/`（数据库/上传/生成物，12GB） | 运行后自动生成；本地模型各自下 |
| `assets/pets/`（93MB 桌宠素材） | `pnpm pet:fetch`（授权见 `docs/pets.md`） |
| `progress/`（160MB 截图） | 各机器自己跑 `pnpm capture`；需要历史截图就单独传 |
| `dist/`、`dist-desktop/` | `pnpm build` / `pnpm desktop:dist` |
| 模型权重（SDXL/Wan2.2/TTS） | 「部署与预算」页面下载 |

---

## 4. 提交前自检（两机一致）

```powershell
pnpm typecheck          # tsc 0 错误
pnpm build              # vite 构建通过
pnpm verify:all         # 全量：UI 15 页 + 冒烟 + 小屋 + 提示词 + 模型供应商
```

单页快速验证：`npm run verify:ui -- --only=deploy`（或 `pet` / `chat` / `image`）。

桌面壳改动额外跑：

```powershell
pnpm desktop:bundle
node node_modules/electron-builder/cli.js --win --config apps/desktop/electron-builder.yml --dir
# 然后静默验活：
$env:STARNEST_HIDDEN='1'; $env:STARNEST_HIDDEN_MS='12000'
dist-desktop\win-unpacked\StarNest.exe
Get-Content "$env:APPDATA\StarNest\logs\main.log" -Tail 5
```

---

## 5. 笔记本适配待办（建议按这个顺序推进）

> **2026-11-29 进展**：1–5 已在 RTX 5080 笔记本上实跑通过，实装记录见
> [`reports/laptop-5080-portability-2026-11-28.md`](reports/laptop-5080-portability-2026-11-28.md) §9。

1. ✅ `pnpm install` → `pnpm verify:all` 全绿（确认代码层没问题）
2. ✅ `scripts/setup-tts.ps1` → 自检 `cuda_available=true`（脚本已支持从注册表找 Python）
3. ✅ 装 ComfyUI（CUDA/`cu128`，`C:\ComfyUI`）→ 设置里填目录 → 引擎工作台启动成功（25s）
4. ✅ 部署与预算：预算 12GB → 下 Animagine + Kokoro（+ 4x-UltraSharp / whisper-base）
5. ✅ 图像页出图（1024²/20 步 **8.7s** 热态）、桌宠语音能听到声音（Kokoro 2.6s）
6. ⏳ 跑一遍 `docs/reports/laptop-5080-portability-2026-11-28.md` §6 验收清单（6 条中 5 条已实测，剩桌宠交互待人工点）
7. ⏳ 有差异就改代码 → 提交 → 本机 `git pull` 复核（本轮已改 `localModels.ts` / `setup-tts.ps1` / 文案，待推送）


---

## 6. 常见问题

**Q: 笔记本上 `pnpm install` 很慢？**
A: `npm config set registry https://registry.npmmirror.com`，或用 `pnpm install --registry=https://registry.npmmirror.com`。

**Q: 提示 `Unsupported engine`？**
A: Node 版本低于 22.12。装 Node 22 LTS 后 `corepack enable` 重来。

**Q: 两台机器数据库要不要同步？**
A: **不要**。`%APPDATA%\StarNest\data\starnest.db` 各自独立；需要带过去就手动导出/导入会话，别整库覆盖。

**Q: 我在笔记本改了 UI，本机怎么最快看到？**
A: 笔记本 `git push` → 本机 `git pull --rebase` → 本机 `pnpm build`（生产版）或直接 `pnpm dev`。

**Q: 桌面版打出来的包要不要提交？**
A: 不要，`dist-desktop/` 已在 `.gitignore`。产物按需在各自机器构建。

---

## 7. 已验证：源码包在干净环境下能装、能跑、能构建

不是「打包了就算」，这份源码包在本机做过**干净解压 → 从零安装 → 构建**的验证：

```
解压 StarNest-source-0.2.0.zip（292 个文件，10.7MB）
→ pnpm install --frozen-lockfile            exit 0
→ node node_modules/typescript/bin/tsc --noEmit   0 错误
→ node node_modules/vite/bin/vite.js build        成功（dist/web 1.03MB gzip 320KB）
→ node scripts/doctor.mjs                   环境自检通过（Node 版本/依赖/前端构建/数据库待建）
```

### 7.1 踩过的坑：pnpm v11 的构建脚本白名单（已修好，你不用再踩）

pnpm v11 起：
- `package.json` 里的 `pnpm.onlyBuiltDependencies`（数组）**不再被读取**；
- 改成 `pnpm-workspace.yaml` 里的 **`allowBuilds`（映射）**；
- 未批准的依赖构建脚本会直接**报错退出**：`ERR_PNPM_IGNORED_BUILDS`。

本仓库已配好（跟着仓库走，不用手动 approve）：

```yaml
# pnpm-workspace.yaml
allowBuilds:
  esbuild: true
  electron: true
  electron-builder: true
  electron-winstaller: true
```

如果你用的是 pnpm 10（corepack 有时会给旧版），`package.json` 里的 `pnpm.onlyBuiltDependencies` 仍然兼容 —— 两套都在。

### 7.2 electron 二进制下载（首次 install 会下 ~100MB）

`electron` 的 postinstall 会从 GitHub 下载运行时。国内网络建议用仓库已配的镜像（`.npmrc` 里已写）：

```
electron_mirror=https://npmmirror.com/mirrors/electron/
electron_builder_binaries_mirror=https://npmmirror.com/mirrors/electron-builder-binaries/
```

只想先把代码跑起来、暂时不打桌面壳：跳过二进制下载即可（前端/后端开发不需要它）：

```powershell
$env:ELECTRON_SKIP_BINARY_DOWNLOAD='1'
pnpm install
# 之后要打桌面版时再补：
pnpm rebuild electron
```

### 7.3 两条命令确认你的环境 OK

```powershell
pnpm typecheck     # 必须 0 错误
pnpm doctor        # 逐项自检：Node 版本 / 依赖 / 前端构建 / 数据库 / 工作区
```

---

## 8. 本次交付清单（`dist-desktop/`）

| 文件 | 体积 | 说明 |
| --- | --- | --- |
| `StarNest-source-0.2.0.zip` | 10.7MB | 源码树（292 文件）→ 解压 `pnpm install` 即可开发 |
| `StarNest-repo-0.2.0-withgit.zip` | 21.7MB | 源码 + `.git`（2 个提交）→ 解压即是仓库，可直接 commit/push |
| `StarNest-repo-0.2.0.bundle` | 10.6MB | git bundle → `git clone xxx.bundle D:\StarNest` |
| `StarNest-0.2.0-green-win64.zip` | 241.5MB | 绿色版成品（免安装直接跑，代码明文可改） |

推荐路径：
- **要长期在两台机器上开发** → 用 `withgit.zip` 或 `bundle`，配一个私有远端，之后 `git pull/push`；
- **只想赶紧在笔记本看效果** → 用 `green-win64.zip`，双击就能跑；
- **要改代码** → 用 `source.zip`（或 withgit）走 `pnpm dev`。
