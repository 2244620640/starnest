# 星巢 · 开机自启精简（管理员版）
#
# 背景：2026-11-27 排查开机卡顿 / 蓝屏（0x0000001E）。用户级自启已在普通权限下清理完毕
#      （HKCU Run 的 OneDrive / SakuraCat / WallpaperEngine / Edge 预启动、启动文件夹的
#      dsh-translate-shim / Ollama、用户计划任务 OneDrive+QwenUbuntu-Keepalive）。
#      本脚本处理需要管理员权限的部分：AMD 计划任务 + 非必要第三方自动服务。
#
# 用法（右键「以管理员身份运行 PowerShell」，或在本文件目录执行）：
#   powershell -ExecutionPolicy Bypass -File disable-autostart.ps1 -WhatIf   # 只预览
#   powershell -ExecutionPolicy Bypass -File disable-autostart.ps1           # 实际执行
#
# 原则：
#   - 只动「明确非必要」的第三方：更新器、聊天/沙箱壳、未知应用、工业相机日志。
#   - 绝不动：远程控制（GameViewer / Parsec）、硬件控制（DeepCool JZFS / MSI Center /
#     FanControl / LightKeeper）、音频（Realtek / AMDNoiseSuppression）、显卡、
#     以及任何 C:\Windows\ 下的驱动与系统服务、WSLService。
#   - 每步写入日志，便于回滚。

param(
  [switch]$WhatIf
)

$ErrorActionPreference = 'Continue'
$log = Join-Path $env:USERPROFILE "dsh-autostart-$(Get-Date -Format yyyyMMdd-HHmmss).log"
function Say($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $msg
  Write-Host $line
  Add-Content -Path $log -Value $line -Encoding UTF8
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host "❌ 需要管理员权限。请右键 PowerShell → 以管理员身份运行，再执行本脚本。" -ForegroundColor Red
  exit 1
}

Say "日志：$log"
Say ("模式：{0}" -f ($(if ($WhatIf) { '预览（不改动）' } else { '实际执行' })))

# ---------------------------------------------------------------- 1. AMD 计划任务
$amdTasks = @('StartCN', 'StartDVR', 'StartCNBM')
foreach ($t in $amdTasks) {
  $task = Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
  if (-not $task) { Say "跳过计划任务 $t（不存在）"; continue }
  if ($task.State -eq 'Disabled') { Say "计划任务 $t 已是 Disabled"; continue }
  if ($WhatIf) { Say "[预览] 禁用计划任务 $t"; continue }
  try {
    Disable-ScheduledTask -TaskName $t -ErrorAction Stop | Out-Null
    Say "✓ 已禁用计划任务 $t（AMD Software 后台通知/录制；驱动本身不受影响）"
  } catch {
    Say "✗ 禁用计划任务 $t 失败：$($_.Exception.Message)"
  }
}

# ---------------------------------------------------------------- 2. 非必要自动服务
# 说明：'Manual' = 需要时启动（更可逆）；'Disabled' = 完全不启动。
$services = @(
  @{ Name = 'com.sakuracat.app-core-service'; Mode = 'Disabled'; Why = 'SakuraCat 未知应用常驻服务' },
  @{ Name = 'CodexSandboxService.OpenAI.Codex'; Mode = 'Manual'; Why = 'OpenAI Codex 沙箱，用时再起' },
  @{ Name = 'MvLogServer'; Mode = 'Disabled'; Why = 'MVS 机器视觉日志服务（无工业相机时无用）' },
  @{ Name = 'OfficePLUS Service'; Mode = 'Manual'; Why = 'Office 插件服务，Word/Excel 会按需拉起' },
  @{ Name = 'ClickToRunSvc'; Mode = 'Manual'; Why = 'Office 点击即用，打开 Office 时自动启动' },
  @{ Name = 'edgeupdate'; Mode = 'Manual'; Why = 'Edge 更新器' },
  @{ Name = 'GoogleUpdaterService159.0.8140.0'; Mode = 'Manual'; Why = 'Google 更新器' },
  @{ Name = 'GoogleUpdaterInternalService159.0.8140.0'; Mode = 'Manual'; Why = 'Google 更新器（内部）' },
  @{ Name = 'QianwenUpdaterService1.0.0.10'; Mode = 'Manual'; Why = '通义千问更新器' },
  @{ Name = 'QianwenUpdaterInternalService1.0.0.10'; Mode = 'Manual'; Why = '通义千问更新器（内部）' }
)

foreach ($s in $services) {
  $svc = Get-Service -Name $s.Name -ErrorAction SilentlyContinue
  if (-not $svc) { Say "跳过服务 $($s.Name)（不存在）"; continue }
  $cim = Get-CimInstance Win32_Service -Filter "Name='$($s.Name)'" -ErrorAction SilentlyContinue
  if ($cim.StartMode -eq $s.Mode) { Say "服务 $($s.Name) 已是 $($s.Mode)"; continue }
  if ($WhatIf) { Say "[预览] $($s.Name): $($cim.StartMode) → $($s.Mode)（$($s.Why)）"; continue }
  try {
    Set-Service -Name $s.Name -StartupType $s.Mode -ErrorAction Stop
    if ($s.Mode -ne 'Manual' -and $svc.Status -eq 'Running') {
      Stop-Service -Name $s.Name -Force -ErrorAction SilentlyContinue
    }
    Say "✓ $($s.Name): $($cim.StartMode) → $($s.Mode)（$($s.Why)）"
  } catch {
    Say "✗ 修改 $($s.Name) 失败：$($_.Exception.Message)"
  }
}

# ---------------------------------------------------------------- 3. 明确保留（只打印，不改）
$keep = @(
  'GameViewerService', 'Parsec',                      # 远程控制
  'FanControl',                                        # 风扇曲线（散热必需）
  'JZFS Display Service', 'JZFS Sensor Bridge Service',# DeepCool 散热/显示控制
  'MSI_Center_Service', 'MSI_Case_Service', 'Mystic_Light_Service', 'LightKeeperService',
  'RtkAudUService', 'AMDNoiseSuppression',             # 音频驱动
  'WSLService',                                        # 本地模型（Qwen）按需
  'MDCoreSvc'                                          # Defender
)
Say "—— 以下保留（远程 / 硬件控制 / 驱动 / 系统）——"
foreach ($k in $keep) {
  $svc = Get-Service -Name $k -ErrorAction SilentlyContinue
  if ($svc) { Say ("  保留 {0}：{1} / {2}" -f $k, $svc.Status, (Get-CimInstance Win32_Service -Filter "Name='$k'").StartMode) }
}

Say "完成。回滚方法：把上面日志里每条 → 改回原 StartMode（Auto），计划任务用 Enable-ScheduledTask -TaskName StartCN。"
