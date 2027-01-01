# Answers whether this Windows session is locked and where the mouse is. It only reads. Used by session.ts.
# Each input line is a request id. The answer is "<id> locked", "<id> unlocked" or "<id> unknown".
# For "<id> pointer" the answer is "<id> <x> <y>" or "<id> unknown".
# Ends when the input closes, so it never outlives the parent process.
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OmniSession {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X; public int Y; }
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point at);
  public static string Pointer() {
    Point at;
    return GetCursorPos(out at) ? at.X + " " + at.Y : "unknown";
  }
  [DllImport("wtsapi32.dll", EntryPoint = "WTSQuerySessionInformationW")]
  static extern bool WTSQuerySessionInformation(IntPtr server, int session, int kind, out IntPtr buffer, out int bytes);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
  // WTSSessionInfoEx (25), current session (-1). SessionFlags is at offset 16: 0 locked, 1 unlocked.
  public static string Read() {
    IntPtr buffer; int bytes;
    if (!WTSQuerySessionInformation(IntPtr.Zero, -1, 25, out buffer, out bytes)) return "unknown";
    try {
      if (bytes < 20 || Marshal.ReadInt32(buffer) != 1) return "unknown";
      int flags = Marshal.ReadInt32(buffer, 16);
      return flags == 0 ? "locked" : flags == 1 ? "unlocked" : "unknown";
    } finally { WTSFreeMemory(buffer); }
  }
}
'@
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $id, $what = $line -split ' ', 2
  $answer = if ($what -eq 'pointer') { [OmniSession]::Pointer() } else { [OmniSession]::Read() }
  [Console]::Out.WriteLine($id + ' ' + $answer)
  [Console]::Out.Flush()
}
