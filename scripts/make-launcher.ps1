# StarNest one-click launcher builder (ASCII-only on purpose: PS 5.1 mis-reads
# BOM-less UTF-8 scripts that contain Chinese text).
#
# Builds scripts/launcher/StarNestLauncher.cs into:
#   dist-desktop\StarNest-launcher.exe   (文件名用英文，避免个别工具对中文路径的兼容问题)
#
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\make-launcher.ps1
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$src = Join-Path $repo 'scripts\launcher\StarNestLauncher.cs'
$outDir = Join-Path $repo 'dist-desktop'
$out = Join-Path $outDir 'StarNest-launcher.exe'
$icon = Join-Path $repo 'apps\desktop\build\icon.ico'

if (-not (Test-Path $src)) { throw "launcher source missing: $src" }
New-Item -ItemType Directory -Force $outDir | Out-Null

$cscCandidates = @(
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) { throw 'csc.exe not found (.NET Framework 4.x required)' }

$args = @('/nologo', '/target:exe', '/platform:anycpu', '/optimize+', "/out:$out", $src)
if (Test-Path $icon) { $args = @('/win32icon:' + $icon) + $args }

Write-Host ">>> compiling with $csc"
& $csc $args
if ($LASTEXITCODE -ne 0) { throw "csc failed: $LASTEXITCODE" }
Write-Host (">>> built: $out (" + [math]::Round((Get-Item $out).Length / 1KB, 0) + " KB)")

# 桌面快捷方式（双击即启动；已存在则覆盖）
try {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $lnk = Join-Path $desktop 'StarNest.lnk'
  $shell = New-Object -ComObject WScript.Shell
  $sc = $shell.CreateShortcut($lnk)
  $sc.TargetPath = $out
  $sc.WorkingDirectory = $repo
  $sc.IconLocation = if (Test-Path $icon) { $icon } else { $out }
  $sc.Description = 'StarNest workbench launcher'
  $sc.Save()
  Write-Host ">>> shortcut: $lnk"
} catch {
  Write-Host ">>> shortcut skipped: $($_.Exception.Message)"
}
