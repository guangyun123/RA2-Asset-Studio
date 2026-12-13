/* =========================================================================
   settings.js — 设置面板（快捷键 + 语言）

   能力：
   · 快捷键：动作 → 组合键，支持点击录制、单项重置、全部恢复默认
   · 语言：中文 / English 切换（走 RA2.i18n）
   · 配置存 localStorage（ra2.shortcuts / ra2.lang），刷新后保持

   默认键位参考 Photoshop 习惯：
   · 空格 + 拖拽 = 平移画布
   · 滚轮 = 垂直平移，Shift + 滚轮 = 水平平移
   · Alt / Ctrl + 滚轮 = 缩放
   · Ctrl+0 = 适应窗口，Ctrl+S 保存，Ctrl+Z 撤销
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const STORAGE_KEY = 'ra2.shortcuts';

  /** 动作定义（id / 默认键 / 说明 key） */
  const ACTIONS = [
    { id: 'view.pan', def: 'Space', label: 'action.view.pan', group: '视图' },
    { id: 'view.zoomIn', def: 'Ctrl+=', label: 'action.view.zoomIn', group: '视图' },
    { id: 'view.zoomOut', def: 'Ctrl+-', label: 'action.view.zoomOut', group: '视图' },
    { id: 'view.zoomFit', def: 'Ctrl+0', label: 'action.view.zoomFit', group: '视图' },
    { id: 'view.wheelPan', def: 'Wheel', label: 'action.view.wheelPan', group: '视图' },
    { id: 'view.wheelPanH', def: 'Shift+Wheel', label: 'action.view.wheelPanH', group: '视图' },
    { id: 'view.wheelZoom', def: 'Alt+Wheel', label: 'action.view.wheelZoom', group: '视图' },
    { id: 'edit.undo', def: 'Ctrl+Z', label: 'action.edit.undo', group: '编辑' },
    { id: 'edit.redo', def: 'Ctrl+Shift+Z', label: 'action.edit.redo', group: '编辑' },
    { id: 'edit.save', def: 'Ctrl+S', label: 'action.edit.save', group: '编辑' },
    { id: 'edit.saveAs', def: 'Ctrl+Shift+S', label: 'action.edit.saveAs', group: '编辑' },
    { id: 'edit.delete', def: 'Delete', label: 'action.edit.delete', group: '编辑' },
    { id: 'tool.brush', def: 'B', label: 'action.tool.brush', group: '工具' },
    { id: 'tool.eraser', def: 'E', label: 'action.tool.eraser', group: '工具' },
    { id: 'tool.fill', def: 'G', label: 'action.tool.fill', group: '工具' },
    { id: 'tool.picker', def: 'I', label: 'action.tool.picker', group: '工具' },
    { id: 'anim.play', def: 'P', label: 'action.anim.play', group: '动画' },
    { id: 'anim.prev', def: 'ArrowLeft', label: 'action.anim.prev', group: '动画' },
    { id: 'anim.next', def: 'ArrowRight', label: 'action.anim.next', group: '动画' },
  ];

  const S = {
    inited: false,
    bindings: {},
    recording: null, // 正在录制的动作 id
  };

  function defaultBindings() {
    const out = {};
    for (const a of ACTIONS) out[a.id] = a.def;
    return out;
  }

  function loadBindings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const saved = raw ? JSON.parse(raw) : {};
      const base = defaultBindings();
      for (const k of Object.keys(base)) {
        if (typeof saved[k] === 'string') base[k] = saved[k];
      }
      return base;
    } catch (_) {
      return defaultBindings();
    }
  }

  function saveBindings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(S.bindings));
    } catch (_) {
      /* 忽略 */
    }
  }

  /** 把键盘事件转成组合键字符串（如 Ctrl+Shift+Z） */
  function eventToCombo(ev) {
    const parts = [];
    if (ev.ctrlKey) parts.push('Ctrl');
    if (ev.altKey) parts.push('Alt');
    if (ev.shiftKey) parts.push('Shift');
    // 防御：Electron / IME / 合成的 keydown 事件里 ev.key 可能是 undefined，
    // 直接读 .length 会抛 "Cannot read properties of undefined (reading 'length')"
    // （在输入框里用键盘选 datalist 候选就踩到过）
    let key = typeof ev.key === 'string' ? ev.key : '';
    if (!key) return '';
    if (key === ' ') key = 'Space';
    else if (key === 'Escape') return 'Escape';
    else if (key === 'Delete' || key === 'Backspace') key = 'Delete';
    else if (key.length === 1) key = key.toUpperCase();
    if (['Control', 'Alt', 'Shift', 'Meta'].indexOf(key) >= 0) return ''; // 单按修饰键不记录
    parts.push(key);
    return parts.join('+');
  }

  /** 判断一次事件是否匹配某个动作 */
  function matches(actionId, ev) {
    const combo = S.bindings[actionId];
    if (!combo) return false;
    return eventToCombo(ev) === combo;
  }

  /** 找出与 combo 冲突的动作（同键位的其它动作）；excludeId 用于录制时排除自己 */
  function findConflicts(combo, excludeId) {
    if (!combo) return [];
    return ACTIONS.filter(function (a) {
      return a.id !== excludeId && S.bindings[a.id] === combo;
    }).map(function (a) {
      return a.id;
    });
  }

  /** 当前所有冲突分组（用于列表高亮） */
  function allConflicts() {
    const byCombo = {};
    for (const a of ACTIONS) {
      const c = S.bindings[a.id];
      if (!c) continue;
      if (!byCombo[c]) byCombo[c] = [];
      byCombo[c].push(a.id);
    }
    const out = {};
    for (const c of Object.keys(byCombo)) {
      if (byCombo[c].length > 1) {
        for (const id of byCombo[c]) out[id] = byCombo[c].filter(function (x) { return x !== id; });
      }
    }
    return out;
  }

  /** 动作 id → 显示名（用于提示） */
  function actionLabel(id) {
    const a = ACTIONS.find(function (x) { return x.id === id; });
    if (!a) return id;
    return RA2.i18n ? RA2.i18n.t(a.label, a.label) : a.label;
  }

  /** 打开设置面板 */
  /** 目录页：显示当前路径 + 浏览 / 保存 / 打开 */
  function bindDirPane() {
    const input = document.getElementById('settings-game-dir');
    const status = document.getElementById('settings-dir-status');
    if (!input) return;

    const cfg = (RA2.state && RA2.state.config) || {};
    input.value = cfg.gameDir || '';
    const dbInput = document.getElementById('settings-global-db');
    if (dbInput) dbInput.value = cfg.globalDb || '';
    if (status) status.textContent = cfg.gameDir ? '已设置' : '尚未设置';

    // CSF 扫描开关（默认关）：切换后立即保存并刷新素材扫描
    const csfBox = document.getElementById('settings-scan-csf');
    if (csfBox) {
      csfBox.checked = cfg.scanCsf === true;
      csfBox.addEventListener('change', async function () {
        const on = csfBox.checked === true;
        try {
          const r = await RA2.api.postJson('/api/config', { scanCsf: on });
          if (!r.ok) throw new Error(r.error || '保存失败');
          RA2.state.config = r.config;
          if (RA2.ensureScan) {
            try { await RA2.ensureScan(true); } catch (_) { /* 忽略 */ }
          }
          U.toast(on ? 'CSF 扫描已开启' : 'CSF 扫描已关闭', 'ok');
        } catch (e) {
          U.toast('保存失败：' + e.message, 'err');
          csfBox.checked = !on;
        }
      });
    }

    const pickBtn = document.getElementById('settings-pick-dir');
    if (pickBtn) {
      pickBtn.addEventListener('click', function () {
        U.pickGameDir({ onDone: function (dir) {
          input.value = dir;
          if (status) status.textContent = '已设置（保存到 out/config.json）';
        } });
      });
    }

    const saveBtn = document.getElementById('settings-save-dir');
    if (saveBtn) {
      saveBtn.addEventListener('click', async function () {
        const dir = String(input.value || '').trim();
        try {
          if (!dir) { U.toast('路径不能为空', 'warn'); return; }
          const dbVal = dbInput ? String(dbInput.value || '').trim() : '';
          const r = await RA2.api.postJson('/api/config', {
            gameDir: dir,
            globalDb: dbVal,
            scanCsf: csfBox ? csfBox.checked === true : false,
          });
          if (!r.ok) throw new Error(r.error || '保存失败');
          RA2.state.config = r.config;
          if (status) status.textContent = '已保存到 ' + r.path;
          U.toast('游戏目录已保存', 'ok');
        } catch (e) {
          U.toast('保存失败：' + e.message, 'err');
        }
      });
    }

    const openBtn = document.getElementById('settings-open-dir');
    if (openBtn) {
      openBtn.addEventListener('click', function () {
        const dir = String(input.value || '').trim();
        if (!dir) { U.toast('先填一个路径', 'warn'); return; }
        if (window.ra2Desktop && window.ra2Desktop.openPath) window.ra2Desktop.openPath(dir);
        else U.toast('浏览器版不支持打开目录', 'warn');
      });
    }
  }

  function open() {
    injectModal();
    bindDirPane();
    renderShortcuts();
    renderLanguage();
    const modal = document.getElementById('settings-modal');
    if (modal) modal.classList.remove('hidden');
  }

  function close() {
    const modal = document.getElementById('settings-modal');
    if (modal) modal.classList.add('hidden');
    S.recording = null;
  }

  /** 动态注入设置面板（避免改动主 HTML 结构） */
  function injectModal() {
    if (document.getElementById('settings-modal')) return;
    const html = `
      <div class="modal-overlay hidden" id="settings-modal">
        <div class="modal-box" style="max-width:760px;width:760px;max-height:86vh;display:flex;flex-direction:column">
          <div class="modal-title" style="display:flex;justify-content:space-between;align-items:center">
            <span id="settings-title">设置</span>
            <button class="mini" id="settings-x">×</button>
          </div>
          <div class="modal-tabs">
            <button class="modal-tab active" data-stab="shortcuts" id="stab-shortcuts">快捷键</button>
            <button class="modal-tab" data-stab="language" id="stab-language">语言</button>
            <button class="modal-tab" data-stab="dir" id="stab-dir">目录</button>
            <button class="modal-tab" data-stab="ai" id="stab-ai">AI 助手</button>
          </div>
          <div class="modal-body" style="flex:1;overflow-y:auto;padding:4px 0">
            <div id="settings-pane-shortcuts">
              <p class="hint" id="settings-sc-hint">点击按键框后按下新的组合键即可重新绑定；Esc 取消，Delete 清空。</p>
              <div class="shortcut-warn hidden" id="settings-conflict-tip"></div>
              <div class="shortcut-list" id="settings-shortcuts"></div>
              <div class="toolbar" style="margin-top:10px">
                <button class="btn" id="settings-sc-reset-all">全部恢复默认</button>
                <span class="dim">快捷键保存在本机（localStorage），换电脑不通用。</span>
              </div>
            </div>
            <div id="settings-pane-ai" class="hidden">
              <p class="hint">
                内置 AI 助手需要一个大模型 API（OpenAI 兼容协议）。Key 只存在本机
                <code>out/ai-config.json</code>，由后端代理调用，不会出现在前端页面里。
              </p>
              <div class="ai-form">
                <label class="ops-item"><span>服务商</span>
                  <select id="ai-provider" class="select"></select>
                </label>
                <label class="ops-item"><span>Base URL</span>
                  <input type="text" id="ai-baseurl" class="input" placeholder="https://api.deepseek.com/v1" />
                </label>
                <label class="ops-item"><span>模型</span>
                  <input type="text" id="ai-model" class="input" placeholder="deepseek-chat" />
                </label>
                <label class="ops-item"><span>API Key</span>
                  <input type="password" id="ai-apikey" class="input" placeholder="留空 = 不修改" />
                </label>
                <label class="ops-item"><span>系统提示词</span>
                  <textarea id="ai-system" class="input" rows="4"></textarea>
                </label>
                <label class="chk"><input type="checkbox" id="ai-enabled" /> 启用 AI 助手</label>
              </div>
              <div class="toolbar">
                <button class="btn primary" id="ai-save">保存</button>
                <button class="btn" id="ai-test">测试连通性</button>
                <button class="btn" id="ai-clear">清空 Key</button>
                <span class="dim" id="ai-status"></span>
              </div>
            </div>
            <div id="settings-pane-dir" class="hidden">
              <p class="hint">
                游戏目录用来扫描素材（SHP / VXL / HVA / PAL / MIX 等）。
                设好后，各面板左侧文件浏览器的「游戏目录」按钮会一键跳到这里。
              </p>
              <div class="ai-form">
                <label class="ops-item"><span>当前游戏目录</span>
                  <input type="text" id="settings-game-dir" class="input" placeholder="未设置" />
                </label>
                <label class="ops-item"><span>全局文件名库</span>
                  <input type="text" id="settings-global-db" class="input" placeholder="留空 = 自动找（XCC 的 global mix database.dat）" />
                </label>
                <div class="ops-item"><span>扫描 CSF</span>
                  <label class="dim" style="display:flex;align-items:center;gap:7px;line-height:26px">
                    <input type="checkbox" id="settings-scan-csf" />
                    把游戏目录里的 .csf 也列进素材浏览器（默认关）
                  </label>
                </div>
              </div>
              <div class="toolbar">
                <button class="btn primary" id="settings-pick-dir">浏览…</button>
                <button class="btn" id="settings-save-dir">保存路径</button>
                <button class="btn" id="settings-open-dir">打开目录</button>
              </div>
              <p class="hint" style="margin-top:10px">
                保存后写入 <code>out/config.json</code>，重启仍然生效。<br />
                桌面版可以直接调系统目录选择器；浏览器版拿不到绝对路径，请手动粘贴。
              </p>
              <p class="hint" id="settings-dir-status"></p>
            </div>
            <div id="settings-pane-language" class="hidden">
              <p class="hint" id="settings-lang-hint">切换后界面文案立即更新（部分面板的说明文字仍在补全中）。</p>
              <div id="settings-langs"></div>
            </div>
          </div>
          <div class="modal-btns">
            <button class="btn primary" id="settings-close">关闭</button>
          </div>
        </div>
      </div>`;
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host.firstElementChild);

    const $ = (id) => document.getElementById(id);
    $('settings-x').addEventListener('click', close);
    $('settings-close').addEventListener('click', close);
    $('settings-modal').addEventListener('click', function (e) {
      if (e.target && e.target.id === 'settings-modal') close();
    });
    document.querySelectorAll('.modal-tab[data-stab]').forEach(function (tab) {
      tab.addEventListener('click', function () {
        const which = tab.getAttribute('data-stab');
        document.querySelectorAll('.modal-tab[data-stab]').forEach(function (t) {
          t.classList.toggle('active', t === tab);
        });
        // 通用：所有 settings-pane-<key> 按 data-stab 自动显示/隐藏
        // （之前硬编码三个，加新页忘了改就会"点了没反应"）
        document.querySelectorAll('[id^="settings-pane-"]').forEach(function (pane) {
          const key = pane.id.replace(/^settings-pane-/, '');
          pane.classList.toggle('hidden', key !== which);
        });
        if (which === 'ai') loadAiConfig();
      });
    });
    $('settings-sc-reset-all').addEventListener('click', function () {
      S.bindings = defaultBindings();
      saveBindings();
      renderShortcuts();
      if (RA2.util.toast) RA2.util.toast('快捷键已恢复默认', 'ok');
    });
    // 语言列表
    renderLanguage();
    // AI 助手
    const bindAi = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
    bindAi('ai-save', saveAiConfig);
    bindAi('ai-test', testAi);
    bindAi('ai-clear', clearAiKey);
  }

  /** 渲染快捷键列表 */
  function renderShortcuts() {
    const host = document.getElementById('settings-shortcuts');
    if (!host) return;
    host.innerHTML = '';
    const t = RA2.i18n ? RA2.i18n.t : function (k) { return k; };
    let lastGroup = '';
    for (const a of ACTIONS) {
      if (a.group !== lastGroup) {
        lastGroup = a.group;
        const g = document.createElement('div');
        g.className = 'shortcut-group';
        g.textContent = a.group;
        host.appendChild(g);
      }
      const conflicts = allConflicts();
      const row = document.createElement('div');
      row.className = 'shortcut-row' + (conflicts[a.id] ? ' conflict' : '');
      const name = document.createElement('span');
      name.className = 'shortcut-name';
      name.textContent = t(a.label);
      if (conflicts[a.id]) {
        name.title = '与这些动作冲突：' + conflicts[a.id].map(actionLabel).join('、');
      }
      const keyBox = document.createElement('button');
      keyBox.className = 'shortcut-key' + (conflicts[a.id] ? ' conflict' : '');
      keyBox.textContent = S.bindings[a.id] || '（未设置）';
      if (conflicts[a.id]) {
        keyBox.title = '冲突：' + conflicts[a.id].map(actionLabel).join('、');
      }
      keyBox.addEventListener('click', function () {
        S.recording = a.id;
        keyBox.classList.add('recording');
        keyBox.textContent = '按下新的按键…';
      });
      const reset = document.createElement('button');
      reset.className = 'mini';
      reset.textContent = '↺';
      reset.title = t('settings.shortcut.reset');
      reset.addEventListener('click', function () {
        S.bindings[a.id] = a.def;
        saveBindings();
        renderShortcuts();
      });
      row.appendChild(name);
      row.appendChild(keyBox);
      row.appendChild(reset);
      host.appendChild(row);
    }
    // 更新顶部冲突提示
    const tip = document.getElementById('settings-conflict-tip');
    if (tip) {
      const cf = allConflicts();
      const ids = Object.keys(cf);
      if (ids.length) {
        const pairs = {};
        ids.forEach(function (id) {
          const key = S.bindings[id] + '|' + [id].concat(cf[id]).sort().join(',');
          pairs[key] = true;
        });
        const lines = Object.keys(pairs).map(function (k) {
          const combo = k.split('|')[0];
          const names = k.split('|')[1].split(',').map(actionLabel).join(' / ');
          return combo + '：' + names;
        });
        tip.textContent = '⚠ 检测到 ' + lines.length + ' 组快捷键冲突（只保留最后触发的那个）：' + lines.join('；');
        tip.classList.remove('hidden');
      } else {
        tip.classList.add('hidden');
      }
    }
  }

  // ======================= AI 助手配置 =======================
  let aiPresets = [];

  async function loadAiConfig() {
    try {
      const res = await fetch('/api/ai/config').then((r) => r.json());
      aiPresets = res.presets || [];
      const sel = document.getElementById('ai-provider');
      if (sel && !sel.options.length) {
        for (const p of aiPresets) {
          const opt = document.createElement('option');
          opt.value = p.id;
          opt.textContent = p.label;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', function () {
          const p = aiPresets.find((x) => x.id === sel.value);
          if (p) {
            const b = document.getElementById('ai-baseurl');
            const m = document.getElementById('ai-model');
            if (b && p.baseUrl) b.value = p.baseUrl;
            if (m && p.model) m.value = p.model;
          }
        });
      }
      if (sel) sel.value = res.provider || 'deepseek';
      const setVal = (id, v) => {
        const el = document.getElementById(id);
        if (el != null && v != null) el.value = v;
      };
      setVal('ai-baseurl', res.baseUrl);
      setVal('ai-model', res.model);
      setVal('ai-system', res.systemPrompt);
      const enabled = document.getElementById('ai-enabled');
      if (enabled) enabled.checked = !!res.enabled;
      const keyInput = document.getElementById('ai-apikey');
      if (keyInput) keyInput.value = '';
      updateAiStatus(res);
    } catch (e) {
      updateAiStatus({ error: e.message });
    }
  }

  function updateAiStatus(res) {
    const el = document.getElementById('ai-status');
    if (!el) return;
    if (res.error) {
      el.textContent = '⚠ ' + res.error;
      return;
    }
    const parts = [];
    if (res.hasKey) parts.push('已配置 Key（' + (res.apiKeyMasked || '***') + '）');
    else parts.push('未配置 Key');
    parts.push(res.enabled ? '已启用' : '未启用');
    el.textContent = parts.join(' · ');
  }

  async function saveAiConfig() {
    const get = (id) => {
      const el = document.getElementById(id);
      return el ? el.value : '';
    };
    const body = {
      provider: get('ai-provider'),
      baseUrl: get('ai-baseurl'),
      model: get('ai-model'),
      apiKey: get('ai-apikey'),
      systemPrompt: get('ai-system'),
      enabled: document.getElementById('ai-enabled') ? document.getElementById('ai-enabled').checked : false,
    };
    try {
      const res = await fetch('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.json());
      updateAiStatus(res);
      if (RA2.util.toast) RA2.util.toast('AI 配置已保存', 'ok');
    } catch (e) {
      updateAiStatus({ error: e.message });
    }
  }

  async function testAi() {
    const el = document.getElementById('ai-status');
    if (el) el.textContent = '测试中…（用当前填写的配置）';
    // 传界面上当前填的值，而不是让后端用上次保存的配置
    const get = (id) => { const e = document.getElementById(id); return e ? e.value : ''; };
    const body = {
      provider: get('ai-provider'),
      baseUrl: get('ai-baseurl'),
      model: get('ai-model'),
      apiKey: get('ai-apikey'), // 留空 = 用已保存的 Key
      systemPrompt: get('ai-system'),
    };
    try {
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.json());
      const t = res.tested || {};
      const target = (t.provider || '?') + ' / ' + (t.model || '?');
      if (el) {
        el.textContent = res.ok
          ? '✅ 连通正常（实测 ' + target + '）：' + String(res.result.content || '').slice(0, 30) + '（' + res.result.ms + 'ms）'
          : '❌ 失败（实测 ' + target + '）：' + (res.result.error || '未知错误');
      }
    } catch (e) {
      if (el) el.textContent = '❌ ' + e.message;
    }
  }

  async function clearAiKey() {
    try {
      const res = await fetch('/api/ai/clear-key', { method: 'POST' }).then((r) => r.json());
      updateAiStatus(res);
      if (RA2.util.toast) RA2.util.toast('已清空 API Key', 'ok');
    } catch (e) {
      updateAiStatus({ error: e.message });
    }
  }

  /** 渲染语言选项 */
  function renderLanguage() {
    const host = document.getElementById('settings-langs');
    if (!host) return;
    host.innerHTML = '';
    const langs = (RA2.i18n && RA2.i18n.LANGS) || [{ id: 'zh-CN', label: '简体中文' }];
    const cur = RA2.i18n ? RA2.i18n.lang : 'zh-CN';
    for (const l of langs) {
      const row = document.createElement('label');
      row.className = 'lang-row';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'lang';
      radio.value = l.id;
      radio.checked = l.id === cur;
      radio.addEventListener('change', function () {
        if (radio.checked && RA2.i18n) {
          RA2.i18n.setLang(l.id);
          renderShortcuts();
          renderLanguage();
          if (RA2.util.toast) RA2.util.toast('语言已切换：' + l.label, 'ok');
        }
      });
      const span = document.createElement('span');
      span.textContent = l.label;
      row.appendChild(radio);
      row.appendChild(span);
      host.appendChild(row);
    }
  }

  /** 全局键盘监听（录制 + 快捷键派发） */
  function onKeyDown(ev) {
    // 录制模式：把按下的组合键写进绑定
    if (S.recording) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.key === 'Escape') {
        S.recording = null;
        renderShortcuts();
        return;
      }
      const combo = eventToCombo(ev);
      if (!combo) return;
      const target = S.recording;
      // 冲突检测：同键位已被其它动作占用时，自动从对方移除并提示
      const conflicts = findConflicts(combo, target);
      for (const otherId of conflicts) {
        S.bindings[otherId] = '';
      }
      S.bindings[target] = combo;
      saveBindings();
      S.recording = null;
      renderShortcuts();
      if (RA2.util.toast) {
        const singleKeyWarn = combo.indexOf('+') < 0 && !/^(F\d+|Escape)$/.test(combo)
          ? '（单键：输入框聚焦时不会触发）'
          : '';
        if (conflicts.length) {
          RA2.util.toast('已绑定 ' + combo + '；冲突动作已解绑：' + conflicts.map(actionLabel).join('、'), 'warn');
        } else {
          RA2.util.toast('已绑定：' + combo + singleKeyWarn, 'ok');
        }
      }
      return;
    }
    // 设置面板里的按键不派发给画布
    const inModal = ev.target && ev.target.closest && ev.target.closest('.modal-overlay');
    if (inModal) return;

    // 【单键 vs 组合键策略】
    // · 组合键（Ctrl+S / Alt+Wheel 这类）总是生效，即使焦点在输入框
    // · 单键（B / E / P 这种）在输入框内不触发，避免打字时误触工具切换
    const inEditable = (() => {
      const t = ev.target;
      if (!t) return false;
      const tag = String(t.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      return t.isContentEditable === true;
    })();
    // 派发：通过自定义事件让各面板自行响应
    for (const a of ACTIONS) {
      if (!matches(a.id, ev)) continue;
      const combo = S.bindings[a.id];
      const isSingleKey = !!combo && combo.indexOf('+') < 0;
      // 单键在输入框内不触发
      if (isSingleKey && inEditable) continue;
      const handled = RA2.shortcuts.dispatch(a.id, ev);
      if (handled) {
        ev.preventDefault();
        return;
      }
    }
  }

  /**
   * 动作处理器注册表。
   * 同一个动作可以有多个面板注册（例如 SHP 与 VXL 都关心 tool.brush），
   * 所以用数组保存，dispatch 时依次调用、任一返回 true 即算已处理。
   * （早期是单函数覆盖，导致后加载的 VXL 覆盖了 SHP 的处理器。）
   */
  const handlers = {};

  RA2.shortcuts = {
    /** 面板注册动作处理器；返回 true 表示已处理 */
    on: function (actionId, fn) {
      if (typeof fn !== 'function') return;
      if (!handlers[actionId]) handlers[actionId] = [];
      handlers[actionId].push(fn);
    },
    dispatch: function (actionId, ev) {
      const list = handlers[actionId];
      if (!list || !list.length) return false;
      let handled = false;
      for (let i = 0; i < list.length; i++) {
        try {
          if (list[i](ev) !== false) handled = true;
        } catch (e) {
          console.warn('[shortcuts] 处理 ' + actionId + ' 失败', e);
        }
      }
      return handled;
    },
    matches: matches,
    bindings: function () {
      return Object.assign({}, S.bindings);
    },
    open: open,
    close: close,
  };

  function init() {
    if (S.inited) return;
    S.inited = true;
    S.bindings = loadBindings();
    document.addEventListener('keydown', onKeyDown, true);
    // 顶部「设置」按钮
    const btn = document.getElementById('btn-settings');
    if (btn) btn.addEventListener('click', open);
    // 头部设置按钮（index.html 里已有的「⚙ 高级」旁边可放）
    if (RA2.i18n) RA2.i18n.apply(document);
  }

  RA2.modules = RA2.modules || {};
  RA2.modules.settings = { init: init, open: open, state: S, ACTIONS: ACTIONS };

  /** 使用前说明：首次启动显示，支持「不再显示」 */
  const NOTICE_KEY = 'ra2.notice.dismissed';

  function initNotice() {
    const overlay = document.getElementById('notice-overlay');
    if (!overlay) return;

    // 说明状态同时存两处：
    //   · localStorage —— 快，但 Electron 下页面 origin 是 http://127.0.0.1:<port>，
    //     端口漂移 / 进程被强杀时可能丢（实测有过）
    //   · 后端 out/config.json —— 慢一点，但绝对可靠
    // 先按 localStorage 快速判断，再向后端确认一次，任一为真就不显示。
    let dismissedLocal = false;
    try { dismissedLocal = localStorage.getItem(NOTICE_KEY) === '1'; } catch (e) {}
    if (dismissedLocal) { overlay.classList.add('hidden'); }
    else { overlay.classList.remove('hidden'); }

    // 向后端确认（异步；如果后端说已读，就藏起来）
    (async () => {
      try {
        const r = await RA2.api.getJson('/api/config');
        if (r && r.noticeDismissed === true) {
          overlay.classList.add('hidden');
          try { localStorage.setItem(NOTICE_KEY, '1'); } catch (e) {}
        }
      } catch (e) { /* 后端不可用就按 localStorage 走 */ }
    })();

    const dontShow = document.getElementById('notice-dont-show');
    const remember = () => {
      if (dontShow && dontShow.checked) {
        try { localStorage.setItem(NOTICE_KEY, '1'); } catch (e) {}
        // 写后端（失败也不影响本次会话）
        try { RA2.api.postJson('/api/config', { noticeDismissed: true }); } catch (e) {}
      }
    };
    const close = () => { overlay.classList.add('hidden'); };

    const enter = document.getElementById('notice-enter');
    if (enter) enter.addEventListener('click', () => { remember(); close(); });
    // 「我不明白」：退出软件（不勾选，下次打开还会看到说明）
    const closeBtn = document.getElementById('notice-close');
    if (closeBtn) closeBtn.addEventListener('click', () => {
      if (dontShow) dontShow.checked = false;
      // 桌面版：通知主进程退出；Web 版：尝试关闭标签页
      if (window.ra2Desktop && typeof window.ra2Desktop.quit === 'function') {
        window.ra2Desktop.quit();
        return;
      }
      window.close();
      // 浏览器通常不允许脚本关闭非脚本打开的页面，给个兜底提示
      setTimeout(() => {
        overlay.innerHTML = '<div class="notice-box"><div class="notice-title">已退出</div>'
          + '<div class="notice-body"><p>如果你还看到这个页面，说明浏览器不允许脚本关闭它。</p>'
          + '<p>请手动关闭这个标签页。</p></div></div>';
      }, 400);
    });
    // 点遮罩不关闭（必须点按钮明确表态）
  }
  // DOM 就绪后初始化（脚本在 body 末尾，通常已就绪）
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initNotice);
  } else {
    initNotice();
  }

})(window.RA2 = window.RA2 || {});
