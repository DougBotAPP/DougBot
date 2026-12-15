import { spawn } from "node:child_process";
import type { ScreenHitTarget } from "./screen-hit";

/**
 * Persistent PowerShell UIAutomation worker script: loads UIAutomationClient once at startup, then reads
 * `"<physX> <physY> <ownPid>"` lines on stdin and writes one compact JSON line (or `"null"`) per request.
 */
export const WINDOWS_WORKER_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DougWinHit {
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder name, int size);
  public static bool ProtectedEdit(int handle) {
    if (handle == 0) return false;
    var hwnd = new IntPtr(handle);
    var name = new System.Text.StringBuilder(256);
    if (GetClassName(hwnd, name, name.Capacity) == 0) return true;
    if (name.ToString().IndexOf("EDIT", StringComparison.OrdinalIgnoreCase) < 0) return false;
    int style = GetWindowLong(hwnd, -16);
    return style == 0 || (style & 0x20) != 0; // ES_PASSWORD, even if UIA reports Pane
  }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  public static IntPtr TopWindowBehind(int x, int y, int ownPid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, _) => {
      if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
      uint pid = 0;
      GetWindowThreadProcessId(hwnd, out pid);
      if (pid == 0 || (int)pid == ownPid) return true;
      RECT r;
      if (!GetWindowRect(hwnd, out r)) return true;
      if (r.Right - r.Left <= 1 || r.Bottom - r.Top <= 1) return true;
      if (x >= r.Left && x < r.Right && y >= r.Top && y < r.Bottom) {
        found = hwnd;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

function Read-ElText($node) {
  if ($null -eq $node) { return $null }
  if ($node.Current.IsPassword -ne $false -or [DougWinHit]::ProtectedEdit($node.Current.NativeWindowHandle) -or
      ($node.Current.ControlType -eq [System.Windows.Automation.ControlType]::Pane -and
       ($node.Current.NativeWindowHandle -eq 0 -or $node.Current.ClassName -match 'EDIT'))) { throw 'Protected control' }
  $vp = $null
  if ($node.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
    $value = $vp.Current.Value
    if ($value) { return $value.Substring(0, [Math]::Min(8000, $value.Length)) }
  }
  $tp = $null
  if ($node.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
    $t = $tp.DocumentRange.GetText(4000)
    if ($t) { return $t }
  }
  if ($node.Current.Name) { return $node.Current.Name }
  return $null
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $trimmed = $line.Trim()
  $parts = $trimmed.Split(' ')
  if ($parts.Length -lt 3) { [Console]::Out.WriteLine('null'); continue }
  $px = [int]$parts[0]; $py = [int]$parts[1]; $ownPid = [int]$parts[2]
  try {
    [void][DougWinHit]::SetThreadDpiAwarenessContext([IntPtr](-4))
    $el = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($px, $py)))
    if ($null -eq $el -or $el.Current.ProcessId -eq $ownPid -or $el.Current.ProcessId -le 0) {
      $hwnd = [DougWinHit]::TopWindowBehind($px, $py, $ownPid)
      if ($hwnd -eq [IntPtr]::Zero) { [Console]::Out.WriteLine('null'); continue }
      $el = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
      if ($null -eq $el) { [Console]::Out.WriteLine('null'); continue }
      $child = $walker.GetFirstChild($el)
      for ($visited = 0; $null -ne $child -and $visited -lt 128; $visited++) {
        $bounds = $child.Current.BoundingRectangle
        if (!$bounds.IsEmpty -and $bounds.Contains([double]$px, [double]$py)) {
          if ($child.Current.IsPassword -ne $false) { throw 'Protected control' }
          $el = $child
          $child = $walker.GetFirstChild($el)
        } else {
          $child = $walker.GetNextSibling($child)
        }
      }
    }
    $parentEl = $walker.GetParent($el)
    if ($parentEl -and $parentEl.Current.IsPassword -ne $false) { throw 'Protected control' }
    $text = Read-ElText $el
    for ($d = 0; $d -lt 3 -and -not $text; $d++) {
      $p = $parentEl
      if ($null -eq $p) { break }
      $pr = $p.Current.BoundingRectangle
      if ($pr.IsEmpty -or $pr.Width -gt 1400 -or $pr.Height -gt 700) { break }
      $el = $p
      $parentEl = $walker.GetParent($el)
      if ($parentEl -and $parentEl.Current.IsPassword -ne $false) { throw 'Protected control' }
      $text = Read-ElText $el
    }
    $cur = $el.Current
    if ($cur.ProcessId -eq $ownPid -or $cur.ProcessId -le 0) { [Console]::Out.WriteLine('null'); continue }
    $rect = $cur.BoundingRectangle
    if ($rect.IsEmpty -or [double]::IsInfinity($rect.Width) -or $rect.Width -le 0 -or $rect.Height -le 0) {
      [Console]::Out.WriteLine('null'); continue
    }
    $proc = Get-Process -Id $cur.ProcessId -ErrorAction SilentlyContinue
    $appName = if ($proc -and $proc.ProcessName) { $proc.ProcessName } else { 'Windows' }
    $surrounding = if ($parentEl) { Read-ElText $parentEl } else { $null }
    if ($surrounding -eq $text) { $surrounding = $null }
    $obj = @{
      app = $appName
      windowTitle = if ($proc) { $proc.MainWindowTitle } else { $null }
      role = $cur.ControlType.ProgrammaticName
      label = $cur.Name
      text = if ($text) { $text } else { $cur.Name }
      surroundingText = $surrounding
      rect = @{ x = [int]$rect.X; y = [int]$rect.Y; width = [int]$rect.Width; height = [int]$rect.Height }
    }
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine('null')
  }
}
`;

function launch() {
  const encoded = Buffer.from(WINDOWS_WORKER_SCRIPT, "utf16le").toString("base64");
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
}

export function createWindowsHitWorker(start = launch) {
  const timeoutMs = 350;
  let worker: ReturnType<typeof launch> | null = null;
  let warm = false;
  let pending: { deadline: number; finish: (hit: ScreenHitTarget | null) => void } | null = null;

  function dispose() {
    const child = worker;
    worker = null;
    warm = false;
    pending?.finish(null);
    child?.kill();
  }

  function prepare() {
    if (worker) return;
    try {
      const child = start();
      worker = child;
      const stop = () => {
        if (worker === child) dispose();
      };
      child.once("exit", stop);
      child.once("error", stop);
      child.stdin.on("error", stop);
      child.stdout.on("error", stop);
      let buffer = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (worker !== child) return;
        if (!pending) return dispose();
        buffer += chunk;
        if (buffer.length > 128 * 1024) return dispose();
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        if (newline !== buffer.length - 1) return dispose();
        const line = buffer.trim();
        buffer = "";
        try {
          const hit = JSON.parse(line) as ScreenHitTarget | null;
          warm = true;
          pending.finish(
            performance.now() < pending.deadline && typeof hit?.app === "string" && hit.app && hit.rect ? hit : null,
          );
        } catch {
          dispose();
        }
      });
    } catch {
      dispose();
    }
  }

  async function hit(physX: number, physY: number, ownPid: number): Promise<ScreenHitTarget | null> {
    if (pending || ![physX, physY, ownPid].every(Number.isSafeInteger)) return null;
    prepare();
    const child = worker;
    if (!child) return null;
    return new Promise((resolve) => {
      const deadline = performance.now() + timeoutMs;
      let timer = setTimeout(() => {
        if (warm) return dispose();
        // PowerShell can still be compiling the UI Automation helper on the first read.
        resolve(null);
        timer = setTimeout(dispose, Math.max(0, 5000 - timeoutMs));
      }, timeoutMs);
      pending = {
        deadline,
        finish: (result) => {
          clearTimeout(timer);
          pending = null;
          resolve(result);
        },
      };
      try {
        child.stdin.write(`${physX} ${physY} ${ownPid}\n`);
      } catch {
        dispose();
      }
    });
  }

  return { prepare, dispose, hit };
}
