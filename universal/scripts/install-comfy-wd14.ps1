# 星巢 · 给 ComfyUI 安装 WD14 Tagger（图像提示词反推）
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/install-comfy-wd14.ps1 `
#     -ComfyDir "G:\ComfyUI-ROCm\ComfyUI" -Python "G:\ComfyUI-ROCm\venv\Scripts\python.exe"
param(
  [Parameter(Mandatory = $true)][string]$ComfyDir,
  [Parameter(Mandatory = $true)][string]$Python,
  [string]$HfEndpoint = 'https://hf-mirror.com',
  [string]$ModelRepo = 'SmilingWolf/wd-v1-4-moat-tagger-v2'
)

$ErrorActionPreference = 'Stop'
$nodeDir = Join-Path $ComfyDir 'custom_nodes'
$taggerDir = Join-Path $nodeDir 'ComfyUI-WD14-Tagger'
$modelFile = 'wd-v1-4-moat-tagger-v2'

Write-Host "[1/5] 准备目录 $nodeDir"
New-Item -ItemType Directory -Force $nodeDir | Out-Null

if (-not (Test-Path $taggerDir)) {
  Write-Host '[2/5] 克隆 ComfyUI-WD14-Tagger'
  git clone --depth 1 https://github.com/pythongosssss/ComfyUI-WD14-Tagger.git $taggerDir
} else {
  Write-Host '[2/5] 已存在 ComfyUI-WD14-Tagger，跳过克隆'
}

Write-Host '[3/5] 安装 onnxruntime'
& $Python -m pip install -q onnxruntime

Write-Host "[4/5] 配置 HF 镜像（$HfEndpoint）"
$cfg = Join-Path $taggerDir 'pysssss.json'
if (Test-Path $cfg) {
  $json = Get-Content $cfg -Raw -Encoding UTF8
  $json = $json.TrimStart([char]0xFEFF).Replace('https://huggingface.co', $HfEndpoint)
  [System.IO.File]::WriteAllText($cfg, $json + "`n", [System.Text.UTF8Encoding]::new($false))
}

Write-Host "[5/5] 下载模型 $ModelRepo"
$modelDir = Join-Path $taggerDir 'models'
New-Item -ItemType Directory -Force $modelDir | Out-Null
$base = "$HfEndpoint/$ModelRepo/resolve/main"
$onnx = Join-Path $modelDir "$modelFile.onnx"
$csv = Join-Path $modelDir "$modelFile.csv"
if (-not (Test-Path $onnx)) { & curl.exe -L -s -o $onnx "$base/model.onnx" }
if (-not (Test-Path $csv)) { & curl.exe -L -s -o $csv "$base/selected_tags.csv" }

Write-Host '完成。重启对应 ComfyUI 后，图像页「反推提示词」即可使用。'
Write-Host '验证：GET /object_info 中应出现「WD14Tagger|pysssss」节点。'
