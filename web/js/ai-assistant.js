/* =========================================================================
   ai-assistant.js — 内置 AI 助手（悬浮球 + 对话面板）

   设计要点：
     · Key 存后端（out/ai-config.json），前端只看到脱敏值
     · 对话走后端代理 /api/ai/chat，Key 不出现在页面里
     · 悬浮球在右下角，与「活动」球并排
     · 对话历史存 sessionStorage（刷新不丢，关页面就清）

   还没做的（后续可加）：
     · Function calling：让 AI 直接调工坊的 75 个 API
     · 上下文注入：把当前打开的文件/面板状态告诉 AI
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;

  const AI = {
    inited: false,
    open: false,
    busy: false,
    messages: [],   // {role, content}
    available: false,
    sessionId: null,      // 当前会话 id（服务端持久化）
    sessions: [],          // 会话列表摘要
    listOpen: false,       // 会话列表是否展开
  };

  const STORAGE_KEY = 'ra2.ai.chat';
  const TOOLS_KEY = 'ra2.ai.tools';

  function init() {
    if (AI.inited) return;
    AI.inited = true;
    inject();
    bind();
    restore();
    const toolChk = document.getElementById('ai-enable-tools');
    if (toolChk) {
      try { toolChk.checked = sessionStorage.getItem(TOOLS_KEY) === '1'; } catch (_) {}
      toolChk.addEventListener('change', function () {
        try { sessionStorage.setItem(TOOLS_KEY, toolChk.checked ? '1' : '0'); } catch (_) {}
      });
    }
    checkAvailability();
  }

  function inject() {
    if (document.getElementById('ai-ball')) return;
    const ball = document.createElement('button');
    ball.id = 'ai-ball';
    ball.className = 'ai-ball';
    ball.title = 'AI 助手（需要先配置 API Key）';
    ball.innerHTML = '<span class="ai-ball-icon">✦</span><span class="ai-ball-label">AI</span>';
    document.body.appendChild(ball);

    const panel = document.createElement('div');
    panel.id = 'ai-panel';
    panel.className = 'ai-panel hidden';
    panel.innerHTML =
      '<div class="ai-head">' +
      '  <span>✦ AI 助手</span>' +
      '  <span class="ai-actions">' +
      '    <label class="chk ai-tool-chk" title="允许 AI 直接调用工坊的 45 个工具（会写文件）"><input type="checkbox" id="ai-enable-tools" /> 工具</label>' +
      '    <label class="chk ai-tool-chk" title="把当前面板的画布截图一起发给 AI（需要模型支持多模态，如 deepseek-flash）"><input type="checkbox" id="ai-attach-canvas" checked /> 带图</label>' +
      '    <button class="mini" id="ai-history" title="历史会话">☰</button>' +
      '    <button class="mini" id="ai-clear-chat" title="清空当前对话">清空</button>' +
      '    <button class="mini" id="ai-config-btn" title="配置 API Key">⚙</button>' +
      '    <button class="mini" id="ai-close" title="收起">×</button>' +
      '  </span>' +
      '</div>' +
      '<div class="ai-session-list hidden" id="ai-session-list"></div>' +
      '<div class="ai-messages" id="ai-messages"></div>' +
      '<div class="ai-input-row">' +
      '  <textarea id="ai-input" class="ai-input" rows="2" placeholder="问点什么…（Enter 发送，Shift+Enter 换行）"></textarea>' +
      '  <button class="btn primary" id="ai-send">发送</button>' +
      '</div>' +
      '<div class="ai-foot" id="ai-foot"></div>';
    document.body.appendChild(panel);
  }

  function bind() {
    const ball = document.getElementById('ai-ball');
    const panel = document.getElementById('ai-panel');
    if (ball) {
      ball.addEventListener('click', function () {
        AI.open = !AI.open;
        panel.classList.toggle('hidden', !AI.open);
        if (AI.open) {
          renderMessages();
          const input = document.getElementById('ai-input');
          if (input) input.focus();
          checkAvailability();
        }
      });
    }
    const close = document.getElementById('ai-close');
    if (close) close.addEventListener('click', function () {
      AI.open = false;
      panel.classList.add('hidden');
    });
    const clearChat = document.getElementById('ai-clear-chat');
    if (clearChat) clearChat.addEventListener('click', function () {
      AI.messages = [];
      save();
      renderMessages();
    });
    const cfgBtn = document.getElementById('ai-config-btn');
    if (cfgBtn) cfgBtn.addEventListener('click', function () {
      if (RA2.modules.settings) RA2.modules.settings.open();
    });
    const send = document.getElementById('ai-send');
    const historyBtn = document.getElementById('ai-history');
    if (historyBtn) {
      historyBtn.addEventListener('click', function () {
        AI.listOpen = !AI.listOpen;
        const host = document.getElementById('ai-session-list');
        if (host) host.classList.toggle('hidden', !AI.listOpen);
        if (AI.listOpen) loadSessions();
      });
    }
    if (send) send.addEventListener('click', sendMessage);
    const input = document.getElementById('ai-input');
    if (input) {
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendMessage();
        }
      });
    }
  }

  /** 检查是否已配置（决定悬浮球样式与提示） */
  async function checkAvailability() {
    try {
      const res = await fetch('/api/ai/config').then((r) => r.json());
      AI.available = !!res.hasKey && !!res.enabled;
      const ball = document.getElementById('ai-ball');
      if (ball) ball.classList.toggle('ai-not-ready', !AI.available);
      const foot = document.getElementById('ai-foot');
      if (foot) {
        foot.textContent = AI.available
          ? (res.model || '') + ' · 就绪'
          : '未配置：点右上角 ⚙ 填写 API Key 并启用';
      }
    } catch (_) {
      AI.available = false;
    }
  }

  function renderMessages() {
    const host = document.getElementById('ai-messages');
    if (!host) return;
    if (!AI.messages.length) {
      host.innerHTML =
        '<div class="ai-empty">' +
        '<p>我是工坊的内置助手，可以帮你：</p>' +
        '<ul>' +
        '<li>解释格式与参数（SHP / VXL / HVA / TMP / 调色板）</li>' +
        '<li>说明某个面板怎么用、某个 API 需要什么参数</li>' +
        '<li>排查「为什么生成的东西不对」</li>' +
        '</ul>' +
        '<p class="dim">先点右上角 ⚙ 配置 API Key。</p>' +
        '</div>';
      return;
    }
    host.innerHTML = '';
    for (const m of AI.messages) {
      const row = document.createElement('div');
      row.className = 'ai-msg ' + m.role;
      const imgBadge = hasImage(m.content) ? '<span class="ai-img-badge" title="这条消息带了画布截图">📷</span>' : '';
      row.innerHTML = '<div class="ai-bubble">' + imgBadge + renderMarkdown(textOf(m.content)) + '</div>';
      host.appendChild(row);
    }
    host.scrollTop = host.scrollHeight;
  }

  /**
   * 收集当前界面上下文，让 AI 知道用户在看什么。
   * 这些信息会作为一条 system 消息附在对话前面。
   */

  /** 当前面板的画布 → 缩放后的 PNG dataURL（长边 ≤ 512，省 token） */
  const CANVAS_BY_VIEW = {
    'view-shp': 'shp-canvas',
    'view-vxl': 'vxl-3d',
    'view-skel': 'skel-canvas',
    'view-tmp': 'tmp-preview',
    'view-style': 'style-ref-canvas',
  };


  /**
   * 把画布翻译成「结构化文字特征」。
   *
   * 为什么需要：模型的多模态「看清楚细节」的能力有限（尤其像素画）。
   * 但它对数字和文字很敏感——所以把尺寸/色数/主色/透明度/内容框
   * 精确算出来告诉它，它就能做出准确的判断（比如"色数超标"）。
   */
  function canvasFeatures(canvas) {
    const W = canvas.width;
    const H = canvas.height;
    if (!W || !H) return null;
    let data;
    try {
      data = canvas.getContext('2d').getImageData(0, 0, W, H).data;
    } catch (e) {
      return null;
    }
    let nonEmpty = 0;
    let sumLum = 0;
    let sumLum2 = 0;
    let minX = W, minY = H, maxX = -1, maxY = -1;
    const colourMap = new Map();
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const a = data[i + 3];
        if (a < 8) continue; // 算透明
        nonEmpty++;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        sumLum += lum;
        sumLum2 += lum * lum;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        // 量化到每通道 5bit（32 级），避免色数虚高
        const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        const rec = colourMap.get(key);
        if (rec) rec.n++;
        else colourMap.set(key, { n: 1, r, g, b });
      }
    }
    if (!nonEmpty) return { 显示画布: W + '×' + H, 内容: '全透明（空画布）' };
    const mean = sumLum / nonEmpty;
    const std = Math.sqrt(Math.max(0, sumLum2 / nonEmpty - mean * mean));
    const top = [...colourMap.values()].sort((a, b2) => b2.n - a.n).slice(0, 5).map(function (c) {
      const hex = '#' + [c.r, c.g, c.b].map(function (v) { return v.toString(16).padStart(2, '0'); }).join('');
      return hex + ' ' + Math.round((c.n / nonEmpty) * 100) + '%';
    });
    return {
      显示画布: W + '×' + H + '（共 ' + W * H + ' 像素，含缩放）',
      非透明像素: nonEmpty + '（' + Math.round((nonEmpty / (W * H)) * 100) + '%）',
      内容区域: nonEmpty ? ('x ' + minX + '~' + maxX + ', y ' + minY + '~' + maxY + '（' + (maxX - minX + 1) + '×' + (maxY - minY + 1) + '）') : '无',
      不同颜色: colourMap.size + ' 种（量化到 5bit/通道后）',
      平均亮度: mean.toFixed(1) + '（0~255）',
      亮度标准差: std.toFixed(1),
      主色: top,
    };
  }

  function captureCanvas() {
    const chk = document.getElementById('ai-attach-canvas');
    if (chk && !chk.checked) return null;
    const active = document.querySelector('.view.active');
    if (!active || !active.id) return null;
    const canvasId = CANVAS_BY_VIEW[active.id];
    if (!canvasId) return null;
    const src = document.getElementById(canvasId);
    if (!src || !src.width || !src.height) return null;
    // 判断画布是否有内容（全透明就跳过）
    try {
      const cctx = src.getContext('2d');
      const d = cctx.getImageData(0, 0, src.width, src.height).data;
      let nonEmpty = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 0) nonEmpty++;
      if (nonEmpty < 10) return null;
    } catch (e) {
      return null;
    }
    // 【缩放策略】按模型侧的自动缩放规则反向优化：
    //   · 总像素 < 544×544 → 模型会「保持长宽比放大」→ 我们先放大（最近邻，更锐利）
    //   · > 1300×1300    → 模型会缩小 → 我们先缩（省流量）
    //   · 中间区间         → 原样
    // 关键：像素图必须用最近邻放大，否则模型的放大插值会把像素画糊掉。
    const MIN_SIDE = 544;
    const MAX_SIDE = 1300;
    const longSide = Math.max(src.width, src.height);
    const shortSide = Math.min(src.width, src.height);
    let scale = 1;
    if (longSide > MAX_SIDE) {
      scale = MAX_SIDE / longSide;
    } else if (shortSide < MIN_SIDE) {
      // 按短边补到 MIN_SIDE，让整张图达到模型的最小像素量
      scale = Math.min(MIN_SIDE / Math.max(1, shortSide), MAX_SIDE / longSide, 4);
    }
    const w = Math.max(1, Math.round(src.width * scale));
    const h = Math.max(1, Math.round(src.height * scale));
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const octx = out.getContext('2d');
    octx.imageSmoothingEnabled = false; // 最近邻：像素图放大不糊
    octx.drawImage(src, 0, 0, w, h);
    return {
      dataUrl: out.toDataURL('image/png'),
      w: src.width, h: src.height, canvasId,
      sentW: w, sentH: h,
    };
  }

  function collectContext() {
    const ctx = {};
    // 1) 当前面板
    const active = document.querySelector('.view.active');
    if (active && active.id) ctx.view = active.id;

    // 2) 当前文件（各面板的 state 里有 path）
    const modules = RA2.modules || {};
    const fileSources = [
      { mod: modules.shp, label: 'SHP' },
      { mod: modules.vxl, label: 'VXL' },
      { mod: modules.pal, label: '调色板' },
      { mod: modules.skel, label: '骨架' },
    ];
    for (const src of fileSources) {
      const st = src.mod && src.mod.state;
      if (st && typeof st.path === 'string' && st.path) {
        ctx.file = st.path;
        break;
      }
      if (st && st.current && st.current.id) {
        ctx.file = '骨架 ' + st.current.id;
        break;
      }
    }

    // 3) 当前界面参数（几种常见的）
    const params = {};
    const num = (id) => {
      const el = document.getElementById(id);
      return el && el.value !== '' ? Number(el.value) : undefined;
    };
    const str = (id) => {
      const el = document.getElementById(id);
      return el && el.value ? String(el.value) : undefined;
    };
    if (str('tmp-theater')) params['TMP 场景'] = str('tmp-theater');
    if (num('tmp-landtype') != null) params['地表类型'] = num('tmp-landtype');
    if (num('skel-fps') != null) params['骨骼 FPS'] = num('skel-fps');
    if (str('style-id')) params['风格 ID'] = str('style-id');
    if (str('style-pixel-preset')) params['像素化预设'] = str('style-pixel-preset');
    if (str('shp-pal-select')) params['调色板文件'] = str('shp-pal-select');
    if (Object.keys(params).length) ctx.params = params;

    // 3.4) 真实文件信息（从 state 的原始数据算，比从显示画布算准得多）
    try {
      const m2 = RA2.modules || {};
      const parts2 = [];
      if (m2.shp && m2.shp.state && m2.shp.state.shp) {
        const sh = m2.shp.state.shp;
        parts2.push('SHP 画布 ' + sh.width + '×' + sh.height + '，共 ' + sh.frames.length + ' 帧');
        const ci = m2.shp.state.frIndex || 0;
        const fr = sh.frames[ci];
        if (fr) {
          // 注意：前端把 header 拍平了，帧上直接是 x/y/w/h（不是 fr.header.xxx）
          const W2 = fr.w;
          const H2 = fr.h;
          parts2.push('当前帧 #' + ci + '（' + W2 + '×' + H2 + '，帧头偏移 x=' + fr.x + ' y=' + fr.y + '）');
          let ne = 0, mnX = W2, mnY = H2, mxX = -1, mxY = -1;
          const idxSet = new Set();
          for (let y = 0; y < H2; y++) {
            for (let x = 0; x < W2; x++) {
              const v = fr.pixels[y * W2 + x];
              if (!v) continue;
              ne++;
              idxSet.add(v);
              if (x < mnX) mnX = x;
              if (x > mxX) mxX = x;
              if (y < mnY) mnY = y;
              if (y > mxY) mxY = y;
            }
          }
          const total = W2 * H2;
          parts2.push('非透明 ' + ne + '/' + total + '（' + Math.round((ne / total) * 100) + '%）');
          if (ne) {
            parts2.push('内容框 x ' + mnX + '~' + mxX + ', y ' + mnY + '~' + mxY + '（' + (mxX - mnX + 1) + '×' + (mxY - mnY + 1) + '）');
            parts2.push('用到的调色板索引 ' + idxSet.size + ' 个');
          }
        }
      }
      if (m2.vxl && m2.vxl.state && m2.vxl.state.vxl) {
        const vx = m2.vxl.state.vxl;
        parts2.push('VXL 共 ' + vx.sections.length + ' 段');
        const si2 = m2.vxl.state.section || 0;
        const sec0 = vx.sections[si2];
        if (sec0 && sec0.grid) {
          let used2 = 0;
          for (let i = 0; i < sec0.grid.used.length; i++) if (sec0.grid.used[i]) used2++;
          parts2.push('当前段 #' + si2 + '「' + (sec0.header.name || '') + '」网格 ' + sec0.grid.xSize + '×' + sec0.grid.ySize + '×' + sec0.grid.zSize + '，实体素 ' + used2);
        }
      }
      if (m2.pal && m2.pal.state && m2.pal.state.rgb6) {
        parts2.push('调色板 256 色');
      }
      if (parts2.length) ctx.fileInfo = parts2.join('；');
    } catch (e) { /* 忽略 */ }

    // 3.5) 当前画布的结构化特征（弥补模型看图不准）
    try {
      const active2 = document.querySelector('.view.active');
      const cid = active2 && active2.id ? CANVAS_BY_VIEW[active2.id] : null;
      const cv = cid ? document.getElementById(cid) : null;
      if (cv) {
        const feat = canvasFeatures(cv);
        if (feat) ctx.canvasFeatures = feat;
      }
    } catch (e) { /* 忽略 */ }

    // 4) 最近操作（从活动面板状态取）
    if (RA2.modules.activity && RA2.modules.activity.state && RA2.modules.activity.state.items) {
      ctx.recent = RA2.modules.activity.state.items.slice(-6).map(function (it) {
        return { at: it.at, path: it.path, status: it.status };
      });
    }
    return ctx;
  }

  async function sendMessage() {
    if (AI.busy) return;
    const input = document.getElementById('ai-input');
    const text = input ? String(input.value || '').trim() : '';
    if (!text) return;
    if (!AI.available) {
      U.toast('先配置 API Key 并启用（点面板右上角 ⚙）', 'warn');
      return;
    }
    // 带图：把当前面板画布截图附在消息里（多模态）
    const shot = captureCanvas();
    if (shot) {
      AI.messages.push({
        role: 'user',
        content: [
          { type: 'text', text: text },
          { type: 'image_url', image_url: { url: shot.dataUrl, detail: 'auto' } },
        ],
        _shot: { w: shot.w, h: shot.h },
      });
    } else {
      AI.messages.push({ role: 'user', content: text });
    }
    if (input) input.value = '';
    save();
    renderMessages();
    // 把用户消息先存到服务端会话（带图标记）
    persistMessages([{ role: 'user', content: text, hadImage: !!shot }]);
    AI.busy = true;
    const btn = document.getElementById('ai-send');
    if (btn) { btn.disabled = true; btn.textContent = '思考中…'; }
    // 占位消息（显示"正在输入"）
    const placeholder = { role: 'assistant', content: '…' };
    AI.messages.push(placeholder);
    renderMessages();
    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: AI.messages.slice(0, -1),
          context: collectContext(),
          enableTools: (function () { const c = document.getElementById('ai-enable-tools'); return c ? c.checked : false; })(),
        }),
      }).then((r) => r.json());
      AI.messages.pop(); // 去掉占位
      if (res.ok && res.result && res.result.ok) {
        const used = res.result.toolCalls || [];
        if (used.length) {
          const lines = used.map(function (t) {
            return (t.ok ? '✅ ' : '⚠️ ') + t.name + '(' + String(t.args || '').slice(0, 60) + ')';
          });
          AI.messages.push({ role: 'assistant', content: '🔧 调用了 ' + used.length + ' 个工具：\n' + lines.join('\n') });
        }
        AI.messages.push({ role: 'assistant', content: res.result.content });
        persistMessages([{ role: 'assistant', content: String(res.result.content || '') }]);
        loadSessions();
        const foot = document.getElementById('ai-foot');
        if (foot && res.result.usage) {
          foot.textContent = '本次 ' + (res.result.usage.total || '?') + ' tokens · ' + res.result.ms + 'ms';
        }
      } else {
        const err = (res.result && res.result.error) || res.error || '未知错误';
        AI.messages.push({ role: 'assistant', content: '⚠ 出错了：' + err });
      }
    } catch (e) {
      AI.messages.pop();
      AI.messages.push({ role: 'assistant', content: '⚠ 请求失败：' + e.message });
    } finally {
      AI.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = '发送'; }
      save();
      renderMessages();
    }
  }


  /**
   * 轻量 Markdown 渲染（不引第三方库）
   * 支持：粗体、斜体、行内代码、代码块、标题、列表、分隔线、引用
   * 安全：先 escapeHtml 再替换 Markdown 标记，避免 XSS
   */
/** 从消息 content 里取纯文字（多模态时是片段数组） */
  function textOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .filter(function (p) { return p && p.type === 'text'; })
        .map(function (p) { return p.text || ''; })
        .join('\n');
    }
    return '';
  }

  /** 消息里是否带图 */
  function hasImage(content) {
    return Array.isArray(content) && content.some(function (p) { return p && p.type === 'image_url'; });
  }

  function renderMarkdown(text) {
    if (!text) return '';
    // ① 先转义 HTML（关键：顺序不能反）
    let s = escapeHtml(text);

    // ② 代码块 ```...```（先处理，避免里面的内容被后续规则破坏）
    const codeBlocks = [];
    s = s.replace(/```[a-zA-Z0-9]*\n?([\s\S]*?)```/g, function (m, code) {
      codeBlocks.push('<pre class="md-code">' + code.replace(/^\n+|\n+$/g, '') + '</pre>');
      return '\u0000CODE' + (codeBlocks.length - 1) + '\u0000';
    });

    // ③ 行内代码 `...`
    s = s.replace(/`([^`\n]+)`/g, '<code class="md-inline">$1</code>');

    // ④ 标题（#### 到 #）
    s = s.replace(/^###### (.+)$/gm, '<h6 class="md-h">$1</h6>');
    s = s.replace(/^##### (.+)$/gm, '<h5 class="md-h">$1</h5>');
    s = s.replace(/^#### (.+)$/gm, '<h4 class="md-h">$1</h4>');
    s = s.replace(/^### (.+)$/gm, '<h3 class="md-h">$1</h3>');
    s = s.replace(/^## (.+)$/gm, '<h2 class="md-h">$1</h2>');
    s = s.replace(/^# (.+)$/gm, '<h1 class="md-h">$1</h1>');

    // ⑤ 分隔线
    s = s.replace(/^[-*_]{3,}$/gm, '<hr class="md-hr">');

    // ⑥ 粗体 / 斜体
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

    // ⑦ 引用 >
    s = s.replace(/^&gt; (.+)$/gm, '<blockquote class="md-quote">$1</blockquote>');

    // ⑦.5 表格：| a | b |  +  |---|---|  （AI 经常用，必须渲染）
    (function () {
      const lines = s.split('\n');
      const out = [];
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        // 表格头：至少两列，且下一行是分隔行
        const next = lines[i + 1] || '';
        const isHeader = /^\s*\|.+\|\s*$/.test(line);
        const isSep = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(next);
        if (isHeader && isSep) {
          const splitRow = (row) =>
            row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
          const headers = splitRow(line);
          const aligns = splitRow(next).map((c) => {
            const left = c.startsWith(':');
            const right = c.endsWith(':');
            if (left && right) return 'center';
            if (right) return 'right';
            return 'left';
          });
          i += 2;
          const rows = [];
          while (i < lines.length && /^\s*\|.+\|\s*$/.test(lines[i])) {
            rows.push(splitRow(lines[i]));
            i++;
          }
          const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          let html = '<table class="md-table"><thead><tr>';
          headers.forEach(function (h2, idx) {
            html += '<th style="text-align:' + (aligns[idx] || 'left') + '">' + esc(h2) + '</th>';
          });
          html += '</tr></thead><tbody>';
          rows.forEach(function (r) {
            html += '<tr>';
            headers.forEach(function (_h, idx) {
              html += '<td style="text-align:' + (aligns[idx] || 'left') + '">' + esc(r[idx] || '') + '</td>';
            });
            html += '</tr>';
          });
          html += '</tbody></table>';
          out.push(html);
          continue;
        }
        out.push(line);
        i++;
      }
      s = out.join('\n');
    })();

    // ⑧ 列表：按行扫描，把连续的 - / * / 数字 项包成 ul/ol
    const lines = s.split('\n');
    const out = [];
    let listType = null; // 'ul' | 'ol'
    function closeList() {
      if (listType) { out.push('</' + listType + '>'); listType = null; }
    }
    for (const line of lines) {
      const ulMatch = line.match(/^\s*[-*+] (.+)$/);
      const olMatch = line.match(/^\s*\d+\. (.+)$/);
      if (ulMatch) {
        if (listType !== 'ul') { closeList(); out.push('<ul class="md-list">'); listType = 'ul'; }
        out.push('<li>' + ulMatch[1] + '</li>');
      } else if (olMatch) {
        if (listType !== 'ol') { closeList(); out.push('<ol class="md-list">'); listType = 'ol'; }
        out.push('<li>' + olMatch[1] + '</li>');
      } else {
        closeList();
        out.push(line);
      }
    }
    closeList();
    s = out.join('\n');

    // ⑨ 段落：连续两个换行 → 段落分隔，单个换行 → <br>
    const parts = s.split(/\n{2,}/);
    s = parts.map(function (block) {
      block = block.trim();
      if (!block) return '';
      // 已经是块级元素（标题/列表/代码/分隔线）就不包 <p>
      if (/^<(h[1-6]|ul|ol|pre|hr|blockquote)/.test(block)) return block;
      return '<p class="md-p">' + block.replace(/\n/g, '<br>') + '</p>';
    }).filter(Boolean).join('\n');

    // ⑩ 还原代码块
    s = s.replace(/\u0000CODE(\d+)\u0000/g, function (m, idx) {
      return codeBlocks[Number(idx)] || '';
    });

    return s;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function save() {
    try {
      // 图片 base64 太大，不存进 sessionStorage（只存文字 + 是否有图的标记）
      const slim = AI.messages.slice(-30).map(function (m) {
        if (Array.isArray(m.content)) {
          return { role: m.role, content: textOf(m.content), _hadImage: hasImage(m.content) };
        }
        return m;
      });
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(slim));
    } catch (_) {
      /* 忽略 */
    }
  }


  // ---- 会话管理（持久化到服务端 out/ai-sessions.json）----

  /** 拉取会话列表 */
  async function loadSessions() {
    try {
      const r = await fetch('/api/ai/sessions').then((x) => x.json());
      AI.sessions = r.sessions || [];
      const active = r.activeId;
      // 如果当前没有会话 id，且服务端有活跃会话，切过去
      if (!AI.sessionId && active) {
        await switchSession(active, false);
      }
      renderSessionList();
    } catch (e) {
      /* 忽略 */
    }
  }

  /** 渲染会话列表 */
  function renderSessionList() {
    const host = document.getElementById('ai-session-list');
    if (!host) return;
    const items = AI.sessions.map(function (s) {
      const t = String(s.updatedAt || '').replace('T', ' ').slice(5, 16);
      const active = s.id === AI.sessionId ? ' active' : '';
      return '<div class="ai-session-item' + active + '" data-id="' + escapeHtml(s.id) + '">' +
        '<div class="ai-session-title">' + escapeHtml(s.title || '未命名') + '</div>' +
        '<div class="ai-session-meta">' + escapeHtml(t) + ' · ' + s.messageCount + ' 条</div>' +
        '<button class="ai-session-del" data-del="' + escapeHtml(s.id) + '" title="删除这个会话">×</button>' +
        '</div>';
    }).join('');
    host.innerHTML =
      '<div class="ai-session-head">' +
      '  <span>历史会话（' + AI.sessions.length + '）</span>' +
      '  <button class="mini" id="ai-session-new">+ 新对话</button>' +
      '</div>' +
      '<div class="ai-session-body">' + (items || '<div class="ai-session-empty">还没有历史会话</div>') + '</div>';

    // 绑定
    host.querySelectorAll('.ai-session-item').forEach(function (el) {
      el.addEventListener('click', function (ev) {
        if (ev.target && ev.target.dataset && ev.target.dataset.del) return;
        switchSession(el.dataset.id, true);
      });
    });
    host.querySelectorAll('.ai-session-del').forEach(function (btn) {
      btn.addEventListener('click', async function (ev) {
        ev.stopPropagation();
        const id = btn.dataset.del;
        if (!confirm('删除这个会话？删除后无法恢复。')) return;
        try {
          await fetch('/api/ai/sessions/delete', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: id }),
          });
          if (AI.sessionId === id) AI.sessionId = null;
          await loadSessions();
          if (!AI.sessionId) {
            const r2 = await fetch('/api/ai/sessions/active').then((x) => x.json());
            if (r2.session) await switchSession(r2.session.id, true);
            else { AI.messages = []; renderMessages(); }
          }
        } catch (e) { U.toast('删除失败：' + e.message, 'error'); }
      });
    });
    const nb = document.getElementById('ai-session-new');
    if (nb) nb.addEventListener('click', newSession);
  }

  /** 切换到某个会话 */
  async function switchSession(id, reload) {
    try {
      const r = await fetch('/api/ai/sessions/get?id=' + encodeURIComponent(id)).then((x) => x.json());
      if (!r.ok || !r.session) throw new Error(r.error || '会话不存在');
      AI.sessionId = id;
      AI.messages = (r.session.messages || []).map(function (m) {
        return { role: m.role, content: m.content, _hadImage: m.hadImage };
      });
      await fetch('/api/ai/sessions/active', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: id }),
      });
      if (reload) renderMessages();
      renderSessionList();
    } catch (e) {
      U.toast('切换会话失败：' + e.message, 'error');
    }
  }

  /** 新建会话 */
  async function newSession() {
    try {
      const r = await fetch('/api/ai/sessions/new', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((x) => x.json());
      if (r.ok && r.session) {
        AI.sessionId = r.session.id;
        AI.messages = [];
        renderMessages();
        await loadSessions();
        U.toast('已新建对话', 'ok');
      }
    } catch (e) {
      U.toast('新建失败：' + e.message, 'error');
    }
  }

  /** 把当前消息追加到服务端会话 */
  async function persistMessages(items) {
    if (!AI.sessionId || !items || !items.length) return;
    try {
      await fetch('/api/ai/sessions/append', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: AI.sessionId, items: items }),
      });
    } catch (e) {
      /* 忽略：下次再存 */
    }
  }

  function restore() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (raw) AI.messages = JSON.parse(raw);
    } catch (_) {
      AI.messages = [];
    }
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.ai = { init: init, state: AI, check: checkAvailability };
})(window.RA2 = window.RA2 || {});
