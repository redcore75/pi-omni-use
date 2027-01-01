# Shows which window is being controlled: a red frame around it and a red arrow where it acts.
# The user's own cursor is left alone, so only the agent's arrow is red.
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 scripts without BOM.
# Prints "ready" and keeps running until stdin closes, which also happens when the parent dies.
# Each line on stdin is the handle of the window to follow from then on, or "x y" to point at that place on screen.
param(
  # Process whose main window is followed first.
  [int]$Id,
  # Handle of the window followed first, instead of Id.
  [long]$Window,
  # Prepares everything but shows nothing. Used by automated tests.
  [switch]$Hidden
)
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public class Frame : Form {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int kind, out RECT value, int size);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint kind);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint flags);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint value);
  Rectangle last;
  bool shown;
  readonly System.Diagnostics.Stopwatch moved = new System.Diagnostics.Stopwatch();
  readonly Pointer pointer = new Pointer();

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
          Point? next2 = ParentLink.TakePoint();
          if (next2.HasValue && shown) pointer.Glide(next2.Value);
          // Fast only while something moves or a mouse button is down, because that is how windows are dragged.
          bool busy = Control.MouseButtons != MouseButtons.None || (moved.IsRunning && moved.ElapsedMilliseconds < 300);
          timer.Interval = pointer.Step() || busy ? 15 : 50;
        }
      };
      timer.Start();
      Application.Run();
    }
  }

  // The frame stays outside the visible edge, so it covers nothing. A side that would leave the screen is drawn just inside.
  static bool Covered(int x, int y) {
    foreach (Screen screen in Screen.AllScreens) if (screen.Bounds.Contains(x, y)) return true;
    return false;
  }

  // Another screen may continue past an edge, so each side is checked on its own.
  public static Rectangle OnScreen(Rectangle r, IntPtr target) {
    Rectangle s = Screen.FromHandle(target).Bounds;
    int x = Math.Max(s.Left, Math.Min(s.Right - 1, r.Left + r.Width / 2));
    int y = Math.Max(s.Top, Math.Min(s.Bottom - 1, r.Top + r.Height / 2));
    return Rectangle.FromLTRB(
      Covered(r.Left, y) ? r.Left : Math.Max(r.Left, s.Left), Covered(x, r.Top) ? r.Top : Math.Max(r.Top, s.Top),
      Covered(r.Right - 1, y) ? r.Right : Math.Min(r.Right, s.Right), Covered(x, r.Bottom - 1) ? r.Bottom : Math.Min(r.Bottom, s.Bottom));
  }

  public void Follow(IntPtr target) {
    RECT r;
    if (!IsWindowVisible(target) || IsIconic(target) || DwmGetWindowAttribute(target, 9, out r, 16) != 0) {
      if (shown) SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x97);
      shown = false;
      pointer.Away();
      return;
    }
    int edge = (int)Math.Max(4, 6 * GetDpiForWindow(target) / 96);
    Rectangle outer = OnScreen(Rectangle.FromLTRB(r.Left - edge, r.Top - edge, r.Right + edge, r.Bottom + edge), target);
    Attach(target);
    if (shown && outer == last) return;
    moved.Restart();
    // The place it points at has moved with the window.
    pointer.Away();
    if (outer.Size != last.Size) {
      Region shape = new Region(new Rectangle(Point.Empty, outer.Size));
      shape.Exclude(new Rectangle(edge, edge, outer.Width - 2 * edge, outer.Height - 2 * edge));
      Region = shape;
    }
    last = outer;
    shown = true;
    // 0x54 shows it and keeps the order set by Attach.
    SetWindowPos(Handle, IntPtr.Zero, outer.X, outer.Y, outer.Width, outer.Height, 0x54);
  }

  // Right above the target and never higher, so whatever covers the target covers these too.
  void Attach(IntPtr target) {
    IntPtr above = GetWindow(target, 3);
    while (above == Handle || above == pointer.Handle) above = GetWindow(above, 3);
    // 0x13 keeps place, size and focus. Zero is the top of the normal windows.
    SetWindowPos(pointer.Handle, above, 0, 0, 0, 0, 0x13);
    SetWindowPos(Handle, pointer.Handle, 0, 0, 0, 0, 0x13);
  }
}

// A red arrow that shows where the next click or text goes. The real mouse stays where it is.
public class Pointer : Form {
  const int GlideMs = 300;
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint flags);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint value);
  readonly PointF[] arrow = { new PointF(1, 1), new PointF(1, 24), new PointF(6.5f, 19), new PointF(10.5f, 28),
    new PointF(14.5f, 26), new PointF(10.5f, 17.5f), new PointF(18, 17.5f) };
  readonly int size = Math.Max(48, SystemInformation.CursorSize.Width * 2);
  readonly System.Diagnostics.Stopwatch clock = new System.Diagnostics.Stopwatch();
  Point from, to;
  bool placed;

  public Pointer() {
    FormBorderStyle = FormBorderStyle.None;
    AutoScaleMode = AutoScaleMode.None;
    StartPosition = FormStartPosition.Manual;
    ShowInTaskbar = false;
    BackColor = Color.Lime;
    for (int i = 0; i < arrow.Length; i++) arrow[i] = new PointF(arrow[i].X * size / 32f, arrow[i].Y * size / 32f);
  }

  protected override CreateParams CreateParams {
    get { CreateParams p = base.CreateParams; p.ExStyle |= 0x80000 | 0x20 | 0x8000000 | 0x80; return p; }
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    // Lime is see-through.
    SetLayeredWindowAttributes(Handle, 0x00FF00, 0, 1);
    SetWindowDisplayAffinity(Handle, 0x11);
  }

  protected override void OnPaint(PaintEventArgs e) {
    e.Graphics.FillPolygon(Brushes.Red, arrow);
    using (Pen edge = new Pen(Color.White, 2)) e.Graphics.DrawPolygon(edge, arrow);
  }

  // Starts at the mouse the first time, then at the place it pointed at before.
  public void Glide(Point place) {
    from = placed ? to : Cursor.Position;
    to = place;
    placed = true;
    clock.Restart();
  }

  // True while it is moving.
  public bool Step() {
    if (!clock.IsRunning) return false;
    float t = Math.Min(1f, clock.ElapsedMilliseconds / (float)GlideMs);
    float k = t * (2 - t);
    int x = (int)(from.X + (to.X - from.X) * k), y = (int)(from.Y + (to.Y - from.Y) * k);
    // Two pixels away, so the place itself is never covered when something checks what is on top there.
    SetWindowPos(Handle, IntPtr.Zero, x + 2, y + 2, size, size, 0x54);
    if (t >= 1f) clock.Stop();
    return clock.IsRunning;
  }

  public void Away() {
    clock.Stop();
    if (placed) SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x97);
    placed = false;
  }
}

public static class ParentLink {
  public static volatile bool Gone;
  static long target;
  static Point? point;
  static readonly object Gate = new object();
  public static Point? TakePoint() { lock (Gate) { Point? p = point; point = null; return p; } }
  public static long Target { get { return Interlocked.Read(ref target); } }
  public static void Watch() {
    Thread thread = new Thread(delegate() {
      try {
        string line;
        long handle;
        while ((line = Console.In.ReadLine()) != null) {
          string[] part = line.Split(' ');
          int x, y;
          if (part.Length == 2 && int.TryParse(part[0], out x) && int.TryParse(part[1], out y)) { lock (Gate) point = new Point(x, y); }
          else if (long.TryParse(line, out handle)) Interlocked.Exchange(ref target, handle);
        }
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

# Physical pixels everywhere. Must run before the first window is created.
[void][Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4))
[ParentLink]::Watch()
$frame = New-Object Frame
[void]$frame.Handle
$target = [IntPtr]::Zero
if (-not $Hidden) {
  $target = if ($Window) { [IntPtr]$Window } else { (Get-Process -Id $Id).MainWindowHandle }
  if ($target -eq [IntPtr]::Zero) { throw 'no window' }
}
try {
  if (-not $Hidden) { $frame.Follow($target) }
  [Console]::Out.WriteLine('ready')
  $frame.Run($target)
} finally {
  $frame.Dispose()
}
