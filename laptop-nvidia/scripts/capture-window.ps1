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
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

$ms = [int]((Get-Date) - $started).TotalMilliseconds
[ordered]@{ ok = $true; ms = $ms; png = $out; w = $w; h = $h; proc = $procName; title = $title; pid = [int]$winPid } |
  ConvertTo-Json -Compress
