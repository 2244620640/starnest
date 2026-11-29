"""星巢 · modelscope 轻替代

IndexTTS-2 只在两处用到 modelscope：
1. `infer_v2.py` 的 `from modelscope import AutoModelForCausalLM`（加载情感 Qwen0.6B）；
2. `model_v2.py` 的 `from modelscope.pipelines import pipeline`（仅「文本情感分类」备用分支）。
两者都能用 transformers 等价实现，所以这里做薄封装，避免装整个 ModelScope（几百 MB）。
"""
from __future__ import annotations

from transformers import AutoModelForCausalLM, AutoTokenizer  # noqa: F401

__version__ = "1.27.0-starnest-shim"

__all__ = ["AutoModelForCausalLM", "AutoTokenizer"]