/* =========================================================================
   app.js — 启动引导 / 标签页路由 / 模块懒初始化 / 全局错误兜底
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

  const VIEWS = ['dashboard', 'shp', 'vxl', 'hva', 'pal', 'mix', 'render', 'tmp', 'skel', 'style', 'csf'];
  const MODULE_OF = {
    dashboard: 'dashboard',
    shp: 'shp',
    vxl: 'vxl',
    hva: 'hva',
    pal: 'pal',
    mix: 'mix',
    render: 'render',
    tmp: 'tmp',
    skel: 'skel',
    style: 'style',
    csf: 'csf',
  };

  const initialized = {};
  let currentView = 'dashboard';
  const errorRate = {};

  // ======================= 连接状态 =======================
  function setConn(ok, text, cls) {
    const el = U.el('status');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('err', 'warn');
    if (cls) el.classList.add(cls);
    else if (!ok) el.classList.add('err');
  }

  // ======================= 标签页 =======================
  function bindTabs() {
    U.qsa('.tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        const view = tab.dataset.view;
        activateView(view);
        if (location.hash !== '#' + view) {
          try { history.replaceState(null, '', '#' + view); } catch (_) { /* 忽略 */ }
        }
      });
    });
    window.addEventListener('hashchange', function () {
      const v = location.hash.replace(/^#/, '');
      if (VIEWS.indexOf(v) >= 0 && v !== currentView) activateView(v);
    });
  }

  function activateView(view) {
    if (VIEWS.indexOf(view) < 0) return;
    currentView = view;
    U.qsa('.tab').forEach(function (t) {
      t.classList.toggle('active', t.dataset.view === view);
    });
    U.qsa('.view').forEach(function (v) {
      v.classList.toggle('active', v.id === 'view-' + view);
    });
    ensureModule(MODULE_OF[view]);

    if (view === 'render' && RA2.modules.render && RA2.modules.render.refreshOptions) {
      try { RA2.modules.render.refreshOptions(); } catch (e) { console.warn(e); }
    }
    // 面板切到前台后回调（例如 SHP 需要按真实容器大小自适应缩放）
    const mod = RA2.modules && RA2.modules[MODULE_OF[view]];
    if (mod && typeof mod.onShow === 'function') {
      try { mod.onShow(); } catch (e) { console.warn(e); }
    }
  }

  function ensureModule(name) {
    if (!name || initialized[name]) return;
    const mod = RA2.modules && RA2.modules[name];
    if (!mod || typeof mod.init !== 'function') return;
    initialized[name] = true;
    try {
      const r = mod.init();
      if (r && typeof r.catch === 'function') {
        r.catch(function (e) { reportError('模块 ' + name + ' 初始化失败', e); });
      }
    } catch (e) {
      reportError('模块 ' + name + ' 初始化异常', e);
    }
  }

  // ======================= 最近文件（素材库入口） =======================
  const RECENT_KEY = 'ra2.recentFiles';
  RA2.getRecent = function () {
    try {
      const raw = localStorage.getItem(RECENT_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) {
      return [];
    }
  };
  /** 记录最近打开的文件（最多 20 条，去重） */
  RA2.recordRecent = function (path, kind) {
    if (!path) return;
    try {
      const list = RA2.getRecent().filter(function (it) { return it.path !== path; });
      list.unshift({ path: path, kind: kind || '', at: Date.now() });
      localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 20)));
    } catch (e) {
      /* 忽略 */
    }
  };

  // ======================= 跨面板跳转 =======================
  RA2.navigate = function (view, filePath) {
    activateView(view);
    if (!filePath) return;
    const mod = RA2.modules && RA2.modules[view];
    if (!mod) return;
    try {
      if (typeof mod.loadFile === 'function') {
        const r = mod.loadFile(filePath);
        if (r && typeof r.catch === 'function') r.catch(function (e) { reportError('加载失败', e); });
      } else if (typeof mod.selectFile === 'function') {
        const r = mod.selectFile(filePath);
        if (r && typeof r.catch === 'function') r.catch(function (e) { reportError('加载失败', e); });
      }
    } catch (e) {
      reportError('加载失败', e);
    }
  };

  // ======================= 全局错误兜底 =======================
  /**
   * 从错误对象里抠出「文件:行号」，附在提示后面。
   * 只靠一句 "Cannot read properties of undefined" 根本定位不到，带位置才查得动。
   */
  function errorSite(e) {
    const st = e && e.stack;
    if (typeof st !== 'string') return '';
    const line = st
      .split('\n')
      .map((s) => s.trim())
      .find((s) => /\/js\/[\w.-]+\.js|index\.html/.test(s));
    if (!line) return '';
    const m = line.match(/([\w.-]+\.js):(\d+):(\d+)/) || line.match(/(index\.html):(\d+):(\d+)/);
    return m ? '（' + m[1] + ':' + m[2] + '）' : '';
  }

  function reportError(prefix, e) {
    const msg = prefix + '：' + ((e && e.message) || String(e)) + errorSite(e);
    console.error('[RA2]', msg, e);
    const now = Date.now();
    if (errorRate[msg] && now - errorRate[msg] < 5000) return;
    errorRate[msg] = now;
    U.toast(msg, 'err');
    // 状态栏也提示，避免「静默白屏」
    const st = U.el('status');
    if (st) st.classList.add('warn');
  }
  RA2.reportError = reportError;

  window.addEventListener('error', function (e) {
    if (e && e.target && e.target.tagName === 'IMG') return; // 图片加载失败不算脚本错误
    reportError('页面脚本错误', e.error || { message: e.message });
  });
  window.addEventListener('unhandledrejection', function (e) {
    reportError('未处理的异步错误', e.reason || {});
  });

  // ======================= 界面缩放（Ctrl + / - / 0，持久化） =======================
  const UI_ZOOM_KEY = 'ra2.uiZoom';
  const UI_ZOOM_MIN = 0.8;
  const UI_ZOOM_MAX = 1.6;
  let uiZoom = 1;

  function applyUiZoom(next, persist) {
    let f = Math.round(next * 10) / 10;
    f = Math.max(UI_ZOOM_MIN, Math.min(UI_ZOOM_MAX, f));
    uiZoom = f;
    if (window.ra2Desktop && window.ra2Desktop.setZoom) {
      // 桌面版：交给主进程做真正的页面缩放（视口按比例收缩、布局正确重排，不会盖住内容）
      window.ra2Desktop.setZoom(f);
      document.documentElement.style.zoom = '';
    } else {
      // Web 版：退回 CSS zoom（浏览器里无法改缩放因子）
      document.documentElement.style.zoom = f === 1 ? '' : String(f);
    }
    const label = document.getElementById('ui-zoom-label');
    if (label) label.textContent = Math.round(f * 100) + '%';
    if (persist !== false) {
      try {
        localStorage.setItem(UI_ZOOM_KEY, String(f));
      } catch (e) {
        /* 忽略 */
      }
    }
  }

  function initUiZoom() {
    let saved = 1;
    try {
      const v = Number(localStorage.getItem(UI_ZOOM_KEY));
      if (v >= UI_ZOOM_MIN && v <= UI_ZOOM_MAX) saved = v;
    } catch (e) {
      /* 忽略 */
    }
    applyUiZoom(saved, false);
    window.addEventListener('keydown', function (e) {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key;
      if (k === '=' || k === '+') {
        e.preventDefault();
        applyUiZoom(uiZoom + 0.1);
      } else if (k === '-' || k === '_') {
        e.preventDefault();
        applyUiZoom(uiZoom - 0.1);
      } else if (k === '0') {
        e.preventDefault();
        applyUiZoom(1);
      }
    });
    const zin = document.getElementById('ui-zoom-in');
    const zout = document.getElementById('ui-zoom-out');
    if (zin) zin.addEventListener('click', function () { applyUiZoom(uiZoom + 0.1); });
    if (zout) zout.addEventListener('click', function () { applyUiZoom(uiZoom - 0.1); });
  }

  // ======================= 高级模式（默认关闭） =======================
  const ADV_KEY = 'ra2.advancedMode';
  function initAdvancedMode() {
    let on = false;
    try {
      on = localStorage.getItem(ADV_KEY) === '1';
    } catch (e) {
      /* 忽略 */
    }
    const aboutBtn = document.getElementById('btn-about');
  if (aboutBtn) aboutBtn.addEventListener('click', showAbout);

  const btn = document.getElementById('btn-advanced');
    const apply = function () {
      document.querySelectorAll('[data-advanced]').forEach(function (el) {
        el.classList.toggle('advanced-hidden', !on);
      });
      if (!on) {
        const active = document.querySelector('.view.active');
        if (active && active.id === 'view-hva') {
          const dash = document.querySelector('[data-view="dashboard"]');
          if (dash) dash.click();
        }
      }
      if (btn) {
        btn.classList.toggle('active', on);
        btn.textContent = on ? '⚙ 高级 ✓' : '⚙ 高级';
        btn.title = on ? '高级功能已开启（点击隐藏）' : '显示高级功能（HVA 编辑器）';
      }
    };
    if (btn) {
      btn.addEventListener('click', function () {
        on = !on;
        try {
          localStorage.setItem(ADV_KEY, on ? '1' : '0');
        } catch (e) {
          /* 忽略 */
        }
        apply();
      });
    }
    apply();
  }

  // ======================= 启动 =======================
  async function boot() {
    bindTabs();
    initUiZoom();
    initAdvancedMode();
    // 设置（快捷键 + 语言）：全局模块，不占视图
    if (RA2.modules.settings) RA2.modules.settings.init();
    if (RA2.modules.ai) RA2.modules.ai.init();
    if (RA2.modules.activity) {
      RA2.modules.activity.init();
      RA2.modules.activity.loadHistory();
    }
    if (RA2.i18n) RA2.i18n.apply(document);

    // 1) 健康检查
    try {
      const health = await api.health();
      setConn(true, '● 在线 · v' + (health.version || '?'));
    } catch (e) {
      setConn(false, '● 离线：' + e.message);
      U.toast('后端服务连接失败：' + e.message, 'err');
    }

    // 2) 配置 / 扫描 / 调色板（任一失败都不阻塞界面）
    try {
      RA2.state.config = await api.config();
    } catch (e) {
      reportError('读取 /api/config 失败', e);
    }
    // 后端版本号（「关于」对话框用）
    try {
      const health = await api.getJson('/api/health');
      if (health && health.version) RA2.state.version = health.version;
    } catch (e) { /* 拿不到就留空，关于框有默认值 */ }
    if (RA2.state.config && RA2.state.config.sampleDirs) {
      // 目录浏览默认起点
    }
    try {
      await RA2.ensureScan();
    } catch (e) {
      reportError('扫描素材目录失败', e);
    }
    try {
      await api.palette.ensureBuiltin();
    } catch (e) {
      reportError('读取内置调色板列表失败', e);
    }
    try {
      if (!RA2.state.palette) {
        const p = api.palette.pickDefault();
        if (p) await api.palette.load(p);
      }
    } catch (e) {
      reportError('加载默认调色板失败', e);
    }

    // 3) 初始化默认可见面板（总览）与 SHP 编辑器
    ensureModule('shp');
    ensureModule('dashboard');

    // 4) URL hash 指定初始页
    const hash = location.hash.replace(/^#/, '');
    if (VIEWS.indexOf(hash) >= 0) activateView(hash);

    // 4.5) ?file=<路径>：按扩展名切到对应面板并加载
    const q = new URLSearchParams(location.search);
    const fileParam = q.get('file');
    if (fileParam) {
      const extView = { shp: 'shp', vxl: 'vxl', hva: 'hva', pal: 'pal', mix: 'mix' }[U.extname(fileParam)];
      if (extView) {
        // SHP 面板在自己的 init 里已处理 ?file，这里只需切页；
        // 其余面板通过 navigate 主动加载。
        if (extView === 'shp') activateView('shp');
        else RA2.navigate(extView, fileParam);
      }
    }

    // 5) 首屏自动加载一个 SHP 样本（方便直接看到效果；?file= 优先已在 shp 面板内部处理）
    if (!fileParam) {
      const samples = (RA2.state.scan && RA2.state.scan.samples) || {};
      const first = (samples.shp || [])[0];
      if (first) {
        const r = RA2.modules.shp.loadFile(first);
        if (r && typeof r.catch === 'function') r.catch(function (e) { reportError('自动加载样本失败', e); });
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 禁止浏览器级 Ctrl+滚轮缩放（与切片滚轮缩放冲突），统一使用面板内缩放控件
  window.addEventListener('wheel', function (e) {
    if (e.ctrlKey || e.metaKey) e.preventDefault();
  }, { passive: false });


  /** 关于对话框（含开源仓库地址） */
  function showAbout() {
    const REPO = 'https://github.com/guangyun123/RA2-Asset-Studio';
    const overlay = U.h('div', { class: 'modal-overlay' });
    const box = U.h('div', { class: 'modal-box', style: 'max-width:520px' });

    box.appendChild(U.h('div', { class: 'modal-title', text: '关于 红警2素材工坊' }));

    const body = U.h('div', { style: 'font-size:13px;line-height:1.75;color:#c9d1d9' });
    body.innerHTML =
      '<div style="margin-bottom:10px">' +
      '  <b style="font-size:15px;color:#fff">RA2 Asset Studio</b>' +
      '  <span style="color:#8b949e;margin-left:8px" id="about-ver">v' + (RA2.state.version || '0.3.0') + '</span>' +
      '</div>' +
      '<div style="margin-bottom:10px">' +
      '  制作人：<b>GuangYun</b><br>' +
      '  许可证：<b>MIT</b>（代码可自由使用、修改、分发，保留版权声明即可）' +
      '</div>' +
      '<div style="margin-bottom:10px;padding:8px 10px;background:rgba(88,166,255,.08);border-radius:6px">' +
      '  <div style="margin-bottom:4px"><b>开源仓库</b>（欢迎 Fork）</div>' +
      '  <a href="' + REPO + '" target="_blank" rel="noopener" style="color:#58a6ff;word-break:break-all">' + REPO + '</a>' +
      '</div>' +
      '<div style="font-size:11.5px;color:#8b949e;line-height:1.6">' +
      '  格式知识参考了 OS SHP Builder / VXLSE III / HVA Builder 等开源工具。<br>' +
      '  游戏素材版权属于 EA / Westwood。' +
      '</div>';

    box.appendChild(body);
    const btns = U.h('div', { class: 'modal-btns' });
    const close = U.h('button', { class: 'btn primary', text: '关闭' });
    btns.appendChild(close);
    box.appendChild(btns);
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    const onKey = function (e) { if (e.key === 'Escape') done(); };
    const done = function () {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    };
    close.addEventListener('click', done);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) done(); });
    document.addEventListener('keydown', onKey);
  }

})(window.RA2 = window.RA2 || {});
