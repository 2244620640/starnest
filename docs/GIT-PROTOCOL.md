# 仓库上传协议（GIT-PROTOCOL）

> 最后更新：2026-11-29 ｜ 适用于 `github.com/2244620640/starnest`
> 目标：**三个版本（台式 A 卡 / 笔记本 N 卡 / 全平台整合）结构清晰、历史干净、不传大件与密钥、任何人接手都能按同一套规则上传。**

---

## 1. 仓库里必须长这样（结构约定）

```
versions/                     ← 三个版本，互不影响（差异只写在这里）
├─ amd-desktop/               台式 A 卡端（本仓库默认）
├─ nvidia-laptop/             笔记本 N 卡端（RTX 5080）
└─ universal/                 全平台整合版
src/                          ← 共享核心（三版本共用）
apps/desktop/  apps/pwa/      ← 外壳
scripts/ assets/ docs/        ← 脚本 / 素材 / 文档
```

**硬规则**

| 规则 | 说明 |
| --- | --- |
| 平台差异只写 `versions/<版本>/` | 改台式只碰 `versions/amd-desktop`，改笔记本只碰 `versions/nvidia-laptop`；禁止把平台差异塞进 `src/` |
| `src/` 改动要在提交信息里标 `[shared]` | 因为它会同时影响三个版本 |
| 不许在根目录堆文件 | 新文件按 `docs/` / `scripts/` / `assets/` 归类（见 `AGENTS.md` §3 目录地图） |
| 版本档案必须保持可读 JSON | `versions/*/profile.json` 是运行时读取的，不用注释、不用尾逗号 |

---

## 2. 绝对不能上传的东西（`.gitignore` 已覆盖，但上传前还要自查）

| 类别 | 例子 | 原因 |
| --- | --- | --- |
| 依赖 | `node_modules/` | 体积、平台相关 |
| 运行时数据 | `data/`（`starnest.db`、`uploads/`、`media/`、`prints/`、`avatars2d/`、`tha-engine/`、`tha-models/`、`vtuber-venv/`、`tts-venv/`） | 含隐私与 1.5GB+ 模型 |
| 产物 | `dist/`、`dist-desktop/`、`*.zip` | 可重建，且几百 MB |
| 备份/临时 | `backups/`、`.tmp/`、`*.bundle` | 本地用 |
| 密钥/凭据 | `*.local.md`、`.handover/`、`id_*`、`*.pem`、token、`.env.*` | **公开仓库，泄露即事故** |
| 第三方授权素材 | 皮套模型、`lambda_00.png` 之类 CC BY-NC 素材派生图 | 授权不允许再分发 |

上传前自查一条命令：

```powershell
git status --porcelain | Select-Object -First 30   # 只应看到源码/文档/配置
git ls-files | ForEach-Object { if ((Get-Item $_ -ErrorAction SilentlyContinue).Length -gt 20MB) { $_ } }  # 应无输出
```

---

## 3. 提交信息规范

```
<type>(<scope>): <中文摘要 ≤ 50 字>

- 要点 1（做了什么、为什么）
- 要点 2（验证方式/数据）
```

| type | 用途 |
| --- | --- |
| `feat` | 新功能 |
| `fix` | 修 bug |
| `refactor` | 结构调整（不改行为） |
| `build` | 构建/打包 |
| `docs` | 文档 |
| `chore` | 杂项 |
| `merge` | 合并分支 |

- 一次提交只做一件事；**不要**把「格式化 + 功能 + 文档」混在一起；
- 涉及共享代码时：`feat(shared): …`；只涉及某版本时：`feat(amd-desktop): …` / `feat(nvidia-laptop): …`。

---

## 4. 上传前必须过的门禁

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node node_modules/typescript/bin/tsc --noEmit      # 0 错误
& $node node_modules/vite/bin/vite.js build           # 成功
& $node scripts/verify-all.mjs                        # 9/9，退出码 0
& $node scripts/verify-deploy.mjs                     # 24/24
```

- 失败**不许上传**（先修）；
- 上传前清 `.tmp/`（`Get-ChildItem .tmp | Remove-Item -Recurse -Force`）。

---

## 5. 认证方式（二选一，禁止把凭据写进仓库）

| 方式 | 步骤 | 备注 |
| --- | --- | --- |
| **SSH（推荐）** | 本机已有 `~/.ssh/id_ed25519`，GitHub 账号已加公钥；22 端口被封时 `~/.ssh/config` 写 `Host github.com / HostName ssh.github.com / Port 443` | 远程 `origin = git@github.com:2244620640/starnest.git` |
| PAT（临时） | 用一次性 URL push，**不要**写进文件/脚本/日志，用完立刻吊销 | 最小权限：仅 `Contents: Read and write` |

---

## 6. 从零重置并上传（本次用的流程 + 血泪教训）

> ⚠️ **千万不要用 `git switch --orphan` 做重置**：它会把**已跟踪文件从工作区删掉**（只剩未跟踪/被忽略的目录）。
> 2026-11-29 就因此把整个源码树清空过一次（幸好 `.git` 里对象都在，`git checkout main` 恢复了）。
> 正确姿势是 `git checkout --orphan`（**保留工作区文件**）+ `git reset` 清暂存区。

```powershell
# 0) 先备份远端历史（关键！否则对方的历史提交会丢）
git fetch origin
git branch -f backup-remote origin/main
git bundle create backups/remote-history-<日期>.bundle origin/main

# 1) 确认工作区就是要上传的最终状态，且门禁全绿（见 §4）
git status --short          # 应为空

# 2) ✅ 正确：checkout --orphan 保留文件；再 reset 清空暂存区
git checkout --orphan repo-fresh
git reset
git add -A
#    —— 立刻核对有没有混入大件（应为几百个文件，不是十万个）——
git diff --cached --name-only | Measure-Object -Line
git diff --cached --name-only | Select-String '^(node_modules/|data/|dist/|dist-desktop/|backups/|\.tmp/)'
#    若有输出 → 立即 git reset 并检查 .gitignore 是否在工作区

# 3) 提交并从旧历史留一份本地备份
git branch -f legacy-main main
git commit -m "chore: 仓库结构重置（三版本 + 上传协议）"

# 4) 让 main 指向新历史并强推
git branch -M main
git push --force origin main

# 5) 校验（远端应 364 个文件、单提交）
git ls-remote origin refs/heads/main
git fetch origin
git ls-tree -r --name-only origin/main | Measure-Object -Line
git ls-tree -r --name-only origin/main | Select-String '^versions/'
```

**回滚**（万一又把工作区弄没了）：

```powershell
git checkout main                 # 只要 main 还在，工作区立刻恢复（最快）
# 或
git checkout -b restore legacy-main
# 或从 bundle 恢复远端历史：
git clone backups/remote-history-<日期>.bundle restored-repo
```

**三个版本的本地分支约定**：`main` 是唯一上传分支；`legacy-main` / `backup-remote` 只做本地备份，不推。

## 7. 日常同步（多机开发）

- 拉取：`git fetch origin && git merge origin/main`（**不要 rebase 别人的提交**）；
- 冲突优先保留双方内容：文档两边都要留；代码按功能合并后必须重跑门禁；
- 台式机与笔记本各自只改自己的 `versions/<版本>/`；共享代码改动要在提交信息标 `[shared]` 并在 `docs/HANDOVER.md` 记一笔接口变更。

---

## 8. 上传后的验收（在 GitHub 页面上应该看到什么）

1. 根目录有 **`versions/`**（内含 `amd-desktop/`、`nvidia-laptop/`、`universal/`）；
2. 根目录有 `src/`、`apps/`、`scripts/`、`docs/`、`assets/`；
3. **没有** `dist/`、`data/`、`node_modules/`、`backups/`、`.tmp/`；
4. 顶部提交信息是「仓库结构重置……」这一条（历史为单提交起步）；
5. `docs/GIT-PROTOCOL.md`（本文件）在仓库里可读。
