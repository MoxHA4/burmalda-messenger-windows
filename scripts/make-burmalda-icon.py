#!/usr/bin/env python3
"""Deterministic multi-size Windows ICO generator for the Burmalda Desktop icon.

Source is the byte-exact authoritative website favicon vector
(frontend/public/favicon.svg,
SHA-256 897444aeee24c43856e184302f5115ab7f2089e3e96485ccc32ea47345bd68f1), checked in
here as resources/burmalda-icon.svg.

Uses only tools already present on the build host: system Python 3 with PyGObject
GdkPixbuf (librsvg loader) + Pillow (no pip/npm/system installs). Output is
byte-deterministic: fixed sizes/order, fixed PNG compression, no timestamps or
metadata.

Usage:
  /usr/bin/python3 scripts/make-burmalda-icon.py \
      resources/burmalda-icon.svg resources/burmalda.ico
"""
import hashlib
import io
import struct
import sys

import gi
from PIL import Image

gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf  # noqa: E402

EXPECTED_SVG_SHA256 = '897444aeee24c43856e184302f5115ab7f2089e3e96485ccc32ea47345bd68f1'
SIZES = [16, 24, 32, 48, 64, 128, 256]
# 16..48 as uncompressed 32-bit DIBs for the widest icon-loader compatibility
# (notably NSIS's installer/uninstaller icon parser); 64..256 as PNG entries,
# which Windows Vista+ and Electron support for high-DPI shell surfaces.
DIB_SIZES = {16, 24, 32, 48}
PNG_SIZES = {64, 128, 256}


def render_rgba(svg_path, size):
    pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(svg_path, size, size, True)
    if not pixbuf.get_has_alpha():
        raise SystemExit('rendered Burmalda icon has no alpha channel')
    width, height, stride = pixbuf.get_width(), pixbuf.get_height(), pixbuf.get_rowstride()
    raw = bytes(pixbuf.get_pixels())
    rgba = bytearray(width * height * 4)
    for y in range(height):
        rgba[y * width * 4:(y + 1) * width * 4] = raw[y * stride:y * stride + width * 4]
    return Image.frombytes('RGBA', (width, height), bytes(rgba))


def png_bytes(image):
    out = io.BytesIO()
    # No timestamp/metadata; fixed filter/compression for deterministic bytes.
    image.save(out, format='PNG', optimize=False, compress_level=9)
    return out.getvalue()


def dib_bytes(image):
    width, height = image.size
    rgba = image.tobytes()
    xor = bytearray()
    for y in range(height - 1, -1, -1):
        row = rgba[y * width * 4:(y + 1) * width * 4]
        for x in range(width):
            r, g, b, a = row[x * 4:x * 4 + 4]
            # Straight-alpha 32-bit BGRA XOR bitmap (top-down source -> bottom-up DIB).
            xor.extend((b, g, r, a))
    and_stride = ((width + 31) // 32) * 4
    and_mask = bytearray()
    for y in range(height - 1, -1, -1):
        row = rgba[y * width * 4:(y + 1) * width * 4]
        bits = bytearray(and_stride)
        for x in range(width):
            if row[x * 4 + 3] == 0:
                bits[x // 8] |= 0x80 >> (x % 8)
        and_mask.extend(bits)
    header = struct.pack(
        '<IiiHHIIiiII',
        40,                # biSize
        width,             # biWidth
        height * 2,        # biHeight (XOR + AND)
        1,                 # biPlanes
        32,                # biBitCount
        0,                 # biCompression = BI_RGB
        len(xor) + len(and_mask),
        0, 0, 0, 0,
    )
    return header + bytes(xor) + bytes(and_mask)


def main():
    if len(sys.argv) != 3:
        raise SystemExit('usage: make-burmalda-icon.py <source.svg> <output.ico>')
    src_path, out_path = sys.argv[1], sys.argv[2]
    svg = open(src_path, 'rb').read()
    digest = hashlib.sha256(svg).hexdigest()
    if digest != EXPECTED_SVG_SHA256:
        raise SystemExit(f'authoritative Burmalda SVG hash mismatch: {digest}')
    entries = []
    for size in SIZES:
        image = render_rgba(src_path, size)
        if size in DIB_SIZES:
            data = dib_bytes(image)
        elif size in PNG_SIZES:
            data = png_bytes(image)
        else:
            raise AssertionError(size)
        entries.append((size, data))
    header = struct.pack('<HHH', 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    directory = bytearray()
    payload = bytearray()
    for size, data in entries:
        directory.extend(struct.pack(
            '<BBBBHHII',
            0 if size == 256 else size,
            0 if size == 256 else size,
            0, 0, 1, 32, len(data), offset,
        ))
        payload.extend(data)
        offset += len(data)
    icon = header + bytes(directory) + bytes(payload)
    with open(out_path, 'wb') as tool:
        tool.write(icon)
    print(hashlib.sha256(icon).hexdigest(), len(icon), out_path)


if __name__ == '__main__':
    main()
