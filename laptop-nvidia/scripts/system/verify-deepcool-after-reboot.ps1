# 九州风神水冷屏 · 重启后验收（只读，普通权限即可）
#
# 用途：`fix-deepcool.ps1` 里 pnputil 提示「需要重新启动系统才能完成配置操作」，
#       重启后跑本脚本，一次性确认：
#         1) 水冷屏的虚拟显示器有没有回到系统显示器列表
#         2) display-service 还在不在报 `query monitors list size is 0`
#         3) DeepCool 内置 HWiNFO SDK 版本（是否已 >= 8.29，能否认 R9700 功耗）
#         4) HWiNFO（便携版）的 INI 位置，方便开「共享内存支持」
#
# 用法：powershell -ExecutionPolicy Bypass -File "G:\GPT_prj\ai\scripts\system\verify-deepcool-after-reboot.ps1"

$ErrorActionPreference = 'Continue'
$out = Join-Path $env:USERPROFILE ("deepcool-verify-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
function Say($m) {
  Write-Host $m
  Add-Content -Path $out -Value $m -Encoding UTF8
}

Say "===== 九州风神水冷屏 · 重启后验收 ($(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')) ====="
Say ("系统启动时间：{0}（开机已 {1} 分钟）" -f (Get-CimInstance Win32_OperatingSystem).LastBootUpTime, [math]::Round(((Get-Date) - (Get-CimInstance Win32_OperatingSystem).LastBootUpTime).TotalMinutes, 0))

# ---------------------------------------------------------------- 1. 显示器列表
Say "`n—— 1. 显示器列表 ——"
$mons = @()
Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorID -ErrorAction SilentlyContinue | ForEach-Object {
  $n = ($_.UserFriendlyName | Where-Object { $_ -ne 0 } | ForEach-Object { [char]$_ }) -join ''
  $mons += [pscustomobject]@{ Name = $n; Active = $_.Active; Instance = $_.InstanceName }
}
if ($mons.Count) {
  $mons | ForEach-Object { Say ("  {0}（Active={1}）" -f $_.Name, $_.Active) }
} else {
  Say "  未读到任何显示器（WmiMonitorID 为空）"
}
$jz = $mons | Where-Object { $_.Name -match 'LM-|JZFS|DeepCool' }
if ($jz) {
  Say "`n  ✅ 水冷屏已出现在系统显示器列表：$($jz.Name -join ', ')"
} else {
  Say "`n  ❌ 水冷屏仍未出现（当前只有：$(($mons.Name | Sort-Object -Unique) -join ', ')）"
}

# ---------------------------------------------------------------- 2. display-service 状态
Say "`n—— 2. JZFS Display Service / 最近日志 ——"
$svc = Get-Service -Name 'JZFS Display Service' -ErrorAction SilentlyContinue
Say ("  服务：{0} / {1}" -f $svc.Status, (Get-CimInstance Win32_Service -Filter "Name='JZFS Display Service'").StartMode)
$dev = Get-PnpDevice -InstanceId 'SWD\JZFSDISPLAYDRIVER\JZFS-DISPLAY' -ErrorAction SilentlyContinue
Say ("  设备：{0}（Problem={1}）" -f $dev.Status, $dev.Problem)
$dlog = 'C:\Program Files\DeepCool\resources\service\x64\display-service\logs-server\app_' + (Get-Date -Format 'yyyy-MM-dd') + '.log'
if (Test-Path $dlog) {
  Say "  最近 8 行："
  Get-Content $dlog -Tail 8 -Encoding UTF8 | ForEach-Object { Say "    $_" }
  $zero = Select-String -Path $dlog -Pattern 'query monitors list size is 0' -ErrorAction SilentlyContinue | Select-Object -Last 1
  if ($zero) { Say ("  最后一次「monitors=0」：{0}" -f $zero.Line.Substring(0, [Math]::Min(60, $zero.Line.Length))) }
}

# ---------------------------------------------------------------- 3. HWiNFO SDK 版本
Say "`n—— 3. DeepCool 内置 HWiNFO SDK ——"
$dll = 'C:\Program Files\DeepCool\resources\service\x64\sensor-bridge\HWiNFO64.dll'
if (Test-Path $dll) {
  $v = (Get-Item $dll).VersionInfo.FileVersion
  Say ("  HWiNFO64.dll = {0}" -f $v)
  if ($v -match '8,\s*(2[9]|[3-9]\d)') { Say "  ✅ 版本已 >= 8.29，应当能识别 R9700" }
  else { Say "  ⚠️ 仍是 8.22：读不到 R9700 功耗，需要升级 DeepCool 或用 HWiNFO 共享内存方案" }
}

# ---------------------------------------------------------------- 4. 找 HWiNFO 便携版 INI
Say "`n—— 4. HWiNFO 配置位置（要开「共享内存支持」）——"
$found = $false
$roots = @("$env:USERPROFILE\Downloads", "$env:USERPROFILE\Desktop", "$env:USERPROFILE\Documents", 'G:\', 'D:\')
foreach ($r in $roots) {
  if (-not (Test-Path $r)) { continue }
  Get-ChildItem $r -Filter 'HWiNFO64*' -Recurse -Depth 3 -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Extension -in '.EXE', '.INI', '.exe', '.ini' } |
    Select-Object -First 4 | ForEach-Object {
      Say ("  {0}  （{1}）" -f $_.FullName, $_.LastWriteTime)
      $found = $true
    }
}
foreach ($ini in @(
  (Join-Path $env:APPDATA 'HWiNFO64\HWiNFO64.INI'),
  (Join-Path $env:LOCALAPPDATA 'HWiNFO64\HWiNFO64.INI'),
  'C:\ProgramData\HWiNFO64\HWiNFO64.INI'
)) {
  if (Test-Path $ini) {
    Say ("  配置：{0}" -f $ini)
    Select-String -Path $ini -Pattern 'Shared' -ErrorAction SilentlyContinue | ForEach-Object { Say ("    {0}" -f $_.Line.Trim()) }
    $found = $true
  }
}
if (-not $found) { Say "  没找到 HWiNFO；需要时打开 HWiNFO → 设置 → 勾「Shared Memory Support」" }

Say "`n结论："
if ($jz) { Say "  ✅ 屏已恢复，打开 DeepCool 控制台确认亮度/内容正常。" }
else { Say "  ❌ 屏仍未恢复 → 下一步重装 DeepCool 软件（会重装 oem21.inf 并重建虚拟显示设备）。" }
Say ("日志已保存：{0}" -f $out)
