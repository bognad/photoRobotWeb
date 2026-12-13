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
  const scene3d = document.getElementById("scene3d");
  const head3d = document.getElementById("head3d");
  const face3dCanvas = document.getElementById("face3dCanvas");
  const face3dCtx = face3dCanvas.getContext("2d");
  const view3dBtn = document.getElementById("view3dBtn");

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

  const CATEGORY_LIST = DATA.categories
    .filter(cat => cat.key !== "chin")
    .map(cat => ({ key: cat.key, label: cat.label }));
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
    view3d: false,
    rotX: 0,
    rotY: 0,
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

  function render3dScene(layers, baseImg, fillImg) {
    if (!state.view3d) return;
    const c = face3dCtx;
    c.clearRect(0, 0, W, H);
    c.globalCompositeOperation = "source-over";
    c.drawImage(baseImg, 0, 0, W, H);
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = "high";

    for (const layer of layers) {
      const t = layerTransform(layer.img, layer.item, layer.key);
      if (fillImg) {
        underCtx.clearRect(0, 0, W, H);
        underCtx.globalCompositeOperation = "source-over";
        underCtx.drawImage(layer.img, t.x, t.y, t.w, t.h);
        underCtx.globalCompositeOperation = "source-in";
        underCtx.drawImage(fillImg, 0, 0, W, H);
        underCtx.globalCompositeOperation = "destination-out";
        underCtx.drawImage(baseImg, 0, 0, W, H);
        underCtx.globalCompositeOperation = "source-over";
        c.globalCompositeOperation = "source-over";
        c.drawImage(underCanvas, 0, 0);
      }
      c.globalCompositeOperation = "multiply";
      c.drawImage(layer.img, t.x, t.y, t.w, t.h);
    }
    c.globalCompositeOperation = "source-over";
  }

  async function render() {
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

      // Every residual may extend past the skin silhouette (hair does by
      // design, imported faces can too).  Paint the base skin into the layer
      // alpha first, so multiply never darkens the page background.
      for (const layer of layers) {
        const t = layerTransform(layer.img, layer.item, layer.key);
        if (fillImg) {
          underCtx.clearRect(0, 0, W, H);
          underCtx.globalCompositeOperation = "source-over";
          underCtx.drawImage(layer.img, t.x, t.y, t.w, t.h);
          underCtx.globalCompositeOperation = "source-in";
          underCtx.drawImage(fillImg, 0, 0, W, H);
          underCtx.globalCompositeOperation = "destination-out";
          underCtx.drawImage(baseImg, 0, 0, W, H);
          underCtx.globalCompositeOperation = "source-over";
          ctx.globalCompositeOperation = "source-over";
          ctx.drawImage(underCanvas, 0, 0);
        }
        ctx.globalCompositeOperation = "multiply";
        ctx.drawImage(layer.img, t.x, t.y, t.w, t.h);
      }
      ctx.globalCompositeOperation = "source-over";
      render3dScene(layers, baseImg, fillImg);

      const ms = Math.max(0, performance.now() - started);
      renderTimeEl.textContent = `${ms.toFixed(0)} мс`;
      const sourceLabel = SOURCES.find(source => source.id === state.source)?.label || "Комплект";
      statusLine.textContent = `${gender === "M" ? "Мужчина" : "Женщина"} • ${sourceLabel} • ${CATEGORY_LIST.length} слоёв`;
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

    const applyRotation = () => {
      head3d.style.transform = `rotateX(${state.rotX}deg) rotateY(${state.rotY}deg)`;
      const back = head3d.querySelector(".head-back");
      if (back) {
        const amount = Math.min(1, (Math.abs(state.rotX) + Math.abs(state.rotY)) / 18);
        back.style.opacity = (0.75 * amount).toFixed(2);
      }
    };
    applyRotation();

    view3dBtn.addEventListener("click", () => {
      state.view3d = !state.view3d;
      scene3d.hidden = !state.view3d;
      canvas.hidden = state.view3d;
      view3dBtn.textContent = state.view3d ? "2D" : "3D";
      view3dBtn.title = state.view3d ? "Вернуться к плоскому виду" : "2.5D-просмотр";
      scheduleRender();
    });

    let drag3d = null;
    head3d.addEventListener("pointerdown", event => {
      drag3d = {
        x: event.clientX,
        y: event.clientY,
        rx: state.rotX,
        ry: state.rotY,
      };
      head3d.setPointerCapture(event.pointerId);
    });
    head3d.addEventListener("pointermove", event => {
      if (!drag3d) return;
      state.rotY = Math.max(-28, Math.min(28, drag3d.ry + (event.clientX - drag3d.x) * 0.28));
      state.rotX = Math.max(-14, Math.min(14, drag3d.rx - (event.clientY - drag3d.y) * 0.20));
      applyRotation();
    });
    const endDrag = event => {
      if (!drag3d) return;
      drag3d = null;
      try { head3d.releasePointerCapture(event.pointerId); } catch (_) { /* ignore */ }
    };
    head3d.addEventListener("pointerup", endDrag);
    head3d.addEventListener("pointercancel", endDrag);
    head3d.addEventListener("dblclick", () => {
      state.rotX = 0;
      state.rotY = 0;
      applyRotation();
    });

    document.getElementById("randomFaceBtn").addEventListener("click", randomFace);
    document.getElementById("resetBtn").addEventListener("click", resetFace);
    document.getElementById("downloadBtn").addEventListener("click", async () => {
      await render();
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
      }
    });

    if (location.protocol === "file:" && !window.PHOTOROBOT_STANDALONE) fileHint.hidden = false;

    scheduleRender();
  }

  init();
})();
