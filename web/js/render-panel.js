/* =========================================================================
   render-panel.js — VXL + HVA + 调色板 → 8 方向渲染出图
   依赖后端 /api/vxl/render、/api/vxl/render-8、/api/vxl/to-shp
   （render-engine 队友实现中，未就绪时给出明确提示，表单保持可用）
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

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

  const R = {
    inited: false,
    busy: false,
    lastUrls: [],
    /** 最近一次导出成功后的绝对路径（供「打开文件夹」使用） */
    lastOut: '',
  };
  let D = null;

  function init() {
    if (R.inited) return;
    R.inited = true;
    D = {
      vxl: U.el('render-vxl'),
      hva: U.el('render-hva'),
      vpl: U.el('render-vpl'),
      pal: U.el('render-pal'),
      frame: U.el('render-frame'),
      scale: U.el('render-scale'),
      direction: U.el('render-direction'),
      out: U.el('render-out'),
      one: U.el('render-one'),
      eight: U.el('render-eight'),
      exportShp: U.el('render-export'),
      exportPng: U.el('render-export-png'),
      artIni: U.el('render-art-ini'),
      animBtn: U.el('render-anim'),
      animIni: U.el('render-anim-ini'),
      reveal: U.el('render-reveal'),
      dirs: U.el('render-dirs'),
      main: U.el('render-main'),
      log: U.el('render-log'),
      hint: U.el('render-hint'),
    };

    // 方向下拉
    if (D.direction) {
      U.clear(D.direction);
      for (const d of DIRS) {
        D.direction.appendChild(U.h('option', { value: d.key, text: d.label + '（' + d.key + '）' }));
      }
      D.direction.value = 'S';
    }

    if (D.one) D.one.addEventListener('click', function () { renderOne(); });
    if (D.eight) D.eight.addEventListener('click', function () { renderEight(); });
    if (D.exportShp) D.exportShp.addEventListener('click', function () { exportShp(); });
    if (D.exportPng) D.exportPng.addEventListener('click', function () { exportPngFrames(); });
    if (D.artIni) D.artIni.addEventListener('click', function () { genArtIni(); });
    if (D.animBtn) D.animBtn.addEventListener('click', function () { renderAnimation(); });
    if (D.animIni) D.animIni.addEventListener('click', function () { genAnimIni(); });
    if (D.reveal) D.reveal.addEventListener('click', function () { revealOutput(); });
    // 选择 VXL 时自动填输出路径（out/<模型名>.shp）
    if (D.vxl) {
      D.vxl.addEventListener('change', function () {
        const v = D.vxl.value;
        if (!v || !D.out) return;
        const stem = U.basename(v).replace(/\.[^.]+$/, '');
        D.out.value = 'out/' + stem + '.shp';
      });
    }

    fillSelects();
    renderDirPlaceholders();
    U.log(D.log, '就绪。选择 VXL / HVA / 调色板后渲染。');
  }

  function fillSelects() {
    const samples = (RA2.state.scan && RA2.state.scan.samples) || {};
    fill(D.vxl, (samples.vxl || []).map(function (p) { return { value: p, label: U.basename(p) }; }), false);
    fill(D.hva, (samples.hva || []).map(function (p) { return { value: p, label: U.basename(p) }; }), true);
    fill(D.vpl, (samples.vpl || []).map(function (p) { return { value: p, label: U.basename(p) }; }), true);

    const palItems = [];
    for (const p of samples.pal || []) palItems.push({ value: p, label: '样本 · ' + U.basename(p) });
    for (const p of RA2.state.palettes || []) palItems.push({ value: p.path, label: '内置 · ' + p.name });
    if (RA2.state.palettePath) {
      // 确保当前全局调色板在列表中
      const has = palItems.some(function (it) { return it.value === RA2.state.palettePath; });
      if (!has) palItems.unshift({ value: RA2.state.palettePath, label: '当前 · ' + U.basename(RA2.state.palettePath) });
    }
    fill(D.pal, palItems, false);

    if (D.pal && RA2.state.palettePath) D.pal.value = RA2.state.palettePath;
    // 「↻ 重新载入调色板」：新建的 .pal 不用重启
    api.palette.refreshButton(D.pal, function () { fillSelects(); });

    // 若用户已在其它面板加载过文件，默认带上
    if (D.vxl) {
      const loadedVxl = (RA2.modules.vxl && RA2.modules.vxl.state.path) || '';
      if (loadedVxl) {
        const opt = Array.prototype.slice.call(D.vxl.options).filter(function (o) { return o.value === loadedVxl; })[0];
        if (!opt) D.vxl.appendChild(U.h('option', { value: loadedVxl, text: U.basename(loadedVxl) + '（已加载）' }));
        D.vxl.value = loadedVxl;
      }
    }
    if (D.hva) {
      const loadedHva = (RA2.modules.hva && RA2.modules.hva.state.path) || '';
      if (loadedHva) {
        const opt = Array.prototype.slice.call(D.hva.options).filter(function (o) { return o.value === loadedHva; })[0];
        if (!opt) D.hva.appendChild(U.h('option', { value: loadedHva, text: U.basename(loadedHva) + '（已加载）' }));
        D.hva.value = loadedHva;
      }
    }
  }

  function fill(sel, items, allowEmpty) {
    if (!sel) return;
    U.clear(sel);
    if (allowEmpty) sel.appendChild(U.h('option', { value: '', text: '（不使用）' }));
    if (!items.length) {
      if (!allowEmpty) sel.appendChild(U.h('option', { value: '', text: '（未发现文件）' }));
      return;
    }
    for (const it of items) sel.appendChild(U.h('option', { value: it.value, text: it.label }));
    if (!allowEmpty) sel.value = items[0].value;
  }

  function params(extra) {
    const p = {
      path: D.vxl ? D.vxl.value : '',
      palettePath: (D.pal && D.pal.value) || undefined,
      scale: D.scale ? Number(D.scale.value) || 2 : 2,
    };
    if (D.hva && D.hva.value) p.hvaPath = D.hva.value;
    if (D.vpl && D.vpl.value) p.vplPath = D.vpl.value;
    const fr = D.frame ? Number(D.frame.value) : 0;
    if (fr > 0) p.frame = fr;
    return Object.assign(p, extra || {});
  }

  function checkPath() {
    const p = D.vxl ? D.vxl.value : '';
    if (!p) {
      U.toast('请先选择一个 VXL 模型（总览页扫描结果为空时，请用 VXL 页签加载文件）', 'warn');
      return false;
    }
    return true;
  }

  function setHint(msg) {
    if (D.hint) D.hint.textContent = msg || '—';
  }

  // ---------------- 单方向渲染 ----------------
  async function renderOne() {
    if (R.busy || !checkPath()) return;
    const dir = (D.direction && D.direction.value) || 'S';
    R.busy = true;
    U.busy(D.one, true, '渲染中…');
    setHint('渲染 ' + dir + ' …');
    U.log(D.log, '请求 /api/vxl/render direction=' + dir + ' …');
    try {
      const blob = await api.postBlob('/api/vxl/render', params({ direction: dir }), { timeoutMs: 180000 });
      showMainBlob(blob, dir);
      U.log(D.log, '渲染成功：' + dir + ' · ' + U.fmtBytes(blob.size), 'ok');
      setHint(dir + ' 渲染完成');
    } catch (e) {
      handleRenderError(e, '/api/vxl/render');
    } finally {
      R.busy = false;
      U.busy(D.one, false);
    }
  }

  // ---------------- 8 方向渲染 ----------------
  async function renderEight() {
    if (R.busy || !checkPath()) return;
    R.busy = true;
    U.busy(D.eight, true, '渲染中…');
    setHint('渲染 8 方向…');
    U.log(D.log, '请求 /api/vxl/render-8 …');
    try {
      const res = await api.tryPost('/api/vxl/render-8', params(), { timeoutMs: 240000 });
      if (!res.ok) {
        if (api.isMissing(res.err)) {
          U.log(D.log, '/api/vxl/render-8 尚未接入（render-engine 队友实现中）', 'warn');
          setHint('渲染引擎未接入');
          renderDirPlaceholders('待接入');
          if (D.main) {
            U.clear(D.main);
            D.main.appendChild(U.h('div', { class: 'hint', html: '后端渲染接口尚未接入：<span class="mono">/api/vxl/render-8</span><br />表单参数已就绪，接口上线后即可出图。' }));
          }
        } else {
          U.log(D.log, '渲染失败：' + res.error, 'err');
          setHint('渲染失败');
          if (D.main) {
            U.clear(D.main);
            D.main.appendChild(U.h('div', { class: 'hint', style: { color: 'var(--red)' }, text: '渲染失败：' + res.error }));
          }
        }
        return;
      }
      const frames = (res.data && res.data.frames) || [];
      if (!frames.length) {
        U.log(D.log, '后端返回空 frames', 'warn');
        return;
      }
      clearUrls();
      U.clear(D.dirs);
      frames.forEach(function (f, i) {
        const src = String(f.png || '');
        const dataUrl = src.indexOf('data:') === 0 ? src : 'data:image/png;base64,' + src;
        const label = f.name || (DIRS[i] && DIRS[i].label) || ('方向 ' + i);
        const img = U.h('img', { src: dataUrl, alt: label });
        const cell = U.h('div', { class: 'dir-cell' }, [
          U.h('div', { class: 'dl', text: label }), img,
        ]);
        cell.addEventListener('click', function () {
          if (D.main) {
            U.clear(D.main);
            D.main.appendChild(U.h('img', { src: dataUrl, alt: label }));
            D.main.appendChild(U.h('div', { class: 'mono dim', text: label }));
          }
        });
        D.dirs.appendChild(cell);
      });
      if (D.main && frames[0]) {
        const src = String(frames[0].png || '');
        const dataUrl = src.indexOf('data:') === 0 ? src : 'data:image/png;base64,' + src;
        U.clear(D.main);
        D.main.appendChild(U.h('img', { src: dataUrl, alt: DIRS[0].label }));
        D.main.appendChild(U.h('div', { class: 'mono dim', text: DIRS[0].label + '（点击上方缩略图切换）' }));
      }
      U.log(D.log, '8 方向渲染成功：' + frames.length + ' 张', 'ok');
      setHint('8 方向渲染完成');
    } catch (e) {
      handleRenderError(e, '/api/vxl/render-8');
    } finally {
      R.busy = false;
      U.busy(D.eight, false);
    }
  }

  // ---------------- 导出 8 方向 SHP ----------------
  async function exportShp() {
    if (R.busy || !checkPath()) return;
    const outPath = (D.out && D.out.value.trim()) || 'out/vxl-8dir.shp';
    R.busy = true;
    U.busy(D.exportShp, true, '导出中…');
    U.log(D.log, '请求 /api/vxl/to-shp → ' + outPath + ' …');
    try {
      const res = await api.tryPost('/api/vxl/to-shp', params({ outPath: outPath }), { timeoutMs: 300000 });
      if (!res.ok) {
        if (api.isMissing(res.err)) {
          U.log(D.log, '/api/vxl/to-shp 尚未接入（render-engine 队友实现中）', 'warn');
          setHint('导出接口未接入');
        } else {
          U.log(D.log, '导出失败：' + res.error, 'err');
          setHint('导出失败');
        }
        return;
      }
      const d = res.data || {};
      const saved = d.absolutePath || d.outPath || outPath;
      R.lastOut = saved;
      U.log(D.log, '导出成功：' + saved, 'ok');
      U.log(D.log, '  ' + (d.frameCount || '?') + ' 帧 · ' + (d.width || '?') + '×' + (d.height || '?') +
        ' · 可直接作为游戏 SHP 素材使用', 'ok');
      U.toast('已导出：' + saved, 'ok');
      setHint('已导出 ' + (d.frameCount || '?') + ' 帧 → ' + U.basename(saved));
    } catch (e) {
      handleRenderError(e, '/api/vxl/to-shp');
    } finally {
      R.busy = false;
      U.busy(D.exportShp, false);
    }
  }

  /** 把最近导出的 SHP 展开为 PNG 序列（方便游戏外预览/检查） */
  async function exportPngFrames() {
    if (!R.lastOut) {
      U.toast('请先「导出 8 方向 SHP」，再导出 PNG 序列', 'warn');
      return;
    }
    try {
      if (D.exportPng) U.busy(D.exportPng, true, '导出中…');
      const dir = R.lastOut.replace(/[\\/][^\\/]+$/, '');
      const outDir = dir + '/png';
      const res = await api.shpExportPng(R.lastOut, outDir, RA2.state.palettePath || undefined);
      const files = (res && res.files) || [];
      U.log(D.log, '已导出 ' + files.length + ' 张 PNG → ' + outDir, 'ok');
      U.toast('已导出 ' + files.length + ' 张 PNG', 'ok');
    } catch (e) {
      U.toast('导出 PNG 失败：' + e.message, 'err');
    } finally {
      if (D.exportPng) U.busy(D.exportPng, false);
    }
  }

  /** 渲染整段动画：VXL+HVA 每帧 × 8 方向 → 一个 SHP */
  async function renderAnimation() {
    if (R.busy || !checkPath()) return;
    const vxlPath = D.vxl ? D.vxl.value : '';
    const hvaPath = D.hva ? D.hva.value : '';
    if (!hvaPath) {
      U.toast('请先在「HVA 动画」里选择一个 .hva 文件（整段动画需要动画数据）', 'warn');
      return;
    }
    const stem = (vxlPath.split(/[\\/]/).pop() || 'unit').replace(/\.[^.]+$/, '');
    R.busy = true;
    U.busy(D.animBtn, true, '渲染中…');
    U.log(D.log, '渲染动画序列：每帧 × 8 方向 …', '');
    try {
      const res = await api.renderAnim({
        path: vxlPath,
        hvaPath: hvaPath,
        palettePath: (D.pal && D.pal.value) || RA2.state.palettePath || undefined,
        scale: D.scale ? Number(D.scale.value) || 2 : 2,
        outPath: 'out/' + stem + '-anim.shp',
      });
      const d = res || {};
      U.log(
        D.log,
        '完成：' + (d.outPath || '') + ' · ' + d.frameCount + ' 帧动画 × ' + d.directionCount +
          ' 方向 = ' + d.totalFrames + ' 帧 · ' + d.width + '×' + d.height,
        'ok'
      );
      U.log(D.log, '帧顺序：方向优先（方向0的全部帧 → 方向1…），art.ini 里按 Facings=8 配置。', '');
      U.toast('已渲染动画 SHP：' + (d.totalFrames || '?') + ' 帧', 'ok');
      R.lastOut = d.outPath || R.lastOut;
    } catch (e) {
      U.toast('渲染失败：' + e.message, 'err');
      U.log(D.log, '渲染动画失败：' + e.message, 'err');
    } finally {
      R.busy = false;
      U.busy(D.animBtn, false);
    }
  }

  /** 生成 art.ini 动画段（Translucency / AlphaImage / CustomPalette） */
  async function genAnimIni() {
    if (R.busy) return;
    const stem = D.vxl && D.vxl.value ? (D.vxl.value.split(/[\\/]/).pop() || 'effect').replace(/\.[^.]+$/, '') : 'EFFECT';
    const form = await U.formDialog('生成 art.ini 动画段', [
      { key: 'imageId', label: '动画 ID（段名）', value: (stem + 'ANIM').toUpperCase(), placeholder: '例如 VORTEX' },
      { key: 'imageBase', label: 'Image= 指向的 SHP 名', value: stem.toUpperCase(), placeholder: '实际 SHP 文件名（不含扩展名）' },
      { key: 'rate', label: 'Rate（每帧毫秒）', value: '150', placeholder: '例如 150 / 400' },
      { key: 'translucency', label: 'Translucency（%不透明度）', value: '25', placeholder: '25=半透明；留空则不写' },
      { key: 'customPalette', label: 'CustomPalette（可空）', value: '', placeholder: '例如 foehn1.pal（Ares 扩展）' },
      { key: 'alphaImage', label: 'AlphaImage（可空）', value: '', placeholder: '配套 alpha SHP 名（不含扩展名）' },
      { key: 'layer', label: 'Layer（可空）', value: 'top', placeholder: 'ground / top' },
    ]);
    if (!form || !form.imageId) return;
    try {
      const res = await api.artAnimIni({
        imageId: String(form.imageId).trim(),
        imageBase: String(form.imageBase || form.imageId).trim(),
        rate: Number(form.rate) || 0,
        translucency: Number(form.translucency) || 0,
        customPalette: String(form.customPalette || '').trim() || undefined,
        alphaImage: String(form.alphaImage || '').trim() || undefined,
        layer: String(form.layer || '').trim() || undefined,
        outPath: 'out/' + String(form.imageId).trim().toLowerCase() + '-anim.ini',
      });
      U.log(D.log, '已生成动画段：' + (res.path || '(未写文件)'), 'ok');
      U.toast('已生成动画段 ' + res.imageId, 'ok');
      if (D.main) {
        U.clear(D.main);
        D.main.appendChild(U.h('pre', { class: 'mono art-ini-preview', text: res.text || '' }));
      }
    } catch (e) {
      U.toast('生成失败：' + e.message, 'err');
      U.log(D.log, '生成动画段失败：' + e.message, 'err');
    }
  }

  /** 生成 art(md).ini 单位段（依据 OpenTS 文档 + 本地 artmo.ini 实测规则） */
  async function genArtIni() {
    if (R.busy) return;
    const vxlPath = D.vxl ? D.vxl.value : '';
    if (!vxlPath) {
      U.toast('请先选择一个 VXL 模型', 'warn');
      return;
    }
    const stem = (vxlPath.split(/[\\/]/).pop() || 'unit').replace(/\.[^.]+$/, '');
    const form = await U.formDialog('生成 art.ini 单位段', [
      { key: 'imageId', label: '单位/图像 ID', value: stem.toUpperCase(), placeholder: '例如 MYTANK（字母数字下划线）' },
      { key: 'turret', label: '有炮塔？', value: 'no', placeholder: 'yes / no（有炮塔会额外要求 TUR/BARL 两对文件）' },
      { key: 'turretOffset', label: 'TurretOffset', value: '0', placeholder: 'leptons，256=1格；正数向前' },
      { key: 'flh', label: 'PrimaryFireFLH', value: '200,0,80', placeholder: 'X,Y,Z（leptons，X前 Y左 Z上）' },
      { key: 'cameo', label: '图标 CameoPCX（可空）', value: '', placeholder: '例如 mytankicon.pcx（Ares 扩展；原版用 Cameo= SHP）' },
      { key: 'autoFire', label: '自动估算受损火焰位置', value: 'no', placeholder: 'yes = 按模型包围盒生成 DamageFireOffset0~3（建筑用）' },
    ]);
    if (!form) return;
    const imageId = String(form.imageId || '').trim();
    if (!imageId) {
      U.toast('单位 ID 不能为空', 'warn');
      return;
    }
    const flh = String(form.flh || '0,0,0')
      .split(',')
      .map(function (s) { return Math.round(Number(String(s).trim()) || 0); });
    R.busy = true;
    try {
      const res = await api.unitArtIni({
        imageId: imageId,
        vxlPath: vxlPath,
        turret: /^(yes|1|true|y)$/i.test(String(form.turret || '').trim()),
        turretOffset: Number(form.turretOffset) || 0,
        primaryFireFLH: flh,
        cameoPCX: String(form.cameo || '').trim() || undefined,
        autoDamageFire: /^(yes|1|true|y)$/i.test(String(form.autoFire || '').trim()),
        outPath: 'out/' + imageId.toLowerCase() + '-art.ini',
      });
      const text = (res && res.text) || '';
      U.log(D.log, '已生成 art.ini：' + ((res && res.path) || '(未写文件)'), 'ok');
      U.toast('已生成 art.ini：' + ((res && res.path) || imageId), 'ok');
      // 在右侧预览区展示生成文本
      if (D.main) {
        U.clear(D.main);
        D.main.appendChild(U.h('pre', { class: 'mono art-ini-preview', text: text }));
        const btn = U.h('button', { class: 'btn', text: '复制文本' });
        btn.addEventListener('click', function () {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(
              function () { U.toast('已复制到剪贴板', 'ok'); },
              function () { U.toast('复制失败（可手动选中）', 'warn'); }
            );
          } else {
            U.toast('当前环境不支持剪贴板，请手动选中复制', 'warn');
          }
        });
        D.main.appendChild(btn);
      }
      setHint('已生成 art.ini');
    } catch (e) {
      U.toast('生成失败：' + e.message, 'err');
      U.log(D.log, '生成 art.ini 失败：' + e.message, 'err');
    } finally {
      R.busy = false;
    }
  }

  /** 在文件管理器中定位最近导出的文件 */
  async function revealOutput() {
    const target = R.lastOut || (D.out && D.out.value.trim()) || 'out';
    try {
      // 桌面版：先让后端解析出绝对目录（不打开），再由 Electron shell.openPath 打开（最可靠）
      if (window.ra2Desktop && window.ra2Desktop.openPath) {
        const r = await api.postJson('/api/fs/reveal', { path: target, open: false }, { timeoutMs: 10000 });
        const dir = (r && r.dir) || target;
        window.ra2Desktop.openPath(dir);
        U.toast('已打开：' + dir, 'ok');
        return;
      }
      // Web 版：由后端直接打开
      const r = await api.postJson('/api/fs/reveal', { path: target }, { timeoutMs: 10000 });
      U.toast('已打开：' + ((r && r.dir) || target), 'ok');
    } catch (e) {
      U.toast('打开失败：' + e.message, 'err');
    }
  }

  function showMainBlob(blob, dir) {
    clearUrls();
    const url = URL.createObjectURL(blob);
    R.lastUrls.push(url);
    if (!D.main) return;
    U.clear(D.main);
    const img = U.h('img', { src: url, alt: dir });
    D.main.appendChild(img);
    D.main.appendChild(U.h('div', { class: 'mono dim', text: dir + ' · ' + U.fmtBytes(blob.size) }));
  }

  function clearUrls() {
    for (const u of R.lastUrls) {
      try { URL.revokeObjectURL(u); } catch (_) { /* 忽略 */ }
    }
    R.lastUrls = [];
  }

  function handleRenderError(e, route) {
    if (api.isMissing(e)) {
      U.log(D.log, route + ' 尚未接入：' + e.message, 'warn');
      setHint('渲染引擎未接入');
      renderDirPlaceholders('待接入');
      if (D.main) {
        U.clear(D.main);
        D.main.appendChild(U.h('div', {
          class: 'hint',
          html: '后端 <span class="mono">' + U.escapeHtml(route) + '</span> 尚未接入（render-engine 队友实现中）。<br />表单参数已就绪，接口上线后即可出图。',
        }));
      }
      U.toast('渲染引擎尚未接入：' + route, 'warn');
    } else {
      U.log(D.log, '渲染异常：' + e.message, 'err');
      setHint('渲染异常');
      U.toast('渲染失败：' + e.message, 'err');
    }
  }

  function renderDirPlaceholders(text) {
    if (!D.dirs) return;
    U.clear(D.dirs);
    for (const d of DIRS) {
      D.dirs.appendChild(U.h('div', { class: 'dir-cell' }, [
        U.h('div', { class: 'dl', text: d.label }),
        U.h('div', { class: 'miss', text: text || '未渲染' }),
      ]));
    }
  }

  RA2.modules = RA2.modules || {};
  async function split8dir() {
    const pathEl = U.el('render-shp-path');
    const perEl = U.el('render-shp-perdir');
    const path = pathEl ? String(pathEl.value || '').trim() : '';
    if (!path) return U.toast('先填 SHP 路径', 'warn');
    try {
      const res = await api.postJson('/api/shp/split-8dir', {
        path,
        perDirection: perEl && perEl.value ? Number(perEl.value) : undefined,
      }, { timeoutMs: 300000 });
      U.toast('已拆出 ' + res.totalFrames + ' 帧到 ' + res.outDir, 'ok');
      if (U.log) U.log(U.el('render-log'), '8 方向拆分完成：' + res.outDir + '（每方向 ' + res.perDirection + ' 帧）', 'ok');
    } catch (e) {
      U.toast('拆分失败：' + e.message, 'err');
      if (U.log) U.log(U.el('render-log'), '拆分失败：' + e.message, 'err');
    }
  }

  RA2.modules.render = {
    init: init,
    refreshOptions: fillSelects,
  };
})(window.RA2 = window.RA2 || {});
