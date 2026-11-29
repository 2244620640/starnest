# StarNest desktop packaging (full version) -- ASCII-only on purpose:
# PS 5.1 mis-reads BOM-less UTF-8 scripts that contain Chinese text.
#
# Produces (in dist-desktop\):
#   win-unpacked\StarNest.exe        <- runnable folder build (fastest start)
#   StarNest-Portable-0.2.0.exe      <- single-file portable (copy anywhere)
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\package-desktop.ps1            # unpacked + portable
#   powershell -ExecutionPolicy Bypass -File scripts\package-desktop.ps1 -DirOnly   # unpacked only (fast)
#   powershell -ExecutionPolicy Bypass -File scripts\package-desktop.ps1 -Setup     # also NSIS installer
#
# Notes for this machine (China network / corporate TLS):
#   * electron binary is NOT auto-downloaded by pnpm (cert chain). It is installed by
#     unpacking https://npmmirror.com/mirrors/electron/<ver>/electron-v<ver>-win32-x64.zip
#     into node_modules\electron\dist (see docs/DESKTOP-BUILD.md).
#   * NODE_OPTIONS=--use-system-ca is required or electron-builder fails on TLS.
#   * ELECTRON_RUN_AS_NODE must be removed before running the packaged app, otherwise
#     Electron behaves like plain node and exits immediately.
[CmdletBinding()]
param(
  [switch]$DirOnly,
  [switch]$Setup,
  [switch]$SkipBundle
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $repo

$nodeCandidates = @(
  (Get-Command node -ErrorAction SilentlyContinue).Source,
  (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe')
) | Where-Object { $_ -and (Test-Path $_) }
$node = $nodeCandidates | Select-Object -First 1
if (-not $node) { throw 'node.exe not found' }
Write-Host ">>> node: $node"

if (-not (Test-Path 'node_modules\electron\dist\electron.exe')) {
  throw 'electron binary missing: unpack electron zip into node_modules\electron\dist first (docs\DESKTOP-BUILD.md)'
}

# 1. bundle backend + web
if (-not $SkipBundle) {
  Write-Host '>>> bundling backend (dist/server/server.mjs) + web'
  & $node scripts/build-desktop.mjs
  if ($LASTEXITCODE -ne 0) { throw "build-desktop.mjs failed: $LASTEXITCODE" }
}

# 2. electron-builder
$env:NODE_OPTIONS = '--use-system-ca'
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
$builder = Join-Path $repo 'node_modules\electron-builder\cli.js'

$targets = @('--dir')
if (-not $DirOnly) { $targets += @('portable') }
if ($Setup) { $targets += @('nsis') }

foreach ($t in $targets) {
  $isDir = $t -eq '--dir'
  $args = @($builder) + @('--win') + @($t) + @('--config', 'apps/desktop/electron-builder.yml')
  if ($isDir) { $args = @($builder, '--win', '--dir', '--config', 'apps/desktop/electron-builder.yml') }
  Write-Host ">>> electron-builder $t"
  & $node @args
  if ($LASTEXITCODE -ne 0) { throw "electron-builder $t failed: $LASTEXITCODE" }
}

Write-Host ''
Write-Host '>>> artifacts:'
Get-ChildItem (Join-Path $repo 'dist-desktop') -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Length -gt 1MB } |
  ForEach-Object { Write-Host ("    {0,8:N1} MB  {1}" -f ($_.Length / 1MB), $_.Name) }
Write-Host '>>> unpacked: dist-desktop\win-unpacked\StarNest.exe'
