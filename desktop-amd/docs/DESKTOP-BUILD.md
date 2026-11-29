# 桌面完整版（Electron）构建与使用

> 目标：**双击就能用的完整桌面程序**（主窗口 + 托盘 + 透明桌宠 + 小屋壁纸窗口），自带运行时，
> 不依赖仓库/Node/pnpm，可拷到任何 Windows 机器。产物在 `dist-desktop\`（已 gitignore）。

## 1. 产物

| 文件 | 体积 | 说明 |
| --- | --- | --- |
| `dist-desktop\win-unpacked\StarNest.exe` | 200MB（目录共 469MB） | **免安装目录版**，启动最快；整个 `win-unpacked` 文件夹可整体拷走 |
| `dist-desktop\StarNest-Portable-0.2.0.exe` | 195MB | **单文件便携版**，双击即用（每次启动自解压到 %TEMP%，比目录版慢几秒） |
| `dist-desktop\StarNest-Setup-0.2.0.exe` | 约 210MB | NSIS 安装包（`-Setup` 参数才出），写注册表 + 开始菜单/桌面快捷方式 |

数据目录（与源码仓库**完全分开**）：`%APPDATA%\StarNest\`
- `data\starnest.db` 会话/设置；`data\media` 生成物；`logs\main.log`、`logs\server.log`

> ⚠️ 这正符合「N 卡笔记本 / A 卡台式各自的仓库互不影响」：**程序自带代码快照，数据写自己的 APPDATA**，
> 不和任何仓库或另一台机器的数据混在一起。代价是：改了代码要重新打包（见 §3，约 1–2 分钟）。

## 2. 一键构建

```powershell
# 目录版 + 便携版（默认）
powershell -ExecutionPolicy Bypass -File scripts\package-desktop.ps1

# 只要目录版（最快，改完代码用它验收）
powershell -ExecutionPolicy Bypass -File scripts\package-desktop.ps1 -DirOnly

# 再加 NSIS 安装包
powershell -ExecutionPolicy Bypass -File scripts\package-desktop.ps1 -Setup
```

脚本做的事：`scripts/build-desktop.mjs`（esbuild 把后端打成 `dist/server/server.mjs` + 生成图标）
→ `electron-builder`（`--dir` / `portable` / `nsis`）。

## 3. 这台笔记本上的三个坑（已解决，换机照抄）

### 3.1 electron 二进制下不下来（TLS 证书链）

`pnpm install` 时 electron 的 postinstall 会报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`（本机有 TLS 中间人/证书链问题）。
手动装：

```powershell
$v = (Get-Content node_modules\electron\package.json | ConvertFrom-Json).version
curl.exe -L -o $env:TEMP\electron.zip "https://npmmirror.com/mirrors/electron/$v/electron-v$v-win32-x64.zip"
Remove-Item node_modules\electron\dist -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive $env:TEMP\electron.zip -DestinationPath node_modules\electron\dist
'electron.exe' | Out-File node_modules\electron\path.txt -Encoding ascii -NoNewline
```

### 3.2 electron-builder 自己也走 TLS

打包时必须带系统证书：

```powershell
$env:NODE_OPTIONS='--use-system-ca'
$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'
```
（`scripts\package-desktop.ps1` 已内置；首次打包会下 7zip/nsis/nsis-resources，约 50MB。）

### 3.3 从 DSH 终端启动打包后的 exe 会“秒退”

DSH 环境里有 `ELECTRON_RUN_AS_NODE=1`，Electron 会退化成纯 Node，直接退出且不打日志。
测试/启动前先 `Remove-Item Env:ELECTRON_RUN_AS_NODE`。**资源管理器双击不受影响。**

## 4. 让完整版用上这台机器的模型与语音（免重复下载 7GB）

完整版数据在 `%APPDATA%\StarNest\data`，默认找不到仓库里的 `data\tts-venv`（4.4GB）和 IndexTTS 权重（7GB）。
用目录联接（junction）复用，并把 ComfyUI 目录写进它的数据库：

```powershell
$data = "$env:APPDATA\StarNest\data"
cmd /c mklink /J "$data\tts-venv"   "C:\DSH_prj\starnest\data\tts-venv"
cmd /c mklink /J "$data\tts-engine" "C:\DSH_prj\starnest\data\tts-engine"
```

然后在完整版里「设置 → 本地引擎」填 ComfyUI 目录 `C:\ComfyUI`（或直接写 `engine.config`），
「部署与预算」设 12GB。已验证结果：

- 硬件：`RTX 5080 Laptop 15.9GB`（`vramSource=nvidia-smi`）、预算 12GB
- 模型根目录：`C:\ComfyUI\models`（Animagine XL 3.1 等 9/14 项已装）
- 语音：`engine=indextts`，Kokoro + IndexTTS-2 均可用
- 图像：ComfyUI `online=true`，设备 `cuda:0 RTX 5080 Laptop GPU`

> 想彻底独立（不共享仓库里的 venv）：删掉 junction，在该机器上跑一次
> `scripts\setup-tts.ps1`（会新建 `%APPDATA%\StarNest\data\tts-venv`，重新下 torch ≈2.8GB）。

## 5. 静默自检（CI / 快速验证）

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$env:STARNEST_HIDDEN='1'; $env:STARNEST_HIDDEN_MS='15000'
dist-desktop\win-unpacked\StarNest.exe
Get-Content "$env:APPDATA\StarNest\logs\main.log" -Tail 6
```

期望：`后端就绪 http://127.0.0.1:<随机端口>` → `桌宠窗口已就绪` → `静默测试结束，退出`。

## 6. 三种形态怎么选

| 场景 | 用哪个 |
| --- | --- |
| 日常用（要托盘/桌宠/壁纸） | **完整版** `win-unpacked\StarNest.exe` 或便携 exe |
| 拷到另一台机器 / 发给别人 | 便携版单文件 exe |
| 改代码后马上看效果（我来改，你看） | `StarNest-launcher.exe`（开发版启动器，自动重建前端 + 重启后端） |
