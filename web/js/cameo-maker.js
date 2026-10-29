/* =========================================================================
   cameo-maker.js — 建造栏图标（cameo）制作面板
   ---------------------------------------------------------------------------
   把任意图片整理成 RA2/YR 的 60×48 cameo：
     裁透明边 → 最近邻缩放 → 居中 → 可选底色/边框 → 量化 → SHP 或 PCX
   后端接口：/api/cameo/preset、/api/cameo/make、/api/cameo/batch
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

  let preset = null;
  let previewUrl = '';

  function el(id) { return document.getElementById(id); }

  const dom = {};

  // ---------------------------------------------------------------------
  // 初始化
  // ---------------------------------------------------------------------
  async function init() {
    dom.src = el('cameo-src');
    dom.out = el('cameo-out');
    dom.format = el('cameo-format');
    dom.fit = el('cameo-fit');
    dom.border = el('cameo-border');
    dom.pad = el('cameo-pad');
    dom.bgOn = el('cameo-bg-enable');
    dom.bg = el('cameo-bg');
    dom.pal = el('cameo-pal');
    dom.make = el('cameo-make');
    dom.batch = el('cameo-batch');
    dom.pick = el('cameo-pick');
    dom.preview = el('cameo-preview');
    dom.previewWrap = el('cameo-preview-wrap');
    dom.size = el('cameo-size');
    dom.log = el('cameo-log');
    if (!dom.make || !dom.src) return;

    dom.make.addEventListener('click', function () { run(dom.make); });
    dom.batch.addEventListener('click', function () { runBatch(dom.batch); });
    if (dom.pick) dom.pick.addEventListener('click', openPicker);
    dom.bgOn.addEventListener('change', function () {
      dom.bg.disabled = !dom.bgOn.checked;
    });
    dom.bg.disabled = !dom.bgOn.checked;

    await loadPreset();
  }

  async function loadPreset() {
    try {
      preset = await api.cameoPreset();
      if (dom.size) dom.size.textContent = preset.width + '×' + preset.height;
    } catch (e) {
      preset = null;
      log('读取 cameo 预设失败：' + e.message, 'err');
    }
    await fillPalettes();
  }

  /** 调色板下拉：优先 cameo.pal，其次接口给的默认路径，最后第一个可用项 */
  async function fillPalettes() {
    const sel = dom.pal;
    if (!sel) return;
    let list = [];
    try {
      list = await api.palette.ensureBuiltin() || [];
    } catch (e) {
      list = [];
    }
    const opts = [];
    const seen = {};
    const push = function (value, label) {
      if (!value || seen[value]) return;
      seen[value] = 1;
      opts.push({ value: value, label: label });
    };
    // 1) 名字里带 cameo 的内置调色板（RA2 / TS 都有）
    list.forEach(function (p) {
      if (/cameo\.pal$/i.test(p.path)) push(p.path, 'cameo · ' + (p.name || U.basename(p.path)));
    });
    // 2) 后端给的默认路径（可能不在扫描目录里）
    if (preset && preset.palettePath) push(preset.palettePath, '默认 · ' + U.basename(preset.palettePath));
    // 3) 其它调色板兜底
    list.forEach(function (p) {
      push(p.path, '内置 · ' + (p.name || U.basename(p.path)));
    });

    sel.innerHTML = '';
    if (!opts.length) {
      sel.appendChild(U.h('option', { value: '', text: '（未发现 .pal 文件）' }));
      return;
    }
    opts.forEach(function (o) {
      sel.appendChild(U.h('option', { value: o.value, text: o.label }));
    });
    sel.value = opts[0].value;
    // 「↻ 重新载入调色板」：新建的 .pal 不用重启
    api.palette.refreshButton(sel, function () { return fillPalettes(); });
  }

  // ---------------------------------------------------------------------
  // 日志 / 预览
  // ---------------------------------------------------------------------
  function log(msg, cls) {
    if (!dom.log) return;
    U.log(dom.log, msg, cls);
  }

  async function showPreview(path) {
    if (!path || !dom.preview || !dom.previewWrap) return;
    try {
      const buf = await api.fsBuffer(path);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(new Blob([buf], { type: 'image/png' }));
      dom.preview.src = previewUrl;
      dom.previewWrap.classList.remove('hidden');
    } catch (e) {
      log('预览加载失败：' + e.message, 'warn');
    }
  }

  // ---------------------------------------------------------------------
  // 参数收集
  // ---------------------------------------------------------------------
  function baseParams() {
    const body = {
      format: dom.format.value,
      fit: dom.fit.value,
      border: dom.border.value,
      padding: Number(dom.pad.value || 0),
      palettePath: dom.pal.value || undefined,
      preview: true,
    };
    if (dom.bgOn.checked) body.bgColor = dom.bg.value;
    return body;
  }

  function describe(r) {
    const parts = [
      r.format.toUpperCase(),
      r.width + '×' + r.height,
      U.fmtBytes(r.bytes),
      '用色 ' + r.colors,
      '缩放 ' + r.scale,
    ];
    return parts.join(' · ');
  }

  // ---------------------------------------------------------------------
  // 单张制作
  // ---------------------------------------------------------------------
  async function run(btn) {
    const imagePath = (dom.src.value || '').trim();
    if (!imagePath) {
      U.toast('先选择一张图片（点「浏览」或直接粘贴路径）', 'warn');
      return;
    }
    const body = Object.assign({ imagePath: imagePath }, baseParams());
    const outPath = (dom.out.value || '').trim();
    if (outPath) body.outPath = outPath;
    try {
      U.busy(btn, true, '制作中…');
      log('→ ' + imagePath);
      const r = await api.cameoMake(body);
      log('✔ 已生成 ' + r.outPath, 'ok');
      log('  ' + describe(r) + (r.transparentPixels ? ' · 透明像素 ' + r.transparentPixels : ''));
      if (r.trimmed && (r.trimmed.width !== r.source.width || r.trimmed.height !== r.source.height)) {
        log('  裁掉透明边：' + r.source.width + '×' + r.source.height + ' → ' + r.trimmed.width + '×' + r.trimmed.height);
      }
      if (r.hint) log('  ' + r.hint, 'warn');
      await showPreview(r.previewPath);
      U.toast('cameo 已生成', 'ok');
    } catch (e) {
      log('✘ ' + e.message, 'err');
      U.toast('制作失败：' + e.message, 'err');
    } finally {
      U.busy(btn, false);
    }
  }

  // ---------------------------------------------------------------------
  // 批量制作
  // ---------------------------------------------------------------------
  async function runBatch(btn) {
    const r = await U.formDialog('批量制作 Cameo', [
      { key: 'inputDir', label: '图片目录', placeholder: '例如 D:\\素材\\units' },
      { key: 'outDir', label: '输出目录', placeholder: '留空 = out/cameo/<目录名>' },
      { key: 'pattern', label: '文件名过滤', placeholder: '可选，例如 all_' },
    ]);
    if (!r) return;
    const inputDir = (r.inputDir || '').trim();
    if (!inputDir) {
      U.toast('需要图片目录', 'warn');
      return;
    }
    const body = Object.assign({ inputDir: inputDir }, baseParams());
    if ((r.outDir || '').trim()) body.outDir = r.outDir.trim();
    if ((r.pattern || '').trim()) body.pattern = r.pattern.trim();
    // 批量不需要每张预览图，省一次写盘
    body.preview = false;

    try {
      U.busy(btn, true, '批量中…');
      log('→ 批量：' + inputDir);
      const res = await api.cameoBatch(body);
      log('✔ ' + res.succeeded + '/' + res.total + ' 成功，失败 ' + res.failed + ' → ' + res.outDir,
        res.failed ? 'warn' : 'ok');
      res.results.filter(function (x) { return !x.ok; }).slice(0, 8).forEach(function (x) {
        log('  ✘ ' + U.basename(x.src) + '：' + x.error, 'err');
      });
      U.toast('批量完成：' + res.succeeded + ' 张', res.failed ? 'warn' : 'ok');
    } catch (e) {
      log('✘ ' + e.message, 'err');
      U.toast('批量失败：' + e.message, 'err');
    } finally {
      U.busy(btn, false);
    }
  }

  // ---------------------------------------------------------------------
  // 图片选择器（复用 FileBrowser，只列图片格式）
  // ---------------------------------------------------------------------
  function openPicker() {
    const overlay = U.h('div', { class: 'modal-overlay' });
    const box = U.h('div', { class: 'modal-box', style: { width: '560px', maxWidth: '94vw' } });
    box.appendChild(U.h('div', { class: 'modal-title', text: '选择 cameo 源图' }));

    const pathRow = U.h('div', { class: 'modal-row' });
    pathRow.appendChild(U.h('label', { text: '目录' }));
    const pathInput = U.h('input', {
      type: 'text',
      placeholder: '粘贴目录路径后回车进入',
      value: U.dirname((dom.src.value || '').trim()) || '',
    });
    pathRow.appendChild(pathInput);
    box.appendChild(pathRow);

    const host = U.h('div', { style: { height: '400px', overflow: 'auto' } });
    box.appendChild(host);

    const btns = U.h('div', { class: 'modal-btns' });
    const cancel = U.h('button', { class: 'btn', text: '取消' });
    btns.appendChild(cancel);
    box.appendChild(btns);

    overlay.appendChild(box);
    document.body.appendChild(overlay);

    let browser = null;
    const startDir = pathInput.value.trim();
    browser = RA2.FileBrowser.create(host, {
      kinds: ['png', 'bmp', 'tga', 'pcx'],
      showDir: true,
      dir: /[\\/]/.test(startDir) ? startDir : '',
      onPick: function (p) {
        dom.src.value = p;
        overlay.remove();
        U.toast('已选择：' + U.basename(p), 'ok');
      },
    });

    pathInput.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      const v = pathInput.value.trim();
      if (v && browser) browser.loadDir(v);
    });
    cancel.addEventListener('click', function () { overlay.remove(); });
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) overlay.remove();
    });
    setTimeout(function () { pathInput.focus(); }, 30);
  }

  RA2.cameoMaker = { init: init, showPicker: openPicker };

  // 脚本在 body 末尾加载，DOM 已就绪，直接初始化
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window.RA2 = window.RA2 || {});
