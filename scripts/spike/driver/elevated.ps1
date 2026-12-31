# Tells whether a process runs with higher rights than this one. Reads only.
# Prints: elevated, denied (a higher process refuses to be read), normal, or unknown.
param([Parameter(Mandatory = $true)][int]$Id)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Token {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int access, bool inherit, int id);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, int access, out IntPtr t);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr t, int kind, out int value, int size, out int used);
  public static string Read(int id) {
    IntPtr process = OpenProcess(0x1000, false, id), token;
    if (process == IntPtr.Zero) return Marshal.GetLastWin32Error() == 5 ? "denied" : "unknown";
    bool opened = OpenProcessToken(process, 8, out token);
    int error = Marshal.GetLastWin32Error();
    CloseHandle(process);
    if (!opened) return error == 5 ? "denied" : "unknown";
    int value, used;
    bool read = GetTokenInformation(token, 20, out value, 4, out used);
    CloseHandle(token);
    return !read ? "unknown" : value != 0 ? "elevated" : "normal";
  }
}
'@
[Token]::Read($Id)
