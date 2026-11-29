"""modelscope.pipelines 关系子集：只支持「文本情感分类」这一种用法，其余明确报错。"""
from __future__ import annotations


class _SentimentPipeline:
    def __init__(self, task: str = "", model: str = "", **kwargs):
        self.task = task
        self.model = model

    def __call__(self, text: str):
        raise NotImplementedError(
            "星巢 modelscope shim 未实现 sentiment pipeline；"
            "IndexTTS-2 的默认情感向量来自 Qwen 情感模型，不需要这条分支。"
        )


def pipeline(task: str = "", model: str = "", **kwargs):
    return _SentimentPipeline(task=task, model=model, **kwargs)