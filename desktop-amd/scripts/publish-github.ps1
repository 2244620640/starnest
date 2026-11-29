<#
.SYNOPSIS
  把星巢仓库发布到 GitHub。

.DESCRIPTION
  两种发布方式：

  1) PAT 方式（推荐，能连建仓库一起做；本机 22 端口被封也能用，走 HTTPS）：
     先把 token 存到 .tmp\gh_token.txt（只写一行，不要贴在聊天里），然后：
       powershell -ExecutionPolicy Bypass -File scripts\publish-github.ps1 -Repo starnest -TokenFile .tmp\gh_token.txt
     只给仓库名时，owner 会自动从 token 的 /user 接口解析。
     加 -Private 建私有仓库；默认公开。
     脚本读完 token 会立即删除该文件；推送用一次性 URL，不会把 token 写进 .git/config。

  2) SSH 方式（仓库必须已在网页上建好）：
       powershell -ExecutionPolicy Bypass -File scripts\publish-github.ps1 -Repo owner/starnest

  3) 只验 SSH 公钥是否已添加：
       powershell -ExecutionPolicy Bypass -File scripts\publish-github.ps1 -Repo x/x -CheckOnly

.NOTES
  本机 22 端口被封，SSH 统一走 ssh.github.com:443（已写进 ~/.ssh/config）。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Repo,
  [string]$Remote = "origin",
  [switch]$Private,
  [string]$TokenFile = "",
  [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step([string]$text) { Write-Host ""; Write-Host "> $text" -ForegroundColor Cyan }
function Write-Ok([string]$text) { Write-Host "  OK  $text" -ForegroundColor Green }
function Write-Bad([string]$text) { Write-Host "  ERR $text" -ForegroundColor Red }

$owner = ""
if ($Repo -match '^([\w.-]+)/([\w.-]+)$') {
  $owner = $Matches[1]
  $name = $Matches[2]
} elseif ($Repo -match '^[\w.-]+$') {
  $name = $Repo
} else {
  Write-Bad "仓库名要写成 owner/name 或纯仓库名（例如 starnest）"
  exit 2
}

# ---------------------------------------------------------------- 1. PAT 方式
if ($TokenFile) {
  if (-not (Test-Path $TokenFile)) { Write-Bad ("找不到 token 文件：" + $TokenFile); exit 4 }
  $token = (Get-Content $TokenFile -Raw).Trim()
  Remove-Item $TokenFile -Force -ErrorAction SilentlyContinue
  if (-not $token) { Write-Bad "token 文件是空的"; exit 4 }
  Write-Ok "已读取 token 并删除临时文件"

  $apiHeaders = @{
    Authorization          = "Bearer " + $token
    Accept                 = "application/vnd.github+json"
    "X-GitHub-Api-Version" = "2022-11-28"
    "User-Agent"           = "starnest-publish"
  }

  if (-not $owner) {
    Write-Step "解析 GitHub 用户名"
    $me = Invoke-RestMethod -Uri "https://api.github.com/user" -Headers $apiHeaders
    $owner = $me.login
    Write-Ok ("账号：" + $owner)
  }

  Write-Step ("创建仓库 " + $owner + "/" + $name)
  $payload = @{
    name        = $name
    private     = [bool]$Private
    description = "StarNest - local private AI workbench (local models + vendor APIs + desktop companion)"
    auto_init   = $false
  } | ConvertTo-Json

  try {
    $resp = Invoke-RestMethod -Method Post -Uri "https://api.github.com/user/repos" -Headers $apiHeaders -Body $payload -ContentType "application/json"
    $vis = "public"
    if ($resp.private) { $vis = "private" }
    Write-Ok ("已创建：" + $resp.full_name + " (" + $vis + ")")
  } catch {
    $detail = $_.ErrorDetails.Message
    if ($detail -match 'already exists') {
      Write-Ok "仓库已存在，继续推送"
    } else {
      Write-Bad ("创建失败：" + $_.Exception.Message + " " + $detail)
      exit 5
    }
  }

  # 一次性 HTTPS URL 推送（token 不落盘、不进 .git/config）
  Write-Step "推送 main 分支（HTTPS + token，一次性）"
  $ephemeral = "https://x-access-token:" + $token + "@github.com/" + $owner + "/" + $name + ".git"
  # git 会把进度写 stderr，临时放宽 EAP，避免被当成终止错误
  $prevPushEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  git push $ephemeral "main:main" 2>&1 | ForEach-Object { Write-Host ("  " + $_) }
  $pushCode = $LASTEXITCODE
  $ErrorActionPreference = $prevPushEap
  if ($pushCode -ne 0) {
    Write-Bad "推送失败（若远端已有 README，先 git pull --rebase）"
    exit 6
  }
  Write-Ok "推送完成"

  # 远端留干净的 HTTPS 地址（不含 token），后续推送需要凭据或 SSH
  $clean = "https://github.com/" + $owner + "/" + $name + ".git"
  $existingRemotes = (git remote 2>$null | Out-String)
  if ($existingRemotes -match ("(?m)^" + [regex]::Escape($Remote) + "$")) {
    git remote set-url $Remote $clean
  } else {
    git remote add $Remote $clean
  }
  Write-Ok ("远端已配置：" + $Remote + " -> " + $clean + "（不含 token）")

  Write-Host ""
  Write-Host "--------------------------------------------" -ForegroundColor DarkGray
  Write-Host ("完成：https://github.com/" + $owner + "/" + $name) -ForegroundColor Green
  Write-Host "笔记本取源码：" -ForegroundColor Green
  Write-Host ("  git clone https://github.com/" + $owner + "/" + $name + ".git D:\StarNest") -ForegroundColor Gray
  Write-Host "（后续推送建议加 SSH 公钥，或把 token 交给凭据管理器）" -ForegroundColor DarkGray
  Write-Host "--------------------------------------------" -ForegroundColor DarkGray
  exit 0
}

# ---------------------------------------------------------------- 2. SSH 方式
$pubKeyPath = Join-Path $env:USERPROFILE ".ssh\id_ed25519.pub"
$pubKey = ""
if (Test-Path $pubKeyPath) { $pubKey = (Get-Content $pubKeyPath -Raw).Trim() }

if (-not $owner) {
  Write-Bad "SSH 方式必须写成 owner/name（owner 无法从 SSH 推断）"
  exit 2
}

Write-Step "检查 GitHub SSH 认证（443 端口）"
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$probeRaw = & ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -T git@github.com 2>&1
$ErrorActionPreference = $prevEap
$probe = ($probeRaw | Out-String)
$probeClean = (($probe -split "\r?\n") | Where-Object { $_ -match 'successfully authenticated|^Hi |Permission denied|Connection refused|Connection timed out' } | Select-Object -First 1)
if (-not $probeClean) { $probeClean = "(无输出)" }

if ($probe -notmatch 'successfully authenticated|Hi ') {
  Write-Bad ("SSH 认证未通过：" + $probeClean)
  Write-Host "  请把下面这行公钥加到 GitHub -> Settings -> SSH and GPG keys -> New SSH key：" -ForegroundColor Yellow
  if ($pubKey) { Write-Host ("  " + $pubKey) -ForegroundColor Yellow }
  else { Write-Host ("  （找不到 " + $pubKeyPath + "，先执行 ssh-keygen -t ed25519）") -ForegroundColor Yellow }
  exit 3
}
Write-Ok $probeClean.Trim()
if ($CheckOnly) {
  Write-Host "  -CheckOnly：SSH 认证正常，未做任何推送" -ForegroundColor Gray
  exit 0
}

$target = "git@github.com:" + $owner + "/" + $name + ".git"
Write-Step ("配置远端 " + $Remote + " -> " + $target)
$existing = (git remote 2>$null | Out-String)
if ($existing -match ("(?m)^" + [regex]::Escape($Remote) + "$")) {
  git remote set-url $Remote $target
} else {
  git remote add $Remote $target
}
git remote -v | Select-Object -First 2 | ForEach-Object { Write-Host ("  " + $_) }

Write-Step "推送 main 分支"
git push -u $Remote main 2>&1 | ForEach-Object { Write-Host ("  " + $_) }
if ($LASTEXITCODE -ne 0) {
  Write-Bad ("推送失败。若远端非空，先执行：git pull --rebase " + $Remote + " main")
  exit 6
}
Write-Ok "推送完成"
Write-Host ""
Write-Host ("完成：https://github.com/" + $owner + "/" + $name) -ForegroundColor Green
