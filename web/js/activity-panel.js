/* =========================================================================
   activity-panel.js — 活动面板（可观测性）

   解决什么问题：
     外部 Agent（DSH / MCP / 脚本）调用工坊 API 时，界面原本毫无反应，
     用户只能听 AI 说"做完了"，不知道它到底做了什么。

   做法：
     · 后端记录每次 API 调用（时间/方法/路径/参数/状态/耗时）
     · SSE /api/events 实时推送到这里
     · 右下角一个「活动」按钮，点开是滚动日志

   交互：
     · 绿色 = 成功，红色 = 失败
     · 点击某条可展开完整参数/结果
     · 面板可折叠，不挡操作
     · 断线自动重连
   ========================================================================= */
(function (RA2) {
  'use strict';

  const A = {
    inited: false,
    source: null,
    items: [],
    open: false,
    expanded: new Set(),
    unread: 0,
    localSeq: 1000000, // 本地事件（文件变化）的序号，避免和后端 seq 冲突
  };

  const MAX_ITEMS = 300;

  function init() {
    if (A.inited) return;
    A.inited = true;
    inject();
    bind();
    connect();
  }

  /** 注入悬浮按钮 + 面板（避免改主 HTML） */
  function inject() {
    if (document.getElementById('activity-ball')) return;
    const ball = document.createElement('button');
    ball.id = 'activity-ball';
    ball.className = 'activity-ball';
    ball.title = '活动日志：查看 AI / 外部工具对工坊做了什么';
    ball.innerHTML = '<span class="activity-dot"></span><span class="activity-label">活动</span><span class="activity-badge hidden" id="activity-badge">0</span>';
    document.body.appendChild(ball);

    const panel = document.createElement('div');
    panel.id = 'activity-panel';
    panel.className = 'activity-panel hidden';
    panel.innerHTML =
      '<div class="activity-head">' +
      '  <span>活动日志</span>' +
      '  <span class="activity-actions">' +
      '    <button class="mini" id="activity-clear" title="清空显示（不影响后端记录）">清空</button>' +
      '    <button class="mini" id="activity-close" title="收起">×</button>' +
      '  </span>' +
      '</div>' +
      '<div class="activity-list" id="activity-list"></div>' +
      '<div class="activity-foot"><span id="activity-stat">等待活动…</span></div>';
    document.body.appendChild(panel);
  }

  function bind() {
    const ball = document.getElementById('activity-ball');
    const panel = document.getElementById('activity-panel');
    if (ball) {
      ball.addEventListener('click', function () {
        A.open = !A.open;
        panel.classList.toggle('hidden', !A.open);
        if (A.open) {
          A.unread = 0;
          updateBadge();
          scrollToBottom();
        }
      });
    }
    const close = document.getElementById('activity-close');
    if (close) close.addEventListener('click', function () {
      A.open = false;
      panel.classList.add('hidden');
    });
    const clear = document.getElementById('activity-clear');
    if (clear) clear.addEventListener('click', function () {
      A.items = [];
      A.expanded.clear();
      render();
    });
  }

  /** 连 SSE；断了自动重连 */
  function connect() {
    if (typeof EventSource === 'undefined') return;
    try {
      A.source = new EventSource('/api/events');
      A.source.onmessage = function (ev) {
        try {
          const data = JSON.parse(ev.data);
          // 文件变化事件：不走活动列表，交给专门的处理器
          if (data && data.kind === 'file-change') {
            onFileChange(data.files || []);
            return;
          }
          addItem(data);
        } catch (_) {
          /* 忽略坏数据 */
        }
      };
      A.source.onerror = function () {
        // 浏览器会自己重连，这里只更新状态
        const stat = document.getElementById('activity-stat');
        if (stat) stat.textContent = '连接中断，正在重连…';
      };
      A.source.onopen = function () {
        const stat = document.getElementById('activity-stat');
        if (stat) stat.textContent = '已连接，等待活动…';
      };
    } catch (_) {
      /* 忽略 */
    }
  }

  /** 文件变化：自动刷新与当前面板相关的数据 */
  function onFileChange(files) {
    // 防御：SSE 里的 files 缺失/不是数组时不要直接读 .length（曾导致「Cannot read properties of undefined」）
    if (!Array.isArray(files) || files.length === 0) return;
    // 收集受影响的模块
    const panels = new Set(files.map(function (f) { return f.panel; }));
    const current = (document.querySelector('.view.active') || {}).id || '';
    let refreshed = [];
    // 只刷新「当前正在看的、且数据受影响」的模块
    if (panels.has('skel') && current === 'view-skel' && RA2.modules.skel && RA2.modules.skel.refresh) {
      RA2.modules.skel.refresh();
      refreshed.push('骨骼');
    }
    if (panels.has('style') && current === 'view-style' && RA2.modules.style && RA2.modules.style.refresh) {
      RA2.modules.style.refresh();
      refreshed.push('风格');
    }
    // 目录浏览类（SHP/VXL/MIX/调色板）需要重扫
    if (current === 'view-shp' && RA2.ensureScan) {
      RA2.ensureScan(true).catch(function () {});
      refreshed.push('SHP 文件列表');
    }
    if (refreshed.length) {
      const stat = document.getElementById('activity-stat');
      if (stat) setTimeout(function () { stat.textContent = '🔄 已自动刷新：' + refreshed.join(' / '); }, 400);
    }
    // 把文件变化也存进 items（这样 render() 会保留它，不会被后续活动冲掉）
    const names = files.slice(0, 3).map(function (f) { return f.path; }).join(', ');
    const more = files.length > 3 ? ' 等 ' + files.length + ' 个' : '';
    A.items.push({
      seq: ++A.localSeq,
      at: new Date().toISOString(),
      method: 'FILE',
      path: '📄 文件变化：' + names + more,
      args: files.map(function (f) { return f.path; }).join(', '),
      status: 'ok',
      ms: 0,
      result: '已自动刷新' + (refreshed.length ? '：' + refreshed.join(' / ') : ''),
      kind: 'file',
    });
    if (A.items.length > MAX_ITEMS) A.items.shift();
    render();
    if (refreshed.length) {
      U.toast('检测到文件变化，已刷新' + refreshed.join(' / '), 'ok');
    }
  }

  function addItem(item) {
    A.items.push(item);
    if (A.items.length > MAX_ITEMS) A.items.shift();
    if (!A.open) {
      A.unread++;
      updateBadge();
    }
    render();
    if (A.open) scrollToBottom();
  }


  /** 打开文件预览（图片直接显示，其他类型给出提示） */
  function openPreview(relPath) {
    const imgExts = ['.png', '.bmp', '.gif', '.jpg', '.jpeg', '.webp'];
    const lower = relPath.toLowerCase();
    const isImage = imgExts.some(function (e) { return lower.endsWith(e); });

    let modal = document.getElementById('file-preview-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'file-preview-modal';
      modal.className = 'file-preview-modal hidden';
      modal.innerHTML =
        '<div class="fp-box">' +
        '  <div class="fp-head">' +
        '    <span id="fp-title">预览</span>' +
        '    <span class="fp-actions">' +
        '      <button class="mini" id="fp-open">用系统打开</button>' +
        '      <button class="mini" id="fp-close">×</button>' +
        '    </span>' +
        '  </div>' +
        '  <div class="fp-body" id="fp-body"></div>' +
        '  <div class="fp-foot mono dim" id="fp-path"></div>' +
        '</div>';
      modal.addEventListener('click', function (e) {
        if (e.target === modal) modal.classList.add('hidden');
      });
      document.body.appendChild(modal);
      document.getElementById('fp-close').addEventListener('click', function () {
        modal.classList.add('hidden');
      });
    }
    document.getElementById('fp-title').textContent = relPath.split('/').pop();
    document.getElementById('fp-path').textContent = 'out/' + relPath;
    const body = document.getElementById('fp-body');
    body.innerHTML = '';
    if (isImage) {
      // 用带时间戳的 URL 避免缓存
      const src = '/api/fs/file?path=' + encodeURIComponent('out/' + relPath) + '&t=' + Date.now();
      const img = new Image();
      img.onload = function () {
        body.innerHTML = '';
        const wrap = document.createElement('div');
        wrap.className = 'fp-img-wrap';
        const scale = Math.max(1, Math.min(8, Math.floor(Math.min(560 / img.naturalWidth, 480 / img.naturalHeight))));
        img.style.width = (img.naturalWidth * scale) + 'px';
        img.style.height = (img.naturalHeight * scale) + 'px';
        img.style.imageRendering = 'pixelated';
        wrap.appendChild(img);
        const info = document.createElement('div');
        info.className = 'fp-info dim';
        info.textContent = img.naturalWidth + '×' + img.naturalHeight + '（显示放大 ' + scale + ' 倍）';
        wrap.appendChild(info);
        body.appendChild(wrap);
      };
      img.onerror = function () {
        body.innerHTML = '<div class="fp-err">无法加载图片（可能已被删除）</div>';
      };
      img.src = src;
    } else {
      body.innerHTML = '<div class="fp-err">非图片文件，点「用系统打开」查看</div>';
    }
    // 「用系统打开」按钮
    const openBtn = document.getElementById('fp-open');
    if (openBtn) {
      openBtn.onclick = function () {
        fetch('/api/fs/reveal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: 'out/' + relPath }),
        }).catch(function () {});
      };
    }
    modal.classList.remove('hidden');
  }

  function updateBadge() {
    const badge = document.getElementById('activity-badge');
    if (!badge) return;
    if (A.unread > 0) {
      badge.textContent = A.unread > 99 ? '99+' : String(A.unread);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  function fmtTime(iso) {
    try {
      const d = new Date(iso);
      const pad = (n) => String(n).padStart(2, '0');
      return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    } catch (_) {
      return '--:--:--';
    }
  }

  /** 把 API 路径翻成人话（让用户一眼看懂 AI 在干什么） */
  const FRIENDLY = {
    '/api/shp/info': '读取 SHP 信息',
    '/api/shp/frame': '渲染 SHP 帧',
    '/api/shp/save-frame': '保存 SHP 帧',
    '/api/shp/save': '保存整份 SHP',
    '/api/shp/new': '新建 SHP',
    '/api/shp/edit': '编辑 SHP',
    '/api/shp/export-png': '导出 SHP 为 PNG',
    '/api/shp/make-alpha': '生成 AlphaImage',
    '/api/shp/crop': '裁剪 SHP 帧',
    '/api/shp/compose-8dir': '合成 8 方向 SHP',
    '/api/shp/import-frames': '导入 PNG 序列',
    '/api/shp/split-8dir': '拆分 8 方向',
    '/api/vxl/render': '渲染 VXL',
    '/api/vxl/info': '读取 VXL 信息',
    '/api/vxl/save': '保存 VXL',
    '/api/hva/save': '保存 HVA',
    '/api/pal/info': '读取调色板',
    '/api/pal/save': '保存调色板',
    '/api/pal/batch': '批量调色',
    '/api/pal/gradient': '生成渐变',
    '/api/pal/find': '查找最近色',
    '/api/pal/merge': '合并调色板',
    '/api/pal/diff': '对比调色板',
    '/api/pal/anim/to-shp': '调色板动画转 SHP',
    '/api/mix/list': '列出 MIX',
    '/api/mix/extract': '解包 MIX',
    '/api/mix/create': '打包 MIX',
    '/api/tmp/make': '生成 TMP 地形',
    '/api/cameo/make': '生成 Cameo 图标',
    '/api/skel/save': '保存骨架',
    '/api/skel/bake': '烘焙骨骼动画',
    '/api/skel/to-shp': '骨骼动画转 SHP',
    '/api/skel/upload-part': '上传骨架部件',
    '/api/map/gen-tileset': '生成地图图块',
    '/api/map/render': '渲染地图',
    '/api/batch/export': '批量导出',
    '/api/scan': '扫描素材',
    '/api/fs/list': '列目录',
  };

  function friendlyName(path) {
    if (FRIENDLY[path]) return FRIENDLY[path];
    if (path.startsWith('/api/')) return path.slice(5);
    return path;
  }

  function render() {
    const host = document.getElementById('activity-list');
    if (!host) return;
    if (!A.items.length) {
      host.innerHTML = '<div class="activity-empty">还没有活动。<br>外部 Agent（DSH / MCP / 脚本）调用工坊接口时会显示在这里。</div>';
      const stat = document.getElementById('activity-stat');
      if (stat) stat.textContent = '等待活动…';
      return;
    }
    const frag = document.createDocumentFragment();
    // 倒序显示（最新的在上面）
    for (let i = A.items.length - 1; i >= 0; i--) {
      const it = A.items[i];
      const row = document.createElement('div');
      row.className = 'activity-row ' + (it.kind === 'file' ? 'file' : it.status === 'error' ? 'err' : 'ok');
      const expanded = A.expanded.has(it.seq);
      const isFile = it.kind === 'file' || it.method === 'FILE';
      row.innerHTML =
        '<div class="activity-line">' +
        '<span class="activity-time">' + fmtTime(it.at) + '</span>' +
        '<span class="activity-name">' + escapeHtml(friendlyName(it.path)) + '</span>' +
        (isFile ? '<span class="activity-view" title="点击预览文件">👁</span>' : '') +
        '<span class="activity-ms">' + it.ms + 'ms</span>' +
        '</div>' +
        (expanded
          ? '<div class="activity-detail">' +
            '<div><b>接口</b> ' + it.method + ' ' + escapeHtml(it.path) + '</div>' +
            (it.args ? '<div><b>参数</b> ' + escapeHtml(it.args) + '</div>' : '') +
            '<div><b>结果</b> ' + escapeHtml(it.result || '—') + '</div>' +
            '</div>'
          : '');
      row.addEventListener('click', function () {
        // 文件变化行：点击预览文件内容
        if (isFile && it.args) {
          const first = String(it.args).split(',')[0].trim();
          if (first) { openPreview(first); return; }
        }
        if (A.expanded.has(it.seq)) A.expanded.delete(it.seq);
        else A.expanded.add(it.seq);
        render();
      });
      if (it.status === 'error') row.title = it.result || '失败';
      frag.appendChild(row);
    }
    host.innerHTML = '';
    host.appendChild(frag);
    const stat = document.getElementById('activity-stat');
    if (stat) {
      const errs = A.items.filter((x) => x.status === 'error').length;
      stat.textContent = '共 ' + A.items.length + ' 条' + (errs ? '（' + errs + ' 条失败）' : '');
    }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function scrollToBottom() {
    const host = document.getElementById('activity-list');
    if (host) host.scrollTop = 0; // 倒序显示，最新在最上
  }

  /** 拉一次历史（打开页面时补上之前的活动） */
  async function loadHistory() {
    try {
      const res = await fetch('/api/activity?limit=100');
      const data = await res.json();
      if (data && Array.isArray(data.items)) {
        A.items = data.items.slice().reverse();
        render();
      }
    } catch (_) {
      /* 忽略 */
    }
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.activity = { init: init, state: A, loadHistory: loadHistory };
})(window.RA2 = window.RA2 || {});
