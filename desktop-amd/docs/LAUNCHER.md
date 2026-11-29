# 一键启动器（本地 exe）

> 目的：**双击就能打开工作台验收改动**，不用记命令、不用开终端、不用 pnpm。
> 生成物：`dist-desktop\StarNest-launcher.exe`（16KB，C# 编译，无 Electron / 无运行时依赖）
> 源码：`scripts/launcher/StarNestLauncher.cs` ｜ 构建：`scripts/make-launcher.ps1`

## 0. 在哪（两个位置，都指向同一份 exe）

| 位置 | 说明 |
| --- | --- |
| 仓库根 `启动星巢.exe` | 双击即用；放在根目录时它按「本机显卡 / STARNEST_PLATFORM」自动选版本目录（台式机 → `desktop-amd/`） |
| `desktop-amd/dist-desktop/StarNest-launcher.exe` | 放在版本目录里（或它的 dist-desktop 里）时，逐级向上就能直接定位到 `desktop-amd/` |
| 桌面快捷方式 `StarNest.lnk` | `scripts/make-launcher.ps1` 编译时自动创建 |

> 本仓库本地开发**只做台式机部分**（`desktop-amd/`）。笔记本版与整合版代码在仓库里保留，但不在本机检出、也不在本机维护。

## 1. 怎么用（**默认打开桌面窗口，不是浏览器**）

1. 双击 **`启动星巢.exe`**（仓库根）或桌面 **StarNest** 快捷方式。
2. 先出现一个带日志的黑窗口（这是启动器/日志窗口，**关闭它 = 退出星巢**）。
3. 紧接着弹出**独立的桌面窗口**（Electron，主界面 + 托盘 + 桌宠），**不会打开浏览器**。

> 需要浏览器方式时：`启动星巢.exe --web`

### 默认 = 桌面窗口（Electron）

| 项 | 说明 |
| --- | --- |
| 依赖 | `node_modules/electron/dist/electron.exe`（缺了会自动提示，退回 `--web` 浏览器模式） |
| 安装 Electron | 在版本目录执行 `node node_modules\electron\install.js`（约 110MB，可设 `ELECTRON_MIRROR` 用国内镜像） |
| 后端 | 由 Electron 主进程自己拉起（`apps/desktop/main.cjs` → `src/server/index.ts`），端口自动选空闲 |
| 数据/日志 | `%APPDATA%\StarNest\`（`logs/main.log`、`logs/server.log`） |
| 前端 | 启动器会先检查 `src/web` 是否比 `dist/web` 新，需要时自动 `vite build` |

### 旧行为（浏览器模式）

`启动星巢.exe --web`（或 Electron 缺失时自动退回）：起后端 → 打开默认浏览器 `http://127.0.0.1:57301`。

## 1.1 怎么用（浏览器模式细节）

1. 双击桌面上的 **「星巢 StarNest」** 快捷方式（或 `dist-desktop\StarNest-launcher.exe`）。
2. 出现一个带日志的窗口 → 浏览器自动打开 `http://127.0.0.1:57301`。
3. **关闭这个窗口 = 停止工作台**（后端是它的子进程，会一起退出）。

快捷方式由 `scripts/make-launcher.ps1` 自动建（同时建一个英文名 `StarNest.lnk` 备用）。

## 2. 它做了什么（这是「验收改动」的关键）

```
定位仓库根（exe 所在目录 → 逐级向上 → STARNEST_HOME → C:\DSH_prj\starnest）
找 Node（STARNEST_NODE → 同目录 node.exe → PATH → Program Files\nodejs → DSH 运行时）
│
├─ 端口 57301 上已有星巢？
│    ├─ 后端代码没变 → 直接开浏览器（不重启，保住正在跑的任务）
│    ├─ src\server / src\shared 有文件比后端启动时间新 → 杀掉旧后端 → 用最新源码重启
│    └─ 前端 src\web 有改动 → 先 vite build（约 3 秒），再开浏览器（刷新即可见新界面）
└─ 没有实例 → 按需构建前端 → 起后端 → 开浏览器
```

所以：**我改完代码，你双击一下就一定跑在最新代码上**（后端自动重启、前端自动重建）。

## 3. 参数

| 参数 | 作用 |
| --- | --- |
| `--no-open` | 不自动开浏览器（脚本/自动化用） |
| `--keep` | 即使后端代码变了也不重启，只开浏览器 |
| 环境变量 `STARNEST_PORT` | 换端口（如 `57302`），此时不自动开浏览器 |
| 环境变量 `STARNEST_HOME` | 指定仓库根（把 exe 拷到别处时用） |
| 环境变量 `STARNEST_NODE` | 指定 node.exe |

## 4. 重新编译（改过启动器源码后）

```powershell
powershell -ExecutionPolicy Bypass -File scripts\make-launcher.ps1
```

> ⚠️ 先关掉正在运行的启动器窗口，否则 exe 被占用会编译失败（`CS0016: 无法写入输出文件`）。

## 5. 和 `start.cmd` / Electron 桌面版的关系

| 方式 | 适合 | 说明 |
| --- | --- | --- |
| **本启动器 exe** | 日常验收改动 | 永远跑仓库最新源码，自动重建/重启 |
| `start.cmd` | 终端里启动 | 同样跑源码；`cmd.exe` 解析中文批处理会断行，所以该文件是纯 ASCII |
| `pnpm dev` | 改前端要看 HMR | 后端 57301 + Vite 5173 |
| Electron 桌面版（`pnpm desktop:dist`） | 要托盘/桌宠窗口/安装包 | 会把后端打成单文件快照，**改动后必须重新打包**，不适合快速验收 |

## 6. 已知行为

- 启动器窗口关掉后，如果 57301 仍被占用，说明有**旧后端没被带走**（例如你手动 `node ...index.ts` 起过），到任务管理器结束 `node.exe` 即可。
- 首次运行若 `node_modules` 缺失，会直接报错退出（先跑一次 `pnpm install`）。
- 中文路径兼容：exe 名用英文 `StarNest-launcher.exe`，避免个别工具对中文路径的处理问题；桌面快捷方式用中文名。
