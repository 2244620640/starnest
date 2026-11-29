# 虚拟形象（皮套）模块

> 最后更新：2026-11-29 ｜ 状态：**舞台 + 透明播送 + 口型驱动已可用；等到真实 VRM 模型验收**
> 相关：`src/web/pages/Avatar.tsx`、`src/web/styles/avatar.css`、`src/server/routes/avatar.ts`、`src/web/lib/tts.ts`（音量包络）、`apps/desktop/main.cjs`（虚拟形象窗口）

## 1. 目标

给 AI 陪伴助手一个「身体」，能用于直播：**加载 VRM/GLB → 透明背景 → 语音驱动口型 → OBS 窗口捕获**。

## 2. 技术选型（结论）

| 方案 | 许可 | 结论 |
| --- | --- | --- |
| **VRM（3D）** | VRM 公共许可 + three.js MIT | ✅ **当前采用**。VRM 本质是 GLB，用 three 的 `GLTFLoader` 直接加载，**不新增依赖** |
| Live2D | **Cubism SDK 有单独商业条款** | ⏸ 暂不接入，先确认授权（API 的 `/api/avatar/status` 里也如实返回这个原因） |

## 3. 已实现

| 能力 | 实现 |
| --- | --- |
| 模型管理 | `GET /api/avatar/status`、`POST /api/avatar/upload`（multipart，≤200MB，仅 .vrm/.glb/.gltf）、`GET /api/avatar/file/:name`、`DELETE /api/avatar/:name` |
| 模型目录 | `data/avatars/`（**不进仓库**：第三方皮套通常有授权限制） |
| 舞台页 | `#/avatar`：three 场景 + 半球光/主光/轮廓光 + 自动适配模型高度到约 1.75m 并落地 |
| 透明播送 | 渲染器 `alpha:true` + `setClearColor(0,0)`；`?transparent=1` 时隐藏侧栏卡片、页面背景全透明（实测 `body` 背景 `rgba(0,0,0,0)`） |
| 桌面壳窗口 | 托盘 →「虚拟形象窗口（OBS 可捕获）」：无边框透明置顶、可缩放（记住位置/尺寸）、`title=StarNest 虚拟形象`；IPC `avatar:open` / `avatar:close` |
| 口型驱动 | `lib/tts.ts` 新增 `getTtsLevel()`（AnalyserNode 取实时 RMS）与 `isTtsSpeaking()`；按 `vrc.v_aa / aa / A / mouth_open` 模糊匹配 morph target，说话时嘴动、静音闭合 |
| 眨眼/呼吸 | 每约 4.3s 眨一次（0.3s 时长，正弦）；待机时整体呼吸起伏 + 轻微摆动 |
| 占位 | 没有模型时显示人形剪影（胶囊+球），提示「舞台在正常渲染」 |

## 4. 实测（headless Edge + SwiftShader 软件渲染，本机无皮套模型）

| 检查 | 结果 |
| --- | --- |
| 页面渲染 | ✅ canvas `476×715`、**WebGL ok**、**41 FPS** |
| 文案/交互 | ✅ 标题「虚拟形象」、空态提示、口型卡片、Live2D 许可说明、导入按钮 全部存在 |
| 透明模式 `?transparent=1` | ✅ `transparentClass=true`、侧栏 `display:none`、`body` 背景 `rgba(0, 0, 0, 0)` |
| 模型 API | ✅ status 空列表 + 指引；非法类型上传 `400`；上传假 `.vrm` 后列表出现、`GET /file` 返回 `200 model/gltf-binary`、删除后归零 |
| 头显信息 | ✅ 顶部显示「待机 / 41 FPS」 |
| 无 GPU 环境 | ✅ 已加友好提示：「无法创建 WebGL 上下文…请在桌面壳或本机浏览器打开」 |

截图：`progress/pages/avatar-stage.png`

## 5. 还没验证的（需要真实素材/环境）

1. **真实 VRM 模型的加载与口型**：本机没有皮套文件，morph target 匹配逻辑只做了代码级验证（`vrc.v_aa` 等命名）。
   拿到一个 VRM 后要确认：模型朝向、单位、口型目标名、眨眼目标名是否匹配。
2. **桌面透明窗口的实际播送效果**：窗口代码已加（托盘项/IPC），但「OBS 能否捕获透明背景」需在真实桌面上验证。
3. **Live2D**：等 Cubism 授权确认。

## 6. 怎么用（拿到模型后）

1. 把 `.vrm` 放进 `G:\GPT_prj\ai\data\avatars\`（或在页面点「导入模型」）
2. 打开 `#/avatar` → 左侧应出现模型；右侧「口型与动画」会显示识别到的口型/眨眼目标名
3. 桌面壳托盘 →「虚拟形象窗口（OBS 可捕获）」→ 调整窗口大小
4. OBS → 来源 → 窗口捕获 → 选「StarNest 虚拟形象」
5. 在对话/桌宠里触发朗读（TTS）→ 皮套嘴型应随音量开合

## 7. 下一步

1. 拿一个真实 VRM 做端到端（含口型/眨眼目标名适配、朝向修正）
2. 加「表情切换」（VRM expression：happy/angry/sad/relaxed）+ 与宿舍住客情绪联动
3. 加「动作切换」（VRMA 动画或简单骨骼摆动）
4. Live2D 待许可确认后接入（作为可选的第二渲染后端，抽象一层 `AvatarRenderer` 接口）

## 8. 情绪联动（Mood → 表情）

新增 `src/server/services/mood.ts`：**纯规则**推断当前情绪，带中文理由，可被用户手动覆盖。

| 情绪 | 触发规则（按优先级） | 表情候选（模糊匹配 morph） | 权重 |
| --- | --- | --- | --- |
| 期待 anticipating | 未来 7 天内的重要日期/约定 | `Fcl_ALL_Fun / Fcl_ALL_Joy / fun / excited` | 0.75 |
| 困倦 sleepy | 当前 0–6 点且无日程 | `Fcl_ALL_Sorrow / Fcl_ALL_Neutral / sleepy` | 0.45 |
| 在意 concerned | 24 小时内有过「被纠正」记忆 | `Fcl_ALL_Sorrow / Fcl_ALL_Angry / worried` | 0.6 |
| 开心 happy | 有偏好类记忆 | `Fcl_ALL_Joy / joy / happy / smile` | 0.85 |
| 平静 calm | 以上都不满足 | `Fcl_ALL_Neutral / neutral / relaxed` | 0.35 |

- API：`GET /api/avatar/mood?roommateId=`（返回 mood/label/reason/expressionHints/weight/evidence/options）、`PUT /api/avatar/mood {mood|null}`（手动覆盖，`null` 恢复自动）
- **一致性**：记忆新增/遗忘/恢复会**立即失效**情绪缓存（原先有 30s 缓存导致"加了日程表情还不变"）；情绪本身缓存 30s 防止每帧查库
- Avatar 页：情绪徽标（按情绪配色）+ 下拉（自动/开心/平静/期待/在意/困倦）+ 「因为：…」「依据：…」「表情目标候选：…」；
  动画循环里表情权重**说话时减半**（`weight × 0.45`），避免"边说话边咧嘴"
- 实测：
  - 无记忆 → `平静`（理由：没什么特别的事，安安静静陪着）
  - 写入「4 天后交毕业设计终稿」→ **立刻** `期待`（理由：还有 4 天，所以有点上心）
  - 下拉切「困倦」→ `困倦`（手动指定），切回「自动」→ `平静`
  - 非法情绪 `angry` → `400 未知情绪：angry（可选：happy / calm / anticipating / concerned / sleepy 或 null）`

## 9. 开源皮套商城（只收开源许可 + 一条龙部署）

**用户要求**：只做**开源**皮套商城，只用开源许可的皮套网站资源。为此做了**许可白名单**（不是靠自觉）：

- 后端 `services/avatarMarket.ts` 的 `OPEN_LICENSES = cc0 / cc-by / cc-by-sa / mit / bsd / apache / gpl / lgpl / agpl`；
- 清单里任何 `licenseType` 不在白名单的条目会被**直接过滤**并记一条中文警告（UI 显示「已过滤 N 条非开源/异常项」）。

### 收录的来源（10 个，全部开源许可）

| 来源 | 许可 | 类型 | 说明 |
| --- | --- | --- | --- |
| Quaternius | CC0 | GLB | 低多边形角色 + 动画，可直接商用 |
| Kenney | CC0 | GLB | 方块风角色（Mini Characters 等） |
| MakeHuman | AGPL（软件）/ 产物 CC0 | GLB | 开源人形建模，导出模型可商用 |
| MB-Lab | AGPL（插件）/ 角色 CC0 | GLB | Blender 二次元人形插件 |
| BlenderKit（CC0 筛选） | CC0 | GLB | **必须把许可筛选设为 CC0** |
| Poly Haven | CC0 | GLB | 场景/道具（给皮套做舞台） |
| Khronos glTF Sample Assets | CC0 / CC-BY | GLB | glTF 官方示例库 |
| three.js examples | MIT（代码）/ 模型逐个看 | GLB | 带骨骼动画的测试模型 |
| Inochi2D | BSD-2 | 2D | 开源 2D 皮套（Live2D 的开源替代，渲染待接入） |
| VRM 开源工具链（vrm.dev + Blender VRM Add-on + three-vrm） | MIT | VRM | 把任意开源角色转成 VRM（加口型/眨眼/表情） |

> **明确移除**（非开源/需单独授权）：BOOTH、nizima、VRoid Hub、Vket、niconi solid、CGTrader、Free3D、Ready Player Me、Live2D 官方示例、VRoid Studio（免费但不开源）。
> 想加回来？改 `assets/catalog/avatar-sources.json` 即可，但**只要 `licenseType` 不是开源许可就会被后端过滤**。

### 一条龙（商城 → 部署 → 直播）

```
商城（看清许可，CC-BY 要署名）
  → 打开官方页面下载（不代下载、不镜像）
  → 页面「导入模型」（或直接丢进 data/avatars/）
  → 「自检」：VRM 版本 / 骨骼数 / 口型+眨眼+表情目标名 / 身高包围盒 / 可疑项
  → 「设为默认」（写 kv avatar.default，下次自动加载）
  → 托盘「虚拟形象窗口（OBS 可捕获）」→ OBS 窗口捕获 → 开播
```

### API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/avatar/market?query=&kind=&license=` | 开源来源目录（含 `openLicenses`、`labels`、`warnings`、`path`） |
| POST | `/api/avatar/market/refresh` | 编辑 JSON 后强制重载 |
| GET/PUT | `/api/avatar/default` | 读/设默认皮套（不存在返回 `missing`） |
| GET | `/api/avatar/inspect/:name` | 自检已导入模型 |
| POST | `/api/avatar/inspect {file}` | 自检 data 目录内任意模型（防穿越） |

### 实测（2026-11-29）

- API：`total=10`，许可集合 `cc0/agpl/cc-by/mit/bsd`；按许可筛选 `cc0:4, cc-by:1, mit:2, agpl:2, bsd:1`；搜「blender」命中 4 条；
  全部条目 `licenseType ∈ openLicenses`；全部为 https 官方链接；`BOOTH/nizima/VRoid Hub/Vket/CGTrader/Free3D/VRoid Studio` 均不在列表中
- 自检器（Blender 生成的带 morph GLB）：正确识别 `aa`（口型）/`vrc.v_blink`（眨眼）/`Fcl_ALL_Joy`（表情）、身高 1m，并提示「不是 VRM」
- UI（headless）：标题「开源皮套商城」、许可提示、10 张卡片、许可筛选、10 个官方链接、一条龙说明全部存在；截图 `progress/pages/avatar-market-oss.png`
- 门禁：`tsc` 0、`vite build` 通过、`verify-all` **9/9 exit 0**

## 10. 内置示例皮套（CC0）+ 一键部署

商城里的开源模型要去官方页面下载，用户第一次打开工作台时舞台是空的。所以补了一个**自带 CC0 示例皮套**：

- 生成脚本：`scripts/make-demo-avatar.mjs`（Blender 程序化生成，**不是**抓别人的模型）
- 产物：`assets/avatars/demo-avatar.glb`（277KB，身高 1.377m，5 个网格，带 `aa` / `vrc.v_blink` / `Fcl_ALL_Joy` 三个 morph）
- 许可：`assets/avatars/LICENSE.txt` — **CC0 1.0**（可自由使用/修改/商用，无需署名）
- 一键部署：`GET /api/avatar/builtin`（列表+是否已导入）、`POST /api/avatar/builtin/import {name}`（复制到 `data/avatars`）、
  `GET /api/avatar/builtin/file/:name`（未导入也能预览）；页面「模型」卡片里点「一键导入」即可
- 打包：`assets/avatars → resources/assets/avatars`（绿色版自带，无需联网）

### 本轮修掉的两个真 bug（都是联调暴露）

1. **默认皮套不自动加载**：默认模型可能在 `/api/avatar/status` 返回前就被选中，`loadModel` 找不到模型后**不会重试**
   → 自动加载 effect 依赖加上 `status`，并在 `status.models` 里确认存在才调用。
2. **three 未就绪竞态**：three 是异步 `import('three')` 初始化，若模型加载先执行，`loadModel` 里 `!state.THREE` 直接 return 且永不重试
   → 增加 `threeReady` 状态，就绪后重新触发加载。

### 实测（headless Edge + SwiftShader）

- 一键导入 → `data/avatars/demo-avatar.glb`；自检：口型 `aa`、眨眼 `vrc.v_blink`、表情 `Fcl_ALL_Joy`、身高 1.377m
- 页面（通过 `window.__starnestAvatar` 调试钩子读取）：
  `{loaded:true, name:"demo-avatar.glb", meshes:5, morphTargets:15, mouth:"aa", blink:"vrc.v_blink"}`
  页面上「口型目标：aa ｜ 眨眼目标：vrc.v_blink ｜ morph 总数：15」，无加载错误
- 设为默认写入 `kv['avatar.default']`，下次打开自动加载
- 截图：`progress/pages/avatar-demo-model.png`

## 11. B 站开源皮套索引（发现渠道，不是仓库）

B 站是国内找皮套/教程最集中的地方，但**不能抓取**（ToS 禁止 + 视频里分享的模型授权各不相同）。
所以做成「索引 + 搜索入口」，把"找"和"用"分开：

| 能力 | 做法 |
| --- | --- |
| 搜索入口（8 个） | 服务端用 `encodeURIComponent` 拼 `https://search.bilibili.com/all?keyword=…&order=totalrank`，前端是普通链接，**你自己的浏览器**打开 |
| 开源项目索引（5 个） | 只收**明确开源**的项目：Open-LLM-VTuber(MIT)、AI-Vtuber(MIT)、BongoCat(MIT)、Inochi2D(BSD-2)、Blender→VRM 教程（插件 MIT）；带 B 站搜索链接 + GitHub 仓库链接 |
| 许可校验 | 项目 `licenseType` 同样过 **开源白名单**，非开源的不显示 |
| 明确告知 | 卡片上写清「不抓取 B 站内容 · 不代下载」，并提示「视频里分享的模型请在简介/评论区核对授权」 |

API：`GET /api/avatar/market` 响应里新增 `bilibili: { notice, searches[{label,keyword,url}], projects[{name,url,github,licenseType,license,note}] }`；
`POST /api/avatar/market/bilibili-search {keyword}` → 生成搜索链接（只拼 URL，不发请求；空值 400，>60 字 400）。

实测：
- API：搜索入口 8、项目 5；URL 编码往返一致（`开源皮套` → `%E5%BC%80%E6%BA%90%E7%9A%AE%E5%A5%97` → 解码回原文）；
  生成接口返回 `200` 且含 `keyword=%E5%BC%80%E6%BA%90%E7%9A%AE%E5%A5%97%20%E6%B5%8B%E8%AF%95`；空关键字 `400`；全部链接均为 `https://search.bilibili.com/`
- UI（CDP）：B 站卡片存在、8 个搜索 chip（href 全部指向 bilibili 搜索）、5 个项目、4 个 GitHub 链接、「不抓取」提示存在
- 截图：`progress/pages/avatar-bilibili-index.png`；门禁 `verify-all` **9/9 exit 0**

## 12. AI 图生皮套工作流目录 + 多方案实测对比

### 12.1 AI 工作流目录（`assets/catalog/avatar-workflows.json`，7 条）

| 工作流 | 类型 | 显存 | 许可 | 状态 |
| --- | --- | --- | --- | --- |
| Charakuru（单张立绘 → VRM） | 图→VRM | 低（编排 + agent） | 开源（见仓库） | 待安装 |
| CharacterGen（单图→3D 角色，含 VRM 渲染脚本） | 图→VRM | 12–16GB | 开源（SIGGRAPH'24） | 待安装 |
| TripoSR（单图→网格，MIT） | 图→网格 | 6–8GB | MIT | 待安装 |
| SF3D / Stable Fast 3D（0.3s 出网格） | 图→网格 | ~8GB | Stability 社区许可 | 待安装 |
| InstantMesh | 图→网格 | 12–16GB | Apache-2.0 | 待安装 |
| Hunyuan3D-2（腾讯，带贴图） | 图→网格 | 5–16GB | 混元社区许可（**禁 EU/UK/韩**） | 待安装 |
| 本地程序化生成（星巢自带） | 程序化 | 0（CPU） | CC0 | **就绪** |

- API：`GET /api/avatar/market` 响应新增 `workflows` + `workflowNotice`
- UI：「AI 图生皮套工作流（需要安装依赖/权重）」卡片，含显存/许可/前置条件/安装步骤/官方链接
- **为什么不直接跑 AI 工作流**：本机到 `github.com` / `raw.githubusercontent.com` / `huggingface` 直连实测不可达（000），
  权重（1GB–十几GB）和内网节点装不上；这些条目是「可安装清单」，不是假装已集成。

### 12.2 本机可跑的多方案对比（4 套，全部实测通过）

脚本：`scripts/make-avatar-variants.mjs`（Blender 程序化生成 + EEVEE 预览渲染，全部离线）
产数：`assets/avatars/variants/{A,B,C,D}.glb` + `.png` + `variants.json`（指标）

| 方案 | 风格 | 体积 | 顶点/面 | 生成 | 渲染 | 应用内加载 | 口型/眨眼/表情 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A-q-round | Q 版大头短身·粉发 | 434KB | 4438 / 4522 | 190ms | 1701ms | 273ms | aa / vrc.v_blink / Fcl_ALL_Joy |
| B-fresh-boy | 清爽少年·蓝灰短发 | 376KB | 3786 / 3834 | 171ms | 1799ms | 272ms | 同上 |
| C-tall-girl | 高挑少女·紫发长发型 | 387KB | 3922 / 3968 | 179ms | 1700ms | 263ms | 同上 |
| D-mecha | 机械助手·青色光带 | 417KB | 4234 / 4282 | 190ms | 1697ms | 254ms | 同上 |

- 四套均：`inspect` 通过（身高 1.23 / 1.43 / 1.57 / 1.46m，morph 3 个）、导入成功、页面内 `window.__starnestAvatar.loaded=true`（meshes=5, morph=15）
- 应用内加载 254–273ms（含 three 初始化后的模型解析）
- 截图：`progress/pages/avatar-variants.png`、`progress/pages/avatar-workflows.png`；指标文件 `assets/avatars/variants/variants.json`

> **平台差异**：本仓库是**台式机**仓库（A 卡走 `onnxruntime-directml`）。
> 笔记本（RTX 5080）的 cu128 + TensorRT 专属说明见 **`platforms/laptop/README.md`**，两个平台目录互不影响。

## 13. 2D 实时皮套：EasyVtuber / THA4（目标机 RTX 5080 笔记本）

> 平台差异：台式机（本仓库）走 DirectML；笔记本（RTX 5080 / Blackwell）走 CUDA 12.8 + TensorRT 10.x，详见 `platforms/laptop/README.md`。

### 13.1 它是什么

| 组件 | 作用 | 许可 |
| --- | --- | --- |
| [EasyVtuber](https://github.com/yuyuyzl/EasyVtuber)（整合包） | 启动器 + 面捕（iFacialMocap/MediaPipe/鼠标）+ Spout2 透明输出 + OBS 方案 | 见仓库 LICENSE |
| [ezvtuber-rt](https://github.com/zpeng11/ezvtuber-rt) | THA3/THA4、RIFE 插帧、waifu2x/Real-ESRGAN 的 **ONNX 静态化推理内核** | MIT |
| [THA4](https://github.com/pkhungurn/talking-head-anime-4-demo) | 单图 → 可动 2D 皮套的研究原版（需训练 student 模型） | 见仓库/LICENSE |
| ONNX 模型包 | `ezvtuber-rt` release `0.0.1 / 20241220.zip`（**1.53GB**） | 随仓库 |

链路：`一张 512×512 RGBA 立绘 → (预置/训练的 student ONNX) + 45 维表情姿态 → RGBA 帧 → Spout2/OBS`。
面捕来源可以是 iPhone 结构光、摄像头（MediaPipe）、鼠标，也可以**由星巢的 TTS 音量包络生成姿态**（我们已有口型驱动）。

### 13.2 安装（RTX 5080 笔记本）

```powershell
# 1) 驱动 + CUDA 12.8 运行时（Blackwell 必须 cu128；装 CUDA Toolkit 12.8 或至少带 cu128 的 torch/TRT 运行时）
# 2) TensorRT 10.x（支持 Blackwell）
# 3) Python 3.10 + 依赖（按 ezvtuber-rt INSTALL.md；N 卡装 onnxruntime-gpu，不要装 directml）
pip install onnxruntime-gpu
# 4) 下载模型包 20241220.zip（1.53GB）解压到 data/
# 5) 跑 EasyVtuber 整合包的 01A.启动器.bat，选择 TensorRT 推理 + Spout2 输出
# 6) OBS 添加「Spout2 捕获」源，合成模式选预乘 Alpha
```

> 本机（A 卡）验证用 `onnxruntime-directml`（已装通，`DmlExecutionProvider` 可用）；同一套 ONNX 模型在 5080 上换 TensorRT 后端即可，**不需要重新训练**。

### 13.3 星巢这边的接入计划（未完成，标清楚）

1. 后端新增 `services/avatar2d/`：启动/管理 THA ONNX 推理子进程（Python），暴露 `POST /api/avatar2d/pose`（45 维姿态）与 `GET /api/avatar2d/frame`（RGBA PNG）或 MJPEG 流；
2. `lib/tts.ts` 的音量包络 → 姿态向量（嘴型维度）→ 推给推理进程，实现**星巢 TTS 驱动 2D 皮套**；
3. 前端新页面或桌面窗口里用 `<img>`/canvas 播放帧流（透明背景），OBS 直接窗口捕获（与 VRM 皮套共用窗口方案）；
4. 模型包/整合包**不入库**（1.53GB + 第三方素材），只入库启动脚本与目录说明。

### 13.4 本轮进度

- ✅ 通过 `gh-proxy.com` 打通 GitHub 下载（直连 000 不可达）：EasyVtuber 33MB / ezvtuber-rt 1.05MB / THA4 5.77MB 仓库已落地 `.tmp/vtubers/`
- ✅ ONNX 模型包 `20241220.zip`（1.53GB）下载中（~40%）
- ✅ 开发机 venv `data/vtuber-venv`：`onnxruntime-directml 1.24.4`（`DmlExecutionProvider` 可用）+ `opencv 5.1.0` + `pyanime4k`
- ⏳ 待下载完成：解压 → 用 EasyVtuber 自带 `lambda_00.png`（CC BY-NC 4.0，仅本地测试）跑 THA3 ONNX 推理出帧，验证「立绘 → 可动皮套」
- 目标机（5080）上换成 TensorRT 后端，性能会显著高于本机 DirectML

> 素材许可提醒：`lambda_00.png` 为 **CC BY-NC 4.0**（禁商用、需署名），只用于本地功能测试，不会进仓库。

### 13.5 实测结果（开发机 A 卡 DirectML，2026-11-29）

> ⚠ 必须先纠正一个错误：我第一次用「自己程序化生成的 3D 渲染图」当输入，输出完全不可用 ——
> **THA3/THA4 要求的是 512×512 RGBA 的动漫立绘**（正脸、五官完整、带 alpha），不是 3D 渲染图。
> 换成官方动漫立绘/测试图后输出正常。这条写在这里，避免下次再犯。

环境：R9700（AMD）+ onnxruntime-directml 1.24.4（DmlExecutionProvider）+ opencv 5.1.0 + pyanime4k + onnx；
模型包 20241220.zip（1.53GB）解压到 .tmp/vtubers/ezrt-data/20241220（THA3 seperable fp16 六件套 + RIFE + SR + waifu2x）。

| 指标 | 数值 |
| --- | --- |
| CoreORT 初始化（6 个 ONNX） | 473–862ms |
| setImage（512×512 立绘） | 8ms |
| 单帧推理（DirectML / fp16 / THA3 分离式） | 7.25ms 平均（≈138 FPS 上限） |
| 真实姿态回放（ezvtuber-rt 自带 pose_20fps.json，5000 帧真实录制） | 240 帧跑完，输出 .tmp/tha3-real/replay.gif + key-*.png |

#### 13.5.1 THA3 姿态向量布局（45 维，来自源码 tha3_ort.py）

| 区段 | 维度 | 含义 |
| --- | --- | --- |
| [0:12] | 12 | 眉毛 / 眉眼 |
| [12:39] | 27 | 脸部表情（嘴、眼、脸颊） |
| [39:45] | 6 | 头部旋转（pitch/yaw/roll 相关） |

实测：把第 43 维（属旋转区）设为 1.0 会让画面显著变化（全图差 11.46、嘴部区域差 21.1）—— 这是头部转动，不是嘴。
脸部嘴型在 [12:39] 内（EasyVtuber 的 debug_input_client.py 用 mouth_eye_vector[14]，即全局 26 维），
但单维置 1 变化很小，说明 THA3 的嘴型需要多维度组合（上下唇/嘴角），做 TTS 驱动时要按 EasyVtuber 的 pose 生成代码构造。

#### 13.5.2 两轮对比（本地测试，素材不入库）

| 输入 | 结果 | 结论 |
| --- | --- | --- |
| lambda_00.png（EasyVtuber 示例，CC BY-NC 4.0）与 test/data/base.png | 输出正常，配合真实姿态回放得到可用的说话动画 | THA3 链路正常 |
| 我们自己的 assets/avatars/variants/A-q-round.png（3D 渲染） | 输出崩坏、不可用 | 输入格式不对，已从仓库删除这批产物 |

### 13.6 复跑命令

```powershell
# 1) 依赖（A 卡；N 卡把 directml 换成 onnxruntime-gpu）
& data\vtuber-venv\Scripts\python.exe -m pip install onnxruntime-directml onnx opencv-python-headless pyanime4k brotli numpy pillow

# 2) 指向 ezvtuber-rt 源码（或用 pip install .）
$env:STARNEST_EZRT = "G:\GPT_prj\ai\.tmp\vtubers\ezvtuber-rt\ezvtuber-rt-main"

# 3) 跑冒烟测试（--sweep 会扫描 45 维姿态，找出控制嘴型的维度）
& data\vtuber-venv\Scripts\python.exe scripts\tha3-onnx-test.py `
    --model "G:\GPT_prj\ai\.tmp\vtubers\ezrt-data\20241220" `
    --image "G:\GPT_prj\ai\assets\avatars\variants\A-q-round.png" `
    --out ".\tmp\tha3-out" --sweep
# 期望输出：SUCCESS → ...（以及 summary.json 里的 coreInitMs / neutralMs / topDims）
```

### 13.7 还没做的（下一步）

1. **星巢 ↔ 2D 皮套进程**：后端 `services/avatar2d` 管理 Python 子进程，暴露姿态/帧接口（MJPEG 或 WS），前端 `#/avatar` 增加「2D 皮套」模式；
2. **TTS 音量 → 姿态**：把 `lib/tts.ts` 的 RMS 映射到 THA3 的嘴型维度（按 EasyVtuber `pose.py` 的构造方式做多维组合，不是单一维度），实现星巢朗读时皮套说话；
3. **RTX 5080 实测**：在目标机装 cu128 + TensorRT 10.x，跑同样脚本对比帧率（预期 ≥ 本机的数倍）；
4. 模型包（1.53GB）和第三方素材**不入库**，只入库脚本/文档/目录。

## 14. 2D 皮套功能：上传立绘 → 会说话的形象（已接入星巢）

> 用户验收通过（2026-11-29）：THA3/THA4 的实际效果可用。本章是从「本地脚本验证」到「星巢内可用功能」的落地记录。

### 14.1 用户可见的完整流程

1. 打开「虚拟形象」页 → 「**2D 皮套（上传立绘 → 会说话的形象）**」卡片
2. 「选择图片」上传**动漫正脸立绘**（png/jpg/webp，≤10MB，建议 512×512 RGBA）
3. 点「加载为皮套」→ 卡片里出现皮套帧（`dataURL`），并显示 `x ms/帧`
4. 动作测试：「中立 / 眨眼 / 转头 / 张嘴滑块 / **TTS 驱动嘴型**」——TTS 驱动会按 `/api/tts` 的实时音量连续出帧（约 12fps）
5. 「生成校准图（12–38 维）」→ 27 张逐维姿态格子；**点选嘴张开最明显的一格**，就把该维存成 `avatar2d.mouthDim`
6. OBS 直接窗口捕获这个页面（透明背景 + 帧流）；或后续接桌面壳的虚拟形象窗口

### 14.2 后端实现

| 文件 | 作用 |
| --- | --- |
| `scripts/tha-sidecar.py` | Python sidecar：stdin/stdout JSONL，加载模型、setImage、按 45 维姿态出帧（PNG base64） |
| `src/server/services/avatar2d.ts` | 进程生命周期（启动/就绪等待/空闲 10 分钟自动退出）、JSONL 请求队列、帧耗时统计、缺环境时给中文原因 |
| `src/server/routes/avatar2d.ts` | `status / images / image/:name / upload / load / pose / preset / calibrate / mapping / stop` |
| `src/server/index.ts` | 注册路由 |

**模型与内核放哪**（都已移到 `data/`，免环境变量；`data/` 已 gitignore）：
- ONNX 模型：`data/tha-models/20241220`（2156MB，含 tha3/tha4/RIFE/SR/waifu2x）
- 推理内核：`data/tha-engine/ezvtuber-rt`（MIT）
- 上传的立绘：`data/avatars2d/`
- Python：`data/vtuber-venv`（onnxruntime-directml、onnx、opencv-python-headless、pyanime4k、brotli、numpy、pillow）

笔记本平台：把 `data/vtuber-venv` 的 `onnxruntime-directml` 换成 `onnxruntime-gpu`（cu128）+ TensorRT 10.x，sidecar 代码不用改（只调 `CoreORT`）；同一套 ONNX 无需重训。

### 14.3 实测（本机 A 卡 DirectML，2026-11-29）

| 检查 | 结果 |
| --- | --- |
| `GET /api/avatar2d/status` | `available=true`，python/模型/内核三项都 ✓ |
| `POST /api/avatar2d/load {name}` | 200，`alphaPercent=28.5`，引擎初始化 **515ms** |
| `POST /api/avatar2d/preset`（neutral/mouth/blink） | 200，**4–27ms/帧**，帧内容随姿态变化 |
| `GET /api/avatar2d/calibrate?start=12&end=39` | 200，**27 帧**逐维姿态 |
| `PUT /api/avatar2d/mapping` | 200，`{mouthDim:26, eyeDims:[12,13]}` |
| 页面（CDP） | 卡片存在、`引擎可用/已加载` 徽标、上传按钮、立绘下拉；点加载后出帧 173KB dataURL / 4ms；眨眼/转头帧变化；校准生成 27 格 |
| 截图 | `progress/pages/avatar-2d-panel.png` |

### 14.4 输入格式的三条硬要求（踩过坑）

1. **必须是动漫风正脸立绘**（THA3 是「动漫头动画」模型，喂 3D 渲染图/照片会崩）；
2. **建议 512×512 RGBA**（sidecar 会 resize，但原始比例/留白会影响效果）；
3. **背景透明或纯色**，五官完整、嘴部清晰（THA3 靠内部拆层，五官缺失会糊）。

### 14.5 下一步

1. 把帧流接进**桌面壳虚拟形象窗口**（透明置顶 + OBS 直接捕获），和 VRM 皮套共用一个窗口方案；
2. 让**桌宠/对话**的 TTS 朗读自动驱动 2D 皮套（现在面板里可手动开，下一步做成全局开关）；
3. RTX 5080 上跑 TensorRT 基准；对比 DirectML 的 4–27ms/帧；
4. 多套立绘快速切换（现在支持上传多张 + 下拉选择）。
