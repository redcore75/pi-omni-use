# Shows which window is being controlled: a red frame around it and a red mouse cursor.
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 scripts without BOM.
# Prints "ready" and keeps running until stdin closes, which also happens when the parent dies.
# Each line on stdin is the handle of the window to follow from then on.
param(
  # Process whose main window is followed first.
  [int]$Id,
  # Handle of the window followed first, instead of Id.
  [long]$Window,
  # Only puts the user's own cursors back.
  [switch]$Restore,
  # Prepares everything but shows nothing and keeps the cursors. Used by automated tests.
  [switch]$Hidden
)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public class Frame : Form {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int kind, out RECT value, int size);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint flags);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint value);
  Rectangle last;
  bool shown;

  public Frame() {
    FormBorderStyle = FormBorderStyle.None;
    AutoScaleMode = AutoScaleMode.None;
    StartPosition = FormStartPosition.Manual;
    ShowInTaskbar = false;
    BackColor = Color.Red;
  }

  // LAYERED | TRANSPARENT lets clicks through, NOACTIVATE keeps the foreground window, TOOLWINDOW hides it from Alt+Tab.
  protected override CreateParams CreateParams {
    get { CreateParams p = base.CreateParams; p.ExStyle |= 0x80000 | 0x20 | 0x8000000 | 0x80; return p; }
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    SetLayeredWindowAttributes(Handle, 0, 255, 2);
    // Keeps the frame out of captures (Windows 10 2004 and later).
    SetWindowDisplayAffinity(Handle, 0x11);
  }

  // Runs a real message loop. The driver asks every window on screen, so a slow answer here slows it down.
  public void Run(IntPtr target) {
    using (System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer()) {
      timer.Interval = 50;
      timer.Tick += delegate {
        if (ParentLink.Gone) Application.Exit();
        else {
          IntPtr next = new IntPtr(ParentLink.Target);
          if (next != IntPtr.Zero) target = next;
          if (target != IntPtr.Zero) Follow(target);
        }
      };
      timer.Start();
      Application.Run();
    }
  }

  // The frame stays outside the visible edge, so it never covers what is looked at or clicked.
  public void Follow(IntPtr target) {
    RECT r;
    if (!IsWindowVisible(target) || IsIconic(target) || DwmGetWindowAttribute(target, 9, out r, 16) != 0) {
      if (shown) SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x97);
      shown = false;
      return;
    }
    int edge = (int)Math.Max(4, 6 * GetDpiForWindow(target) / 96);
    Rectangle outer = Rectangle.FromLTRB(r.Left - edge, r.Top - edge, r.Right + edge, r.Bottom + edge);
    if (shown && outer == last) return;
    if (outer.Size != last.Size) {
      Region shape = new Region(new Rectangle(Point.Empty, outer.Size));
      shape.Exclude(new Rectangle(edge, edge, outer.Width - 2 * edge, outer.Height - 2 * edge));
      Region = shape;
    }
    last = outer;
    shown = true;
    SetWindowPos(Handle, new IntPtr(-1), outer.X, outer.Y, outer.Width, outer.Height, 0x50);
  }
}

public static class RedCursor {
  [StructLayout(LayoutKind.Sequential)] struct ICONINFO { public bool Icon; public int X, Y; public IntPtr Mask, Color; }
  [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr h, out ICONINFO info);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr CreateIconIndirect(ref ICONINFO info);
  [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr CopyIcon(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetSystemCursor(IntPtr h, int id);
  [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint action, uint a, IntPtr b, uint flags);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  static readonly int[] Ids = { 32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650 };

  // One and a half times the normal size. The tip is the hot spot.
  public static IntPtr Create() {
    int size = GetSystemMetrics(13) * 3 / 2;
    float k = size / 32f;
    PointF[] arrow = { new PointF(1, 1), new PointF(1, 24), new PointF(6.5f, 19), new PointF(10.5f, 28),
      new PointF(14.5f, 26), new PointF(10.5f, 17.5f), new PointF(18, 17.5f) };
    for (int i = 0; i < arrow.Length; i++) arrow[i] = new PointF(arrow[i].X * k, arrow[i].Y * k);
    using (Bitmap image = new Bitmap(size, size))
    using (Graphics g = Graphics.FromImage(image))
    using (Pen edge = new Pen(Color.White, k * 1.5f)) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      edge.LineJoin = LineJoin.Round;
      g.FillPolygon(Brushes.Red, arrow);
      g.DrawPolygon(edge, arrow);
      IntPtr icon = image.GetHicon();
      ICONINFO info;
      GetIconInfo(icon, out info);
      info.Icon = false;
      info.X = info.Y = (int)k;
      IntPtr cursor = CreateIconIndirect(ref info);
      DeleteObject(info.Mask);
      DeleteObject(info.Color);
      DestroyIcon(icon);
      if (cursor == IntPtr.Zero) throw new Exception("cursor");
      return cursor;
    }
  }

  // Lasts until Restore or sign-out and is not saved in the user's settings.
  public static void Apply(IntPtr cursor) {
    // SetSystemCursor takes ownership, so each one needs its own copy.
    foreach (int id in Ids) if (!SetSystemCursor(CopyIcon(cursor), id)) throw new Exception("cursor " + id);
  }

  public static bool Restore() { return SystemParametersInfo(0x57, 0, IntPtr.Zero, 0); }
}

public static class ParentLink {
  public static volatile bool Gone;
  static long target;
  public static long Target { get { return Interlocked.Read(ref target); } }
  public static void Watch() {
    Thread thread = new Thread(delegate() {
      try {
        string line;
        long handle;
        while ((line = Console.In.ReadLine()) != null) if (long.TryParse(line, out handle)) Interlocked.Exchange(ref target, handle);
      } catch { }
      Gone = true;
    });
    thread.IsBackground = true;
    thread.Start();
  }
}

public static class Dpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}
'@

if ($Restore) { if ([RedCursor]::Restore()) { exit 0 } else { exit 1 } }

# Physical pixels everywhere. Must run before the first window is created.
[void][Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4))
[ParentLink]::Watch()
$frame = New-Object Frame
[void]$frame.Handle
$cursor = [RedCursor]::Create()
$target = [IntPtr]::Zero
if (-not $Hidden) {
  $target = if ($Window) { [IntPtr]$Window } else { (Get-Process -Id $Id).MainWindowHandle }
  if ($target -eq [IntPtr]::Zero) { throw 'no window' }
}
$restored = $true
try {
  if (-not $Hidden) { $frame.Follow($target); [RedCursor]::Apply($cursor) }
  [Console]::Out.WriteLine('ready')
  $frame.Run($target)
} finally {
  if (-not $Hidden) { $restored = [RedCursor]::Restore() }
  $frame.Dispose()
}
if (-not $restored) { exit 1 }
