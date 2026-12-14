// 3D-просмотр фоторобота: программный рендер головы на 2D canvas.
// Меш: скан Lee Perry-Smith (Infinite-Realities), CC BY 3.0.
// Текстура — текущий 2D-композит с faceCanvas, проецируется спереди.
(() => {
  "use strict";

  const MESH = window.HEAD3D_MESH;
  if (!MESH) return;

  const W = 512;
  const H = 576;
  const FOV = 30 * Math.PI / 180;
  const FOCAL = H / (2 * Math.tan(FOV / 2));
  const CAM_DIST = 2.55;

  // Проекция координат головы (x, y) в пиксели композита 800x900.
  // Подобрано по контрольным точкам: глаза, нос, рот.
  const MAP = { cx: 400, kx: 770, cy: 446, ky: 567 };
  const SKIN = { M: [196, 168, 146], F: [206, 176, 158] };
  const LIGHT = (() => {
    const v = [-0.38, 0.46, 0.80];
    const n = Math.hypot(...v);
    return v.map(c => c / n);
  })();

  const canvas = document.getElementById("head3dCanvas");
  const modal = document.getElementById("head3dModal");
  const hint = document.getElementById("head3dHint");
  if (!canvas || !modal) return;

  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  const frame = ctx.createImageData(W, H);
  const pixels = new Uint32Array(frame.data.buffer);
  const zbuf = new Float32Array(W * H);
  const image = { data: null, width: 0, height: 0, ready: false };
  const tone = [165, 165, 165];
  // Маска лица = альфа базового слоя. Композит накладывается только на кожу,
  // без волос и фона.
  const mask = { data: null, alpha: null, width: 200, height: 225, ready: false };
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = mask.width;
  maskCanvas.height = mask.height;
  const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });

  function blurAlpha(src, w, h, radius) {
    const out = new Float32Array(src.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        let count = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -radius; dx <= radius; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            sum += src[yy * w + xx];
            count++;
          }
        }
        out[y * w + x] = sum / count;
      }
    }
    return out;
  }

  function buildMask() {
    const base = window.PhotoRobot2D && window.PhotoRobot2D.baseImage
      ? window.PhotoRobot2D.baseImage(state.gender)
      : null;
    if (!base) {
      mask.ready = false;
      return;
    }
    maskCtx.clearRect(0, 0, mask.width, mask.height);
    maskCtx.drawImage(base, 0, 0, mask.width, mask.height);
    try {
      const data = maskCtx.getImageData(0, 0, mask.width, mask.height).data;
      const alpha = new Float32Array(mask.width * mask.height);
      for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3] / 255;
      // Два прохода box blur: мягкая граница лица без зависимости от canvas filter.
      const once = blurAlpha(alpha, mask.width, mask.height, 3);
      mask.alpha = blurAlpha(once, mask.width, mask.height, 3);
      mask.ready = true;
    } catch (error) {
      mask.ready = false;
    }
  }

  function sampleMask(tx, ty) {
    const w = mask.width;
    const h = mask.height;
    const x = Math.max(0, Math.min(w - 1.001, tx * (w / 800)));
    const y = Math.max(0, Math.min(h - 1.001, ty * (h / 900)));
    const x0 = x | 0;
    const y0 = y | 0;
    const fx = x - x0;
    const fy = y - y0;
    const a = mask.alpha;
    const a00 = a[y0 * w + x0];
    const a10 = a[y0 * w + x0 + 1];
    const a01 = a[(y0 + 1) * w + x0];
    const a11 = a[(y0 + 1) * w + x0 + 1];
    return (a00 * (1 - fx) + a10 * fx) * (1 - fy) + (a01 * (1 - fx) + a11 * fx) * fy;
  }

  function sampleTone() {
    // Средний тон кожи композита (лоб и щёки) — чтобы проекция совпадала
    // с базовым тоном головы и граница овала не читалась.
    const points = [[400, 370], [330, 520], [470, 520]];
    const sum = [0, 0, 0];
    let count = 0;
    for (const [cx, cy] of points) {
      for (let y = cy - 8; y <= cy + 8; y += 4) {
        for (let x = cx - 8; x <= cx + 8; x += 4) {
          const i = (y * 800 + x) * 4;
          if (image.data[i] < 40) continue;
          sum[0] += image.data[i];
          sum[1] += image.data[i + 1];
          sum[2] += image.data[i + 2];
          count++;
        }
      }
    }
    if (count) {
      tone[0] = sum[0] / count;
      tone[1] = sum[1] / count;
      tone[2] = sum[2] / count;
    }
  }

  function decodeBase64(b64, Type) {
    const binary = atob(b64);
    const buffer = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Type(buffer);
  }

  const vcount = MESH.count;
  const qpos = decodeBase64(MESH.positions, Int16Array);
  const qnrm = decodeBase64(MESH.normals, Int8Array);
  const indices = decodeBase64(MESH.indices, MESH.indexType === "u4" ? Uint32Array : Uint16Array);
  const quv = MESH.uvs ? decodeBase64(MESH.uvs, Uint16Array) : null;

  const pos = new Float32Array(vcount * 3);
  const nrm = new Float32Array(vcount * 3);
  const uvU = new Float32Array(vcount);
  const uvV = new Float32Array(vcount);
  const ps = MESH.posScale;
  for (let i = 0; i < pos.length; i++) {
    pos[i] = qpos[i] / ps;
    nrm[i] = qnrm[i] / 127;
  }
  if (quv) {
    for (let v = 0; v < vcount; v++) {
      uvU[v] = quv[v * 2] / 65535;
      uvV[v] = quv[v * 2 + 1] / 65535;
    }
  }

  const state = {
    yaw: 0,
    pitch: 0,
    dirty: true,
    open: false,
    texId: -1,
    texFailed: false,
  };

  // Готовые буферы кадра
  const sx = new Float32Array(vcount);
  const sy = new Float32Array(vcount);
  const invZ = new Float32Array(vcount);
  const lxv = new Float32Array(vcount);
  const lyv = new Float32Array(vcount);
  const rn = new Float32Array(vcount * 3);

  // Фотографическая текстура скана (UV), грузится из data URL.
  const skinImage = { data: null, width: 0, height: 0, ready: false };
  if (window.HEAD3D_SKIN) {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(img, 0, 0);
      try {
        skinImage.data = g.getImageData(0, 0, c.width, c.height).data;
        skinImage.width = c.width;
        skinImage.height = c.height;
        skinImage.ready = true;
        requestRender();
      } catch (error) {
        console.warn("head skin texture unavailable", error);
      }
    };
    img.src = window.HEAD3D_SKIN;
  }
  let kR = 0;
  let kG = 0;
  let kB = 0;

  function sampleSkin(u, v) {
    const w = skinImage.width;
    const h = skinImage.height;
    const x = (u - Math.floor(u)) * w;
    const y = (v - Math.floor(v)) * h;
    const x0 = x | 0;
    const y0 = y | 0;
    const fx = x - x0;
    const fy = y - y0;
    const x1 = x0 + 1 === w ? 0 : x0 + 1;
    const y1 = y0 + 1 === h ? 0 : y0 + 1;
    const i00 = (y0 * w + x0) * 4;
    const i10 = (y0 * w + x1) * 4;
    const i01 = (y1 * w + x0) * 4;
    const i11 = (y1 * w + x1) * 4;
    const d = skinImage.data;
    kR = (d[i00] * (1 - fx) + d[i10] * fx) * (1 - fy) + (d[i01] * (1 - fx) + d[i11] * fx) * fy;
    kG = (d[i00 + 1] * (1 - fx) + d[i10 + 1] * fx) * (1 - fy) + (d[i01 + 1] * (1 - fx) + d[i11 + 1] * fx) * fy;
    kB = (d[i00 + 2] * (1 - fx) + d[i10 + 2] * fx) * (1 - fy) + (d[i01 + 2] * (1 - fx) + d[i11 + 2] * fx) * fy;
  }

  function grabTexture(force) {
    if (!force && !state.texFailed && state.texId === textureId()) return;
    state.texId = textureId();
    const checked = document.querySelector('input[name="gender"]:checked');
    state.gender = checked ? checked.value : "M";
    buildMask();
    const src = document.getElementById("faceCanvas");
    if (!src) return;
    const off = document.createElement("canvas");
    off.width = 800;
    off.height = 900;
    const g = off.getContext("2d", { willReadFrequently: true });
    g.drawImage(src, 0, 0, 800, 900);
    try {
      const data = g.getImageData(0, 0, 800, 900);
      image.data = data.data;
      image.width = 800;
      image.height = 900;
      image.ready = true;
      state.texFailed = false;
      sampleTone();
    } catch (error) {
      image.ready = false;
      state.texFailed = true;
      if (hint) {
        hint.textContent = "Проекция лица недоступна через file:// — откройте через start.py.";
      }
    }
  }

  let lastTextureId = -1;
  function textureId() {
    if (window.PhotoRobot2D && typeof window.PhotoRobot2D.renderId === "function") {
      return window.PhotoRobot2D.renderId();
    }
    return lastTextureId;
  }

  let sR = 0;
  let sG = 0;
  let sB = 0;

  function sample(tx, ty) {
    const w = image.width;
    const h = image.height;
    const x = tx < 0 ? 0 : tx > w - 1.001 ? w - 1.001 : tx;
    const y = ty < 0 ? 0 : ty > h - 1.001 ? h - 1.001 : ty;
    const x0 = x | 0;
    const y0 = y | 0;
    const fx = x - x0;
    const fy = y - y0;
    const i = (y0 * w + x0) * 4;
    const j = i + 4;
    const k = i + w * 4;
    const l = k + 4;
    const d = image.data;
    sR = (d[i] * (1 - fx) + d[j] * fx) * (1 - fy) + (d[k] * (1 - fx) + d[l] * fx) * fy;
    sG = (d[i + 1] * (1 - fx) + d[j + 1] * fx) * (1 - fy) + (d[k + 1] * (1 - fx) + d[l + 1] * fx) * fy;
    sB = (d[i + 2] * (1 - fx) + d[j + 2] * fx) * (1 - fy) + (d[k + 2] * (1 - fx) + d[l + 2] * fx) * fy;
  }

  function render() {
    if (!state.open) return;
    const started = performance.now();
    const cy = Math.cos(state.yaw);
    const syw = Math.sin(state.yaw);
    const cp = Math.cos(state.pitch);
    const sp = Math.sin(state.pitch);

    for (let v = 0; v < vcount; v++) {
      const i = v * 3;
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];

      // Ry(yaw)
      const x1 = x * cy + z * syw;
      const z1 = -x * syw + z * cy;
      // Rx(pitch)
      const y1 = y * cp - z1 * sp;
      const z2 = y * sp + z1 * cp;

      // Локальные (не повёрнутые) координаты: по ним композит «приклеен»
      // к лицу и поворачивается вместе с головой, а не едет за камерой.
      lxv[v] = x;
      lyv[v] = y;

      const depth = CAM_DIST - z2;
      const inv = 1 / depth;
      sx[v] = W * 0.5 + x1 * FOCAL * inv;
      sy[v] = H * 0.5 - y1 * FOCAL * inv;
      invZ[v] = inv;

      const nx = nrm[i];
      const ny = nrm[i + 1];
      const nz = nrm[i + 2];
      const nx1 = nx * cy + nz * syw;
      const nz1 = -nx * syw + nz * cy;
      const ny1 = ny * cp - nz1 * sp;
      const nz2 = ny * sp + nz1 * cp;
      rn[i] = nx1;
      rn[i + 1] = ny1;
      rn[i + 2] = nz2;
    }

    pixels.fill(0);
    zbuf.fill(0);
    const stats = { normal: 0, area: 0, pixels: 0 };
    state.stats = stats;

    const skin = SKIN[state.gender] || SKIN.M;
    const tintR = skin[0] / Math.max(45, tone[0]);
    const tintG = skin[1] / Math.max(45, tone[1]);
    const tintB = skin[2] / Math.max(45, tone[2]);
    const light = LIGHT;
    const data = image.data;
    const useTexture = image.ready && data;

    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t];
      const b = indices[t + 1];
      const c = indices[t + 2];

      const az = rn[a * 3 + 2] * invZ[a] + rn[b * 3 + 2] * invZ[b] + rn[c * 3 + 2] * invZ[c];
      if (az <= 0) { stats.normal++; continue; }

      const ax = sx[a], ay = sy[a];
      const bx = sx[b], by = sy[b];
      const cx2 = sx[c], cy2 = sy[c];
      const area = (bx - ax) * (cy2 - ay) - (cx2 - ax) * (by - ay);
      if (Math.abs(area) < 1e-9) { stats.area++; continue; }

      let minX = Math.max(0, Math.floor(Math.min(ax, bx, cx2)));
      let maxX = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx2)));
      let minY = Math.max(0, Math.floor(Math.min(ay, by, cy2)));
      let maxY = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy2)));
      if (minX > maxX || minY > maxY) continue;

      const invArea = 1 / area;
      const w0 = invZ[a], w1 = invZ[b], w2 = invZ[c];
      const p0x = lxv[a] * w0, p1x = lxv[b] * w1, p2x = lxv[c] * w2;
      const p0y = lyv[a] * w0, p1y = lyv[b] * w1, p2y = lyv[c] * w2;
      const n0x = rn[a * 3] * w0, n1x = rn[b * 3] * w1, n2x = rn[c * 3] * w2;
      const n0y = rn[a * 3 + 1] * w0, n1y = rn[b * 3 + 1] * w1, n2y = rn[c * 3 + 1] * w2;
      const n0z = rn[a * 3 + 2] * w0, n1z = rn[b * 3 + 2] * w1, n2z = rn[c * 3 + 2] * w2;
      const u0 = uvU[a] * w0, u1 = uvU[b] * w1, u2 = uvU[c] * w2;
      const v0 = uvV[a] * w0, v1 = uvV[b] * w1, v2 = uvV[c] * w2;

      for (let py = minY; py <= maxY; py++) {
        const yf = py + 0.5;
        for (let px = minX; px <= maxX; px++) {
          const xf = px + 0.5;
          let e0 = (bx - ax) * (yf - ay) - (by - ay) * (xf - ax);
          let e1 = (cx2 - bx) * (yf - by) - (cy2 - by) * (xf - bx);
          let e2 = (ax - cx2) * (yf - cy2) - (ay - cy2) * (xf - cx2);
          if (e0 * area < 0 || e1 * area < 0 || e2 * area < 0) continue;

          // Edge functions are ABP, BCP, CAP -> weights of C, A, B.
          const wA = e1 * invArea;
          const wB = e2 * invArea;
          const wC = e0 * invArea;
          const depth = wA * w0 + wB * w1 + wC * w2;
          const idx = py * W + px;
          if (depth <= zbuf[idx]) continue;
          zbuf[idx] = depth;

          const lx = (wA * p0x + wB * p1x + wC * p2x) / depth;
          const ly = (wA * p0y + wB * p1y + wC * p2y) / depth;
          let nx = (wA * n0x + wB * n1x + wC * n2x) / depth;
          let ny = (wA * n0y + wB * n1y + wC * n2y) / depth;
          let nz = (wA * n0z + wB * n1z + wC * n2z) / depth;
          const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
          nx /= nl; ny /= nl; nz /= nl;

          const uu = (wA * u0 + wB * u1 + wC * u2) / depth;
          const vv = (wA * v0 + wB * v1 + wC * v2) / depth;

          const diff = Math.max(0, nx * light[0] + ny * light[1] + nz * light[2]);
          const rim = Math.max(0, 1 - Math.abs(nz)) ** 2;
          const shade = 0.94 + 0.10 * diff + 0.04 * rim;

          let r;
          let g;
          let bl;
          let weight = 0;
          let cr = skin[0];
          let cg = skin[1];
          let cb = skin[2];
          if (useTexture) {
            const tx = MAP.cx + lx * MAP.kx;
            const ty = MAP.cy - ly * MAP.ky;
            const ex = (tx - 400) / 248;
            const ey = (ty - 458) / 300;
            const e = ex * ex + ey * ey;
            const oval = e <= 0.90 ? 1 : e >= 1.26 ? 0 : (1.26 - e) / 0.36;
            const front = nz <= -0.18 ? 0 : nz >= 0.08 ? 1 : (nz + 0.18) / 0.26;
            weight = (mask.ready ? sampleMask(tx, ty) : oval) * front;
            if (weight > 0) {
              sample(tx, ty);
              // Композит ч/б: подкрашиваем под тон кожи и накладываем
              // поверх фотографической текстуры.
              const tR = Math.min(255, sR * tintR);
              const tG = Math.min(255, sG * tintG);
              const tB = Math.min(255, sB * tintB);
              cr = skin[0] + (tR - skin[0]) * weight;
              cg = skin[1] + (tG - skin[1]) * weight;
              cb = skin[2] + (tB - skin[2]) * weight;
            }
          }

          r = cr;
          g = cg;
          bl = cb;
          if (skinImage.ready) {
            // Деталь кожи скана: поры, щетина, складки. 1.0 — ровная кожа.
            sampleSkin(uu, vv);
            r *= 0.4 + kR * (1.2 / 255);
            g *= 0.4 + kG * (1.2 / 255);
            bl *= 0.4 + kB * (1.2 / 255);
          }
          r *= shade;
          g *= shade;
          bl *= shade;

          const ri = r > 255 ? 255 : r | 0;
          const gi = g > 255 ? 255 : g | 0;
          const bi = bl > 255 ? 255 : bl | 0;
          // Плавно убираем срез шеи внизу, чтобы не было видно плоскости
          // и розовой кромки текстуры у каймы скана.
          const edge = ly < -0.30 ? (ly + 0.40) / 0.10 : 1;
          const alpha = edge <= 0 ? 0 : edge > 1 ? 255 : (edge * 255) | 0;
          pixels[idx] = (alpha << 24) | (bi << 16) | (gi << 8) | ri;
          stats.pixels++;
        }
      }
    }

    ctx.putImageData(frame, 0, 0);
    state.dirty = false;
    state.ms = performance.now() - started;
    if (state.stats) state.stats.ms = state.ms;
  }

  function requestRender() {
    state.dirty = true;
    if (!state.open) return;
    requestAnimationFrame(() => { if (state.dirty) render(); });
  }

  async function open() {
    state.open = true;
    modal.hidden = false;
    document.body.classList.add("modal-open");
    // Снимаем направляющие на время захвата текстуры.
    if (window.PhotoRobot2D && window.PhotoRobot2D.renderClean) {
      await window.PhotoRobot2D.renderClean();
    }
    grabTexture(true);
    if (window.PhotoRobot2D && window.PhotoRobot2D.restore) window.PhotoRobot2D.restore();
    state.yaw = 0;
    state.pitch = 0;
    requestRender();
  }

  function close() {
    state.open = false;
    modal.hidden = true;
    document.body.classList.remove("modal-open");
  }

  let drag = null;
  function bindPointer() {
    canvas.addEventListener("pointerdown", event => {
      drag = { x: event.clientX, y: event.clientY, yaw: state.yaw, pitch: state.pitch };
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener("pointermove", event => {
      if (!drag) return;
      state.yaw = Math.max(-0.52, Math.min(0.52, drag.yaw + (event.clientX - drag.x) * 0.006));
      state.pitch = Math.max(-0.22, Math.min(0.22, drag.pitch + (event.clientY - drag.y) * 0.005));
      requestRender();
    });
    const end = event => {
      if (!drag) return;
      drag = null;
      try { canvas.releasePointerCapture(event.pointerId); } catch (_) { /* ignore */ }
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("dblclick", () => {
      state.yaw = 0;
      state.pitch = 0;
      requestRender();
    });
  }

  function init() {
    bindPointer();
    const openBtn = document.getElementById("head3dBtn");
    if (openBtn) openBtn.addEventListener("click", open);
    const closeBtn = document.getElementById("head3dClose");
    if (closeBtn) closeBtn.addEventListener("click", close);
    modal.addEventListener("click", event => {
      if (event.target === modal) close();
    });
    window.addEventListener("keydown", event => {
      if (event.key === "Escape" && state.open) close();
    });
    if (window.PhotoRobot2D) {
      window.PhotoRobot2D.onRender(() => {
        grabTexture(false);
        requestRender();
      });
    }
  }

  window.PhotoRobot3D = {
    open,
    close,
    refresh: () => { grabTexture(false); requestRender(); },
    stats: () => state.stats || null,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
