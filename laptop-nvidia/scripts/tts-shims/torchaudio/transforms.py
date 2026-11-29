"""torchaudio.transforms 的最小实现"""
from __future__ import annotations

import math

import torch

from . import functional as F


class Resample(torch.nn.Module):
    def __init__(self, orig_freq: int = 16000, new_freq: int = 16000,
                 resampling_method: str = "sinc_interp_hann",
                 lowpass_filter_width: int = 6, rolloff: float = 0.99, beta: float = None,
                 dtype=None):
        super().__init__()
        self.orig_freq = int(orig_freq)
        self.new_freq = int(new_freq)
        self.resampling_method = resampling_method
        self.lowpass_filter_width = lowpass_filter_width
        self.rolloff = rolloff
        self.beta = beta
        self.dtype = dtype

    def forward(self, waveform: torch.Tensor) -> torch.Tensor:
        out = F.resample(waveform, self.orig_freq, self.new_freq,
                         lowpass_filter_width=self.lowpass_filter_width, rolloff=self.rolloff,
                         resampling_method=self.resampling_method, beta=self.beta)
        return out.to(self.dtype) if self.dtype is not None else out

    def __repr__(self) -> str:
        return f"Resample(orig_freq={self.orig_freq}, new_freq={self.new_freq})"


class Spectrogram(torch.nn.Module):
    def __init__(self, n_fft: int = 400, win_length: int = None, hop_length: int = None,
                 pad: int = 0, window_fn=torch.hann_window, power: float = 2.0,
                 normalized: bool = False, wkwargs=None, center: bool = True,
                 pad_mode: str = "reflect", onesided: bool = True):
        super().__init__()
        self.n_fft = n_fft
        self.win_length = win_length or n_fft
        self.hop_length = hop_length if hop_length is not None else self.win_length // 2
        self.pad = pad
        self.power = power
        self.normalized = normalized
        self.center = center
        self.pad_mode = pad_mode
        self.onesided = onesided
        self.window = window_fn(self.win_length, **(wkwargs or {}))

    def forward(self, waveform: torch.Tensor) -> torch.Tensor:
        return F.spectrogram(waveform, self.pad, self.window, self.n_fft, self.hop_length,
                             self.win_length, self.power, self.normalized, self.center,
                             self.pad_mode, self.onesided)


class MelSpectrogram(torch.nn.Module):
    def __init__(self, sample_rate: int = 16000, n_fft: int = 400, win_length: int = None,
                 hop_length: int = None, f_min: float = 0.0, f_max: float = None, pad: int = 0,
                 n_mels: int = 128, window_fn=torch.hann_window, power: float = 2.0,
                 normalized: bool = False, wkwargs=None, center: bool = True,
                 pad_mode: str = "reflect", onesided: bool = True,
                 norm=None, mel_scale: str = "htk"):
        super().__init__()
        self.sample_rate = sample_rate
        self.n_fft = n_fft
        self.win_length = win_length or n_fft
        self.hop_length = hop_length if hop_length is not None else self.win_length // 2
        self.f_min = f_min
        self.f_max = f_max if f_max is not None else sample_rate / 2
        self.pad = pad
        self.n_mels = n_mels
        self.power = power
        self.normalized = normalized
        self.center = center
        self.pad_mode = pad_mode
        self.onesided = onesided
        self.norm = norm
        self.mel_scale = mel_scale
        self.window = window_fn(self.win_length, **(wkwargs or {}))

    def forward(self, waveform: torch.Tensor) -> torch.Tensor:
        return F.mel_spectrogram(waveform, self.pad, self.window, self.n_fft, self.hop_length,
                                 self.win_length, self.power, self.normalized, self.center,
                                 self.pad_mode, self.onesided, self.n_mels, self.sample_rate,
                                 self.f_min, self.f_max, self.mel_scale, self.norm)


class AmplitudeToDB(torch.nn.Module):
    def __init__(self, stype: str = "power", top_db: float = None):
        super().__init__()
        self.stype = stype
        self.top_db = top_db

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        multiplier = 10.0 if self.stype == "power" else 20.0
        return F.amplitude_to_db(x, multiplier=multiplier, top_db=self.top_db)


def _noop(*args, **kwargs):
    raise NotImplementedError("星巢 torchaudio shim 未实现该接口")
