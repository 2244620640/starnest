# StarNest capture daemon (ASCII only) — one long-lived process, no per-frame spawn cost
# stdin lines:  <pid>|<outPng>
# stdout lines: one JSON per request: {ok,ms,png,w,h,proc,title,pid,hash,blank}
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class CapD {
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static IntPtr FindByPid(uint target) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, lp) => {
      if (!IsWindowVisible(h) || IsIconic(h)) return true;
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
try { [CapD]::SetProcessDpiAwareness(2) | Out-Null } catch { }
try { [CapD]::SetProcessDPIAware() | Out-Null } catch { }

function Capture-One([string]$spec) {
  $started = Get-Date
  $parts = $spec.Split('|')
  $targetPid = 0
  try { $targetPid = [int]$parts[0] } catch { $targetPid = 0 }
  $out = if ($parts.Count -gt 1 -and $parts[1]) { $parts[1] } else { Join-Path $env:TEMP ('cap-' + [guid]::NewGuid().ToString('N') + '.png') }
  $maxW = 800

  $hwnd = [IntPtr]::Zero
  if ($targetPid -gt 0) { $hwnd = [CapD]::FindByPid([uint32]$targetPid) }
  if ($hwnd -eq [IntPtr]::Zero) {
    return ([ordered]@{ ok = $false; error = 'window not found'; pid = $targetPid } | ConvertTo-Json -Compress)
  }

  $sb = New-Object System.Text.StringBuilder 512
  [CapD]::GetWindowText($hwnd, $sb, 512) | Out-Null
  $title = $sb.ToString()
  $winPid = [uint32]0
  [CapD]::GetWindowThreadProcessId($hwnd, [ref]$winPid) | Out-Null
  $procName = ''
  try { $procName = (Get-Process -Id $winPid -ErrorAction Stop).ProcessName } catch { }

  $r = New-Object CapD+RECT
  [CapD]::GetWindowRect($hwnd, [ref]$r) | Out-Null
  $w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
  if ($w -le 0 -or $h -le 0) {
    return ([ordered]@{ ok = $false; error = 'bad rect'; pid = [int]$winPid } | ConvertTo-Json -Compress)
  }

  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size $w, $h), [System.Drawing.CopyPixelOperation]::SourceCopy)
  $g.Dispose()

  if ($maxW -gt 0 -and $w -gt $maxW) {
    $ratio = $maxW / $w
    $nw = [int]($w * $ratio); $nh = [int]($h * $ratio)
    $small = New-Object System.Drawing.Bitmap $nw, $nh
    $gs = [System.Drawing.Graphics]::FromImage($small)
    $gs.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $gs.DrawImage($bmp, 0, 0, $nw, $nh)
    $gs.Dispose(); $bmp.Dispose(); $bmp = $small; $w = $nw; $h = $nh
  }

  # 8x8 灰度指纹
  $acc = New-Object System.Text.StringBuilder
  $first = $null; $same = 0; $total = 0
  for ($gy = 0; $gy -lt 8; $gy++) {
    for ($gx = 0; $gx -lt 8; $gx++) {
      $px = [Math]::Min($w - 1, [int](($gx + 0.5) * $w / 8))
      $py = [Math]::Min($h - 1, [int](($gy + 0.5) * $h / 8))
      $col = $bmp.GetPixel($px, $py)
      $lum = [int](($col.R * 0.299) + ($col.G * 0.587) + ($col.B * 0.114))
      $null = $acc.Append(($lum -shr 4).ToString('x'))
    }
  }

  # 背景指纹（顶部 55%，不含底部对话框）：用于判断"场景切换"，与文字变化解耦
  $bgAcc = New-Object System.Text.StringBuilder
  $bgH = [Math]::Max(1, [int]($h * 0.55))
  for ($gy = 0; $gy -lt 8; $gy++) {
    for ($gx = 0; $gx -lt 8; $gx++) {
      $px = [Math]::Min($w - 1, [int](($gx + 0.5) * $w / 8))
      $py = [Math]::Min($bgH - 1, [int](($gy + 0.5) * $bgH / 8))
      $col = $bmp.GetPixel($px, $py)
      $lum = [int](($col.R * 0.299) + ($col.G * 0.587) + ($col.B * 0.114))
      $null = $bgAcc.Append(($lum -shr 4).ToString('x'))
    }
  }
  $bgHash = $bgAcc.ToString()

  # 空白检测
  for ($bx = 0; $bx -lt $w; $bx += [Math]::Max(1, [int]($w / 10))) {
    for ($by = 0; $by -lt $h; $by += [Math]::Max(1, [int]($h / 10))) {
      $c0 = $bmp.GetPixel($bx, $by).ToArgb()
      $total++
      if ($null -eq $first) { $first = $c0 } elseif ($c0 -eq $first) { $same++ }
    }
  }
  $blank = ($total -gt 0 -and ($same / $total) -gt 0.97)
  if ($blank) {
    $bmp.Dispose()
    return ([ordered]@{ ok = $false; error = 'blank'; proc = $procName; title = $title; pid = [int]$winPid } | ConvertTo-Json -Compress)
  }

  $dir = Split-Path -Parent $out
  if ($dir) { New-Item -ItemType Directory -Force $dir | Out-Null }
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $ms = [int]((Get-Date) - $started).TotalMilliseconds
  return ([ordered]@{ ok = $true; ms = $ms; png = $out; w = $w; h = $h; proc = $procName; title = $title; pid = [int]$winPid; hash = $acc.ToString(); bgHash = $bgHash } | ConvertTo-Json -Compress)
}

while ($true) {
  $line = [Console]::ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if (-not $line) { continue }
  try {
    Write-Output (Capture-One $line)
  } catch {
    $err = $_.Exception.Message -replace '"', ''
    Write-Output ('{"ok":false,"error":"' + $err + '"}')
  }
  [Console]::Out.Flush()
}
