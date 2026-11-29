"""星巢 · torchaudio 最小兼容层（ROCm 环境专用）

背景：本机 ComfyUI 用的是 AMD ROCm 版 torch（`2.15.0+rocm10.1.0`），官方没有对应
torchaudio 轮子；而 IndexTTS-2 需要 `torchaudio.load/save`、`transforms.Resample`、
`compliance.kaldi.fbank`、`functional.resample`、`transforms.MelSpectrogram`。

这个包只实现这几个 API（音频 IO 用 soundfile，重采样与 fbank 用纯 torch 实现），
定位是「够用且与 Kaldi/torchaudio 数值接近」，不是完整替代。

放在 PYTHONPATH 最前面即生效；不要装进 site-packages，避免和真实 torchaudio 混淆。
"""
from __future__ import annotations

__version__ = "2.9.0"

import torch  # noqa: E402

from . import compliance, functional, transforms  # noqa: E402
from .functional import resample as _resample  # noqa: E402

__all__ = ["load", "save", "info", "compliance", "functional", "transforms", "__version__"]


def _to_tensor(data, dtype=torch.float32) -> torch.Tensor:
    return torch.as_tensor(data, dtype=dtype)


def load(filepath, frame_offset: int = 0, num_frames: int = -1,
         normalize: bool = True, channels_first: bool = True, format=None,
         buffer_size: int = 4096, backend=None):
    """读音频 → (waveform[channels, time], sample_rate)"""
    import soundfile as sf

    data, sample_rate = sf.read(str(filepath), dtype="float32", always_2d=True, start=frame_offset,
                                frames=-1 if num_frames is None or num_frames < 0 else num_frames)
    # soundfile: (time, channels) → (channels, time)
    tensor = torch.from_numpy(data).transpose(0, 1).contiguous()
    if tensor.dim() == 1:
        tensor = tensor.unsqueeze(0)
    if not normalize:
        tensor = tensor * 32768.0
    if not channels_first:
        tensor = tensor.transpose(0, 1)
    return tensor, int(sample_rate)


def save(filepath, src: torch.Tensor, sample_rate: int, channels_first: bool = True,
         format=None, encoding=None, bits_per_sample=None, **kwargs):
    """写音频（默认 16-bit PCM WAV / FLAC 由后缀决定）"""
    import soundfile as sf

    tensor = src.detach().to("cpu").float()
    if channels_first:
        data = tensor.transpose(0, 1).numpy() if tensor.dim() == 2 else tensor.numpy()
    else:
        data = tensor.numpy()
    subtype = None
    if bits_per_sample == 32 and str(filepath).lower().endswith(".wav"):
        subtype = "FLOAT"
    sf.write(str(filepath), data, int(sample_rate), subtype=subtype)
    return None


def info(filepath, **kwargs):
    import soundfile as sf

    meta = sf.info(str(filepath))
    return {
        "sample_rate": meta.samplerate,
        "num_frames": meta.frames,
        "num_channels": meta.channels,
        "bits_per_sample": 16,
        "encoding": "PCM_S",
    }
