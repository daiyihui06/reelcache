/* Reelcache · 剪辑台前端（原生 JS，零依赖）
   布局：顶栏 / 左流水线轨 / 中央监视器 / 右检查器 / 底部时间带 / 日志抽屉。
   监视器 <video> 为持久 DOM，轮询只更新各区域，绝不重建播放器。 */
(() => {
  'use strict';

  const STATUS_LABEL = { done: '完成', stale: '已过期', not_run: '未运行', failed: '失败', running: '运行中' };
  const svg = (body, size) => `<svg width="${size || 15}" height="${size || 15}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const ICON = {
    logo: `<svg width="20" height="20" viewBox="0 0 64 64" fill="none"><rect x="10" y="10" width="28" height="44" stroke="#f59e0b" stroke-width="4"/><path d="M20 24v16l13-8z" fill="#f59e0b"/><path d="M46 16h8M46 32h8M46 48h8" stroke="#f59e0b" stroke-width="4"/></svg>`,
    play: svg('<path d="M7 4l13 8-13 8z" fill="currentColor" stroke="none"/>', 16),
    pause: svg('<rect x="6" y="4" width="4" height="16" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" fill="currentColor" stroke="none"/>', 16),
    prevFrame: svg('<path d="M17 5L8 12l9 7z" fill="currentColor" stroke="none"/><path d="M5 5v14"/>'),
    nextFrame: svg('<path d="M7 5l9 7-9 7z" fill="currentColor" stroke="none"/><path d="M19 5v14"/>'),
    vol: svg('<path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>'),
    mute: svg('<path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none"/><path d="M16 9l6 6M22 9l-6 6"/>'),
    loop: svg('<path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>', 14),
    full: svg('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
    lock: svg('<rect x="5" y="11" width="14" height="9"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', 12),
    unlock: svg('<rect x="5" y="11" width="14" height="9"/><path d="M8 11V8a4 4 0 0 1 7.7-1.5"/>', 12),
    download: svg('<path d="M12 4v11M7 11l5 5 5-5"/><path d="M4 20h16"/>', 13),
  };

  const S = {
    data: null,
    stage: null,
    seg: null,
    tab: 'params',            // params | subs | outputs
    previewVersion: null,
    allSubs: {},              // seg -> {exists,cues,alignment,duration}
    subDrafts: {},            // seg -> {cues,dirty} 未保存编辑，切换段/阶段不丢失
    logText: '',
    logOpen: false,
    lastSig: '',
    lastSubSig: '',
    lastJobStatus: null,
    busy: false,
    saving: false,
    loopSeg: false,
    mediaSrc: null,           // 当前监视器源 URL（含 ?v= 防缓存参数）
    mediaKind: null,          // final | clip | source | audio | null
    peaks: {},                // audioUrl -> Float32Array | 'loading' | 'fail'
    lastToast: { msg: '', at: 0 },
  };

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const player = () => $('#player');
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  const itemId = (stage, seg) => `${stage}:${seg}`;
  const isJobRunning = () => {
    const j = S.data && S.data.job;
    return !!(j && (j.status === 'starting' || j.status === 'running'));
  };
  const isFormFocus = () => {
    const a = document.activeElement;
    return !!(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
  };
  const focusIn = (sel) => {
    const a = document.activeElement;
    return !!(a && a.closest && a.closest(sel));
  };
  function fmtClock(sec) {
    if (sec == null || isNaN(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = sec - m * 60;
    return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
  }
  function fmtTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  function fmtSize(bytes) {
    if (bytes == null || isNaN(Number(bytes))) return '-';
    let v = Number(bytes);
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return i === 0 ? `${v} B` : `${v.toFixed(i === 1 ? 0 : 1)} ${units[i]}`;
  }
  const getPath = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  function setPath(obj, key, val) {
    const parts = key.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  }
  function toast(msg, isError) {
    const now = Date.now();
    if (msg === S.lastToast.msg && now - S.lastToast.at < 1500) return;
    S.lastToast = { msg, at: now };
    const el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = msg;
    $('#toast-root').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, isError ? 4200 : 2600);
  }
  async function api(url, method, body) {
    const r = await fetch(url, {
      method: method || 'GET', cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }

  // ---------- 数据派生 ----------
  const currentStage = () => S.data.stages.find((x) => x.id === S.stage);
  const item = (stage, seg) => S.data.statuses[itemId(stage, seg)];
  const curSeg = () => {
    const st = currentStage();
    return st && st.scope === 'global' ? 'global' : S.seg;
  };
  const segLabel = (seg) => ((S.data.segments.find((s) => s.id === seg) || {}).label || seg);
  function segOrder() {
    const ord = S.data.params.assemble && S.data.params.assemble.segment_order;
    const ids = S.data.segments.map((s) => s.id);
    if (Array.isArray(ord) && ord.length) {
      const valid = ord.filter((x) => ids.includes(x));
      ids.forEach((x) => { if (!valid.includes(x)) valid.push(x); });
      return valid;
    }
    return ids;
  }
  function segDuration(seg) {
    const r = item('render_clip', seg);
    if (r && r.meta && r.meta.clipDuration) return Number(r.meta.clipDuration);
    const ing = item('ingest', seg);
    if (ing && ing.meta && ing.meta.duration) return Number(ing.meta.duration);
    const t = item('tts', seg);
    if (t && t.meta && t.meta.duration) return Number(t.meta.duration) + voiceDelay(seg) + 0.8;
    const sub = S.allSubs[seg];
    if (sub && sub.duration) return Number(sub.duration) + voiceDelay(seg) + 0.8;
    return 10;
  }
  function voiceDelay(seg) {
    const p = S.data.params.segments && S.data.params.segments[seg] && S.data.params.segments[seg].render;
    return p && p.voice_delay != null ? Number(p.voice_delay) : 0.4;
  }
  function layout() {
    const order = segOrder();
    const offsets = {};
    let acc = 0;
    order.forEach((seg) => { offsets[seg] = acc; acc += segDuration(seg); });
    return { order, offsets, total: acc || 1 };
  }
  function statusCls(it) {
    if (!it) return 'not_run';
    if (it.status === 'done' && it.cacheHit) return 'cache';
    return it.status;
  }
  function statsFor(stageId) {
    const stage = S.data.stages.find((x) => x.id === stageId);
    const segs = stage.scope === 'global' ? ['global'] : S.data.segments.map((s) => s.id);
    const counts = { done: 0, stale: 0, not_run: 0, failed: 0, running: 0, cache: 0 };
    let elapsed = 0;
    segs.forEach((seg) => {
      const it = item(stageId, seg);
      if (!it) return;
      counts[it.status] = (counts[it.status] || 0) + 1;
      if (it.status === 'done' && it.cacheHit) counts.cache++;
      if (it.elapsed != null && it.status === 'done' && !it.cacheHit) elapsed += Number(it.elapsed);
    });
    // 主状态点：失败 > 运行 > 过期 > 未运行 > 缓存 > 完成
    let main = 'done';
    if (counts.failed) main = 'failed';
    else if (counts.running) main = 'running';
    else if (counts.stale) main = 'stale';
    else if (counts.not_run) main = 'not_run';
    else if (counts.cache === segs.length) main = 'cache';
    return { counts, total: segs.length, main, elapsed };
  }
  function showVersion() {
    const versions = S.data.versions || [];
    return (S.previewVersion && versions.find((v) => v.id === S.previewVersion))
      || versions.find((v) => v.id === S.data.latest) || null;
  }

  // 监视器应播放什么：按阶段选源，URL 原样保留后端 ?v= 防缓存参数
  function monitorSource() {
    const stage = currentStage();
    if (!stage) return { src: null, kind: null, label: '' };
    if (stage.id === 'assemble') {
      const v = showVersion();
      return v
        ? { src: v.url, kind: 'final', label: `成片 ${v.id}${v.id === S.data.latest ? '（当前）' : '（历史预览）'}` }
        : { src: null, kind: null, label: '尚未生成成片', empty: '完成「拼接成片」后成片会出现在这里' };
    }
    const seg = S.seg;
    if (stage.id === 'ingest') {
      const it = item('ingest', seg);
      const src = it && it.inputs && it.inputs[0] && it.inputs[0].url;
      return src
        ? { src, kind: 'source', label: `原始录屏 · ${segLabel(seg)}` }
        : { src: null, kind: null, label: '素材缺失', empty: '素材文件不存在，请检查检查器里的「录屏素材路径」' };
    }
    if (stage.id === 'tts') {
      const it = item('tts', seg);
      const audio = it && it.outputs && it.outputs.audio;
      return audio
        ? { src: audio.url, kind: 'audio', label: `配音试听 · ${segLabel(seg)}` }
        : { src: null, kind: null, label: '尚未生成配音', empty: '运行「配音合成」后可在此试听，波形见底部时间带' };
    }
    // subtitle / render_clip：优先单段成片，退回原始录屏
    const r = item('render_clip', seg);
    if (r && r.outputs && r.outputs.video) {
      return { src: r.outputs.video.url, kind: 'clip', label: `单段成片 · ${segLabel(seg)}` };
    }
    const ing = item('ingest', seg);
    const src = ing && ing.inputs && ing.inputs[0] && ing.inputs[0].url;
    return src
      ? { src, kind: 'source', label: `原始录屏（单段成片未生成）· ${segLabel(seg)}` }
      : { src: null, kind: null, label: '暂无可预览画面', empty: '运行上游阶段后这里会显示画面' };
  }

  // ---------- 顶栏 ----------
  function renderTopbar(force) {
    if (!force && focusIn('#topbar')) return;
    const d = S.data;
    const job = d.job;
    const running = isJobRunning();
    const pending = Object.values(d.statuses).filter((x) => ['stale', 'not_run', 'failed'].includes(x.status)).length;
    const versions = d.versions || [];
    const show = showVersion();
    const isOld = !!(show && show.id !== d.latest);
    let jobCls = '', jobText = '空闲';
    if (job) {
      if (running) {
        jobCls = 'running';
        jobText = `运行中 ${job.itemsDone || 0}/${job.itemsTotal || 0}${job.current ? ' · ' + job.current.replace(':', ' / ') : ''}`;
      } else if (job.status === 'failed') {
        jobCls = 'failed';
        jobText = `上次任务失败 · ${fmtTime(job.finishedAt)}`;
      } else {
        jobCls = 'done';
        jobText = `空闲 · 上次完成 ${fmtTime(job.finishedAt)}`;
      }
    }
    $('#topbar').innerHTML = `
      <div class="brand">${ICON.logo}<span class="brand-name">Reel<b>cache</b></span></div>
      <div class="proj" title="${esc(d.project.description || '')}"><b>${esc(d.project.title)}</b> · 工程 ${esc(d.project.name)}</div>
      <div class="top-spacer"></div>
      <span class="jobstat ${jobCls}"><span class="dot"></span>${esc(jobText)}</span>
      ${versions.length ? `<select class="vsel" id="version-select" title="预览成片版本">
        ${versions.map((v) => `<option value="${esc(v.id)}" ${show && v.id === show.id ? 'selected' : ''}>${esc(v.id)}${v.id === d.latest ? '（当前）' : ''}</option>`).join('')}
      </select>` : ''}
      ${isOld ? `<span class="oldver">预览历史版</span><button class="btn btn-sm" data-action="restore-version" data-id="${esc(show.id)}">设为当前</button>` : ''}
      ${show ? `<a class="btn" href="${esc(show.downloadUrl)}">${ICON.download}下载成片</a>` : ''}
      <button class="btn btn-primary" data-action="run-all" ${running ? 'disabled' : ''}
        title="按拓扑顺序只跑已过期/未运行的阶段；没变化的阶段直接命中缓存">
        运行全部过期${pending ? `<span class="count">${pending}</span>` : ''}
      </button>`;
  }

  // ---------- 左轨 ----------
  function renderRail() {
    const d = S.data;
    const cur = currentStage();
    let html = '<div class="rail-title">流水线</div>';
    d.stages.forEach((st) => {
      const { counts, total, main, elapsed } = statsFor(st.id);
      let sub = '';
      if (counts.running) sub = '运行中…';
      else if (counts.failed) sub = `${counts.failed} 项失败`;
      else if (counts.stale) sub = `${counts.stale} 项过期`;
      else if (counts.not_run === total) sub = '未运行';
      else if (counts.not_run) sub = `${counts.not_run} 项未运行`;
      else sub = st.scope === 'global' ? '已完成' : `完成 ${total}/${total}`;
      html += `
      <button class="stage-row ${S.stage === st.id ? 'active' : ''}" data-action="select-stage" data-stage="${esc(st.id)}" title="${esc(st.description)}">
        <span class="stage-idx">${String(st.index).padStart(2, '0')}</span>
        <span class="stage-name">${esc(st.name)}<span class="stage-scope">${st.scope === 'global' ? '全局' : '分段'}</span></span>
        <span class="sdot ${main}"></span>
        <span class="stage-sub"><span>${sub}</span>
          ${counts.cache ? `<span class="cache-tag">缓存 ${counts.cache}</span>` : ''}
          ${elapsed > 0 ? `<span class="elapsed">${elapsed.toFixed(1)}s</span>` : ''}
        </span>
      </button>`;
    });
    html += '<div class="rail-segs"><div class="rail-title">分段（当前阶段状态）</div>';
    segOrder().forEach((seg) => {
      const it = cur && cur.scope === 'global' ? item('render_clip', seg) : item(S.stage, seg);
      html += `
      <button class="seg-row ${S.seg === seg ? 'active' : ''}" data-action="select-seg" data-seg="${esc(seg)}" title="${esc(segLabel(seg))}">
        <span class="sdot ${statusCls(it)}"></span>
        <span class="seg-label">${esc(segLabel(seg))}</span>
        <span class="seg-dur">${segDuration(seg).toFixed(1)}s</span>
      </button>`;
    });
    html += '</div>';
    const env = d.env || {};
    html += `<div class="rail-foot">仅本机 127.0.0.1<br>ffmpeg ${esc(env.ffmpeg || '-')} · Python ${esc(env.python || '-')}<br>edge-tts ${esc(env.edgeTts || '-')}</div>`;
    $('#rail').innerHTML = html;
  }

  // ---------- 监视器 ----------
  function renderMonitorHead() {
    const ms = monitorSource();
    const st = currentStage();
    const it = item(st.id, curSeg());
    const cls = statusCls(it);
    const badges = [];
    if (it) badges.push(`<span class="badge ${cls}">${STATUS_LABEL[it.status] || it.status}${cls === 'cache' ? ' · 缓存命中' : ''}</span>`);
    if (it && it.outputsStale) badges.push('<span class="badge stale">画面为上次结果</span>');
    if (it && it.keyShort) badges.push(`<span class="badge mono" title="缓存键：阶段实现 + 参数 + 上游产物 + 环境指纹">key ${esc(it.keyShort)}</span>`);
    $('#monitor-head').innerHTML = `<span class="mh-src"><b>${esc(st.name)}</b> · ${esc(ms.label)}</span>${badges.join('')}`;
    $('#screen-badge').innerHTML = it && it.outputsStale ? '<span class="badge stale">已过期 · 上次结果</span>' : '';
    syncPlayer(ms);
  }
  function syncPlayer(ms, forceReload) {
    const v = player();
    const empty = $('#screen-empty');
    if (!ms.src) {
      if (S.mediaSrc !== null) { v.removeAttribute('src'); v.load(); S.mediaSrc = null; S.mediaKind = null; }
      empty.innerHTML = `<div><b>${esc(ms.label || '暂无画面')}</b>${esc(ms.empty || '')}</div>`;
      empty.classList.add('show');
      updateTransport();
      return;
    }
    empty.classList.remove('show');
    if (ms.src !== S.mediaSrc || forceReload) {
      const wasPlaying = !v.paused && !v.ended;
      const t = v.currentTime || 0;
      S.mediaSrc = ms.src;
      S.mediaKind = ms.kind;
      v.src = ms.src;   // 原样保留后端 ?v= 防缓存参数
      v.load();
      v.playbackRate = Number($('#rate-sel').value) || 1;
      if (forceReload && t > 0) {
        v.addEventListener('loadedmetadata', function once() {
          v.removeEventListener('loadedmetadata', once);
          try { v.currentTime = Math.min(t, (v.duration || t) - 0.05); } catch (e) { /* ignore */ }
          if (wasPlaying) v.play().catch(() => {});
        });
      }
    } else {
      S.mediaKind = ms.kind;
    }
    v.loop = S.loopSeg && ms.kind !== 'final';
    updateTransport();
  }
  function globalTime() {
    const v = player();
    const t = v.currentTime || 0;
    if (S.mediaKind === 'final') return t;
    if (!S.seg) return t;
    const { offsets } = layout();
    const base = offsets[S.seg] || 0;
    if (S.mediaKind === 'audio') return base + voiceDelay(S.seg) + t;
    return base + t;
  }
  function updateTransport() {
    const v = player();
    const dur = isFinite(v.duration) ? v.duration : 0;
    const t = v.currentTime || 0;
    $('#tc').textContent = `${fmtClock(t)} / ${fmtClock(dur)}`;
    const pct = dur > 0 ? (t / dur) * 100 : 0;
    $('#scrub-fill').style.width = pct + '%';
    $('#scrub-knob').style.left = pct + '%';
    $('#btn-play').innerHTML = (!v.paused && !v.ended) ? ICON.pause : ICON.play;
    $('#btn-mute').innerHTML = v.muted ? ICON.mute : ICON.vol;
    $('#btn-mute').classList.toggle('on', v.muted);
    const loopBtn = $('#btn-loop');
    loopBtn.innerHTML = `${ICON.loop}<span>循环本段</span>`;
    loopBtn.classList.toggle('on', S.loopSeg);
    // 时间带播放头
    const { total } = layout();
    const ph = $('#playhead');
    if (ph) ph.style.left = Math.min(100, (globalTime() / total) * 100) + '%';
    updateCueOverlay();
  }
  function activeCue() {
    // 返回 {seg, index, cue} —— 按监视器当前源换算到字幕时间轴（配音起点 = voice_delay）
    const v = player();
    const t = v.currentTime || 0;
    let seg = S.seg, local = null;
    if (S.mediaKind === 'final') {
      const { order, offsets } = layout();
      seg = order.find((s) => t >= offsets[s] && t < offsets[s] + segDuration(s)) || order[order.length - 1];
      if (!seg) return null;
      local = t - offsets[seg] - voiceDelay(seg);
    } else if (S.mediaKind === 'clip') {
      local = t - voiceDelay(seg);
    } else if (S.mediaKind === 'audio') {
      local = t;
    } else {
      return null;
    }
    const draft = S.subDrafts[seg];
    const cues = (draft && draft.dirty) ? draft.cues : ((S.allSubs[seg] || {}).cues || []);
    const idx = cues.findIndex((c) => local >= c.start && local <= c.end);
    return idx >= 0 ? { seg, index: idx, cue: cues[idx] } : null;
  }
  let lastCueKey = '';
  function updateCueOverlay() {
    const ac = activeCue();
    const key = ac ? `${ac.seg}:${ac.index}:${ac.cue.text}:${ac.cue.locked}` : '';
    if (key === lastCueKey) return;
    lastCueKey = key;
    const ov = $('#cue-overlay');
    if (!ac) { ov.className = ''; ov.innerHTML = ''; }
    else {
      ov.className = 'show' + (ac.cue.locked ? ' locked' : '');
      ov.innerHTML = `<span>${esc(ac.cue.text)}</span>`;
    }
    // 字幕轨 / 检查器高亮（不重渲染，只切 class）
    $$('.cue-block').forEach((el) => {
      el.classList.toggle('playing', !!ac && el.dataset.seg === ac.seg && Number(el.dataset.idx) === ac.index);
    });
    $$('#inspector .cue').forEach((el) => {
      el.classList.toggle('playing', !!ac && ac.seg === S.seg && Number(el.dataset.cue) === ac.index);
    });
  }
  function seekMedia(t) {
    const v = player();
    if (!S.mediaSrc) return;
    const dur = isFinite(v.duration) ? v.duration : null;
    v.currentTime = Math.max(0, dur ? Math.min(t, dur - 0.02) : t);
    updateTransport();
  }
  function togglePlay() {
    const v = player();
    if (!S.mediaSrc) { toast('当前阶段暂无可播放的产物', true); return; }
    if (v.paused || v.ended) v.play().catch(() => {});
    else v.pause();
  }

  // ---------- 检查器 ----------
  function fieldHtml(f, value, disabled) {
    const dis = disabled ? 'disabled' : '';
    const key = esc(f.key);
    const help = f.help ? `<div class="field-help">${esc(f.help)}</div>` : '';
    if (f.type === 'textarea') {
      return `<div class="field"><label class="field-label">${esc(f.label)}</label>
        <textarea class="inp" rows="${f.rows || 3}" data-param="${key}" ${dis}>${esc(value == null ? '' : value)}</textarea>${help}</div>`;
    }
    if (f.type === 'text') {
      return `<div class="field"><label class="field-label">${esc(f.label)}</label>
        <input type="text" class="inp" data-param="${key}" value="${esc(value == null ? '' : value)}" ${dis}>${help}</div>`;
    }
    if (f.type === 'number') {
      return `<div class="field"><label class="field-label">${esc(f.label)}</label>
        <input type="number" class="inp" data-param="${key}" data-number="1" min="${f.min != null ? f.min : ''}" max="${f.max != null ? f.max : ''}" step="${f.step != null ? f.step : 'any'}" value="${value == null ? '' : esc(value)}" ${dis}>${help}</div>`;
    }
    if (f.type === 'select') {
      const opts = (f.options || []).map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
      return `<div class="field"><label class="field-label">${esc(f.label)}</label>
        <select class="inp" data-param="${key}" ${dis}>${opts}</select>${help}</div>`;
    }
    if (f.type === 'checkbox') {
      return `<div class="field"><label class="field-check">
        <input type="checkbox" class="chk" data-param="${key}" data-bool="1" ${value ? 'checked' : ''} ${dis}>
        <span>${esc(f.label)}</span></label>${help}</div>`;
    }
    if (f.type === 'order') {
      const arr = Array.isArray(value) ? value.slice() : S.data.segments.map((s) => s.id);
      const rows = arr.map((seg, i) => `
        <div class="order-row"><span class="order-idx">${i + 1}</span>
          <span class="order-name" title="${esc(segLabel(seg))}">${esc(segLabel(seg))}</span>
          <button type="button" class="order-btn" data-action="order-move" data-dir="up" data-idx="${i}" ${disabled || i === 0 ? 'disabled' : ''} title="上移">↑</button>
          <button type="button" class="order-btn" data-action="order-move" data-dir="down" data-idx="${i}" ${disabled || i === arr.length - 1 ? 'disabled' : ''} title="下移">↓</button>
        </div>`).join('');
      return `<div class="field"><label class="field-label">${esc(f.label)}</label>${rows}${help}</div>`;
    }
    return '';
  }
  function paramsScope(stage, seg) {
    if (stage.scope === 'global') return (S.data.params.assemble = S.data.params.assemble || {});
    const segP = ((S.data.params.segments || {})[seg] = (S.data.params.segments || {})[seg] || {});
    return (segP[stage.paramsKey] = segP[stage.paramsKey] || {});
  }
  function tabParams(stage, seg, running) {
    const scope = paramsScope(stage, seg);
    const fields = (stage.params || []).map((f) => fieldHtml(f, getPath(scope, f.key), running)).join('');
    return (fields || '<div class="empty-hint">该阶段没有可调参数</div>')
      + '<div class="field-help">修改后自动保存；本阶段及下游立即标「已过期」，上游不受影响。</div>';
  }
  function currentCues(seg) {
    const draft = S.subDrafts[seg];
    if (draft && draft.dirty) return { cues: draft.cues, dirty: true, doc: S.allSubs[seg] || {} };
    const doc = S.allSubs[seg] || {};
    return { cues: doc.cues || [], dirty: false, doc };
  }
  function tabSubs(stage, seg, running) {
    if (stage.scope === 'global') {
      return '<div class="empty-hint">字幕按分段编辑：切到「字幕对齐」阶段或在底部时间带点选一段。</div>';
    }
    const { cues, dirty, doc } = currentCues(seg);
    if (!cues.length) {
      return `<div class="empty-hint">尚未生成字幕：先运行「配音合成」与「字幕对齐」。<br><br>
        <button class="btn btn-sm" data-action="run-stage" data-stage="subtitle" data-seg="${esc(seg)}" ${running ? 'disabled' : ''}>只重跑字幕对齐</button></div>`;
    }
    const locked = cues.filter((c) => c.locked).length;
    const rows = cues.map((c, i) => `
      <div class="cue ${c.locked ? 'locked' : ''}" data-cue="${i}" title="点击跳到该字幕时间">
        <div class="cue-top">
          <span class="cue-idx">${i + 1}</span>
          <span class="cue-time"><input class="inp cue-start" type="number" step="0.01" min="0" value="${Number(c.start).toFixed(2)}" ${running ? 'disabled' : ''}></span>
          <span class="cue-arrow">→</span>
          <span class="cue-time"><input class="inp cue-end" type="number" step="0.01" min="0" value="${Number(c.end).toFixed(2)}" ${running ? 'disabled' : ''}></span>
          <button type="button" class="lock-btn ${c.locked ? 'on' : ''}" data-action="toggle-lock" data-idx="${i}" ${running ? 'disabled' : ''}
            title="${c.locked ? '人工锁定（user_override）：上游重跑不会覆盖。点击解锁' : '未锁定：重新对齐时按配音重算。点击锁定'}">
            ${c.locked ? ICON.lock : ICON.unlock}${c.locked ? '已锁定' : '锁定'}</button>
        </div>
        <div class="cue-text"><input class="inp cue-text-input" type="text" value="${esc(c.text)}" ${running ? 'disabled' : ''}></div>
      </div>`).join('');
    const srt = item('subtitle', seg) && item('subtitle', seg).outputs && item('subtitle', seg).outputs.srt;
    return `
      <div class="sub-meta"><span>共 <b>${cues.length}</b> 条</span>
        <span>人工锁定 <b>${locked}</b> 条</span>
        <span>对齐 <b>${esc(doc.alignment || '-')}</b></span>
        ${doc.duration ? `<span>配音 <b class="mono">${Number(doc.duration).toFixed(2)}s</b></span>` : ''}
        ${dirty ? '<span class="badge stale">有未保存修改</span>' : ''}</div>
      ${rows}
      <div class="sub-actions">
        <button class="btn btn-primary btn-sm" data-action="save-subtitles" ${running ? 'disabled' : ''}>保存字幕修改</button>
        <button class="btn btn-sm" data-action="realign-subtitles" data-seg="${esc(seg)}" ${running ? 'disabled' : ''}
          title="按配音词级时间戳重新生成未锁定的字幕条；已锁定的保留">按配音重新对齐</button>
        ${srt ? `<a class="btn btn-sm" href="${esc(srt.downloadUrl)}">下载 SRT</a>` : ''}
        <span class="lock-hint">改动任意字段并保存后该条自动锁定（user_override），上游重跑不覆盖；未保存修改切段/切阶段不丢失。</span>
      </div>`;
  }
  const kv = (k, v, mono) => `<div class="kv"><div class="kv-k">${esc(k)}</div><div class="kv-v${mono ? ' mono' : ''}">${esc(v == null || v === '' ? '-' : v)}</div></div>`;
  function metaGrid(stage, it) {
    const m = (it && it.meta) || {};
    const rows = [];
    if (stage.id === 'ingest' && m.duration != null) {
      rows.push(kv('时长', Number(m.duration).toFixed(2) + ' s', 1), kv('分辨率', `${m.width}×${m.height}`, 1),
        kv('帧率', m.fps, 1), kv('文件大小', fmtSize(m.size)), kv('含音轨', m.hasAudio ? '是' : '否'),
        kv('内容哈希 sha256', (m.sha256 || '').slice(0, 24) + '…', 1));
    } else if (stage.id === 'tts' && m.duration != null) {
      let voiceLabel = m.voice || '-';
      const vf = (stage.params || []).find((f) => f.key === 'voice');
      if (vf && m.voice) { const o = (vf.options || []).find((x) => x.value === m.voice); if (o) voiceLabel = o.label; }
      rows.push(kv('配音时长', Number(m.duration).toFixed(2) + ' s', 1), kv('合成耗时', (m.elapsedSec != null ? m.elapsedSec : '-') + ' s', 1),
        kv('字数', m.characters, 1), kv('段落 / 词边界', `${m.paragraphs} / ${m.wordCount}`, 1),
        kv('音色', voiceLabel), kv('语速', m.rate, 1));
    } else if (stage.id === 'subtitle' && m.cueCount != null) {
      rows.push(kv('字幕条数', m.cueCount, 1), kv('人工锁定', m.lockedCount, 1),
        kv('配音时长', Number(m.duration || 0).toFixed(2) + ' s', 1), kv('对齐方式', m.alignment));
    } else if (stage.id === 'render_clip' && m.clipDuration != null) {
      rows.push(kv('素材时长', Number(m.sourceDuration).toFixed(2) + ' s', 1),
        kv('裁剪区间', `${m.trimStart}s – ${m.trimEnd}s`, 1),
        kv('设定 / 实际倍率', `${m.speed}× / ${m.factorUsed}×`, 1),
        kv('目标 / 实际时长', `${m.targetDuration}s / ${m.clipDuration}s`, 1),
        kv('时长策略', m.policyLabel || m.policyUsed),
        kv('定格补尾', `${m.tpadSeconds}s`, 1),
        kv('配音延后 / 时长', `${m.voiceDelay}s / ${m.voiceDuration}s`, 1),
        kv('字幕', `${m.subtitleCount} 条 · ${m.fontSize}px`, 1),
        kv('分辨率', `${m.outputWidth}×${m.outputHeight}`, 1));
    } else if (stage.id === 'assemble') {
      const v = showVersion();
      if (v) rows.push(kv('预览版本', v.id, 1), kv('时长', v.duration != null ? Number(v.duration).toFixed(2) + ' s' : '-', 1),
        kv('大小', fmtSize(v.sizeBytes)), kv('历史版本', `${(S.data.versions || []).length} 个`, 1));
    }
    let html = rows.length ? `<div class="kv-grid">${rows.join('')}</div>` : '<div class="empty-hint">尚未运行，暂无产物信息</div>';
    if (m.warnings && m.warnings.length) {
      html += `<div class="sec-title">警告</div><ul class="warn-list">${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`;
    }
    return html;
  }
  function tabOutputs(stage, seg, it, running) {
    let html = '<div class="sec-title">产物信息</div>' + metaGrid(stage, it);
    const inputs = (it && it.inputs) || [];
    html += '<div class="sec-title">输入（上游产物哈希参与缓存键）</div>';
    html += inputs.length ? inputs.map((x) => `
      <div class="io-row"><span class="io-label">${esc(x.label)}</span>
        <span class="io-path" title="${esc(x.path || '')}">${esc(x.path || '')}</span>
        ${x.hash ? `<span class="io-chip mono">sha ${esc(x.hash)}</span>` : ''}
        <span class="io-chip ${x.exists ? 'ok' : 'missing'}">${x.exists ? '存在' : '缺失'}</span></div>`).join('')
      : '<div class="empty-hint">无文件输入：本阶段直接由参数生成（例如配音的输入是旁白文本）</div>';
    const outputs = (it && it.outputs) || {};
    const outNames = Object.keys(outputs);
    html += '<div class="sec-title">产物文件</div>';
    html += outNames.length ? outNames.map((name) => `
      <div class="io-row"><span class="io-label mono">${esc(name)}</span>
        <span class="io-path" title="${esc(outputs[name].path || '')}">${esc(outputs[name].path || '')}</span>
        <a class="btn btn-sm" href="${esc(outputs[name].url)}" target="_blank" rel="noopener">查看</a>
        <a class="btn btn-sm" href="${esc(outputs[name].downloadUrl)}">下载</a></div>`).join('')
      : '<div class="empty-hint">暂无产物文件（未运行或产物已被清理）</div>';
    if (stage.id === 'assemble') {
      const versions = S.data.versions || [];
      html += '<div class="sec-title">成片版本（旧版保留，可回滚）</div>';
      html += versions.length ? versions.map((v) => {
        const cur = v.id === S.data.latest;
        return `<div class="ver ${cur ? 'current' : ''}">
          <div class="ver-id">${esc(v.id)} ${cur ? '<span class="badge done">当前</span>' : ''}
            ${S.previewVersion === v.id ? '<span class="badge stale">预览中</span>' : ''}</div>
          <div class="ver-sub">${fmtTime(v.createdAt)} · ${v.duration != null ? Number(v.duration).toFixed(2) + ' s' : '-'} · ${fmtSize(v.sizeBytes)}</div>
          ${(v.summary || []).length ? `<ul class="ver-sum">${v.summary.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
          <div class="btn-row">
            <button class="btn btn-sm" data-action="preview-version" data-id="${esc(v.id)}">预览</button>
            <a class="btn btn-sm" href="${esc(v.downloadUrl)}">下载</a>
            ${cur ? '' : `<button class="btn btn-sm" data-action="restore-version" data-id="${esc(v.id)}" ${running ? 'disabled' : ''}>设为当前（回滚）</button>`}
          </div></div>`;
      }).join('') : '<div class="empty-hint">暂无版本：运行「拼接成片」后生成第一个版本</div>';
    }
    return html;
  }
  function renderInspector(force) {
    // 正在检查器里打字时不重渲染，避免轮询冲掉输入与焦点（切阶段/段/Tab 时 force）
    if (!force && focusIn('#inspector')) return;
    const stage = currentStage();
    if (!stage) return;
    const seg = curSeg();
    const it = item(stage.id, seg);
    const running = isJobRunning();
    const cls = statusCls(it);
    const draftDirty = S.seg && S.subDrafts[S.seg] && S.subDrafts[S.seg].dirty;
    const badges = [`<span class="badge ${cls}">${STATUS_LABEL[(it && it.status) || 'not_run']}</span>`];
    if (cls === 'cache') badges.push('<span class="badge cache">缓存命中</span>');
    if (it && it.outputsStale) badges.push('<span class="badge stale">产物为上次结果</span>');
    if (stage.id === 'subtitle' && seg !== 'global') {
      const locked = currentCues(seg).cues.filter((c) => c.locked).length;
      if (locked) badges.push(`<span class="badge locked">${ICON.lock}人工锁定 ${locked} 条</span>`);
    }
    let body = '';
    if (S.tab === 'params') body = tabParams(stage, seg, running);
    else if (S.tab === 'subs') body = tabSubs(stage, seg, running);
    else body = tabOutputs(stage, seg, it, running);
    const err = it && it.status === 'failed'
      ? `<div class="errbox"><b>运行失败（旧产物未被覆盖，仍可回看）</b><pre>${esc(it.error || '未知错误')}</pre></div>` : '';
    const actions = stage.scope === 'global'
      ? `<button class="btn btn-primary" data-action="run-stage" data-stage="assemble" data-seg="global" ${running ? 'disabled' : ''}>重新拼接导出</button>
         <span class="tip">参数或上游有变化时生成新版本；完全没变则复用已有版本（缓存命中）。</span>`
      : `<button class="btn btn-primary" data-action="run-stage" data-stage="${esc(stage.id)}" data-seg="${esc(seg)}" ${running ? 'disabled' : ''}>只重跑这一步</button>
         <button class="btn" data-action="run-downstream" data-stage="${esc(stage.id)}" data-seg="${esc(seg)}" ${running ? 'disabled' : ''}>从这一步往后重跑</button>
         <span class="tip">只跑本步不动下游；往后重跑只执行已过期的下游阶段。</span>`;
    $('#inspector').innerHTML = `
      <div class="insp-head">
        <div class="insp-title">${stage.index}. ${esc(stage.name)}${stage.scope === 'segment' ? ` · ${esc(segLabel(seg))}` : ''} ${badges.join('')}</div>
        <div class="insp-desc">${esc(stage.description)}</div>
        <div class="insp-meta">
          <span>引擎 <b>${esc(stage.engine || '-')}</b></span>
          ${it && it.keyShort ? `<span>缓存键 <b class="mono">${esc(it.keyShort)}</b></span>` : ''}
          ${it && it.updatedAt ? `<span>更新 <b>${fmtTime(it.updatedAt)}</b></span>` : ''}
          ${it && it.elapsed != null && it.updatedAt ? `<span>耗时 <b class="mono">${Number(it.elapsed).toFixed(2)}s</b></span>` : ''}
          ${it && it.reason ? `<span>说明 <b>${esc(it.reason)}</b></span>` : ''}
        </div>
        <div class="tabs">
          <button class="tab ${S.tab === 'params' ? 'active' : ''}" data-action="tab" data-tab="params">参数</button>
          <button class="tab ${S.tab === 'subs' ? 'active' : ''}" data-action="tab" data-tab="subs">字幕${draftDirty ? '<span class="dirty-dot" title="有未保存修改"></span>' : ''}</button>
          <button class="tab ${S.tab === 'outputs' ? 'active' : ''}" data-action="tab" data-tab="outputs">产物</button>
        </div>
      </div>
      <div class="insp-body">${err}${body}</div>
      <div class="insp-foot">${actions}</div>`;
    lastCueKey = ''; updateCueOverlay();
  }

  // ---------- 底部时间带 ----------
  function renderTimeline() {
    const { order, offsets, total } = layout();
    const stage = currentStage();
    // 标尺刻度：选让刻度数落在 6~16 的间隔
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300];
    const step = steps.find((s) => total / s <= 16) || 300;
    let ticks = '';
    for (let t = 0; t <= total; t += step) {
      ticks += `<div class="tl-tick" style="left:${(t / total) * 100}%">${fmtClock(t).slice(0, 5)}</div>`;
    }
    const segBlocks = order.map((seg) => {
      const it = stage.scope === 'global' ? item('render_clip', seg) : item(stage.id, seg);
      const left = (offsets[seg] / total) * 100;
      const width = (segDuration(seg) / total) * 100;
      return `<div class="seg-block ${statusCls(it)} ${S.seg === seg ? 'active' : ''}" data-seg="${esc(seg)}"
        style="left:${left}%;width:calc(${width}% - 2px)" title="${esc(segLabel(seg))} · ${STATUS_LABEL[(it && it.status) || 'not_run']}${it && it.cacheHit && it.status === 'done' ? '（缓存命中）' : ''}">
        <div class="sb-name">${esc(segLabel(seg))}</div>
        <div class="sb-meta">${fmtClock(offsets[seg])} · ${segDuration(seg).toFixed(1)}s</div></div>`;
    }).join('');
    let cueBlocks = '';
    order.forEach((seg) => {
      const { cues } = currentCues(seg);
      cues.forEach((c, i) => {
        const start = offsets[seg] + voiceDelay(seg) + Number(c.start);
        const width = Math.max(0.15, ((Number(c.end) - Number(c.start)) / total) * 100);
        cueBlocks += `<div class="cue-block ${c.locked ? 'locked' : ''}" data-seg="${esc(seg)}" data-idx="${i}"
          style="left:${(start / total) * 100}%;width:${width}%"
          title="${c.locked ? '人工锁定 user_override · ' : ''}${fmtClock(start)} ${esc(c.text)}">${c.locked ? '⚿ ' : ''}${esc(c.text)}</div>`;
      });
    });
    const seps = order.slice(1).map((seg) =>
      `<div class="wave-sep" style="left:${(offsets[seg] / total) * 100}%"></div>`).join('');
    $('#timeline').innerHTML = `
      <div class="tl-gutter">
        <div class="g-total">${fmtClock(total)}</div><div>段落</div><div>字幕</div><div>配音波形</div>
      </div>
      <div class="tl-body" id="tl-body">
        <div class="tl-ruler">${ticks}</div>
        <div class="tl-track tl-segs">${segBlocks}</div>
        <div class="tl-track tl-subs">${cueBlocks || '<div class="tl-empty">暂无字幕（运行字幕对齐后按时间码显示，琥珀色为人工锁定）</div>'}</div>
        <div class="tl-track tl-wave"><canvas id="wave-canvas"></canvas>${seps}</div>
        <div id="playhead"></div>
      </div>`;
    drawWaveform();
    lastCueKey = ''; updateTransport();
  }

  // 配音波形：前端用 WebAudio 解码现有音频 URL，失败静默降级（留空轨）
  let audioCtx = null;
  function ensurePeaks(seg) {
    const it = item('tts', seg);
    const url = it && it.outputs && it.outputs.audio && it.outputs.audio.url;
    if (!url || S.peaks[url]) return;
    S.peaks[url] = 'loading';
    fetch(url).then((r) => { if (!r.ok) throw new Error('http'); return r.arrayBuffer(); })
      .then((buf) => {
        audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        return audioCtx.decodeAudioData(buf);
      })
      .then((audio) => {
        const ch = audio.getChannelData(0);
        const N = 1200;
        const peaks = new Float32Array(N);
        const per = Math.max(1, Math.floor(ch.length / N));
        for (let i = 0; i < N; i++) {
          let max = 0;
          const base = i * per;
          for (let j = 0; j < per; j += 16) {
            const v = Math.abs(ch[base + j] || 0);
            if (v > max) max = v;
          }
          peaks[i] = max;
        }
        S.peaks[url] = peaks;
        drawWaveform();
      })
      .catch(() => { S.peaks[url] = 'fail'; });
  }
  function drawWaveform() {
    const canvas = $('#wave-canvas');
    if (!canvas || !S.data) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    const W = rect.width, H = rect.height, mid = H / 2;
    ctx.strokeStyle = '#262a33';
    ctx.beginPath(); ctx.moveTo(0, mid); ctx.lineTo(W, mid); ctx.stroke();
    const { order, offsets, total } = layout();
    order.forEach((seg) => {
      ensurePeaks(seg);
      const it = item('tts', seg);
      const url = it && it.outputs && it.outputs.audio && it.outputs.audio.url;
      const peaks = url && S.peaks[url];
      const x0 = ((offsets[seg] + voiceDelay(seg)) / total) * W;
      const ttsDur = it && it.meta && it.meta.duration ? Number(it.meta.duration) : segDuration(seg);
      const w = (ttsDur / total) * W;
      if (!(peaks instanceof Float32Array)) {
        ctx.fillStyle = '#23262e';
        ctx.fillRect(x0, mid - 1, Math.max(0, w), 2);
        return;
      }
      ctx.fillStyle = seg === S.seg ? '#f59e0b' : '#6b7280';
      const cols = Math.max(1, Math.floor(w / 2));
      for (let i = 0; i < cols; i++) {
        const p = peaks[Math.floor((i / cols) * peaks.length)] || 0;
        const h = Math.max(1, p * (H - 8));
        ctx.fillRect(x0 + i * 2, mid - h / 2, 1.4, h);
      }
    });
  }
  // 时间带定位：全局时间 -> 选段 + 监视器 seek
  function timelineSeek(globalT, keepStage) {
    const { order, offsets, total } = layout();
    globalT = Math.max(0, Math.min(globalT, total - 0.02));
    const seg = order.find((s) => globalT >= offsets[s] && globalT < offsets[s] + segDuration(s))
      || order[order.length - 1];
    const local = globalT - offsets[seg];
    if (S.mediaKind === 'final') {
      if (seg !== S.seg) { S.seg = seg; renderRail(); renderTimeline(); renderInspector(true); }
      seekMedia(globalT);
      return;
    }
    if (seg !== S.seg) {
      selectSeg(seg, true);
      // 等新源 metadata 就绪再定位
      const v = player();
      const apply = () => seekMedia(S.mediaKind === 'audio' ? Math.max(0, local - voiceDelay(seg)) : local);
      if (v.readyState >= 1) apply();
      else v.addEventListener('loadedmetadata', function once() { v.removeEventListener('loadedmetadata', once); apply(); });
    } else {
      seekMedia(S.mediaKind === 'audio' ? Math.max(0, local - voiceDelay(seg)) : local);
    }
    if (!keepStage) { /* 保持当前阶段，只换段与播放头 */ }
  }

  // ---------- 日志抽屉 ----------
  function renderLogbar() {
    const stage = currentStage();
    const it = item(stage.id, curSeg());
    const running = isJobRunning() && S.data.job.current === itemId(stage.id, curSeg());
    const state = running ? 'running' : ((it && it.status) || 'not_run');
    $('#logbar').innerHTML = `
      <span class="lb-title">运行日志</span>
      <span>${esc(stage.name)}${stage.scope === 'segment' ? ' · ' + esc(segLabel(S.seg)) : ''}</span>
      <span class="lb-state ${state}">${running ? '实时记录中…' : STATUS_LABEL[state] || state}</span>
      <span class="lb-arrow">${S.logOpen ? '收起 ▾' : '展开 ▸'}</span>`;
    $('#logdrawer').classList.toggle('open', S.logOpen);
  }
  async function loadItemLog() {
    const stage = currentStage();
    if (!stage) return;
    try {
      const r = await api('/api/itemlog?stage=' + encodeURIComponent(stage.id) + '&segment=' + encodeURIComponent(curSeg()));
      const txt = r.log || '';
      if (txt !== S.logText) {
        S.logText = txt;
        const pre = $('#item-log');
        const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 80;
        pre.textContent = txt || '（暂无日志：该阶段还没有运行过）';
        if (nearBottom || isJobRunning()) pre.scrollTop = pre.scrollHeight;
      }
    } catch (e) { /* 忽略瞬态错误 */ }
  }

  function renderAll(forceInspector) {
    renderTopbar(forceInspector);
    renderRail();
    renderMonitorHead();
    renderInspector(forceInspector);
    renderTimeline();
    renderLogbar();
  }

  // ---------- 数据刷新 ----------
  function computeSig(d) {
    const st = {};
    Object.keys(d.statuses).forEach((k) => {
      const x = d.statuses[k];
      st[k] = [x.status, x.key, x.cacheHit, x.updatedAt, x.elapsed, x.error, x.outputsStale,
        x.outputs ? Object.values(x.outputs).map((o) => o.url).join(',') : '',
        x.meta ? JSON.stringify(x.meta) : ''];
    });
    return JSON.stringify({
      st,
      job: d.job ? [d.job.id, d.job.status, d.job.current, d.job.itemsDone, d.job.itemsTotal, d.job.error] : null,
      latest: d.latest,
      vers: (d.versions || []).map((v) => v.id),
      params: d.params,
      preview: S.previewVersion, stage: S.stage, seg: S.seg, tab: S.tab,
    });
  }
  function subSig(d) {
    return d.segments.map((s) => {
      const it = d.statuses[itemId('subtitle', s.id)];
      return it ? `${it.key}:${it.updatedAt}` : '-';
    }).join('|');
  }
  async function loadAllSubs() {
    await Promise.all(S.data.segments.map(async (s) => {
      try { S.allSubs[s.id] = await api('/api/subtitles?segment=' + encodeURIComponent(s.id)); }
      catch (e) { S.allSubs[s.id] = S.allSubs[s.id] || { exists: false, cues: [] }; }
    }));
  }
  async function refreshState(forceInspector) {
    const d = await api('/api/state');
    S.data = d;
    if (subSig(d) !== S.lastSubSig) { S.lastSubSig = subSig(d); await loadAllSubs(); }
    S.lastSig = computeSig(d);
    renderAll(forceInspector);
    await loadItemLog();
  }
  async function tick() {
    if (S.busy || !S.data || S.saving) return;
    S.busy = true;
    try {
      const d = await api('/api/state');
      const sig = computeSig(d);
      const changed = sig !== S.lastSig;
      const subsChanged = subSig(d) !== S.lastSubSig;
      S.data = d;
      if (subsChanged) { S.lastSubSig = subSig(d); await loadAllSubs(); }
      const job = d.job || {};
      const cur = job.status || 'idle';
      const wasRunning = S.lastJobStatus === 'starting' || S.lastJobStatus === 'running';
      if (wasRunning && cur === 'done') {
        toast(`任务完成（${job.itemsDone || 0} 项）`);
        renderAll(false);
        syncPlayer(monitorSource(), true);   // 重算后强制 load 新产物，保留播放位置
      } else if (wasRunning && cur === 'failed') {
        toast('任务失败：' + (job.error || '未知错误'), true);
        S.logOpen = true;                     // 失败自动展开日志
        renderAll(false);
      } else if (changed || subsChanged) {
        renderAll(false);
      }
      S.lastJobStatus = cur;
      S.lastSig = computeSig(d);
      await loadItemLog();
      renderLogbar();
    } catch (e) { /* 忽略瞬态错误，下个周期再试 */ }
    finally { S.busy = false; }
  }

  // ---------- 操作 ----------
  async function runAction(payload) {
    try {
      await api('/api/run', 'POST', payload);
      S.lastJobStatus = 'starting';
      await refreshState(false);
    } catch (e) { toast(e.message, true); }
  }
  async function restoreVersion(id) {
    try {
      await api('/api/versions/restore', 'POST', { id });
      if (S.previewVersion === id) S.previewVersion = null;
      toast(`已把 ${id} 设为当前版本`);
      await refreshState(true);
    } catch (e) { toast('切换版本失败：' + e.message, true); }
  }
  function selectStage(id) {
    S.stage = id;
    S.logText = '';
    const st = currentStage();
    if (st.id === 'subtitle') S.tab = 'subs';
    else if (S.tab === 'subs' && st.scope === 'global') S.tab = 'outputs';
    else if (st.id !== 'subtitle' && S.tab === 'subs') S.tab = 'params';
    if (st.scope === 'segment' && !S.data.segments.find((s) => s.id === S.seg)) {
      S.seg = S.data.segments[0] && S.data.segments[0].id;
    }
    renderAll(true);
    S.lastSig = computeSig(S.data);
    loadItemLog();
  }
  function selectSeg(seg, fromTimeline) {
    if (seg === S.seg && !fromTimeline) return;
    S.seg = seg;
    S.logText = '';
    renderAll(true);
    S.lastSig = computeSig(S.data);
    loadItemLog();
  }
  async function persistParams() {
    if (S.saving) return;
    S.saving = true;
    try {
      await api('/api/params', 'POST', { params: S.data.params });
      toast('参数已保存：本阶段及下游已标记过期');
      await refreshState(true);
    } catch (e) {
      toast('保存参数失败：' + e.message, true);
      await refreshState(true);
    } finally { S.saving = false; }
  }
  async function onParamChange(el) {
    const stage = currentStage();
    if (!stage) return;
    const target = paramsScope(stage, curSeg());
    let val;
    if (el.getAttribute('data-bool')) val = el.checked;
    else if (el.getAttribute('data-number')) {
      if (el.value === '' || isNaN(Number(el.value))) {
        toast('请输入合法数字', true);
        await refreshState(true);
        return;
      }
      val = Number(el.value);
    } else val = el.value;
    setPath(target, el.getAttribute('data-param'), val);
    await persistParams();
  }
  async function moveOrder(idx, dir) {
    const asm = (S.data.params.assemble = S.data.params.assemble || {});
    const arr = Array.isArray(asm.segment_order) ? asm.segment_order.slice() : S.data.segments.map((s) => s.id);
    const j = dir === 'up' ? idx - 1 : idx + 1;
    if (j < 0 || j >= arr.length) return;
    const tmp = arr[idx]; arr[idx] = arr[j]; arr[j] = tmp;
    asm.segment_order = arr;
    await persistParams();
    renderInspector(true);
  }
  // 字幕草稿：任何输入先落草稿，未保存不丢
  function syncDraftFromDom() {
    const seg = S.seg;
    const rows = $$('#inspector .cue[data-cue]');
    if (!rows.length) return;
    const prev = currentCues(seg).cues;
    S.subDrafts[seg] = {
      dirty: true,
      cues: rows.map((row, i) => ({
        start: Number(row.querySelector('.cue-start').value),
        end: Number(row.querySelector('.cue-end').value),
        text: row.querySelector('.cue-text-input').value,
        locked: prev[i] ? !!prev[i].locked : false,
      })),
    };
  }
  async function saveSubtitles() {
    syncDraftFromDom();
    const draft = S.subDrafts[S.seg];
    const cues = draft ? draft.cues : currentCues(S.seg).cues;
    if (!cues.length) return;
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (!String(c.text).trim()) return toast(`第 ${i + 1} 条字幕文本不能为空`, true);
      if (!(c.start >= 0) || !(c.end > c.start)) return toast(`第 ${i + 1} 条字幕时间不合法：起点须小于终点且不小于 0`, true);
    }
    try {
      S.saving = true;
      const r = await api('/api/subtitles', 'PUT', { segment: S.seg, cues });
      S.allSubs[S.seg] = r.doc;
      delete S.subDrafts[S.seg];
      toast('字幕已保存：已改动的字幕条自动锁定；单段渲染与拼接已标记过期');
      await refreshState(true);
    } catch (e) {
      toast('保存字幕失败：' + e.message, true);
    } finally { S.saving = false; }
  }

  // ---------- 事件 ----------
  function bindEvents() {
    document.addEventListener('click', async (e) => {
      const cueBlock = e.target.closest('.cue-block');
      if (cueBlock) {
        const seg = cueBlock.dataset.seg;
        const idx = Number(cueBlock.dataset.idx);
        const cue = currentCues(seg).cues[idx];
        if (cue) {
          const { offsets } = layout();
          timelineSeek(offsets[seg] + voiceDelay(seg) + Number(cue.start) + 0.01, true);
        }
        return;
      }
      const cueRow = e.target.closest('#inspector .cue[data-cue]');
      if (cueRow && !e.target.closest('input,button')) {
        const cue = currentCues(S.seg).cues[Number(cueRow.dataset.cue)];
        if (cue) {
          const { offsets } = layout();
          timelineSeek(offsets[S.seg] + voiceDelay(S.seg) + Number(cue.start) + 0.01, true);
        }
        return;
      }
      const el = e.target.closest('[data-action]');
      if (!el) return;
      const action = el.getAttribute('data-action');
      try {
        if (action === 'select-stage') selectStage(el.dataset.stage);
        else if (action === 'select-seg') selectSeg(el.dataset.seg);
        else if (action === 'tab') { S.tab = el.dataset.tab; renderInspector(true); S.lastSig = computeSig(S.data); }
        else if (action === 'run-all') await runAction({ action: 'all' });
        else if (action === 'run-stage') await runAction({ action: 'stage', stage: el.dataset.stage, segment: el.dataset.seg });
        else if (action === 'run-downstream') await runAction({ action: 'downstream', stage: el.dataset.stage, segment: el.dataset.seg });
        else if (action === 'realign-subtitles') {
          if (S.subDrafts[el.dataset.seg] && S.subDrafts[el.dataset.seg].dirty) {
            toast('有未保存的字幕修改：请先保存（保存后自动锁定，重新对齐不会覆盖）', true);
            return;
          }
          await runAction({ action: 'stage', stage: 'subtitle', segment: el.dataset.seg, force: true });
        }
        else if (action === 'preview-version') { S.previewVersion = el.dataset.id; selectStage('assemble'); }
        else if (action === 'restore-version') await restoreVersion(el.dataset.id);
        else if (action === 'save-subtitles') await saveSubtitles();
        else if (action === 'order-move') await moveOrder(Number(el.dataset.idx), el.dataset.dir);
        else if (action === 'toggle-lock') {
          syncDraftFromDom();
          const draft = S.subDrafts[S.seg];
          if (draft && draft.cues[Number(el.dataset.idx)]) {
            draft.cues[Number(el.dataset.idx)].locked = !draft.cues[Number(el.dataset.idx)].locked;
          }
          renderInspector(true);
          renderTimeline();
        }
      } catch (err) { toast(String((err && err.message) || err), true); }
    });

    document.addEventListener('change', async (e) => {
      const el = e.target;
      if (el.id === 'version-select') {
        S.previewVersion = el.value === S.data.latest ? null : el.value;
        renderAll(true);
        S.lastSig = computeSig(S.data);
        return;
      }
      if (el.matches && el.matches('[data-param]')) { await onParamChange(el); return; }
      if (el.closest && el.closest('#inspector .cue')) syncDraftFromDom();
    });
    document.addEventListener('input', (e) => {
      if (e.target.closest && e.target.closest('#inspector .cue')) syncDraftFromDom();
    });

    // 播放器控件
    const v = player();
    $('#btn-prev-frame').innerHTML = ICON.prevFrame;
    $('#btn-next-frame').innerHTML = ICON.nextFrame;
    $('#btn-full').innerHTML = ICON.full;
    $('#btn-play').addEventListener('click', togglePlay);
    $('#btn-prev-frame').addEventListener('click', () => { v.pause(); seekMedia((v.currentTime || 0) - 1 / 30); });
    $('#btn-next-frame').addEventListener('click', () => { v.pause(); seekMedia((v.currentTime || 0) + 1 / 30); });
    $('#btn-mute').addEventListener('click', () => { v.muted = !v.muted; updateTransport(); });
    $('#btn-loop').addEventListener('click', () => {
      S.loopSeg = !S.loopSeg;
      v.loop = S.loopSeg && S.mediaKind !== 'final';
      updateTransport();
      toast(S.loopSeg ? '循环当前段：开' : '循环当前段：关');
    });
    $('#btn-full').addEventListener('click', () => {
      const screen = $('#screen');
      if (document.fullscreenElement) document.exitFullscreen();
      else if (screen.requestFullscreen) screen.requestFullscreen();
    });
    $('#rate-sel').addEventListener('change', (e) => { v.playbackRate = Number(e.target.value) || 1; });
    $('#screen').addEventListener('click', (e) => { if (e.target === v) togglePlay(); });
    ['timeupdate', 'play', 'pause', 'ended', 'loadedmetadata', 'durationchange', 'volumechange'].forEach((ev) => {
      v.addEventListener(ev, () => {
        if (ev === 'timeupdate' && S.loopSeg && S.mediaKind === 'final' && S.seg) {
          const { offsets } = layout();
          const end = offsets[S.seg] + segDuration(S.seg);
          if (v.currentTime >= end - 0.05) { v.currentTime = offsets[S.seg]; }
        }
        updateTransport();
      });
    });

    // 监视器 scrub：点击 + 拖动
    const scrub = $('#scrub');
    const scrubTo = (clientX) => {
      const r = scrub.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
      const dur = isFinite(v.duration) ? v.duration : 0;
      if (dur > 0) seekMedia(ratio * dur);
    };
    scrub.addEventListener('pointerdown', (e) => {
      scrub.setPointerCapture(e.pointerId);
      scrubTo(e.clientX);
      const move = (ev) => scrubTo(ev.clientX);
      const up = () => { scrub.removeEventListener('pointermove', move); scrub.removeEventListener('pointerup', up); };
      scrub.addEventListener('pointermove', move);
      scrub.addEventListener('pointerup', up);
    });

    // 时间带：标尺/轨道点击 + 拖动 seek（字幕块单独处理，见上）
    document.addEventListener('pointerdown', (e) => {
      const body = e.target.closest('#tl-body');
      if (!body || e.target.closest('.cue-block')) return;
      const seekAt = (clientX) => {
        const r = body.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
        timelineSeek(ratio * layout().total, true);
      };
      seekAt(e.clientX);
      const move = (ev) => seekAt(ev.clientX);
      const up = () => { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });

    $('#logbar').addEventListener('click', () => {
      S.logOpen = !S.logOpen;
      renderLogbar();
      if (S.logOpen) loadItemLog();
    });

    window.addEventListener('resize', () => drawWaveform());

    // 快捷键（输入框聚焦时不触发）
    document.addEventListener('keydown', (e) => {
      if (isFormFocus() || e.metaKey || e.ctrlKey || e.altKey) return;
      const v2 = player();
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (e.shiftKey) { v2.pause(); seekMedia((v2.currentTime || 0) - 1 / 30); }
        else seekMedia((v2.currentTime || 0) - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (e.shiftKey) { v2.pause(); seekMedia((v2.currentTime || 0) + 1 / 30); }
        else seekMedia((v2.currentTime || 0) + 1);
      } else if (e.key === '[' || e.key === ']') {
        const order = segOrder();
        const i = order.indexOf(S.seg);
        const j = e.key === '[' ? i - 1 : i + 1;
        if (j >= 0 && j < order.length) {
          const { offsets } = layout();
          timelineSeek(offsets[order[j]] + 0.01, true);
        }
      } else if (e.key === 'c' || e.key === 'C') {
        $('#btn-loop').click();
      }
    });
  }

  // ---------- 启动 ----------
  async function init() {
    bindEvents();
    try {
      const d = await api('/api/state');
      S.data = d;
      S.seg = d.segments && d.segments[0] ? d.segments[0].id : null;
      let pick = null;
      for (const st of d.stages) {
        const segs = st.scope === 'global' ? ['global'] : d.segments.map((s) => s.id);
        if (segs.some((sg) => { const x = d.statuses[itemId(st.id, sg)]; return x && ['stale', 'failed', 'not_run'].includes(x.status); })) { pick = st.id; break; }
      }
      S.stage = pick || (d.stages[0] && d.stages[0].id);
      S.tab = S.stage === 'subtitle' ? 'subs' : 'params';
      S.lastJobStatus = d.job ? d.job.status : 'idle';
      S.lastSubSig = subSig(d);
      await loadAllSubs();
      S.lastSig = computeSig(d);
      renderAll(true);
      await loadItemLog();
      setInterval(tick, 1200);
    } catch (e) {
      $('#app').innerHTML = `<div class="errbox" style="margin:30px"><b>加载剪辑台失败</b><pre>${esc(e.message)}</pre></div>`;
    }
  }
  init();
})();
