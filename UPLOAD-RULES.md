# 仓库上传规则（UPLOAD-RULES）

> 适用于 `github.com/2244620640/starnest`。**上传任何东西前先读本文件。**

## 1. 仓库结构（硬性）

```
/                          ← 只允许下面这些
├─ desktop-amd/            台式 A 卡端（完整项目）
├─ laptop-nvidia/          笔记本 N 卡端（完整项目）
├─ universal/              全平台整合版（完整项目）
├─ README.md               项目说明
├─ UPLOAD-RULES.md         本文件（上传规则）
├─ PROJECT-GOALS.md        项目目标
├─ AGENTS.md               协作/交接规则（基础设施）
└─ .gitignore              本地忽略（基础设施）
```

三个版本目录**各自完整**（`src/ apps/ scripts/ assets/ docs/ version.json package.json …`）。
**禁止**在根目录新增代码、脚本、图片、临时文件；一律放进对应版本目录。

## 2. 绝对不能上传的

| 类别 | 例子 | 原因 |
| --- | --- | --- |
| 依赖 | `node_modules/` | 体积、平台相关 |
| 运行时数据 | `data/`（DB、uploads、media、prints、avatars2d、tha-engine、tha-models、vtuber-venv、tts-venv） | 隐私 + 1.5GB 模型 |
| 产物 | `dist/`、`dist-desktop/`、`*.zip` | 可重建且几百 MB |
| 备份/临时 | `backups/`、`.tmp/`、`*.bundle` | 本地用 |
| 密钥 | `*.local.md`、`.handover/`、`id_*`、token、`.env.*` | **公开仓库，泄露即事故** |
| 非开源授权素材 | 商业皮套模型、CC BY-NC 素材派生图 | 授权不允许再分发 |

上传前自查：

```powershell
git status --porcelain | Select-Object -First 30          # 只应有源码/文档
git ls-files | ForEach-Object { if ((Get-Item $_ -ErrorAction SilentlyContinue).Length -gt 20MB) { $_ } }
```

## 3. 提交信息规范

```
<type>(<scope>): <中文摘要 ≤ 50 字>

- 要点（做了什么、为什么）
```

- `type`：`feat` / `fix` / `refactor` / `build` / `docs` / `chore` / `merge`
- `scope`：`desktop-amd` / `laptop-nvidia` / `universal` / `all-versions` / `shared`
- **共享逻辑改动必须写 `[all-versions]`**，并在提交前把三个目录都改到（见 §5）。

## 4. 上传前门禁

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
cd desktop-amd
& $node node_modules/typescript/bin/tsc --noEmit      # 0 错误
& $node node_modules/vite/bin/vite.js build           # 通过
& $node scripts/verify-all.mjs                        # 9/9，退出码 0（静默）
& $node scripts/verify-deploy.mjs                     # 24/24
```

失败不许上传。上传前清 `.tmp/`。

## 5. 三个版本怎么同步

| 改动类型 | 做法 |
| --- | --- |
| 只影响某台机器（预算/端口/GPU/默认值） | 只改对应目录的 `version.json` + 该目录文档 |
| 共享功能 / 修 bug | **同时改三个目录**（同一文件内容保持一致） |

同步校验（三份核心代码应完全一致，除 `version.json` 与各版本 README）：

```powershell
foreach ($d in 'desktop-amd','laptop-nvidia','universal') {
  (Get-ChildItem "$d\src" -Recurse -File | Get-FileHash -Algorithm SHA256 | ForEach-Object Hash) -join ',' `
    | ForEach-Object { "$d src 指纹: " + $_.Substring(0,16) }
}
```

## 6. 认证与推送

- **SSH（推荐）**：本机 `~/.ssh/id_ed25519`，GitHub 已加公钥；22 端口被封时 `~/.ssh/config` 用 `ssh.github.com:443`；
- PAT 仅临时使用，不要写进任何文件/脚本/日志，用完吊销。

## 7. 从零重置（慎用，先备份）

> ⚠️ **禁止用 `git switch --orphan`**：它会清空工作区已跟踪文件（曾导致整棵源码树被清空）。
> 正确：`git checkout --orphan`（保留文件）+ `git reset` 清暂存区。

```powershell
git fetch origin
git branch -f backup-remote origin/main
git checkout --orphan repo-fresh
git reset
git add -A
git diff --cached --name-only | Measure-Object -Line      # 数量应≈文件数，不是十万
git diff --cached --name-only | Select-String '^(node_modules/|data/|dist/|backups/|\.tmp/)'
git branch -f legacy-main main
git commit -m "chore: 仓库结构重置（三版本）"
git branch -M main
git push --force origin main
```

回滚：`git checkout main`（工作区立刻恢复）或 `git checkout -b restore legacy-main`。

## 8. 日常同步（多机）

- 拉取：`git fetch origin && git merge origin/main`（不要 rebase 别人的提交）
- 冲突：文档两边都留；代码按功能合并后**必须重跑门禁**
- 台式机只改 `desktop-amd/`，笔记本只改 `laptop-nvidia/`；共享改动进三个目录并标 `[all-versions]`

<!-- repo-index: UPLOAD-RULES | 2026-11-30 01:35 -->

## 9. 本地只检出「台式机版本」（节省磁盘）

三个版本目录各自 15MB 代码，但本地开发只需要目前这台机器的版本。用 **git sparse-checkout** 只检出 `desktop-amd/`
（其余两个版本仍在仓库里，需要时再检出）：

```powershell
# 只检出桌面版（根目录说明文件会自动保留）
git sparse-checkout init --cone
git sparse-checkout set desktop-amd

# 需要临时看笔记本版本：
git sparse-checkout add laptop-nvidia
# 恢复全部：
git sparse-checkout disable
```

> 笔记本这台机对应：`git sparse-checkout set laptop-nvidia`（根目录的说明文件始终保留；另两个版本仍在仓库里）。

> 清理提醒：`data/`、`dist/`、`dist-desktop/`、`assets/pets/` 都能重建；但 `data/tts-venv`（torch/cu128，约 6GB）与
> `data/tts-engine/checkpoints_2`（IndexTTS-2 权重，约 11GB）是**要重新下载的**，清理前先确认，别顺手删掉。
```

`data/`（数据库/模型/venv，约 15GB）与 `node_modules/`（约 300MB）是本地运行时数据，**不入库**；
`desktop-amd/data`、`desktop-amd/node_modules` 是指向仓库根的目录联接（junction），换机器需各自准备。

**清理技巧**：如果 `.git` 异常变大（曾因误提交把 `data/` 15GB 写进对象库），按顺序：

```powershell
git reflog expire --expire=now --all
git gc --prune=now
Remove-Item .git\lfs\objects -Recurse -Force   # 没有 .gitattributes 时是无效缓存
```
