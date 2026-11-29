# 开源方案调研：text to image

> 生成时间：2026/11/24 13:42:27 · 候选 16 个 · 总结模型：Ollama（本地） / qwen3:0.6b
> 数据源：GitHub API（stars）+ HuggingFace models/datasets + Bing 检索

## Findings

| 方案 | 链接 | Stars/热度 | 简介 | 为什么优秀 | 适用 | 许可证 |
| --- | --- | --- | --- | --- | --- | --- |
| CompVis/stable-diffusion | https://github.com/CompVis/stable-diffusion | 73597 stars | A latent text-to-image diffusion model | GitHub 高星项目（73597 stars），社区验证充分、文档/示例较多。 | 图像生成 / 本地工作流 / 风格参考 | NOASSERTION |
| lucidrains/DALLE2-pytorch | https://github.com/lucidrains/DALLE2-pytorch | 11302 stars | Implementation of DALL-E 2, OpenAI's updated text-to-image synthesis neural network,  in Pytorch | GitHub 高星项目（11302 stars），社区验证充分、文档/示例较多。 | 图像生成 / 本地工作流 / 风格参考 | MIT |
| lucidrains/imagen-pytorch | https://github.com/lucidrains/imagen-pytorch | 8431 stars | Implementation of Imagen, Google's Text-to-Image Neural Network, in Pytorch | GitHub 高星项目（8431 stars），社区验证充分、文档/示例较多。 | 图像生成 / 本地工作流 / 风格参考 | MIT |
| open-mmlab/mmagic | https://github.com/open-mmlab/mmagic | 7482 stars | OpenMMLab Multimodal Advanced, Generative, and Intelligent Creation Toolbox. Unlock the magic 🪄: Generative-AI (AIGC), easy-to-use APIs, awsome model zoo, diffusion models, for text-to-image generation, image/video restoration/enhancement, etc. | GitHub 高星项目（7482 stars），社区验证充分、文档/示例较多。 | 图像生成 / 本地工作流 / 风格参考 | Apache-2.0 |
| tencent-ailab/IP-Adapter | https://github.com/tencent-ailab/IP-Adapter | 6720 stars | The image prompt adapter is designed to enable a pretrained text-to-image diffusion model to generate images with image prompt.  | GitHub 高星项目（6720 stars），社区验证充分、文档/示例较多。 | 图像生成 / 本地工作流 / 风格参考 | Apache-2.0 |

## 建议

1. 优先选用社区活跃、许可证清晰（Apache-2.0 / MIT）的项目，并锁定 commit/tag 保证可复现。
2. 先在本地小规模 benchmark（质量/速度/显存）再决定接入，避免直接替换现有流水线。
3. 把候选按「图像 / 文本 / 视频 / 数据」分组，在星巢对应模块做最小 PoC 再推广。

## 风险

- 许可证风险：GPL/AGPL 或自定义许可证可能与分发方式冲突，接入前请法务确认。
- 模型/数据来源与商用限制：注意 HuggingFace 模型卡与数据集许可、是否允许商用。
- 依赖与维护风险：高星项目也可能停更；上线前检查最近提交、issue 响应与安全公告。