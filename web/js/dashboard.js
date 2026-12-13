/* =========================================================================
   dashboard.js — 总览面板
   素材统计卡片 · API 能力检测（只读探测）· 样本快速载入
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

  const KIND_NAME = { shp: 'SHP 动画', vxl: 'VXL 体素', hva: 'HVA 动画', pal: '调色板', mix: 'MIX 容器', vpl: 'VPL 光照' };
  const KIND_VIEW = { shp: 'shp', vxl: 'vxl', hva: 'hva', pal: 'pal', mix: 'mix' };

  const S = { inited: false, caps: [], probed: false };

  /** 渲染"最近打开的文件"列表（app.js 的 RA2.recordRecent 会写 localStorage） */
  function renderRecent() {
    const host = U.el('dash-recent');
    if (!host) return;
    const list = RA2.getRecent ? RA2.getRecent() : [];
    U.clear(host);
    if (!list.length) {
      host.appendChild(U.h('div', { class: 'hint', text: '还没有打开过文件（在 SHP/VXL/HVA 面板里加载素材后会出现在这里）' }));
      return;
    }
    list.forEach(function (it) {
      const row = U.h('div', { class: 'recent-row' }, [
        U.h('span', { class: 'mono dim recent-kind', text: (it.kind || '?').toUpperCase() }),
        U.h('span', { class: 'mono recent-path', text: it.path }),
      ]);
      row.addEventListener('click', function () {
        const view = it.kind === 'shp' ? 'shp' : it.kind === 'vxl' ? 'vxl' : it.kind === 'hva' ? 'hva' : null;
        if (!view) return;
        RA2.navigate(view, it.path);
      });
      host.appendChild(row);
    });
  }

  function init() {
    if (S.inited) return;
    S.inited = true;

    const refresh = U.el('dash-refresh');
    if (refresh) {
      refresh.addEventListener('click', function () {
        renderAll(true).catch(function (e) {
          U.toast('刷新失败：' + e.message, 'err');
        });
      });
    }
    renderRecent();
    renderAll(false).catch(function (e) {
      const host = U.el('dashboard-cards');
      if (host) U.clear(host).appendChild(U.h('div', { class: 'card', style: { color: 'var(--red)' }, text: '总览加载失败：' + e.message }));
    });
  }

  async function renderAll(force) {
    if (force) {
      await RA2.ensureScan(true).catch(function () { /* 忽略 */ });
      await api.palette.ensureBuiltin(true).catch(function () { /* 忽略 */ });
    }
    renderCards();
    renderSamples();
    renderCaps(force);
    const stamp = U.el('dash-stamp');
    if (stamp) stamp.textContent = '更新于 ' + U.nowStr();
  }

  function renderCards() {
    const host = U.el('dashboard-cards');
    if (!host) return;
    U.clear(host);
    const samples = (RA2.state.scan && RA2.state.scan.samples) || {};
    const cfg = RA2.state.config || {};
    const cards = [];
    for (const k of ['shp', 'vxl', 'hva', 'pal', 'mix', 'vpl']) {
      const n = (samples[k] || []).length;
      cards.push(U.h('div', { class: 'card' }, [
        U.h('div', { class: 'k', text: (KIND_NAME[k] || k) + ' 样本' }),
        U.h('div', { class: 'v', text: String(n) }),
        U.h('div', { class: 's', text: n ? '可点击样本载入' : '暂无样本' }),
      ]));
    }
    {
      const card = U.h('div', { class: 'card' }, [
        U.h('div', { class: 'k', text: '游戏目录' }),
        U.h('div', { class: 'v small', text: cfg.gameDir || '未检测到' }),
        U.h('div', { class: 's', text: cfg.gameDir ? '扫描来源之一' : '点下面「浏览…」选你的游戏目录' }),
      ]);
      const row = U.h('div', { style: 'display:flex;gap:6px;margin-top:8px;flex-wrap:wrap' });
      const pickBtn = U.h('button', { class: 'btn sm', text: '浏览…', title: '选择红警2 / Mental Omega 游戏目录' });
      pickBtn.addEventListener('click', function () {
        U.pickGameDir({ onDone: function () { if (typeof refresh === 'function') refresh(); } });
      });
      row.appendChild(pickBtn);
      if (cfg.gameDir) {
        const openBtn = U.h('button', { class: 'btn sm', text: '打开', title: '在资源管理器里打开' });
        openBtn.addEventListener('click', function () {
          if (window.ra2Desktop && window.ra2Desktop.openPath) window.ra2Desktop.openPath(cfg.gameDir);
          else U.toast('浏览器版不支持打开目录', 'warn');
        });
        row.appendChild(openBtn);
      }
      card.appendChild(row);
      cards.push(card);
    }
    cards.push(U.h('div', { class: 'card' }, [
      U.h('div', { class: 'k', text: '内置调色板' }),
      U.h('div', { class: 'v', text: String((RA2.state.palettes || []).length) }),
      U.h('div', { class: 's', text: '来自 VXL/SHP 工具目录' }),
    ]));
    cards.push(U.h('div', { class: 'card' }, [
      U.h('div', { class: 'k', text: '当前调色板' }),
      U.h('div', { class: 'v small', text: RA2.state.palettePath ? U.basename(RA2.state.palettePath) : '未加载' }),
      U.h('div', { class: 's', text: 'SHP / VXL 渲染共用' }),
    ]));
    for (const c of cards) host.appendChild(c);
  }

  function renderSamples() {
    const host = U.el('samples');
    if (!host) return;
    U.clear(host);
    const samples = (RA2.state.scan && RA2.state.scan.samples) || {};
    let any = false;
    for (const k of ['shp', 'vxl', 'hva', 'pal', 'mix', 'vpl']) {
      const list = samples[k] || [];
      if (!list.length) continue;
      any = true;
      const group = U.h('div', { class: 'sample-group' }, [
        U.h('h4', null, [U.h('span', { text: KIND_NAME[k] || k }), U.h('span', { class: 'mono', text: String(list.length) })]),
      ]);
      const wrap = U.h('div', { class: 'sample-list' });
      for (const p of list.slice(0, 8)) {
        const item = U.h('div', { class: 'sample', title: p, text: U.basename(p) });
        item.addEventListener('click', function () {
          const view = KIND_VIEW[k];
          if (view && RA2.navigate) RA2.navigate(view, p);
          else U.toast('该类型暂无可编辑面板', 'warn');
        });
        wrap.appendChild(item);
      }
      if (list.length > 8) {
        wrap.appendChild(U.h('div', { class: 'hint-inline', text: '…另有 ' + (list.length - 8) + ' 个' }));
      }
      group.appendChild(wrap);
      host.appendChild(group);
    }
    if (!any) {
      host.appendChild(U.h('div', { class: 'hint', text: '扫描结果为空：请确认后端 sampleDirs / gameDir 配置，或把素材放到 test/fixtures。' }));
    }
  }

  // ---------------- API 能力检测 ----------------
  async function renderCaps(force) {
    const host = U.el('cap-list');
    if (!host) return;
    if (S.probed && !force) {
      paintCaps();
      return;
    }
    U.clear(host);
    host.appendChild(U.h('div', { class: 'hint-inline', text: '检测中…（只读接口，不会修改任何文件）' }));

    const samples = (RA2.state.scan && RA2.state.scan.samples) || {};
    const firstShp = (samples.shp || [])[0];
    const firstVxl = (samples.vxl || [])[0];
    const firstHva = (samples.hva || [])[0];
    const firstPal = (samples.pal || [])[0] || api.palette.pickDefault();
    const firstMix = (samples.mix || [])[0];
    const cfg = RA2.state.config || {};
    const someDir = (cfg.sampleDirs && cfg.sampleDirs[0]) || cfg.gameDir || '.';

    const defs = [
      { route: 'GET /api/health', name: '健康检查', probe: function () { return api.tryGet('/api/health'); } },
      { route: 'GET /api/config', name: '配置', probe: function () { return api.tryGet('/api/config'); } },
      { route: 'POST /api/scan', name: '素材扫描', probe: function () { return api.tryPost('/api/scan', {}); } },
      { route: 'GET /api/fs/list', name: '目录列表', probe: function () { return api.tryGet('/api/fs/list?path=' + encodeURIComponent(someDir)); } },
      {
        route: 'POST /api/shp/info', name: 'SHP 解析',
        probe: function () { return firstShp ? api.tryPost('/api/shp/info', { path: firstShp }) : skip('无 shp 样本'); },
      },
      {
        route: 'POST /api/shp/frame', name: 'SHP 帧渲染（PNG）',
        probe: function () { return firstShp ? probeBinary('/api/shp/frame', { path: firstShp, index: 0 }) : skip('无 shp 样本'); },
      },
      {
        route: 'POST /api/shp/edit', name: 'SHP 帧操作',
        probe: function () { return Promise.resolve({ ok: null, note: '写操作，不自动探测（面板点击时验证）' }); },
      },
      {
        route: 'POST /api/pal/info', name: '调色板解析',
        probe: function () { return firstPal ? api.tryPost('/api/pal/info', { path: firstPal }) : skip('无 pal 样本'); },
      },
      {
        route: 'POST /api/pal/save', name: '调色板保存',
        probe: function () { return Promise.resolve({ ok: null, note: '写操作，不自动探测' }); },
      },
      {
        route: 'POST /api/vxl/info', name: 'VXL 解析',
        probe: function () { return firstVxl ? api.tryPost('/api/vxl/info', { path: firstVxl }, { timeoutMs: 30000 }) : skip('无 vxl 样本'); },
      },
      {
        route: 'POST /api/hva/info', name: 'HVA 解析',
        probe: function () { return firstHva ? api.tryPost('/api/hva/info', { path: firstHva }) : skip('无 hva 样本'); },
      },
      {
        route: 'POST /api/mix/info', name: 'MIX 解析',
        probe: function () { return firstMix ? api.tryPost('/api/mix/info', { path: firstMix }, { timeoutMs: 12000 }) : skip('无 mix 样本'); },
      },
      {
        route: 'POST /api/vxl/render', name: 'VXL 渲染（PNG）',
        probe: function () {
          return firstVxl
            ? probeBinary('/api/vxl/render', { path: firstVxl, direction: 'S', scale: 1 }, 15000)
            : skip('无 vxl 样本');
        },
      },
      {
        route: 'POST /api/vxl/render-8', name: '8 方向渲染',
        probe: function () { return Promise.resolve({ ok: null, note: '耗时操作，不自动探测（渲染面板验证）' }); },
      },
      {
        route: 'POST /api/vpl/info', name: 'VPL 光照解析',
        probe: function () {
          const firstVpl = ((RA2.state.scan && RA2.state.scan.samples && RA2.state.scan.samples.vpl) || [])[0];
          return firstVpl ? api.tryPost('/api/vpl/info', { path: firstVpl }) : skip('无 vpl 样本');
        },
      },
    ];

    const results = [];
    for (const d of defs) {
      let r;
      try {
        r = await d.probe();
      } catch (e) {
        r = { ok: false, status: e.status || 0, error: e.message };
      }
      results.push({ route: d.route, name: d.name, result: r });
      S.caps = results.slice();
      paintCaps(); // 逐条刷新，避免长时间空白
    }
    S.probed = true;
  }

  function probeBinary(route, body, timeoutMs) {
    return api.postBlob(route, body, { timeoutMs: timeoutMs || 20000 }).then(function (blob) {
      return { ok: true, status: 200, note: U.fmtBytes(blob.size) };
    }).catch(function (e) {
      return { ok: false, status: e.status || 0, error: e.message, err: e };
    });
  }

  function skip(reason) {
    return Promise.resolve({ ok: null, note: reason });
  }

  function paintCaps() {
    const host = U.el('cap-list');
    if (!host) return;
    U.clear(host);
    for (const c of S.caps) {
      const r = c.result || {};
      let cls = 'pending';
      let note = r.note || '检测中…';
      if (r.ok === true) {
        cls = 'ok';
        note = '已接入' + (r.note ? ' · ' + r.note : '');
      } else if (r.ok === false) {
        if (api.isMissing(r.err || r)) { cls = 'missing'; note = '待接入（404）'; }
        else { cls = 'err'; note = '错误：' + (r.error || '未知'); }
      } else if (r.ok === null) {
        cls = 'pending';
        note = r.note || '未检测';
      }
      host.appendChild(U.h('div', { class: 'cap-item', title: note }, [
        U.h('span', { class: 'dot ' + cls }),
        U.h('span', { class: 'route', text: c.route }),
        U.h('span', { class: 'note', text: note }),
      ]));
    }
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.dashboard = {
    init: init,
    refresh: function () { return renderAll(true); },
  };
})(window.RA2 = window.RA2 || {});
