# StarNest window capture (ASCII only; params via env)
# env: STARNEST_CAP_PID / STARNEST_CAP_OUT / STARNEST_CAP_MAXW
# 输出: {ok,ms,png,w,h,proc,title,pid}
#
# 直接屏幕拷贝窗口矩形：对 SDL/DirectX 游戏最可靠（PrintWindow 常只渲染标题栏/黑屏）。
# 局限：窗口被其它窗口遮挡时会截到遮挡物 —— 因此调用方（screenSense）会过滤掉与窗口标题相同的行，
# 并在游戏非前台时降低判定的可信度。真·后台取帧留给后续 Windows Graphics Capture。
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

# 关键：先声明 DPI 感知，否则窗口坐标是"虚拟化"后的 DIP，和 CopyFromScreen 的物理像素错位
try { [CapW]::SetProcessDpiAwareness(2) | Out-Null } catch { }
try { [CapW]::SetProcessDPIAware() | Out-Null } catch { }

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

$dir = Split-Path -Parent $out
if ($dir) { New-Item -ItemType Directory -Force $dir | Out-Null }
# 8x8 灰度指纹：0.5s 帧率下先比指纹，画面没变就不跑 OCR（OCR 要 300-500ms）
$hash = ''
try {
  $gp = [System.Drawing.Graphics]::FromImage($bmp)
  $gp.Dispose()
  $acc = New-Object System.Text.StringBuilder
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

  $hash = $acc.ToString()
} catch { $hash = '' }
# 空白检测：整屏近单色（被白窗遮住 / 渲染未就绪）→ 直接报 blank，不浪费 OCR
$blank = $false
try {
  $first = $null; $same = 0; $total = 0
  for ($bx = 0; $bx -lt $w; $bx += [Math]::Max(1, [int]($w / 12))) {
    for ($by = 0; $by -lt $h; $by += [Math]::Max(1, [int]($h / 12))) {
      $c0 = $bmp.GetPixel($bx, $by).ToArgb()
      $total++
      if ($null -eq $first) { $first = $c0 } elseif ($c0 -eq $first) { $same++ }
    }
  }
  if ($total -gt 0 -and ($same / $total) -gt 0.97) { $blank = $true }
} catch { $blank = $false }
if ($blank) {
  $bmp.Dispose()
  [ordered]@{ ok = $false; error = 'blank'; proc = $procName; title = $title; pid = [int]$winPid } | ConvertTo-Json -Compress
  exit 0
}

$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()



$ms = [int]((Get-Date) - $started).TotalMilliseconds
[ordered]@{ ok = $true; ms = $ms; png = $out; w = $w; h = $h; proc = $procName; title = $title; pid = [int]$winPid; hash = $hash; bgHash = $bgHash } |
  ConvertTo-Json -Compress
