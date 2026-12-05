#!/bin/sh
# Render the app icons from pwa/icon.svg. Run from ledger/. Needs rsvg-convert
# (librsvg). The PNGs are committed, so the build itself never needs this.
#
#   ledger/pwa/public/icons/   the phone build's icons
#   frontend/public/icons/     the cloud app's icons (its manifest lists them)
set -eu
cd "$(dirname "$0")/.."
src=pwa/icon.svg
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# "any" icons fill the square; maskable ones keep the glyph inside the 80%
# safe zone, because Android crops them to a circle or squircle.
sed 's/GLYPH_SCALE/1/' "$src" > "$tmp/any.svg"
sed 's/GLYPH_SCALE/0.72/' "$src" > "$tmp/maskable.svg"

render() { rsvg-convert -w "$2" -h "$2" "$tmp/$1.svg" -o "$3"; }

out=pwa/public/icons
mkdir -p "$out"
render any 192 "$out/icon-192.png"
render any 512 "$out/icon-512.png"
render maskable 192 "$out/icon-maskable-192.png"
render maskable 512 "$out/icon-maskable-512.png"
render maskable 180 "$out/apple-touch-icon.png"
render any 32 "$out/favicon-32.png"

front=../frontend/public/icons
mkdir -p "$front"
render any 192 "$front/icon-192.png"
render any 512 "$front/icon-512.png"
render maskable 512 "$front/icon-maskable-512.png"
render maskable 180 "$front/apple-touch-icon.png"
echo "icons written"
