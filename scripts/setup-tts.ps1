<#
.SYNOPSIS
  星巢 StarNest · 语音引擎环境安装（跨显卡，一条命令搞定）

.DESCRIPTION
  在目标电脑上准备 TTS 用的 Python 环境（IndexTTS-2 需要 torch，Kokoro 需要 onnxruntime）：
    1. 探测显卡（NVIDIA / AMD / 无）并决定装哪种 torch；
    2. 找到 Python 3.10/3.11（IndexTTS-2 要求 <3.12）；
    3. 在数据目录建 venv（默认 %APPDATA%\StarNest\data\tts-venv）；
    4. 装依赖（不装错版本的 torch，避免 CUDA/ROCm 混装）；
    5. 自检并打印结果。

  显卡对应关系：
    - NVIDIA（含 RTX 50 系 Blackwell）→ torch cu128 轮子（sm_120 必需 CUDA 12.8+）
    - NVIDIA（较老卡，cu128 装不上）→ 自动回退 cu126
    - AMD → 若提供 -ComfyVenv 则桥接它的 ROCm torch（.pth），否则装 CPU 版
    - 无独显 → CPU 版（能跑，但 IndexTTS-2 很慢）

.PARAMETER DataDir
  星巢数据目录（放 tts-venv / tts-engine）。安装版默认 %APPDATA%\StarNest\data。

.PARAMETER ComfyVenv
  AMD 机器上 ComfyUI 的 venv 目录（含 Lib\site-packages\torch），用于桥接 ROCm torch。

.PARAMETER Python
  指定 python.exe（默认自动找 3.11 / 3.10）。

.PARAMETER KokoroOnly
  只装 Kokoro（轻量，不装 torch），适合只要「快」不要「像人」的场景。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File setup-tts.ps1
  powershell -ExecutionPolicy Bypass -File setup-tts.ps1 -ComfyVenv "G:\ComfyUI-ROCm\venv"
#>
[CmdletBinding()]
param(
  [string]$DataDir = "",
  [string]$ComfyVenv = "",
  [string]$Python = "",
  [switch]$KokoroOnly,
  [string]$PipIndex = "https://pypi.tuna.tsinghua.edu.cn/simple"
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Write-Step($text) { Write-Host "`n▶ $text" -ForegroundColor Cyan }
function Write-Ok($text)   { Write-Host "  ✓ $text" -ForegroundColor Green }
function Write-Warn2($text){ Write-Host "  ! $text" -ForegroundColor Yellow }

# ---------------------------------------------------------------- 0. 数据目录
if (-not $DataDir) {
  if ($env:STARNEST_ROOT) { $DataDir = $env:STARNEST_ROOT }
  elseif ($env:APPDATA) { $DataDir = Join-Path $env:APPDATA "StarNest\data" }
  else { $DataDir = Join-Path $PWD "data" }
}
New-Item -ItemType Directory -Force $DataDir | Out-Null
Write-Host "数据目录：$DataDir"

# ---------------------------------------------------------------- 1. 显卡探测
Write-Step "探测显卡"
$gpuKind = "none"
$gpuName = ""
$vramGb = 0
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($smi) {
  try {
    $line = (& $smi.Source --query-gpu=name,memory.total --format=csv,noheader 2>$null | Select-Object -First 1)
    if ($line) {
      $parts = $line -split ","
      $gpuName = $parts[0].Trim()
      $mb = [double](($parts[1] -replace "[^\d\.]", ""))
      $vramGb = [math]::Round($mb / 1024, 1)
      $gpuKind = "nvidia"
      Write-Ok "NVIDIA $gpuName（${vramGb}GB）"
    }
  } catch { Write-Warn2 "nvidia-smi 调用失败：$($_.Exception.Message)" }
}
if ($gpuKind -eq "none") {
  $rocm = Get-Command rocm-smi -ErrorAction SilentlyContinue
  if ($rocm) {
    try {
      $out = (& $rocm.Source --showproductname 2>$null | Out-String)
      if ($out -match "GPU") { $gpuKind = "amd"; $gpuName = "AMD GPU"; Write-Ok "检测到 AMD GPU（ROCm）" }
    } catch { }
  }
}
if ($gpuKind -eq "none") { Write-Warn2 "没有检测到独显，将使用 CPU 版 torch（IndexTTS-2 会很慢）" }

# ---------------------------------------------------------------- 2. 找 Python
Write-Step "查找 Python 3.10 / 3.11（IndexTTS-2 要求 < 3.12）"
function Test-PythonVersion($exe) {
  try {
    $v = & $exe -c "import sys;print('%d.%d'%sys.version_info[:2])" 2>$null
    return $v
  } catch { return $null }
}
$pyExe = ""
$candidates = @()
if ($Python) { $candidates += $Python }
foreach ($ver in @("3.11", "3.10")) {
  $py = Get-Command "py" -ErrorAction SilentlyContinue
  if ($py) {
    try {
      $path = (& $py.Source "-$ver" "-c" "import sys;print(sys.executable)" 2>$null)
      if ($path) { $candidates += $path.Trim() }
    } catch { }
  }
}
$candidates += @(
  (Join-Path $env:LOCALAPPDATA "Programs\Python\Python311\python.exe"),
  (Join-Path $env:LOCALAPPDATA "Programs\Python\Python310\python.exe"),
  "C:\Python311\python.exe",
  "C:\Python310\python.exe"
)
$pathPy = Get-Command python -ErrorAction SilentlyContinue
if ($pathPy) { $candidates += $pathPy.Source }

# 注册表里的 Python：精简安装 / 没勾 Add to PATH 时也能找到（如 C:\AICube_work\Python311）
foreach ($root in @('HKCU:\SOFTWARE\Python\PythonCore', 'HKLM:\SOFTWARE\Python\PythonCore', 'HKLM:\SOFTWARE\WOW6432Node\Python\PythonCore')) {
  foreach ($ver in @('3.11', '3.10')) {
    $installKey = Join-Path $root "$ver\InstallPath"
    if (-not (Test-Path $installKey)) { continue }
    $installDir = (Get-ItemProperty -Path $installKey -ErrorAction SilentlyContinue).'(default)'
    if (-not $installDir) { continue }
    $exeInReg = Join-Path $installDir 'python.exe'
    if (Test-Path $exeInReg) { $candidates += $exeInReg }
  }
}

foreach ($cand in $candidates) {
  if (-not $cand -or -not (Test-Path $cand)) { continue }
  $ver = Test-PythonVersion $cand
  if ($ver -eq "3.11" -or $ver -eq "3.10") { $pyExe = $cand; Write-Ok "使用 $cand（Python $ver）"; break }
  elseif ($ver) { Write-Warn2 "跳过 $cand（Python $ver，版本不符）" }
}
if (-not $pyExe) {
  Write-Host "`n未找到 Python 3.10/3.11。" -ForegroundColor Red
  Write-Host "请先安装：https://www.python.org/downloads/release/python-3119/ （安装时勾选 Add to PATH）" -ForegroundColor Yellow
  exit 2
}

# ---------------------------------------------------------------- 3. venv
$venv = Join-Path $DataDir "tts-venv"
$vpy = Join-Path $venv "Scripts\python.exe"
if (-not (Test-Path $vpy)) {
  Write-Step "创建虚拟环境 $venv"
  & $pyExe -m venv $venv
  if ($LASTEXITCODE -ne 0) { Write-Host "venv 创建失败" -ForegroundColor Red; exit 3 }
  Write-Ok "已创建"
} else {
  Write-Ok "复用已有 venv：$venv"
}

function Invoke-Pip {
  param([string[]]$Arguments)
  & $vpy -m pip install --disable-pip-version-check --quiet @Arguments
  if ($LASTEXITCODE -ne 0) { throw "pip 失败：$($Arguments -join ' ')" }
}

Write-Step "升级 pip"
Invoke-Pip @("--upgrade", "pip", "-i", $PipIndex)

# ---------------------------------------------------------------- 4. torch
$torchOk = $false
try {
  & $vpy -c "import torch" 2>$null
  if ($LASTEXITCODE -eq 0) { $torchOk = $true; Write-Ok "已存在 torch，跳过安装" }
} catch { }

if (-not $KokoroOnly -and -not $torchOk) {
  if ($gpuKind -eq "nvidia") {
    Write-Step "安装 CUDA 12.8 版 torch（RTX 50 系 Blackwell 必须 cu128）"
    try {
      Invoke-Pip @("torch", "torchaudio", "--index-url", "https://download.pytorch.org/whl/cu128")
      Write-Ok "cu128 安装完成"
    } catch {
      Write-Warn2 "cu128 失败，回退 cu126"
      Invoke-Pip @("torch", "torchaudio", "--index-url", "https://download.pytorch.org/whl/cu126")
      Write-Ok "cu126 安装完成"
    }
  } elseif ($gpuKind -eq "amd" -and $ComfyVenv) {
    $comfySite = Join-Path $ComfyVenv "Lib\site-packages"
    if (Test-Path (Join-Path $comfySite "torch")) {
      Write-Step "桥接 ComfyUI 的 ROCm torch：$comfySite"
      $pth = Join-Path $venv "Lib\site-packages\_comfy_rocm_torch.pth"
      [System.IO.File]::WriteAllText($pth, ($comfySite + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
      Write-Ok "已写入桥接文件（不重复安装 torch）"
    } else {
      Write-Warn2 "指定的 ComfyVenv 里没有 torch，改装 CPU 版"
      Invoke-Pip @("torch", "torchaudio", "--index-url", "https://download.pytorch.org/whl/cpu")
    }
  } else {
    Write-Step "安装 CPU 版 torch（无独显或未指定 ROCm 桥接）"
    Invoke-Pip @("torch", "torchaudio", "--index-url", "https://download.pytorch.org/whl/cpu")
  }
}

# ---------------------------------------------------------------- 5. 其余依赖
Write-Step "安装语音依赖（Kokoro + IndexTTS-2 共用）"
Invoke-Pip @("-i", $PipIndex,
  "numpy", "soundfile", "librosa", "onnxruntime", "misaki[zh]", "kokoro-onnx", "einops", "argbind",
  "omegaconf", "jieba", "cn2an", "munch", "json5", "textstat", "fugashi", "unidic-lite",
  "accelerate", "transformers==4.52.1", "sentencepiece", "tokenizers", "wetext",
  "tensorboard==2.11.2", "protobuf==3.20.3", "flatten-dict", "pyloudnorm", "importlib-resources",
  "julius", "ffmpy", "ipython", "rich", "torch-stoi", "markdown2", "randomname", "psutil"
)
Write-Ok "基础依赖完成"

if (-not $KokoroOnly) {
  Write-Step "安装 audiotools / whisper（不拉 torch）"
  Invoke-Pip @("--no-deps", "-i", $PipIndex, "descript-audiotools", "openai-whisper", "tiktoken", "more-itertools")
  Write-Ok "完成"
}

# ---------------------------------------------------------------- 6. 自检
Write-Step "自检"
$check = @'
import importlib, json, sys
out = {"python": sys.version.split()[0]}
def probe(name):
    try:
        mod = importlib.import_module(name)
        return getattr(mod, "__version__", "ok")
    except Exception as err:
        return "MISSING: %s" % type(err).__name__
for name in ["torch", "torchaudio", "kokoro_onnx", "onnxruntime", "misaki", "wetext", "transformers", "librosa"]:
    out[name] = probe(name)
try:
    import torch
    out["cuda_available"] = bool(torch.cuda.is_available())
    if torch.cuda.is_available():
        out["device"] = torch.cuda.get_device_name(0)
        x = torch.randn(256, 256, device="cuda")
        (x @ x).sum().item()
        out["gpu_matmul"] = "ok"
except Exception as err:
    out["torch_error"] = str(err)[:160]
print(json.dumps(out, ensure_ascii=False, indent=2))
'@
$checkFile = Join-Path $env:TEMP ("starnest_tts_check_" + [guid]::NewGuid().ToString("N") + ".py")
[System.IO.File]::WriteAllText($checkFile, $check, (New-Object System.Text.UTF8Encoding($false)))
$env:PYTHONIOENCODING = "utf-8"
& $vpy $checkFile
Remove-Item $checkFile -Force -ErrorAction SilentlyContinue

Write-Host "`n────────────────────────────────────────────" -ForegroundColor DarkGray
Write-Host "环境就绪。接下来在星巢里：" -ForegroundColor Green
Write-Host "  1) 「部署与预算」→ 下载 IndexTTS-2（5.85GB，辅助权重首启自动下）或 Kokoro（356MB）"
Write-Host "  2) 「设置 → 本地引擎」→ 填 ComfyUI 根目录（如 D:\ComfyUI）"
Write-Host "  3) 「部署与预算」→ 按显卡显存设预算（16GB 卡建议 12GB）"
Write-Host "  4) 桌宠对话 → 🔊 语音 → 选引擎/音色"
Write-Host "────────────────────────────────────────────" -ForegroundColor DarkGray
