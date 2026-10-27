/* =========================================================================
   style-maker.js — 风格取样器

   做什么：
     从参考素材提取「画风指纹」（亮度/饱和度/色相/抖动/色数），
     再套到新素材上，让 AI 生成的素材更容易融入目标 MOD 的画风。

   流程：
     ① 选参考图 → 分析 → 看到指纹数据 → 保存成风格
     ② 选目标图 + 选风格 → 应用 → 对比预览（左原图 / 右处理后）

   局限（面板上也会写）：
     · 能对齐颜色/明暗/颗粒感，不能对齐笔触与形体
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

  const P = {
    inited: false,
    busy: false,
    profile: null,      // 当前分析出的指纹
    styles: [],         // 已保存的风格
    resultPath: null,   // 上次应用结果的 PNG 路径
    resultStats: null,
  };

  function init() {
    if (P.inited) return;
    P.inited = true;
    bind();
    refreshStyles();
  }

  function bind() {
    const byId = (id) => U.el(id);
    if (byId('style-analyze')) byId('style-analyze').addEventListener('click', doAnalyze);
    if (byId('style-save')) byId('style-save').addEventListener('click', doSave);
    if (byId('style-apply')) byId('style-apply').addEventListener('click', doApply);
    if (byId('style-refresh')) byId('style-refresh').addEventListener('click', refreshStyles);
    if (byId('style-browse-ref')) byId('style-browse-ref').addEventListener('click', function () {
      pickInto('style-ref-path', '参考图路径');
    });
    if (byId('style-browse-target')) byId('style-browse-target').addEventListener('click', function () {
      pickInto('style-target-path', '目标图路径');
    });
  }

  /** 用一个简单的路径输入（后端读盘，前端不需要文件对象） */
  function pickInto(inputId, title) {
    U.formDialog(title, [
      { key: 'path', label: '文件路径', value: U.el(inputId) ? U.el(inputId).value : 'out/', placeholder: 'PNG/BMP/TGA/PCX 绝对或相对路径' },
    ]).then(function (form) {
      if (form && form.path && U.el(inputId)) U.el(inputId).value = String(form.path).trim();
    });
  }

  async function refreshStyles() {
    try {
      const res = await api.getJson('/api/style/list');
      P.styles = res.items || [];
      renderStyleList();
    } catch (e) {
      U.log(U.el('style-log'), '读取风格列表失败：' + e.message, 'err');
    }
  }

  function renderStyleList() {
    const host = U.el('style-list');
    if (!host) return;
    host.innerHTML = '';
    if (!P.styles.length) {
      host.innerHTML = '<div class="dim" style="padding:8px">还没有保存的风格。分析一张参考图后点「保存风格」。</div>';
      return;
    }
    for (const s of P.styles) {
      const row = document.createElement('button');
      row.className = 'file-row';
      row.innerHTML =
        '<span class="file-name">' + U.escapeHtml(s.name) + '</span>' +
        '<span class="file-meta">亮度 ' + Number(s.luminance).toFixed(0) +
        ' / 饱和 ' + Number(s.saturation).toFixed(2) +
        ' / ' + s.colorCount + ' 色</span>';
      row.addEventListener('click', function () {
        if (U.el('style-id')) U.el('style-id').value = s.id;
        U.toast('已选风格：' + s.name, 'ok');
      });
      host.appendChild(row);
    }
  }

  async function doAnalyze() {
    const path = U.el('style-ref-path') ? String(U.el('style-ref-path').value || '').trim() : '';
    if (!path) return U.toast('先填参考图路径', 'warn');
    if (P.busy) return;
    P.busy = true;
    try {
      const res = await api.postJson('/api/style/analyze', {
        imagePath: path,
        name: U.el('style-name') ? String(U.el('style-name').value || '').trim() : '',
      }, { timeoutMs: 120000 });
      P.profile = res.profile;
      renderProfile(res.profile);
      showImage('style-ref-canvas', path);
      U.log(U.el('style-log'), '分析完成：亮度 ' + res.profile.luminance.mean.toFixed(1) +
        '± ' + res.profile.luminance.std.toFixed(1) +
        '，饱和 ' + res.profile.saturation.mean.toFixed(2) +
        '，色数 ' + res.profile.craft.colorCount, 'ok');
      // 顺手填默认风格 ID
      if (U.el('style-id') && !U.el('style-id').value) {
        U.el('style-id').value = 'style-' + Date.now().toString().slice(-6);
      }
    } catch (e) {
      U.log(U.el('style-log'), '分析失败：' + e.message, 'err');
      U.toast('分析失败：' + e.message, 'err');
    } finally {
      P.busy = false;
    }
  }

  async function doSave() {
    if (!P.profile) return U.toast('先分析一张参考图', 'warn');
    const id = U.el('style-id') ? String(U.el('style-id').value || '').trim() : '';
    if (!id) return U.toast('先填风格 ID', 'warn');
    try {
      await api.postJson('/api/style/save', { id, profile: P.profile });
      U.log(U.el('style-log'), '风格已保存：' + id, 'ok');
      U.toast('风格已保存', 'ok');
      await refreshStyles();
    } catch (e) {
      U.log(U.el('style-log'), '保存失败：' + e.message, 'err');
      U.toast('保存失败：' + e.message, 'err');
    }
  }

  async function doApply() {
    const path = U.el('style-target-path') ? String(U.el('style-target-path').value || '').trim() : '';
    const styleId = U.el('style-id') ? String(U.el('style-id').value || '').trim() : '';
    if (!path) return U.toast('先填目标图路径', 'warn');
    if (!styleId) return U.toast('先填风格 ID（或分析后保存）', 'warn');
    if (P.busy) return;
    P.busy = true;
    try {
      const res = await api.postJson('/api/style/apply', {
        imagePath: path,
        styleId,
        toShp: U.el('style-to-shp') ? U.el('style-to-shp').checked : false,
        pixelize: U.el('style-pixelize') ? U.el('style-pixelize').checked : false,
        pixelPreset: U.el('style-pixel-preset') ? U.el('style-pixel-preset').value : 'medium',
        strength: U.el('style-strength') ? Number(U.el('style-strength').value) / 100 : 1,
      }, { timeoutMs: 180000 });
      P.resultPath = res.outPath;
      P.resultStats = res.stats;
      showImage('style-target-canvas', path);
      showImage('style-result-canvas', res.outPath);
      renderStats(res.stats);
      const pxInfo = res.pixelStats ? ('；像素化 ' + res.pixelStats.colorsBefore + '→' + res.pixelStats.colorsAfter + ' 色，描边 ' + res.pixelStats.outlinePixels) : '';
      U.log(U.el('style-log'), '已应用：亮度 ' + res.stats.luminanceBefore.toFixed(1) + ' → ' +
        res.stats.luminanceAfter.toFixed(1) + '，饱和 ' + res.stats.saturationBefore.toFixed(2) + ' → ' +
        res.stats.saturationAfter.toFixed(2) + pxInfo + (res.shpPath ? '；SHP：' + res.shpPath : ''), 'ok');
      U.toast('已应用风格', 'ok');
    } catch (e) {
      U.log(U.el('style-log'), '应用失败：' + e.message, 'err');
      U.toast('应用失败：' + e.message, 'err');
    } finally {
      P.busy = false;
    }
  }

  /** 指纹数据表格 */
  function renderProfile(prof) {
    const host = U.el('style-profile');
    if (!host) return;
    const rows = [
      ['采样像素', prof.sampledPixels],
      ['平均亮度', prof.luminance.mean.toFixed(1) + ' ± ' + prof.luminance.std.toFixed(1)],
      ['亮度范围', prof.luminance.min.toFixed(0) + ' ~ ' + prof.luminance.max.toFixed(0)],
      ['平均饱和度', prof.saturation.mean.toFixed(2) + ' ± ' + prof.saturation.std.toFixed(2)],
      ['主导色相', (prof.hue.dominant || []).map(function (h) { return h + '°'; }).join(' / ') || '—'],
      ['色相离散', prof.hue.spread.toFixed(2) + '（0 集中 / 1 分散）'],
      ['不同颜色', prof.craft.colorCount + ' 色'],
      ['抖动强度', prof.craft.dithering.toFixed(2)],
      ['边缘锐度', prof.craft.edgeSharpness.toFixed(2)],
      ['暗部占比', (prof.craft.darkRatio * 100).toFixed(0) + '%'],
      ['高光占比', (prof.craft.brightRatio * 100).toFixed(0) + '%'],
    ];
    host.innerHTML = rows.map(function (r) {
      return '<div class="kv-row"><span class="k">' + r[0] + '</span><span class="v">' + r[1] + '</span></div>';
    }).join('');
  }

  function renderStats(st) {
    const host = U.el('style-stats');
    if (!host) return;
    host.innerHTML =
      '<div class="kv-row"><span class="k">亮度</span><span class="v">' +
      st.luminanceBefore.toFixed(1) + ' → ' + st.luminanceAfter.toFixed(1) + '</span></div>' +
      '<div class="kv-row"><span class="k">饱和度</span><span class="v">' +
      st.saturationBefore.toFixed(2) + ' → ' + st.saturationAfter.toFixed(2) + '</span></div>';
  }

  function showImage(canvasId, path) {
    const c = U.el(canvasId);
    if (!c) return;
    const img = new Image();
    img.onload = function () {
      const scale = Math.max(1, Math.min(6, Math.floor(Math.min(c.width / img.naturalWidth, c.height / img.naturalHeight))));
      c.width = img.naturalWidth * scale;
      c.height = img.naturalHeight * scale;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
    };
    img.src = '/api/fs/file?path=' + encodeURIComponent(path) + '&t=' + Date.now();
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.style = { init: init, state: P, refresh: refreshStyles };
})(window.RA2 = window.RA2 || {});
