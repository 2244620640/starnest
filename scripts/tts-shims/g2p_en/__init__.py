"""星巢 · g2p_en 空壳替代

`g2p-en` 在 import 时会用 nltk 下载 `averaged_perceptron_tagger` / `cmudict`
（本机网络策略会拦掉），而星巢的中文语音链路根本不需要英文 G2P。

这里的策略：
- 允许 `from g2p_en import G2p` 成功（避免 IndexTTS 模块导入失败）；
- 真正调用英文 G2P 时抛明确错误，由上层决定「英文走 Kokoro」还是提示用户。
"""
from __future__ import annotations


class G2p:
    def __init__(self, *args, **kwargs):
        self.available = False

    def __call__(self, text: str):
        raise RuntimeError(
            "星巢 g2p_en shim：英文音素转换不可用（nltk 数据未下载）。"
            "英文朗读请切换到 Kokoro 引擎。"
        )

    def phones(self, text: str):
        return self(text)


def g2p(text: str):
    raise RuntimeError("星巢 g2p_en shim：英文音素转换不可用，英文请用 Kokoro。")


__all__ = ["G2p", "g2p"]
