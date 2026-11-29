# 九州风神（DeepCool / JZFS）水冷屏 + R9700 功耗修复
#
# 症状（2026-11-27）：
#   1) 水冷屏（LM-Series）不亮：display-service 日志反复 `query monitors list size is 0`，
#      WmiMonitorID 里只有 PG27UQR，JZFS 虚拟显示器没挂上（11:27 蓝屏重启后有 9 条
#      Configuration-Change-Monitor，显示器拓扑被重建过）。
#   2) 控制台读不到 R9700 功耗：SensorWorker 用的是 HWiNFO Engine SDK **8.22**，
#      日志里 gpuInfo 只到 `"name": "AMD"`（认得出 32GB 显存，认不出型号/功耗），
#      而 HWiNFO 8.60 主程序能完整读到 TBP 35.48W / 最大功率 54.139W → 硬件没问题。
#
# 本脚本做三件事（全部可回滚）：
#   A. 重启 JZFS Display Service，必要时 pnputil 重启虚拟显示设备，再看 WmiMonitorID 是否出现水冷屏
#   B. 重启 JZFS Sensor Bridge Service（让传感器引擎重新初始化）
#   C. 打印 HWiNFO 共享内存设置状态（若要修 R9700 功耗，见报告里的三个方案）
#
# 用法（右键「终端 / PowerShell → 以管理员身份运行」）：
#   powershell -ExecutionPolicy Bypass -File "G:\GPT_prj\ai\scripts\system\fix-deepcool.ps1"
#   powershell -ExecutionPolicy Bypass -File "G:\GPT_prj\ai\scripts\system\fix-deepcool.ps1" -RestartApp
#
param(
  [switch]$RestartApp   # 顺便重启 DeepCool 控制台进程
)

$ErrorActionPreference = 'Continue'
$log = Join-Path $env:USERPROFILE ("deepcool-fix-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
function Say($m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m
  Write-Host $line
  Add-Content -Path $log -Value $line -Encoding UTF8
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host "❌ 需要管理员权限：右键 PowerShell → 以管理员身份运行。" -ForegroundColor Red
  exit 1
}

Say "日志：$log"

# ---------------------------------------------------------------- 诊断快照
Say "—— 修复前快照 ——"
foreach ($svc in 'JZFS Display Service', 'JZFS Sensor Bridge Service') {
  $s = Get-Service -Name $svc -ErrorAction SilentlyContinue
  Say ("服务 {0}：{1} / {2}" -f $svc, $s.Status, (Get-CimInstance Win32_Service -Filter "Name='$svc'").StartMode)
}
$dev = Get-PnpDevice -InstanceId 'SWD\JZFSDISPLAYDRIVER\JZFS-DISPLAY' -ErrorAction SilentlyContinue
Say ("虚拟显示设备：{0}（Problem={1}）" -f $dev.Status, $dev.Problem)

# ---------------------------------------------------------------- A. 修水冷屏
Say "—— A. 重启 JZFS Display Service ——"
try {
  Restart-Service -Name 'JZFS Display Service' -Force -ErrorAction Stop
  Say "✓ 已重启 JZFS Display Service"
} catch {
  Say "✗ 重启失败：$($_.Exception.Message)"
}
Start-Sleep -Seconds 6

function Get-MonitorNames {
  Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorID -ErrorAction SilentlyContinue | ForEach-Object {
    $n = ($_.UserFriendlyName | Where-Object { $_ -ne 0 } | ForEach-Object { [char]$_ }) -join ''
    if ($n) { $n }
  }
}
$monitors = Get-MonitorNames
Say ("当前显示器：{0}" -f (($monitors | Sort-Object -Unique) -join ', '))
$hasJzfs = $monitors | Where-Object { $_ -match 'LM-|JZFS|DeepCool' }

if (-not $hasJzfs) {
  Say "未发现水冷屏 → 尝试 pnputil 重启虚拟显示设备"
  & pnputil /restart-device "SWD\JZFSDISPLAYDRIVER\JZFS-DISPLAY" 2>&1 | ForEach-Object { Say "  $_" }
  Start-Sleep -Seconds 6
  Restart-Service -Name 'JZFS Display Service' -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 6
  $monitors = Get-MonitorNames
  Say ("重启设备后显示器：{0}" -f (($monitors | Sort-Object -Unique) -join ', '))
  $hasJzfs = $monitors | Where-Object { $_ -match 'LM-|JZFS|DeepCool' }
}

if ($hasJzfs) {
  Say "✓ 水冷屏已出现在显示器列表：$hasJzfs"
  Say "  若屏仍黑：Windows 设置 → 显示 → 多显示器 → 「检测」，或按 Win+P 选「扩展」后把水冷屏拖成第二块。"
} else {
  Say "✗ 水冷屏仍未出现。下一步：重装 DeepCool 软件（会重装 oem21.inf 驱动并重建虚拟显示设备），"
  Say "  或在设备管理器手动「禁用 → 启用」JZFSDisplayDriver Device。"
}

# ---------------------------------------------------------------- B. 重启传感器服务
Say "—— B. 重启 JZFS Sensor Bridge Service ——"
try {
  Restart-Service -Name 'JZFS Sensor Bridge Service' -Force -ErrorAction Stop
  Say "✓ 已重启 JZFS Sensor Bridge Service"
} catch {
  Say "✗ 重启失败：$($_.Exception.Message)"
}
Start-Sleep -Seconds 8

$dll = 'C:\Program Files\DeepCool\resources\service\x64\sensor-bridge\HWiNFO64.dll'
if (Test-Path $dll) {
  $v = (Get-Item $dll).VersionInfo.FileVersion
  Say ("DeepCool 内置 HWiNFO SDK：{0}（若能升到 8.29+ 才认 R9700 的功耗）" -f $v)
}

# ---------------------------------------------------------------- C. HWiNFO 共享内存状态
Say "—— C. HWiNFO 共享内存设置 ——"
$iniCandidates = @(
  (Join-Path $env:APPDATA 'HWiNFO64\HWiNFO64.INI'),
  (Join-Path $env:LOCALAPPDATA 'HWiNFO64\HWiNFO64.INI'),
  'C:\ProgramData\HWiNFO64\HWiNFO64.INI'
)
$found = $false
foreach ($ini in $iniCandidates) {
  if (Test-Path $ini) {
    $found = $true
    $shared = Select-String -Path $ini -Pattern '^(SharedMem\w*|SensorsSharedMemory|SharedMemorySupport)\s*=\s*(\d)' -ErrorAction SilentlyContinue
    Say ("INI：{0}" -f $ini)
    if ($shared) { $shared | ForEach-Object { Say ("  {0}" -f $_.Line.Trim()) } } else { Say "  未找到共享内存开关（HWiNFO 默认关闭）" }
  }
}
if (-not $found) {
  Say "未找到 HWiNFO64.INI。若你用便携版，INI 在 exe 同目录。"
  Say "操作：HWiNFO → Settings（设置）→ 勾选「Shared Memory Support / 共享内存支持」→ 保持 HWiNFO 后台运行 → 再跑一次本脚本的 B 段。"
}

# ---------------------------------------------------------------- 可选：重启控制台
if ($RestartApp) {
  Say "—— 重启 DeepCool 控制台 ——"
  Get-Process -Name 'DeepCool' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  Start-Process 'C:\Program Files\DeepCool\DeepCool.exe' -ErrorAction SilentlyContinue
  Say "已重启 DeepCool.exe"
}

Say "完成。把本日志（$log）发我，我按结果判断是否需要换 SDK dll 或重装。"
