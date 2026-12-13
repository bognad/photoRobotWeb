#!/usr/bin/env python3
"""
Import facial parts from CelebAMask-HQ into the PhotoRobot residual format.

The official dataset is ~30 GB.  This importer can instead pull a sample from
the Hugging Face datasets-server API (image + 19-class label), align every
face to the kit's canonical eye/nose/mouth positions, and write residual
layers that the browser can mix with the built-in kit.

Usage:
    py tools/import_celeba_hq.py --count 200
    py tools/import_celeba_hq.py --count 2000 --offset 0

The generated source is exposed as window.PHOTOROBOT_CELEBA and appears in the
"База" selector of the web app.

Label ids (Hugging Face version):
    0 background, 1 hair, 2 hat, 3 ear_r, 4 skin, 5 l_brow, 6 r_brow,
    7 l_eye, 8 r_eye, 9 eye_g, 10 nose, 11 u_lip, 12 l_lip, 13 mouth,
    14 cloth, 15 neck, 16 neck_l, 17 l_ear, 18 r_ear
"""
from __future__ import annotations

import argparse
import json
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import quote

import cv2
import numpy as np
import requests
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "assets", "parts_celeba")
CACHE_DIR = os.path.join(ROOT, "datasets", "celebamask_hq", "api")

W, H, CX, CY = 800, 900, 400, 450
TARGET_EYE_DIST = 144.0
TARGET_EYE_Y = -4.0
TARGET_FACE_WIDTH = 330.0

CATEGORIES = [
    ("hair", "Волосы"),
    ("brow", "Брови"),
    ("eyes", "Глаза"),
    ("nose", "Нос"),
    ("mouth", "Рот"),
    ("chin", "Подбородок"),
]
SIGMA = {"hair": 80, "brow": 22, "eyes": 22, "nose": 60, "mouth": 32, "chin": 80}
GAMMA = {"hair": 1.0, "brow": 1.40, "eyes": 1.35, "nose": 1.35, "mouth": 1.35, "chin": 1.0}
STRENGTH = {"hair": 1.0, "brow": 1.0, "eyes": 1.0, "nose": 0.90, "mouth": 1.0, "chin": 0.50}

LABELS = {
    "hair": [1],
    "brow": [5, 6],
    "eyes": [7, 8],
    "nose": [10],
    "mouth": [11, 12, 13],
    "eye_g": [9],
    "skin": [4],
    "hat": [2],
}


def ellipse_mask(cx: float, cy: float, rx: float, ry: float) -> np.ndarray:
    mask = np.zeros((H, W), np.float32)
    cv2.ellipse(mask, (int(cx), int(cy)), (int(rx), int(ry)), 0, 0, 360, 1.0, -1)
    return cv2.GaussianBlur(mask, (0, 0), 12)


def category_mask(key: str) -> np.ndarray:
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
        mask = ellipse_mask(CX, CY + 190, 150, 120)
    else:
        return np.ones((H, W), np.float32)
    return mask


DILATE = {"hair": 2, "brow": 12, "eyes": 12, "nose": 16, "mouth": 10, "chin": 12}
ALPHA_BOOST = {"hair": 1.0, "brow": 1.45, "eyes": 1.5, "nose": 1.35, "mouth": 1.45, "chin": 1.0}


def fetch_rows(offset: int, length: int) -> list[dict]:
    url = (
        "https://datasets-server.huggingface.co/rows"
        f"?dataset={quote('v-xchen-v/celebamask_hq')}&config=default&split=train"
        f"&offset={offset}&length={length}"
    )
    response = requests.get(url, timeout=90)
    response.raise_for_status()
    return response.json().get("rows", [])


def download(url: str, path: str) -> None:
    if os.path.exists(path) and os.path.getsize(path) > 1000:
        return
    tmp = path + ".part"
    with requests.get(url, timeout=180, stream=True) as response:
        response.raise_for_status()
        with open(tmp, "wb") as fh:
            for chunk in response.iter_content(65536):
                fh.write(chunk)
    os.replace(tmp, path)


def prepare_cache(count: int, offset: int, workers: int) -> list[tuple[int, str, str]]:
    os.makedirs(CACHE_DIR, exist_ok=True)
    tasks = []
    rows = []
    page = 0
    while len(rows) < count:
        batch = fetch_rows(offset + page * 100, min(100, count - len(rows)))
        if not batch:
            break
        rows.extend(batch)
        page += 1
        if page > 50:
            break

    for entry in rows:
        row = entry["row"]
        row_idx = int(entry["row_idx"])
        image_path = os.path.join(CACHE_DIR, f"{row_idx}_image.jpg")
        label_path = os.path.join(CACHE_DIR, f"{row_idx}_label.jpg")
        tasks.append((row_idx, row["image"]["src"], image_path))
        tasks.append((row_idx, row["label"]["src"], label_path))

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(download, url, path): path for _, url, path in tasks}
        done = 0
        for future in as_completed(futures):
            done += 1
            try:
                future.result()
            except Exception as exc:  # noqa: BLE001
                print("  download failed:", futures[future], exc)
            if done % 40 == 0 or done == len(futures):
                print(f"  downloaded {done}/{len(futures)}")

    result = []
    for entry in rows:
        row_idx = int(entry["row_idx"])
        result.append((
            row_idx,
            os.path.join(CACHE_DIR, f"{row_idx}_image.jpg"),
            os.path.join(CACHE_DIR, f"{row_idx}_label.jpg"),
        ))
    return result


def load_label(path: str) -> np.ndarray | None:
    try:
        image = Image.open(path).convert("L")
    except Exception:  # noqa: BLE001
        return None
    arr = np.asarray(image).astype(np.int16)
    label = np.clip(np.rint(arr), 0, 18).astype(np.uint8)
    # The Hugging Face copy stores masks as JPEG; remove compression specks.
    return cv2.medianBlur(label, 5)


def centroid(mask: np.ndarray) -> tuple[float, float] | None:
    ys, xs = np.where(mask > 0)
    if len(xs) < 8:
        return None
    return float(xs.mean()), float(ys.mean())


def component_centroid(mask: np.ndarray, min_area: int = 20) -> tuple[float, float] | None:
    mask = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    count, _, stats, centers = cv2.connectedComponentsWithStats(mask, 8)
    if count <= 1:
        return None
    best = max(range(1, count), key=lambda i: stats[i, cv2.CC_STAT_AREA])
    if stats[best, cv2.CC_STAT_AREA] < min_area:
        return None
    return float(centers[best][0]), float(centers[best][1])


def align_face(image: np.ndarray, label: np.ndarray) -> tuple[np.ndarray, np.ndarray, dict] | None:
    c1 = component_centroid(label == 7)
    c2 = component_centroid(label == 8)
    if not c1 or not c2:
        return None
    # masks are 512, image is 1024
    p1 = np.array(c1) * 2.0
    p2 = np.array(c2) * 2.0
    if p1[0] > p2[0]:
        p1, p2 = p2, p1
    dx, dy = p2 - p1
    distance = float(np.hypot(dx, dy))
    if not (30.0 <= distance <= 260.0):
        return None
    angle = float(np.arctan2(dy, dx))
    if abs(angle) > 0.35:
        return None
    scale_eyes = TARGET_EYE_DIST / distance

    # Fit the face width too, otherwise wide close-up portraits overflow the
    # neutral base and their residual patches multiply the dark background.
    skin = (label == 4).astype(np.uint8)
    count, _, stats, _ = cv2.connectedComponentsWithStats(skin, 8)
    if count <= 1:
        return None
    largest = max(range(1, count), key=lambda i: stats[i, cv2.CC_STAT_AREA])
    skin_width = float(stats[largest, cv2.CC_STAT_WIDTH]) * 2.0
    if skin_width < 120.0:
        return None
    scale_face = TARGET_FACE_WIDTH / skin_width
    scale = min(scale_eyes, scale_face)
    if scale <= 0:
        return None
    cos_a, sin_a = np.cos(-angle), np.sin(-angle)
    rot = np.array([[cos_a, -sin_a], [sin_a, cos_a]], np.float32) * scale
    mid = (p1 + p2) / 2.0
    target = np.array([CX, CY + TARGET_EYE_Y], np.float32)
    shift = target - rot @ mid
    matrix = np.hstack([rot, shift.reshape(2, 1)]).astype(np.float32)

    gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY) if image.ndim == 3 else image
    warped = cv2.warpAffine(gray, matrix, (W, H), flags=cv2.INTER_LINEAR,
                            borderMode=cv2.BORDER_CONSTANT, borderValue=0)
    # masks are half resolution: p_canvas = (2*rot)*p_mask + shift
    matrix_mask = matrix.copy()
    matrix_mask[:, :2] *= 2.0
    warped_label = cv2.warpAffine(label, matrix_mask, (W, H), flags=cv2.INTER_NEAREST,
                                  borderMode=cv2.BORDER_CONSTANT, borderValue=0)
    return warped, warped_label, {"distance": distance, "angle": angle, "scale": scale}


def mask_for(label: np.ndarray, ids: list[int], dilate: int, keep: int = 1,
             min_area: int = 40) -> np.ndarray:
    mask = np.isin(label, ids).astype(np.uint8)
    if not mask.any():
        return mask.astype(np.float32)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    count, components, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
    candidates = sorted(range(1, count), key=lambda i: stats[i, cv2.CC_STAT_AREA], reverse=True)
    keep_ids = [i for i in candidates if stats[i, cv2.CC_STAT_AREA] >= min_area][:keep]
    if not keep_ids:
        return np.zeros((H, W), np.float32)
    mask = np.isin(components, keep_ids).astype(np.uint8)
    if dilate > 0:
        mask = cv2.dilate(mask, np.ones((dilate, dilate), np.uint8))
    return mask.astype(np.float32)


def make_residual(gray: np.ndarray, alpha: np.ndarray, key: str) -> np.ndarray:
    sigma = SIGMA[key]
    num = cv2.GaussianBlur(gray * alpha, (0, 0), sigma)
    den = cv2.GaussianBlur(alpha, (0, 0), sigma)
    flat = np.maximum(num / np.maximum(den, 1e-3), 12.0)
    ratio = np.clip(gray / flat, 0, 1.6)
    # Deepen the feature shadows so imported parts carry the same visual
    # weight as the kit layers (which are darker and higher-contrast).
    ratio = np.clip((ratio - 0.08) / 0.92, 0, 1.6)
    return np.clip(np.clip(ratio, 0, 1.6) ** GAMMA[key] * 255.0, 0, 255)


def save_part(key: str, index: int, gray: np.ndarray, alpha: np.ndarray) -> tuple[int, int] | None:
    # The binary label mask is hard; soften it so the crop does not cut a
    # feature at full opacity.
    alpha = cv2.GaussianBlur(alpha, (0, 0), 1.5 if key == "hair" else 2.5)

    pad = 8
    alpha_core = alpha
    alpha = np.pad(alpha_core, pad, mode="constant", constant_values=0.0)
    residual = make_residual(gray, alpha_core, key)
    residual = np.pad(residual, pad, mode="constant", constant_values=255.0)

    if key == "hair":
        ys, xs = np.where(alpha > 0.01)
    else:
        # Crop to the category ellipse, not the feature bbox: its feathered
        # border is guaranteed to be transparent, so no rectangle appears.
        cm = np.pad(category_mask(key), pad, mode="constant", constant_values=0.0)
        ys, xs = np.where(cm > 0.005)
    if len(xs) < 20:
        return None
    x0, x1 = max(0, xs.min() - 2), min(alpha.shape[1], xs.max() + 3)
    y0, y1 = max(0, ys.min() - 2), min(alpha.shape[0], ys.max() + 3)

    crop = np.dstack([residual[y0:y1, x0:x1], alpha[y0:y1, x0:x1] * 255.0]).astype(np.uint8)
    folder = os.path.join(OUT_DIR, f"celeba_{key}")
    os.makedirs(folder, exist_ok=True)
    Image.fromarray(crop, "LA").save(os.path.join(folder, f"{index}.png"), format="PNG", optimize=True)
    return int(x0 - pad - CX), int(y0 - pad - CY)


def process_one(row_idx: int, image_path: str, label_path: str, variant: int) -> dict | None:
    label = load_label(label_path)
    if label is None:
        return None
    try:
        image = np.array(Image.open(image_path).convert("RGB"))
    except Exception:  # noqa: BLE001
        return None

    # Reject obvious occlusions / unusable frames.
    if (label == 9).sum() > 3000:      # large glasses
        return None
    if (label == 2).sum() > 2500:      # large hat
        return None
    if (label == 1).sum() < 2500:      # no hair
        return None
    if (label == 4).sum() < 7000:      # no skin
        return None
    if (label == 13).sum() > 2500:     # open mouth / very non-neutral expression
        return None
    aligned = align_face(image, label)
    if aligned is None:
        return None
    gray, warped_label, _ = aligned

    if (warped_label == 4).sum() < 5000:
        return None

    parts: dict[str, tuple[int, int]] = {}
    # Hair is taken from the clean kit: CelebAMask-HQ portraits often crop the
    # hair at the photo border, which produces rectangular edges.
    for key in ["brow", "eyes", "nose", "mouth"]:
        if key in ("brow", "eyes"):
            alpha = mask_for(warped_label, LABELS[key], DILATE[key], keep=2, min_area=30) * category_mask(key)
        elif key == "mouth":
            alpha = mask_for(warped_label, LABELS[key], DILATE[key], keep=3, min_area=40) * category_mask(key)
        else:
            alpha = mask_for(warped_label, LABELS[key], DILATE[key], keep=1, min_area=80) * category_mask(key)
        alpha = np.clip(alpha * ALPHA_BOOST[key], 0, 1)
        if alpha.max() < 0.5:
            return None
        if key == "hair" and alpha.sum() < 800:
            return None
        coords = save_part(key, variant, gray, alpha)
        if coords is None and key != "chin":
            return None
        if coords:
            parts[key] = coords

    # Chin/jaw shading is taken from the clean kit as well; deriving it from
    # a photographed lower face introduces unmatched cheek shadows.


    if len(parts) < 4:
        return None
    print(f"  ok row {row_idx} -> variant {variant}")
    return {"row": row_idx, "variant": variant, "parts": parts}


def write_manifest(variants: list[dict]) -> None:
    groups = {}
    for key, _ in CATEGORIES:
        items = [[v["variant"], *v["parts"][key]] for v in variants if key in v["parts"]]
        groups[key] = items

    categories = []
    for key, label in CATEGORIES:
        categories.append({
            "key": key,
            "label": label,
            "groups": {
                "M": {"dir": f"celeba_{key}", "base": "assets/parts_celeba", "items": groups[key]},
                "F": {"dir": f"celeba_{key}", "base": "assets/parts_celeba", "items": groups[key]},
            },
        })

    manifest = {
        "version": 1,
        "canvas": {"w": W, "h": H, "cx": CX, "cy": CY},
        "base": {
            "M": "assets/parts/base_M.png",
            "F": "assets/parts/base_F.png",
        },
        "baseFill": {
            "M": "assets/parts/base_M_fill.png",
            "F": "assets/parts/base_F_fill.png",
        },
        "categories": categories,
    }
    os.makedirs(OUT_DIR, exist_ok=True)
    path = os.path.join(OUT_DIR, "manifest.js")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("window.PHOTOROBOT_CELEBA = ")
        json.dump(manifest, fh, ensure_ascii=False, separators=(",", ":"))
        fh.write(";\n")
    print("manifest:", path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Import CelebAMask-HQ parts")
    parser.add_argument("--count", type=int, default=200, help="number of variants to keep")
    parser.add_argument("--offset", type=int, default=0, help="row offset in CelebAMask-HQ")
    parser.add_argument("--workers", type=int, default=8, help="parallel downloads")
    parser.add_argument("--fresh", action="store_true", help="ignore existing output")
    args = parser.parse_args()

    if args.fresh and os.path.isdir(OUT_DIR):
        import shutil
        for name in os.listdir(OUT_DIR):
            path = os.path.join(OUT_DIR, name)
            if os.path.isdir(path) and name.startswith("celeba_"):
                shutil.rmtree(path)
            elif os.path.isfile(path) and name != "manifest.js":
                os.remove(path)

    print(f"fetching up to {args.count} rows from CelebAMask-HQ ...")
    samples = prepare_cache(args.count, args.offset, args.workers)
    print(f"cached {len(samples)} rows")

    variants = []
    for row_idx, image_path, label_path in samples:
        if len(variants) >= args.count:
            break
        if not os.path.exists(image_path) or not os.path.exists(label_path):
            continue
        try:
            result = process_one(row_idx, image_path, label_path, len(variants) + 1)
        except Exception as exc:  # noqa: BLE001
            print(f"  row {row_idx} failed: {exc}")
            result = None
        if result:
            variants.append(result)

    print(f"kept {len(variants)} variants")
    if not variants:
        print("no variants imported; keeping the existing manifest")
        return
    write_manifest(variants)


if __name__ == "__main__":
    main()
