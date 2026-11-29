# docs/research · 调研索引

> 本目录存放「外部方案调研 + 接入评估」类文档。规则：只写调研与评估，不改 `src/`；结论必须标注「实测 / 未测」。
> 最后更新：2026-11-24

## 本轮 A 类结论（3 条，ComfyUI 生图/生视频，2026-11-24）

1. **A2 · 扩图 Outpaint（首推，零下载）**：`LoadImage → ImagePadForOutpaint → VAEEncodeForInpaint → KSampler(denoise 0.85) → VAEDecodeTiled`。用现有 `animagine-xl-3.1` 即可跑，竖图左右各扩 256；预计 15–25s/张（估算，未实测）。
2. **A1 · SDXL Hires Fix 二段放大（现有示例转正）**：示例库已有 `sdxl-anime-hires`（`LatentUpscaleBy ×1.5` + 二段 `denoise 0.45`），建议转内置模板并把 `VAEDecode` 换成 `VAEDecodeTiled`；预计 20–30s/张（估算）。
3. **A3 · 角色表情差分设定图（零下载）**：现有 `animagine` + 角色 LoRA（0.6–0.7）+ 提示词网格，1216×832 横版 batch 2–4；属于轻量路线，精度不及 PixelSmile 等专用模型（不夸大）。

## 其他结论

- **B 类 5 个等模型下载后再接**：4x-UltraSharp（67MB）、ControlNet Union（2.51GB）、FLUX.2 Klein 4B（8–12.5GB）、Qwen-Image-Edit-2511（≈30GB）、Wan2.2 TI2V-5B（≈18.2GB）。
- **C 类 6 个本轮不接**：FLUX.1 Kontext（非商业许可）、Anima 2B（非商业 + 与 animagine 重叠）、IPAdapter/InstantID、Impact Pack FaceDetailer、Ultimate SD Upscale/inpaint-nodes、LTX-2（19B + 40GB+ 下载）。
- **下一轮先做 A2 + A1**（都能在 R9700 上一次 < 1 分钟验证、失败可回退）；B1（67MB 超分）可选顺带做。

## 报告索引

| 文档 | 主题 | 日期 | 说明 |
| --- | --- | --- | --- |
| [comfy-workflows-2026-11-24.md](comfy-workflows-2026-11-24.md) | ComfyUI 生图/生视频工作流调研与接入评估 | 2026-11-24 | 14 个候选（A3 / B5 / C6）；含 A 类 API 格式节点图草案、B 类模型大小/来源/显存/许可、未实测清单 |
| [text-to-image-20261124.md](text-to-image-20261124.md) | 开源 text-to-image 项目调研 | 2026-11-24 | 16 个 GitHub 项目（stars / 许可 / 适用性） |

## 约定

- 报告里所有「耗时 / 显存」若不是本机实测，必须标注**估算**或**未测**；不得把官方数字写成本机结果。
- 外部链接若因网络限制走了镜像/代理（如 `hf-mirror.com`、`ungh.cc`），需在报告里写明，避免后续误以为直连官方 API。
- 接入 A 类前先在 GPU 8191 用 1 张图验证，通过后再转内置模板；不启停 57301 以外的服务需先和当前 owner 对齐。
