/* =========================================================================
   pal-editor.js — 调色板编辑器
   256 色网格 · RGB 6bit 滑块 · 选中色预览 · 保存 /api/pal/save
   编辑即时同步到全局调色板（SHP / VXL 预览随之重绘）
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;
  const Codec = RA2.Codec;

  const S = {
    inited: false,
    path: '',
    rgb6: null,      // 当前编辑中的颜色（256×[r,g,b]）
    original: null,  // 载入时的原始颜色（用于单色撤销）
    sel: 15,
    dirty: false,
    browser: null,
  };

  let D = null;


  /** 新建调色板：选预置 → 生成 → 加载 */
  async function newPalette() {
    const preset = await U.formDialog('新建调色板', [
      { key: 'preset', label: '预置', type: 'select', value: 'grayscale',
        options: [
          { value: 'grayscale', label: '灰阶（0→63 渐变）' },
          { value: 'rainbow', label: '彩虹（色相环）' },
          { value: 'ra2', label: 'RA2 经典色（16 常色 + 灰阶）' },
          { value: 'blank', label: '空白（全黑）' },
        ] },
      { key: 'name', label: '文件名（留空 = out/new-palette.pal）', value: '' },
    ]);
    if (!preset) return;
    const body = { preset: preset.preset };
    if (preset.name && String(preset.name).trim()) {
      const n = String(preset.name).trim();
      body.path = /[\\/]/.test(n) ? n : ('out/' + (n.endsWith('.pal') ? n : n + '.pal'));
    }
    try {
      const r = await api.postJson('/api/pal/new', body);
      if (!r.ok) throw new Error(r.error || '创建失败');
      U.log(D.log, '新建调色板：' + r.preset + ' → ' + r.outPath, 'ok');
      U.toast('已创建 ' + r.outPath.split(/[\\/]/).pop(), 'ok');
      await loadFile(r.outPath);  // 注意：函数名是 loadFile，不是 loadPal
      if (typeof refreshBrowser === 'function') refreshBrowser();
    } catch (e) {
      U.toast('新建失败：' + e.message, 'error');
    }
  }

  function init() {
    if (S.inited) return;
    S.inited = true;

    D = {
      browserHost: U.el('pal-browser'),
      pathLabel: U.el('pal-path-label'),
      newPal: U.el('pal-new'),
      reload: U.el('pal-reload'),
      save: U.el('pal-save'),
      grid: U.el('pal-grid'),
      previewStrip: U.el('pal-preview-strip'),
      selIdx: U.el('pal-sel-idx'),
      selPreview: U.el('pal-sel-preview'),
      selHex: U.el('pal-sel-hex'),
      r: U.el('pal-r'), g: U.el('pal-g'), b: U.el('pal-b'),
      rVal: U.el('pal-r-val'), gVal: U.el('pal-g-val'), bVal: U.el('pal-b-val'),
      pickToBrush: U.el('pal-pick-to-brush'),
      copyHex: U.el('pal-copy-hex'),
      restore: U.el('pal-restore'),
      log: U.el('pal-log'),
      status: U.el('pal-status'),
    };

    if (D.browserHost) {
      S.browser = RA2.FileBrowser.create(D.browserHost, {
        kinds: ['pal'],
        onPick: function (p) { loadFile(p).catch(function (e) { showError(e); }); },
      });
    }

    bindControls();
    bindPalTools();
    initPalette().catch(function (e) {
      showError(e);
    });

    // 调色板动画 / 批量调色面板（pal-anim.js）复用本模块的调色板状态
    if (RA2.palAnim && typeof RA2.palAnim.init === 'function') {
      try {
        RA2.palAnim.init();
      } catch (e) {
        console.warn('[pal-anim] 初始化失败', e);
      }
    }
  }

  function bindControls() {
    if (D.newPal) D.newPal.addEventListener('click', newPalette);

    if (D.reload) {
      D.reload.addEventListener('click', function () {
        if (!S.path) { U.toast('尚未载入调色板', 'warn'); return; }
        loadFile(S.path).catch(function (e) { showError(e); });
      });
    }
    if (D.save) D.save.addEventListener('click', savePal);
    if (D.grid) {
      D.grid.addEventListener('click', function (e) {
        const c = e.target.closest('.pal-cell');
        if (!c) return;
        select(Number(c.dataset.idx));
      });
    }
    if (D.previewStrip) {
      D.previewStrip.addEventListener('click', function (e) {
        const c = e.target.closest('.pc');
        if (!c) return;
        select(Number(c.dataset.idx));
      });
    }
    for (const key of ['r', 'g', 'b']) {
      const slider = D[key];
      if (!slider) continue;
      slider.addEventListener('input', function () {
        if (!S.rgb6) return;
        const v = Math.max(0, Math.min(63, Number(slider.value) || 0));
        const c = S.rgb6[S.sel] || [0, 0, 0];
        const idx = key === 'r' ? 0 : key === 'g' ? 1 : 2;
        c[idx] = v;
        S.rgb6[S.sel] = c;
        S.dirty = true;
        api.palette.setColors(S.rgb6);
        updateColorVisuals();
        updateCell(S.sel);
        setStatus('已修改索引 #' + S.sel + '（未保存）');
        // 其它面板的调色板色条需要刷新（合并高频事件）
        scheduleBroadcast();
      });
    }
    if (D.pickToBrush) {
      D.pickToBrush.addEventListener('click', function () {
        RA2.state.brushIndex = S.sel;
        RA2.bus.emit('brush', S.sel);
        U.toast('已把索引 #' + S.sel + ' 设为 SHP 画笔色', 'ok');
      });
    }
    if (D.copyHex) {
      D.copyHex.addEventListener('click', function () {
        const c = (S.rgb6 && S.rgb6[S.sel]) || [0, 0, 0];
        const hex = Codec.rgb6ToHex(c);
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(hex).then(function () {
            U.toast('已复制 ' + hex, 'ok');
          }, function () {
            U.toast(hex, 'warn');
          });
        } else {
          U.toast(hex, 'warn');
        }
      });
    }
    if (D.restore) {
      D.restore.addEventListener('click', function () {
        if (!S.original || !S.rgb6) return;
        S.rgb6[S.sel] = S.original[S.sel].slice();
        S.dirty = true;
        api.palette.setColors(S.rgb6);
        updateColorVisuals();
        updateCell(S.sel);
        setStatus('已恢复索引 #' + S.sel + ' 的原始颜色（仍需保存）');
      });
    }
    RA2.bus.on('palette', function (payload) {
      // 外部切换调色板（SHP 面板下拉）→ 同步本面板
      if (!payload || !S.inited) return;
      if (payload.path === S.path) return;
      if (!payload.path) return;
      api.palInfo(payload.path).then(function (data) {
        applyPaletteData(payload.path, data.colors || [], false);
      }).catch(function () { /* 忽略 */ });
    });
  }

  const broadcast = U.debounce(function () {
    if (!S.rgb6) return;
    // 重新广播一次，触发 SHP/VXL 面板刷新色条与画面
    RA2.bus.emit('palette', RA2.state.palette);
  }, 90);
  function scheduleBroadcast() { broadcast(); }

  async function initPalette() {
    await api.palette.ensureBuiltin();
    const target = RA2.state.palettePath || api.palette.pickDefault();
    if (target) {
      await loadFile(target);
    } else {
      applyPaletteData('', [], true);
      setStatus('没有可用的 .pal 文件，显示空调色板');
    }
  }

  async function loadFile(path) {
    setStatus('载入中：' + path);
    try {
      const data = await api.palInfo(path);
      applyPaletteData(path, data.colors || [], true);
      if (RA2.state.palettePath !== path) {
        // 与全局调色板同步
        RA2.state.palettePath = path;
        RA2.state.palette = { path: path, rgb6: S.rgb6 };
        RA2.state.lut = Codec.paletteToRgba(S.rgb6);
        RA2.bus.emit('palette', RA2.state.palette);
      } else {
        api.palette.setColors(S.rgb6);
      }
      U.setActiveFile(path);
      if (S.browser) S.browser.setActive(path);
      U.log(D.log, '载入成功：' + path, 'ok');
      setStatus('已载入 ' + U.basename(path) + ' · 256 色（6bit）');
    } catch (e) {
      showError(e, path);
    }
  }

  function applyPaletteData(path, colors, resetOriginal) {
    const rgb6 = new Array(256);
    for (let i = 0; i < 256; i++) {
      const c = colors[i] || { r: 0, g: 0, b: 0 };
      rgb6[i] = [c.r | 0, c.g | 0, c.b | 0];
    }
    S.path = path;
    S.rgb6 = rgb6;
    if (resetOriginal) S.original = rgb6.map(function (c) { return c.slice(); });
    S.dirty = false;
    if (D.pathLabel) {
      D.pathLabel.textContent = path || '未选择';
      D.pathLabel.title = path || '';
    }
    renderGrid();
    renderPreviewStrip();
    updateColorVisuals();
    if (D.save) D.save.disabled = !path;
  }

  function renderGrid() {
    if (!D.grid || !S.rgb6) return;
    U.clear(D.grid);
    for (let i = 0; i < 256; i++) {
      const c = S.rgb6[i];
      const cell = U.h('div', {
        class: 'pal-cell' + (i === S.sel ? ' sel' : ''),
        title: '#' + i + ' ' + Codec.rgb6ToHex(c) + '（' + c[0] + ', ' + c[1] + ', ' + c[2] + '）',
        dataset: { idx: String(i) },
      });
      cell.style.background = Codec.rgb6ToCss(c);
      D.grid.appendChild(cell);
    }
  }

  function renderPreviewStrip() {
    if (!D.previewStrip || !S.rgb6) return;
    U.clear(D.previewStrip);
    for (let i = 0; i < 256; i++) {
      const cell = U.h('div', {
        class: 'pc' + (i === S.sel ? ' sel' : ''),
        title: '#' + i,
        dataset: { idx: String(i) },
      });
      cell.style.background = Codec.rgb6ToCss(S.rgb6[i]);
      D.previewStrip.appendChild(cell);
    }
  }

  function select(idx) {
    S.sel = Math.max(0, Math.min(255, idx | 0));
    if (D.grid) {
      U.qsa('.pal-cell', D.grid).forEach(function (c) {
        c.classList.toggle('sel', Number(c.dataset.idx) === S.sel);
      });
    }
    if (D.previewStrip) {
      U.qsa('.pc', D.previewStrip).forEach(function (c) {
        c.classList.toggle('sel', Number(c.dataset.idx) === S.sel);
      });
    }
    updateColorVisuals();
    RA2.state.brushIndex = S.sel;
    RA2.bus.emit('brush', S.sel);
  }

  function updateColorVisuals() {
    if (!S.rgb6) return;
    const c = S.rgb6[S.sel] || [0, 0, 0];
    if (D.selIdx) D.selIdx.textContent = String(S.sel);
    if (D.selPreview) {
      U.clear(D.selPreview);
      D.selPreview.appendChild(U.h('div', { class: 'sw', style: { background: Codec.rgb6ToCss(c) } }));
    }
    if (D.selHex) D.selHex.textContent = Codec.rgb6ToHex(c);
    if (D.r) D.r.value = String(c[0]);
    if (D.g) D.g.value = String(c[1]);
    if (D.b) D.b.value = String(c[2]);
    if (D.rVal) D.rVal.textContent = String(c[0]);
    if (D.gVal) D.gVal.textContent = String(c[1]);
    if (D.bVal) D.bVal.textContent = String(c[2]);
  }

  function updateCell(i) {
    const c = S.rgb6[i];
    const hex = Codec.rgb6ToHex(c);
    if (D.grid) {
      const cell = D.grid.querySelector('.pal-cell[data-idx="' + i + '"]');
      if (cell) {
        cell.style.background = Codec.rgb6ToCss(c);
        cell.title = '#' + i + ' ' + hex + '（' + c[0] + ', ' + c[1] + ', ' + c[2] + '）';
      }
    }
    if (D.previewStrip) {
      const p = D.previewStrip.querySelector('.pc[data-idx="' + i + '"]');
      if (p) p.style.background = Codec.rgb6ToCss(c);
    }
  }

  async function savePal() {
    if (!S.path || !S.rgb6) {
      U.toast('没有可保存的调色板文件', 'warn');
      return;
    }
    try {
      U.busy(D.save, true, '保存中…');
      const colors = S.rgb6.map(function (c) { return { r: c[0], g: c[1], b: c[2] }; });
      await api.palSave(S.path, colors);
      S.original = S.rgb6.map(function (c) { return c.slice(); });
      S.dirty = false;
      U.log(D.log, '保存成功：' + S.path, 'ok');
      U.toast('调色板已保存', 'ok');
      setStatus('已保存 ' + U.basename(S.path));
    } catch (e) {
      if (api.isMissing(e)) {
        U.log(D.log, '/api/pal/save 未接入：' + e.message, 'warn');
        U.toast('后端 /api/pal/save 未接入', 'warn');
      } else {
        U.log(D.log, '保存失败：' + e.message, 'err');
        U.toast('保存失败：' + e.message, 'err');
      }
    } finally {
      U.busy(D.save, false);
    }
  }

  function showError(e, path) {
    const msg = (e && e.message) || String(e);
    U.log(D.log, '错误：' + msg + (path ? '（' + path + '）' : ''), 'err');
    U.toast('调色板：' + msg, 'err');
    setStatus('错误：' + msg, true);
  }

  function setStatus(msg, isErr) {
    if (!D.status) return;
    D.status.textContent = msg;
    D.status.style.color = isErr ? 'var(--red)' : '';
  }

  /**
   * 外部整体替换调色板颜色（批量调色 / 渐变 / 撤销用）。
   *
   * 与逐色修改的区别：这里视为一次「编辑动作」，会标 dirty、重绘网格与色带、
   * 广播 palette 事件（SHP/VXL 预览随之重绘），但不写文件 —— 仍需用户点「保存 PAL」。
   */
  function applyColors(colors, opts) {
    if (!colors || colors.length !== 256) return false;
    const rgb6 = new Array(256);
    for (let i = 0; i < 256; i++) {
      const c = colors[i] || [0, 0, 0];
      const r = Number(Array.isArray(c) ? c[0] : c.r);
      const g = Number(Array.isArray(c) ? c[1] : c.g);
      const b = Number(Array.isArray(c) ? c[2] : c.b);
      rgb6[i] = [
        Math.max(0, Math.min(63, Math.round(Number.isFinite(r) ? r : 0))),
        Math.max(0, Math.min(63, Math.round(Number.isFinite(g) ? g : 0))),
        Math.max(0, Math.min(63, Math.round(Number.isFinite(b) ? b : 0))),
      ];
    }
    S.rgb6 = rgb6;
    if (!opts || opts.markDirty !== false) S.dirty = true;
    // 同步全局调色板（会 emit 'palette' → 其它面板刷新）
    api.palette.setColors(S.rgb6);
    if (D.grid) renderGrid();
    if (D.previewStrip) renderPreviewStrip();
    updateColorVisuals();
    if (!opts || opts.silent !== true) {
      setStatus('色盘已被整盘修改（未保存）');
    }
    return true;
  }

  RA2.modules = RA2.modules || {};
  // ======================= 调色板工具（渐变 / 查找 / 合并） =======================
  function toolsLog(msg, kind) {
    if (U.log) U.log(U.el('pal-tools-log'), msg, kind || 'info');
  }

  /** 读取当前调色板，转成 API 要的 colors 数组 */
  function currentColors() {
    if (!S.rgb6) return null;
    return S.rgb6.map(function (c) { return { r: c[0], g: c[1], b: c[2] }; });
  }

  function parseRgb63(text) {
    const parts = String(text || '').split(',').map(function (s) { return Number(s.trim()); });
    if (parts.length !== 3 || parts.some(function (v) { return !Number.isFinite(v); })) return null;
    return parts.map(function (v) { return Math.max(0, Math.min(63, Math.round(v))); });
  }

  async function applyGradient() {
    const colors = currentColors();
    if (!colors) return U.toast('先加载一个调色板', 'warn');
    const c1 = parseRgb63(U.el('pal-grad-c1').value);
    const c2 = parseRgb63(U.el('pal-grad-c2').value);
    if (!c1 || !c2) return U.toast('颜色格式应为 r,g,b（0-63）', 'warn');
    try {
      const res = await api.postJson('/api/pal/gradient', {
        colors,
        start: Number(U.el('pal-grad-from').value),
        end: Number(U.el('pal-grad-to').value),
        colorA: c1,
        colorB: c2,
        cycle: U.el('pal-grad-cycle').checked,
      });
      // res.colors 是**整个 256 色盘**（已含渐变结果），直接整体覆盖
      let written = 0;
      for (let i = 0; i < 256 && i < res.colors.length; i++) {
        const c = res.colors[i];
        if (c) { S.rgb6[i] = [c.r, c.g, c.b]; written++; }
      }
      S.dirty = true;
      renderGrid();
      renderPreviewStrip();
      api.palette.setColors(S.rgb6);
      const stepCount = Array.isArray(res.steps) ? res.steps.length : Number(res.steps) || 0;
      const from = (res.range && res.range.start != null) ? Number(res.range.start) : Number(U.el('pal-grad-from').value);
      const to = (res.range && res.range.end != null) ? Number(res.range.end) : from + stepCount - 1;
      toolsLog('渐变已生成：索引 ' + from + '~' + to + '（' + stepCount + ' 步），已写入 ' + written + ' 个颜色', 'ok');
      U.toast('渐变已生成', 'ok');
    } catch (e) {
      toolsLog('渐变失败：' + e.message, 'err');
      U.toast('渐变失败：' + e.message, 'err');
    }
  }

  async function applyFind() {
    const colors = currentColors();
    if (!colors) return U.toast('先加载一个调色板', 'warn');
    const target = parseRgb63(U.el('pal-find-target').value);
    if (!target) return U.toast('颜色格式应为 r,g,b（0-63）', 'warn');
    try {
      const res = await api.postJson('/api/pal/find', { colors, target });
      toolsLog('最近索引：' + res.index + '（色差 ' + res.distance + '），颜色 ' +
        res.color.r + ',' + res.color.g + ',' + res.color.b, 'ok');
      U.toast('最近索引 ' + res.index, 'ok');
    } catch (e) {
      toolsLog('查找失败：' + e.message, 'err');
      U.toast('查找失败：' + e.message, 'err');
    }
  }

  async function applyMerge() {
    const colors = currentColors();
    if (!colors) return U.toast('先加载一个调色板', 'warn');
    const rawTarget = U.el('pal-merge-target') ? U.el('pal-merge-target').value : '32';
    const target = Math.max(2, Math.min(256, Number(rawTarget) || 32));
    try {
      const res = await api.postJson('/api/pal/merge', { colors, target });
      for (let i = 0; i < 256; i++) {
        const c = res.colors[i];
        if (c) S.rgb6[i] = [c.r, c.g, c.b];
      }
      S.dirty = true;
      renderGrid();
      renderPreviewStrip();
      api.palette.setColors(S.rgb6);
      // palette 是实际色数（32/64/16），colors 永远是 256 格（合并后的完整盘）
      const actualColors = res.palette ? res.palette.length : (res.colors ? res.colors.length : 0);
      toolsLog('已量化：目标 ' + target + ' 色 → 实际 ' + actualColors + ' 色（合并掉 ' + (res.mergedCount || 0) + ' 个索引）', 'ok');
      U.toast('已量化到 ' + res.mergedCount + ' 色', 'ok');
    } catch (e) {
      toolsLog('合并失败：' + e.message, 'err');
      U.toast('合并失败：' + e.message, 'err');
    }
  }

  function bindPalTools() {
    if (U.el('pal-grad-apply')) U.el('pal-grad-apply').addEventListener('click', applyGradient);
    if (U.el('pal-find-apply')) U.el('pal-find-apply').addEventListener('click', applyFind);
    if (U.el('pal-merge-apply')) U.el('pal-merge-apply').addEventListener('click', applyMerge);
  }

  RA2.modules.pal = {
    init: init,
    loadFile: loadFile,
    state: S,
    select: select,
    applyColors: applyColors,
  };
})(window.RA2 = window.RA2 || {});
