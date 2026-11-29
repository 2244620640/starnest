"""Kaldi 兼容的 fbank（torchaudio.compliance.kaldi 子集）

IndexTTS-2 用 `fbank(audio_16k, num_mel_bins=80, dither=0, sample_frequency=16000)`
抽 CAMPPlus 说话人风格向量。这里按 Kaldi 的算法实现：
去直流 → 预加重 0.97 → 分帧(25ms/10ms, snip_edges) → povey 窗 → 512 点 FFT →
功率谱 → 80 组 mel 滤波器(20Hz–Nyquist) → log。
"""
from __future__ import annotations

import math

import torch


def _povey_window(n: int) -> torch.Tensor:
    i = torch.arange(n, dtype=torch.float32)
    return (0.5 - 0.5 * torch.cos(2.0 * math.pi * i / (n - 1))) ** 0.85


def _hamming_window(n: int) -> torch.Tensor:
    i = torch.arange(n, dtype=torch.float32)
    return 0.54 - 0.46 * torch.cos(2.0 * math.pi * i / (n - 1))


def _hann_window(n: int) -> torch.Tensor:
    i = torch.arange(n, dtype=torch.float32)
    return 0.5 - 0.5 * torch.cos(2.0 * math.pi * i / (n - 1))


def _mel(freq: torch.Tensor) -> torch.Tensor:
    return 1127.0 * torch.log(1.0 + freq / 700.0)


def _mel_banks(sample_frequency: float, num_mel_bins: int, low_freq: float,
               high_freq: float, fft_size: int, dtype=torch.float32) -> torch.Tensor:
    num_fft_bins = fft_size // 2
    fft_bin_width = sample_frequency / fft_size
    nyquist = 0.5 * sample_frequency
    if high_freq <= 0.0:
        high_freq = nyquist + high_freq
    mel_low = float(_mel(torch.tensor(float(low_freq))))
    mel_high = float(_mel(torch.tensor(float(high_freq))))
    mel_delta = (mel_high - mel_low) / (num_mel_bins + 1)

    banks = torch.zeros(num_mel_bins, num_fft_bins + 1, dtype=dtype)
    freqs = torch.arange(num_fft_bins + 1, dtype=dtype) * fft_bin_width
    mels = _mel(freqs)
    for b in range(num_mel_bins):
        left = mel_low + b * mel_delta
        center = left + mel_delta
        right = center + mel_delta
        up = (mels - left) / (center - left)
        down = (right - mels) / (right - center)
        weight = torch.where(mels <= center, up, down)
        weight = torch.where((mels > left) & (mels < right), weight, torch.zeros_like(weight))
        banks[b] = weight
    return banks


def fbank(waveform: torch.Tensor, blackman_coeff: float = 0.42, channel: int = -1,
          dither: float = 0.0, energy_floor: float = 1.0, frame_length: float = 25.0,
          frame_shift: float = 10.0, high_freq: float = 0.0, htk_compat: bool = False,
          low_freq: float = 20.0, min_duration: float = 0.0, num_mel_bins: int = 23,
          preemphasis_coefficient: float = 0.97, raw_energy: bool = True,
          remove_dc_offset: bool = True, round_to_power_of_two: bool = True,
          sample_frequency: float = 16000.0, snip_edges: bool = True,
          subtract_mean: bool = False, use_energy: bool = False, use_log_fbank: bool = True,
          use_power: bool = True, vtln_high: float = -500.0, vtln_low: float = 100.0,
          vtln_warp: float = 1.0, window_type: str = "povey") -> torch.Tensor:
    """返回 [frames, num_mel_bins]（use_energy 时多一列能量，本实现不启用）"""
    if waveform.dim() == 2:
        tensor = waveform[0] if waveform.shape[0] == 1 else waveform[channel if channel >= 0 else 0]
    else:
        tensor = waveform
    tensor = tensor.to(torch.float32).contiguous()
    device = tensor.device

    window_size = int(round(frame_length * sample_frequency / 1000.0))
    window_shift = int(round(frame_shift * sample_frequency / 1000.0))

    num_samples = tensor.numel()
    if num_samples < window_size:
        return torch.zeros(0, num_mel_bins, device=device)

    if snip_edges:
        num_frames = 1 + (num_samples - window_size) // window_shift
    else:
        num_frames = (num_samples + window_shift // 2) // window_shift
        pad = (num_frames - 1) * window_shift + window_size - num_samples
        tensor = torch.nn.functional.pad(tensor, (0, max(pad, 0)))

    # 分帧 [frames, window_size]
    frames = tensor.unfold(0, window_size, window_shift)[:num_frames].clone()

    if dither != 0.0:
        frames = frames + torch.randn_like(frames) * dither
    if remove_dc_offset:
        frames = frames - frames.mean(dim=1, keepdim=True)
    if preemphasis_coefficient != 0.0:
        shifted = torch.cat([frames[:, :1], frames[:, 1:] - preemphasis_coefficient * frames[:, :-1]], dim=1)
        frames = shifted

    if window_type == "hamming":
        window = _hamming_window(window_size)
    elif window_type in ("hanning", "hann"):
        window = _hann_window(window_size)
    elif window_type == "blackman":
        i = torch.arange(window_size, dtype=torch.float32)
        window = (blackman_coeff - 0.5 * torch.cos(2.0 * math.pi * i / (window_size - 1))
                  + (0.5 - blackman_coeff) * torch.cos(4.0 * math.pi * i / (window_size - 1)))
    else:  # povey（Kaldi 默认）
        window = _povey_window(window_size)
    frames = frames * window.to(device)

    fft_size = int(2 ** math.ceil(math.log2(window_size))) if round_to_power_of_two else window_size
    spec = torch.fft.rfft(frames, n=fft_size, dim=1).to(torch.complex64)
    power = spec.real ** 2 + spec.imag ** 2 if use_power else spec.abs()

    banks = _mel_banks(sample_frequency, num_mel_bins, low_freq, high_freq, fft_size, dtype=torch.float32).to(device)
    mel = power @ banks.transpose(0, 1)

    out = mel
    if use_log_fbank:
        out = torch.log(torch.clamp(mel, min=1.0e-10))
    if subtract_mean:
        out = out - out.mean(dim=0, keepdim=True)
    return out
