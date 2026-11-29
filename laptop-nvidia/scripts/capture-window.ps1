# StarNest window capture (ASCII only; params via env to avoid Chinese/quoting issues)
# env: STARNEST_CAP_PID   target process id (0/空 = 前台窗口)
#      STARNEST_CAP_OUT   output png path
#      STARNEST_CAP_MAXW  max width (default 1280)
# Prints one JSON line: {ok,ms,png,w,h,proc,title,pid}
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class CapW {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static IntPtr FindByPid(uint target) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, lp) => {
      if (!IsWindowVisible(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != target) return true;
      RECT r; GetWindowRect(h, out r);
      if (r.Right - r.Left > 200 && r.Bottom - r.Top > 150) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$started = Get-Date
$targetPid = 0
try { $targetPid = [int]($env:STARNEST_CAP_PID) } catch { $targetPid = 0 }
$out = $env:STARNEST_CAP_OUT
if (-not $out) { $out = Join-Path $env:TEMP ('starnest-cap-' + [guid]::NewGuid().ToString('N') + '.png') }
$maxW = 1280
try { if ($env:STARNEST_CAP_MAXW) { $maxW = [int]$env:STARNEST_CAP_MAXW } } catch { }

$hwnd = [IntPtr]::Zero
if ($targetPid -gt 0) { $hwnd = [CapW]::FindByPid([uint32]$targetPid) }
if ($hwnd -eq [IntPtr]::Zero) { $hwnd = [CapW]::GetForegroundWindow() }
if ($hwnd -eq [IntPtr]::Zero) { '{"ok":false,"error":"window not found"}'; exit 0 }

$sb = New-Object System.Text.StringBuilder 512
[CapW]::GetWindowText($hwnd, $sb, 512) | Out-Null
$title = $sb.ToString()
$winPid = [uint32]0
[CapW]::GetWindowThreadProcessId($hwnd, [ref]$winPid) | Out-Null
$procName = ''
try { $procName = (Get-Process -Id $winPid -ErrorAction Stop).ProcessName } catch { }

$r = New-Object CapW+RECT
[CapW]::GetWindowRect($hwnd, [ref]$r) | Out-Null
$w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
if ($w -le 0 -or $h -le 0) { '{"ok":false,"error":"bad rect"}'; exit 0 }

# 优先 PrintWindow（PW_RENDERFULLCONTENT=2）：即使窗口被其它窗口遮挡/在后台，也能拿到它自己的画面；
# 某些硬件加速窗口返回空白 → 统计取样点，若几乎单色就回退到屏幕拷贝（可能截到遮挡物）。
$bmp = New-Object System.Drawing.Bitmap $w, $h
$printed = $false
try {
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  $printed = [CapW]::PrintWindow($hwnd, $hdc, 2)
  $g.ReleaseHdc($hdc)
  $g.Dispose()
} catch { $printed = $false }

$useFallback = (-not $printed)
if ($printed) {
  $samples = 0; $first = $null; $same = 0
  for ($x = 0; $x -lt $w; $x += [Math]::Max(1, [int]($w / 12))) {
    for ($y = 0; $y -lt $h; $y += [Math]::Max(1, [int]($h / 12))) {
      $c = $bmp.GetPixel($x, $y).ToArgb()
      $samples++
      if ($null -eq $first) { $first = $c } elseif ($c -eq $first) { $same++ }
    }
  }
  if ($samples -gt 0 -and ($same / $samples) -gt 0.98) { $useFallback = $true }
}
if ($useFallback) {
  $bmp2 = New-Object System.Drawing.Bitmap $w, $h
  $g2 = [System.Drawing.Graphics]::FromImage($bmp2)
  $g2.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size $w, $h), [System.Drawing.CopyPixelOperation]::SourceCopy)
  $g2.Dispose()
  $bmp.Dispose()
  $bmp = $bmp2
}

if ($maxW -gt 0 -and $w -gt $maxW) {
  $ratio = $maxW / $w
  $nw = [int]($w * $ratio); $nh = [int]($h * $ratio)
  $small = New-Object System.Drawing.Bitmap $nw, $nh
  $gs = [System.Drawing.Graphics]::FromImage($small)
  $gs.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $gs.DrawImage($bmp, 0, 0, $nw, $nh)
  $gs.Dispose(); $bmp.Dispose(); $bmp = $small; $w = $nw; $h = $nh
}

$dir = Split-Path -Parent $out
if ($dir) { New-Item -ItemType Directory -Force $dir | Out-Null }
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

$ms = [int]((Get-Date) - $started).TotalMilliseconds
$obj = [ordered]@{ ok = $true; ms = $ms; png = $out; w = $w; h = $h; proc = $procName; title = $title; pid = [int]$winPid }
$obj | ConvertTo-Json -Compress
