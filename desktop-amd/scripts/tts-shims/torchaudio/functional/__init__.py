"""torchaudio.functional（包形式）

IndexTTS-2 里有一处 `from torchaudio.functional.functional import _hz_to_mel, _mel_to_hz`，
所以这里必须是「包 + functional.py 子模块」，不能是单文件模块。
"""
from __future__ import annotations

from .functional import (  # noqa: F401
    _hz_to_mel,
    _mel_to_hz,
    amplitude_to_db,
    mel_spectrogram,
    melscale_fbanks,
    power_to_db,
    resample,
    spectrogram,
)

__all__ = [
    "resample",
    "spectrogram",
    "amplitude_to_db",
    "power_to_db",
    "melscale_fbanks",
    "mel_spectrogram",
    "_hz_to_mel",
    "_mel_to_hz",
]