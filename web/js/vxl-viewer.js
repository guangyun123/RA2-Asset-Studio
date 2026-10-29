/* =========================================================================
   vxl-viewer.js — VXL 体素查看器
   section 列表 / 尺寸 / 体素数 · XY / XZ / YZ 三切片视图（本地解码）
   8 方向预览（后端 /api/vxl/render-8 就绪时可用，否则明确提示）
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;
  const Codec = RA2.Codec;

  const V = {
    inited: false,
    path: '',
    vxl: null,
    fileSize: 0,
    section: 0,
    layers: { xy: 0, xz: 0, yz: 0 },
    decodeMs: 0,
    browser: null,
    renderBusy: false,
    /** 画笔状态：on=左键画/右键擦；colour=调色板索引；normal=法线 */
    brush: { on: false, colour: 90, normal: 232, size: 1, filled: false }, // 232 = 朝上（RA2_NORMALS 索引语义，12 是朝下）
    /** 切片缩放：auto=true 自动适配；否则用 value 倍率 */
    zoom: { auto: true, value: 8 },
    /** 切片布局：3=三列并排，1=单列全宽 */
    layout: 3,
    /** 当前工具：brush|eraser|line|rect|fill|picker */
    tool: 'brush',
    /** 鼠标悬停位置（画笔光标预览） */
    cursor: null,
    /** 撤销/重做栈（每项 = 一批体素变更记录） */
    undo: [],
    redo: [],
    /** 是否有未落盘的编辑（自动保存成功后清零） */
    dirty: false,
    /** 3D 预览：dir=当前观察方向（0..7），timer=防抖句柄，url=当前 objectURL */
    preview3d: { dir: 0, timer: null, url: '', busy: false },
    /** 所属色：把调色板索引 16~31（RA2 阵营重映射色）替换成玩家色，仅影响渲染 */
    houseColor: 'none',
    customRgb: [255, 30, 30],
  };

  let D = null;



  /** 扩大体素网格：输入 x,y,z（可带偏移） */
  async function expandGrid() {
    const s = RA2.modules.vxl.state;
    if (!s.vxl) return U.toast('先加载一个 VXL', 'warn');
    const path = s.path;
    if (!path) return U.toast('当前 VXL 没有文件路径，请先保存', 'warn');
    const sec = s.section || 0;
    const g = s.vxl.sections[sec] && s.vxl.sections[sec].grid;
    if (!g) return U.toast('当前段没有网格数据', 'warn');
    const cur = g.xSize + ',' + g.ySize + ',' + g.zSize;
    const input = await U.prompt('新网格尺寸（x,y,z，如 200,120,80）', cur);
    if (!input) return;
    const m = String(input).trim().match(/^\s*(\d+)\s*[,x×\s]\s*(\d+)\s*[,x×\s]\s*(\d+)\s*$/i);
    if (!m) return U.toast('格式应为 x,y,z，例如 200,120,80', 'warn');
    const nx = Number(m[1]), ny = Number(m[2]), nz = Number(m[3]);
    if (!(nx > 0 && ny > 0 && nz > 0)) return U.toast('三个尺寸都必须为正整数', 'warn');
    const off = (await U.prompt('偏移（留空 = 居中）格式 dx,dy,dz', '')) || '';
    const body = { path, section: sec, x: nx, y: ny, z: nz };
    if (off.trim()) {
      const om = off.trim().match(/^\s*(-?\d+)\s*[,x×\s]\s*(-?\d+)\s*[,x×\s]\s*(-?\d+)\s*$/);
      if (om) { body.offsetX = Number(om[1]); body.offsetY = Number(om[2]); body.offsetZ = Number(om[3]); }
    }
    try {
      const r = await api.postJson('/api/vxl/expand', body);
      if (!r.ok) throw new Error(r.error || '扩大失败');
      U.log(D.log, '扩大网格：' + r.from.x + '×' + r.from.y + '×' + r.from.z + ' → ' + r.to.x + '×' + r.to.y + '×' + r.to.z + '（移动 ' + r.voxelsMoved + ' 体素）→ ' + r.outPath);
      U.toast('已另存为 ' + r.outPath.split(/[\\/]/).pop(), 'ok');
      await loadVxl(r.outPath);
    } catch (e) {
      U.toast('扩大网格失败：' + e.message, 'error');
    }
  }

  function init() {
    if (V.inited) return;
    V.inited = true;

    D = {
      browserHost: U.el('vxl-browser'),
      pathLabel: U.el('vxl-path-label'),
      sectionSel: U.el('vxl-section-select'),
      palSel: U.el('vxl-pal-select'),
      render8: U.el('vxl-render8'),
      expand: U.el('vxl-expand'),
      newBtn: U.el('vxl-new'),
      brushToggle: U.el('vxl-brush'),
      brushColour: U.el('vxl-brush-colour'),
      brushNormal: U.el('vxl-brush-normal'),
      zoomOut: U.el('vxl-zoom-out'),
      zoomIn: U.el('vxl-zoom-in'),
      zoomAuto: U.el('vxl-zoom-auto'),
      zoomLabel: U.el('vxl-zoom-label'),
      coord: U.el('vxl-coord'),
      layoutSeg: U.el('vxl-layout'),
      slicesHost: U.qs('.vxl-slices'),
      preview3d: U.el('vxl-3d'),
      saveBtn: U.el('vxl-save'),
      saveAsBtn: U.el('vxl-save-as'),
      dirtyLabel: U.el('vxl-dirty'),
      colourPick: U.el('vxl-colour-pick'),
      toolSeg: U.el('vxl-tools'),
      brushSize: U.el('vxl-brush-size'),
      undoBtn: U.el('vxl-undo'),
      redoBtn: U.el('vxl-redo'),
      rectFill: U.el('vxl-rect-fill'),
      hint3d: U.el('vxl-3d-hint'),
      xy: U.el('vxl-xy'),
      xz: U.el('vxl-xz'),
      yz: U.el('vxl-yz'),
      z: U.el('vxl-z'), y: U.el('vxl-y'), x: U.el('vxl-x'),
      zLabel: U.el('vxl-z-label'), yLabel: U.el('vxl-y-label'), xLabel: U.el('vxl-x-label'),
      zMax: U.el('vxl-z-max'), yMax: U.el('vxl-y-max'), xMax: U.el('vxl-x-max'),
      dirs: U.el('vxl-dirs'),
      dirHint: U.el('vxl-dir-hint'),
      info: U.el('vxl-section-info'),
      log: U.el('vxl-log'),
    };

    if (D.expand) D.expand.addEventListener('click', expandGrid);

    if (D.sectionSel) {
      U.clear(D.sectionSel);
      D.sectionSel.appendChild(U.h('option', { value: '', text: '（未加载）' }));
    }
    if (D.dirHint) {
      D.dirHint.textContent = '点击右上角「后端渲染 8 方向」生成预览；左侧三个切片视图无需后端即可查看。';
    }

    if (D.browserHost) {
      V.browser = RA2.FileBrowser.create(D.browserHost, {
        kinds: ['vxl'],
        onPick: function (p) { loadFile(p).catch(function (e) { showError(e); }); },
      });
    }

    bindControls();

    // PS 风格手势：滚轮/Alt+滚轮缩放切片视图
    if (RA2.viewGestures) {
      const host = U.el('view-vxl');
      if (host) {
        RA2.viewGestures.attach(host, {
          onZoom: function (factor) { stepZoom(factor > 1 ? 1 : -1); },
        });
      }
    }

    // 拖拽导入：把 .vxl 拖到 VXL 面板上直接打开
    if (RA2.enableDrop) {
      RA2.enableDrop(U.el('view-vxl') || document, {
        exts: ['.vxl'],
        onFile: function (p) { loadFile(p).catch(function (e) { U.toast('加载失败：' + e.message, 'err'); }); },
        onReject: function (m) { U.toast(m, 'warn'); },
      });
    }
    initPalette();
    renderDirPlaceholders();
    renderInfo();
  }

  function bindControls() {
    if (D.sectionSel) {
      D.sectionSel.addEventListener('change', function () {
        V.section = Number(D.sectionSel.value) || 0;
        syncLayerSliders(true);
        renderSlices();
        renderInfo();
      });
    }
    if (D.palSel) {
      D.palSel.addEventListener('change', async function () {
        const p = D.palSel.value;
        if (!p) return;
        try {
          await api.palette.load(p);
          renderPalStripForVxl();
          renderSlices();
          U.log(D.log, '已切换调色板：' + U.basename(p), 'ok');
        } catch (e) {
          U.toast('载入调色板失败：' + e.message, 'err');
        }
      });
    }
    const bindSlider = function (el, key, labelEl) {
      if (!el) return;
      el.addEventListener('input', function () {
        V.layers[key] = Number(el.value) || 0;
        if (labelEl) labelEl.textContent = String(V.layers[key]);
        renderSlices();
      });
    };
    bindSlider(D.z, 'xy', D.zLabel);
    bindSlider(D.y, 'xz', D.yLabel);
    bindSlider(D.x, 'yz', D.xLabel);

    if (D.render8) D.render8.addEventListener('click', renderEightDirs);
    const ttBtn = U.el('vxl-tt-run');
    if (ttBtn) ttBtn.addEventListener('click', renderTurntable);
    const ttShadow = U.el('vxl-tt-shadow');
    if (ttShadow) ttShadow.addEventListener('change', function () {
      U.log(D.log, ttShadow.checked ? '转盘：影子模式（不计算光照）' : '转盘：正常光照', '');
    });
    // 所属色下拉（调色板 16~31 → 玩家色）
    (function initHouseColor() {
      const houseSel = U.el('vxl-house-color');
      if (!houseSel || !RA2.Codec || !RA2.Codec.HOUSE_COLORS) return;
      for (const c of RA2.Codec.HOUSE_COLORS) {
        houseSel.appendChild(U.h('option', { value: c.key, text: c.label }));
      }
      houseSel.value = V.houseColor;
      houseSel.addEventListener('change', async function () {
        V.houseColor = houseSel.value || 'none';
        if (V.houseColor === 'custom') {
          const cur = V.customRgb || [255, 30, 30];
          const form = await U.formDialog('自定义所属色', [
            { key: 'rgb', label: 'RGB（逗号分隔，0-255）', value: cur.join(',') },
          ]);
          if (form && form.rgb) {
            const parts = String(form.rgb).split(',').map(function (x) { return parseInt(String(x).trim(), 10); });
            if (parts.length === 3 && parts.every(function (n) { return n >= 0 && n <= 255; })) {
              V.customRgb = parts;
            } else {
              U.toast('RGB 格式不对，应为 3 个 0-255 的数字', 'err');
              V.houseColor = 'none';
              houseSel.value = 'none';
            }
          } else {
            V.houseColor = 'none';
            houseSel.value = 'none';
          }
        }
        // 如果 3D 预览开着，立刻重渲染
        if (D.preview3d && D.preview3d.dataset && D.preview3d.dataset.active === '1') {
          if (typeof render3d === 'function') render3d();
        }
      });
    })();
    if (D.newBtn) D.newBtn.addEventListener('click', newVxl);
    bindBrushControls();
    bindZoomControls();
    bindLayoutControls();
    if (U.el('vxl-3d-rotate')) U.el('vxl-3d-rotate').addEventListener('click', rotatePreview3d);
    if (U.el('vxl-3d-refresh')) U.el('vxl-3d-refresh').addEventListener('click', function () { render3d(); });
    if (U.el('vxl-3d-only')) U.el('vxl-3d-only').addEventListener('change', function () { render3d(); });
    bindPreview3dDrag();
    if (D.saveBtn) D.saveBtn.addEventListener('click', saveNow);
    if (D.saveAsBtn) D.saveAsBtn.addEventListener('click', saveAsVxl);
    if (D.colourPick) D.colourPick.addEventListener('click', openColourPicker);
    if (D.brushSize) {
      D.brushSize.addEventListener('change', function () {
        V.brush.size = Math.max(1, Math.min(15, Number(D.brushSize.value) || 1));
        U.log(D.log, '笔刷大小：' + V.brush.size + '×' + V.brush.size, '');
      });
    }
    if (D.rectFill) {
      D.rectFill.addEventListener('change', function () {
        V.brush.filled = !!D.rectFill.checked;
      });
    }
    bindToolControls();
    updateUndoButtons();
    if (D.undoBtn) D.undoBtn.addEventListener('click', undoEdit);
    if (U.el('vxl-export-hva')) U.el('vxl-export-hva').addEventListener('click', exportHva);
    if (U.el('vxl-export-package')) U.el('vxl-export-package').addEventListener('click', exportPackage);
    if (D.redoBtn) D.redoBtn.addEventListener('click', redoEdit);
    window.addEventListener('keydown', function (e) {
      if (!(e.ctrlKey || e.metaKey)) return;
      const view = document.getElementById('view-vxl');
      if (!view || !view.classList.contains('active')) return;
      const k = String(e.key || '').toLowerCase();
      if (k === 'z') {
        e.preventDefault();
        if (e.shiftKey) redoEdit();
        else undoEdit();
      } else if (k === 'y') {
        e.preventDefault();
        redoEdit();
      }
    });
    // 工具快捷键：B 画笔 / E 橡皮 / L 直线 / R 矩形 / F 填充 / I 吸管
    window.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const view = document.getElementById('view-vxl');
      if (!view || !view.classList.contains('active')) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const map = { b: 'brush', e: 'eraser', l: 'line', r: 'rect', f: 'fill', i: 'picker' };
      const tool = map[String(e.key || '').toLowerCase()];
      if (!tool) return;
      const btn = document.querySelector('#vxl-tools button[data-tool="' + tool + '"]');
      if (btn) {
        e.preventDefault();
        btn.click();
      }
    });
    updateColourPreview();

    RA2.bus.on('palette', U.debounce(function () {
      if (D) { renderPalStripForVxl(); renderSlices(); updateColourPreview(); }
    }, 120));
  }

  async function initPalette() {
    try {
      await api.palette.ensureBuiltin();
      api.palette.fillSelect(D.palSel);
      api.palette.refreshButton(D.palSel, function () {
        return api.palette.fillSelect(D.palSel);
      });
      if (!RA2.state.palette) {
        const p = api.palette.pickDefault();
        if (p) await api.palette.load(p);
      }
      if (D.palSel) D.palSel.value = RA2.state.palettePath || D.palSel.value;
      renderPalStripForVxl();
      renderSlices();
    } catch (e) {
      U.log(D.log, '调色板初始化失败：' + e.message, 'err');
    }
  }

  function renderPalStripForVxl() {
    // VXL 面板没有单独色条，这里只确保 LUT 就绪
    api.palette.lut();
  }

  // ======================= 切片缩放（自由放大） =======================
  const ZOOM_STEPS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64];
  const MAX_CANVAS_SIDE = 8192;

  /** 当前生效的缩放倍率（自动适配或用户指定，受画布尺寸上限约束） */
  function zoomValue(w, h) {
    const maxSide = Math.max(w, h, 1);
    const limit = Math.max(1, Math.floor(MAX_CANVAS_SIDE / maxSide));
    if (V.zoom.auto) {
      return Math.max(1, Math.min(8, Math.round(240 / maxSide), limit));
    }
    return Math.max(1, Math.min(V.zoom.value, limit));
  }

  function bindZoomControls() {
    if (D.zoomIn) D.zoomIn.addEventListener('click', function () { stepZoom(1); });
    if (D.zoomOut) D.zoomOut.addEventListener('click', function () { stepZoom(-1); });
    if (D.zoomAuto) D.zoomAuto.addEventListener('click', zoomAutoFit);
    [D.xy, D.xz, D.yz].forEach(function (cv) {
      if (!cv) return;
      cv.addEventListener('wheel', function (ev) {
        if (!V.vxl) return;
        ev.preventDefault();
        stepZoom(ev.deltaY < 0 ? 1 : -1);
      }, { passive: false });
    });
    updateZoomLabel();
  }

  function stepZoom(dir) {
    const s = currentSection();
    if (!s || !s.grid) return;
    const g = s.grid;
    const w = Math.max(g.xSize, 1);
    const h = Math.max(g.ySize, g.zSize, 1);
    const cur = zoomValue(w, h);
    let idx = 0;
    for (let i = 0; i < ZOOM_STEPS.length; i++) {
      if (ZOOM_STEPS[i] <= cur) idx = i;
    }
    if (dir > 0) idx = Math.min(ZOOM_STEPS.length - 1, idx + 1);
    else idx = Math.max(0, idx - 1);
    V.zoom.auto = false;
    V.zoom.value = ZOOM_STEPS[idx];
    updateZoomLabel();
    renderSlices();
  }

  function zoomAutoFit() {
    V.zoom.auto = true;
    updateZoomLabel();
    renderSlices();
  }

  function updateZoomLabel() {
    if (!D.zoomLabel) return;
    const s = currentSection();
    if (!s || !s.grid) {
      D.zoomLabel.textContent = V.zoom.auto ? '自动' : V.zoom.value + 'x';
      return;
    }
    const g = s.grid;
    const v = zoomValue(Math.max(g.xSize, 1), Math.max(g.ySize, g.zSize, 1));
    D.zoomLabel.textContent = V.zoom.auto ? '自动 ' + v + 'x' : v + 'x';
  }

  /** 布局切换：三列并排 ⇄ 单列全宽（单列时切片占满横向空间，画布更大） */
  function bindLayoutControls() {
    if (!D.layoutSeg) return;
    D.layoutSeg.addEventListener('click', function (ev) {
      const b = ev.target.closest('button[data-layout]');
      if (!b) return;
      U.qsa('button', D.layoutSeg).forEach(function (x) {
        x.classList.remove('active');
      });
      b.classList.add('active');
      V.layout = Number(b.dataset.layout) === 1 ? 1 : 3;
      if (D.slicesHost) D.slicesHost.classList.toggle('layout-1', V.layout === 1);
      renderSlices();
    });
  }

  // ======================= 3D 预览（后端单方向渲染，防抖刷新） =======================
  const PREVIEW3D_NAMES = ['S', 'SW', 'W', 'NW', 'N', 'NE', 'E', 'SE'];

  function schedulePreview3d(delay) {
    if (!V.path) return;
    if (V.preview3d.timer) clearTimeout(V.preview3d.timer);
    V.preview3d.timer = setTimeout(function () {
      V.preview3d.timer = null;
      render3d();
    }, delay === undefined ? 450 : delay);
  }

  async function render3d() {
    if (!V.path || !D.preview3d) return;
    if (V.preview3d.busy) return;
    V.preview3d.busy = true;
    if (D.hint3d) D.hint3d.textContent = '渲染中…';
    try {
      const onlyEl = U.el('vxl-3d-only');
      const only = onlyEl && onlyEl.checked ? V.section : undefined;
      const blob = await api.postBlob('/api/vxl/render', {
        path: V.path,
        direction: V.preview3d.dir,
        scale: 1,
        palettePath: RA2.state.palettePath || undefined,
        onlySection: only,
        houseColor: V.houseColor,
        customRgb: V.customRgb,
      }, { timeoutMs: 30000 });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = function () {
        const cv = D.preview3d;
        cv.width = img.naturalWidth;
        cv.height = img.naturalHeight;
        const ctx = cv.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, cv.width, cv.height);
        ctx.drawImage(img, 0, 0);
        if (V.preview3d.url) URL.revokeObjectURL(V.preview3d.url);
        V.preview3d.url = url;
        if (D.hint3d) D.hint3d.textContent = PREVIEW3D_NAMES[V.preview3d.dir] || '';
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        if (D.hint3d) D.hint3d.textContent = '渲染失败';
      };
      img.src = url;
    } catch (e) {
      if (D.hint3d) D.hint3d.textContent = '渲染失败：' + e.message;
    } finally {
      V.preview3d.busy = false;
    }
  }

  function rotatePreview3d() {
    V.preview3d.dir = (V.preview3d.dir + 1) % 8;
    render3d();
  }

  /** 在 3D 预览上水平拖动切换观察方向（每 40px 一格） */
  function bindPreview3dDrag() {
    const cv = D.preview3d;
    if (!cv) return;
    let dragging = false;
    let startX = 0;
    let startDir = 0;
    cv.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      dragging = true;
      startX = ev.clientX;
      startDir = V.preview3d.dir;
      try {
        if (cv.setPointerCapture && ev.pointerId !== undefined) cv.setPointerCapture(ev.pointerId);
      } catch (e) {
        /* 忽略 */
      }
      ev.preventDefault();
    });
    cv.addEventListener('pointermove', function (ev) {
      if (!dragging) return;
      const steps = Math.round((ev.clientX - startX) / 40);
      const next = ((startDir + steps) % 8 + 8) % 8;
      if (next !== V.preview3d.dir) {
        V.preview3d.dir = next;
        render3d();
      }
    });
    const end = function (ev) {
      if (!dragging) return;
      dragging = false;
      try {
        if (cv.releasePointerCapture && ev.pointerId !== undefined) cv.releasePointerCapture(ev.pointerId);
      } catch (e) {
        /* 忽略 */
      }
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
  }

  // ======================= 画笔（切片点击编辑） =======================
  const editQueue = [];
  let editTimer = null;

  /** 绑定画笔控件与三个切片的点击编辑 */
  function bindBrushControls() {
    if (D.brushToggle) {
      D.brushToggle.addEventListener('change', function () {
        V.brush.on = !!D.brushToggle.checked;
        if (V.brush.on) {
          U.toast('画笔已开启：左键画体素，右键擦除（Shift+左键也可擦）', 'ok');
          U.log(D.log, '画笔开启：色=' + V.brush.colour + ' 法线=' + V.brush.normal, '');
        }
      });
    }
    if (D.brushColour) {
      D.brushColour.addEventListener('change', function () {
        setBrushColour(D.brushColour.value);
      });
    }
    if (D.brushNormal) {
      D.brushNormal.addEventListener('change', function () {
        V.brush.normal = Math.max(0, Math.min(255, Number(D.brushNormal.value) || 0));
        D.brushNormal.value = String(V.brush.normal);
      });
    }
    bindSliceEdit(D.xy, 'xy');
    bindSliceEdit(D.xz, 'xz');
    bindSliceEdit(D.yz, 'yz');
    bindCoordHint(D.xy, 'xy');
    bindCoordHint(D.xz, 'xz');
    bindCoordHint(D.yz, 'yz');
    bindPan(D.xy);
    bindPan(D.xz);
    bindPan(D.yz);
  }

  // ======================= 工具集（画笔/橡皮/直线/矩形/填充/吸管） =======================
  const TOOL_NAMES = { brush: '画笔', eraser: '橡皮', line: '直线', rect: '矩形', fill: '填充', picker: '吸管' };

  function bindToolControls() {
    if (!D.toolSeg) return;
    D.toolSeg.addEventListener('click', function (ev) {
      const b = ev.target.closest('button[data-tool]');
      if (!b) return;
      U.qsa('button', D.toolSeg).forEach(function (x) {
        x.classList.remove('active');
      });
      b.classList.add('active');
      V.tool = b.dataset.tool || 'brush';
      // 选工具时自动开启画笔（否则切片只响应平移）
      if (D.brushToggle && !D.brushToggle.checked) {
        D.brushToggle.checked = true;
        V.brush.on = true;
      }
      U.log(D.log, '工具：' + (TOOL_NAMES[V.tool] || V.tool), '');
    });
  }

  /** 切片平面坐标 (i,j) → 体素坐标 */
  function ijToVoxel(mode, i, j, layer, g) {
    if (mode === 'xy') return { x: i, y: j, z: layer };
    if (mode === 'xz') return { x: i, y: layer, z: g.zSize - 1 - j };
    return { x: layer, y: i, z: g.zSize - 1 - j };
  }

  function ijToOffset(mode, i, j, layer, g) {
    const v = ijToVoxel(mode, i, j, layer, g);
    return (v.z * g.ySize + v.y) * g.xSize + v.x;
  }

  /** 切片平面 Bresenham 直线 */
  function linePoints(a, b) {
    const pts = [];
    let x0 = a.i;
    let y0 = a.j;
    const x1 = b.i;
    const y1 = b.j;
    const dx = Math.abs(x1 - x0);
    const dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx - dy;
    let guard = 0;
    while (guard++ < 200000) {
      pts.push({ i: x0, j: y0 });
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 > -dy) {
        err -= dy;
        x0 += sx;
      }
      if (e2 < dx) {
        err += dx;
        y0 += sy;
      }
    }
    return pts;
  }

  /** 切片平面矩形（filled=true 为实心） */
  function rectPoints(a, b, filled) {
    const x0 = Math.min(a.i, b.i);
    const x1 = Math.max(a.i, b.i);
    const y0 = Math.min(a.j, b.j);
    const y1 = Math.max(a.j, b.j);
    const pts = [];
    for (let j = y0; j <= y1; j++) {
      for (let i = x0; i <= x1; i++) {
        if (!filled && i !== x0 && i !== x1 && j !== y0 && j !== y1) continue;
        pts.push({ i: i, j: j });
      }
    }
    return pts;
  }

  /** 切片平面连通区域填充（以 used + 颜色 判定同一区域） */
  function fillPoints(mode, i0, j0, w, h, g, layer) {
    const regionKey = function (i, j) {
      const o = ijToOffset(mode, i, j, layer, g);
      return g.used[o] ? 'c' + g.colours[o] : 'e';
    };
    const target = regionKey(i0, j0);
    const seen = new Uint8Array(w * h);
    const out = [];
    const stack = [[i0, j0]];
    while (stack.length) {
      const cur = stack.pop();
      const i = cur[0];
      const j = cur[1];
      if (i < 0 || j < 0 || i >= w || j >= h) continue;
      const k = j * w + i;
      if (seen[k]) continue;
      seen[k] = 1;
      if (regionKey(i, j) !== target) continue;
      out.push({ i: i, j: j });
      stack.push([i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]);
    }
    return out;
  }

  // 形状预览缓冲：记录被临时改动的体素原值，松开鼠标时统一提交
  const previewBuf = [];
  function clearPreview() {
    const s = currentSection();
    if (!s || !s.grid) {
      previewBuf.length = 0;
      return;
    }
    const g = s.grid;
    for (let k = 0; k < previewBuf.length; k++) {
      const p = previewBuf[k];
      g.used[p.o] = p.used;
      g.colours[p.o] = p.colour;
      g.normals[p.o] = p.normal;
    }
    previewBuf.length = 0;
  }

  function stampPreview(points, mode, layer, erase) {
    const s = currentSection();
    if (!s || !s.grid) return;
    const g = s.grid;
    clearPreview();
    const seen = new Set();
    for (let k = 0; k < points.length; k++) {
      const o = ijToOffset(mode, points[k].i, points[k].j, layer, g);
      if (!seen.has(o)) {
        seen.add(o);
        previewBuf.push({ o: o, used: g.used[o], colour: g.colours[o], normal: g.normals[o] });
      }
    }
    for (let k = 0; k < points.length; k++) {
      const o = ijToOffset(mode, points[k].i, points[k].j, layer, g);
      if (erase) {
        g.used[o] = 0;
      } else {
        g.used[o] = 1;
        g.colours[o] = V.brush.colour;
        g.normals[o] = V.brush.normal;
      }
    }
    renderSlices();
  }

  function commitPreview() {
    const s = currentSection();
    if (!s || !s.grid) {
      previewBuf.length = 0;
      return;
    }
    const g = s.grid;
    if (!previewBuf.length) return;
    const ops = [];
    for (let k = 0; k < previewBuf.length; k++) {
      const o = previewBuf[k].o;
      const changed =
        previewBuf[k].used !== g.used[o] ||
        previewBuf[k].colour !== g.colours[o] ||
        previewBuf[k].normal !== g.normals[o];
      if (!changed) continue;
      const x = o % g.xSize;
      const y = Math.floor(o / g.xSize) % g.ySize;
      const z = Math.floor(o / (g.xSize * g.ySize));
      if (g.used[o]) {
        ops.push({ op: 'setVoxel', section: V.section, x: x, y: y, z: z, colour: g.colours[o], normal: g.normals[o] });
      } else {
        ops.push({ op: 'clearVoxel', section: V.section, x: x, y: y, z: z });
      }
    }
    if (!ops.length) {
      previewBuf.length = 0;
      return;
    }
    // 记录撤销数据（previewBuf 里保存的是「操作前」的原值）
    const undoEntries = [];
    for (let k = 0; k < previewBuf.length; k++) {
      const p = previewBuf[k];
      const changed = p.used !== g.used[p.o] || p.colour !== g.colours[p.o] || p.normal !== g.normals[p.o];
      if (!changed) continue;
      undoEntries.push({
        section: V.section,
        o: p.o,
        before: { used: p.used, colour: p.colour, normal: p.normal },
        after: { used: g.used[p.o], colour: g.colours[p.o], normal: g.normals[p.o] },
      });
    }
    previewBuf.length = 0;
    pushUndo(undoEntries);
    for (let k = 0; k < ops.length; k++) editQueue.push(ops[k]);
    V.dirty = true;
    updateSaveState();
    renderInfo();
    schedulePreview3d(500);
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(flushEdits, 250);
  }

  function bindSliceEdit(cv, mode) {
    if (!cv) return;
    let painting = false;
    let eraseMode = false;
    let lastKey = '';
    let startIJ = null;
    let layer = 0;

    const currentLayer = function () {
      const s = currentSection();
      if (!s || !s.grid) return 0;
      const g = s.grid;
      if (mode === 'xy') return Math.max(0, Math.min(g.zSize - 1, V.layers.xy));
      if (mode === 'xz') return Math.max(0, Math.min(g.ySize - 1, V.layers.xz));
      return Math.max(0, Math.min(g.xSize - 1, V.layers.yz));
    };

    const paintAt = function (ev) {
      const hit = hitVoxel(ev, cv, mode);
      if (!hit) return;
      if (V.tool === 'brush' || V.tool === 'eraser') {
        const key = hit.x + ',' + hit.y + ',' + hit.z + ',' + V.brush.size;
        if (key === lastKey) return;
        lastKey = key;
        paintBrush(hit, mode, layer, V.tool === 'eraser' || eraseMode);
        return;
      }
      if ((V.tool === 'line' || V.tool === 'rect') && startIJ) {
        const pts =
          V.tool === 'line'
            ? linePoints(startIJ, { i: hit.i, j: hit.j })
            : rectPoints(startIJ, { i: hit.i, j: hit.j }, V.brush.filled);
        stampPreview(pts, mode, layer, eraseMode);
      }
    };

    cv.addEventListener('pointerdown', function (ev) {
      if (!V.brush.on) return;
      if (ev.button !== 0 && ev.button !== 2) return;
      const hit = hitVoxel(ev, cv, mode);
      if (!hit) return;
      painting = true;
      eraseMode = ev.button === 2 || ev.shiftKey;
      lastKey = '';
      layer = currentLayer();
      try {
        if (cv.setPointerCapture && ev.pointerId !== undefined) cv.setPointerCapture(ev.pointerId);
      } catch (e) {
        /* 合成事件 / 无效 pointerId 时忽略 */
      }
      ev.preventDefault();

      if (V.tool === 'picker') {
        const s = currentSection();
        const g = s.grid;
        const o = (hit.z * g.ySize + hit.y) * g.xSize + hit.x;
        if (g.used[o]) {
          setBrushColour(g.colours[o]);
          U.toast('已取色：索引 ' + g.colours[o], 'ok');
        } else {
          U.toast('该位置是空的，无法取色', 'warn');
        }
        painting = false;
        return;
      }
      if (V.tool === 'fill') {
        const s = currentSection();
        const g = s.grid;
        const w = mode === 'yz' ? g.ySize : g.xSize;
        const h = mode === 'xy' ? g.ySize : g.zSize;
        const pts = fillPoints(mode, hit.i, hit.j, w, h, g, layer);
        stampPreview(pts, mode, layer, false);
        commitPreview();
        painting = false;
        return;
      }
      if (V.tool === 'line' || V.tool === 'rect') {
        startIJ = { i: hit.i, j: hit.j };
        stampPreview([{ i: hit.i, j: hit.j }], mode, layer, eraseMode);
        return;
      }
      paintAt(ev);
    });

    cv.addEventListener('pointermove', function (ev) {
      if (!painting) return;
      paintAt(ev);
    });

    const endPaint = function (ev) {
      if (!painting) return;
      painting = false;
      if (V.tool === 'line' || V.tool === 'rect') {
        commitPreview();
        startIJ = null;
      }
      try {
        if (cv.releasePointerCapture && ev.pointerId !== undefined) cv.releasePointerCapture(ev.pointerId);
      } catch (e) {
        /* 忽略 */
      }
    };
    cv.addEventListener('pointerup', endPaint);
    cv.addEventListener('pointercancel', endPaint);
    // 画笔光标预览：跟踪悬停格并节流重绘
    cv.addEventListener('mousemove', function (ev) {
      const hit = hitVoxel(ev, cv, mode);
      const next = hit ? { mode: mode, i: hit.i, j: hit.j } : null;
      const same =
        (next === null && V.cursor === null) ||
        (next && V.cursor && next.mode === V.cursor.mode && next.i === V.cursor.i && next.j === V.cursor.j);
      if (same) return;
      V.cursor = next;
      scheduleSliceRepaint();
    });
    cv.addEventListener('mouseleave', function () {
      if (!V.cursor) return;
      V.cursor = null;
      scheduleSliceRepaint();
    });
    // 画笔模式下右键用于擦除，屏蔽右键菜单
    cv.addEventListener('contextmenu', function (ev) {
      if (!V.brush.on) return;
      ev.preventDefault();
    });
  }

  let repaintTimer = null;
  function scheduleSliceRepaint() {
    if (repaintTimer) return;
    repaintTimer = requestAnimationFrame(function () {
      repaintTimer = null;
      renderSlices();
    });
  }

  /** 由鼠标事件换算所在体素坐标；返回 null 表示不在有效范围 */
  function hitVoxel(ev, cv, mode) {
    const s = currentSection();
    if (!s || !s.grid) return null;
    const g = s.grid;
    let w = 0;
    let h = 0;
    if (mode === 'xy') {
      w = g.xSize;
      h = g.ySize;
    } else if (mode === 'xz') {
      w = g.xSize;
      h = g.zSize;
    } else {
      w = g.ySize;
      h = g.zSize;
    }
    if (w <= 0 || h <= 0) return null;
    const rect = cv.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const px = ((ev.clientX - rect.left) * cv.width) / rect.width;
    const py = ((ev.clientY - rect.top) * cv.height) / rect.height;
    const scale = zoomValue(w, h);
    const i = Math.floor(px / scale);
    const j = Math.floor(py / scale);
    if (i < 0 || j < 0 || i >= w || j >= h) return null;
    let x = 0;
    let y = 0;
    let z = 0;
    if (mode === 'xy') {
      x = i;
      y = j;
      z = Math.max(0, Math.min(g.zSize - 1, V.layers.xy));
    } else if (mode === 'xz') {
      x = i;
      z = h - 1 - j;
      y = Math.max(0, Math.min(g.ySize - 1, V.layers.xz));
    } else {
      y = i;
      z = h - 1 - j;
      x = Math.max(0, Math.min(g.xSize - 1, V.layers.yz));
    }
    return { x: x, y: y, z: z, i: i, j: j, w: w, h: h, section: V.section, mode: mode };
  }

  /** 把点击位置换算成网格坐标并应用编辑 */
  function sliceHit(ev, cv, mode, erase) {
    const hit = hitVoxel(ev, cv, mode);
    if (!hit) return;
    applyVoxelEdit(hit.section, hit.x, hit.y, hit.z, erase);
  }

  /** 鼠标悬停显示体素坐标与占用状态 */
  function bindCoordHint(cv, mode) {
    if (!cv) return;
    cv.addEventListener('mousemove', function (ev) {
      if (!D.coord) return;
      const hit = hitVoxel(ev, cv, mode);
      if (!hit) {
        D.coord.textContent = '—';
        return;
      }
      const s = currentSection();
      const g = s && s.grid;
      const used = g && g.used[(hit.z * g.ySize + hit.y) * g.xSize + hit.x] ? ' ●' : '';
      D.coord.textContent = '(' + hit.x + ',' + hit.y + ',' + hit.z + ')' + used;
    });
    cv.addEventListener('mouseleave', function () {
      if (D.coord) D.coord.textContent = '—';
    });
  }

  /** 拖动平移：中键拖动，或画笔关闭时左键拖动（放大后可看画布其他区域） */
  function bindPan(cv) {
    if (!cv) return;
    let panning = false;
    let sx = 0;
    let sy = 0;
    let sl = 0;
    let st = 0;
    let wrap = null;
    cv.addEventListener('pointerdown', function (ev) {
      const allow = ev.button === 1 || (ev.button === 0 && !V.brush.on);
      if (!allow) return;
      wrap = cv.parentElement;
      if (!wrap) return;
      panning = true;
      sx = ev.clientX;
      sy = ev.clientY;
      sl = wrap.scrollLeft;
      st = wrap.scrollTop;
      try {
        cv.setPointerCapture(ev.pointerId);
      } catch (e) {
        /* 忽略 */
      }
      ev.preventDefault();
    });
    cv.addEventListener('pointermove', function (ev) {
      if (!panning || !wrap) return;
      wrap.scrollLeft = sl - (ev.clientX - sx);
      wrap.scrollTop = st - (ev.clientY - sy);
    });
    const endPan = function (ev) {
      if (!panning) return;
      panning = false;
      try {
        cv.releasePointerCapture(ev.pointerId);
      } catch (e) {
        /* 忽略 */
      }
    };
    cv.addEventListener('pointerup', endPan);
    cv.addEventListener('pointercancel', endPan);
  }

  // ======================= 撤销 / 重做 =======================
  function updateUndoButtons() {
    if (D && D.undoBtn) D.undoBtn.disabled = V.undo.length === 0;
    if (D && D.redoBtn) D.redoBtn.disabled = V.redo.length === 0;
  }

  /** 记录一批变更（before/after 均保存，供撤销与重做） */
  function pushUndo(entries) {
    if (!entries || !entries.length) return;
    V.undo.push(entries);
    if (V.undo.length > 120) V.undo.shift();
    V.redo.length = 0;
    updateUndoButtons();
  }

  /** 把一批记录写回（which = before|after），并提交保存 */
  function applyEntries(entries, which) {
    const s = currentSection();
    if (!s || !s.grid) return;
    const g = s.grid;
    const ops = [];
    for (let k = 0; k < entries.length; k++) {
      const e = entries[k];
      const val = e[which];
      const used = val.used ? 1 : 0;
      g.used[e.o] = used;
      g.colours[e.o] = val.colour;
      g.normals[e.o] = val.normal;
      const x = e.o % g.xSize;
      const y = Math.floor(e.o / g.xSize) % g.ySize;
      const z = Math.floor(e.o / (g.xSize * g.ySize));
      if (used) {
        ops.push({ op: 'setVoxel', section: e.section, x: x, y: y, z: z, colour: val.colour, normal: val.normal });
      } else {
        ops.push({ op: 'clearVoxel', section: e.section, x: x, y: y, z: z });
      }
    }
    // 重算体素计数
    let cnt = 0;
    const total = g.xSize * g.ySize * g.zSize;
    for (let k = 0; k < total; k++) if (g.used[k]) cnt++;
    if (typeof s.voxels === 'number') s.voxels = cnt;

    renderSlices();
    renderInfo();
    schedulePreview3d(400);
    V.dirty = true;
    updateSaveState();
    for (let k = 0; k < ops.length; k++) editQueue.push(ops[k]);
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(flushEdits, 250);
  }

  function undoEdit() {
    if (!V.undo.length) {
      U.toast('没有可撤销的操作', 'warn');
      return;
    }
    const entries = V.undo.pop();
    applyEntries(entries, 'before');
    V.redo.push(
      entries.map(function (e) {
        return { section: e.section, o: e.o, before: e.after, after: e.before };
      })
    );
    updateUndoButtons();
    U.log(D.log, '撤销 ' + entries.length + ' 个体素变更（Ctrl+Y 重做）', 'ok');
  }

  function redoEdit() {
    if (!V.redo.length) {
      U.toast('没有可重做的操作', 'warn');
      return;
    }
    const entries = V.redo.pop();
    applyEntries(entries, 'before');
    V.undo.push(
      entries.map(function (e) {
        return { section: e.section, o: e.o, before: e.after, after: e.before };
      })
    );
    updateUndoButtons();
    U.log(D.log, '重做 ' + entries.length + ' 个体素变更', 'ok');
  }

  /** 按笔刷大小批量落笔（画笔/橡皮），一次提交多个体素 */
  function paintBrush(hit, mode, layer, erase) {
    const s = currentSection();
    if (!s || !s.grid) return;
    const g = s.grid;
    const size = Math.max(1, V.brush.size || 1);
    const half = Math.floor(size / 2);
    const ops = [];
    const undoEntries = [];
    let delta = 0;
    for (let dj = -half; dj <= half; dj++) {
      for (let di = -half; di <= half; di++) {
        const i = hit.i + di;
        const j = hit.j + dj;
        if (i < 0 || j < 0 || i >= hit.w || j >= hit.h) continue;
        const v = ijToVoxel(mode, i, j, layer, g);
        const o = (v.z * g.ySize + v.y) * g.xSize + v.x;
        const wasUsed = g.used[o] === 1;
        const before = { used: wasUsed ? 1 : 0, colour: g.colours[o], normal: g.normals[o] };
        if (erase) {
          if (!wasUsed) continue;
          g.used[o] = 0;
          delta--;
          ops.push({ op: 'clearVoxel', section: V.section, x: v.x, y: v.y, z: v.z });
        } else {
          if (wasUsed && g.colours[o] === V.brush.colour && g.normals[o] === V.brush.normal) continue;
          g.used[o] = 1;
          g.colours[o] = V.brush.colour;
          g.normals[o] = V.brush.normal;
          if (!wasUsed) delta++;
          ops.push({
            op: 'setVoxel',
            section: V.section,
            x: v.x,
            y: v.y,
            z: v.z,
            colour: V.brush.colour,
            normal: V.brush.normal,
          });
        }
        undoEntries.push({
          section: V.section,
          o: o,
          before: before,
          after: { used: g.used[o], colour: g.colours[o], normal: g.normals[o] },
        });
      }
    }
    if (!ops.length) return;
    pushUndo(undoEntries);
    if (typeof s.voxels === 'number') s.voxels = Math.max(0, s.voxels + delta);
    renderSlices();
    renderInfo();
    schedulePreview3d(500);
    V.dirty = true;
    updateSaveState();
    for (let k = 0; k < ops.length; k++) editQueue.push(ops[k]);
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(flushEdits, 250);
  }

  /** 本地应用一次体素修改 + 防抖保存 */
  function applyVoxelEdit(section, x, y, z, erase) {
    const s = V.vxl && V.vxl.sections[section];
    if (!s || !s.grid) return;
    const g = s.grid;
    const o = (z * g.ySize + y) * g.xSize + x;
    const wasUsed = g.used[o] === 1;
    if (erase) {
      g.used[o] = 0;
      if (wasUsed && typeof s.voxels === 'number') s.voxels = Math.max(0, s.voxels - 1);
    } else {
      g.colours[o] = V.brush.colour;
      g.normals[o] = V.brush.normal;
      g.used[o] = 1;
      if (!wasUsed && typeof s.voxels === 'number') s.voxels = s.voxels + 1;
    }
    renderSlices();
    renderInfo();
    schedulePreview3d(500);
    V.dirty = true;
    updateSaveState();
    editQueue.push(
      erase
        ? { op: 'clearVoxel', section: section, x: x, y: y, z: z }
        : {
            op: 'setVoxel',
            section: section,
            x: x,
            y: y,
            z: z,
            colour: V.brush.colour,
            normal: V.brush.normal,
          }
    );
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(flushEdits, 250);
  }

  /** 把排队的修改写回文件 */
  async function flushEdits() {
    if (!V.path || !editQueue.length) return;
    const ops = editQueue.splice(0, editQueue.length);
    try {
      await api.vxlEdit(V.path, ops);
      V.dirty = false;
      updateSaveState();
      U.log(D.log, '已保存 ' + ops.length + ' 个体素修改（' + U.basename(V.path) + '）', 'ok');
    } catch (e) {
      U.log(D.log, '保存失败：' + e.message, 'err');
      U.toast('保存失败：' + e.message, 'err');
    }
  }

  // ======================= 调色板选色 =======================
  /** 更新工具栏上的当前颜色小方块 */
  function updateColourPreview() {
    if (!D || !D.colourPick) return;
    try {
      const lut = api.palette.lut();
      const c = V.brush.colour * 4;
      D.colourPick.style.background = 'rgb(' + lut[c] + ',' + lut[c + 1] + ',' + lut[c + 2] + ')';
      D.colourPick.title = '当前颜色：索引 ' + V.brush.colour + '（点击从调色板选色）';
    } catch (e) {
      /* 调色板未就绪时忽略 */
    }
  }

  /** 设置画笔颜色（索引） */
  function setBrushColour(idx) {
    V.brush.colour = Math.max(0, Math.min(255, Number(idx) || 0));
    if (D.brushColour) D.brushColour.value = String(V.brush.colour);
    updateColourPreview();
  }

  /** 打开/关闭调色板色块浮层 */
  function openColourPicker() {
    if (V.colourPop) {
      V.colourPop.remove();
      V.colourPop = null;
      return;
    }
    let lut;
    try {
      lut = api.palette.lut();
    } catch (e) {
      U.toast('调色板尚未就绪', 'warn');
      return;
    }
    const pop = U.h('div', { class: 'colour-picker-pop' });
    for (let i = 0; i < 256; i++) {
      const c = i * 4;
      const cell = U.h('button', {
        class: 'colour-cell' + (i === V.brush.colour ? ' active' : ''),
        title: '索引 ' + i,
        style: 'background:rgb(' + lut[c] + ',' + lut[c + 1] + ',' + lut[c + 2] + ')',
      });
      cell.addEventListener('click', function (ev) {
        ev.stopPropagation();
        setBrushColour(i);
        pop.remove();
        V.colourPop = null;
        U.log(D.log, '画笔颜色 = 索引 ' + i, '');
      });
      pop.appendChild(cell);
    }
    document.body.appendChild(pop);
    // 定位到按钮下方
    const rect = D.colourPick.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 300)) + 'px';
    pop.style.top = (rect.bottom + 6) + 'px';
    V.colourPop = pop;
    // 点空白处关闭
    setTimeout(function () {
      const close = function (ev) {
        if (pop.contains(ev.target)) return;
        pop.remove();
        V.colourPop = null;
        document.removeEventListener('pointerdown', close, true);
      };
      document.addEventListener('pointerdown', close, true);
    }, 0);
  }

  /**
   * 一键导出游戏素材：VXL（另存）+ 自动生成同名 HVA +（可选）art.ini 段。
   * 这是推荐流程：用户只关心模型本身，HVA 由工具自动配套生成。
   */
  async function exportPackage() {
    if (!V.path) return U.toast('请先加载或新建 VXL', 'warn');
    // 先把排队中的编辑落盘，避免导出的是旧数据
    if (editQueue.length) await flushEdits();
    const base = U.basename(V.path).replace(/\.[^.]+$/, '');
    const form = await U.formDialog('导出游戏素材（VXL + HVA）', [
      { key: 'dir', label: '输出目录', value: 'out', placeholder: '相对程序根目录，例如 out 或 out/units' },
      { key: 'name', label: '文件名（不含扩展名）', value: base, placeholder: '游戏里的单位/图像 ID，例如 MYTANK' },
      { key: 'artIni', label: '同时生成 art.ini 段', value: 'yes', placeholder: 'yes / no' },
    ]);
    if (!form || !form.dir || !form.name) return;
    const dir = String(form.dir).trim().replace(/[\\/]+$/, '');
    const name = String(form.name).trim();
    const vxlOut = dir + '/' + name + '.vxl';
    const hvaOut = dir + '/' + name + '.hva';
    try {
      // 1) VXL 另存
      await api.vxlSaveAs(V.path, vxlOut);
      U.log(D.log, '① VXL  → ' + vxlOut, 'ok');
      // 2) 配套 HVA（section 名取自新 VXL，1 帧单位矩阵）
      const hvaRes = await api.hvaExport(vxlOut, hvaOut, 1);
      U.log(
        D.log,
        '② HVA  → ' + ((hvaRes && hvaRes.path) || hvaOut) + '（' +
          ((hvaRes && hvaRes.sectionNames) ? hvaRes.sectionNames.join(', ') : '?') + '）',
        'ok'
      );
      // 3) art.ini 段（可选）
      let iniPath = '';
      if (/^(yes|1|true|y)$/i.test(String(form.artIni || '').trim())) {
        const artRes = await api.unitArtIni({
          imageId: name.toUpperCase(),
          vxlPath: vxlOut,
          turret: false,
          outPath: dir + '/' + name + '-art.ini',
        });
        iniPath = (artRes && artRes.path) || '';
        U.log(D.log, '③ art  → ' + (iniPath || '(未写文件)'), 'ok');
      }
      U.log(D.log, '提示：art.ini 段里把 turret 改成有炮塔并补 TUR/BARL 模型后即可用于炮塔单位。', '');
      U.toast('已导出：' + name + '.vxl + .hva' + (iniPath ? ' + art.ini' : ''), 'ok');
      await loadFile(vxlOut);
    } catch (e) {
      U.toast('导出失败：' + e.message, 'err');
      U.log(D.log, '一键导出失败：' + e.message, 'err');
    }
  }

  /** 导出与当前 VXL 配套的 HVA（同目录同名，1 帧单位矩阵） */
  async function exportHva() {
    if (!V.path) return U.toast('请先加载或新建 VXL', 'warn');
    const base = U.basename(V.path).replace(/\.[^.]+$/, '');
    const dir = V.path.replace(/[\\/][^\\/]+$/, '');
    const outPath = dir + '/' + base + '.hva';
    try {
      const res = await api.hvaExport(V.path, outPath, 1);
      const saved = (res && res.path) || outPath;
      U.log(D.log, '已导出 HVA：' + saved, 'ok');
      U.log(
        D.log,
        '  section：' + ((res && res.sectionNames) ? res.sectionNames.join(', ') : '?') + ' · 1 帧单位矩阵',
        'ok'
      );
      U.toast('已导出 HVA：' + saved, 'ok');
    } catch (e) {
      U.toast('导出 HVA 失败：' + e.message, 'err');
    }
  }

  /** 更新保存状态标签 */
  function updateSaveState() {
    if (!D || !D.dirtyLabel) return;
    if (!V.path) {
      D.dirtyLabel.textContent = '未选择';
      D.dirtyLabel.style.color = 'var(--muted)';
    } else if (V.dirty) {
      D.dirtyLabel.textContent = '未保存';
      D.dirtyLabel.style.color = 'var(--accent2)';
    } else {
      D.dirtyLabel.textContent = '已保存';
      D.dirtyLabel.style.color = 'var(--green)';
    }
  }

  /** 显式保存：把排队中的修改立即写盘 */
  async function saveNow() {
    if (!V.path) return U.toast('请先加载或新建 VXL', 'warn');
    if (!editQueue.length) {
      U.toast('已是最新（编辑时会自动保存）', 'ok');
      return;
    }
    await flushEdits();
    U.toast('已保存：' + U.basename(V.path), 'ok');
  }

  /** 另存为：复制到新文件并切换过去 */
  async function saveAsVxl() {
    if (!V.path) return U.toast('请先加载或新建 VXL', 'warn');
    const base = U.basename(V.path).replace(/\.[^.]+$/, '');
    const form = await U.formDialog('VXL 另存为', [
      { key: 'name', label: '新文件名', value: base + '-copy.vxl', placeholder: '保存到 out/ 目录' },
    ]);
    if (!form || !form.name) return;
    let name = form.name.trim();
    if (!/\.vxl$/i.test(name)) name += '.vxl';
    try {
      const res = await api.vxlSaveAs(V.path, 'out/' + name);
      const saved = (res && res.path) || 'out/' + name;
      U.log(D.log, '已另存为：' + saved, 'ok');
      U.toast('已另存为：' + saved, 'ok');
      await loadFile(saved);
    } catch (e) {
      U.toast('另存为失败：' + e.message, 'err');
    }
  }

  // ======================= 新建 VXL =======================
  async function newVxl() {
    const form = await U.formDialog('新建 VXL 体素模型', [
      { key: 'name', label: '文件名', value: 'new-model.vxl', placeholder: '保存到 out/ 目录' },
      { key: 'w', label: 'X 尺寸', value: '32', type: 'number' },
      { key: 'h', label: 'Y 尺寸', value: '32', type: 'number' },
      { key: 'd', label: 'Z 高度', value: '16', type: 'number' },
      { key: 'section', label: '节名称', value: 'Body' },
    ]);
    if (!form) return;
    const w = Number(form.w);
    const h = Number(form.h);
    const d = Number(form.d);
    if (!(w > 0 && h > 0 && d > 0)) return U.toast('尺寸必须为正整数', 'warn');
    if (w > 255 || h > 255 || d > 255) return U.toast('VXL 单节尺寸上限 255', 'warn');
    // 智能补扩展名（用户只输入 "2324" 时自动变成 "2324.vxl"）
    let name = form.name.trim();
    if (!/\.vxl$/i.test(name)) name += '.vxl';
    const outPath = 'out/' + name;
    try {
      U.busy(D.newBtn, true, '创建中…');
      const res = await api.vxlNew(outPath, w, h, d, form.section || 'Body');
      const savedPath = (res && res.path) ? res.path : outPath;
      U.log(D.log, '已新建 VXL：' + savedPath, 'ok');
      U.toast('VXL 已创建：' + savedPath, 'ok');
      await loadFile(savedPath);
      try {
        if (V.browser) V.browser.refreshSamples();
      } catch (e) {
        /* 刷新样本失败不影响主流程 */
      }
    } catch (e) {
      U.log(D.log, '新建失败：' + e.message, 'err');
      U.toast('新建失败：' + e.message, 'err');
    } finally {
      U.busy(D.newBtn, false);
    }
  }

  // ======================= 加载 =======================
  async function loadFile(path) {
    if (!path) return;
    await flushEdits(); // 切换文件前先保存未写入的画笔修改
    setBusy(true);
    U.log(D.log, '开始解码：' + path, '');
    try {
      const buf = await api.fsBuffer(path);
      const u8 = new Uint8Array(buf);
      const t0 = performance.now();
      const vxl = Codec.decodeVxl(u8);
      V.decodeMs = Math.round(performance.now() - t0);

      V.vxl = vxl;
      V.path = path;
      if (RA2.recordRecent) RA2.recordRecent(path, 'vxl');
      V.fileSize = u8.length;
      V.section = 0;
      U.setActiveFile(path);
      if (V.browser) V.browser.setActive(path);

      if (D.pathLabel) {
        D.pathLabel.textContent = path;
        D.pathLabel.title = path;
      }
      // section 下拉
      if (D.sectionSel) {
        U.clear(D.sectionSel);
        vxl.sections.forEach(function (s, i) {
          D.sectionSel.appendChild(U.h('option', {
            value: String(i),
            text: s.name + '  (' + s.xSize + '×' + s.ySize + '×' + s.zSize + ')',
          }));
        });
        D.sectionSel.value = '0';
      }
      syncLayerSliders(true);
      renderSlices();
      renderInfo();
      schedulePreview3d(200);
      V.dirty = false;
      updateSaveState();
      U.log(D.log,
        '解码完成：' + vxl.sections.length + ' 节 · tailer=' + vxl.tailerVariant +
        ' · ' + U.fmtBytes(V.fileSize) + ' · 本地解码 ' + V.decodeMs + 'ms', 'ok');
      verifyWithBackend(path, vxl).catch(function () { /* 忽略 */ });
    } catch (e) {
      showError(e, path);
    } finally {
      setBusy(false);
    }
  }

  async function verifyWithBackend(path, vxl) {
    try {
      const info = await api.vxlInfo(path);
      const ok = Array.isArray(info.sections) && info.sections.length === vxl.sections.length;
      U.log(D.log, ok
        ? '后端 /api/vxl/info 校验一致（' + info.sections.length + ' 节, 变体 ' + info.variant + '）'
        : '⚠ 后端校验不一致：后端 ' + ((info.sections || []).length) + ' 节，本地 ' + vxl.sections.length + ' 节',
        ok ? 'ok' : 'warn');
    } catch (e) {
      U.log(D.log, '后端 /api/vxl/info 校验失败：' + e.message, 'warn');
    }
  }

  function showError(e, path) {
    const msg = (e && e.message) || String(e);
    U.log(D.log, '加载失败' + (path ? '（' + path + '）' : '') + '：' + msg, 'err');
    U.toast('VXL 加载失败：' + msg, 'err');
    renderInfo('错误：' + msg);
    if (D.dirHint) D.dirHint.textContent = '加载失败：' + msg;
  }

  function setBusy(on) {
    if (D.render8) D.render8.disabled = on;
    if (D.pathLabel && on && !V.path) D.pathLabel.textContent = '解码中…';
  }

  function currentSection() {
    if (!V.vxl || !V.vxl.sections.length) return null;
    return V.vxl.sections[Math.min(V.section, V.vxl.sections.length - 1)] || null;
  }

  /** 根据当前 section 尺寸同步三个层滑块 */
  function syncLayerSliders(reset) {
    const s = currentSection();
    if (!s) return;
    const set = function (slider, label, maxEl, max) {
      if (!slider) return;
      slider.min = '0';
      slider.max = String(Math.max(0, max));
      if (reset) slider.value = String(Math.floor(max / 2));
      if (label) label.textContent = slider.value;
      if (maxEl) maxEl.textContent = String(max);
    };
    set(D.z, D.zLabel, D.zMax, s.zSize - 1);
    set(D.y, D.yLabel, D.yMax, s.ySize - 1);
    set(D.x, D.xLabel, D.xMax, s.xSize - 1);
    V.layers.xy = Number(D.z ? D.z.value : 0) || 0;
    V.layers.xz = Number(D.y ? D.y.value : 0) || 0;
    V.layers.yz = Number(D.x ? D.x.value : 0) || 0;
  }

  // ======================= 切片渲染 =======================
  function renderSlices() {
    const s = currentSection();
    const lut = api.palette.lut();
    updateZoomLabel();
    if (!s) {
      clearCanvas(D.xy);
      clearCanvas(D.xz);
      clearCanvas(D.yz);
      return;
    }
    drawSlice(D.xy, s, 'xy', V.layers.xy, lut);
    drawSlice(D.xz, s, 'xz', V.layers.xz, lut);
    drawSlice(D.yz, s, 'yz', V.layers.yz, lut);
  }

  function clearCanvas(cv) {
    if (!cv) return;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#0b0f14';
    ctx.fillRect(0, 0, cv.width, cv.height);
  }

  /**
   * 绘制切片：
   *   xy = 俯视（固定 z），横 x 纵 y
   *   xz = 侧视（固定 y），横 x 纵 z（z 向上）
   *   yz = 正视（固定 x），横 y 纵 z（z 向上）
   */
  function drawSlice(cv, section, mode, layer, lut) {
    if (!cv) return;
    const g = section.grid;
    const xSize = g.xSize;
    const ySize = g.ySize;
    const zSize = g.zSize;
    let w = 0;
    let h = 0;
    if (mode === 'xy') { w = xSize; h = ySize; }
    else if (mode === 'xz') { w = xSize; h = zSize; }
    else { w = ySize; h = zSize; }
    if (w <= 0 || h <= 0) { clearCanvas(cv); return; }

    const img = new ImageData(w, h);
    const data = img.data;
    const z = Math.max(0, Math.min(zSize - 1, V.layers.xy));
    const y = Math.max(0, Math.min(ySize - 1, V.layers.xz));
    const x = Math.max(0, Math.min(xSize - 1, V.layers.yz));

    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        let xi = 0;
        let yi = 0;
        let zi = 0;
        if (mode === 'xy') { xi = i; yi = j; zi = z; }
        else if (mode === 'xz') { xi = i; yi = y; zi = h - 1 - j; }
        else { xi = x; yi = i; zi = h - 1 - j; }
        const o = (zi * ySize + yi) * xSize + xi;
        const di = (j * w + i) * 4;
        if (!g.used[o]) {
          data[di] = 18; data[di + 1] = 22; data[di + 2] = 28; data[di + 3] = 255;
          continue;
        }
        const c = g.colours[o] * 4;
        data[di] = lut[c];
        data[di + 1] = lut[c + 1];
        data[di + 2] = lut[c + 2];
        data[di + 3] = 255;
      }
    }

    const scale = zoomValue(w, h);
    cv.width = w * scale;
    cv.height = h * scale;
    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    tmp.getContext('2d').putImageData(img, 0, 0);
    const ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(tmp, 0, 0, cv.width, cv.height);
    // 放大到 8x 以上时叠加半透明网格，帮助定位单个体素
    if (scale >= 8) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 1; i < w; i++) {
        ctx.moveTo(i * scale + 0.5, 0);
        ctx.lineTo(i * scale + 0.5, cv.height);
      }
      for (let j = 1; j < h; j++) {
        ctx.moveTo(0, j * scale + 0.5);
        ctx.lineTo(cv.width, j * scale + 0.5);
      }
      ctx.stroke();
    }
    // 画笔光标预览（当前悬停格 + 笔刷覆盖范围）
    if (V.cursor && V.cursor.mode === mode && V.brush.on) {
      const size = Math.max(1, V.brush.size || 1);
      const half = Math.floor(size / 2);
      const i0 = Math.max(0, V.cursor.i - half);
      const j0 = Math.max(0, V.cursor.j - half);
      const i1 = Math.min(w - 1, V.cursor.i + half);
      const j1 = Math.min(h - 1, V.cursor.j + half);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.lineWidth = 2;
      ctx.strokeRect(i0 * scale + 1, j0 * scale + 1, (i1 - i0 + 1) * scale - 2, (j1 - j0 + 1) * scale - 2);
    }
  }

  // ======================= 信息 =======================
  function renderInfo(errMsg) {
    if (!D.info) return;
    const tbody = U.clear(D.info);
    const rows = [];
    if (errMsg) {
      rows.push(['错误', errMsg]);
    } else if (!V.vxl) {
      rows.push(['状态', '未加载']);
      rows.push(['提示', '从左侧选择 .vxl 文件']);
    } else {
      const s = currentSection();
      rows.push(['文件', U.basename(V.path)]);
      rows.push(['文件大小', U.fmtBytes(V.fileSize)]);
      rows.push(['节数', String(V.vxl.sections.length)]);
      rows.push(['tailer', V.vxl.tailerVariant]);
      rows.push(['调色板重映射', V.vxl.startPaletteRemap + ' – ' + V.vxl.endPaletteRemap]);
      rows.push(['解码耗时', V.decodeMs + ' ms']);
      if (s) {
        rows.push(['当前节', s.name]);
        rows.push(['尺寸 X×Y×Z', s.xSize + ' × ' + s.ySize + ' × ' + s.zSize]);
        rows.push(['体素数', String(s.voxels)]);
        rows.push(['包围盒 min', fmtVec(s.minBounds)]);
        rows.push(['包围盒 max', fmtVec(s.maxBounds)]);
        const fs = s.minBounds && s.maxBounds
          ? [s.maxBounds[0] - s.minBounds[0], s.maxBounds[1] - s.minBounds[1], s.maxBounds[2] - s.minBounds[2]]
          : null;
        if (fs) rows.push(['包围盒尺寸', fmtVec(fs)]);
      }
    }
    for (const r of rows) {
      tbody.appendChild(U.h('tr', null, [
        U.h('td', { class: 'k', text: r[0] }),
        U.h('td', { class: 'v', text: r[1] }),
      ]));
    }
  }

  function fmtVec(v) {
    if (!v || !v.length) return '—';
    return v.map(function (x) { return Number(x).toFixed(2); }).join(', ');
  }

  // ======================= 8 方向预览 =======================
  const DIRS = [
    { key: 'S', label: '正面 S' },
    { key: 'SW', label: '西南 SW' },
    { key: 'W', label: '西 W' },
    { key: 'NW', label: '西北 NW' },
    { key: 'N', label: '背面 N' },
    { key: 'NE', label: '东北 NE' },
    { key: 'E', label: '东 E' },
    { key: 'SE', label: '东南 SE' },
  ];

  function renderDirPlaceholders() {
    if (!D.dirs) return;
    U.clear(D.dirs);
    for (const d of DIRS) {
      D.dirs.appendChild(U.h('div', { class: 'dir-cell' }, [
        U.h('div', { class: 'dl', text: d.label }),
        U.h('div', { class: 'miss', text: '未渲染' }),
      ]));
    }
  }

  async function renderEightDirs() {
    if (!V.path) {
      U.toast('请先选择一个 .vxl 模型', 'warn');
      return;
    }
    if (V.renderBusy) return;
    V.renderBusy = true;
    U.busy(D.render8, true, '渲染中…');
    if (D.dirHint) D.dirHint.textContent = '正在请求后端 /api/vxl/render-8 …';
    try {
      const res = await api.tryPost('/api/vxl/render-8', {
        path: V.path,
        frame: 0,
        scale: 2,
      }, { timeoutMs: 120000 });
      if (!res.ok) {
        if (api.isMissing(res.err)) {
          U.log(D.log, '/api/vxl/render-8 未接入（后端 render-engine 尚未实现）', 'warn');
          if (D.dirHint) {
            D.dirHint.innerHTML = '后端渲染接口 <span class="mono">/api/vxl/render-8</span> 尚未接入（render-engine 队友实现中）。<br />' +
              '你仍可用左侧三个切片视图检查体素结构。';
          }
        } else {
          U.log(D.log, '渲染失败：' + res.error, 'err');
          if (D.dirHint) D.dirHint.textContent = '渲染失败：' + res.error;
        }
        return;
      }
      const frames = (res.data && res.data.frames) || [];
      if (!frames.length) {
        U.log(D.log, '后端返回了空 frames 数组', 'warn');
        return;
      }
      U.clear(D.dirs);
      frames.forEach(function (f, i) {
        const src = String(f.png || '');
        const dataUrl = src.indexOf('data:') === 0 ? src : 'data:image/png;base64,' + src;
        D.dirs.appendChild(U.h('div', { class: 'dir-cell' }, [
          U.h('div', { class: 'dl', text: (f.name || (DIRS[i] && DIRS[i].label) || ('方向 ' + i)) }),
          U.h('img', { src: dataUrl, alt: f.name || ('方向 ' + i) }),
        ]));
      });
      if (D.dirHint) D.dirHint.textContent = '已从后端渲染 ' + frames.length + ' 个方向。';
      U.log(D.log, '后端渲染成功：' + frames.length + ' 个方向', 'ok');
    } catch (e) {
      U.log(D.log, '渲染异常：' + e.message, 'err');
    } finally {
      V.renderBusy = false;
      U.busy(D.render8, false);
    }
  }

  RA2.modules = RA2.modules || {};
  // ======================= 快捷键派发 =======================
  function vxlActive() {
    const v = document.getElementById('view-vxl');
    return v && v.classList.contains('active');
  }
  if (RA2.shortcuts) {
    RA2.shortcuts.on('edit.undo', function () { if (!vxlActive()) return false; undoEdit(); return true; });
    RA2.shortcuts.on('edit.redo', function () { if (!vxlActive()) return false; redoEdit(); return true; });
    RA2.shortcuts.on('edit.save', function () { if (!vxlActive()) return false; saveNow(); return true; });
    RA2.shortcuts.on('edit.saveAs', function () { if (!vxlActive()) return false; saveAsVxl(); return true; });
    RA2.shortcuts.on('view.zoomIn', function () { if (!vxlActive()) return false; stepZoom(1); return true; });
    RA2.shortcuts.on('view.zoomOut', function () { if (!vxlActive()) return false; stepZoom(-1); return true; });
    RA2.shortcuts.on('tool.brush', function () { if (!vxlActive()) return false; const b = document.getElementById('vxl-brush'); if (b) { b.click(); return true; } return false; });
  }

  // ---------------- 转盘预览（8 方位 × 8 俯仰） ----------------
  const TT_DIRS = ['S', 'SW', 'W', 'NW', 'N', 'NE', 'E', 'SE'];
  const TT_PITCHES = [-45, -32, -19, -6, 6, 19, 32, 45];
  let ttBusy = false;

  async function renderTurntable() {
    if (ttBusy) return;
    const btn = U.el('vxl-tt-run');
    const status = U.el('vxl-tt-status');
    const cv = U.el('vxl-turntable');
    if (!V.path) { U.toast('先选择 VXL 文件', 'err'); return; }
    if (!cv) return;

    ttBusy = true;
    U.busy(btn, true, '渲染中…');
    const ctx = cv.getContext('2d');
    const CELL_W = Math.floor(cv.width / 8);
    const CELL_H = Math.floor(cv.height / 8);
    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.imageSmoothingEnabled = false;

    let done = 0;
    const total = 64;
    const shadow = U.el('vxl-tt-shadow') && U.el('vxl-tt-shadow').checked;
    V.ttCells = [];

    for (let pi = 0; pi < TT_PITCHES.length; pi++) {
      for (let d = 0; d < 8; d++) {
        if (status) status.textContent = (++done) + '/' + total;
        try {
          const blob = await api.postBlob('/api/vxl/render', {
            path: V.path,
            direction: d,
            pitch: TT_PITCHES[pi],
            scale: 1,
            palettePath: RA2.state.palettePath || undefined,
            houseColor: V.houseColor,
            customRgb: V.customRgb,
            shade: !shadow,
          }, { timeoutMs: 30000 });
          const url = URL.createObjectURL(blob);
          const img = await new Promise((res, rej) => {
            const im = new Image();
            im.onload = () => res(im);
            im.onerror = rej;
            im.src = url;
          });
          // 居中画进格子
          const x = d * CELL_W;
          const y = pi * CELL_H;
          const s = Math.min((CELL_W - 4) / img.width, (CELL_H - 4) / img.height, 1);
          const w = Math.max(1, Math.round(img.width * s));
          const h2 = Math.max(1, Math.round(img.height * s));
          ctx.drawImage(img, x + (CELL_W - w) / 2, y + (CELL_H - h2) / 2, w, h2);
          URL.revokeObjectURL(url);
          V.ttCells.push({ pi, d, x, y, w: CELL_W, h: CELL_H, pitch: TT_PITCHES[pi], dir: TT_DIRS[d] });
        } catch (e) {
          const x = d * CELL_W, y = pi * CELL_H;
          ctx.fillStyle = '#3a2020';
          ctx.fillRect(x + 1, y + 1, CELL_W - 2, CELL_H - 2);
        }
      }
      // 每行画完刷一次，方便看进度
      ctx.strokeStyle = '#333';
      ctx.lineWidth = 1;
      for (let k = 0; k <= pi + 1; k++) {
        ctx.beginPath();
        ctx.moveTo(0, k * CELL_H);
        ctx.lineTo(cv.width, k * CELL_H);
        ctx.stroke();
      }
    }

    // 网格线
    ctx.strokeStyle = '#333';
    ctx.lineWidth = 1;
    for (let k = 0; k <= 8; k++) {
      ctx.beginPath();
      ctx.moveTo(0, k * CELL_H);
      ctx.lineTo(cv.width, k * CELL_H);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(k * CELL_W, 0);
      ctx.lineTo(k * CELL_W, cv.height);
      ctx.stroke();
    }

    if (status) status.textContent = shadow ? '完成（影子）' : '完成';
    U.busy(btn, false);
    U.log(D.log, '转盘渲染完成：8 方位 × 8 俯仰 = 64 帧', 'ok');
    ttBusy = false;

    // 悬停提示 + 点击放大
    cv.onmousemove = function (ev) {
      const r = cv.getBoundingClientRect();
      const cx = Math.floor(((ev.clientX - r.left) / r.width) * cv.width / CELL_W);
      const cy = Math.floor(((ev.clientY - r.top) / r.height) * cv.height / CELL_H);
      const cell = (V.ttCells || []).find((c) => c.pi === cy && c.d === cx);
      cv.title = cell ? ('方位 ' + cell.dir + ' · 俯仰 ' + cell.pitch + '°') : '';
    };
    cv.onclick = function () {
      const m = cv.title.match(/方位 (\w+) · 俯仰 (-?\d+)/);
      if (!m) return;
      const dirIdx = TT_DIRS.indexOf(m[1]);
      if (dirIdx < 0) return;
      V.preview3d.dir = dirIdx;
      if (typeof render3d === 'function') render3d();
    };
  }

  RA2.modules.vxl = {
    init: init,
    loadFile: loadFile,
    state: V,
  };
})(window.RA2 = window.RA2 || {});