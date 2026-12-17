"""Generate the PWA icons (white wheel on cobalt) with only the standard library."""

import math
import struct
import sys
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parents[1] / "src" / "cycling_coach" / "web"
BG = (46, 85, 230)
C1, C2 = (255, 255, 255), (255, 255, 255)


def coverage(x: float, y: float, size: int) -> float:
    """0..1: how much of the wheel covers point (x, y)."""
    cx = cy = size / 2
    dx, dy = x - cx, y - cy
    r = math.hypot(dx, dy) / size  # normalized radius
    ring = 0.27 <= r <= 0.33
    hub = r <= 0.055
    spoke = False
    if 0.05 < r < 0.28:
        ang = math.atan2(dy, dx)
        for k in range(8):
            a = k * math.pi / 4
            dist = abs(math.sin(ang - a)) * r
            if dist < 0.012 and math.cos(ang - a) > 0:
                spoke = True
    return 1.0 if (ring or hub or spoke) else 0.0


def render(size: int) -> bytes:
    ss = 3
    rows = []
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            cov = 0.0
            for sy in range(ss):
                for sx in range(ss):
                    cov += coverage(px + (sx + .5) / ss, py + (sy + .5) / ss, size)
            cov /= ss * ss
            t = (px + py) / (2 * size)
            fg = [C1[i] + (C2[i] - C1[i]) * t for i in range(3)]
            row += bytes(int(BG[i] + (fg[i] - BG[i]) * cov) for i in range(3))
        rows.append(bytes(row))
    raw = zlib.compress(b"".join(rows), 9)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)) + chunk(b"IDAT", raw) + chunk(b"IEND", b"")


for s in (180, 192, 512):
    (OUT / f"icon-{s}.png").write_bytes(render(s))
    print("wrote", OUT / f"icon-{s}.png", file=sys.stderr)
