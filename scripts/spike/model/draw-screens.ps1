# Draws the fixed trial images from screens/screens.json. Run only when the layout changes.
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 scripts without BOM.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$dir = Join-Path $PSScriptRoot 'screens'
$json = [IO.File]::ReadAllText((Join-Path $dir 'screens.json'), [Text.Encoding]::UTF8)
$font = New-Object Drawing.Font 'Malgun Gothic', 14, ([Drawing.FontStyle]::Regular), ([Drawing.GraphicsUnit]::Pixel)
$ink = [Drawing.Brushes]::Black
$middle = New-Object Drawing.StringFormat
$middle.LineAlignment = 'Center'
$center = New-Object Drawing.StringFormat
$center.LineAlignment = 'Center'
$center.Alignment = 'Center'

foreach ($screen in (ConvertFrom-Json $json)) {
  $bitmap = New-Object Drawing.Bitmap ([int]$screen.width), ([int]$screen.height), ([Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [Drawing.Graphics]::FromImage($bitmap)
  $g.TextRenderingHint = 'AntiAliasGridFit'
  $g.Clear([Drawing.Color]::WhiteSmoke)
  $g.FillRectangle([Drawing.Brushes]::SteelBlue, 0, 0, $screen.width, 32)
  $g.DrawString($screen.title, $font, [Drawing.Brushes]::White, (New-Object Drawing.RectangleF 12, 0, 600, 32), $middle)
  foreach ($item in $screen.items) {
    $x, $y, $w, $h = $item.rect
    $area = New-Object Drawing.RectangleF $x, $y, $w, $h
    if ($item.kind -ne 'label') {
      $fill = if ($item.kind -eq 'button') { [Drawing.Brushes]::Gainsboro } else { [Drawing.Brushes]::White }
      $g.FillRectangle($fill, $x, $y, $w, $h)
      $g.DrawRectangle([Drawing.Pens]::DimGray, $x, $y, $w - 1, $h - 1)
    }
    if ($item.kind -eq 'button') { $g.DrawString($item.text, $font, $ink, $area, $center) }
    elseif ($item.kind -eq 'field') { $g.DrawString($item.text, $font, $ink, $x + 6, $y + 6) }
    else { $g.DrawString($item.text, $font, $ink, $area, $middle) }
  }
  $g.Dispose()
  $bitmap.Save((Join-Path $dir $screen.file), [Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
}
