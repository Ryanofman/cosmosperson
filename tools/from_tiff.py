#!/usr/bin/env python3
"""Make the site's copy of a photo from a TIFF master.

A browser cannot show a TIFF, and GitHub refuses any file over 100 MB, so a master such as a
16-bit PixInsight TIFF (often over a gigabyte) cannot be published as it is. This writes a
JPEG beside it that the build treats as the photo's original: the same pixels at the same
size, 8 bits per channel, sRGB, colour at full resolution (4:4:4). Every size on the site is
then made from that one file, so the master is encoded once, gently, instead of passing
through an export first. The TIFF stays on this computer: gallery/*.tif is in .gitignore.

    python tools/from_tiff.py gallery/Dragon_3xUpsampled_Dusty_V2.tif
    python tools/from_tiff.py master.tif --out gallery/Name.jpg --quality 97

Reads what PixInsight writes: uncompressed RGB, 8 or 16 bits per channel or 32-bit floating
point (0-1). The pixels are read straight from the file a block of rows at a time, so a
gigabyte master needs well under a gigabyte of memory. Nothing in the TIFF is changed.

After writing, the JPEG is read back and compared with the master, and the difference is
printed in brightness levels (0-255), so the cost of the conversion is a measured number.
"""
from __future__ import annotations

import argparse
import io
import struct
import sys
from pathlib import Path

try:
    import numpy as np
    from PIL import Image, ImageCms
except ImportError:
    sys.exit("This tool needs numpy and Pillow:  python -m pip install numpy pillow")

Image.MAX_IMAGE_PIXELS = None
ROWS = 600                      # rows handled at a time


def read_tags(f) -> tuple[dict, str]:
    """The first image directory of a classic TIFF or a BigTIFF, as {tag: values}."""
    head = f.read(16)
    if head[:2] not in (b"II", b"MM"):
        raise ValueError("not a TIFF file")
    bo = "<" if head[:2] == b"II" else ">"
    magic = struct.unpack(bo + "H", head[2:4])[0]
    big = magic == 43
    if magic not in (42, 43):
        raise ValueError("not a TIFF file")
    f.seek(struct.unpack(bo + "Q", head[8:16])[0] if big else struct.unpack(bo + "I", head[4:8])[0])
    count = struct.unpack(bo + ("Q" if big else "H"), f.read(8 if big else 2))[0]
    raw = [struct.unpack(bo + ("HHQ8s" if big else "HHI4s"), f.read(20 if big else 12)) for _ in range(count)]
    size = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8, 17: 8, 18: 8}
    code = {1: "B", 3: "H", 4: "I", 6: "b", 8: "h", 9: "i", 11: "f", 12: "d", 16: "Q", 17: "q", 18: "Q"}
    tags = {}
    for tag, typ, n, val in raw:
        length = size.get(typ, 1) * n
        if length <= len(val):
            data = val[:length]
        else:
            f.seek(struct.unpack(bo + ("Q" if big else "I"), val)[0])
            data = f.read(length)
        if typ in code:
            tags[tag] = list(struct.unpack(bo + code[typ] * n, data))
        else:
            tags[tag] = data                      # text, rationals, undefined bytes (the ICC profile)
    return tags, bo


class Master:
    """Rows of an uncompressed RGB TIFF, converted to 8-bit on the way out."""

    def __init__(self, path: Path):
        self.path = path
        with open(path, "rb") as f:
            t, self.bo = read_tags(f)
        one = lambda tag, default=None: (t[tag][0] if tag in t else default)
        self.w, self.h = one(256), one(257)
        self.bits = t.get(258, [1])
        self.spp = one(277, 1)
        self.fmt = one(339, 1)                    # 1 unsigned integer, 3 floating point
        problems = []
        if one(259, 1) != 1:
            problems.append("it is compressed (save it without compression)")
        if one(284, 1) != 1:
            problems.append("its channels are stored as separate planes")
        if one(262) != 2 or self.spp < 3:
            problems.append("it is not an RGB image")
        if 322 in t:
            problems.append("it is stored in tiles, not strips")
        if len(set(self.bits)) != 1 or (self.bits[0], self.fmt) not in ((8, 1), (16, 1), (32, 3)):
            problems.append(f"its sample format ({self.bits[0]} bits, format {self.fmt}) is not 8-bit, 16-bit or 32-bit float")
        if problems:
            raise ValueError("cannot read this TIFF: " + "; ".join(problems))
        self.depth = self.bits[0]
        self.dtype = np.dtype({8: "u1", 16: self.bo + "u2", 32: self.bo + "f4"}[self.depth])
        self.offsets, self.counts = t[273], t[279]
        self.rows_per_strip = one(278, self.h)
        self.row_bytes = self.w * self.spp * self.dtype.itemsize
        self.icc = t.get(34675) if isinstance(t.get(34675), (bytes, bytearray)) else None
        # one unbroken block of pixels (how PixInsight writes) can be mapped directly
        steps = np.diff(np.asarray(self.offsets, dtype=np.int64))
        self.contiguous = bool(len(steps) == 0 or np.all(steps == self.rows_per_strip * self.row_bytes))
        self._map = (np.memmap(path, dtype=self.dtype, mode="r", offset=self.offsets[0],
                               shape=(self.h, self.w, self.spp)) if self.contiguous else None)

    def rows(self, y0: int, y1: int) -> np.ndarray:
        """Rows y0..y1 as stored (all channels)."""
        if self._map is not None:
            return np.asarray(self._map[y0:y1])
        out = np.empty((y1 - y0, self.w, self.spp), self.dtype)
        with open(self.path, "rb") as f:
            for y in range(y0, y1):
                strip, inside = divmod(y, self.rows_per_strip)
                f.seek(self.offsets[strip] + inside * self.row_bytes)
                out[y - y0] = np.frombuffer(f.read(self.row_bytes), self.dtype).reshape(self.w, self.spp)
        return out

    def rows8(self, y0: int, y1: int) -> np.ndarray:
        """Rows y0..y1 as 8-bit RGB, rounded to the nearest level."""
        a = self.rows(y0, y1)[..., :3]
        if self.depth == 8:
            return np.ascontiguousarray(a)
        if self.depth == 16:
            return ((a.astype(np.uint32) * 255 + 32767) // 65535).astype(np.uint8)
        return np.clip(np.nan_to_num(a.astype(np.float32)) * 255 + 0.5, 0, 255).astype(np.uint8)

    def levels(self, y0: int, y1: int) -> np.ndarray:
        """Rows y0..y1 in 8-bit units but unrounded, for measuring."""
        a = self.rows(y0, y1)[..., :3].astype(np.float32)
        return a * {8: 1.0, 16: 255 / 65535, 32: 255.0}[self.depth]


def srgb_transform(icc: bytes | None):
    """A colour transform to sRGB when the master's profile is something else, else None."""
    if not icc:
        return None, "no colour profile in the master; taken to be sRGB"
    try:
        src = ImageCms.ImageCmsProfile(io.BytesIO(icc))
        name = (ImageCms.getProfileDescription(src) or "").strip()
    except Exception as exc:
        return None, f"could not read the master's colour profile ({exc}); taken to be sRGB"
    if "srgb" in name.lower():
        return None, f"colour profile: {name} (kept)"
    return (ImageCms.buildTransform(src, ImageCms.createProfile("sRGB"), "RGB", "RGB"),
            f"colour profile: {name}, converted to sRGB")


def sky_noise(master: Master) -> float:
    """Grain of the darker half of a few sample patches, in 8-bit levels: how far pixels sit
    from the mean of their own 8 x 8 block. Grain of about 0.3 or more breaks up the steps a
    smooth dark sky would otherwise show (banding) once it is rounded to 8 bits. An enlarged
    picture is smooth from one pixel to the next, so the grain is measured over a block."""
    found = []
    for fy in (0.1, 0.3, 0.5, 0.7, 0.9):
        y = min(master.h - 200, int(fy * master.h))
        lum = master.levels(y, y + 200).mean(axis=2)
        for fx in (0.1, 0.5, 0.9):
            x = min(master.w - 200, int(fx * master.w))
            blocks = lum[:, x:x + 200].reshape(25, 8, 25, 8)
            d = blocks - blocks.mean(axis=(1, 3), keepdims=True)
            dark = blocks.mean(axis=(1, 3)) <= np.median(blocks.mean(axis=(1, 3)))
            found.append(float(np.median(np.abs(d.transpose(0, 2, 1, 3)[dark])) * 1.4826))
    return float(np.median(found))


def main() -> int:
    ap = argparse.ArgumentParser(description="Make the site's JPEG copy of a TIFF master.")
    ap.add_argument("tiff", type=Path, help="the TIFF master")
    ap.add_argument("--out", type=Path, help="where to write the JPEG (default: beside the TIFF, same name)")
    ap.add_argument("--quality", type=int, default=95, help="JPEG quality, 1-100 (default 95)")
    args = ap.parse_args()
    if not args.tiff.exists():
        sys.exit(f"no such file: {args.tiff}")
    out = args.out or args.tiff.with_suffix(".jpg")
    if out.resolve() == args.tiff.resolve():
        sys.exit("the output would overwrite the master")

    try:
        master = Master(args.tiff)
    except ValueError as exc:
        sys.exit(str(exc))
    print(f"{args.tiff.name}: {master.w} x {master.h}, {master.depth} bits per channel, "
          f"{args.tiff.stat().st_size / 1e6:,.0f} MB")
    transform, note = srgb_transform(master.icc)
    print(f"  {note}")
    noise = sky_noise(master)
    print(f"  grain of the dark sky: {noise:.2f} levels"
          + ("" if noise >= 0.3 else "  !! very smooth: look for steps in the dark sky of the result"))

    # the whole picture as 8-bit RGB (three bytes a pixel)
    rgb = np.empty((master.h, master.w, 3), np.uint8)
    for y in range(0, master.h, ROWS):
        block = master.rows8(y, min(master.h, y + ROWS))
        if transform is not None:
            block = np.asarray(ImageCms.applyTransform(Image.fromarray(block), transform))
        rgb[y:y + block.shape[0]] = block
    profile = (master.icc if transform is None and master.icc
               else ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes())
    replaced = out.exists()
    Image.fromarray(rgb).save(out, "JPEG", quality=args.quality, subsampling=0, optimize=True, icc_profile=profile)
    print(f"  wrote {out} ({out.stat().st_size / 1e6:.1f} MB, quality {args.quality}, 4:4:4)"
          + (" - replaced the earlier copy" if replaced else ""))
    if out.stat().st_size > 95e6:
        print("  !! over 95 MB: GitHub refuses files above 100 MB; lower --quality")

    # what the conversion cost, measured against the master itself
    back = np.asarray(Image.open(out).convert("RGB"))
    total, worst, n, big = 0.0, 0.0, 0, 0
    for y in range(0, master.h, ROWS):
        truth = master.levels(y, min(master.h, y + ROWS)) if transform is None else rgb[y:y + ROWS].astype(np.float32)
        d = np.abs(back[y:y + truth.shape[0]].astype(np.float32) - truth)
        total += float(d.sum()); n += d.size; worst = max(worst, float(d.max())); big += int((d > 4).sum())
    print(f"  against the master: mean difference {total / n:.2f} levels of 255, largest {worst:.0f}, "
          f"{big / n * 100:.4f}% of values off by more than 4")
    return 0


if __name__ == "__main__":
    sys.exit(main())
