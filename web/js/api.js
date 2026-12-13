/* =========================================================================
   api.js — HTTP API 封装 + 共享调色板管理
   约定：JSON 接口统一抛 ApiError；二进制接口返回 Blob / ArrayBuffer。
   对「后端尚未接入」的接口用 tryGet/tryPost，不抛异常，返回 { ok:false, status:404 }。
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;

  class ApiError extends Error {
    constructor(message, status, route) {
      super(message);
      this.name = 'ApiError';
      this.status = status || 0;
      this.route = route || '';
    }
  }

  /** 是否是「接口未实现」（后端 404） */
  function isMissing(err) {
    return !!err && (err.status === 404 || /未知 API|not found|404/i.test(String(err.message)));
  }

  async function fetchWithTimeout(url, init, timeoutMs) {
    if (!timeoutMs) return fetch(url, init);
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
    const opts = Object.assign({}, init, { signal: ctrl.signal });
    try {
      return await fetch(url, opts);
    } finally {
      clearTimeout(timer);
    }
  }

  async function readError(res, route) {
    let msg = res.status + ' ' + res.statusText;
    try {
      const text = await res.text();
      if (text) {
        try {
          const j = JSON.parse(text);
          if (j && j.error) msg = j.error;
          else msg = text.slice(0, 400);
        } catch (_) {
          msg = text.slice(0, 400);
        }
      }
    } catch (_) { /* 忽略 */ }
    return new ApiError(msg || ('请求失败 ' + res.status), res.status, route);
  }

  const api = { ApiError: ApiError, isMissing: isMissing };

  api.getJson = async function (path, opts) {
    const res = await fetchWithTimeout(path, { method: 'GET', cache: 'no-store' }, opts && opts.timeoutMs);
    if (!res.ok) throw await readError(res, path);
    return res.json();
  };

  api.postJson = async function (path, body, opts) {
    const res = await fetchWithTimeout(
      path,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) },
      opts && opts.timeoutMs
    );
    if (!res.ok) throw await readError(res, path);
    const text = await res.text();
    if (!text) return {};
    try { return JSON.parse(text); } catch (_) { return { raw: text }; }
  };

  /** POST 返回二进制（PNG 等）→ Blob */
  api.postBlob = async function (path, body, opts) {
    const res = await fetchWithTimeout(
      path,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) },
      opts && opts.timeoutMs
    );
    if (!res.ok) throw await readError(res, path);
    const ct = res.headers.get('content-type') || '';
    if (ct.indexOf('application/json') >= 0) {
      const text = await res.text();
      throw new ApiError('接口返回了 JSON 而不是二进制：' + text.slice(0, 300), res.status, path);
    }
    return res.blob();
  };

  /** GET 原始字节 → ArrayBuffer */
  api.getBuffer = async function (path, opts) {
    const res = await fetchWithTimeout(path, { method: 'GET', cache: 'no-store' }, opts && opts.timeoutMs);
    if (!res.ok) throw await readError(res, path);
    return res.arrayBuffer();
  };

  /** 不抛异常的探测 => { ok, status, data } | { ok:false, status, error } */
  api.tryPost = async function (path, body, opts) {
    try {
      const data = await api.postJson(path, body, opts);
      return { ok: true, status: 200, data: data };
    } catch (e) {
      return { ok: false, status: e.status || 0, error: e.message || String(e), err: e };
    }
  };
  api.tryGet = async function (path, opts) {
    try {
      const data = await api.getJson(path, opts);
      return { ok: true, status: 200, data: data };
    } catch (e) {
      return { ok: false, status: e.status || 0, error: e.message || String(e), err: e };
    }
  };

  // ---------------- 业务便捷封装 ----------------
  api.health = function () { return api.getJson('/api/health', { timeoutMs: 8000 }); };
  api.config = function () { return api.getJson('/api/config'); };
  api.scan = function () { return api.postJson('/api/scan', {}, { timeoutMs: 60000 }); };
  api.fsList = function (path) {
    return api.getJson('/api/fs/list?path=' + encodeURIComponent(path));
  };
  api.fsStat = function (path) {
    return api.getJson('/api/fs/stat?path=' + encodeURIComponent(path));
  };
  api.fsBuffer = function (path) {
    return api.getBuffer('/api/fs/file?path=' + encodeURIComponent(path), { timeoutMs: 120000 });
  };
  api.fsSave = function (path, bytes) {
    return api.postJson('/api/fs/file', { path: path, base64: U.bytesToBase64(bytes) });
  };
  api.shpCompose8dir = function (opts) {
    return api.postJson('/api/shp/compose-8dir', opts || {}, { timeoutMs: 600000 });
  };
  api.shpMakeAlpha = function (opts) {
    return api.postJson('/api/shp/make-alpha', opts || {}, { timeoutMs: 600000 });
  };
  api.artAnimIni = function (opts) {
    return api.postJson('/api/unit/art-ini', Object.assign({ mode: 'anim' }, opts || {}));
  };
  api.shpInfo = function (path) { return api.postJson('/api/shp/info', { path: path }); };
  api.shpFrameBlob = function (path, index, palette) {
    return api.postBlob('/api/shp/frame', { path: path, index: index, palette: palette || undefined }, { timeoutMs: 60000 });
  };
  api.shpSave = function (opts) {
    return api.postJson('/api/shp/save', opts || {}, { timeoutMs: 600000 });
  };
  api.shpSaveFrame = function (path, index, pixels) {
    return api.postJson('/api/shp/save-frame', {
      path: path, index: index, pixelsBase64: U.bytesToBase64(pixels),
    }, { timeoutMs: 60000 });
  };
  api.shpEdit = function (path, ops) {
    return api.postJson('/api/shp/edit', { path: path, ops: ops }, { timeoutMs: 60000 });
  };
  api.shpExportPng = function (path, outDir, palette) {
    const body = { path: path };
    if (outDir) body.outDir = outDir;
    if (palette) body.palette = palette;
    return api.postJson('/api/shp/export-png', body, { timeoutMs: 120000 });
  };
  api.shpNew = function (outPath, width, height, frameCount) {
    return api.postJson('/api/shp/new', { outPath: outPath, width: width, height: height, frameCount: frameCount }, { timeoutMs: 60000 });
  };
  api.palInfo = function (path) { return api.postJson('/api/pal/info', { path: path }); };
  api.palSave = function (path, colors) { return api.postJson('/api/pal/save', { path: path, colors: colors }); };
  api.palBuiltin = function () { return api.getJson('/api/pal/builtin', { timeoutMs: 20000 }); };

  // --- 调色板工具（Palette Studio 能力整合） ---
  /** 自动识别色盘里的动画色带（单调渐变段） */
  api.palAnalyze = function (opts) { return api.postJson('/api/pal/analyze', opts || {}, { timeoutMs: 30000 }); };
  /** 批量调色：亮度/对比度/饱和度/色相/伽马（不落盘，返回新颜色） */
  api.palBatch = function (opts) { return api.postJson('/api/pal/batch', opts || {}, { timeoutMs: 60000 }); };
  /** 生成渐变（对应 Palette Studio 的 Tools → Gradient） */
  api.palGradient = function (opts) { return api.postJson('/api/pal/gradient', opts || {}, { timeoutMs: 60000 }); };
  /** 查找最近色 */
  api.palFind = function (opts) { return api.postJson('/api/pal/find', opts || {}, { timeoutMs: 30000 }); };
  /** 合并颜色 */
  api.palMerge = function (opts) { return api.postJson('/api/pal/merge', opts || {}, { timeoutMs: 60000 }); };
  /** 比较两张调色板 */
  api.palDiff = function (opts) { return api.postJson('/api/pal/diff', opts || {}, { timeoutMs: 30000 }); };
  /** 动画帧计划（帧数 + 逐帧偏移表，前端预览直接用） */
  api.palAnimPlan = function (animations) {
    return api.postJson('/api/pal/anim/plan', { animations: animations }, { timeoutMs: 30000 });
  };
  /** 导出调色板动画的 art.ini 段（+ 可选 JSON 存档） */
  api.palAnimExport = function (opts) { return api.postJson('/api/pal/anim/export', opts || {}, { timeoutMs: 30000 }); };
  api.vxlInfo = function (path) { return api.postJson('/api/vxl/info', { path: path }, { timeoutMs: 120000 }); };
  api.vxlNew = function (outPath, width, height, depth, name) {
    return api.postJson('/api/vxl/new', {
      outPath: outPath,
      width: width,
      height: height,
      depth: depth,
      name: name || 'Body',
    }, { timeoutMs: 120000 });
  };
  api.vxlGrid = function (path, section) {
    return api.postJson('/api/vxl/grid', { path: path, section: section || 0 }, { timeoutMs: 120000 });
  };
  api.vxlSaveAs = function (path, outPath) {
    return api.postJson('/api/vxl/save-as', { path: path, outPath: outPath }, { timeoutMs: 120000 });
  };
  api.vxlEdit = function (path, ops) {
    return api.postJson('/api/vxl/edit', { path: path, ops: ops }, { timeoutMs: 120000 });
  };
  api.hvaExport = function (vxlPath, outPath, frameCount) {
    return api.postJson('/api/hva/export', { vxlPath: vxlPath, outPath: outPath, frameCount: frameCount || 1 }, { timeoutMs: 60000 });
  };
  api.hvaInfo = function (path) { return api.postJson('/api/hva/info', { path: path }, { timeoutMs: 60000 }); };
  api.renderAnim = function (opts) {
    return api.postJson('/api/vxl/render-anim', opts || {}, { timeoutMs: 600000 });
  };
  api.unitArtIni = function (opts) {
    return api.postJson('/api/unit/art-ini', opts || {}, { timeoutMs: 60000 });
  };
  api.hvaSave = function (path, sectionNames, frames) {
    return api.postJson('/api/hva/save', { path: path, sectionNames: sectionNames, frames: frames }, { timeoutMs: 60000 });
  };
  api.hvaSaveAs = function (path, outPath) {
    return api.postJson('/api/hva/save-as', { path: path, outPath: outPath }, { timeoutMs: 60000 });
  };
  api.mixCreate = function (outPath, files, opts) {
    return api.postJson('/api/mix/create', Object.assign({ outPath: outPath, files: files }, opts || {}), { timeoutMs: 180000 });
  };

  // ---- Cameo（建造栏图标）----
  api.cameoPreset = function () { return api.getJson('/api/cameo/preset'); };
  api.cameoMake = function (opts) {
    return api.postJson('/api/cameo/make', opts || {}, { timeoutMs: 120000 });
  };
  api.cameoBatch = function (opts) {
    return api.postJson('/api/cameo/batch', opts || {}, { timeoutMs: 600000 });
  };

  // ---------------- 共享调色板 ----------------
  const palette = {
    /** 拉取内置调色板列表（缓存） */
    ensureBuiltin: async function (force) {
      if (RA2.state.palettes.length && !force) return RA2.state.palettes;
      const data = await api.palBuiltin();
      RA2.state.palettes = (data && data.palettes) || [];
      return RA2.state.palettes;
    },

    /**
     * 强制重新拉取调色板列表（新建的 .pal 立刻可见）。
     * 同时重拉 scan，因为 SHP/VXL 面板的"样本"项来自 scan。
     */
    reload: async function () {
      const tasks = [palette.ensureBuiltin(true)];
      if (RA2.ensureScan) tasks.push(RA2.ensureScan(true));
      await Promise.all(tasks);
      return RA2.state.palettes || [];
    },

    /**
     * 在 <select> 旁边插一个「↻ 重新载入」按钮。
     * @param {HTMLSelectElement} sel  调色板下拉
     * @param {Function} onAfter       刷新成功后的回调（通常重新 fillSelect）
     * @param {Object} [opts]          { label, title }
     */
    refreshButton: function (sel, onAfter, opts) {
      if (!sel || sel.dataset.palRefresh === '1') return null;
      sel.dataset.palRefresh = '1';
      const o = opts || {};
      const btn = U.h('button', {
        class: 'btn sm pal-refresh',
        type: 'button',
        title: o.title || '重新载入调色板列表（新建的 .pal 会立刻出现，不用重启软件）',
        text: o.label || '↻ 刷新',
      });
      // 用 flex 行包住 select + 按钮，保证同一行
      if (sel.parentNode && !sel.parentNode.classList.contains('pal-refresh-row')) {
        const row = U.h('div', { class: 'pal-refresh-row' });
        sel.parentNode.insertBefore(row, sel);
        row.appendChild(sel);
        row.appendChild(btn);
      } else if (sel.parentNode) {
        sel.parentNode.appendChild(btn);
      }
      btn.addEventListener('click', async function () {
        if (btn.disabled) return;
        U.busy(btn, true, '…');
        try {
          const list = await palette.reload();
          if (onAfter) await onAfter();
          U.toast('调色板已重新载入（' + list.length + ' 个）', 'ok');
        } catch (e) {
          U.toast('重新载入失败：' + e.message, 'err');
        } finally {
          U.busy(btn, false);
        }
      });
      return btn;
    },

    /** 加载某个 .pal 到全局状态，返回 { path, rgb6 } */
    load: async function (path) {
      const data = await api.palInfo(path);
      const colors = data.colors || [];
      const rgb6 = new Array(256);
      for (let i = 0; i < 256; i++) {
        const c = colors[i] || { r: 0, g: 0, b: 0 };
        rgb6[i] = [c.r | 0, c.g | 0, c.b | 0];
      }
      RA2.state.palette = { path: path, rgb6: rgb6 };
      RA2.state.palettePath = path;
      RA2.state.lut = RA2.Codec.paletteToRgba(rgb6);
      RA2.bus.emit('palette', RA2.state.palette);
      return RA2.state.palette;
    },

    /** 直接设置颜色（本地编辑后即时生效，不需要重新请求） */
    setColors: function (rgb6) {
      if (!RA2.state.palette) RA2.state.palette = { path: RA2.state.palettePath, rgb6: rgb6 };
      else RA2.state.palette.rgb6 = rgb6;
      RA2.state.lut = RA2.Codec.paletteToRgba(rgb6);
      RA2.bus.emit('palette', RA2.state.palette);
    },

    lut: function () {
      if (!RA2.state.lut) RA2.state.lut = RA2.Codec.paletteToRgba(emptyRgb6());
      return RA2.state.lut;
    },

    rgb6: function () {
      return (RA2.state.palette && RA2.state.palette.rgb6) || emptyRgb6();
    },

    /** 默认调色板候选：scan 里的 pal / 内置 unittem */
    pickDefault: function () {
      const samples = (RA2.state.scan && RA2.state.scan.samples) || {};
      const pals = samples.pal || [];
      const unittem = pals.filter(function (p) { return /unittem\.pal$/i.test(p); })[0];
      if (unittem) return unittem;
      if (pals.length) return pals[0];
      const builtin = RA2.state.palettes || [];
      const b = builtin.filter(function (p) { return /unittem\.pal$/i.test(p.path); })[0];
      if (b) return b.path;
      return builtin.length ? builtin[0].path : '';
    },

    /** 把可用调色板填进 <select>，尽量保留当前选择 */
    fillSelect: function (sel, preferred) {
      if (!sel) return;
      const seen = {};
      const items = [];
      const s = RA2.state.scan && RA2.state.scan.samples;
      const samplePals = (s && s.pal) || [];
      for (const p of samplePals) {
        if (!seen[p]) { seen[p] = 1; items.push({ label: '样本 · ' + U.basename(p), value: p }); }
      }
      for (const p of RA2.state.palettes || []) {
        const key = p.path;
        if (!seen[key]) { seen[key] = 1; items.push({ label: '内置 · ' + p.name, value: p.path }); }
      }
      const keep = preferred || sel.value || RA2.state.palettePath || palette.pickDefault();
      sel.innerHTML = '';
      if (!items.length) {
        sel.appendChild(U.h('option', { value: '', text: '（未发现 .pal 文件）' }));
        return;
      }
      for (const it of items) {
        sel.appendChild(U.h('option', { value: it.value, text: it.label }));
      }
      if (keep && seen[keep]) sel.value = keep;
      else sel.value = items[0].value;
    },
  };

  function emptyRgb6() {
    const a = new Array(256);
    for (let i = 0; i < 256; i++) a[i] = [0, 0, 0];
    return a;
  }

  api.palette = palette;
  RA2.api = api;
})(window.RA2 = window.RA2 || {});
