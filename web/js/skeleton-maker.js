/* =========================================================================
   skeleton-maker.js — 【实验性】骨骼动画制作器

   流程：骨架（部件 + 骨骼 + 关键帧）→ 烘焙序列帧 → SHP（单方向 / 8 方向近似）

   说明：
   · 部件图放在 out/skel/<id>/parts/<部件名>.png
   · 骨架定义存 out/skel/<id>/skeleton.json
   · 真正的 8 方向骨骼动画需要 8 套部件图；这里用水平压缩 + 翻转做近似
   ========================================================================= */
(function (RA2) {
  'use strict';

  const U = RA2.util;
  const api = RA2.api;

  const K = {
    inited: false,
    busy: false,
    items: [],
    current: null,
    frames: [],
    frameIndex: 0,
    playing: false,
    timer: null,
    canvas: null,
    log: null,
  };

  function init() {
    if (K.inited) return;
    K.inited = true;
    K.canvas = U.el('skel-canvas');
    K.log = U.el('skel-log');
    bind();
    refreshList();
  }

  function bind() {
    const byId = (id) => U.el(id);
    if (byId('skel-refresh')) byId('skel-refresh').addEventListener('click', refreshList);
    if (byId('skel-new')) byId('skel-new').addEventListener('click', createSkeleton);
    kfBind();
    if (byId('skel-upload')) byId('skel-upload').addEventListener('click', uploadPart);
    if (byId('skel-split')) byId('skel-split').addEventListener('click', splitParts);
    if (byId('skel-autobind')) byId('skel-autobind').addEventListener('click', autoBind);
    if (byId('skel-bake')) byId('skel-bake').addEventListener('click', doBake);
    if (byId('skel-to-shp')) byId('skel-to-shp').addEventListener('click', doToShp);
    if (byId('skel-play')) byId('skel-play').addEventListener('click', togglePlay);
    if (byId('skel-prev')) byId('skel-prev').addEventListener('click', () => step(-1));
    if (byId('skel-next')) byId('skel-next').addEventListener('click', () => step(1));
  }

  async function refreshList() {
    try {
      const res = await api.getJson('/api/skel/list');
      K.items = res.items || [];
      renderList(res.dir);
    } catch (e) {
      U.log(K.log, '读取骨架列表失败：' + e.message, 'err');
    }
  }

  function renderList(dir) {
    const host = U.el('skel-list');
    if (!host) return;
    host.innerHTML = '';
    if (!K.items.length) {
      const empty = document.createElement('div');
      empty.className = 'dim';
      empty.style.padding = '10px';
      empty.textContent = '还没有骨架。用 API 或脚本创建（见 docs/SKELETON.md）。';
      host.appendChild(empty);
      return;
    }
    for (const it of K.items) {
      const row = document.createElement('button');
      row.className = 'file-row';
      row.innerHTML =
        '<span class="file-name">' + U.escapeHtml(it.name || it.id) + '</span>' +
        '<span class="file-meta">' + it.bones + ' 骨 / ' + it.parts + ' 件 / ' + it.animations + ' 动作</span>';
      row.addEventListener('click', () => loadSkeleton(it.id));
      host.appendChild(row);
    }
    if (dir && U.el('skel-dir')) U.el('skel-dir').textContent = dir;
  }

  async function loadSkeleton(id) {
    try {
      const res = await api.getJson('/api/skel/get?id=' + encodeURIComponent(id));
      K.current = res;
      K.frames = [];
      K.frameIndex = 0;
      renderInfo(res);
      drawIdle();
      U.log(K.log, '已加载骨架：' + (res.name || id), 'ok');
    } catch (e) {
      U.log(K.log, '加载失败：' + e.message, 'err');
    }
    kfRenderBones();
    KF.selKey = -1;
    kfRenderTable();
  }

  function renderInfo(data) {
    const host = U.el('skel-info');
    if (!host) return;
    const sk = data.skeleton || {};
    const parts = sk.parts || [];
    const bones = sk.bones || [];
    const anims = sk.animations || [];
    host.innerHTML =
      '<div class="kv-row"><span class="k">骨骼</span><span class="v">' + bones.length + '</span></div>' +
      '<div class="kv-row"><span class="k">部件</span><span class="v">' + parts.length + '</span></div>' +
      '<div class="kv-row"><span class="k">动作</span><span class="v">' + anims.map((a) => a.name).join(', ') + '</span></div>' +
      '<div class="kv-row"><span class="k">部件图</span><span class="v">' + parts.filter((p) => p.exists).length + '/' + parts.length + ' 已就绪</span></div>';
    // 动作下拉
    const sel = U.el('skel-anim');
    if (sel) {
      sel.innerHTML = '';
      for (const a of anims) {
        const opt = document.createElement('option');
        opt.value = a.name;
        opt.textContent = a.name + '（' + a.duration + 'ms）';
        sel.appendChild(opt);
      }
    }
  }

  /** 没烘焙时画个占位 */
  function drawIdle() {
    const c = K.canvas;
    if (!c) return;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#8b949e';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('点「烘焙」生成序列帧', c.width / 2, c.height / 2);
  }

  async function doBake() {
    if (!K.current || K.busy) return;
    const id = K.current.id || K.current.name;
    const anim = U.el('skel-anim') ? U.el('skel-anim').value : '';
    const fps = U.el('skel-fps') ? Number(U.el('skel-fps').value) || 8 : 8;
    K.busy = true;
    try {
      const res = await api.postJson('/api/skel/bake', { id, animation: anim, fps }, { timeoutMs: 300000 });
      K.frames = (res.files || []).map((f) => res.outDir + '/' + f);
      K.frameIndex = 0;
      U.log(K.log, '烘焙完成：' + res.frameCount + ' 帧（' + res.width + '×' + res.height + '，' + res.fps + ' fps）', 'ok');
      U.toast('烘焙完成：' + res.frameCount + ' 帧', 'ok');
      await showFrame(0);
    } catch (e) {
      U.log(K.log, '烘焙失败：' + e.message, 'err');
      U.toast('烘焙失败：' + e.message, 'err');
    } finally {
      K.busy = false;
    }
  }

  async function doToShp() {
    if (!K.current || K.busy) return;
    const id = K.current.id || K.current.name;
    const anim = U.el('skel-anim') ? U.el('skel-anim').value : '';
    const fps = U.el('skel-fps') ? Number(U.el('skel-fps').value) || 8 : 8;
    const want8 = U.el('skel-8dir') ? U.el('skel-8dir').checked : false;
    K.busy = true;
    try {
      const res = await api.postJson('/api/skel/to-shp', {
        id, animation: anim, fps, eightDirection: want8,
      }, { timeoutMs: 300000 });
      U.log(K.log, '已导出 SHP：' + res.outPath + '（' + res.frameCount + ' 帧，' + res.size + ' 字节）', 'ok');
      U.toast('SHP 已导出', 'ok');
    } catch (e) {
      U.log(K.log, '导出失败：' + e.message, 'err');
      U.toast('导出失败：' + e.message, 'err');
    } finally {
      K.busy = false;
    }
  }

  async function showFrame(i) {
    if (!K.frames.length || !K.canvas) return;
    const idx = ((i % K.frames.length) + K.frames.length) % K.frames.length;
    K.frameIndex = idx;
    const path = K.frames[idx];
    const img = new Image();
    img.onload = function () {
      const c = K.canvas;
      const scale = Math.max(1, Math.min(8, Math.floor(Math.min(c.width / img.naturalWidth, c.height / img.naturalHeight))));
      c.width = img.naturalWidth * scale;
      c.height = img.naturalHeight * scale;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      if (U.el('skel-frame-label')) {
        U.el('skel-frame-label').textContent = '帧 ' + (idx + 1) + ' / ' + K.frames.length;
      }
    };
    img.src = '/api/fs/file?path=' + encodeURIComponent(path) + '&t=' + Date.now();
  }

  function step(dir) {
    if (!K.frames.length) return;
    showFrame(K.frameIndex + dir);
  }

  function togglePlay() {
    if (K.playing) {
      clearInterval(K.timer);
      K.playing = false;
      if (U.el('skel-play')) U.el('skel-play').textContent = '播放';
      return;
    }
    if (!K.frames.length) return;
    K.playing = true;
    if (U.el('skel-play')) U.el('skel-play').textContent = '暂停';
    const fps = U.el('skel-fps') ? Number(U.el('skel-fps').value) || 8 : 8;
    K.timer = setInterval(() => {
      showFrame(K.frameIndex + 1);
    }, Math.max(30, 1000 / fps));
  }

  // ======================= 新建骨架（模板） =======================
  /**
   * 从模板创建一个骨架：
   *   1. 拉模板列表 → 让用户选
   *   2. 填 id / 名称
   *   3. 调 /api/skel/save 写入
   *   4. 自动加载并提示上传部件图
   */
  async function createSkeleton() {
    let tplData = null;
    try {
      const res = await api.getJson('/api/skel/templates');
      tplData = res;
    } catch (e) {
      return U.toast('读取模板失败：' + e.message, 'err');
    }
    const options = (tplData.templates || []).map(function (t) { return t.label + ' [' + t.id + ']'; });
    if (!options.length) return U.toast('没有可用模板', 'warn');

    const form = await U.formDialog('新建骨架', [
      { key: 'id', label: '骨架 ID', value: 'my-unit-' + Date.now().toString().slice(-5), placeholder: '字母数字下划线点和短横线' },
      { key: 'name', label: '显示名', value: '我的单位' },
      { key: 'template', label: '模板', value: (tplData.templates[0] || {}).id || 'stick', placeholder: options.join(' / ') },
    ]);
    if (!form || !form.id) return;

    const tplId = String(form.template || 'stick').trim();
    const tpl = tplData.data && tplData.data[tplId];
    if (!tpl) return U.toast('模板不存在：' + tplId, 'err');

    // 深拷贝模板（避免改到原对象）
    const skeleton = JSON.parse(JSON.stringify(tpl.skeleton));
    try {
      const res = await api.postJson('/api/skel/save', {
        id: String(form.id).trim(),
        name: String(form.name || form.id).trim(),
        skeleton,
      }, { timeoutMs: 60000 });
      U.log(K.log, '已创建骨架：' + res.id + '（' + res.bones + ' 骨骼 / ' + res.parts + ' 部件 / ' + res.animations + ' 动作）', 'ok');
      U.toast('已创建骨架', 'ok');
      await refreshList();
      await loadSkeleton(res.id);
      // 提示下一步
      const missing = skeleton.parts.filter(function (p) { return p.width > 0; }).length;
      U.log(K.log, '下一步：把 ' + skeleton.parts.length + ' 张部件图（' + skeleton.parts.map(function (p) { return p.name + '.png'; }).join(', ') +
        '）放进 out/skel/' + res.id + '/parts/，然后点「烘焙」。', 'info');
    } catch (e) {
      U.log(K.log, '创建失败：' + e.message, 'err');
      U.toast('创建失败：' + e.message, 'err');
    }
  }

  /** 上传部件图（从本地文件选择） */
  async function uploadPart() {
    if (!K.current) return U.toast('先选一个骨架', 'warn');
    const id = K.current.id || K.current.name;
    const sk = (K.current.skeleton || {});
    const partNames = (sk.parts || []).map(function (p) { return p.name; });
    if (!partNames.length) return U.toast('这个骨架没有部件', 'warn');

    const form = await U.formDialog('上传部件图', [
      { key: 'part', label: '部件名（' + partNames.join(' / ') + '）', value: partNames[0] },
      { key: 'path', label: '图片路径', value: 'out/', placeholder: 'PNG 文件绝对路径或相对路径' },
    ]);
    if (!form || !form.part || !form.path) return;
    try {
      // 用后端读文件并转 base64（避免前端拿文件对象）
      const buf = await api.postJson('/api/fs/read-base64', { path: String(form.path).trim() }, { timeoutMs: 60000 });
      if (!buf || !buf.base64) return U.toast('读取图片失败', 'err');
      const res = await api.postJson('/api/skel/upload-part', {
        id,
        name: String(form.part).trim(),
        base64: buf.base64,
      }, { timeoutMs: 60000 });
      U.log(K.log, '部件已上传：' + res.name + '（' + res.width + '×' + res.height + '）', 'ok');
      U.toast('部件已上传', 'ok');
      await loadSkeleton(id);
    } catch (e) {
      U.log(K.log, '上传失败：' + e.message, 'err');
      U.toast('上传失败：' + e.message, 'err');
    }
  }


  // ======================= 关键帧编辑器 =======================
  // 数据模型：K.current.skeleton.animations[动作].tracks[] = { bone, keys[] }
  // 每个 key: { time, transform:{rotation,x,y,scaleX,scaleY}, easing }
  const KF = {
    bone: '',        // 当前编辑的骨骼
    selKey: -1,      // 当前选中的关键帧下标
    dirty: false,
  };

  /** 取当前动作里某骨骼的轨道（没有就返回 null） */
  function kfFindTrack(skeleton, animName, boneName) {
    const anim = (skeleton.animations || []).find(a => a.name === animName);
    if (!anim) return null;
    anim.tracks = anim.tracks || [];
    return anim.tracks.find(t => t.bone === boneName) || null;
  }

  /** 确保某骨骼的轨道存在（不存在则创建） */
  function kfEnsureTrack(skeleton, animName, boneName) {
    const anim = (skeleton.animations || []).find(a => a.name === animName);
    if (!anim) return null;
    anim.tracks = anim.tracks || [];
    let track = anim.tracks.find(t => t.bone === boneName);
    if (!track) {
      track = { bone: boneName, keys: [] };
      anim.tracks.push(track);
    }
    track.keys = track.keys || [];
    return track;
  }

  /** 渲染骨骼下拉 */
  function kfRenderBones() {
    const sel = U.el('skel-kf-bone');
    if (!sel) return;
    const sk = K.current && K.current.skeleton;
    const bones = (sk && sk.bones) || [];
    const prev = sel.value;
    sel.innerHTML = '';
    for (const b of bones) {
      const opt = document.createElement('option');
      opt.value = b.name;
      opt.textContent = b.name + (b.parent ? '（父:' + b.parent + '）' : '（根）');
      sel.appendChild(opt);
    }
    if (prev && bones.some(b => b.name === prev)) sel.value = prev;
    else if (bones.length) sel.value = bones[0].name;
    KF.bone = sel.value;
  }

  /** 当前编辑的轨道 */
  function kfCurrentTrack() {
    const sk = K.current && K.current.skeleton;
    const animName = U.el('skel-anim') ? U.el('skel-anim').value : '';
    if (!sk || !animName || !KF.bone) return null;
    return kfFindTrack(sk, animName, KF.bone);
  }

  /** 渲染关键帧表格 */
  function kfRenderTable() {
    const tbody = U.el('skel-kf-rows');
    if (!tbody) return;
    tbody.innerHTML = '';
    const track = kfCurrentTrack();
    const keys = (track && track.keys) ? track.keys.slice() : [];
    if (!keys.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="dim" style="padding:10px">这条轨道还没有关键帧。填好参数后点「＋ 加帧」。</td></tr>';
      return;
    }
    keys.sort((a, b) => a.time - b.time);
    keys.forEach((k, idx) => {
      const tr = document.createElement('tr');
      tr.className = idx === KF.selKey ? 'sel' : '';
      const t = k.transform || {};
      tr.innerHTML =
        '<td>' + Math.round(k.time) + '</td>' +
        '<td>' + (t.rotation != null ? t.rotation : 0) + '</td>' +
        '<td>' + (t.x != null ? t.x : 0) + '</td>' +
        '<td>' + (t.y != null ? t.y : 0) + '</td>' +
        '<td>' + (k.easing || 'easeInOut') + '</td>';
      tr.addEventListener('click', function () {
        KF.selKey = idx;
        // 回填参数
        setVal('skel-kf-time', Math.round(k.time));
        setVal('skel-kf-rot', t.rotation != null ? t.rotation : 0);
        setVal('skel-kf-x', t.x != null ? t.x : 0);
        setVal('skel-kf-y', t.y != null ? t.y : 0);
        if (U.el('skel-kf-ease')) U.el('skel-kf-ease').value = k.easing || 'easeInOut';
        kfRenderTable();
        kfDrawTimeline();
      });
      tbody.appendChild(tr);
    });
    kfDrawTimeline();
  }

  function setVal(id, v) {
    const el = U.el(id);
    if (el) el.value = String(v);
  }

  /** 画时间轴（横轴时间，竖线是关键帧） */
  function kfDrawTimeline() {
    const cv = U.el('skel-kf-timeline');
    if (!cv) return;
    const wrap = cv.parentElement;
    const w = Math.max(400, wrap ? wrap.clientWidth - 4 : 600);
    cv.width = w;
    cv.height = 72;
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);

    const sk = K.current && K.current.skeleton;
    const animName = U.el('skel-anim') ? U.el('skel-anim').value : '';
    const anim = sk && (sk.animations || []).find(a => a.name === animName);
    const duration = anim ? anim.duration : 1000;

    // 背景
    ctx.fillStyle = 'rgba(0,0,0,.25)';
    ctx.fillRect(0, 0, w, cv.height);

    // 刻度（每 10%）
    ctx.strokeStyle = 'rgba(255,255,255,.1)';
    ctx.fillStyle = '#6e7681';
    ctx.font = '10px monospace';
    ctx.beginPath();
    for (let i = 0; i <= 10; i++) {
      const x = Math.round((i / 10) * (w - 2)) + 1;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, cv.height - 16);
      ctx.fillText(Math.round((i / 10) * duration) + '', x + 2, cv.height - 5);
    }
    ctx.stroke();

    // 当前轨道的关键帧
    const track = kfCurrentTrack();
    const keys = (track && track.keys) ? track.keys.slice().sort((a, b) => a.time - b.time) : [];
    keys.forEach((k, idx) => {
      const x = Math.round((k.time / Math.max(1, duration)) * (w - 2)) + 1;
      const isSel = idx === KF.selKey;
      ctx.fillStyle = isSel ? '#f0883e' : '#2d6cdf';
      ctx.beginPath();
      ctx.arc(x, 26, isSel ? 6 : 4, 0, Math.PI * 2);
      ctx.fill();
      // 连线
      if (idx > 0) {
        const px = Math.round((keys[idx - 1].time / Math.max(1, duration)) * (w - 2)) + 1;
        ctx.strokeStyle = 'rgba(45,108,223,.45)';
        ctx.beginPath();
        ctx.moveTo(px, 26);
        ctx.lineTo(x, 26);
        ctx.stroke();
      }
    });

    // 悬停/点击 → 定位
    if (!cv._bound) {
      cv._bound = true;
      cv.addEventListener('click', function (ev) {
        const rect = cv.getBoundingClientRect();
        const ratio = (ev.clientX - rect.left) / rect.width;
        const t = Math.round(ratio * duration);
        setVal('skel-kf-time', Math.max(0, Math.min(duration, t)));
      });
    }
  }

  /** 加帧 */
  function kfAddKey() {
    const sk = K.current && K.current.skeleton;
    const animName = U.el('skel-anim') ? U.el('skel-anim').value : '';
    if (!sk || !animName) return U.toast('先选一个骨架和动作', 'warn');
    if (!KF.bone) return U.toast('先选骨骼', 'warn');
    const track = kfEnsureTrack(sk, animName, KF.bone);
    if (!track) return U.toast('动作不存在', 'err');
    const time = Number(U.el('skel-kf-time').value) || 0;
    if (track.keys.some(k => Math.abs(k.time - time) < 1)) {
      return U.toast('这个时间点已有关键帧，点它选中后改参数', 'warn');
    }
    track.keys.push({
      time,
      transform: {
        rotation: Number(U.el('skel-kf-rot').value) || 0,
        x: Number(U.el('skel-kf-x').value) || 0,
        y: Number(U.el('skel-kf-y').value) || 0,
      },
      easing: U.el('skel-kf-ease') ? U.el('skel-kf-ease').value : 'easeInOut',
    });
    track.keys.sort((a, b) => a.time - b.time);
    KF.dirty = true;
    kfRenderTable();
    U.log(U.el('skel-log'), '已加关键帧：' + KF.bone + ' @ ' + time + 'ms', 'ok');
  }

  /** 改选中帧 */
  function kfApplyToSelected() {
    const track = kfCurrentTrack();
    if (!track || KF.selKey < 0 || !track.keys[KF.selKey]) return U.toast('先点表格里的一行选中关键帧', 'warn');
    const k = track.keys[KF.selKey];
    k.time = Number(U.el('skel-kf-time').value) || 0;
    k.transform = {
      rotation: Number(U.el('skel-kf-rot').value) || 0,
      x: Number(U.el('skel-kf-x').value) || 0,
      y: Number(U.el('skel-kf-y').value) || 0,
    };
    k.easing = U.el('skel-kf-ease') ? U.el('skel-kf-ease').value : 'easeInOut';
    track.keys.sort((a, b) => a.time - b.time);
    KF.dirty = true;
    kfRenderTable();
    U.log(U.el('skel-log'), '已更新关键帧', 'ok');
  }

  /** 删除选中帧 */
  function kfDeleteSelected() {
    const track = kfCurrentTrack();
    if (!track || KF.selKey < 0 || !track.keys[KF.selKey]) return U.toast('先选中要删的关键帧', 'warn');
    track.keys.splice(KF.selKey, 1);
    KF.selKey = -1;
    KF.dirty = true;
    kfRenderTable();
    U.log(U.el('skel-log'), '已删除关键帧', 'ok');
  }

  /** 保存改动到 skeleton.json */
  async function kfSave() {
    const sk = K.current && K.current.skeleton;
    if (!sk) return U.toast('没有打开的骨架', 'warn');
    const id = K.current.id || K.current.name;
    try {
      await api.postJson('/api/skel/save', {
        id,
        name: K.current.name || id,
        skeleton: sk,
      }, { timeoutMs: 60000 });
      KF.dirty = false;
      U.log(U.el('skel-log'), '骨架已保存（关键帧改动已写入）', 'ok');
      U.toast('已保存', 'ok');
      await loadSkeleton(id);
    } catch (e) {
      U.log(U.el('skel-log'), '保存失败：' + e.message, 'err');
      U.toast('保存失败：' + e.message, 'err');
    }
  }

  /** 重载（丢弃改动） */
  async function kfReload() {
    if (KF.dirty && !confirm('有未保存的改动，确定重载吗？')) return;
    if (!K.current) return;
    KF.dirty = false;
    await loadSkeleton(K.current.id || K.current.name);
  }

  function kfBind() {
    const on = (id, fn) => { const el = U.el(id); if (el) el.addEventListener('click', fn); };
    on('skel-kf-add', kfAddKey);
    on('skel-kf-apply', kfApplyToSelected);
    on('skel-kf-del', kfDeleteSelected);
    on('skel-kf-save', kfSave);
    on('skel-kf-reload', kfReload);
    const boneSel = U.el('skel-kf-bone');
    if (boneSel) boneSel.addEventListener('change', function () {
      KF.bone = boneSel.value;
      KF.selKey = -1;
      kfRenderTable();
    });
    const animSel = U.el('skel-anim');
    if (animSel) animSel.addEventListener('change', function () {
      KF.selKey = -1;
      kfRenderTable();
    });
    // 窗口尺寸变化时重画时间轴
    window.addEventListener('resize', function () {
      if (U.el('skel-kf-timeline')) kfDrawTimeline();
    });
  }


  // ======================= 部件自动拆分 =======================
  async function splitParts() {
    if (!K.current) return U.toast('先选一个骨架（拆分结果会存到它的 split/ 目录）', 'warn');
    const id = K.current.id || K.current.name;
    const form = await U.formDialog('自动拆分部件', [
      { key: 'imagePath', label: '角色图路径', value: 'out/', placeholder: 'PNG 完整角色图（透明背景效果最好）' },
      { key: 'mode', label: '拆分方式（connected / grid）', value: 'connected' },
      { key: 'minPixels', label: '最小像素数（去除噪点）', value: '9' },
      { key: 'gridCols', label: '网格列数（仅 grid 模式）', value: '2' },
      { key: 'gridRows', label: '网格行数（仅 grid 模式）', value: '2' },
    ]);
    if (!form || !form.imagePath) return;
    const mode = String(form.mode || 'connected').trim() === 'grid' ? 'grid' : 'connected';
    try {
      U.log(K.log, '正在拆分…（' + mode + ' 模式）', 'info');
      const res = await api.postJson('/api/skel/split-parts', {
        id,
        imagePath: String(form.imagePath).trim(),
        mode,
        minPixels: Number(form.minPixels) || 9,
        gridCols: Number(form.gridCols) || 2,
        gridRows: Number(form.gridRows) || 2,
      }, { timeoutMs: 120000 });
      U.log(K.log, '拆分完成：' + res.parts.length + ' 个部件 → ' + res.outDir, 'ok');
      U.log(K.log, res.hint, 'info');
      for (const part of res.parts) {
        U.log(K.log, '  ' + part.name + '.png  ' + part.width + '×' + part.height + '  位置(' + part.x + ',' + part.y + ')  ' + part.pixels + ' 像素', 'info');
      }
      U.toast('已拆出 ' + res.parts.length + ' 个部件', 'ok');
      // 提示下一步
      U.log(K.log, '下一步：用「上传部件图」把这些 PNG 逐个绑到骨架的部件名上（文件名要和部件名一致，或上传时改名字）。', 'info');
    } catch (e) {
      U.log(K.log, '拆分失败：' + e.message, 'err');
      U.toast('拆分失败：' + e.message, 'err');
    }
  }


  // ======================= 一键绑定（拆分 + 匹配 + 落盘） =======================
  async function autoBind() {
    if (!K.current) return U.toast('先选一个骨架', 'warn');
    const id = K.current.id || K.current.name;
    const form = await U.formDialog('⚡ 一键绑定（拆分 + 自动匹配 + 落盘）', [
      { key: 'imagePath', label: '角色图路径', value: 'out/', placeholder: '留空 = 复用上次的拆分结果' },
      { key: 'mode', label: '拆分方式（connected / grid）', value: 'connected' },
      { key: 'minPixels', label: '最小像素数', value: '9' },
      { key: 'overwriteSize', label: '强制覆盖部件尺寸（true/false）', value: 'false' },
    ]);
    if (!form) return;
    const imagePath = String(form.imagePath || '').trim();
    try {
      U.log(K.log, '正在绑定…（' + (imagePath ? '拆分 + 匹配' : '复用已有拆分') + '）', 'info');
      const body = {
        id,
        mode: String(form.mode || 'connected').trim() === 'grid' ? 'grid' : 'connected',
        minPixels: Number(form.minPixels) || 9,
        overwriteSize: String(form.overwriteSize).trim() === 'true',
      };
      if (imagePath) body.imagePath = imagePath;
      const res = await api.postJson('/api/skel/auto-bind', body, { timeoutMs: 180000 });
      U.log(K.log, '绑定完成：' + res.bound.length + ' 个部件', 'ok');
      U.log(K.log, res.hint, 'info');
      for (const b of res.bound) {
        U.log(K.log, '  ' + b.skeletonPart.padEnd(10) + ' ← ' + b.splitPart.padEnd(8) +
          '  ' + b.width + '×' + b.height + '  置信度 ' + b.score.toFixed(2) + '  ' + b.reason, 'info');
      }
      if (res.unmatchedSkeleton.length) {
        U.log(K.log, '⚠ 未匹配的骨架部件：' + res.unmatchedSkeleton.join(' / '), 'warn');
      }
      if (res.unusedSplit.length) {
        U.log(K.log, '（多出 ' + res.unusedSplit.length + ' 个拆图块未使用：' + res.unusedSplit.slice(0, 5).join('/') + '）', 'info');
      }
      U.toast('已绑定 ' + res.bound.length + ' 个部件，可以直接烘焙了', 'ok');
      await loadSkeleton(id);
    } catch (e) {
      U.log(K.log, '绑定失败：' + e.message, 'err');
      U.toast('绑定失败：' + e.message, 'err');
    }
  }

  RA2.modules = RA2.modules || {};


  RA2.modules.skel = { init: init, state: K, refresh: refreshList };
})(window.RA2 = window.RA2 || {});
