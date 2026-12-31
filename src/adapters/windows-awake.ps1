# Keeps this PC and its display awake while it runs. Used by power.ts.
# It changes no power settings. Windows drops the request when this process ends, however it ends.
# Prints "ready" or "failed" and ends when stdin closes.
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OmniAwake {
  [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);
  // The request belongs to the calling thread, so one method asks, waits and lets go.
  public static bool Hold() {
    // CONTINUOUS | DISPLAY_REQUIRED | SYSTEM_REQUIRED
    if (SetThreadExecutionState(0x80000003) == 0) { Console.Out.WriteLine("failed"); return false; }
    Console.Out.WriteLine("ready");
    while (Console.In.ReadLine() != null) { }
    SetThreadExecutionState(0x80000000);
    return true;
  }
}
'@
if (-not [OmniAwake]::Hold()) { exit 1 }
