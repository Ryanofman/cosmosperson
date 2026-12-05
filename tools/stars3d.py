#!/usr/bin/env python3
"""
Star table for the 3D views: every Gaia star in a plate-solved photo, with its measured distance.

    python tools/stars3d.py ghost-of-cassiopeia          # writes 3d/data/ghost-of-cassiopeia.json
    python tools/stars3d.py ghost-of-cassiopeia --mag 18  # fainter limit (default 17.5)

What it does, and what it does not:
  * asks the Gaia DR3 catalogue (through the GAVO TAP service) for the stars in the photo's
    field, with the Bailer-Jones et al. (2021) distances and their 16th-84th percentile range;
  * places each star on the photo with the stored plate solve, and keeps only stars the
    photo actually recorded (a local brightness peak at that position);
  * sorts the stars into evidence classes. Nothing is estimated here: a star without a good
    parallax is never given a made-up depth.

Evidence classes (see the 3D research report):
  measured  parallax signal-to-noise >= 5: the geometric distance is driven by the parallax
  assisted  weaker parallax: the catalogue's photogeometric distance leans on a Galaxy model
  unplaced  no usable distance; listed, never drawn in depth

Only sky coordinates are sent to the catalogue service.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from PIL import Image, ImageChops, ImageFilter

sys.path.insert(0, str(Path(__file__).resolve().parent))
from solve import pix2sky, sky2pix  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "gallery.json"
OUT_DIR = ROOT / "3d" / "data"
TAP_URL = "https://dc.g-vo.org/tap/sync"
PC_TO_LY = 3.26156

Image.MAX_IMAGE_PIXELS = None

# The object's own published distance (parsecs). The photograph is shown flat at this distance.
OBJECTS = {
    "ghost-of-cassiopeia": {
        "pc": 168, "pc_err": 4,
        "source": "Gamma Cassiopeiae's Hipparcos parallax; IC 63 and IC 59 lie within a few parsecs of the star "
                  "(Caputo et al. 2023; Eiermann et al. 2024)",
    },
}

OBJECTS["andromeda"] = {
    "pc": 761000, "pc_err": 11000,
    "source": "Cepheids measured with Hubble: 761 ± 11 kpc (Li et al. 2021)",
}

OBJECTS["triangulum"] = {
    "pc": 840000, "pc_err": 11000,
    "source": "Cepheids measured with Hubble: 840 ± 11 kpc (Breuval et al. 2023)",
}

# Galaxies seen as tilted discs. inclination: 90 = edge-on. pa: the major axis, degrees east of
# north. near_pa: the direction on the sky, from the centre, of the side of the disc nearer to us.
DISCS = {
    "andromeda": {
        "ra": 10.6847, "dec": 41.2687, "inclination": 77.0, "pa": 35.0, "near_pa": 305.0, "radius_kpc": 22.0,
        "sources": {
            "distance": "761 ± 11 kpc, Cepheids with Hubble (Li et al. 2021)",
            "inclination": "about 77° (widely quoted; taken here from a secondary source)",
            "pa": "35° east of north (SIMBAD, from Paturel et al. 2003); 37 to 38° is also quoted",
            "size": "major axis 199.5 arcminutes (SIMBAD), about 22 kpc in radius at this distance",
            "flat": "the disc warps from 25 kpc outwards (Corbelli et al. 2010), so inside 22 kpc a flat plane is a fair model",
            "near_side": "north-west: the dust lanes there are seen dark against the bulge, so that side is in front. "
                         "A published statement was not retrieved; this rests on the photograph and on common knowledge",
            "smeared": "the central bulge (a ball of stars, which turns into a streak across the middle), dust lanes above and below the disc, and anything behind or in front of it",
        },
        "features": [{"name": "10 kpc ring", "radius_kpc": 10.0, "source": "Block et al. 2006", "measure": True}],
        "companions": [
            {"label": "NGC 221", "name": "M32", "kpc": 763, "err": 24,
             "note": "thought to lie in front of the disc (Ford et al. 1978); distance from a secondary source"},
            {"label": "NGC 205", "name": "M110", "kpc": 825, "err": 28, "note": "distance from a secondary source (after McConnachie et al. 2005)"},
        ],
    },
}

DISCS["triangulum"] = {
    "ra": 23.4621, "dec": 30.6599, "inclination": 55.0, "pa": 22.0, "near_pa": 292.0, "radius_kpc": 7.0,
    "sources": {
        "distance": "840 ± 11 kpc, Cepheids with Hubble (Breuval et al. 2023)",
        "inclination": "52 to 58° from the motion of its gas (Kam et al. 2017; Corbelli and Walterbos 2007 adopt 52°); 55° is used here",
        "pa": "about 22° east of north (Corbelli and Walterbos 2007)",
        "size": "only the inner 7 kpc is shown",
        "flat": "the inner disc is flat out to 7 kpc; beyond that the gas warps strongly (Kam et al. 2017)",
        "near_side": "west of the long axis, because the dust lanes are more pronounced there and the arms then trail (Corbelli and "
                     "Walterbos 2007). Another group calls the evidence weak (Javadi et al. 2017)",
        "smeared": "very little: this galaxy has almost no central bulge. Its star-forming clouds may sit a little above or below "
                   "the plane, and a cloud at height z is misplaced by about 1.4 z",
    },
    "features": [{"name": "flat inside 7 kpc", "radius_kpc": 7.0, "source": "Kam et al. 2017"}],
    "landmarks": [{"label": "NGC 604", "name": "NGC 604"}, {"label": "NGC 595", "name": "NGC 595"}],
    "companions": [],
}

# Parts of the nebula with a PUBLISHED position along the line of sight, relative to the object's
# distance above (parsecs; positive = farther than the reference star, negative = nearer).
# "name" must match a label in the photo's plate solve, which says where the cloud is.
# Which pixels belong to a cloud is decided by a stated rule, not by measurement: brighter than
# a share of the cloud's own peak, within radius_arcmin of its catalogued position.
LAYERS = {
    "ghost-of-cassiopeia": {
        "reference": "Gamma Cassiopeiae",
        "source": "Eiermann et al. 2024 (dust scattering) and Caputo et al. 2023 (gas velocities)",
        "clouds": [
            {"id": "ic-63", "name": "IC 63", "los_pc": 1.9, "los_range": [1.7, 2.1], "true_pc": [2.0, 2.3], "projected_pc": 1.0,
             "radius_arcmin": 9.0, "rule": [0.10, 0.30]},
            {"id": "ic-59", "name": "IC 59", "los_pc": -4.1, "los_range": [-4.2, -4.0], "true_pc": [4.15, 4.5], "projected_pc": 1.2,
             "radius_arcmin": 9.0, "rule": [0.10, 0.30]},
        ],
    },
}
MASK_WIDTH = 1024

# Stars too bright for Gaia's parallaxes that matter to a model, from Hipparcos (van Leeuwen 2007).
BRIGHT_STARS = {
    "ghost-of-cassiopeia": [
        {"name": "Gamma Cassiopeiae", "ra": 14.177215, "dec": 60.716740, "g": 2.4, "bp_rp": -0.1,
         "plx": 5.94, "plx_err": 0.12, "source": "Hipparcos (van Leeuwen 2007)"},
    ],
}


def query_cone(ra: float, dec: float, radius: float, mag: float) -> list[dict]:
    adql = (
        "SELECT g.source_id, g.ra, g.dec, g.parallax, g.parallax_error, g.phot_g_mean_mag, "
        "g.phot_bp_mean_mag, g.phot_rp_mean_mag, d.r_med_geo, d.r_lo_geo, d.r_hi_geo, "
        "d.r_med_photogeo, d.r_lo_photogeo, d.r_hi_photogeo "
        "FROM gaia.dr3lite AS g LEFT OUTER JOIN gedr3dist.main AS d ON g.source_id = d.source_id "
        f"WHERE 1=CONTAINS(POINT('ICRS', g.ra, g.dec), CIRCLE('ICRS', {ra:.5f}, {dec:.5f}, {radius:.4f})) "
        f"AND g.phot_g_mean_mag < {mag:.2f}"
    )
    data = urllib.parse.urlencode({"REQUEST": "doQuery", "LANG": "ADQL", "FORMAT": "csv",
                                   "MAXREC": "400000", "QUERY": adql}).encode()
    for attempt in range(3):
        try:
            req = urllib.request.Request(TAP_URL, data=data, headers={"User-Agent": "astro-depth-tool/0.1"})
            text = urllib.request.urlopen(req, timeout=300).read().decode()
            return list(csv.DictReader(io.StringIO(text)))
        except OSError:
            if attempt == 2:
                raise
            time.sleep(4)
    return []


def query_gaia(ra: float, dec: float, radius: float, mag: float) -> list[dict]:
    """One query for a small field; a wide field is covered by overlapping small circles,
    because the service refuses one large request."""
    tile = 0.75
    if radius <= 1.0:
        return query_cone(ra, dec, radius, mag)
    step, rows, seen = tile * math.sqrt(3), [], set()
    n = int(math.ceil((radius + tile) / (step * math.sqrt(3) / 2))) + 1
    centres = []
    for j in range(-n, n + 1):
        for i in range(-n, n + 1):
            dx, dy = (i + 0.5 * (j % 2)) * step, j * step * math.sqrt(3) / 2
            if math.hypot(dx, dy) <= radius + tile * 0.6:
                centres.append((ra + dx / math.cos(math.radians(dec + dy)), dec + dy))
    for k, (r, d) in enumerate(centres, 1):
        for row in query_cone(r, d, tile, mag):
            if row["source_id"] not in seen:
                seen.add(row["source_id"])
                rows.append(row)
        print(f"    tile {k} of {len(centres)}: {len(rows)} stars so far", flush=True)
    return rows


def num(v):
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def recorded(lum, w: int, h: int, x: float, y: float) -> float:
    """How far the photo's brightness at (x, y) stands above its surroundings (0-255 scale)."""
    xi, yi = int(round(x)), int(round(y))
    if xi < 3 or yi < 3 or xi >= w - 3 or yi >= h - 3:
        return 0.0
    peak = max(lum[xx, yy] for xx in range(xi - 1, xi + 2) for yy in range(yi - 1, yi + 2))
    ring = [lum[xx, yy] for xx in range(max(0, xi - 9), min(w, xi + 10), 3)
            for yy in range(max(0, yi - 9), min(h, yi + 10), 3)
            if abs(xx - xi) >= 6 or abs(yy - yi) >= 6]
    ring.sort()
    return peak - (ring[len(ring) // 2] if ring else 0)


def make_layers(entry: dict, spec: dict, root: Path, out_dir: Path) -> dict | None:
    """Soft masks saying which pixels are drawn at each cloud's published depth.

    Stars are suppressed first with a plain median filter (nothing generative), so a star in
    front of a cloud does not count as cloud. Then, inside a circle round the catalogued
    position, a pixel belongs to the cloud by how far it stands above the sky around the
    circle: 0 below rule[0] of the way to the cloud's peak, fully at rule[1]."""
    solve = entry["solve"]
    labels = {n: a for a in solve.get("annotations", []) for n in a.get("names", [])}
    crop = entry.get("crop") or {}
    W, H = entry["width"], entry["height"]
    jpgs = (entry.get("sources") or {}).get("jpg") or []
    pick = next((j for j in jpgs if max(j["w"], j["h"]) >= 1600), jpgs[-1])
    img = Image.open(root / pick["src"]).convert("RGB")
    mw, mh = MASK_WIDTH, round(MASK_WIDTH * H / W)
    calm = img.resize((mw, mh), Image.LANCZOS).filter(ImageFilter.MedianFilter(9)).filter(ImageFilter.GaussianBlur(2))
    lum = calm.convert("L")
    px = lum.load()
    k = mw / W                                           # photo px -> mask px
    channels, clouds = [], []
    for c in spec["clouds"]:
        a = labels.get(c["name"])
        if a is None:
            print(f"  !! no plate-solve label for {c['name']}; layer skipped")
            continue
        cx, cy = (a["x"] - crop.get("x", 0)) * k, (a["y"] - crop.get("y", 0)) * k
        R = c["radius_arcmin"] * 60 / solve["pixscale"] * k
        inside, ring = [], []
        for y in range(max(0, int(cy - 1.4 * R)), min(mh, int(cy + 1.4 * R) + 1)):
            for x in range(max(0, int(cx - 1.4 * R)), min(mw, int(cx + 1.4 * R) + 1)):
                d = math.hypot(x - cx, y - cy)
                if d <= R:
                    inside.append(px[x, y])
                elif d <= 1.4 * R:
                    ring.append(px[x, y])
        inside.sort(); ring.sort()
        sky = ring[len(ring) // 2] if ring else 0
        peak = inside[int(len(inside) * 0.995)] if inside else 255
        lo, hi = sky + c["rule"][0] * (peak - sky), sky + c["rule"][1] * (peak - sky)
        m = Image.new("L", (mw, mh), 0)
        mp = m.load()
        sw = sx = sy = 0.0
        for y in range(max(0, int(cy - R)), min(mh, int(cy + R) + 1)):
            for x in range(max(0, int(cx - R)), min(mw, int(cx + R) + 1)):
                d = math.hypot(x - cx, y - cy) / R
                if d >= 1:
                    continue
                t = min(1.0, max(0.0, (px[x, y] - lo) / max(1e-6, hi - lo)))
                t = t * t * (3 - 2 * t)                       # smooth step
                edge = min(1.0, (1 - d) / 0.25)               # fade out towards the circle's rim
                v = t * edge
                mp[x, y] = round(255 * v)
                sw += v; sx += v * x; sy += v * y
        m = m.filter(ImageFilter.GaussianBlur(1.5))
        channels.append(m)
        clouds.append({"id": c["id"], "name": c["name"], "los_pc": c["los_pc"], "los_range": c["los_range"],
                       "true_pc": c["true_pc"], "projected_pc": c.get("projected_pc"), "centroid": [round(sx / sw / k, 1), round(sy / sw / k, 1)] if sw else [a["x"], a["y"]],
                       "share_of_frame": round(sw / (mw * mh), 4),
                       "rule": f"within {c['radius_arcmin']:g} arcmin of the catalogued position, from {c['rule'][0]:.0%} "
                               f"to {c['rule'][1]:.0%} of the way from the surrounding sky to the cloud's peak brightness"})
    if not clouds:
        return None
    # two clouds must never claim more than the whole pixel
    while len(channels) < 3:
        channels.append(Image.new("L", (mw, mh), 0))
    total = ImageChops.add(channels[0], channels[1])
    if total.getextrema()[1] >= 255:
        channels[1] = ImageChops.subtract(channels[1], ImageChops.subtract(ImageChops.add(channels[0], channels[1], 1, 0), total))
    name = f"{entry['id']}.layers.png"
    Image.merge("RGB", channels[:3]).save(out_dir / name, optimize=True)
    return {"mask": f"3d/data/{name}", "mask_channels": [c["id"] for c in clouds], "reference": spec["reference"],
            "source": spec["source"], "clouds": clouds,
            "star_suppression": "median filter (9 px at 1024 px width) before the brightness rule; no generative tool"}


def make_disc(entry: dict, spec: dict, root: Path, starless_src: str) -> dict:
    """Where a galaxy's disc lies in the photograph: its centre, the direction of its major
    axis and of its near side in photo pixels, plus the same orientation measured from the
    photograph itself as a cross-check."""
    import numpy as np
    solve = entry["solve"]
    wcs = solve["wcs"]
    crop = entry.get("crop") or {}
    k = (crop.get("full") or [entry["width"]])[0] / wcs["width"]
    ox, oy = crop.get("x", 0), crop.get("y", 0)
    to_px = lambda ra, dec: (lambda p: (p[0] * k - ox, p[1] * k - oy))(sky2pix(wcs, ra, dec))
    cx, cy = to_px(spec["ra"], spec["dec"])

    def direction(pa: float, step: float = 0.2):
        ra = spec["ra"] + step * math.sin(math.radians(pa)) / math.cos(math.radians(spec["dec"]))
        x, y = to_px(ra, spec["dec"] + step * math.cos(math.radians(pa)))
        n = math.hypot(x - cx, y - cy)
        return [(x - cx) / n, (y - cy) / n]

    labels = {n: a for a in solve.get("annotations", []) for n in a.get("names", [])}
    companions = []
    for c in spec.get("companions", []):
        a = labels.get(c["label"])
        if a:
            companions.append({**c, "x": a["x"] - ox, "y": a["y"] - oy, "r": max(a.get("r") or 0, 0.012 * entry["width"])})
    major, near = direction(spec["pa"]), direction(spec["near_pa"])

    # The photograph's own measurements of the disc, from the starless picture with the companions left out
    img = np.asarray(Image.open(root / starless_src).convert("RGB"), dtype=np.float32)
    f = entry["width"] / img.shape[1]
    yy, xx = np.mgrid[0:img.shape[0], 0:img.shape[1]]
    px, py = xx * f, yy * f
    ok = np.ones(img.shape[:2], bool)
    for c in companions:
        ok &= np.hypot(px - c["x"], py - c["y"]) > c["r"] * 1.8
    # (a) the direction its light is elongated along: second moments of its brighter part
    lum = img.mean(2)
    lum = np.clip(lum - np.median(np.r_[lum[:20].ravel(), lum[-20:].ravel()]), 0, None) * ok
    w = (lum > 0.12 * lum.max()).astype(np.float64)
    dx, dy = px - cx, py - cy
    cov = np.array([[(w * dx * dx).sum(), (w * dx * dy).sum()], [(w * dx * dy).sum(), (w * dy * dy).sum()]]) / w.sum()
    val, vec = np.linalg.eigh(cov)
    ax = vec[:, 1]
    r0, d0 = pix2sky(wcs, (cx + ox) / k, (cy + oy) / k)
    r1, d1 = pix2sky(wcs, (cx + ox + 400 * ax[0]) / k, (cy + oy + 400 * ax[1]) / k)
    pa_photo = math.degrees(math.atan2((r1 - r0) * math.cos(math.radians(d0)), d1 - d0)) % 180
    # (b) its ring of young blue stars: how far out it lies along the long axis and along the short one.
    #     On the sky a round ring in a tilted disc is an ellipse, and short / long = cos(tilt).
    kpc = solve["pixscale"] * math.pi / 648000 * OBJECTS[entry["id"]]["pc"] / 1000        # kiloparsecs per photo pixel
    a, b = (dx * major[0] + dy * major[1]) * kpc, (dx * near[0] + dy * near[1]) * kpc
    blue = img[..., 2] - img[..., 0]

    def bump(coord, other, lo, hi, step):
        """Where the blue excess stands highest above its smooth trend, along one half-axis."""
        edges = np.arange(lo, hi, step)
        sel = ok & (np.abs(other) < np.abs(coord) * math.tan(math.radians(12)))
        prof = np.array([blue[sel & (coord >= e) & (coord < e + step)].mean() for e in edges])
        resid = prof - np.polyval(np.polyfit(edges, prof, 3), edges)
        return float(edges[int(np.argmax(resid))] + step / 2)
    touches = bool(w[:3].any() or w[-3:].any() or w[:, :3].any() or w[:, -3:].any())      # the frame cuts the galaxy off
    ring = None
    if any(ft.get("measure") for ft in spec.get("features", [])):
        R = next(ft for ft in spec["features"] if ft.get("measure"))["radius_kpc"]
        cosi = math.cos(math.radians(spec["inclination"]))
        longs = [bump(a, b, 0.5 * R, 1.5 * R, 0.25), bump(-a, b, 0.5 * R, 1.5 * R, 0.25)]
        shorts = [bump(b, a, 0.5 * R * cosi, 1.5 * R * cosi, 0.1), bump(-b, a, 0.5 * R * cosi, 1.5 * R * cosi, 0.1)]
        ratio = (sum(shorts) / 2) / (sum(longs) / 2)
        ring = {"long_kpc": [round(v, 2) for v in longs], "short_kpc": {"near_side": round(shorts[0], 2), "far_side": round(shorts[1], 2)},
                "tilt_if_round": round(math.degrees(math.acos(min(1.0, ratio))), 1), "published_kpc": R}

    return {"centre": [round(cx, 1), round(cy, 1)], "major": major, "near": near,
            "inclination": spec["inclination"], "pa": spec["pa"], "radius_kpc": spec["radius_kpc"],
            "photo": {"pa": round(pa_photo, 1), "pa_reliable": not touches, "ring": ring},
            "features": spec.get("features", []), "companions": companions,
            "landmarks": [{**m, "x": labels[m["label"]]["x"] - ox, "y": labels[m["label"]]["y"] - oy}
                          for m in spec.get("landmarks", []) if m["label"] in labels],
            "sources": spec["sources"]}


def make_starless(entry: dict, stars: list, root: Path, out_dir: Path, keep: list | None = None) -> dict | None:
    """The picture with its MEASURED stars lifted off, for use away from the Earth view, where
    those stars are drawn as points at their own distances. Stars without a measured distance
    stay on the picture, because there is nowhere honest to move them to.

    Nothing generative: a star's light is whatever stands above a median-smoothed copy of the
    picture, within a reach that grows with the star's catalogue brightness; those pixels are
    replaced by a smooth blend of the star-free pixels around them (normalised convolution).
    The mask of replaced pixels is saved beside the picture so the viewer can show it."""
    try:
        import numpy as np
        from scipy import ndimage as ndi
    except ImportError:
        print("  !! numpy and scipy are needed for the starless picture; skipped")
        return None
    W = entry["width"]
    jpgs = (entry.get("sources") or {}).get("jpg") or []
    pick = next((j for j in jpgs if max(j["w"], j["h"]) >= 3200), jpgs[-1])
    img = np.asarray(Image.open(root / pick["src"]).convert("RGB"), dtype=np.float32)
    h, w = img.shape[:2]
    k = w / W
    lum = img.mean(axis=2)

    def above_background(shrink: int, size: int):
        small = ndi.zoom(lum, 1 / shrink, order=1)
        bg = ndi.median_filter(small, size=size)
        bg = ndi.zoom(bg, (h / bg.shape[0], w / bg.shape[1]), order=1)
        return lum - bg

    # windows a few star-widths across, so a star stands out even on bright nebula but nebula structure does not
    fine, broad = above_background(2, 7), above_background(4, 15)      # ~14 px and ~60 px windows
    yy, xx = np.mgrid[0:h, 0:w]
    reach_faint = np.zeros((h, w), bool)
    reach_bright = np.zeros((h, w), bool)
    core = np.zeros((h, w), bool)
    lifted = 0
    for s in stars:
        if s[7] != 1 or s[2] is None:
            continue
        if any(math.hypot(s[0] - kx, s[1] - ky) < kr for kx, ky, kr in keep or []):
            continue                                      # inside a companion galaxy: leave its light alone
        x, y, g = s[0] * k, s[1] * k, s[2]
        r = min(60.0, max(2.5, 2.5 + 55.0 * 10 ** (-0.2 * (g - 6.0)))) * (w / 3200)
        x0, x1, y0, y1 = max(0, int(x - r - 1)), min(w, int(x + r + 2)), max(0, int(y - r - 1)), min(h, int(y + r + 2))
        if x0 >= x1 or y0 >= y1:
            continue
        d2 = (xx[y0:y1, x0:x1] - x) ** 2 + (yy[y0:y1, x0:x1] - y) ** 2
        (reach_bright if g < 11 else reach_faint)[y0:y1, x0:x1] |= d2 <= r * r
        core[y0:y1, x0:x1] |= d2 <= (1.6 * w / 3200) ** 2
        lifted += 1
    star = ((fine > 5) & reach_faint) | ((broad > 5) & reach_bright) | core
    star = ndi.binary_dilation(star, iterations=2)
    soft = np.clip(ndi.gaussian_filter(star.astype(np.float32), 1.2) * 1.6, 0, 1)

    # fill from the nearest pixels that are not being replaced (and not an obvious unmeasured star)
    source = ~ndi.binary_dilation(star, iterations=1) & ~(fine > 18)
    src = source.astype(np.float32)
    fill = np.zeros_like(img)
    done = np.zeros((h, w), bool)
    for sigma in (2, 4, 8, 16, 40):
        den = ndi.gaussian_filter(src, sigma)
        ok = (den > 0.2) & ~done
        if ok.any():
            for c in range(3):
                num = ndi.gaussian_filter(img[..., c] * src, sigma)
                fill[..., c][ok] = num[ok] / den[ok]
            done |= ok
    fill[~done] = img[~done]
    out = img * (1 - soft[..., None]) + fill * soft[..., None]

    name, mask_name = f"{entry['id']}.starless.jpg", f"{entry['id']}.starless-mask.png"
    Image.fromarray(np.clip(out + 0.5, 0, 255).astype(np.uint8)).save(out_dir / name, "JPEG", quality=90, subsampling=0, optimize=True)
    Image.fromarray((soft * 255).astype(np.uint8)).resize((w // 2, h // 2), Image.LANCZOS).save(out_dir / mask_name, optimize=True)
    return {"src": f"3d/data/{name}", "mask": f"3d/data/{mask_name}", "stars_lifted": lifted,
            "pixels_replaced": round(float((soft > 0.5).mean()), 4),
            "method": "each measured star's light (what stands above a median-smoothed copy of the picture, within a reach set by "
                      "its catalogue brightness) is replaced by a smooth blend of the star-free pixels around it; no generative tool"}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("id", help="photo id from gallery.json")
    ap.add_argument("--mag", type=float, default=17.5, help="faintest Gaia G magnitude to ask for")
    ap.add_argument("--contrast", type=float, default=10.0,
                    help="a star counts as recorded when it stands this far above its surroundings (0-255)")
    args = ap.parse_args()

    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    entry = next((e for e in manifest["images"] if e["id"] == args.id), None)
    if entry is None:
        print(f"no photo with id {args.id}")
        return 1
    solve = entry.get("solve") or {}
    wcs = solve.get("wcs")
    if solve.get("status") != "solved" or not wcs:
        print("this photo has no plate solve; run the build with ASTROMETRY_API_KEY first")
        return 1

    crop = entry.get("crop") or {}
    frame_w = (crop.get("full") or [entry["width"]])[0]
    k = frame_w / wcs["width"]                       # solved px -> photo px (untrimmed frame)
    ox, oy = crop.get("x", 0), crop.get("y", 0)
    W, H = entry["width"], entry["height"]

    # the photo at a working size, to check that each catalogue star was really recorded
    jpgs = (entry.get("sources") or {}).get("jpg") or []
    pick = next((s for s in jpgs if max(s["w"], s["h"]) >= 3200), jpgs[-1])
    img = Image.open(ROOT / pick["src"]).convert("L")
    iw, ih = img.size
    lum = img.load()
    sx = iw / W

    print(f"{args.id}: asking Gaia DR3 for stars to G {args.mag} within {solve['radius'] * 1.02:.3f} deg …")
    t0 = time.time()
    rows = query_gaia(solve["ra"], solve["dec"], solve["radius"] * 1.02, args.mag)
    print(f"  {len(rows)} catalogue stars in {time.time() - t0:.0f} s")

    stars, counts = [], {"measured": 0, "assisted": 0, "unplaced": 0}
    in_frame = not_recorded = 0
    for r in rows:
        p = sky2pix(wcs, float(r["ra"]), float(r["dec"]))
        if p is None:
            continue
        x, y = p[0] * k - ox, p[1] * k - oy
        if not (0 <= x < W and 0 <= y < H):
            continue
        in_frame += 1
        if recorded(lum, iw, ih, x * sx, y * sx) < args.contrast:
            not_recorded += 1
            continue
        plx, err = num(r["parallax"]), num(r["parallax_error"])
        snr = plx / err if plx is not None and err else None
        g = num(r["phot_g_mean_mag"])
        bp, rp = num(r["phot_bp_mean_mag"]), num(r["phot_rp_mean_mag"])
        geo = [num(r["r_med_geo"]), num(r["r_lo_geo"]), num(r["r_hi_geo"])]
        pgeo = [num(r["r_med_photogeo"]), num(r["r_lo_photogeo"]), num(r["r_hi_photogeo"])]
        if snr is not None and snr >= 5 and all(v is not None for v in geo):
            cls, d = "measured", geo
        elif all(v is not None for v in pgeo):
            cls, d = "assisted", pgeo
        elif all(v is not None for v in geo):
            cls, d = "assisted", geo
        else:
            cls, d = "unplaced", [None, None, None]
        counts[cls] += 1
        stars.append([round(x, 1), round(y, 1), round(g, 2) if g is not None else None,
                      round(bp - rp, 2) if bp is not None and rp is not None else None,
                      *(round(v, 1) if v is not None else None for v in d),
                      {"measured": 1, "assisted": 2, "unplaced": 0}[cls]])

    named = []
    for b in BRIGHT_STARS.get(args.id, []):
        p = sky2pix(wcs, b["ra"], b["dec"])
        if p is None:
            continue
        x, y = p[0] * k - ox, p[1] * k - oy
        if not (0 <= x < W and 0 <= y < H):
            continue
        d = 1000.0 / b["plx"]
        lo, hi = 1000.0 / (b["plx"] + b["plx_err"]), 1000.0 / (b["plx"] - b["plx_err"])
        named.append({"name": b["name"], "x": round(x, 1), "y": round(y, 1), "g": b["g"], "bp_rp": b["bp_rp"],
                      "pc": [round(d, 1), round(lo, 1), round(hi, 1)], "source": b["source"]})

    stars.sort(key=lambda s: (s[2] is None, s[2]))          # brightest first
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    layers = make_layers(entry, LAYERS[args.id], ROOT, OUT_DIR) if args.id in LAYERS else None
    keep = []
    if args.id in DISCS:                                 # companion galaxies, from the plate solve's labels
        found = {n: a for a in solve.get("annotations", []) for n in a.get("names", [])}
        keep = [(found[c["label"]]["x"] - ox, found[c["label"]]["y"] - oy, 1.3 * max(found[c["label"]].get("r") or 0, 0.012 * W))
                for c in DISCS[args.id].get("companions", []) if c["label"] in found]
    starless = make_starless(entry, stars, ROOT, OUT_DIR, keep)
    out = {
        "id": args.id,
        "title": entry["title"],
        "made": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "image": {"width": W, "height": H, "pixscale": solve["pixscale"], "fov": solve["fov"],
                  "ra": solve["ra"], "dec": solve["dec"]},
        "catalogue": {
            "stars": "Gaia DR3 (gaia.dr3lite via the GAVO TAP service)",
            "distances": "Bailer-Jones et al. 2021 (gedr3dist): median and 16th-84th percentiles, parsecs",
            "magnitude_limit": args.mag,
            "queried": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        },
        "classes": {"1": "measured: parallax signal-to-noise of 5 or better, geometric distance",
                    "2": "model-assisted: weaker parallax, distance leans on a model of the Galaxy",
                    "0": "unplaced: no usable distance"},
        "object": OBJECTS.get(args.id),
        "layers": layers,
        "starless": starless,
        "disc": make_disc(entry, DISCS[args.id], ROOT, starless["src"]) if args.id in DISCS and starless else None,
        "counts": {**counts, "in_frame": in_frame, "not_recorded_in_photo": not_recorded},
        "columns": ["x", "y", "g", "bp_rp", "pc", "pc_lo", "pc_hi", "class"],
        "stars": stars,
        "named": named,
    }
    path = OUT_DIR / f"{args.id}.json"
    if path.exists():                                   # keep what tools/shapes3d.py added
        try:
            previous = json.loads(path.read_text(encoding="utf-8"))
            if previous.get("shapes"):
                out["shapes"] = previous["shapes"]
        except ValueError:
            pass
    path.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    if out.get("disc"):                                 # the disc page does not need the star table
        small = {key: out[key] for key in ("id", "title", "made", "image", "catalogue", "object", "counts", "starless", "disc")}
        (OUT_DIR / f"{args.id}.disc.json").write_text(json.dumps(small, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    total = sum(counts.values())
    print(f"  in the frame: {in_frame}; recorded by the photo: {total}")
    print(f"  measured {counts['measured']}, model-assisted {counts['assisted']}, unplaced {counts['unplaced']}")
    if starless:
        print(f"  starless picture: {starless['stars_lifted']} measured stars lifted, {starless['pixels_replaced']:.1%} of pixels replaced")
    for c in (layers or {}).get("clouds", []):
        print(f"  layer {c['name']}: {abs(c['los_pc'])} pc {'behind' if c['los_pc'] > 0 else 'in front of'} the reference star; "
              f"{c['share_of_frame']:.1%} of the frame; centroid {c['centroid']}")
    for n in named:
        print(f"  {n['name']}: {n['pc'][0]} pc ({n['pc'][0] * PC_TO_LY:.0f} ly), {n['source']}")
    print(f"  wrote {path.relative_to(ROOT)} ({path.stat().st_size / 1024:.0f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
