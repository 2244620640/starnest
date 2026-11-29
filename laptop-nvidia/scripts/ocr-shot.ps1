# StarNest lightweight screen OCR (ASCII only for PS 5.1 -File)
# Captures a game window from the desktop (BitBlt, no injection) and runs Windows.Media.Ocr.
# Zero GPU, zero torch: ~100-300ms per frame on this machine.
#
# Usage:
#   powershell -NoProfile -File ocr-shot.ps1 -Proc flowersblooming
#   powershell -NoProfile -File ocr-shot.ps1 -Hwnd 12345 -Out C:\tmp\shot.png
# Output: one JSON object: {ok, ms, w, h, proc, title, png, text, lines[]}
param(
  [string]$Proc = '',
  [string]$Hwnd = '',
  [string]$Out = '',
  [int]$MaxWidth = 960
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class SH {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
  public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static IntPtr FindByProc(string proc) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, lp) => {
      if (!IsWindowVisible(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      try {
        var p = System.Diagnostics.Process.GetProcessById((int)pid);
        if (string.Equals(p.ProcessName, proc, StringComparison.OrdinalIgnoreCase)) {
          RECT r; GetWindowRect(h, out r);
          if (r.Right - r.Left > 200 && r.Bottom - r.Top > 150) { found = h; return false; }
        }
      } catch { }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@

$started = Get-Date

# ---- 1. 找窗口 ----
$hwnd = [IntPtr]::Zero
if ($Hwnd) {
  $hwnd = [IntPtr][int64]$Hwnd
} elseif ($Proc) {
  $hwnd = [SH]::FindByProc($Proc)
} else {
  $hwnd = [SH]::GetForegroundWindow()
}
if ($hwnd -eq [IntPtr]::Zero) {
  '{"ok":false,"error":"window not found"}'
  exit 0
}

$sb = New-Object System.Text.StringBuilder 512
[SH]::GetWindowText($hwnd, $sb, 512) | Out-Null
$title = $sb.ToString()
$procId = [uint32]0
[SH]::GetWindowThreadProcessId($hwnd, [ref]$procId) | Out-Null
$procName = ''
try { $procName = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { }

$r = New-Object SH+RECT
[SH]::GetWindowRect($hwnd, [ref]$r) | Out-Null
$w = $r.Right - $r.Left
$h = $r.Bottom - $r.Top
if ($w -le 0 -or $h -le 0) {
  '{"ok":false,"error":"bad window rect"}'
  exit 0
}

# ---- 2. 截屏（桌面 BitBlt，不注入游戏）----
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size $w, $h), [System.Drawing.CopyPixelOperation]::SourceCopy)
$g.Dispose()

# 缩小（OCR 前限宽，省时间）
if ($MaxWidth -gt 0 -and $w -gt $MaxWidth) {
  $ratio = $MaxWidth / $w
  $nw = [int]($w * $ratio); $nh = [int]($h * $ratio)
  $small = New-Object System.Drawing.Bitmap $nw, $nh
  $gs = [System.Drawing.Graphics]::FromImage($small)
  $gs.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $gs.DrawImage($bmp, 0, 0, $nw, $nh)
  $gs.Dispose(); $bmp.Dispose(); $bmp = $small; $w = $nw; $h = $nh
}

if (-not $Out) { $Out = Join-Path $env:TEMP ('starnest-ocr-' + [guid]::NewGuid().ToString('N') + '.png') }
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

# ---- 3. Windows OCR（WinRT）----
$text = ''
$lines = @()
$ocrError = ''
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]

  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]

  function Await($op, $type) {
    $m = $asTaskGeneric.MakeGenericMethod($type)
    $task = $m.Invoke($null, @($op))
    $task.Wait(-1) | Out-Null
    $task.Result
  }

  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if (-not $engine) {
    $lang = New-Object Windows.Globalization.Language 'zh-Hans'
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
  }
  if (-not $engine) { throw 'no OCR engine for installed languages' }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Out)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $soft = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Await ($engine.RecognizeAsync($soft)) ([Windows.Media.Ocr.OcrResult])
  $text = $result.Text
  $lines = @($result.Lines | ForEach-Object { $_.Text })
} catch {
  $ocrError = $_.Exception.Message
}

$elapsed = [int]((Get-Date) - $started).TotalMilliseconds
$obj = [ordered]@{
  ok = ($ocrError -eq '')
  ms = $elapsed
  w = $w; h = $h
  proc = $procName
  pid = [int]$procId
  title = $title
  png = $Out
  text = $text
  lines = $lines
}
if ($ocrError) { $obj.error = $ocrError }
$obj | ConvertTo-Json -Compress -Depth 4
