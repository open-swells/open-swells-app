#!/bin/sh
# Redraws the app's logo images from the SVGs in ../brand. Run it after the
# logo changes (needs rsvg-convert: `brew install librsvg`), then rebuild:
#   sh scripts/brand-assets.sh
set -eu
cd "$(dirname "$0")/../assets"
brand=../../brand

# place <svg> <canvas px> <art px> <background> <out>: the art, centered.
place() {
  rsvg-convert --page-width "$2" --page-height "$2" -w "$3" -h "$3" \
    --left=$((($2 - $3) / 2)) --top=$((($2 - $3) / 2)) -b "$4" "$1" -o "$5"
}

# iOS rounds the corners itself. Drawing the square 3% oversize trims its thin
# frame, which rounding would otherwise cut through at the corners.
place $brand/openswells-mark-black.svg 1024 1056 '#ffffff' icon.png
# Android masks to the middle two thirds: the art just overfills that.
place $brand/openswells-mark-black.svg 1024 740 none adaptive-icon.png
place $brand/openswells-mark-white.svg 512 512 none splash-icon.png

# In-app logos, at 1x, 2x and 3x. The pixel mark stays at whole multiples of
# its 32px grid.
for scale in 1 2 3; do
  suffix=$([ $scale = 1 ] || echo "@${scale}x")
  rsvg-convert -h $((24 * scale)) $brand/openswells-white.svg -o "logo$suffix.png"
  rsvg-convert -h $((32 * scale)) $brand/openswells-mark-small-white.svg -o "mark-small$suffix.png"
  rsvg-convert -h $((72 * scale)) $brand/openswells-mark-white.svg -o "mark$suffix.png"
done
