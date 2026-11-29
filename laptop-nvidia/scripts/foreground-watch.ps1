# StarNest foreground window watcher (ASCII only: PS 5.1 mis-parses BOM-less UTF-8 with Chinese)
# Prints one JSON line every ~1.5s:
#   { ts, hwnd, pid, proc, title, cls, x,y,w,h, caption, fullscreen, monitor{...},
#     gameWindows: [{proc,pid,hwnd,w,h,minimized}] }
# gameWindows = visible, non-minimized windows of processes listed in the whitelist file
# (env STARNEST_WL_FILE, JSON: [{"kind":"proc","match":"flowersblooming"}, ...]).
# This lets "windowed game running beside the chat" still count as game mode.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Fw {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static List<object[]> FindGameWindows(HashSet<string> procs) {
    var list = new List<object[]>();
    EnumWindows((h, lp) => {
      if (!IsWindowVisible(h) || IsIconic(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      string name = "";
      try { name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { return true; }
      if (!procs.Contains(name.ToLowerInvariant())) return true;
      RECT r; GetWindowRect(h, out r);
      int w = r.Right - r.Left, hh = r.Bottom - r.Top;
      if (w < 200 || hh < 150) return true;
      list.Add(new object[] { name, (int)pid, h.ToInt64(), w, hh });
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
'@

$wlFile = $env:STARNEST_WL_FILE

function Get-WhitelistedProcs {
  $set = New-Object 'System.Collections.Generic.HashSet[string]'
  try {
    if ($wlFile -and (Test-Path $wlFile)) {
      $raw = Get-Content -LiteralPath $wlFile -Raw -Encoding UTF8
      if ($raw) {
        $arr = $raw | ConvertFrom-Json
        foreach ($e in $arr) {
          if ($e -and $e.kind -eq 'proc' -and $e.match) { $null = $set.Add(([string]$e.match).ToLowerInvariant()) }
        }
      }
    }
  } catch { }
  return $set
}

while ($true) {
  try {
    $h = [Fw]::GetForegroundWindow()
    $sb = New-Object System.Text.StringBuilder 512
    [Fw]::GetWindowText($h, $sb, 512) | Out-Null
    $title = $sb.ToString()
    $cls = New-Object System.Text.StringBuilder 256
    [Fw]::GetClassName($h, $cls, 256) | Out-Null
    $procId = [uint32]0
    [Fw]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
    $r = New-Object Fw+RECT
    [Fw]::GetWindowRect($h, [ref]$r) | Out-Null
    $w = $r.Right - $r.Left
    $hh = $r.Bottom - $r.Top
    $style = [Fw]::GetWindowLong($h, -16)
    $caption = [bool]($style -band 0x00C00000)

    Add-Type -AssemblyName System.Windows.Forms
    $mon = [System.Windows.Forms.Screen]::FromHandle($h).Bounds
    $fullscreen = (($w -ge ($mon.Width * 0.95)) -and ($hh -ge ($mon.Height * 0.95)) -and (-not $caption))

    $procName = ''
    try { $procName = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { }

    $procs = Get-WhitelistedProcs
    $games = [Fw]::FindGameWindows($procs)

    $obj = [ordered]@{
      ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      hwnd = [int64]$h
      pid = [int]$procId
      proc = $procName
      title = $title
      cls = $cls.ToString()
      x = $r.Left; y = $r.Top; w = $w; h = $hh
      caption = $caption
      fullscreen = $fullscreen
      monitor = [ordered]@{ x = $mon.X; y = $mon.Y; w = $mon.Width; h = $mon.Height }
      gameWindows = @($games | ForEach-Object { [ordered]@{ proc = $_[0]; pid = $_[1]; hwnd = $_[2]; w = $_[3]; h = $_[4] } })
    }
    $obj | ConvertTo-Json -Compress -Depth 5
  } catch {
    Write-Output ('{"error":"' + ($_.Exception.Message -replace '"', '') + '"}')
  }
  Start-Sleep -Milliseconds 1500
}
