#!/usr/bin/env python3
"""
Build the PhotoRobot part library.

The source kit (assets/face_features + assets/face_featuresBMP) stores each
facial element as a hard-edged grayscale cut-out of a whole face.  Compositing
those cut-outs directly produces bright "skin patches" and visible seams.

This script converts every element into a *shading residual*:

    residual = element / blur(element)

Skin becomes almost white (neutral for "multiply"), while eyebrows, eyes,
lips, hair and nose shading stay dark.  A neutral base face is built from the
median of many aligned identities.  The browser then draws

    base  ->  base * residual(hair) * residual(brow) * ...

which removes patch borders and tone jumps without any AI.

Outputs:
    assets/parts/base_{M,F}.png
    assets/parts/{hair,brow,eyes,nose,mouth,chin}_{M,F}/<index>.png
    assets/parts/manifest.js
"""
from __future__ import annotations

import argparse
import json
import os
import sys

import cv2
import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS = os.path.join(ROOT, "assets")
SRC_PNG = os.path.join(ASSETS, "face_features")
SRC_DATA = os.path.join(ASSETS, "face_featuresBMP")
OUT_DIR = os.path.join(ASSETS, "parts")

W, H = 800, 900
CX, CY = 400, 450

CATEGORIES = [
    ("hair", "ВОЛОСЫ", "Волосы"),
    ("brow", "БРОВИ", "Брови"),
    ("eyes", "ГЛАЗА", "Глаза"),
    ("nose", "НОС", "Нос"),
    ("mouth", "РОТ", "Рот"),
    ("chin", "ПОДБОРОДОК", "Подбородок"),
]
GENDER_RU = {"M": "М", "F": "Ж"}

SIGMA = {"hair": 80, "brow": 22, "eyes": 22, "nose": 60, "mouth": 32, "chin": 80}
STRENGTH = {"hair": 1.0, "brow": 1.0, "eyes": 1.0, "nose": 0.90, "mouth": 1.0, "chin": 1.0}
GAMMA = {"hair": 1.0, "brow": 0.85, "eyes": 0.80, "nose": 0.90, "mouth": 0.85, "chin": 1.0}
# How far (px) from a cut-out edge the residual fades back to neutral.
EDGE_FADE = 16.0


def read_data(gender: str, cat_ru: str) -> dict[int, tuple[int, int]]:
    path = os.path.join(SRC_DATA, f"{cat_ru}({GENDER_RU[gender]})", "Data.txt")
    result: dict[int, tuple[int, int]] = {}
    with open(path, encoding="cp1251") as fh:
        for line in fh:
            parts = line.strip().split("#")
            if len(parts) < 5:
                continue
            index = int(parts[1].split("-")[1].split(".")[0])
            result[index] = (int(parts[3]), int(parts[4]))
    return result


def load_patch(gender: str, cat_ru: str, index: int) -> np.ndarray | None:
    path = os.path.join(SRC_PNG, f"{cat_ru}({GENDER_RU[gender]})", f"{index}.png")
    if not os.path.exists(path):
        return None
    return np.array(Image.open(path).convert("RGBA"))


def compose(gender: str, indices: dict[str, int], data: dict[str, dict[int, tuple[int, int]]]) -> np.ndarray:
    canvas = np.full((H, W), 40.0, np.float32)
    for key, cat_ru, _ in CATEGORIES:
        index = indices.get(key)
        if not index:
            continue
        patch = load_patch(gender, cat_ru, index)
        if patch is None or index not in data[key]:
            continue
        x, y = data[key][index]
        px, py = CX + x, CY + y
        h, w = patch.shape[:2]
        alpha = patch[:, :, 3].astype(np.float32) / 255.0
        roi = canvas[py:py + h, px:px + w]
        roi[:] = roi * (1 - alpha) + patch[:, :, 0].astype(np.float32) * alpha
    return canvas


def ellipse_mask(cx: float, cy: float, rx: float, ry: float, feather: float = 0) -> np.ndarray:
    mask = np.zeros((H, W), np.float32)
    cv2.ellipse(mask, (int(cx), int(cy)), (int(rx), int(ry)), 0, 0, 360, 1.0, -1)
    if feather > 0:
        mask = cv2.GaussianBlur(mask, (0, 0), feather)
    return mask


def category_mask(key: str) -> np.ndarray:
    """Soft region in face coordinates where a residual may be applied."""
    if key == "brow":
        mask = np.maximum(ellipse_mask(CX - 75, CY - 42, 85, 24),
                          ellipse_mask(CX + 75, CY - 42, 85, 24))
    elif key == "eyes":
        mask = np.maximum(ellipse_mask(CX - 72, CY - 4, 78, 30),
                          ellipse_mask(CX + 72, CY - 4, 78, 30))
    elif key == "nose":
        mask = ellipse_mask(CX, CY + 48, 62, 100)
    elif key == "mouth":
        mask = ellipse_mask(CX, CY + 166, 82, 42)
    elif key == "chin":
        return np.ones((H, W), np.float32)
    else:
        return np.ones((H, W), np.float32)
    return cv2.GaussianBlur(mask, (0, 0), 12)


def portrait_mask() -> np.ndarray:
    mask = ellipse_mask(CX, CY + 35, 305, 405)
    return cv2.GaussianBlur(mask, (0, 0), 10)


def build_base(gender: str, data: dict[str, dict[int, tuple[int, int]]], sample: int = 60) -> tuple[np.ndarray, np.ndarray]:
    common = set(data["hair"])
    for key, _, _ in CATEGORIES:
        common &= set(data[key])
    indices = sorted(common)
    step = max(1, len(indices) // sample)
    chosen = indices[::step][:sample]

    stack = [compose(gender, {k: i for k, _, _ in CATEGORIES}, data) for i in chosen]
    median = np.median(np.stack(stack), axis=0).astype(np.float32)

    # Large median removes eyes/brows/lips but keeps broad face shading.
    smooth = cv2.medianBlur(median.astype(np.uint8), 51).astype(np.float32)

    # Forehead must stay in the base: the kit has no separate forehead layer.
    forehead = np.zeros((H, W), np.float32)
    cv2.ellipse(forehead, (CX, CY - 115), (195, 125), 0, 0, 360, 1.0, -1)
    forehead = cv2.GaussianBlur(forehead, (0, 0), 25)

    # Very dark areas are hair/eyes; replace them with a smooth skin field.
    # A soft weight preserves real mid-tone shading (forehead, cheeks, jaw).
    field = cv2.GaussianBlur(smooth, (0, 0), 45)
    dark = np.clip((105.0 - smooth) / 45.0, 0, 1)
    feature = np.zeros((H, W), np.float32)
    for key in ["brow", "eyes", "mouth"]:
        feature = np.maximum(feature, category_mask(key))
    weight = np.clip(dark + 0.65 * feature, 0, 1)
    base = smooth * (1 - weight) + field * weight
    base = cv2.GaussianBlur(base, (0, 0), 2.0)
    base = np.clip((base - 25.0) * 1.25 + 42.0, 0, 255)

    # Compress the bright forehead hotspot: the median base blows it out and
    # the face starts to look like a mask with a white patch on the forehead.
    hi = 188.0
    base = np.where(base > hi, hi + (base - hi) * 0.45, base)
    # Broad flattening keeps the face from looking like a plastic mannequin.
    broad = cv2.GaussianBlur(base, (0, 0), 55)
    base = base * 0.72 + broad * 0.28

    # Gentle vignette so the base does not look like a flat cut-out.
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    nx = (xx - CX) / 240.0
    ny = (yy - CY - 40) / 310.0
    base *= 1.0 - 0.10 * np.clip(nx ** 2 + 0.5 * ny ** 2 - 0.35, 0, 1)

    # A bit of grain keeps the smooth mannequin from looking plastic; the
    # low-frequency mottling breaks the uniform clay tone of the cheeks.
    rng = np.random.default_rng(12345)
    mottle = rng.normal(0.0, 1.0, (H, W)).astype(np.float32)
    mottle = cv2.GaussianBlur(mottle, (0, 0), 18)
    mottle *= 3.2 / (float(np.std(mottle)) + 1e-6)
    base += mottle + rng.normal(0.0, 1.8, (H, W)).astype(np.float32)
    base = np.clip(base, 0, 255)

    # The median lower face carries dark jaw/neck shadows.  Replace it with a
    # cheek-tone field so no grey smudge remains under the chin.
    face_pixels = base[(yy > 360) & (yy < 540) & (base > 70)]
    cheek = float(np.percentile(face_pixels, 55)) if face_pixels.size else 150.0
    if face_pixels.size:
        lower = cheek * (1.0 - 0.06 * np.clip((yy - 620.0) / 140.0, 0, 1))
        weight = 0.90 * np.clip((yy - 600.0) / 80.0, 0, 1)
        base = base * (1 - weight) + lower * weight
        base = np.clip(base, 0, 255)

    # Remove hair shading from the base: the median keeps grey hair bands,
    # which show up as a dark ring around the hair layer at the silhouette.
    hair = np.zeros((H, W), np.float32)
    hair_indices = sorted(data["hair"])
    step_h = max(1, len(hair_indices) // 40)
    for index in hair_indices[::step_h]:
        patch = load_patch(gender, "ВОЛОСЫ", index)
        if patch is None:
            continue
        x, y = data["hair"][index]
        px, py = CX + x, CY + y
        h, w = patch.shape[:2]
        roi = hair[py:py + h, px:px + w]
        roi[:] = np.maximum(roi, patch[:, :, 3].astype(np.float32) / 255.0)
    hair = cv2.GaussianBlur(hair, (0, 0), 12)
    skin_flat = cheek * (1.0 + 0.05 * np.clip((380.0 - yy) / 260.0, -1.0, 1.0))
    base = base * (1.0 - 0.85 * hair) + skin_flat * (0.85 * hair)
    base = np.clip(base, 0, 255)

    # Skin silhouette = union of all non-hair patches + forehead.
    skin = np.zeros((H, W), np.float32)
    for key, cat_ru, _ in CATEGORIES:
        if key == "hair":
            continue
        for index in sorted(data[key])[::max(1, len(data[key]) // 50)]:
            patch = load_patch(gender, cat_ru, index)
            if patch is None:
                continue
            x, y = data[key][index]
            px, py = CX + x, CY + y
            h, w = patch.shape[:2]
            roi = skin[py:py + h, px:px + w]
            roi[:] = np.maximum(roi, patch[:, :, 3].astype(np.float32) / 255.0)
    skin = cv2.morphologyEx((skin > 0.2).astype(np.uint8), cv2.MORPH_CLOSE, np.ones((21, 21), np.uint8))
    skin = cv2.GaussianBlur(skin.astype(np.float32), (0, 0), 4)
    alpha = np.clip(np.maximum(skin, forehead), 0, 1)
    # Keep only the head/face; the neck and shoulders are not part of the
    # photorobot and leave a grey blob under the jaw.  A wide feather blends
    # the silhouette into the background instead of a hard sticker edge.
    face_oval = ellipse_mask(CX, CY + 10, 232, 290, feather=14)
    alpha = np.minimum(alpha, face_oval)

    # Let the face sink into the dark background: darken the RGB toward the
    # silhouette so the feathered alpha does not read as a bright glow.
    edge = np.clip(alpha / 0.92, 0.0, 1.0)
    base = base * (0.12 + 0.88 * edge ** 1.6)
    base = np.clip(base, 0, 255)

    rgba = np.dstack([base, alpha * 255.0]).astype(np.uint8)

    # Flat skin field used only as a substrate under hair and imported parts.
    # It is masked by (1 - base alpha) in the browser, so it never covers the
    # shaded face itself.
    skin_pixels = base[(alpha > 0.5) & (base > 70) & (base < 245)]
    skin_level = float(np.percentile(skin_pixels, 60)) if skin_pixels.size else 150.0
    yy = np.mgrid[0:H, 0:W][0].astype(np.float32)
    fill = skin_level * (0.95 + 0.05 * np.clip((yy - 220.0) / 480.0, 0, 1))
    fill = np.clip(fill, 0, 255).astype(np.uint8)
    return rgba, fill


def residualize(gender: str, key: str, cat_ru: str, index: int,
                data: dict[str, dict[int, tuple[int, int]]]) -> tuple[np.ndarray, tuple[int, int]] | None:
    patch = load_patch(gender, cat_ru, index)
    if patch is None or index not in data[key]:
        return None

    x, y = data[key][index]
    gray = patch[:, :, 0].astype(np.float32)
    alpha = patch[:, :, 3].astype(np.float32) / 255.0

    # Normalised-convolution blur: transparent pixels do not pull the estimate.
    sigma = SIGMA[key]
    num = cv2.GaussianBlur(gray * alpha, (0, 0), sigma)
    den = cv2.GaussianBlur(alpha, (0, 0), sigma)
    flat = np.maximum(num / np.maximum(den, 1e-3), 12.0)

    residual = np.clip(gray / flat, 0, 1.6) ** GAMMA[key]

    # Kit cut-outs have a hard boundary; near it the blur estimate drops and
    # the residual turns dark, drawing a visible outline around the patch.
    # Fade the residual to neutral (1.0) toward the edge for all non-hair parts.
    if key != "hair":
        inside = (alpha > 0.5).astype(np.uint8)
        dist = cv2.distanceTransform(inside, cv2.DIST_L2, 5).astype(np.float32)
        t = np.clip(dist / EDGE_FADE, 0.0, 1.0)
        t = t * t * (3.0 - 2.0 * t)
        residual = residual * t + 1.0 * (1.0 - t)

    residual = np.clip(residual, 0, 1.6) * 255.0

    # Soft, slightly eroded alpha; remove the original hard edge.
    # Hair is trimmed by a couple of pixels to cut the light fringe left by the
    # original BMP cut-out, then barely feathered.
    if key == "hair":
        core = cv2.erode((alpha > 0.5).astype(np.uint8), np.ones((3, 3), np.uint8))
        core = cv2.erode(core, np.ones((3, 3), np.uint8))
        soft = cv2.GaussianBlur(core.astype(np.float32), (0, 0), 0.8)
    else:
        core = cv2.erode((alpha > 0.5).astype(np.uint8), np.ones((2, 2), np.uint8))
        soft = cv2.GaussianBlur(core.astype(np.float32), (0, 0), 1.0) * alpha

    px, py = CX + x, CY + y
    h, w = patch.shape[:2]
    soft *= category_mask(key)[py:py + h, px:px + w] * STRENGTH[key]

    layer = np.dstack([np.clip(residual, 0, 255), np.clip(soft, 0, 1) * 255.0]).astype(np.uint8)
    return layer, (x, y)


def save_la(array: np.ndarray, path: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    image = Image.fromarray(array, "LA")
    image.save(path, format="PNG", optimize=True)


def save_l(array: np.ndarray, path: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    Image.fromarray(array, "L").save(path, format="PNG", optimize=True)


def build_gender(gender: str, preview: bool) -> dict:
    data = {k: read_data(gender, ru) for k, ru, _ in CATEGORIES}

    print(f"[{gender}] building base ...")
    base, fill = build_base(gender, data)
    save_la(base, os.path.join(OUT_DIR, f"base_{gender}.png"))
    save_l(fill, os.path.join(OUT_DIR, f"base_{gender}_fill.png"))

    groups = {}
    for key, cat_ru, label in CATEGORIES:
        print(f"[{gender}] {key}: {len(data[key])} variants")
        out_dir = os.path.join(OUT_DIR, f"{key}_{gender}")
        items = []
        for index in sorted(data[key]):
            result = residualize(gender, key, cat_ru, index, data)
            if result is None:
                continue
            layer, (x, y) = result
            save_la(layer, os.path.join(out_dir, f"{index}.png"))
            items.append([index, x, y])
        groups[gender] = {
            "dir": f"{key}_{gender}",
            "items": items,
        }
    return {"label": groups_label(gender), "groups": groups}


def groups_label(gender: str) -> str:
    return "Мужчины" if gender == "M" else "Женщины"


def write_manifest(all_categories: list[dict]) -> None:
    manifest = {
        "version": 1,
        "canvas": {"w": W, "h": H, "cx": CX, "cy": CY},
        "base": {
            "M": f"assets/parts/base_M.png",
            "F": f"assets/parts/base_F.png",
        },
        "baseFill": {
            "M": f"assets/parts/base_M_fill.png",
            "F": f"assets/parts/base_F_fill.png",
        },
        "categories": all_categories,
    }
    path = os.path.join(OUT_DIR, "manifest.js")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("window.PHOTOROBOT_DATA = ")
        json.dump(manifest, fh, ensure_ascii=False, separators=(",", ":"))
        fh.write(";\n")
    print("manifest:", path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Build PhotoRobot residual part library")
    parser.add_argument("--limit", type=int, default=0, help="process only N variants per category (debug)")
    parser.add_argument("--no-base", action="store_true", help="skip base generation")
    parser.add_argument("--base-only", action="store_true", help="rebuild only the base faces")
    args = parser.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)
    all_categories = []
    for key, cat_ru, label in CATEGORIES:
        entry = {"key": key, "label": label, "groups": {}}
        all_categories.append(entry)

    if args.base_only:
        for gender in ("M", "F"):
            data = {k: read_data(gender, ru) for k, ru, _ in CATEGORIES}
            print(f"[{gender}] base ...")
            base, fill = build_base(gender, data)
            save_la(base, os.path.join(OUT_DIR, f"base_{gender}.png"))
            save_l(fill, os.path.join(OUT_DIR, f"base_{gender}_fill.png"))
        print("done")
        return

    for gender in ("M", "F"):
        data = {k: read_data(gender, ru) for k, ru, _ in CATEGORIES}

        if not args.no_base:
            print(f"[{gender}] base ...")
            base, fill = build_base(gender, data)
            save_la(base, os.path.join(OUT_DIR, f"base_{gender}.png"))
            save_l(fill, os.path.join(OUT_DIR, f"base_{gender}_fill.png"))

        for entry, (key, cat_ru, label) in zip(all_categories, CATEGORIES):
            indices = sorted(data[key])
            if args.limit:
                indices = indices[:args.limit]
            print(f"[{gender}] {key}: {len(indices)} / {len(data[key])}")
            out_dir = os.path.join(OUT_DIR, f"{key}_{gender}")
            items = []
            for n, index in enumerate(indices, 1):
                result = residualize(gender, key, cat_ru, index, data)
                if result is None:
                    continue
                layer, (x, y) = result
                save_la(layer, os.path.join(out_dir, f"{index}.png"))
                items.append([index, x, y])
                if n % 100 == 0:
                    print(f"    {n}/{len(indices)}")
            entry["groups"][gender] = {"dir": f"{key}_{gender}", "items": items}

    write_manifest(all_categories)
    print("done")


if __name__ == "__main__":
    main()
