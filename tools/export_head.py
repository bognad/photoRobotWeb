#!/usr/bin/env python3
"""Convert a head GLB into a compact JS asset for the 3D view.

The source must have POSITION, NORMAL and TEXCOORD_0.  The script optionally
clips the bust below a plane, normalizes the height to 1.0, recomputes smooth
normals (welding split UV-seam vertices) and writes assets/head/head_mesh.js.
With --skin it also embeds the diffuse texture as a data URL in
assets/head/head_skin.js.

Usage:
    py tools/export_head.py .sandbox/sculta/raw.glb --scale 0.073 --clip-y -0.0292 \
        --skin .sandbox/sculta/Map-COL.jpg
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import os
import struct

import numpy as np
from PIL import Image, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "assets", "head", "head_mesh.js")
OUT_SKIN = os.path.join(ROOT, "assets", "head", "head_skin.js")

COMPONENTS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}
DTYPES = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16,
          5125: np.uint32, 5126: np.float32}


def read_glb(path: str):
    with open(path, "rb") as fh:
        data = fh.read()
    magic, version, length = struct.unpack_from("<III", data, 0)
    if magic != 0x46546C67:
        raise SystemExit("not a GLB file")
    offset = 12
    gltf = None
    binary = b""
    while offset < length:
        chunk_len, chunk_type = struct.unpack_from("<II", data, offset)
        chunk = data[offset + 8:offset + 8 + chunk_len]
        if chunk_type == 0x4E4F534A:
            gltf = json.loads(chunk.decode("utf-8"))
        elif chunk_type == 0x004E4942:
            binary = chunk
        offset += 8 + chunk_len
    return gltf, binary


def accessor(gltf, binary, index: int) -> np.ndarray:
    acc = gltf["accessors"][index]
    view = gltf["bufferViews"][acc["bufferView"]]
    count = acc["count"]
    comps = COMPONENTS[acc["type"]]
    dtype = np.dtype(DTYPES[acc["componentType"]])
    itemsize = dtype.itemsize * comps
    stride = view.get("byteStride", itemsize)
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    if stride == itemsize:
        return np.frombuffer(binary, dtype=dtype, count=count * comps,
                             offset=start).reshape(count, comps)
    rows = [np.frombuffer(binary, dtype=dtype, count=comps,
                          offset=start + i * stride) for i in range(count)]
    return np.stack(rows)


def smooth_normals(positions: np.ndarray, triangles: np.ndarray) -> np.ndarray:
    v0 = positions[triangles[:, 0]]
    v1 = positions[triangles[:, 1]]
    v2 = positions[triangles[:, 2]]
    face = np.cross(v1 - v0, v2 - v0).astype(np.float64)

    keys = np.round(positions * 1e5).astype(np.int64)
    _, inverse = np.unique(keys, axis=0, return_inverse=True)
    group = inverse.reshape(-1)

    accum = np.zeros((int(group.max()) + 1, 3), np.float64)
    for corner in range(3):
        np.add.at(accum, group[triangles[:, corner]], face)
    normals = accum[group]
    length = np.linalg.norm(normals, axis=1, keepdims=True)
    length[length == 0] = 1.0
    return (normals / length).astype(np.float32)


def main() -> None:
    parser = argparse.ArgumentParser(description="Export head GLB to JS")
    parser.add_argument("glb")
    parser.add_argument("--out", default=OUT)
    parser.add_argument("--scale", type=float, default=1.0)
    parser.add_argument("--clip-y", type=float, default=None,
                        help="drop triangles fully below this Y (source units)")
    parser.add_argument("--skin", default=None, help="diffuse texture for UVs")
    parser.add_argument("--skin-size", type=int, default=512)
    parser.add_argument("--skin-out", default=OUT_SKIN)
    args = parser.parse_args()

    gltf, binary = read_glb(args.glb)
    prim = gltf["meshes"][0]["primitives"][0]
    attrs = prim["attributes"]
    if "TEXCOORD_0" not in attrs:
        raise SystemExit("mesh needs TEXCOORD_0")

    positions = accessor(gltf, binary, attrs["POSITION"]).astype(np.float64) * args.scale
    uvs = accessor(gltf, binary, attrs["TEXCOORD_0"]).astype(np.float64)
    indices = accessor(gltf, binary, prim["indices"]).astype(np.int64).reshape(-1)
    triangles = indices.reshape(-1, 3)

    if args.clip_y is not None:
        keep = positions[triangles][:, :, 1].max(axis=1) >= args.clip_y
        triangles = triangles[keep]

    used = np.unique(triangles)
    remap = np.full(int(used.max()) + 1, -1, dtype=np.int64)
    remap[used] = np.arange(used.size)
    triangles = remap[triangles]
    positions = positions[used]
    uvs = uvs[used]

    normals = smooth_normals(positions, triangles)

    lo = positions.min(axis=0)
    hi = positions.max(axis=0)
    center = (lo + hi) / 2.0
    height = float(hi[1] - lo[1])
    positions = (positions - center) / height

    scale = 30000.0
    qpos = np.clip(np.round(positions * scale), -32767, 32767).astype("<i2")
    qnrm = np.clip(np.round(normals * 127.0), -127, 127).astype("<i1")
    quv = np.clip(np.round(uvs * 65535.0), 0, 65535).astype("<u2")
    qidx = triangles.astype("<u2" if positions.shape[0] < 65536 else "<u4").reshape(-1)

    def b64(array: np.ndarray) -> str:
        return base64.b64encode(array.tobytes()).decode("ascii")

    payload = {
        "version": 3,
        "count": int(positions.shape[0]),
        "posScale": scale,
        "indexType": "u2" if qidx.dtype == np.uint16 else "u4",
        "indices": b64(qidx),
        "positions": b64(qpos),
        "normals": b64(qnrm),
        "uvs": b64(quv),
    }

    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        fh.write("// Generated by tools/export_head.py. Mesh: Lee Perry-Smith scan,\n")
        fh.write("// Infinite-Realities, CC BY 3.0.\n")
        fh.write("window.HEAD3D_MESH = ")
        json.dump(payload, fh, separators=(",", ":"))
        fh.write(";\n")

    print(f"vertices: {positions.shape[0]}, triangles: {triangles.shape[0]}")
    print(f"written: {args.out} ({os.path.getsize(args.out) / 1024:.0f} KB)")

    if args.skin:
        image = Image.open(args.skin).convert("RGB")
        image = image.resize((args.skin_size, args.skin_size), Image.LANCZOS)
        radius = max(1.5, args.skin_size / 128.0)
        blurred = image.filter(ImageFilter.GaussianBlur(radius=radius))
        sharp = np.asarray(image, np.float32) / 255.0
        soft = np.asarray(blurred, np.float32) / 255.0
        # High-pass detail: 1.0 = plain skin, >1 pores/highlights, <1 creases.
        detail = np.clip((sharp / (soft + 1e-3) - 0.4) / 1.2, 0.0, 1.0)
        encoded = (detail * 255.0).astype(np.uint8)
        buffer = io.BytesIO()
        Image.fromarray(encoded, "RGB").save(buffer, "JPEG", quality=88,
                                             optimize=True, progressive=True)
        raw = buffer.getvalue()
        url = "data:image/jpeg;base64," + base64.b64encode(raw).decode("ascii")
        os.makedirs(os.path.dirname(args.skin_out), exist_ok=True)
        with open(args.skin_out, "w", encoding="utf-8") as fh:
            fh.write("// Skin detail map derived from the Lee Perry-Smith scan, CC BY 3.0.\n")
            fh.write("// Encoded detail d in [0.4, 1.6] as (d - 0.4) / 1.2 * 255.\n")
            fh.write("window.HEAD3D_SKIN = ")
            json.dump(url, fh)
            fh.write(";\n")
        print(f"detail: {image.size[0]}x{image.size[1]}, {len(raw) / 1024:.0f} KB JPEG, "
              f"{os.path.getsize(args.skin_out) / 1024:.0f} KB JS")


if __name__ == "__main__":
    main()
