#!/usr/bin/env python3
"""
Build a single-file, offline PhotoRobot: photorobot.html.

Chromium taints a canvas when images are loaded from file://, which breaks
"Скачать PNG".  This script embeds every used image as a WebP data URL, so the
canvas stays clean and the page works by simply double-clicking the HTML file.

Usage:
    py tools/build_standalone.py
    py tools/build_standalone.py --quality 90
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import os
import time

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KIT_MANIFEST = os.path.join(ROOT, "assets", "parts", "manifest.js")
CELEBA_MANIFEST = os.path.join(ROOT, "assets", "parts_celeba", "manifest.js")
INDEX = os.path.join(ROOT, "index.html")
APP = os.path.join(ROOT, "app.js")
HEAD3D = os.path.join(ROOT, "head3d.js")
HEAD_MESH = os.path.join(ROOT, "assets", "head", "head_mesh.js")
HEAD_SKIN = os.path.join(ROOT, "assets", "head", "head_skin.js")
OUT = os.path.join(ROOT, "photorobot.html")


def read_manifest(path: str, marker: str):
    if not os.path.exists(path):
        return None
    text = open(path, encoding="utf-8").read()
    body = text.split("=", 1)[1].rsplit(";", 1)[0].strip()
    if body == "null":
        return None
    return json.loads(body)


class Encoder:
    def __init__(self, quality: int):
        self.quality = quality
        self.cache: dict[str, str] = {}
        self.count = 0
        self.total_bytes = 0

    def data_url(self, path: str) -> str:
        if path in self.cache:
            return self.cache[path]
        image = Image.open(path).convert("RGBA")
        buffer = io.BytesIO()
        image.save(buffer, "WEBP", quality=self.quality, method=4)
        raw = buffer.getvalue()
        url = "data:image/webp;base64," + base64.b64encode(raw).decode("ascii")
        self.cache[path] = url
        self.count += 1
        self.total_bytes += os.path.getsize(path)
        if self.count % 200 == 0:
            print(f"  {self.count} images, source {self.total_bytes / 1e6:.1f} MB")
        return url


def embed_manifest(manifest: dict, encoder: Encoder, limit: int = 0) -> dict:
    for gender in ("M", "F"):
        for category in manifest.get("categories", []):
            group = category.get("groups", {}).get(gender)
            if not group:
                continue
            base = group.get("base") or "assets/parts"
            directory = group.get("dir")
            source_items = group.get("items", [])
            if limit:
                source_items = source_items[:limit]
            items = []
            for item in source_items:
                index, x, y = item[0], item[1], item[2]
                path = os.path.join(ROOT, base, directory, f"{index}.png")
                if not os.path.exists(path):
                    continue
                items.append([index, x, y, encoder.data_url(path)])
            group["items"] = items

    for key in ("base", "baseFill"):
        values = manifest.get(key)
        if not values:
            continue
        for gender, path in list(values.items()):
            full = os.path.join(ROOT, path.replace("/", os.sep))
            if os.path.exists(full):
                values[gender] = encoder.data_url(full)
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Build single-file photorobot.html")
    parser.add_argument("--quality", type=int, default=92, help="WebP quality (0-100)")
    parser.add_argument("--limit", type=int, default=0,
                        help="keep only first N variants per category (mobile build)")
    parser.add_argument("--output", default="photorobot.html", help="output file name")
    args = parser.parse_args()

    kit = read_manifest(KIT_MANIFEST, "PHOTOROBOT_DATA")
    if not kit:
        raise SystemExit("assets/parts/manifest.js not found; run tools/build_kit.py first")
    celeba = read_manifest(CELEBA_MANIFEST, "PHOTOROBOT_CELEBA")

    encoder = Encoder(args.quality)
    started = time.time()
    print("embedding kit ...")
    kit = embed_manifest(kit, encoder, args.limit)
    if celeba:
        print("embedding CelebAMask-HQ ...")
        celeba = embed_manifest(celeba, encoder, args.limit)

    print(f"embedded {encoder.count} images in {time.time() - started:.1f}s")

    html = open(INDEX, encoding="utf-8").read()
    app = open(APP, encoding="utf-8").read()
    head3d = open(HEAD3D, encoding="utf-8").read()
    head_mesh = open(HEAD_MESH, encoding="utf-8").read()
    head_skin = open(HEAD_SKIN, encoding="utf-8").read() if os.path.exists(HEAD_SKIN) else ""

    payload = ["<script>window.PHOTOROBOT_STANDALONE = true;</script>"]
    payload.append("<script>window.PHOTOROBOT_DATA = " +
                   json.dumps(kit, ensure_ascii=False, separators=(",", ":")) + ";</script>")
    if celeba:
        payload.append("<script>window.PHOTOROBOT_CELEBA = " +
                       json.dumps(celeba, ensure_ascii=False, separators=(",", ":")) + ";</script>")
    payload.append("<script>\n" + head_mesh + "\n</script>")
    if head_skin:
        payload.append("<script>\n" + head_skin + "\n</script>")
    payload.append("<script>\n" + app + "\n</script>")
    payload.append("<script>\n" + head3d + "\n</script>")

    old_scripts = (
        '  <script src="assets/parts/manifest.js"></script>\n'
        '  <script src="assets/parts_celeba/manifest.js"></script>\n'
        '  <script src="assets/head/head_mesh.js"></script>\n'
        '  <script src="assets/head/head_skin.js"></script>\n'
        '  <script src="app.js"></script>\n'
        '  <script src="head3d.js"></script>'
    )
    if old_scripts not in html:
        raise SystemExit("script block not found in index.html")
    html = html.replace(old_scripts, "\n".join(payload))

    out_path = os.path.join(ROOT, args.output)
    with open(out_path, "w", encoding="utf-8") as fh:
        fh.write(html)
    size_mb = os.path.getsize(out_path) / 1e6
    print(f"written: {out_path} ({size_mb:.1f} MB)")


if __name__ == "__main__":
    main()
