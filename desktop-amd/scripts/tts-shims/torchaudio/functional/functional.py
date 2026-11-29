"""torchaudio.functional 的最小实现：resample / 频谱工具

重采样策略（够用优先，数值稳定）：
1. 降采样时先用 Hamming 窗 sinc 低通（cutoff = 0.45 × 新/旧），压制镜像；
2. 再按目标长度做线性插值。
对 IndexTTS-2 的用途（参考音频做说话人/风格嵌入、mel 计算）质量足够，
且形状一定正确、CPU/GPU 都能跑。
"""
from __future__ import annotations

import math

import torch


def _lowpass_kernel(cutoff: float, numtaps: int = 63, device=None, dtype=torch.float32) -> torch.Tensor:
    """归一化截止频率（相对奈奎斯特）的 Hamming 窗 sinc 低通"""
    n = torch.arange(numtaps, device=device, dtype=dtype)
    center = (numtaps - 1) / 2.0
    taps = 2.0 * cutoff * torch.sinc(2.0 * cutoff * (n - center))
    taps = taps * torch.hamming_window(numtaps, periodic=False, device=device, dtype=dtype)
    return taps / taps.sum().clamp_min(1e-8)


def resample(waveform: torch.Tensor, orig_freq: int, new_freq: int,
             lowpass_filter_width: int = 6, rolloff: float = 0.99,
             resampling_method: str = "sinc_interp_hann", beta: float = None) -> torch.Tensor:
    orig_freq = int(orig_freq)
    new_freq = int(new_freq)
    if orig_freq == new_freq:
        return waveform
    if waveform.numel() == 0:
        return waveform

    dtype = waveform.dtype
    device = waveform.device
    wav = waveform.to(torch.float32)
    squeeze = wav.dim() == 1
    if squeeze:
        wav = wav.unsqueeze(0)

    channels, length = wav.shape

    # 1) 降采样：抗镜像低通
    if new_freq < orig_freq:
        ratio = new_freq / orig_freq
        cutoff = max(0.02, min(0.5, 0.45 * ratio))
        kernel = _lowpass_kernel(cutoff, numtaps=63, device=device)
        pad = kernel.numel() // 2
        padded = torch.nn.functional.pad(wav.unsqueeze(1), (pad, pad), mode="replicate")
        wav = torch.nn.functional.conv1d(padded, kernel.reshape(1, 1, -1)).squeeze(1)
        length = wav.shape[-1]
    # 上采样不需要预滤波（线性插值本身足够平滑）

    # 2) 线性插值到目标长度
    target_len = max(1, int(round(length * new_freq / orig_freq)))
    if target_len == length:
        out = wav
    else:
        positions = torch.linspace(0, length - 1, target_len, device=device, dtype=torch.float32)
        idx0 = positions.floor().clamp(0, length - 1).long()
        idx1 = (idx0 + 1).clamp(0, length - 1)
        frac = (positions - idx0.to(torch.float32)).unsqueeze(0)
        out = wav.gather(1, idx0.expand(channels, -1)) * (1 - frac) + wav.gather(1, idx1.expand(channels, -1)) * frac

    if squeeze:
        out = out.squeeze(0)
    return out.to(dtype)


def spectrogram(waveform, pad, window, n_fft, hop_length, win_length, power, normalized,
                center, pad_mode="reflect", onesided=True):
    window = window.to(waveform.device)
    if center:
        waveform = torch.nn.functional.pad(waveform, (pad, pad), mode=pad_mode)
    packed = waveform.unfold(-1, win_length, hop_length) * window
    spec = torch.fft.rfft(packed, n=n_fft, dim=-1)
    if power == 1.0:
        return spec.abs()
    if power == 2.0:
        return spec.real ** 2 + spec.imag ** 2
    return spec.abs() ** power


def amplitude_to_db(x, multiplier: float = 20.0, amin: float = 1e-10, ref_value: float = 1.0, top_db=None):
    out = multiplier * torch.log10(x.clamp_min(amin) / ref_value)
    if top_db is not None:
        out = torch.maximum(out, out.max() - top_db)
    return out


def power_to_db(x, multiplier: float = 10.0, amin: float = 1e-10, ref_value: float = 1.0, top_db=None):
    return amplitude_to_db(x, multiplier=multiplier, amin=amin, ref_value=ref_value, top_db=top_db)


def melscale_fbanks(n_freqs, f_min, f_max, n_mels, sample_rate, norm=None, mel_scale="htk"):
    if mel_scale == "slaney":
        def hz_to_mel(f):
            f = torch.as_tensor(f, dtype=torch.float64)
            linear = f / (200.0 / 3)
            log = 15.0 + torch.log(f.clamp_min(1e-8) / 1000.0) / (math.log(6.4) / 27.0)
            return torch.where(f < 1000.0, linear, log)

        def mel_to_hz(m):
            m = torch.as_tensor(m, dtype=torch.float64)
            linear = m * (200.0 / 3)
            log = 1000.0 * torch.exp((m - 15.0) * (math.log(6.4) / 27.0))
            return torch.where(m < 15.0, linear, log)
    else:
        def hz_to_mel(f):
            return 2595.0 * torch.log10(1.0 + torch.as_tensor(f, dtype=torch.float64) / 700.0)

        def mel_to_hz(m):
            return 700.0 * (10.0 ** (torch.as_tensor(m, dtype=torch.float64) / 2595.0) - 1.0)

    all_freqs = torch.linspace(0, sample_rate // 2, n_freqs, dtype=torch.float64)
    m_min = float(hz_to_mel(torch.tensor(float(f_min))))
    m_max = float(hz_to_mel(torch.tensor(float(f_max))))
    m_pts = torch.linspace(m_min, m_max, n_mels + 2, dtype=torch.float64)
    f_pts = mel_to_hz(m_pts)
    f_diff = f_pts[1:] - f_pts[:-1]
    slopes = f_pts.unsqueeze(0) - all_freqs.unsqueeze(1)
    down = -slopes[:, :-2] / f_diff[:-1]
    up = slopes[:, 2:] / f_diff[1:]
    fb = torch.clamp(torch.minimum(up, down), min=0.0)
    if norm == "slaney":
        enorm = 2.0 / (f_pts[2:] - f_pts[:-2])
        fb = fb * enorm.unsqueeze(0)
    return fb.to(torch.float32)


def mel_spectrogram(waveform, pad, window, n_fft, hop_length, win_length, power, normalized,
                    center, pad_mode, onesided, n_mels, sample_rate, f_min, f_max,
                    mel_scale="htk", norm=None):
    spec = spectrogram(waveform, pad, window, n_fft, hop_length, win_length, power, normalized,
                       center, pad_mode, onesided)
    fb = melscale_fbanks(spec.shape[-2], f_min, f_max, n_mels, sample_rate, norm=norm, mel_scale=mel_scale)
    return torch.matmul(spec.transpose(-1, -2), fb.to(spec.device)).transpose(-1, -2)


def _hz_to_mel(freq, mel_scale: str = "htk"):
    """torchaudio 内部用的 Hz→Mel（htk / slaney）"""
    import torch as _t

    freq = _t.as_tensor(freq, dtype=_t.float64)
    if mel_scale == "slaney":
        linear = freq / (200.0 / 3.0)
        log = 15.0 + _t.log(freq.clamp_min(1e-8) / 1000.0) / (math.log(6.4) / 27.0)
        return _t.where(freq < 1000.0, linear, log)
    return 2595.0 * _t.log10(1.0 + freq / 700.0)


def _mel_to_hz(mels, mel_scale: str = "htk"):
    """torchaudio 内部用的 Mel→Hz（htk / slaney）"""
    import torch as _t

    mels = _t.as_tensor(mels, dtype=_t.float64)
    if mel_scale == "slaney":
        linear = mels * (200.0 / 3.0)
        log = 1000.0 * _t.exp((mels - 15.0) * (math.log(6.4) / 27.0))
        return _t.where(mels < 15.0, linear, log)
    return 700.0 * (10.0 ** (mels / 2595.0) - 1.0)
