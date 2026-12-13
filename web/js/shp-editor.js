/* =========================================================================
   shp-editor.js — SHP 动画编辑器
   功能：样本/目录浏览加载 · 帧画面（带透明棋盘）· 缩放 1x/2x/4x/8x
        帧缩略图条 · 播放/暂停/循环/速度 · 帧信息 · 调色板切换
        像素绘制（画笔/橡皮/填充/吸管）· 撤销 · 保存帧
        帧操作（复制/删除/上移/下移/反转）· 导出全部帧 PNG · 新建 SHP
   渲染用本地解码（与后端同一算法，避免 30 次 POST），保存走 /api/shp/save-frame。
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;
  const Codec = RA2.Codec;

  const S = {
    inited: false,
    path: '',
    shp: null,
    fileSize: 0,
    frIndex: 0,
    scale: 2,
    manualScale: false,
    playing: false,
    shadowPreview: false,   // 影子预览：空帧复用 index-N 的像素并灰度化（对齐 SHP Builder）
    houseColor: 'none',     // 所属色：把索引 16~31 替换成指定玩家色（仅显示）
    customRgb: [255, 30, 30], // 「自定义 RGB」时用的颜色
    fps: 8,
    loop: true,
    tool: 'pencil',
    colorIndex: 15,
    dirty: false,
    undoStack: [],
    loadToken: 0,
    rafId: 0,
    lastTick: 0,
    compareUrl: '',
    browser: null,
    painting: false,
    lastPixel: null,
  };

  let D = null; // DOM 引用

  // ======================= 初始化 =======================


  /** 扩大画布：输入 宽x高（可带锚点） */
  async function expandCanvas() {
    const s = RA2.modules.shp.state;
    if (!s.shp) return U.toast('先加载一个 SHP', 'warn');
    const cur = s.shp.width + 'x' + s.shp.height;
    const input = await U.prompt('新画布尺寸（宽x高，如 100x100）', cur);
    if (!input) return;
    const m = String(input).trim().match(/^\s*(\d+)\s*[x×,\s]\s*(\d+)\s*$/i);
    if (!m) return U.toast('格式应为 宽x高，例如 100x100', 'warn');
    const w = Number(m[1]);
    const h2 = Number(m[2]);
    if (!(w > 0 && h2 > 0)) return U.toast('宽高必须是正整数', 'warn');
    const anchor = (await U.prompt('锚点（center / topLeft / bottomCenter）', 'center')) || 'center';
    const path = s.path;
    if (!path) return U.toast('当前 SHP 没有文件路径，请先保存', 'warn');
    try {
      const r = await api.postJson('/api/shp/expand', {
        path, width: w, height: h2, anchor,
      });
      if (!r.ok) throw new Error(r.error || '扩大失败');
      U.log(D.log, '扩大画布：' + r.from.width + '×' + r.from.height + ' → ' + r.to.width + '×' + r.to.height + '（' + r.anchor + '）→ ' + r.outPath, 'ok');
      U.toast('已另存为 ' + r.outPath.split(/[\\/]/).pop(), 'ok');
      await loadShp(r.outPath);
    } catch (e) {
      U.toast('扩大画布失败：' + e.message, 'error');
    }
  }

  function init() {
    if (S.inited) return;
    S.inited = true;

    D = {
      browserHost: U.el('shp-browser'),
      zoom: U.el('shp-zoom'),
      play: U.el('shp-play'),
    shadowPreview: U.el('shp-shadow-preview'),
    houseColor: U.el('shp-house-color'),
      fps: U.el('shp-fps'),
      fpsVal: U.el('shp-fps-val'),
      loop: U.el('shp-loop'),
      tools: U.el('shp-tools'),
      colorChip: U.el('shp-color-chip'),
      colorIdx: U.el('shp-color-idx'),
      undo: U.el('shp-undo'),
      save: U.el('shp-save'),
      saveFrame: U.el('shp-save-frame'),
      saveAs: U.el('shp-save-as'),
      makeAlpha: U.el('shp-make-alpha'),
      compose8dir: U.el('shp-compose-8dir'),
      compare: U.el('shp-compare'),
      expand: U.el('shp-expand'),
      canvasWrap: U.el('shp-canvas-wrap'),
      canvas: U.el('shp-canvas'),
      empty: U.el('shp-empty'),
      compareBox: U.el('shp-compare-box'),
      compareClose: U.el('shp-compare-close'),
      compareCanvas: U.el('shp-compare-canvas'),
      compareNote: U.el('shp-compare-note'),
      frameLabel: U.el('shp-frame-label'),
      frameRange: U.el('shp-frame-range'),
      sizeLabel: U.el('shp-size-label'),
      thumbs: U.el('shp-thumbs'),
      status: U.el('shp-status'),
      info: U.el('shp-frame-info'),
      palSelect: U.el('shp-pal-select'),
      palStrip: U.el('shp-pal-strip'),
      frameOps: U.qsa('#view-shp [data-frame-op]'),
      newBtn: U.el('shp-new'),
      exportBtn: U.el('shp-export'),
      importBtn: U.el('shp-import'),
      exportDir: U.el('shp-export-dir'),
      log: U.el('shp-log'),
    };

    if (D.expand) D.expand.addEventListener('click', expandCanvas);

    // 文件浏览器
    if (D.browserHost) {
      S.browser = RA2.FileBrowser.create(D.browserHost, {
        kinds: ['shp'],
        onPick: function (p) { loadFile(p).catch(function (e) { showError(e); }); },
      });
    }

    bindToolbar();

    // 拖拽导入：把 .shp 拖到 SHP 面板上直接打开
    if (RA2.enableDrop) {
      RA2.enableDrop(U.el('view-shp') || document, {
        exts: ['.shp'],
        onFile: function (p) { loadFile(p).catch(function (e) { showError(e); }); },
        onReject: function (m) { U.toast(m, 'warn'); },
      });
    }
    bindCanvas();
    bindFrameOps();
    bindPalette();
    bindKeys();

    // 调色板初始化
    initPalette().catch(function (e) {
      U.log(D.log, '调色板初始化失败：' + e.message, 'err');
      renderStatus('调色板加载失败，画面将使用全黑兜底');
    });

    // 若 URL 带 ?file= 则自动加载（方便从总览/外链直接打开）
    const q = new URLSearchParams(location.search).get('file');
    if (q) {
      loadFile(q).catch(function (e) { showError(e); });
    } else {
      renderFrameInfo();
      setStatus('就绪 · 请从左侧选择 .shp 文件');
    }
  }

  // ======================= 工具栏 =======================
  function bindToolbar() {
    if (D.zoom) {
      D.zoom.addEventListener('click', function (e) {
        const b = e.target.closest('button[data-scale]');
        if (!b) return;
        U.qsa('button', D.zoom).forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        S.scale = Number(b.dataset.scale) || 1;
        S.manualScale = true;
        redraw();
        renderFrameLabel();
      });
    }
    // 所属色下拉
  const houseSel = U.el('shp-house-color');
  if (houseSel && RA2.Codec && RA2.Codec.HOUSE_COLORS) {
    for (const c of RA2.Codec.HOUSE_COLORS) {
      houseSel.appendChild(U.h('option', { value: c.key, text: c.label }));
    }
    houseSel.value = S.houseColor;
    houseSel.addEventListener('change', async function () {
      S.houseColor = houseSel.value || 'none';
      if (S.houseColor === 'custom') {
        // 弹小对话框输 RGB（0-255）
        const cur = S.customRgb || [255, 30, 30];
        const form = await U.formDialog('自定义所属色', [
          { key: 'rgb', label: 'RGB（逗号分隔，0-255）', value: cur.join(',') },
        ]);
        if (form && form.rgb) {
          const parts = String(form.rgb).split(',').map(function (x) { return parseInt(String(x).trim(), 10); });
          if (parts.length === 3 && parts.every(function (v) { return v >= 0 && v <= 255; })) {
            S.customRgb = parts;
          } else {
            U.toast('RGB 格式不对，应为 3 个 0-255 的数字', 'err');
            S.houseColor = 'none';
            houseSel.value = 'none';
          }
        } else {
          S.houseColor = 'none';
          houseSel.value = 'none';
        }
      }
      redraw();
      renderThumbs();
    });
  }

  const shadowCb = U.el('shp-shadow-preview');
  if (shadowCb) {
    shadowCb.checked = S.shadowPreview;
    shadowCb.addEventListener('change', function () {
      S.shadowPreview = !!shadowCb.checked;
      redraw();
      renderThumbs();
    });
  }
  if (D.play) D.play.addEventListener('click', togglePlay);
    if (D.fps) {
      D.fps.addEventListener('input', function () {
        S.fps = Math.max(1, Number(D.fps.value) || 8);
        if (D.fpsVal) D.fpsVal.textContent = S.fps + ' fps';
      });
    }
    if (D.loop) D.loop.addEventListener('change', function () { S.loop = !!D.loop.checked; });
    if (D.tools) {
      D.tools.addEventListener('click', function (e) {
        const b = e.target.closest('button[data-tool]');
        if (!b) return;
        U.qsa('button', D.tools).forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        S.tool = b.dataset.tool;
        if (D.canvas) D.canvas.style.cursor = S.tool === 'picker' ? 'copy' : 'crosshair';
      });
    }
    if (D.undo) D.undo.addEventListener('click', undo);
    if (D.save) D.save.addEventListener('click', saveWhole);
    if (D.saveFrame) D.saveFrame.addEventListener('click', saveFrame);
    if (D.saveAs) D.saveAs.addEventListener('click', saveAs);
    if (D.makeAlpha) D.makeAlpha.addEventListener('click', makeAlpha);
    if (D.compose8dir) D.compose8dir.addEventListener('click', compose8dir);
    if (D.compare) D.compare.addEventListener('click', showBackendCompare);
    if (D.compareClose) {
      D.compareClose.addEventListener('click', function () {
        D.compareBox.classList.add('hidden');
        if (S.compareUrl) { URL.revokeObjectURL(S.compareUrl); S.compareUrl = ''; }
      });
    }
    if (D.exportBtn) D.exportBtn.addEventListener('click', exportPng);
    if (D.importBtn) D.importBtn.addEventListener('click', importPngFrames);
    if (D.newBtn) D.newBtn.addEventListener('click', newShp);
    if (D.frameRange) {
      D.frameRange.addEventListener('input', function () {
        if (!S.shp) return;
        S.frIndex = Math.max(0, Math.min(S.shp.frames.length - 1, Number(D.frameRange.value) || 0));
        redraw();
        renderFrameLabel();
      });
    }
  }

  function bindFrameOps() {
    for (const btn of D.frameOps || []) {
      btn.addEventListener('click', function () {
        frameOp(btn.dataset.frameOp).catch(function (e) {
          U.log(D.log, '帧操作失败：' + e.message, 'err');
          U.toast('帧操作失败：' + e.message, 'err');
        });
      });
    }
  }

  // ======================= 调色板 =======================
  async function initPalette() {
    await api.palette.ensureBuiltin();
    api.palette.fillSelect(D.palSelect);
    // 「↻ 重新载入调色板」：新建的 .pal 不用重启就能出现
    api.palette.refreshButton(D.palSelect, function () {
      return api.palette.fillSelect(D.palSelect);
    });
    if (!RA2.state.palette) {
      const p = api.palette.pickDefault();
      if (p) {
        try { await api.palette.load(p); } catch (e) { U.log(D.log, '载入调色板失败：' + e.message, 'err'); }
      }
    }
    if (D.palSelect) D.palSelect.value = RA2.state.palettePath || D.palSelect.value;
    S.colorIndex = typeof RA2.state.brushIndex === 'number' ? RA2.state.brushIndex : S.colorIndex;
    renderPalStrip();
    redraw();
  }

  function bindPalette() {
    if (D.palSelect) {
      D.palSelect.addEventListener('change', async function () {
        const p = D.palSelect.value;
        if (!p) return;
        try {
          await api.palette.load(p);
          renderPalStrip();
          redraw();
          U.log(D.log, '已切换调色板：' + U.basename(p), 'ok');
        } catch (e) {
          U.toast('载入调色板失败：' + e.message, 'err');
        }
      });
    }
    if (D.palStrip) {
      D.palStrip.addEventListener('click', function (e) {
        const c = e.target.closest('.pc');
        if (!c) return;
        selectColor(Number(c.dataset.idx));
      });
    }
    RA2.bus.on('palette', U.debounce(function () {
      // 其他面板改了调色板颜色 → 重绘（高频拖动时合并）
      if (D && D.palSelect) D.palSelect.value = RA2.state.palettePath || D.palSelect.value;
      if (D) { renderPalStrip(); redraw(); }
    }, 80));
    RA2.bus.on('brush', function (idx) {
      S.colorIndex = Math.max(0, Math.min(255, idx | 0));
      updateColorChip();
      if (D.palStrip) {
        U.qsa('.pc', D.palStrip).forEach(function (c) {
          c.classList.toggle('sel', Number(c.dataset.idx) === S.colorIndex);
        });
      }
    });
  }

  function renderPalStrip() {
    if (!D.palStrip) return;
    const rgb6 = api.palette.rgb6();
    U.clear(D.palStrip);
    for (let i = 0; i < 256; i++) {
      const c = rgb6[i] || [0, 0, 0];
      const cell = U.h('div', {
        class: 'pc' + (i === S.colorIndex ? ' sel' : ''),
        title: '#' + i + ' ' + Codec.rgb6ToHex(c),
      });
      cell.dataset.idx = String(i);
      cell.style.background = Codec.rgb6ToCss(c);
      D.palStrip.appendChild(cell);
    }
    updateColorChip();
  }

  function selectColor(idx) {
    S.colorIndex = Math.max(0, Math.min(255, idx | 0));
    if (D.palStrip) {
      U.qsa('.pc', D.palStrip).forEach(function (c) {
        c.classList.toggle('sel', Number(c.dataset.idx) === S.colorIndex);
      });
    }
    updateColorChip();
    RA2.state.brushIndex = S.colorIndex;
  }

  function updateColorChip() {
    const c = api.palette.rgb6()[S.colorIndex] || [0, 0, 0];
    if (D.colorChip) D.colorChip.style.background = Codec.rgb6ToCss(c);
    if (D.colorIdx) D.colorIdx.textContent = '#' + S.colorIndex;
  }

  // ======================= 加载文件 =======================
  async function loadFile(path) {
    if (!path) return;
    const token = ++S.loadToken;
    setStatus('加载中：' + path);
    if (D.save) D.save.disabled = true;
    if (D.undo) D.undo.disabled = true;
    try {
      const buf = await api.fsBuffer(path);
      if (token !== S.loadToken) return;
      const u8 = new Uint8Array(buf);
      const shp = Codec.decodeShp(u8);
      S.shp = shp;
      S.path = path;
      if (RA2.recordRecent) RA2.recordRecent(path, 'shp');
      S.fileSize = u8.length;
      S.frIndex = 0;
      S.dirty = false;
      S.undoStack = [];
      U.setActiveFile(path);
      if (S.browser) S.browser.setActive(path);

      // 帧范围
      if (D.frameRange) {
        D.frameRange.min = '0';
        D.frameRange.max = String(Math.max(0, shp.frames.length - 1));
        D.frameRange.value = '0';
        D.frameRange.disabled = shp.frames.length <= 1;
      }
      if (D.empty) D.empty.classList.add('hidden');
      if (D.save) D.save.disabled = false;

      // 自动选择合适的缩放（让画面尽量充满画布区）
      S.manualScale = false;
      applyAutoScale();
      renderAll();
      stopPlay();
      setStatus(
        '已加载 ' + U.basename(path) + ' · ' + shp.width + '×' + shp.height +
        ' · ' + shp.frames.length + ' 帧 · ' + U.fmtBytes(S.fileSize)
      );
      U.log(D.log, '加载成功：' + path, 'ok');

      // 后台与后端 /api/shp/info 核对（不阻塞 UI）
      verifyWithBackend(path, shp).catch(function () { /* 忽略 */ });
    } catch (e) {
      if (token !== S.loadToken) return;
      showError(e, path);
    }
  }

  async function verifyWithBackend(path, shp) {
    try {
      const info = await api.shpInfo(path);
      const okShape = info.width === shp.width && info.height === shp.height &&
        info.frameCount === shp.frames.length;
      if (okShape) {
        U.log(D.log, '后端 /api/shp/info 校验一致（' + info.width + '×' + info.height + ', ' + info.frameCount + ' 帧）', 'ok');
      } else {
        U.log(D.log, '⚠ 后端校验不一致：后端 ' + info.width + '×' + info.height + ' / ' + info.frameCount +
          ' 帧，本地 ' + shp.width + '×' + shp.height + ' / ' + shp.frames.length + ' 帧', 'warn');
      }
    } catch (e) {
      U.log(D.log, '后端 /api/shp/info 校验失败：' + e.message, 'warn');
    }
  }

  function showError(e, path) {
    const msg = (e && e.message) || String(e);
    RA2.state.lastError = msg;
    setStatus('加载失败：' + msg, true);
    U.log(D.log, '加载失败' + (path ? '（' + path + '）' : '') + '：' + msg, 'err');
    U.toast('SHP 加载失败：' + msg, 'err');
    if (D.empty && !S.shp) {
      D.empty.classList.remove('hidden');
      D.empty.textContent = '加载失败：' + msg;
    }
  }

  // ======================= 渲染 =======================
  function currentFrame() {
    if (!S.shp || !S.shp.frames.length) return null;
    return S.shp.frames[Math.min(S.frIndex, S.shp.frames.length - 1)] || null;
  }

  /** 把「所属色」套到任意 LUT 上（缩略图/主画布共用） */
  function uiLut(base) {
    if (!RA2.Codec || !RA2.Codec.houseLut) return base;
    return RA2.Codec.houseLut(base, S.houseColor, S.customRgb);
  }

  /**
   * 影子预览用的"真实帧"。
   *
   * 有些 SHP（例如 yurix.shp）文件头写 576 帧，但后半段帧头全是 0（只有 comp=3），
   * 数据区也只装了前一半 —— SHP Builder 会把后半段当成"影子帧"，
   * 复用 index-N 的像素并染灰显示。这里照做，但默认关闭、并在 UI 上标注"推断"。
   */
  function shadowSourceFrame(idx) {
    const frames = S.shp && S.shp.frames;
    if (!frames || !frames.length) return null;
    const n = frames.length;
    // 找"有效帧数"：第一个空帧之前的数量
    let real = n;
    for (let i = 0; i < n; i++) {
      if (frames[i].empty || !frames[i].w || !frames[i].h) { real = i; break; }
    }
    if (real <= 0 || real >= n) return null;
    if (idx < real) return null;          // 正常帧不用影子
    return frames[idx % real] || null;    // 复用前 real 帧
  }

  function redraw() {
    let f = currentFrame();
    if (!f || !D.canvas) return;
    // 影子预览：空帧时用前一半的像素 + 灰度调色板
    let shadowing = false;
    if (S.shadowPreview && (f.empty || !f.w || !f.h)) {
      const src = shadowSourceFrame(S.frIndex);
      if (src) { f = src; shadowing = true; }
    }
    const baseLut = shadowing ? Codec.shadowLut() : api.palette.lut();
    // 所属色：把索引 16~31 换成玩家色（影子模式下不叠加，避免染两层）
    const lut = shadowing ? baseLut : Codec.houseLut(baseLut, S.houseColor);
    Codec.drawFrame(D.canvas, f, lut, S.scale);
    updateThumbSelection();
    renderFrameInfo();
  }

  function renderAll() {
    redraw();
    renderThumbs();
    renderFrameLabel();
    if (D.frameRange) D.frameRange.value = String(S.frIndex);
  }

  function renderFrameLabel() {
    if (!S.shp) {
      if (D.frameLabel) D.frameLabel.textContent = '帧 — / —';
      if (D.sizeLabel) D.sizeLabel.textContent = '—';
      return;
    }
    const f = currentFrame();
    if (D.frameLabel) D.frameLabel.textContent = '帧 ' + (S.frIndex + 1) + ' / ' + S.shp.frames.length;
    if (D.sizeLabel) {
      D.sizeLabel.textContent = (f ? f.w + '×' + f.h + ' · ' : '') + S.scale + 'x';
    }
  }

  /** 按画布容器尺寸自动挑选缩放档（1x/2x/4x/8x） */
  function applyAutoScale() {
    if (!S.shp || !D || !D.canvasWrap) return;
    const f = S.shp.frames[0];
    if (!f) return;
    const wrapW = D.canvasWrap.clientWidth || 900;
    const wrapH = D.canvasWrap.clientHeight || 600;
    const availW = Math.max(120, wrapW - 56);
    const availH = Math.max(90, wrapH - 56);
    const fit = Math.min(availW / Math.max(1, f.w), availH / Math.max(1, f.h));
    let pick = 1;
    for (const c of [1, 2, 4, 8]) {
      if (c <= fit) pick = c;
    }
    S.scale = pick;
    syncZoomButtons();
  }

  function syncZoomButtons() {
    if (!D || !D.zoom) return;
    U.qsa('button', D.zoom).forEach(function (x) {
      x.classList.toggle('active', Number(x.dataset.scale) === S.scale);
    });
  }

  /** 面板切到前台时调用：未手动改过缩放则重新自适应 */
  function onShow() {
    if (!S.shp) return;
    if (!S.manualScale) {
      applyAutoScale();
      redraw();
    }
    renderFrameLabel();
  }

  function renderFrameInfo() {
    if (!D.info) return;
    const tbody = U.clear(D.info);
    const rows = [];
    if (!S.shp) {
      rows.push(['状态', '未加载']);
    } else {
      const f = currentFrame();
      rows.push(['画布', S.shp.width + ' × ' + S.shp.height]);
      rows.push(['帧数', String(S.shp.frames.length)]);
      if (f) {
        rows.push(['当前帧', '#' + S.frIndex]);
        rows.push(['帧区域', f.w + ' × ' + f.h]);
        rows.push(['帧偏移', f.x + ', ' + f.y]);
        rows.push(['压缩方式', String(f.compression) + compName(f.compression)]);
        rows.push(['数据偏移', String(f.offset)]);
      }
      rows.push(['文件大小', U.fmtBytes(S.fileSize)]);
      rows.push(['本地修改', S.dirty ? '有（未保存）' : '无']);
    }
    for (const r of rows) {
      tbody.appendChild(U.h('tr', null, [
        U.h('td', { class: 'k', text: r[0] }),
        U.h('td', { class: 'v', text: r[1] }),
      ]));
    }
  }

  function compName(c) {
    if (c === 0 || c === 1) return '（原始）';
    if (c === 2) return '（行头+原始）';
    if (c === 3) return '（行头+RLE-Zero）';
    return '（未知）';
  }

  // ---------------- 缩略图条 ----------------
  function renderThumbs() {
    if (!D.thumbs) return;
    U.clear(D.thumbs);
    if (!S.shp) return;
    const lut = api.palette.lut();
    const maxSide = 52;
    S.shp.frames.forEach(function (f, i) {
      const fw = f.w > 0 ? f.w : 32;
      const fh = f.h > 0 ? f.h : 32;
      const s = Math.min(maxSide / fw, maxSide / fh, 2);
      const tw = Math.max(8, Math.round(fw * s));
      const th = Math.max(8, Math.round(fh * s));
      const cv = U.h('canvas', { width: tw, height: th });
      drawThumb(cv, f, uiLut(lut), tw, th, i);
      const box = U.h('div', {
        class: 'thumb' + (i === S.frIndex ? ' active' : ''),
        title: '第 ' + i + ' 帧 · ' + f.w + '×' + f.h,
        dataset: { idx: String(i) },
      }, [cv, U.h('span', { class: 'idx', text: String(i) })]);
      box.addEventListener('click', function () {
        setFrame(i);
      });
      D.thumbs.appendChild(box);
    });
    updateThumbSelection();
  }

  function drawThumb(canvas, frame, lut, tw, th, idx) {
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, tw, th);
    // 影子预览：空帧时用前一半的像素 + 灰度
    if (S.shadowPreview && frame && (frame.empty || !frame.w || !frame.h)) {
      const src = shadowSourceFrame(idx === undefined ? S.frIndex : idx);
      if (src) {
        const tmp = document.createElement('canvas');
        tmp.width = Math.max(1, src.w);
        tmp.height = Math.max(1, src.h);
        tmp.getContext('2d').putImageData(Codec.frameToImageData(src, Codec.shadowLut()), 0, 0);
        ctx.drawImage(tmp, 0, 0, tw, th);
        return;
      }
    }
    // 空帧（w=0 / h=0）：文件里没有像素数据（末尾占位或拼接 SHP 的断点），
    // 画个灰底 + 斜线表示"空"，而不是让 ImageData 构造报错。
    if (frame.empty || !frame.w || !frame.h) {
      ctx.fillStyle = '#2a2a2a';
      ctx.fillRect(0, 0, tw, th);
      ctx.strokeStyle = '#555';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, 0); ctx.lineTo(tw, th);
      ctx.moveTo(tw, 0); ctx.lineTo(0, th);
      ctx.stroke();
      return;
    }
    const tmp = document.createElement('canvas');
    tmp.width = Math.max(1, frame.w);
    tmp.height = Math.max(1, frame.h);
    tmp.getContext('2d').putImageData(Codec.frameToImageData(frame, lut), 0, 0);
    ctx.drawImage(tmp, 0, 0, tw, th);
  }

  function updateThumbSelection() {
    if (!D.thumbs) return;
    U.qsa('.thumb', D.thumbs).forEach(function (t) {
      t.classList.toggle('active', Number(t.dataset.idx) === S.frIndex);
    });
    const active = D.thumbs.querySelector('.thumb.active');
    if (active && active.scrollIntoView) {
      try { active.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) { /* 忽略 */ }
    }
  }

  // ---------------- 帧切换 ----------------
  function setFrame(i) {
    if (!S.shp) return;
    S.frIndex = Math.max(0, Math.min(S.shp.frames.length - 1, i | 0));
    if (D.frameRange) D.frameRange.value = String(S.frIndex);
    redraw();
    renderFrameLabel();
  }

  // ======================= 播放 =======================
  function togglePlay() {
    if (S.playing) stopPlay();
    else startPlay();
  }

  function startPlay() {
    if (!S.shp || S.shp.frames.length < 2 || S.playing) {
      if (S.shp && S.shp.frames.length < 2) U.toast('只有 1 帧，无法播放', 'warn');
      return;
    }
    S.playing = true;
    if (D.play) D.play.textContent = '⏸ 暂停';
    S.lastTick = performance.now();
    const step = function (t) {
      if (!S.playing) return;
      const interval = 1000 / Math.max(1, S.fps);
      if (t - S.lastTick >= interval) {
        S.lastTick = t;
        let next = S.frIndex + 1;
        if (next >= S.shp.frames.length) {
          if (S.loop) next = 0;
          else { stopPlay(); return; }
        }
        setFrame(next);
      }
      S.rafId = requestAnimationFrame(step);
    };
    S.rafId = requestAnimationFrame(step);
  }

  function stopPlay() {
    S.playing = false;
    if (S.rafId) cancelAnimationFrame(S.rafId);
    S.rafId = 0;
    if (D.play) D.play.textContent = '▶ 播放';
  }

  // ======================= 像素编辑 =======================
  /** 中键拖动平移画布（放大到超出容器后查看其他区域；左键仍用于绘制） */
  function bindCanvasPan() {
    const cv = D.canvas;
    const wrap = D.canvasWrap;
    if (!cv || !wrap) return;
    let panning = false;
    let sx = 0;
    let sy = 0;
    let sl = 0;
    let st = 0;
    cv.addEventListener('pointerdown', function (e) {
      if (e.button !== 1) return;
      panning = true;
      sx = e.clientX;
      sy = e.clientY;
      sl = wrap.scrollLeft;
      st = wrap.scrollTop;
      try {
        if (cv.setPointerCapture && e.pointerId !== undefined) cv.setPointerCapture(e.pointerId);
      } catch (_) {
        /* 忽略 */
      }
      e.preventDefault();
    });
    cv.addEventListener('pointermove', function (e) {
      if (!panning) return;
      wrap.scrollLeft = sl - (e.clientX - sx);
      wrap.scrollTop = st - (e.clientY - sy);
    });
    const end = function (e) {
      if (!panning) return;
      panning = false;
      try {
        if (cv.releasePointerCapture && e.pointerId !== undefined) cv.releasePointerCapture(e.pointerId);
      } catch (_) {
        /* 忽略 */
      }
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
  }

  function bindCanvas() {
    if (!D.canvas) return;
    D.canvas.addEventListener('pointerdown', function (e) {
      if (!S.shp) return;
      if (e.button !== 0) return;
      e.preventDefault();
      try {
        if (D.canvas.setPointerCapture && e.pointerId !== undefined) {
          D.canvas.setPointerCapture(e.pointerId);
        }
      } catch (_) { /* 合成事件 / 无效 pointerId 时忽略 */ }
      pushUndo();
      S.painting = true;
      const p = pixelAt(e);
      if (!p) return;
      S.lastPixel = p;
      applyTool(p.x, p.y, null);
    });
    D.canvas.addEventListener('pointermove', function (e) {
      if (!S.painting || !S.shp) return;
      const p = pixelAt(e);
      if (!p) return;
      const last = S.lastPixel || p;
      if (p.x !== last.x || p.y !== last.y) {
        lineTo(last.x, last.y, p.x, p.y);
        S.lastPixel = p;
      }
      updateStatusCoord(p);
    });
    const endPaint = function () {
      if (!S.painting) return;
      S.painting = false;
      S.lastPixel = null;
      if (S.dirty) {
        S.dirty = true;
        renderFrameInfo();
        updateThumbForCurrent();
        setStatus('已修改（未保存）· 点「保存帧」写回文件');
      }
    };
    D.canvas.addEventListener('pointerup', endPaint);
    D.canvas.addEventListener('pointercancel', endPaint);
    D.canvas.addEventListener('pointerleave', function () { if (!S.painting) updateStatusCoord(null); });
    bindCanvasPan();

    // PS 风格手势：空格+拖拽平移、滚轮平移、Alt/Ctrl+滚轮缩放
    if (RA2.viewGestures && D.canvasWrap) {
      RA2.viewGestures.attach(D.canvasWrap, {
        cursorEl: D.canvasWrap,
        onPan: function (dx, dy) {
          D.canvasWrap.scrollLeft -= dx;
          D.canvasWrap.scrollTop -= dy;
        },
        onZoom: function (factor) {
          const steps = [1, 2, 4, 8, 16, 32];
          let idx = steps.indexOf(S.scale || 1);
          if (idx < 0) idx = 0;
          idx = factor > 1 ? Math.min(steps.length - 1, idx + 1) : Math.max(0, idx - 1);
          S.scale = steps[idx];
          S.manualScale = true;
          U.qsa('button[data-scale]', D.zoom).forEach(function (b) {
            b.classList.toggle('active', Number(b.dataset.scale) === S.scale);
          });
          redraw();
          renderFrameLabel();
        },
      });
    }
  }

  function pixelAt(e) {
    const f = currentFrame();
    if (!f) return null;
    const rect = D.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * f.w);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * f.h);
    if (x < 0 || y < 0 || x >= f.w || y >= f.h) return null;
    return { x: x, y: y };
  }

  function applyTool(x, y, fromColor) {
    const f = currentFrame();
    if (!f) return;
    const px = f.pixels;
    if (S.tool === 'picker') {
      selectColor(px[y * f.w + x]);
      return;
    }
    if (S.tool === 'fill') {
      floodFill(f, x, y, fromColor === null ? S.colorIndex : fromColor);
      S.dirty = true;
      redraw();
      updateThumbForCurrent();
      return;
    }
    const val = S.tool === 'eraser' ? 0 : S.colorIndex;
    const o = y * f.w + x;
    if (px[o] === val) return;
    px[o] = val;
    S.dirty = true;
    redraw();
    updateThumbForCurrent();
  }

  function floodFill(frame, sx, sy, newIndex) {
    const w = frame.w;
    const h = frame.h;
    const px = frame.pixels;
    const target = px[sy * w + sx];
    if (target === newIndex) return;
    const stack = [[sx, sy]];
    let guard = w * h * 4;
    while (stack.length && guard-- > 0) {
      const cur = stack.pop();
      const x = cur[0];
      const y = cur[1];
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const o = y * w + x;
      if (px[o] !== target) continue;
      px[o] = newIndex;
      stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
    }
  }

  /** Bresenham 连线（拖动时补点，避免断线） */
  function lineTo(x0, y0, x1, y1) {
    let dx = Math.abs(x1 - x0);
    let dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx - dy;
    for (let guard = 0; guard < 4096; guard++) {
      applyTool(x0, y0, null);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x0 += sx; }
      if (e2 < dx) { err += dx; y0 += sy; }
    }
  }

  function updateThumbForCurrent() {
    if (!D.thumbs || !S.shp) return;
    const f = currentFrame();
    const box = D.thumbs.querySelector('.thumb[data-idx="' + S.frIndex + '"]');
    if (!box || !f) return;
    const cv = box.querySelector('canvas');
    if (!cv) return;
    drawThumb(cv, f, api.palette.lut(), cv.width, cv.height, S.frIndex);
  }

  // ---------------- 撤销 ----------------
  function pushUndo() {
    const f = currentFrame();
    if (!f) return;
    S.undoStack.push({ index: S.frIndex, pixels: new Uint8Array(f.pixels) });
    if (S.undoStack.length > 40) S.undoStack.shift();
    if (D.undo) D.undo.disabled = false;
  }

  function undo() {
    if (!S.shp || !S.undoStack.length) {
      U.toast('没有可撤销的操作', 'warn');
      return;
    }
    const snap = S.undoStack.pop();
    const f = S.shp.frames[snap.index];
    if (f) f.pixels = snap.pixels;
    S.frIndex = Math.min(S.frIndex, S.shp.frames.length - 1);
    S.dirty = true;
    redraw();
    updateThumbForCurrent();
    renderFrameInfo();
    if (D.undo) D.undo.disabled = S.undoStack.length === 0;
    setStatus('已撤销 · 仍需「保存帧」写回文件');
  }

  // ======================= 保存 / 导出 / 新建 =======================
  /** 从当前 SHP 生成 AlphaImage（半透明蒙版，art.ini 里用 AlphaImage= 引用） */
  async function makeAlpha() {
    if (!S.shp || !S.path) return U.toast('请先加载 SHP', 'warn');
    const stem = String(S.path).split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
    const form = await U.formDialog('生成光照贴图（AlphaImage）', [
      { key: 'boost', label: '边缘加亮强度', value: '40', placeholder: '127+此值（127=中性，越大越亮，1~120）' },
      { key: 'ring', label: '发光带宽度（像素）', value: '3', placeholder: '轮廓外扩多少像素发光（1~12）' },
      { key: 'outName', label: '输出文件名（不含扩展名）', value: stem + '-light', placeholder: 'art.ini 里用 AlphaImage=这个名字' },
    ]);
    if (!form) return;
    try {
      const res = await api.shpMakeAlpha({
        path: S.path,
        boost: Number(form.boost) || 40,
        ring: Number(form.ring) || 3,
        outPath: 'out/' + String(form.outName || stem + '-light') + '.shp',
      });
      U.log(S.log, '光照贴图已生成：' + res.outPath + '（' + res.width + '×' + res.height + '，中性=127，边缘亮度=' + (127 + (res.boost || 40)) + '）', 'ok');
      U.toast('已生成 ' + res.frameCount + ' 帧 AlphaImage', 'ok');
    } catch (e) {
      U.toast('生成失败：' + e.message, 'err');
      U.log(S.log, 'AlphaImage 生成失败：' + e.message, 'err');
    }
  }

  /** 把目录里 8 个方向的图片合成一个 SHP */
  async function compose8dir() {
    const form = await U.formDialog('合成 8 方向 SHP', [
      { key: 'dir', label: '图片目录', value: 'out', placeholder: '目录内图片文件名需含方向词 s/sw/w/nw/n/ne/e/se（用 _ 或 - 分隔）' },
      { key: 'name', label: '输出文件名', value: 'unit-8dir', placeholder: '不含扩展名，写到 out/ 下' },
    ]);
    if (!form || !form.dir) return;
    try {
      const res = await api.shpCompose8dir({
        dir: String(form.dir).trim(),
        outPath: 'out/' + String(form.name || 'unit-8dir') + '.shp',
      });
      U.log(S.log, '8 方向 SHP 已生成：' + res.outPath + '（' + res.totalFrames + ' 帧 = 8 方向 × ' +
        (res.perDirection ? res.perDirection[0] : '?') + ' 帧，画布 ' + res.width + '×' + res.height + '）', 'ok');
      U.toast('已合成 ' + res.totalFrames + ' 帧', 'ok');
      // 自动加载
      if (RA2.modules.shp && RA2.modules.shp.loadFile) await RA2.modules.shp.loadFile(res.outPath);
    } catch (e) {
      U.toast('合成失败：' + e.message, 'err');
      U.log(S.log, '合成 8 方向失败：' + e.message, 'err');
    }
  }

  /** 把前端完整的 SHP 对象序列化（像素 → base64） */
  function serializeShp() {
    return {
      flag: S.shp.flag ?? 0,
      width: S.shp.width,
      height: S.shp.height,
      frames: S.shp.frames.map(function (f) {
        // 前端 Codec 解出来的帧是"扁平"的（f.x / f.y / f.w / f.h），
        // 后端 parse 出来的帧是嵌套的（f.header.x …）。两种都要认，
        // 否则 f.header 是 undefined → 保存时崩在 "reading 'x'"。
        const hdr = f.header || {};
        const w = hdr.width ?? f.w ?? S.shp.width;
        const h = hdr.height ?? f.h ?? S.shp.height;
        const pixels = f.pixels || new Uint8Array(0);
        let b64 = '';
        if (U.base64FromBytes) {
          b64 = U.base64FromBytes(pixels);
        } else {
          let bin = '';
          for (let i = 0; i < pixels.length; i++) bin += String.fromCharCode(pixels[i]);
          b64 = btoa(bin);
        }
        return {
          x: hdr.x ?? f.x ?? 0,
          y: hdr.y ?? f.y ?? 0,
          width: w,
          height: h,
          // 空帧（w/h 为 0）没有像素，交给后端按空帧写
          pixelsBase64: b64,
          empty: !w || !h,
        };
      }),
    };
  }

  /** 保存整份 SHP（所有帧写回当前文件） */
  async function saveWhole() {
    if (!S.shp || !S.path) return U.toast('先加载一个 SHP', 'warn');
    try {
      U.busy(D.save, true, '保存中…');
      const res = await api.shpSave({ path: S.path, shp: serializeShp() });
      S.dirty = false;
      setStatus('已保存 ' + res.frameCount + ' 帧到 ' + res.path);
      U.log(D.log, '保存整份 SHP：' + U.basename(res.path) + '（' + res.frameCount + ' 帧，' + res.size + ' 字节）', 'ok');
      U.toast('已保存 ' + res.frameCount + ' 帧', 'ok');
    } catch (e) {
      U.log(D.log, '保存失败：' + e.message, 'err');
      U.toast('保存失败：' + e.message, 'err');
    } finally {
      U.busy(D.save, false);
    }
  }

  /** 另存为新的 SHP 文件 */
  async function saveAs() {
    if (!S.shp || !S.path) return U.toast('先加载一个 SHP', 'warn');
    const form = await U.formDialog('另存为 SHP', [
      { key: 'path', label: '新文件路径', value: 'out/' + U.basename(S.path).replace(/\.shp$/i, '') + '-copy.shp', placeholder: '写到 out/ 下或绝对路径' },
    ]);
    if (!form || !form.path) return;
    try {
      U.busy(D.saveAs, true, '保存中…');
      const res = await api.shpSave({ path: S.path, outPath: String(form.path).trim(), shp: serializeShp() });
      U.log(D.log, '另存为：' + res.path + '（' + res.frameCount + ' 帧，' + res.size + ' 字节）', 'ok');
      U.toast('已另存为', 'ok');
      await loadFile(res.path);
    } catch (e) {
      U.log(D.log, '另存为失败：' + e.message, 'err');
      U.toast('另存为失败：' + e.message, 'err');
    } finally {
      U.busy(D.saveAs, false);
    }
  }

  async function saveFrame() {
    if (!S.shp || !S.path) return;
    const f = currentFrame();
    if (!f) return;
    if (!S.dirty) {
      U.toast('当前没有未保存的修改', 'warn');
      return;
    }
    try {
      U.busy(D.save, true, '保存中…');
      await api.shpSaveFrame(S.path, S.frIndex, f.pixels);
      S.dirty = false;
      renderFrameInfo();
      setStatus('已保存到 ' + S.path);
      U.log(D.log, '保存成功：' + U.basename(S.path) + ' 第 ' + S.frIndex + ' 帧', 'ok');
      U.toast('第 ' + S.frIndex + ' 帧已保存', 'ok');
    } catch (e) {
      U.log(D.log, '保存失败：' + e.message, 'err');
      U.toast('保存失败：' + e.message, 'err');
    } finally {
      U.busy(D.save, false);
    }
  }

  /**
   * 静默保存当前帧（仅在有未保存修改时落盘）。
   * 帧操作 / 导出 / 对照等「服务端要读磁盘文件」的操作必须先调用，
   * 否则服务端会基于旧文件操作，前端重载后编辑全部丢失。
   */
  async function ensureSaved() {
    if (!S.dirty || !S.shp || !S.path) return;
    const f = currentFrame();
    if (!f) return;
    await api.shpSaveFrame(S.path, S.frIndex, f.pixels);
    S.dirty = false;
    renderFrameInfo();
    U.log(D.log, '已自动保存第 ' + S.frIndex + ' 帧（操作前落盘）', 'ok');
  }

  async function exportPng() {
    if (!S.path) {
      U.toast('请先加载一个 .shp 文件', 'warn');
      return;
    }
    // 导出读的是磁盘文件，先落盘未保存的编辑
    try {
      await ensureSaved();
    } catch (e) {
      U.toast('自动保存失败，已取消导出：' + e.message, 'err');
      return;
    }
    try {
      U.busy(D.exportBtn, true, '导出中…');
      const outDir = (D.exportDir && D.exportDir.value.trim()) || undefined;
      const res = await api.shpExportPng(S.path, outDir, RA2.state.palettePath || undefined);
      const files = res.files || [];
      U.log(D.log, '导出完成，共 ' + files.length + ' 个 PNG：', 'ok');
      for (const f of files.slice(0, 40)) U.log(D.log, '  ' + f);
      if (files.length > 40) U.log(D.log, '  …共 ' + files.length + ' 个文件');
      U.toast('已导出 ' + files.length + ' 个 PNG', 'ok');
    } catch (e) {
      U.log(D.log, '导出失败：' + e.message, 'err');
      U.toast('导出失败：' + e.message, 'err');
    } finally {
      U.busy(D.exportBtn, false);
    }
  }

  async function newShp() {
    // 用自定义表单对话框（Electron 不支持 window.prompt）
    const form = await U.formDialog('新建 SHP', [
      { key: 'name', label: '文件名', value: 'new-unit.shp', placeholder: '保存到 out/ 目录' },
      { key: 'w', label: '画布宽度', value: '64', type: 'number' },
      { key: 'h', label: '画布高度', value: '64', type: 'number' },
      { key: 'n', label: '帧数', value: '1', type: 'number' },
    ]);
    if (!form) return;
    if (!form.name) return U.toast('文件名不能为空', 'warn');
    const w = Number(form.w);
    const h = Number(form.h);
    const n = Number(form.n);
    if (!(w > 0 && h > 0 && n > 0)) return U.toast('宽 / 高 / 帧数必须为正整数', 'warn');
    if (w > 1024 || h > 1024 || n > 1000) return U.toast('尺寸或帧数超出合理范围', 'warn');
    // 智能补扩展名（用户只输入 "2324" 时自动变成 "2324.shp"）
    let name = form.name.trim();
    if (!/\.shp$/i.test(name)) name += '.shp';
    const outPath = 'out/' + name;
    try {
      const res = await api.shpNew(outPath, w, h, n);
      const savedPath = (res && res.path) ? res.path : outPath;
      U.log(D.log, '新建成功：' + savedPath, 'ok');
      U.toast('已新建 ' + savedPath + '，正在加载…', 'ok');
      // 服务端 existsSync 以进程 cwd（项目根）为基准，相对路径可用
      await loadFile(savedPath);
      if (S.browser) {
        await RA2.ensureScan(true).catch(function () { /* 忽略 */ });
        S.browser.refreshSamples();
      }
    } catch (e) {
      U.log(D.log, '新建失败：' + e.message, 'err');
      U.toast('新建失败：' + e.message, 'err');
    }
  }

  // ======================= 帧操作（后端 /api/shp/edit） =======================
  async function frameOp(op) {
    if (!S.path || !S.shp) {
      U.toast('请先加载一个 .shp 文件', 'warn');
      return;
    }
    // 关键修复：帧操作由服务端基于磁盘文件执行，先把未保存的画笔改动落盘，
    // 否则「画几笔 → 复制帧」会被服务端用旧内容覆盖，前端重载后全部清空。
    try {
      await ensureSaved();
    } catch (e) {
      U.toast('自动保存失败，已取消帧操作：' + e.message, 'err');
      return;
    }
    const total = S.shp.frames.length;
    let ops = null;
    if (op === 'copy') ops = [{ op: 'addFrame', after: S.frIndex }];
    else if (op === 'delete') {
      if (total <= 1) return U.toast('至少保留 1 帧', 'warn');
      ops = [{ op: 'deleteFrame', index: S.frIndex }];
    } else if (op === 'up') {
      if (S.frIndex === 0) return U.toast('已经是第一帧', 'warn');
      ops = [{ op: 'moveFrame', from: S.frIndex, to: S.frIndex - 1 }];
    } else if (op === 'down') {
      if (S.frIndex >= total - 1) return U.toast('已经是最后一帧', 'warn');
      ops = [{ op: 'moveFrame', from: S.frIndex, to: S.frIndex + 1 }];
    } else if (op === 'reverse') {
      ops = [{ op: 'reverseFrames' }];
    }
    if (!ops) return;
    try {
      await api.shpEdit(S.path, ops);
      U.log(D.log, '帧操作成功：' + opName(op), 'ok');
      const keepFrame = S.frIndex;
      await loadFile(S.path);
      // 尽量保持当前帧位置
      if (S.shp) {
        let target = keepFrame;
        if (op === 'up') target = keepFrame - 1;
        if (op === 'down') target = keepFrame + 1;
        if (op === 'delete') target = Math.min(keepFrame, S.shp.frames.length - 1);
        setFrame(target);
      }
      U.toast('已' + opName(op), 'ok');
    } catch (e) {
      if (api.isMissing(e)) {
        U.log(D.log, '该操作需要后端 /api/shp/edit —— 当前后端未接入', 'warn');
        U.toast('后端 /api/shp/edit 未接入，帧操作暂不可用', 'warn');
      } else {
        U.log(D.log, '帧操作失败：' + e.message, 'err');
        U.toast('帧操作失败：' + e.message, 'err');
      }
    }
  }

  function opName(op) {
    return { copy: '复制帧', delete: '删除帧', up: '上移一帧', down: '下移一帧', reverse: '反转帧顺序' }[op] || op;
  }

  // ======================= 后端渲染对照 =======================
  async function showBackendCompare() {
    if (!S.path) {
      U.toast('请先加载一个 .shp 文件', 'warn');
      return;
    }
    // 对照渲染读磁盘文件，先落盘
    try {
      await ensureSaved();
    } catch (e) {
      U.toast('自动保存失败，已取消对照：' + e.message, 'err');
      return;
    }
    if (!D.compareBox) return;
    try {
      U.busy(D.compare, true, '渲染中…');
      const blob = await api.shpFrameBlob(S.path, S.frIndex, RA2.state.palettePath || undefined);
      if (S.compareUrl) URL.revokeObjectURL(S.compareUrl);
      S.compareUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = function () {
        const cv = D.compareCanvas;
        cv.width = img.naturalWidth;
        cv.height = img.naturalHeight;
        const ctx = cv.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, cv.width, cv.height);
        ctx.drawImage(img, 0, 0);
        cv.style.maxWidth = '220px';
        cv.style.imageRendering = 'pixelated';
        if (D.compareNote) {
          D.compareNote.textContent = 'PNG ' + img.naturalWidth + '×' + img.naturalHeight + ' · ' + U.fmtBytes(blob.size);
        }
        D.compareBox.classList.remove('hidden');
      };
      img.onerror = function () {
        if (D.compareNote) D.compareNote.textContent = '后端 PNG 解码失败';
      };
      img.src = S.compareUrl;
      U.log(D.log, '后端 /api/shp/frame 返回 ' + U.fmtBytes(blob.size), 'ok');
    } catch (e) {
      if (D.compareNote) D.compareNote.textContent = '后端渲染失败：' + e.message;
      if (D.compareBox) D.compareBox.classList.remove('hidden');
      U.log(D.log, '后端对照失败：' + e.message, 'err');
    } finally {
      U.busy(D.compare, false);
    }
  }

  // ======================= 状态 / 键盘 =======================
  function setStatus(msg, isErr) {
    if (D.status) {
      D.status.textContent = msg;
      D.status.style.color = isErr ? 'var(--red)' : '';
    }
  }
  const renderStatus = setStatus;

  function updateStatusCoord(p) {
    if (!D.status) return;
    if (!p || !S.shp) { setStatus('就绪'); return; }
    const f = currentFrame();
    const idx = f ? f.pixels[p.y * f.w + p.x] : 0;
    setStatus('像素 (' + p.x + ', ' + p.y + ') · 索引 ' + idx + ' · 缩放 ' + S.scale + 'x');
  }

  /**
   * 兼容层：早期这里自己处理了 Ctrl+Z / 方向键 / 空格。
   * 现在这些统一由全局「设置 → 快捷键」系统派发（可在设置里改键），
   * 这里只保留一个空壳，避免与全局系统双重触发（之前方向键会一次跳两帧）。
   */
  function bindKeys() {
    // 全部交给 RA2.shortcuts（见下方“快捷键派发”段）
  }

  // 暴露给 app.js / 其他面板
  RA2.modules = RA2.modules || {};
  // ======================= 快捷键派发 =======================
  // 只在 SHP 视图可见时响应，避免和别的面板抢键
  function shpActive() {
    const v = document.getElementById('view-shp');
    return v && v.classList.contains('active');
  }
  function selectToolByName(name) {
    // 直接用 DOM 查询，避免依赖闭包里的 D（模块 init 时机差异会导致 D.tools 拿不到）
    const host = document.getElementById('shp-tools');
    if (!host) {
      console.warn('[shp] 找不到 #shp-tools，无法切换工具:', name);
      return false;
    }
    // 兼容两套命名：画笔早期叫 brush，后期叫 pencil
    const names = name === 'pencil' ? ['pencil', 'brush'] : name === 'brush' ? ['brush', 'pencil'] : [name];
    for (let i = 0; i < names.length; i++) {
      const btn = host.querySelector('button[data-tool="' + names[i] + '"]');
      if (btn) {
        btn.click();
        return true;
      }
    }
    console.warn('[shp] 没找到工具按钮:', name, '可用:', Array.prototype.map.call(host.querySelectorAll('button[data-tool]'), function (b) { return b.dataset.tool; }).join(','));
    return false;
  }
  if (RA2.shortcuts) {
    RA2.shortcuts.on('edit.undo', function () { if (shpActive()) { undo(); return true; } return false; });
    RA2.shortcuts.on('edit.save', function () { if (shpActive()) { saveWhole(); return true; } return false; });
    RA2.shortcuts.on('edit.delete', function () { if (shpActive()) { return true; } return false; });
    RA2.shortcuts.on('tool.brush', function () { return shpActive() && selectToolByName('pencil'); });
    RA2.shortcuts.on('tool.eraser', function () { return shpActive() && selectToolByName('eraser'); });
    RA2.shortcuts.on('tool.fill', function () { return shpActive() && selectToolByName('fill'); });
    RA2.shortcuts.on('tool.picker', function () { return shpActive() && selectToolByName('picker'); });
    RA2.shortcuts.on('anim.play', function () { if (shpActive()) { togglePlay(); return true; } return false; });
    RA2.shortcuts.on('anim.prev', function () { if (!shpActive() || !S.shp) return false; setFrame(Math.max(0, S.frIndex - 1)); return true; });
    RA2.shortcuts.on('anim.next', function () { if (!shpActive() || !S.shp) return false; setFrame(Math.min(S.shp.frames.length - 1, S.frIndex + 1)); return true; });
  }

  // ======================= PNG 序列导入 =======================
  /**
   * 把一个目录里的 PNG 序列合成一个 SHP。
   * 目录内的 PNG 会按文件名排序（001/002/003…），全部读入后合成多帧。
   * 所有帧会被自动裁到最大尺寸，避免大小不一。
   */
  async function importPngFrames() {
    const form = await U.formDialog('导入 PNG 序列 → SHP', [
      {
        key: 'dir',
        label: 'PNG 目录',
        value: 'out/shp-export',
        placeholder: '存放 001.png / 002.png … 的目录',
      },
      {
        key: 'outPath',
        label: '输出 SHP',
        value: 'out/imported.shp',
        placeholder: '输出路径',
      },
    ]);
    if (!form || !form.dir) return;
    try {
      U.busy(D.importBtn, true, '导入中…');
      const res = await api.postJson('/api/shp/import-frames', {
        dir: String(form.dir).trim(),
        outPath: String(form.outPath || 'out/imported.shp').trim(),
      }, { timeoutMs: 300000 });
      U.log(D.log, '已导入 ' + res.frameCount + ' 帧 → ' + res.outPath +
        '（' + res.width + '×' + res.height + '）', 'ok');
      U.toast('已导入 ' + res.frameCount + ' 帧', 'ok');
      await loadFile(res.outPath);
    } catch (e) {
      U.log(D.log, '导入失败：' + e.message, 'err');
      U.toast('导入失败：' + e.message, 'err');
    } finally {
      U.busy(D.importBtn, false);
    }
  }

  RA2.modules.shp = {
    init: init,
    loadFile: loadFile,
    onShow: onShow,
    state: S,
  };
})(window.RA2 = window.RA2 || {});