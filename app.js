(() => {
  "use strict";

  const DATA = window.PHOTOROBOT_DATA;
  const CELEBA = window.PHOTOROBOT_CELEBA;
  const canvas = document.getElementById("faceCanvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  const categoriesRoot = document.getElementById("categories");
  const statusLine = document.getElementById("statusLine");
  const renderTimeEl = document.getElementById("renderTime");
  const loadingEl = document.getElementById("loading");
  const totalCountEl = document.getElementById("totalCount");
  const sourceBadge = document.getElementById("sourceBadge");
  const sourceGroup = document.getElementById("sourceGroup");
  const sourceSelect = document.getElementById("sourceSelect");
  const fileHint = document.getElementById("fileHint");
  const photoInput = document.getElementById("photoInput");
  const photoBtn = document.getElementById("photoBtn");
  const photoClearBtn = document.getElementById("photoClearBtn");
  const photoControls = document.getElementById("photoControls");
  const photoName = document.getElementById("photoName");
  const photoEyeBtn = document.getElementById("photoEyeBtn");
  const photoTip = document.getElementById("photoTip");
  const guidesToggle = document.getElementById("guidesToggle");
  const previewBody = document.querySelector(".preview-body");

  if (!DATA || !DATA.categories) {
    statusLine.textContent = "Не найден assets/parts/manifest.js — запустите tools/build_kit.py";
    statusLine.className = "err";
    return;
  }

  const W = DATA.canvas.w;
  const H = DATA.canvas.h;
  const CX = DATA.canvas.cx;
  const CY = DATA.canvas.cy;
  canvas.width = W;
  canvas.height = H;

  const CATEGORY_LIST = DATA.categories.map(cat => ({ key: cat.key, label: cat.label }));
  const CATEGORY_KEYS = CATEGORY_LIST.map(cat => cat.key);
  const CATEGORY_LABELS = new Map(CATEGORY_LIST.map(cat => [cat.key, cat.label]));

  const SOURCES = [{ id: "kit", label: "Комплект", data: DATA }];
  if (CELEBA && CELEBA.categories) {
    SOURCES.push({ id: "celeba", label: "CelebAMask-HQ", data: CELEBA });
  }

  const state = {
    gender: "M",
    source: "kit",
    sel: {},        // key -> position in the active item list (0-based)
    offsets: {},    // key -> {x, y}
    scales: {},     // key -> number
    lock: false,    // keep all features from the same variant position
    photo: null,    // { img, x, y, scale, rot }
    guides: false,
    featureStrength: 1,
  };

  // gender -> key -> [{ x, y, src, source }]
  const itemsByGender = { M: {}, F: {} };
  const imageCache = new Map();
  const baseCache = { M: null, F: null };
  const fillCache = { M: null, F: null };
  const underCanvas = document.createElement("canvas");
  underCanvas.width = W;
  underCanvas.height = H;
  const underCtx = underCanvas.getContext("2d");
  let renderToken = 0;
  let renderId = 0;
  const renderListeners = new Set();

  window.PhotoRobot2D = {
    renderId: () => renderId,
    baseImage: (gender) => baseCache[gender] || null,
    renderClean: () => render({ guides: false, photo: false }),
    restore: () => { if (state.guides) render(); },
    onRender: (fn) => {
      renderListeners.add(fn);
      return () => renderListeners.delete(fn);
    },
  };

  function activeSources() {
    if (state.source === "kit") return SOURCES.filter(source => source.id === "kit");
    if (state.source === "celeba") return SOURCES.filter(source => source.id === "celeba");
    return SOURCES;
  }

  function categoryIn(source, key) {
    return source.data.categories.find(cat => cat.key === key) || null;
  }

  function appendSourceItems(items, source, key, gender) {
    const cat = categoryIn(source, key);
    const group = cat && cat.groups && cat.groups[gender];
    if (!group || !group.items) return;
    for (const item of group.items) {
      const [index, x, y, data] = item;
      const base = group.base || "assets/parts";
      items.push({
        x,
        y,
        source: source.id,
        src: data || `${base}/${group.dir}/${index}.png`,
        data: data || null,
      });
    }
  }

  function rebuildItems() {
    const kit = SOURCES.find(source => source.id === "kit");
    for (const gender of ["M", "F"]) {
      for (const key of CATEGORY_KEYS) {
        const items = [];
        for (const source of activeSources()) appendSourceItems(items, source, key, gender);
        // CelebAMask-HQ has no reliable hair layer (often cropped at the photo
        // border); fall back to the kit hair for that category.
        if (!items.length && kit) appendSourceItems(items, kit, key, gender);
        itemsByGender[gender][key] = items;
      }
    }
  }

  function firstSelection(gender) {
    const sel = {};
    const offsets = {};
    const scales = {};
    for (const key of CATEGORY_KEYS) {
      const items = itemsByGender[gender][key] || [];
      sel[key] = items.length ? 0 : null;
      offsets[key] = { x: 0, y: 0 };
      scales[key] = 1;
    }
    return { sel, offsets, scales };
  }

  function clampSelection(gender, sel) {
    const result = {};
    for (const key of CATEGORY_KEYS) {
      const items = itemsByGender[gender][key] || [];
      const current = Number.isInteger(sel[key]) ? sel[key] : 0;
      result[key] = items.length ? Math.max(0, Math.min(items.length - 1, current)) : null;
    }
    return result;
  }

  function loadImage(src) {
    if (imageCache.has(src)) return imageCache.get(src);
    const promise = new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Не удалось загрузить изображение"));
      img.src = src;
    });
    imageCache.set(src, promise);
    return promise;
  }

  function currentItem(gender, key) {
    const items = itemsByGender[gender][key] || [];
    const pos = state.sel[key];
    return (pos == null || !items.length) ? null : items[pos];
  }

  function drawBackground() {
    const g = ctx.createRadialGradient(W * 0.5, H * 0.32, 40, W * 0.5, H * 0.55, H * 0.75);
    g.addColorStop(0, "#1a2142");
    g.addColorStop(0.55, "#0b1024");
    g.addColorStop(1, "#050712");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }

  function drawPhoto(opacity) {
    const photo = state.photo;
    if (!photo) return;
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = Math.max(0, Math.min(1, opacity));
    ctx.save();
    ctx.translate(W * 0.5 + photo.x, H * 0.5 + photo.y);
    ctx.rotate((photo.rot * Math.PI) / 180);
    ctx.scale(photo.scale, photo.scale);
    ctx.drawImage(photo.img, -photo.img.width / 2, -photo.img.height / 2);
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  function drawGuides() {
    ctx.save();
    ctx.strokeStyle = "rgba(0, 245, 255, 0.6)";
    ctx.fillStyle = "rgba(0, 245, 255, 0.75)";
    ctx.lineWidth = 2;
    ctx.setLineDash([9, 9]);
    ctx.beginPath();
    ctx.ellipse(CX, CY + 10, 230, 285, 0, 0, Math.PI * 2);
    ctx.moveTo(0, CY - 4);
    ctx.lineTo(W, CY - 4);
    ctx.moveTo(0, CY + 48);
    ctx.lineTo(W, CY + 48);
    ctx.moveTo(0, CY + 166);
    ctx.lineTo(W, CY + 166);
    ctx.moveTo(CX, 0);
    ctx.lineTo(CX, H);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const dx of [-72, 72]) {
      ctx.beginPath();
      ctx.arc(CX + dx, CY - 4, 9, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function layerTransform(img, item, key) {
    const off = state.offsets[key];
    const scale = state.scales[key];
    const w = img.width * scale;
    const h = img.height * scale;
    return {
      x: CX + item.x + (img.width - w) / 2 + off.x,
      y: CY + item.y + (img.height - h) / 2 + off.y,
      w,
      h,
    };
  }

  async function render(options = {}) {
    const token = ++renderToken;
    const gender = state.gender;
    const started = performance.now();
    loadingEl.classList.add("visible");
    statusLine.className = "";
    statusLine.textContent = "Рендер…";

    try {
      if (!baseCache[gender]) {
        baseCache[gender] = await loadImage(DATA.base[gender]);
      }
      const fillSrc = (DATA.baseFill || {})[gender];
      if (fillSrc && !fillCache[gender]) {
        fillCache[gender] = await loadImage(fillSrc);
      }

      const jobs = CATEGORY_KEYS.map(key => {
        const item = currentItem(gender, key);
        return item
          ? loadImage(item.src).then(img => ({ key, img, item })).catch(() => null)
          : Promise.resolve(null);
      });

      const baseImg = baseCache[gender];
      const fillImg = fillCache[gender];
      const layers = (await Promise.all(jobs)).filter(Boolean);
      if (token !== renderToken) return;

      drawBackground();
      ctx.globalCompositeOperation = "source-over";
      ctx.drawImage(baseImg, 0, 0, W, H);

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";

      const strength = state.featureStrength;
      ctx.globalAlpha = strength;

      // Every residual may extend past the skin silhouette (hair does by
      // design, imported faces can too).  Paint the base skin into the layer
      // alpha first, so multiply never darkens the page background.
      for (const layer of layers) {
        const t = layerTransform(layer.img, layer.item, layer.key);
        if (fillImg && layer.key === "hair") {
          underCtx.clearRect(0, 0, W, H);
          underCtx.globalCompositeOperation = "source-over";
          underCtx.drawImage(layer.img, t.x, t.y, t.w, t.h);
          underCtx.globalCompositeOperation = "source-in";
          underCtx.drawImage(fillImg, 0, 0, W, H);
          underCtx.globalCompositeOperation = "destination-out";
          underCtx.drawImage(baseImg, 0, 0, W, H);
          // Тёмная подложка: волосы вне лица не светятся на тёмном фоне.
          underCtx.globalCompositeOperation = "source-atop";
          underCtx.fillStyle = "rgba(12, 16, 28, 0.45)";
          underCtx.fillRect(0, 0, W, H);
          underCtx.globalCompositeOperation = "source-over";
          ctx.globalCompositeOperation = "source-over";
          ctx.drawImage(underCanvas, 0, 0);
        }
        ctx.globalCompositeOperation = "multiply";
        ctx.drawImage(layer.img, t.x, t.y, t.w, t.h);
      }
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;

      // Фото — подсказка поверх готового лица, в экспорт не попадает.
      if (state.photo && options.photo !== false) {
        drawPhoto(state.photo.opacity);
      }

      renderId += 1;
      for (const listener of renderListeners) listener();

      // Guides are drawn after listeners: the 3D texture grab must not get them.
      if (state.guides && options.guides !== false) drawGuides();

      const ms = Math.max(0, performance.now() - started);
      renderTimeEl.textContent = `${ms.toFixed(0)} мс`;
      const sourceLabel = SOURCES.find(source => source.id === state.source)?.label || "Комплект";
      const photoSuffix = state.photo ? " • фото-подсказка" : "";
      statusLine.textContent = `${gender === "M" ? "Мужчина" : "Женщина"} • ${sourceLabel} • ${CATEGORY_LIST.length} слоёв${photoSuffix}`;
      statusLine.className = "ok";
    } catch (error) {
      console.error(error);
      statusLine.textContent = "Ошибка загрузки ассетов: " + error.message;
      statusLine.className = "err";
    } finally {
      loadingEl.classList.remove("visible");
    }
  }

  function scheduleRender() {
    window.requestAnimationFrame(render);
  }

  function updateCategoryUi(key) {
    const block = categoriesRoot.querySelector(`.category[data-cat="${key}"]`);
    if (!block) return;
    const items = itemsByGender[state.gender][key] || [];
    const input = block.querySelector("input.idx");
    const count = block.querySelector(".cat-count");
    const pos = state.sel[key];
    if (input) {
      input.min = 1;
      input.max = Math.max(1, items.length);
      input.value = items.length ? pos + 1 : "";
      input.disabled = items.length === 0;
    }
    if (count) {
      count.textContent = items.length ? `${pos + 1} / ${items.length}` : "нет";
    }
    block.querySelectorAll("button.step, button.dice").forEach(btn => {
      btn.disabled = items.length < 2;
    });
  }

  function updateAllCategoryUi() {
    for (const key of CATEGORY_KEYS) updateCategoryUi(key);
  }

  function setAllToPosition(position) {
    for (const key of CATEGORY_KEYS) {
      const items = itemsByGender[state.gender][key] || [];
      if (!items.length) continue;
      state.sel[key] = Math.max(0, Math.min(items.length - 1, position));
    }
    updateAllCategoryUi();
  }

  function selectStep(key, direction) {
    const items = itemsByGender[state.gender][key] || [];
    if (!items.length) return;
    const current = state.sel[key] ?? 0;
    state.sel[key] = (current + direction + items.length) % items.length;
    if (state.lock) setAllToPosition(state.sel[key]);
    else updateCategoryUi(key);
    scheduleRender();
  }

  function selectRandom(key) {
    const items = itemsByGender[state.gender][key] || [];
    if (!items.length) return;
    state.sel[key] = Math.floor(Math.random() * items.length);
    if (state.lock) setAllToPosition(state.sel[key]);
    else updateCategoryUi(key);
    scheduleRender();
  }

  function makeCategoryBlock(cat) {
    const block = document.createElement("div");
    block.className = "category";
    block.dataset.cat = cat.key;

    block.innerHTML = `
      <div class="cat-head">
        <h3>${cat.label}</h3>
        <span class="cat-count">—</span>
        <button class="icon gear" type="button" title="Смещение / масштаб">⚙</button>
      </div>
      <div class="controls-row">
        <label class="small">Индекс</label>
        <button class="icon step" type="button" data-dir="-1" title="Предыдущий">‹</button>
        <input type="number" class="idx" min="1" step="1" value="1">
        <button class="icon step" type="button" data-dir="1" title="Следующий">›</button>
        <button class="icon dice" type="button" title="Случайный вариант">🎲</button>
      </div>
      <div class="fine">
        <div class="controls-row">
          <label class="small">X</label>
          <input type="range" class="ox" min="-80" max="80" step="1" value="0">
          <input type="number" class="ox" min="-80" max="80" step="1" value="0">
        </div>
        <div class="controls-row">
          <label class="small">Y</label>
          <input type="range" class="oy" min="-80" max="80" step="1" value="0">
          <input type="number" class="oy" min="-80" max="80" step="1" value="0">
        </div>
        <div class="controls-row">
          <label class="small">Масштаб</label>
          <input type="range" class="sc" min="0.75" max="1.25" step="0.01" value="1">
          <input type="number" class="sc" min="0.75" max="1.25" step="0.01" value="1">
        </div>
      </div>
    `;

    block.addEventListener("click", event => {
      if (event.target.closest("button.gear")) {
        block.classList.toggle("fine-open");
        return;
      }
      const step = event.target.closest("button.step");
      if (step) {
        selectStep(cat.key, Number(step.dataset.dir));
        return;
      }
      if (event.target.closest("button.dice")) selectRandom(cat.key);
    });

    block.addEventListener("input", event => {
      const target = event.target;

      if (target.classList.contains("idx")) {
        const items = itemsByGender[state.gender][cat.key] || [];
        const value = Math.round(Number(target.value));
        if (!Number.isFinite(value) || value < 1 || value > items.length) {
          target.value = items.length ? (state.sel[cat.key] ?? 0) + 1 : "";
          return;
        }
        state.sel[cat.key] = value - 1;
        if (state.lock) setAllToPosition(state.sel[cat.key]);
        else updateCategoryUi(cat.key);
        scheduleRender();
        return;
      }

      for (const pair of [["ox", "x"], ["oy", "y"], ["sc", "scale"]]) {
        const [cls, field] = pair;
        if (!target.classList.contains(cls)) continue;
        const value = Number(target.value);
        if (!Number.isFinite(value)) continue;
        if (field === "scale") state.scales[cat.key] = value;
        else state.offsets[cat.key][field] = value;
        block.querySelectorAll(`.${cls}`).forEach(el => {
          if (el !== target) el.value = target.value;
        });
        scheduleRender();
      }
    });

    return block;
  }

  function resetControlValues() {
    for (const key of CATEGORY_KEYS) {
      const block = categoriesRoot.querySelector(`.category[data-cat="${key}"]`);
      if (!block) continue;
      block.querySelectorAll(".ox").forEach(el => el.value = 0);
      block.querySelectorAll(".oy").forEach(el => el.value = 0);
      block.querySelectorAll(".sc").forEach(el => el.value = 1);
    }
  }

  function applyGender(gender) {
    state.gender = gender;
    const defaults = firstSelection(gender);
    state.offsets = defaults.offsets;
    state.scales = defaults.scales;
    state.sel = clampSelection(gender, state.sel);
    resetControlValues();
    updateAllCategoryUi();
    updateTotals();
    scheduleRender();
  }

  function applySource(sourceId) {
    state.source = sourceId;
    rebuildItems();
    const defaults = firstSelection(state.gender);
    state.offsets = defaults.offsets;
    state.scales = defaults.scales;
    state.sel = clampSelection(state.gender, {});
    resetControlValues();
    updateAllCategoryUi();
    updateTotals();
    scheduleRender();
  }

  function randomFace() {
    if (state.lock) {
      const source = itemsByGender[state.gender]["brow"] || [];
      if (source.length) {
        setAllToPosition(Math.floor(Math.random() * source.length));
        scheduleRender();
      }
      return;
    }
    for (const key of CATEGORY_KEYS) {
      const items = itemsByGender[state.gender][key] || [];
      if (items.length) state.sel[key] = Math.floor(Math.random() * items.length);
    }
    updateAllCategoryUi();
    scheduleRender();
  }

  function resetFace() {
    const defaults = firstSelection(state.gender);
    state.sel = defaults.sel;
    state.offsets = defaults.offsets;
    state.scales = defaults.scales;
    resetControlValues();
    updateAllCategoryUi();
    scheduleRender();
  }

  function updateTotals() {
    const count = gender => CATEGORY_KEYS.reduce((sum, key) => sum + (itemsByGender[gender][key] || []).length, 0);
    totalCountEl.textContent = `${count(state.gender)} вариантов`;
    sourceBadge.textContent = `RESIDUAL • ${count("M")} M / ${count("F")} F`;
  }

  function initSourceSelect() {
    if (SOURCES.length < 2) {
      sourceGroup.hidden = true;
      return;
    }
    sourceGroup.hidden = false;
    for (const source of SOURCES) {
      const option = document.createElement("option");
      option.value = source.id;
      option.textContent = source.label;
      sourceSelect.appendChild(option);
    }
    if (SOURCES.some(source => source.id === "celeba")) {
      const both = document.createElement("option");
      both.value = "both";
      both.textContent = "Оба набора";
      sourceSelect.appendChild(both);
    }
    sourceSelect.value = state.source;
    sourceSelect.addEventListener("change", () => applySource(sourceSelect.value));
  }

  function photoFitScale(img) {
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    return Math.min(W / width, H / height);
  }

  function syncPhotoInputs() {
    const photo = state.photo;
    if (!photo) return;
    const set = (cls, value) => {
      photoControls.querySelectorAll(`.${cls}`).forEach(el => { el.value = value; });
    };
    set("p-x", Math.round(photo.x));
    set("p-y", Math.round(photo.y));
    set("p-s", photo.scale.toFixed(2));
    set("p-r", Math.round(photo.rot));
    set("p-o", (photo.opacity ?? 0).toFixed(2));
    set("p-f", state.featureStrength.toFixed(2));
  }

  function loadPhotoFile(file) {
    if (!file || !file.type.startsWith("image/")) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      state.photo = { img, x: 0, y: 0, scale: photoFitScale(img), rot: 0, opacity: 0 };
      state.featureStrength = 1;
      photoControls.hidden = false;
      photoClearBtn.hidden = false;
      photoEyeBtn.hidden = false;
      photoName.textContent = file.name;
      photoName.title = file.name;
      photoTip.textContent = "Фото-подсказка: включите «Прозрачность», чтобы увидеть его поверх лица.";
      syncPhotoInputs();
      scheduleRender();
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      photoName.textContent = "не удалось открыть";
      URL.revokeObjectURL(url);
    };
    img.src = url;
  }

  let eyePick = null;

  function canvasToImage(cx, cy) {
    const photo = state.photo;
    const rad = (-photo.rot * Math.PI) / 180;
    const dx = cx - (W * 0.5 + photo.x);
    const dy = cy - (H * 0.5 + photo.y);
    const rx = Math.cos(rad) * dx - Math.sin(rad) * dy;
    const ry = Math.sin(rad) * dx + Math.cos(rad) * dy;
    return {
      x: photo.img.naturalWidth / 2 + rx / photo.scale,
      y: photo.img.naturalHeight / 2 + ry / photo.scale,
    };
  }

  function beginEyePick() {
    if (!state.photo) return;
    eyePick = { points: [], opacity: state.photo.opacity };
    state.photo.opacity = 0.6;
    syncPhotoInputs();
    scheduleRender();
    canvas.style.cursor = "crosshair";
    photoTip.textContent = "Кликните по центру левого глаза.";
  }

  function applyEyeAlignment(left, right) {
    const photo = state.photo;
    const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
    const dx = right.x - left.x;
    const dy = right.y - left.y;
    const distance = Math.hypot(dx, dy) || 1;
    const scale = clamp(144 / distance, 0.2, 3);
    const rot = clamp((-Math.atan2(dy, dx) * 180) / Math.PI, -30, 30);
    const midX = (left.x + right.x) / 2;
    const midY = (left.y + right.y) / 2;
    const rad = (rot * Math.PI) / 180;
    const vx = (midX - photo.img.naturalWidth / 2) * scale;
    const vy = (midY - photo.img.naturalHeight / 2) * scale;
    const rx = Math.cos(rad) * vx - Math.sin(rad) * vy;
    const ry = Math.sin(rad) * vx + Math.cos(rad) * vy;
    photo.scale = scale;
    photo.rot = rot;
    photo.x = CX - W * 0.5 - rx;
    photo.y = CY - 4 - H * 0.5 - ry;
    syncPhotoInputs();
    scheduleRender();
  }

  function bindPhoto() {
    const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));

    photoBtn.addEventListener("click", () => photoInput.click());
    photoInput.addEventListener("change", () => {
      loadPhotoFile(photoInput.files && photoInput.files[0]);
      photoInput.value = "";
    });
    photoClearBtn.addEventListener("click", () => {
      state.photo = null;
      state.featureStrength = 1;
      photoControls.hidden = true;
      photoClearBtn.hidden = true;
      photoEyeBtn.hidden = true;
      eyePick = null;
      canvas.style.cursor = "";
      photoName.textContent = "не выбрано";
      photoName.title = "";
      scheduleRender();
    });

    photoEyeBtn.addEventListener("click", beginEyePick);

    photoControls.addEventListener("input", event => {
      const target = event.target;
      if (!state.photo) return;
      const value = Number(target.value);
      if (!Number.isFinite(value)) return;
      if (target.classList.contains("p-x")) state.photo.x = clamp(value, -450, 450);
      else if (target.classList.contains("p-y")) state.photo.y = clamp(value, -450, 450);
      else if (target.classList.contains("p-s")) state.photo.scale = clamp(value, 0.2, 3);
      else if (target.classList.contains("p-r")) state.photo.rot = clamp(value, -30, 30);
      else if (target.classList.contains("p-o")) state.photo.opacity = clamp(value, 0, 1);
      else if (target.classList.contains("p-f")) state.featureStrength = clamp(value, 0, 1);
      else return;
      syncPhotoInputs();
      scheduleRender();
    });

    guidesToggle.addEventListener("change", () => {
      state.guides = guidesToggle.checked;
      scheduleRender();
    });

    previewBody.addEventListener("dragover", event => {
      event.preventDefault();
      previewBody.classList.add("drop");
    });
    previewBody.addEventListener("dragleave", () => previewBody.classList.remove("drop"));
    previewBody.addEventListener("drop", event => {
      event.preventDefault();
      previewBody.classList.remove("drop");
      loadPhotoFile(event.dataTransfer.files && event.dataTransfer.files[0]);
    });

    let drag = null;
    canvas.addEventListener("pointerdown", event => {
      if (!state.photo) return;
      if (eyePick) {
        const rect = canvas.getBoundingClientRect();
        const cx = (event.clientX - rect.left) * (W / rect.width);
        const cy = (event.clientY - rect.top) * (H / rect.height);
        eyePick.points.push(canvasToImage(cx, cy));
        if (eyePick.points.length === 2) {
          const left = eyePick.points[0];
          const right = eyePick.points[1];
          const restore = eyePick.opacity;
          eyePick = null;
          state.photo.opacity = restore;
          applyEyeAlignment(left, right);
          canvas.style.cursor = "";
          photoTip.textContent = "Фото-подсказка: ползунок «Прозрачность» показывает его поверх лица.";
        } else {
          photoTip.textContent = "Теперь правый глаз.";
        }
        return;
      }
      const rect = canvas.getBoundingClientRect();
      drag = {
        x: event.clientX,
        y: event.clientY,
        px: state.photo.x,
        py: state.photo.y,
        k: W / rect.width,
      };
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener("pointermove", event => {
      if (!drag) return;
      state.photo.x = drag.px + (event.clientX - drag.x) * drag.k;
      state.photo.y = drag.py + (event.clientY - drag.y) * drag.k;
      syncPhotoInputs();
      scheduleRender();
    });
    const endDrag = event => {
      if (!drag) return;
      drag = null;
      try { canvas.releasePointerCapture(event.pointerId); } catch (_) { /* ignore */ }
    };
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
    canvas.addEventListener("wheel", event => {
      if (!state.photo) return;
      event.preventDefault();
      const k = Math.exp(-event.deltaY * 0.0012);
      state.photo.scale = clamp(state.photo.scale * k, 0.2, 3);
      syncPhotoInputs();
      scheduleRender();
    }, { passive: false });
  }

  function init() {
    rebuildItems();
    const defaults = firstSelection("M");
    state.sel = defaults.sel;
    state.offsets = defaults.offsets;
    state.scales = defaults.scales;

    const fragment = document.createDocumentFragment();
    for (const cat of CATEGORY_LIST) fragment.appendChild(makeCategoryBlock(cat));
    categoriesRoot.appendChild(fragment);

    updateAllCategoryUi();
    updateTotals();
    initSourceSelect();
    bindPhoto();

    document.querySelectorAll('input[name="gender"]').forEach(radio => {
      radio.addEventListener("change", () => applyGender(radio.value));
    });

    const lockToggle = document.getElementById("lockToggle");
    lockToggle.addEventListener("change", () => {
      state.lock = lockToggle.checked;
      if (state.lock) {
        const position = state.sel["brow"] ?? 0;
        setAllToPosition(position);
        scheduleRender();
      }
    });

    document.getElementById("randomFaceBtn").addEventListener("click", randomFace);
    document.getElementById("resetBtn").addEventListener("click", resetFace);
    document.getElementById("downloadBtn").addEventListener("click", async () => {
      await render({ guides: false, photo: false });
      try {
        const a = document.createElement("a");
        a.href = canvas.toDataURL("image/png");
        a.download = "photorobot.png";
        document.body.appendChild(a);
        a.click();
        a.remove();
      } catch (error) {
        console.error(error);
        fileHint.hidden = false;
      } finally {
        if (state.guides) render();
      }
    });

    if (location.protocol === "file:" && !window.PHOTOROBOT_STANDALONE) fileHint.hidden = false;

    scheduleRender();
  }

  init();
})();
