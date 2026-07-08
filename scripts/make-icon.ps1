# scripts/make-icon.ps1
# Generates build/icon.png (256x256) and build/icon.ico from scratch using
# System.Drawing. Renders a minimal "a." mark in cyan on dark — matches the
# landing-page cypherpunk style.
#
# Run once on Windows before `npm run dist`:
#   powershell -ExecutionPolicy Bypass -File scripts\make-icon.ps1

param(
  [int]$Size = 256
)

Add-Type -AssemblyName System.Drawing

$bmp = New-Object System.Drawing.Bitmap $Size, $Size
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

# Dark background with subtle scanline (matches app palette #0e0e10)
$bg = [System.Drawing.Color]::FromArgb(14, 14, 16)
$g.Clear($bg)

# Subtle scanlines (1px every 8px at 0.04 alpha)
$scanColor = [System.Drawing.Color]::FromArgb(10, 0, 229, 255)
$scanBrush = New-Object System.Drawing.SolidBrush $scanColor
for ($y = 0; $y -lt $Size; $y += 8) {
  $g.FillRectangle($scanBrush, 0, $y, $Size, 1)
}
$scanBrush.Dispose()

# Cyan "a." mark
$cyan = [System.Drawing.Color]::FromArgb(0, 229, 255)
$brush = New-Object System.Drawing.SolidBrush $cyan
$font = New-Object System.Drawing.Font 'Consolas', ($Size * 0.55), ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
$sf = New-Object System.Drawing.StringFormat
$sf.Alignment = [System.Drawing.StringAlignment]::Center
$sf.LineAlignment = [System.Drawing.StringAlignment]::Center
$rect = New-Object System.Drawing.RectangleF 0, 0, $Size, ($Size * 0.9)
$g.DrawString('a.', $font, $brush, $rect, $sf)

$brush.Dispose()
$font.Dispose()
$g.Dispose()

$bmp.Save("$PSScriptRoot\..\build\icon.png", [System.Drawing.Imaging.ImageFormat]::Png)

# Build multi-resolution ICO: 16, 32, 48, 64, 128, 256
$sizes = 16, 32, 48, 64, 128, 256
$pngBytes = [System.IO.File]::ReadAllBytes("$PSScriptRoot\..\build\icon.png")

# System.Drawing.Icon doesn't accept multi-res from PNGs easily, so we
# hand-build the ICO container.
$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter $ms

# ICONDIR
$bw.Write([UInt16]0)        # reserved
$bw.Write([UInt16]1)        # type 1 = icon
$bw.Write([UInt16]$sizes.Count)

# We'll rewrite the header once we know the image-data offsets.
$headerBytes = $bw.BaseStream.Position
$bw.Write([UInt32]0)        # placeholder for images-data size (set later)

$entrySize = 16
$entriesStart = $bw.BaseStream.Position
$bw.Write([Byte[]] (New-Object Byte[] ($entrySize * $sizes.Count)))  # placeholder entries

# Write each PNG as an image entry
$entries = @()
$offset = $entriesStart + ($entrySize * $sizes.Count)
foreach ($s in $sizes) {
  # Render this size
  $b = New-Object System.Drawing.Bitmap $bmp, $s, $s
  $tmp = New-Object System.IO.MemoryStream
  $b.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
  $b.Dispose()
  $data = $tmp.ToArray()
  $tmp.Dispose()

  $w = if ($s -ge 256) { 0 } else { $s }   # ICO uses 0 for 256
  $h = if ($s -ge 256) { 0 } else { $s }

  $entries += [PSCustomObject]@{
    w=$w; h=$h; size=$data.Length; offset=$offset
  }
  $bw.Write($data)
  $offset += $data.Length
}

# Now go back and fill in entries + image-data-size
$bw.Flush()
$ms.Position = $entriesStart
foreach ($e in $entries) {
  $bw.Write([Byte]$e.w)
  $bw.Write([Byte]$e.h)
  $bw.Write([Byte]0)         # colors in palette
  $bw.Write([Byte]0)         # reserved
  $bw.Write([UInt16]1)       # color planes
  $bw.Write([UInt16]32)      # bits per pixel
  $bw.Write([UInt32]$e.size)
  $bw.Write([UInt32]$e.offset)
}

# Total image data = full file size minus header (6 bytes dir + 16*N entries)
$imageDataSize = [UInt32]($ms.Length - 6 - ($entrySize * $sizes.Count))
$ms.Position = 4    # the field we zeroed
$bw.Write([UInt32]$imageDataSize)

$bw.Flush()
[System.IO.File]::WriteAllBytes("$PSScriptRoot\..\build\icon.ico", $ms.ToArray())
$bw.Dispose()
$ms.Dispose()
$bmp.Dispose()

Write-Host "Wrote build\icon.png and build\icon.ico"
