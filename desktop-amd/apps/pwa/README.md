# apps/mobile · 移动端适配说明

> 状态：**PWA 可用**（可添加到主屏幕、离线打开）；原生壳（Capacitor/Tauri）尚未接入。
> 最后更新：2026-11-29

## 1. 它是什么

`apps/mobile` 不是一个独立的 App 代码库，而是**同一套 `src/web` 核心的移动端构建入口**：

| 它做的事 | 实现 |
| --- | --- |
| 换构建入口 | `vite.config.ts` 根目录仍指 `src/web`，只是 `base: './'`、产物落 `dist/mobile` |
| PWA 能力 | `public/manifest.webmanifest`（standalone、图标、快捷方式）+ 构建时注入的苹果/安卓 meta |
| 窄屏适配 | `public/mobile.css`：侧边栏→底部标签栏、卡片全宽、触控目标 ≥40px、输入框 16px（防 iOS 聚焦缩放）、隐藏桌宠窗口 |
| 独立调试端口 | `pnpm dev:mobile` → `http://127.0.0.1:5174`（API 仍代理到 57301） |

## 2. 构建与试跑

```powershell
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'

# 构建（产物 dist/mobile）
& $node node_modules/vite/bin/vite.js build --config apps/mobile/vite.config.ts

# 本地调试（手机和电脑同一局域网时，改成 0.0.0.0 访问）
& $node node_modules/vite/bin/vite.js --config apps/mobile/vite.config.ts
```

**手机上打开**：`dist/mobile` 需要 https 或 localhost 才能用麦克风/自动播放。
最简单：在电脑上起后端（`pnpm start`）+ 把 `dist/mobile` 放到任意静态托管；
或后续用 Capacitor 打包成 APK，直接在本机跑 `http://localhost`。

## 3. 局限（如实标注）

1. **没有原生能力**：无推送通知、无后台任务、无直接文件系统访问（浏览器沙箱）。
2. **依赖桌面后端**：本地模型、ComfyUI、Blender 都在桌面主机上；手机端只是"遥控器 + 界面"。
   要把 AI 跑在手机上需另接厂商 API 或端侧小模型（未来目标）。
3. **桌宠/小屋壁纸不显示**：需要无边框透明悬浮窗，移动系统不允许，已用 CSS 隐藏。
4. **语音受浏览器自动播放策略限制**：首次需用户点一下页面。

## 4. 接原生壳的路线（下一步）

```powershell
# Capacitor（推荐，Android + iOS 一套代码）
& $node $pnpm add -D @capacitor/cli
npx cap init 星巢 com.starnest.mobile --web-dir=dist/mobile
npx cap add android
# 之后：pnpm build:mobile && npx cap sync android && npx cap open android
```

需要改动的地方：
- `capacitor.config.ts` 里 `server.androidScheme = 'https'`、`webDir = 'dist/mobile'`；
- 把 `src/web/lib/api.ts` 的请求前缀改成可配置（手机端要指向桌面主机 IP，如 `http://192.168.x.x:57301`）；
- 语音/相机等权限声明加进 `AndroidManifest.xml`。

## 5. 与桌面端的关系

```
        ┌──────────── src/ 共享核心 ────────────┐
        │  shared(类型) + server(Fastify) + web(React)  │
        └───────┬───────────────────────┬────────┘
                │                       │
        apps/desktop（Electron 壳）   apps/mobile（PWA/原生壳）
        多了：窗口/托盘/桌宠/引擎       多了：manifest/窄屏样式/触控优化
```

改业务逻辑只改 `src/`；改"哪一端长什么样/能做什么"才动 `apps/`。
