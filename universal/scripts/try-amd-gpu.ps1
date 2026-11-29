<#
.SYNOPSIS
  StarNest · AMD Radeon AI PRO R9700 (Windows 11) 上把 ComfyUI 切到 GPU（原生 ROCm）的可复现脚本。

.DESCRIPTION
  路线：AMD 官方多架构 PyTorch wheel（stable.repo.amd.com）里的 torch[device-gfx1201]，wheel 自带
  gfx1201 kernel 与 ROCm 运行时，不需要单独安装 HIP SDK。
  隔离原则：
    - 只写 -Target（默认 G:\ComfyUI-ROCm），绝不修改 -CpuSource（默认 G:\ComfyUI-CPU）；
    - GPU 实例默认跑 8191，CPU 实例的 8190 / 星巢 57301 一律不碰；
    - 模型优先用硬链接（同盘零拷贝），失败才提示手工复制。
  幂等：重复运行只补缺失步骤（目录/venv/torch/依赖/服务/基准），不会重装已有的东西。

.PARAMETER Target
  GPU 工作目录，默认 G:\ComfyUI-ROCm

.PARAMETER CpuSource
  CPU 版 ComfyUI 源码目录（只读来源），默认 G:\ComfyUI-CPU\ComfyUI

.PARAMETER Port
  GPU ComfyUI 端口，默认 8191

.PARAMETER TorchSpec
  torch 安装规格，默认 "torch[device-gfx1201]==2.15.0+rocm10.1.0"。
  驱动升级后按 ROCm 兼容矩阵换版本；ROCm 10.2 需要 Adrenalin 26.11.2+。

.PARAMETER SkipInstall
  跳过 venv / torch / 依赖安装，只做自检、起服务、基准。

.PARAMETER Bench
  跑 512×512/4 步 与 1024×1024/20 步 基准并打印耗时（默认只跑 512 快检）。

.PARAMETER Stop
  停止本脚本管理的 GPU ComfyUI 实例（按 -Target\gpu-server.pid），不做其它事。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\try-amd-gpu.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\try-amd-gpu.ps1 -SkipInstall -Bench
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\try-amd-gpu.ps1 -Stop
#>
[CmdletBinding()]
param(
    [string]$Target = 'G:\ComfyUI-ROCm',
    [string]$CpuSource = 'G:\ComfyUI-CPU\ComfyUI',
    [int]$Port = 8191,
    [string]$TorchSpec = 'torch[device-gfx1201]==2.15.0+rocm10.1.0',
    [string]$Ckpt = 'animagine-xl-3.1.safetensors',
    [switch]$SkipInstall,
    [switch]$Bench,
    [switch]$Stop
)

$ErrorActionPreference = 'Stop'
$IndexUrl = 'https://stable.repo.amd.com/rocm/whl-next/'
$ComfyDir = Join-Path $Target 'ComfyUI'
$VenvDir = Join-Path $Target 'venv'
$Py = Join-Path $VenvDir 'Scripts\python.exe'
$Log = Join-Path $Target 'comfyui-gpu.log'
$PidFile = Join-Path $Target 'gpu-server.pid'

function Write-Step([string]$msg) { Write-Host "`n=== $msg ===" -ForegroundColor Cyan }
function Write-Ok([string]$msg) { Write-Host "  ✔ $msg" -ForegroundColor Green }
function Write-Warn2([string]$msg) { Write-Host "  ! $msg" -ForegroundColor Yellow }
function Write-Fail([string]$msg) { Write-Host "  ✘ $msg" -ForegroundColor Red }

function Get-ServerPid {
    if (Test-Path $PidFile) {
        $raw = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($raw -match '^\d+$') { return [int]$raw }
    }
    return $null
}

function Test-PortOpen([int]$p) {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue)
}

# ---------------------------------------------------------------- -Stop
if ($Stop) {
    Write-Step "停止 GPU ComfyUI（端口 $Port）"
    $pid_ = Get-ServerPid
    if ($pid_ -and (Get-Process -Id $pid_ -ErrorAction SilentlyContinue)) {
        # venv 的 python.exe 会再拉起子进程，必须连子进程一起停，否则端口仍被占
        $children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$pid_" -ErrorAction SilentlyContinue
        foreach ($ch in $children) { if ($ch.ProcessId) { Stop-Process -Id $ch.ProcessId -Force -ErrorAction SilentlyContinue } }
        Stop-Process -Id $pid_ -Force -ErrorAction SilentlyContinue
        Write-Ok "已停止脚本启动的 GPU 实例（pid=$pid_ + $($children.Count) 个子进程；8190 的 CPU 实例不受影响）"
    }
    else {
        $conn = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($conn) {
            # 用命令行判定是不是我们的 GPU 实例（venv 的 python.exe 进程 Path 指向基础解释器，不能靠 Path 判断）
            $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction SilentlyContinue
            $cmdline = if ($procInfo) { [string]$procInfo.CommandLine } else { '' }
            if ($cmdline -match [regex]::Escape($Target) -and $cmdline -match 'main\.py') {
                Stop-Process -Id $conn.OwningProcess -Force
                Write-Ok "已停止端口 $Port 上的 GPU ComfyUI（pid=$($conn.OwningProcess)）"
            }
            else {
                Write-Warn2 "端口 $Port 被别的进程占用（pid=$($conn.OwningProcess)，非 $Target 的 ComfyUI），不动它"
            }
        }
        else { Write-Ok "端口 $Port 没有在跑" }
    }
    if (Test-Path $PidFile) { Remove-Item $PidFile -Force }
    return
}

# ---------------------------------------------------------------- 0. 前置检查
Write-Step "0. 前置检查"
$gpus = Get-CimInstance Win32_VideoController | Where-Object { $_.Name -match 'AMD|Radeon' }
$r9700 = $gpus | Where-Object { $_.Name -match 'R9700' }
if ($r9700) { Write-Ok "检测到 $($r9700.Name)（驱动 $($r9700.DriverVersion)，$($r9700.DriverDate.ToString('yyyy-MM-dd'))）" }
else { Write-Warn2 "没检测到 R9700；本脚本仍会尝试，但 torch 可能拿不到 gfx1201 设备" }

if (-not (Test-Path $CpuSource)) { throw "CPU 版 ComfyUI 源码不存在：$CpuSource（用 -CpuSource 指定）" }
if (-not (Test-Path $ComfyDir)) {
    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    Write-Ok "已创建 $Target"
}
$free = (Get-Volume -DriveLetter ($Target.Substring(0, 1))).SizeRemaining / 1GB
if ($free -lt 8) { Write-Warn2 "$($Target.Substring(0,1)): 只剩 $([math]::Round($free,1)) GB，装 venv（约 6GB）可能不够" }
else { Write-Ok "$($Target.Substring(0,1)): 空闲 $([math]::Round($free,1)) GB" }

if (Test-PortOpen 8190) { Write-Ok "8190 上的 CPU 实例在线（本脚本不会动它）" }
if (Test-PortOpen 57301) { Write-Ok "星巢 57301 在线（本脚本不会动它）" }
if (Test-PortOpen $Port) { Write-Warn2 "端口 $Port 已占用，后面对 /system_stats 的校验会直接复用该实例" }

# ---------------------------------------------------------------- 1. ComfyUI 源码
Write-Step "1. ComfyUI 源码（$ComfyDir）"
if (Test-Path (Join-Path $ComfyDir 'main.py')) {
    Write-Ok "已存在，跳过克隆（如需重来请手工删除 $ComfyDir）"
}
else {
    git clone --local $CpuSource $ComfyDir
    if ($LASTEXITCODE -ne 0) { throw "git clone 失败（退出码 $LASTEXITCODE）" }
    Write-Ok "已从 $CpuSource 克隆（同一 commit，CPU 目录只读）"
}

# ---------------------------------------------------------------- 2. 模型硬链接
Write-Step "2. 模型（硬链接，零拷贝）"
$ckptDir = Join-Path $ComfyDir 'models\checkpoints'
New-Item -ItemType Directory -Force -Path $ckptDir | Out-Null
$srcCkpt = Join-Path $CpuSource "models\checkpoints\$Ckpt"
$dstCkpt = Join-Path $ckptDir $Ckpt
if (Test-Path $dstCkpt) { Write-Ok "已存在 $Ckpt" }
elseif (Test-Path $srcCkpt) {
    try { New-Item -ItemType HardLink -Path $dstCkpt -Target $srcCkpt | Out-Null; Write-Ok "已硬链接 $Ckpt（同盘不额外占空间）" }
    catch { Write-Warn2 "硬链接失败：$($_.Exception.Message)；请手工复制 $srcCkpt 到 $ckptDir" }
}
else { Write-Warn2 "CPU 目录没有 $Ckpt，跳过（基准会失败，请把模型放进 $ckptDir）" }

# ---------------------------------------------------------------- 3. venv
Write-Step "3. Python venv"
if (Test-Path $Py) { Write-Ok "venv 已存在：$(& $Py --version 2>&1)" }
elseif ($SkipInstall) { throw "venv 不存在但指定了 -SkipInstall" }
else {
    $sysPy = (Get-Command python -ErrorAction SilentlyContinue).Source
    if (-not $sysPy) { throw "找不到 python 命令；请先安装 64 位 Python 3.11/3.13 或手动指定" }
    & $sysPy -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) { throw "创建 venv 失败" }
    & $Py -m pip install --upgrade pip --quiet
    Write-Ok "已创建 venv：$(& $Py --version 2>&1)"
}

# ---------------------------------------------------------------- 4. torch (ROCm)
Write-Step "4. 安装 HIP 版 torch（$TorchSpec）"
if ($SkipInstall) { Write-Ok "-SkipInstall：跳过" }
else {
    $probe = & $Py -c "import torch;print(torch.__version__)" 2>$null
    if ($LASTEXITCODE -eq 0 -and $probe -match 'rocm') { Write-Ok "已安装：$probe" }
    else {
        Write-Host "  下载约 1.6 GB，安装后 venv 约 5.6 GB，请耐心等待…" -ForegroundColor DarkGray
        & $Py -m pip install --index-url $IndexUrl $TorchSpec
        if ($LASTEXITCODE -ne 0) { throw "torch 安装失败；核对驱动/ROCm 版本是否匹配（见 docs/modules/amd-gpu.md §3.2）" }
        Write-Ok "torch 安装完成"
    }
}

# ---------------------------------------------------------------- 5. ComfyUI 依赖
$reqGpu = Join-Path $Target 'requirements-gpu.txt'
if ($SkipInstall) { Write-Ok "-SkipInstall：跳过依赖安装" }
elseif (-not (Test-Path $reqGpu)) {
    Write-Step "5. ComfyUI 依赖（PyPI，排除 torch/torchvision/torchaudio 防止覆盖 ROCm 版）"
    Get-Content (Join-Path $ComfyDir 'requirements.txt') |
        Where-Object { $_ -notmatch '^\s*(torch|torchvision|torchaudio)\s*$' } |
        Set-Content -Path $reqGpu -Encoding ascii
    & $Py -m pip install -r $reqGpu --index-url https://pypi.org/simple
    if ($LASTEXITCODE -ne 0) { throw "ComfyUI 依赖安装失败" }
    Write-Ok "依赖安装完成（torchvision 走 PyPI；ComfyUI 不 import 它，不影响出图）"
}
else { Write-Ok "依赖清单已存在：$reqGpu（跳过）" }

# ---------------------------------------------------------------- 6. torch 自检
Write-Step "6. torch / GPU 自检"
$probeCode = @'
import torch
print("torch", torch.__version__, "hip", getattr(torch.version, "hip", None), "is_available", torch.cuda.is_available())
assert torch.cuda.is_available(), "torch.cuda.is_available() = False：驱动与 wheel 版本不匹配？"
for i in range(torch.cuda.device_count()):
    p = torch.cuda.get_device_properties(i)
    print(f"  [{i}] {p.name} gcn={getattr(p,'gcnArchName','?')} vram={p.total_memory/1024**3:.1f}GiB")
x = torch.randn(4096, 4096, device="cuda", dtype=torch.float16)
_ = x @ x
print("matmul ok")
'@
$probePath = Join-Path $Target 'gpu_probe.py'
Set-Content -Path $probePath -Value $probeCode -Encoding UTF8
& $Py $probePath
if ($LASTEXITCODE -ne 0) { throw "GPU 自检失败（见 docs/modules/amd-gpu.md §6 踩坑记录）" }
Write-Ok "GPU 自检通过"

# ---------------------------------------------------------------- 7. 起服务
Write-Step "7. 启动 ComfyUI（端口 $Port）"
if (Test-PortOpen $Port) {
    Write-Ok "端口 $Port 已在监听，复用现有实例"
}
else {
    $env:HIP_VISIBLE_DEVICES = '0'    # 只暴露 R9700，屏蔽 gfx1036 核显
    $env:PYTHONUNBUFFERED = '1'       # 否则 stdout 重定向到日志文件时会被缓冲，看不到启动/采样日志
    $errLog = Join-Path $Target 'comfyui-gpu.err.log'
    $proc = Start-Process -FilePath $Py `
        -ArgumentList @('main.py', '--listen', '127.0.0.1', '--port', "$Port", '--use-pytorch-cross-attention') `
        -WorkingDirectory $ComfyDir -RedirectStandardOutput $Log -RedirectStandardError $errLog `
        -PassThru -WindowStyle Hidden
    Set-Content -Path $PidFile -Value $proc.Id -Encoding ascii
    Write-Ok "已启动 pid=$($proc.Id)，日志 $Log"
    $deadline = (Get-Date).AddSeconds(180)
    $up = $false
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 3
        try { $null = Invoke-RestMethod "http://127.0.0.1:$Port/system_stats" -TimeoutSec 5; $up = $true; break } catch { }
    }
    if (-not $up) {
        Write-Warn2 "180s 内没起来，日志尾部："
        if (Test-Path $Log) { Get-Content $Log -Tail 25 }
        throw "ComfyUI 启动失败"
    }
}

# ---------------------------------------------------------------- 8. 设备校验
Write-Step "8. /system_stats 设备校验"
$ss = Invoke-RestMethod "http://127.0.0.1:$Port/system_stats" -TimeoutSec 20
$dev = $ss.devices | Select-Object -First 1
Write-Host ("  ComfyUI {0} / torch {1}" -f $ss.system.comfyui_version, $ss.system.pytorch_version)
Write-Host ("  device[0]: name={0} type={1} vram={2:N1} GiB" -f $dev.name, $dev.type, ($dev.vram_total / 1GB))
if ($dev.type -ne 'cuda' -or $dev.name -notmatch 'R9700') {
    Write-Fail "设备类型/名称不符合预期（期望 type=cuda 且 name 含 R9700）"
    throw "GPU 未正确暴露给 ComfyUI"
}
Write-Ok "ComfyUI 已跑在 R9700 上（type=cuda）"

# ---------------------------------------------------------------- 9. 基准
# 注意：每次必须换 seed，否则 ComfyUI 的节点级缓存会让第二次同 seed 请求直接命中缓存（假提速）
function Invoke-ComfyRun([int]$w, [int]$h, [int]$steps, [int]$seed = 95) {
    $body = @{
        client_id = 'starnest-try-amd-gpu'
        prompt    = @{
            '1' = @{ class_type = 'CheckpointLoaderSimple'; inputs = @{ ckpt_name = $Ckpt } }
            '2' = @{ class_type = 'CLIPTextEncode'; inputs = @{ text = 'masterpiece, best quality, 1girl, solo, cherry blossoms, school uniform, outdoors'; clip = @('1', 1) } }
            '3' = @{ class_type = 'CLIPTextEncode'; inputs = @{ text = 'lowres, bad anatomy, text, watermark, worst quality'; clip = @('1', 1) } }
            '4' = @{ class_type = 'EmptyLatentImage'; inputs = @{ width = $w; height = $h; batch_size = 1 } }
            '5' = @{ class_type = 'KSampler'; inputs = @{ seed = $seed; steps = $steps; cfg = 7.0; sampler_name = 'euler'; scheduler = 'normal'; denoise = 1.0; model = @('1', 0); positive = @('2', 0); negative = @('3', 0); latent_image = @('4', 0) } }
            '6' = @{ class_type = 'VAEDecode'; inputs = @{ samples = @('5', 0); vae = @('1', 2) } }
            '7' = @{ class_type = 'SaveImage'; inputs = @{ filename_prefix = 'try_amd_gpu'; images = @('6', 0) } }
        }
    } | ConvertTo-Json -Depth 10
    $t0 = Get-Date
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/prompt" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 60
    if (-not $res.prompt_id) { throw "提交失败：$($res | ConvertTo-Json -Depth 6 -Compress)" }
    while (((Get-Date) - $t0).TotalSeconds -lt 1800) {
        Start-Sleep -Seconds 1
        $hist = Invoke-RestMethod "http://127.0.0.1:$Port/history/$($res.prompt_id)" -TimeoutSec 20
        $entry = $hist.($res.prompt_id)
        if ($entry) {
            if ($entry.status.status_str -eq 'error') { throw "执行失败：$($entry.status | ConvertTo-Json -Depth 6 -Compress)" }
            if ($entry.outputs) { return [math]::Round(((Get-Date) - $t0).TotalSeconds, 1) }
        }
    }
    throw "超时（1800s）"
}

Write-Step "9. 出图基准（模型 $Ckpt）"
$t512 = Invoke-ComfyRun 512 512 4 95
Write-Ok "512×512 / 4 步：$t512 s（首次含模型加载，慢属正常）"
$t512b = Invoke-ComfyRun 512 512 4 96
Write-Ok "512×512 / 4 步（模型已加载）：$t512b s"
if ($Bench) {
    $t1024 = Invoke-ComfyRun 1024 1024 20 103
    Write-Ok "1024×1024 / 20 步：$t1024 s"
    $t1024b = Invoke-ComfyRun 1024 1024 20 104
    Write-Ok "1024×1024 / 20 步（模型已加载）：$t1024b s"
    Write-Host "`n  CPU 对照（文档记录，同机同模型）：512²/4 步 59.9s、1024²/20 步 731s" -ForegroundColor DarkGray
}

# ---------------------------------------------------------------- 10. 收尾
Write-Step "10. 完成"
Write-Host @"
  GPU ComfyUI : http://127.0.0.1:$Port   （设备 $($dev.name)）
  日志        : $Target\comfyui-gpu.err.log  （ComfyUI 的 INFO/采样进度走 stderr；comfyui-gpu.log 可能为空）
  停止        : powershell -File scripts\try-amd-gpu.ps1 -Stop
  接入星巢    : 设置 → 模型与厂商 → ComfyUI → Base URL 改成 http://127.0.0.1:$Port
  注意        : 8190 的 CPU 实例与 57301 星巢全程未被改动
"@ -ForegroundColor Gray
