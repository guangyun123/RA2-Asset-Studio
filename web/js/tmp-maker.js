/* =========================================================================
   tmp-maker.js — 【实验性】TMP 地形制作器（已游戏内实测）
   把一张图片变成 RA2 可用的地形图块（.tem / .sno / .urb / .des / .lun）。

   已实测：生成 → 打包 expandmo99.mix → 游戏雪地地图正常显示（形状/轮廓/铺满均正确）。`n   已知限制：
   · 只支持 1×1 图块（60×30），不支持多图块拼合与悬崖的额外图像
   · 地形高度/斜坡固定为平面，不能做斜坡与悬崖
   · 生成的文件结构与原版一致（往返验证过），但未在游戏内实测
   · 强化功能（多图块、Z 数据编辑、地形类型批处理）留待后续
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

  const T = {
    inited: false,
    busy: false,
    canvas: null,
    log: null,
  };

  function init() {
    if (T.inited) return;
    T.inited = true;
    T.canvas = U.el('tmp-preview');
    T.log = U.el('tmp-log');
    bind();
  }

  function bind() {
    // 嵌入式文件浏览器（与 SHP/VXL 面板同一套 RA2.FileBrowser）
    const host = U.el('tmp-browser');
    if (host && RA2.FileBrowser) {
      T.browser = RA2.FileBrowser.create(host, {
        exts: ['.png', '.bmp', '.tga', '.pcx'],
        onPick: function (p) {
          if (U.el('tmp-image')) U.el('tmp-image').value = p;
          U.log(T.log, '已选择源图：' + p, 'ok');
        },
      });
    }
    const browse = U.el('tmp-browse');
    if (browse) {
      browse.addEventListener('click', function () {
        if (T.browser && T.browser.refresh) T.browser.refresh();
        U.toast('在下方文件浏览里选一张图（已自动填入源图路径）', 'ok');
      });
    }
    const make = U.el('tmp-make');
    if (make) make.addEventListener('click', doMake);
  }

  /** 读取表单参数 */
  function readForm() {
    const num = (id, def) => {
      const el = U.el(id);
      const v = el ? Number(el.value) : NaN;
      return Number.isFinite(v) ? v : def;
    };
    const str = (id) => {
      const el = U.el(id);
      return el ? String(el.value || '').trim() : '';
    };
    return {
      imagePath: str('tmp-image'),
      name: str('tmp-name') || 'myterrain',
      height: num('tmp-height', 0),
      landType: num('tmp-landtype', 13),
      slopeType: num('tmp-slope', 0),
      radarTop: [num('tmp-radar-r', 176), num('tmp-radar-g', 176), num('tmp-radar-b', 176)],
      theater: str('tmp-theater') || 'temperate',
      palettePath: str('tmp-palette') || undefined,
    };
  }

  async function doMake() {
    if (T.busy) return;
    const form = readForm();
    if (!form.imagePath) {
      U.toast('先选一张图片', 'warn');
      return;
    }
    T.busy = true;
    const btn = U.el('tmp-make');
    if (btn) { btn.disabled = true; btn.textContent = '生成中…'; }
    try {
      const res = await api.postJson('/api/tmp/make', {
        imagePath: form.imagePath,
        outPath: 'out/tmp/' + form.name.replace(/[\\/:*?"<>|]/g, '_') + '.tem',
        height: form.height,
        landType: form.landType,
        slopeType: form.slopeType,
        radarTop: form.radarTop,
        theater: form.theater,
        palettePath: form.palettePath,
      }, { timeoutMs: 120000 });
      U.log(T.log, 'TMP 已生成：' + res.outPath + '（' + res.size + ' 字节，' + res.tileW + '×' + res.tileH +
        '，用色 ' + res.usedColors + '，地表类型 ' + res.landType + '，场景 ' + (res.theater || '?') + '）', 'ok');
      U.toast('TMP 已生成', 'ok');
      await showPreview(res.previewPath);
    } catch (e) {
      U.toast('生成失败：' + e.message, 'err');
      U.log(T.log, '生成失败：' + e.message, 'err');
    } finally {
      T.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = '生成 TMP'; }
    }
  }

  /** 显示预览 PNG（服务端回渲染的，等于自检「写出的文件能读回」） */
  async function showPreview(path) {
    if (!T.canvas || !path) return;
    const url = '/api/fs/file?path=' + encodeURIComponent(path) + '&t=' + Date.now();
    const img = new Image();
    img.onload = function () {
      T.canvas.width = img.naturalWidth * 8;
      T.canvas.height = img.naturalHeight * 8;
      const ctx = T.canvas.getContext('2d');
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, T.canvas.width, T.canvas.height);
      ctx.drawImage(img, 0, 0, T.canvas.width, T.canvas.height);
    };
    img.src = url;
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.tmp = { init: init, state: T };
})(window.RA2 = window.RA2 || {});
