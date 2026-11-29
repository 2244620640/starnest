# 桌宠素材包（Pets）

星巢的桌宠有两种形态，会自动降级：

1. **代码绘制立绘（内置，零依赖）** —— `src/shared/characters.ts` 的 `chibiSvg()`，为 9 位宿舍住客生成 Q 版 SVG 立绘，带心情表情切换。
2. **精灵图动作包（外部素材，按需下载）** —— AI 角色动作包，WebP 精灵图按 12fps 播放，含待机/点击回应/工作/睡觉等动作。

## 一、素材来源与授权（**必读**）

| 项目 | 内容 |
| --- | --- |
| 素材仓库 | [hunmer/aboutme-pets](https://github.com/hunmer/aboutme-pets)（9 个角色包，1040 个动作） |
| 链接来源 | 用户采集目录 `用户采集的项目可用开源网址/角色桌宠动画.txt`（该文件已保留原样） |
| 基础立绘 | [lokicorvus/crosspet](https://github.com/lokicorvus/crosspet) |
| `pets/dsh`、`pets/dsh1` 动作 | [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)（代码 MIT，**素材另有非商用限制**） |
| 授权协议 | **CC BY-NC-SA 4.0**（署名 · 非商业性使用 · 相同方式共享） |
| 结论 | **禁止商用**；公开使用（发视频/表情包/开源 demo）必须署名 aboutme-pets 与 crosspet / dsh-pet；二创需以相同协议共享 |

因此本项目：

- `assets/pets/` 已加入 `.gitignore`，**不随代码仓库分发**，由使用者本机按需下载。
- 界面上始终展示授权徽章与来源链接（宿舍 → 桌宠素材面板、设置 → 授权与致谢）。
- 项目自身代码（MIT/私有）与素材授权相互独立；不要把下载后的素材再打包分发。

## 二、下载方式

```powershell
$node = '%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'

# 全部 9 个角色，每个角色最多 6 个动作（约 60–80MB）
& $node scripts/fetch-pets.mjs --actions=6

# 只要几个角色（gpt / claude / gemini / qwen / glm / kimi / grok / dsh / dsh1）
& $node scripts/fetch-pets.mjs --pets=gpt,claude,qwen --actions=8

# 想全量收藏（约 1.9GB，慎用）
& $node scripts/fetch-pets.mjs --all-actions

# 带动作音效（每个动作多 0.1–0.2MB）
& $node scripts/fetch-pets.mjs --pets=claude --actions=8 --audio

# 只看计划不下载 / 强制覆盖
& $node scripts/fetch-pets.mjs --dry-run
& $node scripts/fetch-pets.mjs --force
```

等价的 pnpm 命令：`pnpm pet:fetch`（或 `pnpm pet` = 6 个动作的默认档）。

也可以在工作台里点「下载素材」：`POST /api/pets/fetch` 会以子进程方式运行同一脚本，日志写到 `data/pets-fetch.log`，`GET /api/pets/status` 可查看进度。

下载是**幂等**的：已存在的文件会跳过；只下载部分角色时会与已有 `index.json` 合并，不会覆盖其它角色。

## 三、目录结构

```
assets/pets/
├─ index.json                     ← PetPacksResponse：后端 GET /api/pets 直接读它
├─ gpt/
│  ├─ gpt-avatar.webp
│  └─ spritesheet/
│     ├─ gpt-a00.webp             ← 待机（640×360 精灵图，8 列 × N 行，12fps）
│     ├─ gpt-a01.webp             ← 点击回应
│     └─ ...
└─ claude/ …
```

`index.json` 里每个动作记录：

```jsonc
{
  "id": "待机呼吸休闲",          // 原始动作 id
  "name": "待机呼吸休闲",
  "category": "待机",
  "webp": "/pet-assets/gpt/spritesheet/gpt-a00.webp",
  "frameWidth": 640, "frameHeight": 360,
  "columns": 8, "rows": 15,
  "frameCount": 120, "fps": 12
}
```

> 文件名被规范化为 ASCII（`<pack>-aNN.webp`），避免中文路径在 URL 编码上的坑；中文动作名保留在 `name` / `category` 里。

## 四、角色 ↔ 宿舍住客映射

| 素材包 | 住客 | 说明 |
| --- | --- | --- |
| `gpt` | 星野 | 万能执事 |
| `claude` | 云岚 | 疗愈师 |
| `gemini` | 双霜 | 多模态侦探 |
| `qwen` | 千问 | 资料室学姐 |
| `glm` | 灵犀 | 实验派 |
| `kimi` | 月见 | 文学少女 |
| `grok` | 豆豆 | 气氛组 |
| `dsh` | 深雪 | 推理担当 |
| `dsh1` | 小窝 | 本地派 |

映射写在 `scripts/fetch-pets.mjs` 的 `CHAR_MAP` 里，修改后重跑脚本即可；也可以在宿舍的「桌宠素材」面板里手动给住客换皮肤（存 `kv` / 住客 data）。

## 五、播放原理（`src/web/lib/pets.tsx`）

- `<SpritePlayer>` 用 `<canvas>` + `requestAnimationFrame`，按 `fps` 从拼贴大图里裁 `frameWidth×frameHeight` 的帧绘制，透明背景由 WebP 的 alpha 提供。
- `pickAction(pack, mood)` 按心情挑动作：`happy→开心/鼓掌`、`sleepy→睡觉/打哈欠`、`focus→写代码/看书`、默认 `待机`。没有匹配就回落到第一个动作。
- 没有素材包、加载失败、或用户没下载时，自动回落到 `chibiSvg()` 立绘，**功能不受影响**。

## 六、已知限制 / 下一步

1. **音效未播放**：动作音轨已可选下载，播放器暂不混音（浏览器自动播放策略限制）；下一步做「点击播放一次 + 首次交互后解锁」。
2. **动作按需加载**：默认只下 6 个动作，想全量可用 `--all-actions`；下一步做「加载本分类 / 加载本角色全部」的增量下载。
3. **桌面常驻**：当前是工作台内浮层 + 浏览器弹窗两种形态；真正的「置顶透明桌面窗口」需要 Electron/Tauri 壳（见 `docs/HANDOVER.md` 下一步第 5 条）。
4. **动作尺寸**：精灵图为 640×360，桌宠目录默认按宽度 132/180/240 三档缩放；超宽屏可自行调整 `petSize`。
5. **上游变动**：仓库可能新增角色/动作；`scripts/fetch-pets.mjs` 以 `pets.json` 为准，重新运行即可同步。

## 素材不在仓库里（gitignore）+ 丢失后怎么恢复

`assets/pets/` 是**开源桌宠动画包**（9 套：claude / dsh / dsh1 / gemini / glm / gpt / grok / kimi / qwen，约 93MB，
授权见各包内 LICENSE），体积大且第三方授权，**不进仓库**（`.gitignore` 有 `assets/pets/`）。

因此本地清理/换机器时它可能丢，表现是：**桌宠从动画精灵图退回静态 chibi 小图**。

恢复方式（三种，任选）：

1. **自动补回（已内置）**：开发模式启动时若 `assets/pets` 为空，而 `%APPDATA%\StarNest\assets\pets` 有内容，
   会自动复制回来（日志：`桌宠素材已从用户目录补回 …`）。
2. **手动拷贝**：
   ```powershell
   Copy-Item "$env:APPDATA\StarNest\assets\pets\*" "assets\pets" -Recurse -Force
   ```
3. **重新抓取**（需要能访问 GitHub raw）：`node scripts/fetch-pets.mjs`
   数据源：`hunmer/aboutme-pets`（`scripts/fetch-pets.mjs` 里的 REPO_RAW）。

> 验证：`GET /api/pets` 应返回 `packs` 列表；`#/pet` 窗口里应出现 canvas 精灵图（不是静态 svg chibi）。
