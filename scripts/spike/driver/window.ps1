# Test window for the driver trial (A-3). It records what really happened, independent of the driver.
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 scripts without BOM. Labels are in window.json.
# state.json is written on every tick. command.json holds one {"id": n, "name": "..."} request.
param(
  [Parameter(Mandatory = $true)][string]$Dir,
  [Parameter(Mandatory = $true)][int]$ParentPid,
  # Runs without showing anything. Used by automated tests.
  [switch]$Hidden
)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing @'
using System;
using System.Runtime.InteropServices;
public static class Native {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetFocus();
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
  [DllImport("wtsapi32.dll", EntryPoint = "WTSQuerySessionInformationW")]
  static extern bool WTSQuerySessionInformation(IntPtr server, int session, int kind, out IntPtr buffer, out int bytes);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
  // WTSINFOEX.SessionFlags of this session: 0 locked, 1 unlocked, -1 unknown.
  public static int SessionFlags() {
    IntPtr buffer; int bytes;
    if (!WTSQuerySessionInformation(IntPtr.Zero, -1, 25, out buffer, out bytes)) return -1;
    try { return bytes >= 20 && Marshal.ReadInt32(buffer) == 1 ? Marshal.ReadInt32(buffer, 16) : -1; }
    finally { WTSFreeMemory(buffer); }
  }
  [DllImport("imm32.dll")] public static extern IntPtr ImmGetContext(IntPtr h);
  [DllImport("imm32.dll")] public static extern bool ImmReleaseContext(IntPtr h, IntPtr c);
  [DllImport("imm32.dll")] public static extern bool ImmGetConversionStatus(IntPtr c, out int mode, out int sentence);
  [DllImport("imm32.dll")] public static extern bool ImmSetConversionStatus(IntPtr c, int mode, int sentence);
}
'@
# Physical pixels everywhere. Must run before the first window is created.
[void][Native]::SetProcessDpiAwarenessContext([IntPtr](-4))
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$utf8 = New-Object Text.UTF8Encoding $false
$layout = ConvertFrom-Json ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'window.json'), $utf8))
$statePath = Join-Path $Dir 'state.json'
$commandPath = Join-Path $Dir 'command.json'
$font = New-Object Drawing.Font 'Malgun Gothic', 15, ([Drawing.FontStyle]::Regular), ([Drawing.GraphicsUnit]::Pixel)
$S = @{ tick = 0; command = 0; slowMs = 0; clicks = @{}; keys = @(); drops = 0; doubleClicks = 0; coverClicks = 0; cover = $null }
$C = @{}

function Add-Count([string]$Id) { $S.clicks[$Id] = 1 + [int]$S.clicks[$Id] }

function New-TrialButton([string]$Id, [string]$Text, [int[]]$Rect) {
  $button = New-Object Windows.Forms.Button
  $button.Name = $Id
  $button.Text = $Text
  $button.SetBounds($Rect[0], $Rect[1], $Rect[2], $Rect[3])
  $button.Add_Click({
      param($sender)
      Add-Count $sender.Name
      if ($S.late -and $sender.Name -eq 'save') { $S.late = $false; $S.lateAt = [DateTime]::UtcNow.AddSeconds(1) }
      if ($sender.Name -eq 'slow') { [Threading.Thread]::Sleep(4000) }
    })
  $button
}

$form = New-Object Windows.Forms.Form
$form.Text = $layout.title
$form.AutoScaleMode = 'None'
$form.StartPosition = 'Manual'
$form.Location = New-Object Drawing.Point 60, 40
$form.ClientSize = New-Object Drawing.Size $layout.width, $layout.height
$form.FormBorderStyle = 'FixedSingle'
$form.MaximizeBox = $false
$form.Font = $font
$form.KeyPreview = $true
$form.Add_KeyDown({
    param($sender, $e)
    if ($S.keys.Count -lt 50) { $S.keys += $e.KeyData.ToString() }
  })

foreach ($item in $layout.items) {
  $r = [int[]]$item.rect
  if ($item.kind -eq 'button') { $control = New-TrialButton $item.id $item.text $r }
  elseif ($item.kind -eq 'list') {
    $control = New-Object Windows.Forms.ListBox
    $control.IntegralHeight = $false
    1..60 | ForEach-Object { [void]$control.Items.Add(('{0} {1:00}' -f $item.text, $_)) }
    $control.Add_DoubleClick({ $S.doubleClicks++ })
  }
  else {
    $control = New-Object Windows.Forms.TextBox
    $control.MaxLength = 0
    if ($item.kind -eq 'multiline') { $control.Multiline = $true; $control.AcceptsReturn = $true; $control.ScrollBars = 'Vertical' }
    else { $control.AutoSize = $false }
    if ($item.kind -eq 'password') { $control.UseSystemPasswordChar = $true; $control.Text = $layout.password }
  }
  $control.SetBounds($r[0], $r[1], $r[2], $r[3])
  $control.AccessibleName = $item.text
  $C[$item.id] = $control
  $form.Controls.Add($control)
}
$C.grab.Add_MouseUp({
    $point = $form.PointToClient([Windows.Forms.Cursor]::Position)
    if ($C.drop.Bounds.Contains($point)) { $S.drops++ }
  })

# Marker corners tie capture pixels to real coordinates.
foreach ($at in @(@(0, 0), @(($layout.width - 12), ($layout.height - 12)))) {
  $mark = New-Object Windows.Forms.Panel
  $mark.BackColor = [Drawing.Color]::FromArgb(255, 0, 255)
  $mark.SetBounds($at[0], $at[1], 12, 12)
  $form.Controls.Add($mark)
}

function Get-ScreenRect($control) {
  $r = $control.RectangleToScreen($control.ClientRectangle)
  @{ x = $r.X; y = $r.Y; width = $r.Width; height = $r.Height }
}

function Get-Ime([bool]$Set, [int]$Mode) {
  $context = [Native]::ImmGetContext($C.body.Handle)
  if ($context -eq [IntPtr]::Zero) { return 'none' }
  $now = 0; $sentence = 0
  try {
    if (-not [Native]::ImmGetConversionStatus($context, [ref]$now, [ref]$sentence)) { return 'none' }
    if ($Set) {
      [void][Native]::ImmSetConversionStatus($context, $Mode, $sentence)
      [void][Native]::ImmGetConversionStatus($context, [ref]$now, [ref]$sentence)
    }
  } finally { [void][Native]::ImmReleaseContext($C.body.Handle, $context) }
  if ($now -band 1) { 'native' } else { 'alpha' }
}

function Test-Held { @(1, 2, 4, 16, 17, 18, 91, 92) | Where-Object { [Native]::GetAsyncKeyState($_) -band 0x8000 } }

function Clear-Trial {
  $S.clicks = @{}; $S.keys = @(); $S.drops = 0; $S.doubleClicks = 0; $S.coverClicks = 0
  $C.name.Text = ''; $C.body.Text = ''; $C.list.TopIndex = 0; $C.list.ClearSelected()
}

function Set-Swap([string]$Text) {
  $old = $C.swap
  $new = New-TrialButton 'swap' $Text @($old.Left, $old.Top, $old.Width, $old.Height)
  $new.AccessibleName = $Text
  $form.Controls.Remove($old)
  $old.Dispose()
  $C.swap = $new
  $form.Controls.Add($new)
}

function Remove-Cover { if ($S.cover) { $S.cover.Close(); $S.cover.Dispose(); $S.cover = $null } }

function Invoke-TrialCommand([string]$Name) {
  switch ($Name) {
    'reset' { Remove-Cover; if ($form.WindowState -eq 'Minimized') { $form.WindowState = 'Normal' }; Set-Swap $layout.items[2].text; $S.late = $false; $C.name.MaxLength = 0; $form.ClientSize = New-Object Drawing.Size $layout.width, $layout.height; Clear-Trial }
    # Situations for the product scenarios (product.ts). Windows only.
    'duplicate' { Set-Swap $layout.items[0].text }
    'limit' { $C.name.MaxLength = 3 }
    'late' { $S.late = $true }
    'shrink' { $form.ClientSize = New-Object Drawing.Size $layout.width, 480 }
    'swap-same' { Set-Swap $layout.items[2].text }
    'swap-other' { Set-Swap $layout.items[1].text }
    'minimize' { $form.WindowState = 'Minimized' }
    'cover' {
      $area = Get-ScreenRect $C.save
      $cover = New-Object Windows.Forms.Form
      $cover.Text = 'cover'
      $cover.FormBorderStyle = 'None'
      $cover.StartPosition = 'Manual'
      $cover.ShowInTaskbar = $false
      $cover.TopMost = $true
      $cover.BackColor = [Drawing.Color]::Khaki
      $cover.Add_MouseDown({ $S.coverClicks++ })
      $cover.SetBounds($area.x - 10, $area.y - 10, $area.width + 20, $area.height + 20)
      $cover.Show()
      $S.cover = $cover
    }
    'focus-body' { $form.Activate(); [void]$C.body.Focus() }
    'ime-native' { [void](Get-Ime $true 1) }
    'ime-alpha' { [void](Get-Ime $true 0) }
    'release' {
      # Cleanup only. The trial records the held state before asking for this.
      foreach ($key in Test-Held) {
        if ($key -eq 1) { [Native]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero) }
        elseif ($key -eq 2) { [Native]::mouse_event(16, 0, 0, 0, [UIntPtr]::Zero) }
        elseif ($key -eq 4) { [Native]::mouse_event(64, 0, 0, 0, [UIntPtr]::Zero) }
        else { [Native]::keybd_event($key, 0, 2, [UIntPtr]::Zero) }
      }
    }
    'close' { $S.closing = $true }
    default { throw "unknown command: $Name" }
  }
}

function Write-State {
  $S.tick++
  $cursor = New-Object Native+POINT
  [void][Native]::GetCursorPos([ref]$cursor)
  $rects = @{}
  foreach ($id in $C.Keys) { $rects[$id] = Get-ScreenRect $C[$id] }
  $state = [ordered]@{
    tick = $S.tick
    command = $S.command
    pid = $PID
    visible = [Native]::IsWindowVisible($form.Handle)
    foreground = ([Native]::GetForegroundWindow() -eq $form.Handle)
    foregroundId = [Native]::GetForegroundWindow().ToInt64()
    session = @{ 0 = 'locked'; 1 = 'unlocked' }[[Native]::SessionFlags()]
    dpi = [Native]::GetDpiForWindow($form.Handle)
    cursor = @{ x = $cursor.X; y = $cursor.Y }
    held = @(Test-Held)
    ime = (Get-Ime $false 0)
    clicks = $S.clicks
    keys = @($S.keys)
    drops = $S.drops
    doubleClicks = $S.doubleClicks
    coverClicks = $S.coverClicks
    name = $C.name.Text
    body = $C.body.Text
    passwordChanged = ($C.password.Text -ne $layout.password)
    listTop = $C.list.TopIndex
    client = (Get-ScreenRect $form)
    rects = $rects
  }
  # A reader may hold the file. The next tick writes again.
  try { [IO.File]::WriteAllText($statePath, (ConvertTo-Json $state -Depth 5 -Compress), $utf8) } catch [IO.IOException] {}
}

$timer = New-Object Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({
    try {
      if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { $S.closing = $true }
      if ([IO.File]::Exists($commandPath)) {
        $request = $null
        try { $request = ConvertFrom-Json ([IO.File]::ReadAllText($commandPath, $utf8)) } catch {}
        if ($request -and $request.id -gt $S.command) {
          Invoke-TrialCommand $request.name
          $S.command = $request.id
        }
      }
      if ($S.closing) { $timer.Stop(); Remove-Cover; [Windows.Forms.Application]::Exit(); return }
      if ($S.lateAt -and [DateTime]::UtcNow -ge $S.lateAt) { $S.lateAt = $null; Set-Swap $layout.items[1].text }
      Write-State
    } catch {
      [IO.File]::WriteAllText((Join-Path $Dir 'error.txt'), "$_", $utf8)
      [Windows.Forms.Application]::Exit()
    }
  })

[void]$form.Handle
if ($Hidden) {
  $timer.Start()
  [Windows.Forms.Application]::Run()
} else {
  $form.Add_Shown({
      # The parent starts this process hidden, and Windows applies that to the first show.
      [void][Native]::ShowWindow($form.Handle, 5)
      $form.Activate()
      $timer.Start()
    })
  [Windows.Forms.Application]::Run($form)
}
