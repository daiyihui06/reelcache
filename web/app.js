/* Reelcache · 可视化剪辑流水线 —— 本机审阅台前端（原生 JS，无外部依赖） */
(() => {
  'use strict';

  const STATUS_LABEL = { done: '完成', stale: '已过期', not_run: '未运行', failed: '失败', running: '运行中' };
  const LOGO = `<svg width="22" height="22" viewBox="0 0 64 64" fill="none"><rect x="10" y="12" width="36" height="40" rx="8" stroke="#fff" stroke-width="4"/><path d="M28 26v16l13-8z" fill="#fff"/><path d="M46 22h8M46 32h8M46 42h8" stroke="#fff" stroke-width="4" stroke-linecap="round"/></svg>`;

  const S = {
    data: null,
    stage: null,
    seg: null,
    previewVersion: null,
    subtitles: null,
    subSeg: null,
    subDirty: false,
    logText: '',
    lastSig: '',
    lastJobStatus: null,
    busy: false,
    saving: false,
    lastToast: { msg: '', at: 0 },
  };

  // ---------- 小工具 ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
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
  const isEditing = () => {
    const a = document.activeElement;
    return !!(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.closest && a.closest('#detail'));
  };
  function fmtTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  function fmtDur(sec) {
    if (sec == null || sec === '' || isNaN(Number(sec))) return '-';
    const s = Number(sec);
    if (s < 60) return `${s.toFixed(2)} s`;
    const m = Math.floor(s / 60);
    const r = s - m * 60;
    return `${m} 分 ${r.toFixed(1)} 秒（${s.toFixed(1)} s）`;
  }
  function fmtSize(bytes) {
    if (bytes == null || isNaN(Number(bytes))) return '-';
    let v = Number(bytes);
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return i === 0 ? `${v} B` : `${v.toFixed(i === 1 ? 0 : 1)} ${units[i]}`;
  }
  function getPath(obj, key) {
    return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }
  function setPath(obj, key, val) {
    const parts = key.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  }
  function toast(msg, isError = false) {
    const now = Date.now();
    if (msg === S.lastToast.msg && now - S.lastToast.at < 1500) return;
    S.lastToast = { msg, at: now };
    const root = $('#toast-root');
    const el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, isError ? 4200 : 2600);
  }
  async function apiGet(url) {
    const r = await fetch(url, { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  async function apiPost(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  async function apiPut(url, body) {
    const r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  function currentStage() {
    return S.data.stages.find((x) => x.id === S.stage);
  }
  function currentSeg() {
    const st = currentStage();
    return st && st.scope === 'global' ? 'global' : S.seg;
  }
  function statsFor(stageId) {
    const d = S.data;
    const stage = d.stages.find((x) => x.id === stageId);
    const segs = stage.scope === 'global' ? ['global'] : d.segments.map((s) => s.id);
    const counts = { done: 0, stale: 0, not_run: 0, failed: 0, running: 0 };
    const dots = [];
    segs.forEach((seg) => {
      const it = d.statuses[itemId(stageId, seg)];
      if (!it) return;
      counts[it.status] = (counts[it.status] || 0) + 1;
      const label = stage.scope === 'global' ? '全局' : ((d.segments.find((s) => s.id === seg) || {}).label || seg);
      dots.push({ cls: it.status === 'done' && it.cacheHit ? 'cache' : it.status, title: `${label} · ${STATUS_LABEL[it.status] || it.status}${it.cacheHit && it.status === 'done' ? '（缓存命中）' : ''}` });
    });
    return { counts, dots, total: segs.length };
  }

  // ---------- 顶栏 ----------
  function renderTopbar() {
    const d = S.data;
    const job = d.job;
    const running = isJobRunning();
    const pending = Object.values(d.statuses).filter((x) => ['stale', 'not_run', 'failed'].includes(x.status)).length;
    let jobText = '空闲';
    let jobCls = '';
    if (job) {
      if (running) {
        jobCls = 'running';
        jobText = `运行中 ${job.itemsDone || 0}/${job.itemsTotal || 0} · ${job.current ? job.current.replace(':', ' / ') : '准备中'}`;
      } else if (job.status === 'failed') {
        jobCls = 'failed';
        jobText = `上次任务失败 · ${fmtTime(job.finishedAt)}`;
      } else {
        jobCls = 'done';
        jobText = `空闲 · 上次完成 ${fmtTime(job.finishedAt)}`;
      }
    }
    $('#topbar').innerHTML = `
      <div class="brand">
        <div class="logo">${LOGO}</div>
        <div>
          <div class="brand-name">Reelcache</div>
          <div class="brand-sub">看得见每一步的剪辑流水线 · 只在本机 127.0.0.1</div>
        </div>
      </div>
      <div class="project-pill" title="${esc(d.project.description || '')}">工程：${esc(d.project.name)} · ${esc(d.project.title)}</div>
      <div class="topbar-right">
        <span class="job-pill ${jobCls}">${running ? '<span class="spinner"></span>' : ''}${esc(jobText)}</span>
        <button class="btn btn-primary" id="btn-run-all" data-action="run-all" ${running ? 'disabled' : ''}
          title="按拓扑顺序只跑已过期/未运行的阶段；没有变化的阶段直接命中缓存，不会重算">
          运行全部过期${pending ? `<span class="count">${pending}</span>` : ''}
        </button>
      </div>`;
  }

  // ---------- 成片面板 ----------
  let currentPlayerSrc = null;
  function syncFinalVideo(src) {
    const wrap = $('#final-player-wrap');
    if (!wrap) return;
    if (!src) {
      currentPlayerSrc = null;
      wrap.innerHTML = `<div class="player-empty"><strong>还没有成片</strong>完成「拼接成片」阶段后，成片会出现在这里<br>每个阶段可单独重跑，未变化的阶段直接命中缓存</div>`;
      return;
    }
    if (src === currentPlayerSrc && wrap.querySelector('video')) return;
    currentPlayerSrc = src;
    wrap.innerHTML = `<video id="final-player" controls preload="metadata" src="${esc(src)}"></video>`;
  }
  function renderFinal() {
    const d = S.data;
    const versions = d.versions || [];
    const latest = versions.find((v) => v.id === d.latest) || null;
    if (S.previewVersion && !versions.find((v) => v.id === S.previewVersion)) S.previewVersion = null;
    const show = (S.previewVersion && versions.find((v) => v.id === S.previewVersion)) || latest;
    const isOld = !!(show && latest && show.id !== latest.id);
    syncFinalVideo(show ? show.url : null);

    let metaHtml = '';
    if (latest) {
      metaHtml = `
        <div class="final-title-row">
          <div class="final-title">成片预览</div>
          <div class="btn-row">${isOld ? '<span class="badge status-stale">正在预览历史版本</span>' : '<span class="badge status-done">当前版本</span>'}</div>
        </div>
        <div class="final-sub">版本 ${esc(show.id)} · ${fmtTime(show.createdAt)}</div>
        <div class="meta-grid">
          <div class="meta-item"><div class="meta-k">时长</div><div class="meta-v">${fmtDur(show.duration)}</div></div>
          <div class="meta-item"><div class="meta-k">大小</div><div class="meta-v">${fmtSize(show.sizeBytes)}</div></div>
          <div class="meta-item"><div class="meta-k">分辨率 / 帧率</div><div class="meta-v">${esc((d.params.meta && d.params.meta.resolution) || '1920×1080')} / ${esc((d.params.meta && d.params.meta.fps) || 30)}fps</div></div>
          <div class="meta-item"><div class="meta-k">历史版本</div><div class="meta-v">${versions.length} 个</div></div>
        </div>
        ${show.summary && show.summary.length ? `<div><div class="meta-k">本版改动摘要</div><ul class="summary-list">${show.summary.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>` : ''}
        ${isOld ? `<div class="preview-note"><span>正在预览历史版本 ${esc(show.id)}，当前版本是 ${esc(latest.id)}</span><span class="btn-row"><button class="btn btn-sm" data-action="preview-latest">回到当前版本</button><button class="btn btn-sm btn-primary" data-action="restore-version" data-id="${esc(show.id)}">设为当前版本</button></span></div>` : ''}
        <div class="final-actions">
          <select class="control" id="version-select" title="切换要预览的版本">
            ${versions.map((v) => `<option value="${esc(v.id)}" ${v.id === show.id ? 'selected' : ''}>${esc(v.id)}${v.id === latest.id ? '（当前）' : ''}</option>`).join('')}
          </select>
          <a class="btn" href="${esc(show.downloadUrl)}">下载成片</a>
          <button class="btn" data-action="goto-assemble">版本管理（${versions.length}）</button>
        </div>`;
    } else {
      metaHtml = `
        <div class="final-title">尚未生成成片</div>
        <div class="final-sub">点击右上角「运行全部过期」，按「素材分段 → 配音合成 → 字幕对齐 → 单段渲染 → 拼接成片」逐阶段生成；每一步的产物都会按内容哈希缓存。</div>`;
    }
    $('#final-panel').innerHTML = `
      <div class="player-wrap" id="final-player-wrap"></div>
      <div class="final-meta">${metaHtml}</div>`;
    // 重建后确保视频元素与当前源一致
    if (show) syncFinalVideo(show.url);
  }

  // ---------- 左侧流程图 ----------
  function renderFlow() {
    const d = S.data;
    let html = '<div class="flow-title">流水线阶段</div>';
    d.stages.forEach((st, i) => {
      const { counts, dots, total } = statsFor(st.id);
      let stateText = '';
      let stateCls = 'idle';
      if (counts.running) { stateText = '运行中…'; stateCls = 'running'; }
      else if (counts.failed) { stateText = `${counts.failed} 项失败`; stateCls = 'failed'; }
      else if (counts.stale) { stateText = `${counts.stale} 项已过期${counts.done ? ` · ${counts.done} 完成` : ''}`; stateCls = 'mixed'; }
      else if (counts.not_run === total) { stateText = '未运行'; stateCls = 'idle'; }
      else if (counts.not_run) { stateText = `${counts.not_run} 项未运行`; stateCls = 'mixed'; }
      else if (counts.done === total) { stateText = st.scope === 'global' ? '已完成' : `已完成（${total}/${total}）`; stateCls = 'done'; }
      html += `
        <div class="flow-card ${S.stage === st.id ? 'active' : ''}" data-action="select-stage" data-stage="${esc(st.id)}" role="button" tabindex="0">
          <div class="flow-index">${st.index}</div>
          <div class="flow-body">
            <div class="flow-name-row"><span class="flow-name">${esc(st.name)}</span><span class="flow-scope">${st.scope === 'global' ? '全局' : '分段'}</span></div>
            <div class="flow-desc">${esc(st.description)}</div>
            <div class="flow-foot">
              <span class="flow-state-text ${stateCls}">${stateText}</span>
              <span class="flow-dots">${dots.map((x) => `<span class="dot ${x.cls}" title="${esc(x.title)}"></span>`).join('')}</span>
            </div>
          </div>
        </div>`;
      if (i < d.stages.length - 1) html += '<div class="flow-arrow"></div>';
    });
    $('#flow').innerHTML = html;
  }

  // ---------- 详情：参数表单 ----------
  function fieldHtml(f, value, disabled) {
    const dis = disabled ? 'disabled' : '';
    const key = esc(f.key);
    const help = f.help ? `<div class="field-help">${esc(f.help)}</div>` : '';
    const wide = ['textarea', 'order', 'checkbox'].includes(f.type) ? 'wide' : '';
    if (f.type === 'textarea') {
      return `<div class="field wide"><label class="field-label">${esc(f.label)}</label>
        <textarea class="inp" rows="${f.rows || 3}" data-param="${key}" ${dis}>${esc(value == null ? '' : value)}</textarea>${help}</div>`;
    }
    if (f.type === 'text') {
      return `<div class="field ${wide}"><label class="field-label">${esc(f.label)}</label>
        <input type="text" class="inp" data-param="${key}" value="${esc(value == null ? '' : value)}" ${dis}>${help}</div>`;
    }
    if (f.type === 'number') {
      return `<div class="field"><label class="field-label">${esc(f.label)}</label>
        <input type="number" class="inp" data-param="${key}" data-number="1" min="${f.min != null ? f.min : ''}" max="${f.max != null ? f.max : ''}" step="${f.step != null ? f.step : 'any'}" value="${value == null ? '' : esc(value)}" ${dis}>${help}</div>`;
    }
    if (f.type === 'select') {
      const opts = (f.options || []).map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
      return `<div class="field wide"><label class="field-label">${esc(f.label)}</label>
        <select class="inp" data-param="${key}" ${dis}>${opts}</select>${help}</div>`;
    }
    if (f.type === 'checkbox') {
      return `<div class="field wide"><label class="field-check" style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" class="chk" data-param="${key}" data-bool="1" ${value ? 'checked' : ''} ${dis}>
          <span class="field-label">${esc(f.label)}</span></label>${help}</div>`;
    }
    if (f.type === 'order') {
      const arr = Array.isArray(value) ? value.slice() : S.data.segments.map((s) => s.id);
      const rows = arr.map((seg, i) => {
        const label = (S.data.segments.find((s) => s.id === seg) || {}).label || seg;
        return `<div class="order-row" style="display:flex;align-items:center;gap:8px">
          <span class="order-idx">${i + 1}</span>
          <span class="order-name">${esc(label)}</span>
          <button type="button" class="order-btn" data-action="order-move" data-dir="up" data-idx="${i}" ${disabled || i === 0 ? 'disabled' : ''} title="上移">↑</button>
          <button type="button" class="order-btn" data-action="order-move" data-dir="down" data-idx="${i}" ${disabled || i === arr.length - 1 ? 'disabled' : ''} title="下移">↓</button>
        </div>`;
      }).join('');
      return `<div class="field wide"><label class="field-label">${esc(f.label)}</label><div class="order-list">${rows}</div>${help}</div>`;
    }
    return '';
  }

  function sectionParams(stage, seg, running) {
    let scope;
    if (stage.scope === 'global') {
      scope = (S.data.params.assemble = S.data.params.assemble || {});
    } else {
      const segP = ((S.data.params.segments || {})[seg] = (S.data.params.segments || {})[seg] || {});
      scope = (segP[stage.paramsKey] = segP[stage.paramsKey] || {});
    }
    const fields = (stage.params || []).map((f) => fieldHtml(f, getPath(scope, f.key), running)).join('');
    return `<div class="card">
      <div class="card-head"><div class="card-title">参数</div>
        <div class="card-hint">修改后自动保存；本阶段及下游立即标「已过期」，上游不受影响</div></div>
      <div class="params-grid">${fields || '<div class="empty-hint" style="grid-column:1/-1">该阶段没有可调参数</div>'}</div>
    </div>`;
  }

  // ---------- 详情：输入 / 产物 ----------
  function sectionInputs(it) {
    const inputs = (it && it.inputs) || [];
    const rows = inputs.map((x) => `
      <div class="input-row">
        <span class="input-label">${esc(x.label)}</span>
        <code class="input-path">${esc(x.path || '')}</code>
        <span class="input-chip ${x.exists ? 'ok' : 'missing'}">${x.exists ? '存在' : '缺失'}</span>
        ${x.hash ? `<span class="muted small">sha ${esc(x.hash)}</span>` : ''}
      </div>`).join('');
    return `<div class="card">
      <div class="card-head"><div class="card-title">输入</div>
        <div class="card-hint">上游产物内容哈希参与本阶段缓存键计算</div></div>
      ${rows ? `<div class="inputs-list">${rows}</div>` : '<div class="empty-hint">无文件输入：本阶段直接由参数生成产物（例如配音合成的输入是旁白文本）</div>'}
    </div>`;
  }

  function kv(k, v) {
    return `<div class="meta-item"><div class="meta-k">${esc(k)}</div><div class="meta-v">${esc(v == null || v === '' ? '-' : v)}</div></div>`;
  }

  function sectionArtifacts(stage, seg, it, running) {
    if (stage.id === 'ingest') {
      const m = (it && it.meta) || {};
      const src = ((it && it.inputs) || [])[0];
      const preview = src && src.url
        ? `<div class="artifact-main"><video class="artifact-video" controls preload="metadata" src="${esc(src.url)}"></video></div>`
        : '<div class="empty-hint" style="flex:1 1 380px">素材缺失：请检查「录屏素材路径」参数</div>';
      const info = m.duration != null
        ? `<div class="meta-grid">${kv('时长', Number(m.duration).toFixed(2) + ' s')}${kv('分辨率', `${m.width}×${m.height}`)}${kv('帧率', m.fps || '-')}${kv('文件大小', fmtSize(m.size))}${kv('含音轨', m.hasAudio ? '是' : '否')}${kv('内容哈希', (m.sha256 || '').slice(0, 16) + '…')}</div>`
        : '<div class="empty-hint">尚未运行：运行后生成 meta.json（素材指纹）</div>';
      const links = it && it.outputs && it.outputs.meta
        ? `<div class="btn-row mt8"><a class="btn btn-sm" href="${esc(it.outputs.meta.url)}" target="_blank" rel="noopener">查看 meta.json</a><a class="btn btn-sm" href="${esc(it.outputs.meta.downloadUrl)}">下载</a></div>` : '';
      return `<div class="card"><div class="card-head"><div class="card-title">产物预览</div><div class="card-hint">原始录屏（只读）；产物为素材指纹 meta.json</div></div>
        <div class="artifact-row">${preview}<div class="artifact-side">${info}${links}</div></div></div>`;
    }

    if (stage.id === 'tts') {
      const m = (it && it.meta) || {};
      const audio = it && it.outputs && it.outputs.audio;
      const wordsOut = it && it.outputs && it.outputs.words;
      const player = audio
        ? `<div class="artifact-main"><audio class="artifact-audio" controls preload="metadata" src="${esc(audio.url)}"></audio>
             <div class="btn-row mt8"><a class="btn btn-sm" href="${esc(audio.downloadUrl)}">下载 voice.mp3</a>${wordsOut ? `<a class="btn btn-sm" href="${esc(wordsOut.downloadUrl)}">下载 words.json</a>` : ''}</div></div>`
        : '<div class="empty-hint" style="flex:1 1 380px">尚未生成配音：运行后可在本页直接试听</div>';
      let voiceLabel = m.voice || '-';
      const voiceField = (stage.params || []).find((f) => f.key === 'voice');
      if (voiceField && m.voice) {
        const opt = (voiceField.options || []).find((o) => o.value === m.voice);
        if (opt) voiceLabel = opt.label;
      }
      const stats = m.duration != null
        ? `<div class="meta-grid">${kv('配音时长', Number(m.duration).toFixed(2) + ' s')}${kv('合成耗时', (m.elapsedSec != null ? m.elapsedSec : '-') + ' s')}${kv('字数', m.characters)}${kv('段落 / 词边界', `${m.paragraphs} / ${m.wordCount}`)}${kv('音色', voiceLabel)}${kv('语速', m.rate)}</div>`
        : '<div class="empty-hint">尚未运行：运行后显示音频时长、生成耗时与词级时间戳数量</div>';
      return `<div class="card"><div class="card-head"><div class="card-title">产物预览</div><div class="card-hint">配音音频可单独试听；words.json 是字幕对齐的输入</div></div>
        <div class="artifact-row">${player}<div class="artifact-side">${stats}</div></div></div>`;
    }

    if (stage.id === 'subtitle') {
      return `<div class="card">
        <div class="card-head"><div class="card-title">字幕条列表（可编辑）</div>
          <div class="card-hint">修改文本或时间并保存后自动标记「人工锁定」，上游重跑不会覆盖；未锁定的字幕在重新对齐时按配音重算</div></div>
        <div id="sub-editor"><div class="empty-hint">正在加载字幕…</div></div>
      </div>`;
    }

    if (stage.id === 'render_clip') {
      const m = (it && it.meta) || {};
      const v = it && it.outputs && it.outputs.video;
      const player = v
        ? `<div class="artifact-main"><video class="artifact-video" controls preload="metadata" src="${esc(v.url)}"></video>
             <div class="btn-row mt8"><a class="btn btn-sm" href="${esc(v.downloadUrl)}">下载 clip.mp4</a>${it.outputs.ass ? `<a class="btn btn-sm" href="${esc(it.outputs.ass.downloadUrl)}">下载 subs.ass</a>` : ''}</div></div>`
        : '<div class="empty-hint" style="flex:1 1 380px">尚未生成单段成片：运行后可直接预览</div>';
      const stats = m.clipDuration != null
        ? `<div class="meta-grid">
            ${kv('素材时长', Number(m.sourceDuration).toFixed(2) + ' s')}
            ${kv('裁剪区间', `${m.trimStart}s – ${m.trimEnd}s`)}
            ${kv('设定 / 实际倍率', `${m.speed}× / ${m.factorUsed}×`)}
            ${kv('目标 / 实际时长', `${m.targetDuration}s / ${m.clipDuration}s`)}
            ${kv('时长策略', m.policyLabel || m.policyUsed)}
            ${kv('定格补尾', `${m.tpadSeconds}s`)}
            ${kv('配音延后 / 时长', `${m.voiceDelay}s / ${m.voiceDuration}s`)}
            ${kv('字幕', `${m.subtitleCount} 条 · ${m.fontSize}px`)}
            ${kv('分辨率', `${m.outputWidth}×${m.outputHeight}`)}
          </div>
          ${m.warnings && m.warnings.length ? `<div class="mt8"><div class="meta-k">警告</div><ul class="summary-list">${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}`
        : '<div class="empty-hint">尚未运行：运行后显示时长、倍率、策略与警告</div>';
      return `<div class="card"><div class="card-head"><div class="card-title">产物预览</div><div class="card-hint">带字幕与配音的单段成片（1920×1080 / 30fps）</div></div>
        <div class="artifact-row">${player}<div class="artifact-side">${stats}</div></div></div>`;
    }

    if (stage.id === 'assemble') {
      const versions = S.data.versions || [];
      const latest = S.data.latest;
      const rows = versions.map((v) => {
        const cur = v.id === latest;
        return `<tr class="${cur ? 'current-row' : ''}">
          <td><div class="ver-id">${esc(v.id)} ${cur ? '<span class="badge status-done">当前</span>' : ''}</div><div class="muted small">${fmtTime(v.createdAt)}</div></td>
          <td>${v.duration != null ? Number(v.duration).toFixed(2) + ' s' : '-'}<br><span class="muted small">${fmtSize(v.sizeBytes)}</span></td>
          <td><ul class="ver-sum">${(v.summary || []).map((s) => `<li>${esc(s)}</li>`).join('') || '<li class="muted">—</li>'}</ul></td>
          <td><div class="btn-row">
            <button class="btn btn-sm" data-action="preview-version" data-id="${esc(v.id)}">预览</button>
            <a class="btn btn-sm" href="${esc(v.downloadUrl)}">下载</a>
            ${cur ? '' : `<button class="btn btn-sm" data-action="restore-version" data-id="${esc(v.id)}" ${running ? 'disabled' : ''}>设为当前</button>`}
          </div></td>
        </tr>`;
      }).join('');
      return `<div class="card"><div class="card-head"><div class="card-title">成片版本</div><div class="card-hint">每次参数或上游变化导出新版本；旧版保留可回放，设为当前即可回滚</div></div>
        ${versions.length ? `<div class="table-scroll"><table class="ver-table"><thead><tr><th>版本</th><th>时长 / 大小</th><th>改动摘要</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`
          : '<div class="empty-hint">暂无版本：运行「拼接成片」后生成第一个版本</div>'}
      </div>`;
    }
    return '';
  }

  // ---------- 详情：字幕编辑 ----------
  async function loadSubtitles(seg) {
    try {
      const sub = await apiGet('/api/subtitles?segment=' + encodeURIComponent(seg));
      S.subtitles = sub;
      S.subSeg = seg;
      S.subDirty = false;
    } catch (e) {
      S.subtitles = null;
      S.subSeg = seg;
    }
  }
  function renderSubtitleEditor() {
    const box = $('#sub-editor');
    if (!box) return;
    const seg = S.seg;
    const running = isJobRunning();
    const it = S.data.statuses[itemId('subtitle', seg)];
    const sub = S.subtitles;
    if (!sub || S.subSeg !== seg) {
      box.innerHTML = '<div class="empty-hint">正在加载字幕…</div>';
      return;
    }
    if (!sub.exists || !sub.cues || !sub.cues.length) {
      box.innerHTML = `<div class="empty-hint">尚未生成字幕：请先运行「配音合成」与「字幕对齐」<br><br>
        <button class="btn btn-sm" data-action="run-stage" data-stage="subtitle" data-seg="${esc(seg)}" ${running ? 'disabled' : ''}>只重跑这一步</button></div>`;
      return;
    }
    const rows = sub.cues.map((c, i) => `
      <tr class="${c.locked ? 'cue-locked-row' : ''}" data-cue="${i}">
        <td class="cue-idx">${i + 1}</td>
        <td class="cue-time"><input class="inp cue-start" type="number" step="0.01" min="0" value="${Number(c.start).toFixed(2)}" ${running ? 'disabled' : ''}></td>
        <td class="cue-time"><input class="inp cue-end" type="number" step="0.01" min="0" value="${Number(c.end).toFixed(2)}" ${running ? 'disabled' : ''}></td>
        <td class="cue-text"><input class="inp cue-text-input" type="text" value="${esc(c.text)}" ${running ? 'disabled' : ''}></td>
        <td class="cue-lock"><label><input type="checkbox" class="chk cue-lock-input" ${c.locked ? 'checked' : ''} ${running ? 'disabled' : ''}>锁定</label></td>
      </tr>`).join('');
    const locked = sub.cues.filter((c) => c.locked).length;
    const hasSrt = it && it.outputs && it.outputs.srt;
    box.innerHTML = `
      <div class="sub-meta">
        <span>共 <b>${sub.cues.length}</b> 条</span>
        <span>人工锁定 <b>${locked}</b> 条</span>
        <span>对齐方式 <b>${esc(sub.alignment || '-')}</b></span>
        ${sub.duration ? `<span>配音时长 <b>${Number(sub.duration).toFixed(2)}s</b></span>` : ''}
      </div>
      <div class="table-scroll">
        <table class="sub-table">
          <thead><tr><th>#</th><th>开始 (s)</th><th>结束 (s)</th><th>字幕文本</th><th>人工锁定</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div class="btn-row mt8">
        <button class="btn btn-primary btn-sm" data-action="save-subtitles" ${running ? 'disabled' : ''}>保存字幕修改</button>
        <button class="btn btn-sm" data-action="realign-subtitles" data-seg="${esc(seg)}" ${running ? 'disabled' : ''}
          title="按配音词级时间戳重新生成未锁定的字幕条；已锁定的保留">按配音重新对齐（保留锁定）</button>
        ${hasSrt ? `<a class="btn btn-sm" href="${esc(hasSrt.downloadUrl)}">下载 SRT</a><a class="btn btn-sm" href="${esc(hasSrt.url)}" target="_blank" rel="noopener">查看 SRT</a>` : ''}
        <span class="lock-hint">修改任意字段并保存后，该条自动锁定</span>
      </div>`;
  }
  async function saveSubtitles() {
    const rows = $$('#sub-editor tr[data-cue]');
    if (!rows.length) return;
    const cues = rows.map((tr) => ({
      start: Number(tr.querySelector('.cue-start').value),
      end: Number(tr.querySelector('.cue-end').value),
      text: tr.querySelector('.cue-text-input').value,
      locked: tr.querySelector('.cue-lock-input').checked,
    }));
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (!c.text.trim()) return toast(`第 ${i + 1} 条字幕文本不能为空`, true);
      if (!(c.start >= 0) || !(c.end > c.start)) return toast(`第 ${i + 1} 条字幕时间不合法：起点须小于终点且不小于 0`, true);
    }
    try {
      S.saving = true;
      const r = await apiPut('/api/subtitles', { segment: S.seg, cues });
      S.subtitles = r.doc;
      S.subSeg = S.seg;
      S.subDirty = false;
      toast('字幕已保存：已改动的字幕条自动锁定；单段渲染与拼接已标记过期');
      await refreshState();
    } catch (e) {
      toast('保存字幕失败：' + e.message, true);
    } finally {
      S.saving = false;
    }
  }

  // ---------- 详情整体 ----------
  function renderDetail() {
    const d = S.data;
    const stage = currentStage();
    if (!stage) return;
    const seg = stage.scope === 'global' ? 'global' : S.seg;
    const it = d.statuses[itemId(stage.id, seg)];
    const running = isJobRunning();
    const jobCur = running && d.job && d.job.current === itemId(stage.id, seg);
    const status = jobCur ? 'running' : ((it && it.status) || 'not_run');

    const badges = [];
    badges.push(`<span class="badge status-${status}">${status === 'running' ? '<span class="spinner"></span>' : ''}${STATUS_LABEL[status] || status}</span>`);
    if (it && it.status === 'done' && it.cacheHit) badges.push('<span class="badge soft-teal">缓存命中</span>');
    if (it && it.outputsStale) badges.push('<span class="badge status-stale">产物为上次结果</span>');
    if (it && it.keyShort) badges.push(`<span class="badge soft-gray" title="缓存键（阶段实现 + 参数 + 上游 + 环境指纹）">key ${esc(it.keyShort)}</span>`);

    let chips = '';
    if (stage.scope === 'segment') {
      chips = `<div class="seg-chips">${d.segments.map((s) => {
        const x = d.statuses[itemId(stage.id, s.id)];
        return `<span class="chip ${S.seg === s.id ? 'active' : ''}" data-action="select-seg" data-seg="${esc(s.id)}">
          <span class="chip-dot ${x ? x.status : ''}"></span>${esc(s.label)}</span>`;
      }).join('')}</div>`;
    }

    let actions = '';
    if (stage.scope === 'global') {
      actions = `<button class="btn btn-primary" data-action="run-stage" data-stage="${esc(stage.id)}" data-seg="global" ${running ? 'disabled' : ''}>重新拼接导出</button>
        <span class="action-tip">参数或上游有变化时生成新版本；完全没变则直接复用已有版本（缓存命中）</span>`;
    } else {
      actions = `<button class="btn btn-primary" data-action="run-stage" data-stage="${esc(stage.id)}" data-seg="${esc(seg)}" ${running ? 'disabled' : ''}>只重跑这一步</button>
        <button class="btn" data-action="run-downstream" data-stage="${esc(stage.id)}" data-seg="${esc(seg)}" ${running ? 'disabled' : ''}>从这一步往后重跑</button>
        <span class="action-tip">只跑本步不动下游；往后重跑只执行已过期的下游阶段</span>`;
    }

    const errBanner = it && status === 'failed'
      ? `<div class="error-banner mt12"><div class="eb-title">运行失败（旧产物未被覆盖，仍可回看）</div><pre>${esc(it.error || '未知错误')}</pre></div>`
      : '';

    const metaLine = `<div class="detail-meta-row">
        <span>引擎：<b>${esc(stage.engine || '-')}</b></span>
        ${it && it.updatedAt ? `<span>上次更新：<b>${fmtTime(it.updatedAt)}</b></span>` : ''}
        ${it && it.elapsed != null && it.updatedAt ? `<span>耗时：<b>${Number(it.elapsed).toFixed(2)}s</b></span>` : ''}
        ${it && it.reason ? `<span>说明：<b>${esc(it.reason)}</b></span>` : ''}
      </div>`;

    $('#detail').innerHTML = `
      <div class="detail-header">
        <div class="detail-title-row"><div class="detail-title">${stage.index}. ${esc(stage.name)}</div>${badges.join('')}</div>
        <div class="detail-desc">${esc(stage.description)}</div>
        ${metaLine}
        ${chips}
        <div class="action-bar">${actions}</div>
        ${errBanner}
      </div>
      ${sectionInputs(it)}
      ${sectionParams(stage, seg, running)}
      ${sectionArtifacts(stage, seg, it, running)}
      <div class="card">
        <div class="card-head"><div class="card-title">运行日志</div>
          <div class="log-tools">${jobCur ? '<span class="spinner"></span><span>正在实时记录…</span>' : '<span>该阶段最近一次运行的日志（实时刷新）</span>'}</div></div>
        <pre class="log-pre" id="item-log">${esc(S.logText || '（暂无日志：该阶段还没有运行过）')}</pre>
      </div>`;

    if (stage.id === 'subtitle') {
      if (S.subSeg === seg && S.subtitles) {
        renderSubtitleEditor();
      } else {
        loadSubtitles(seg).then(() => {
          if (S.stage === 'subtitle' && S.seg === seg) renderSubtitleEditor();
        });
      }
    }
    const pre = $('#item-log');
    if (pre) pre.scrollTop = pre.scrollHeight;
  }

  function renderFooter() {
    const env = S.data.env || {};
    $('#footer').innerHTML = `Reelcache · 本机审阅台（仅 127.0.0.1） · 内容寻址缓存 + 原子落盘 ·
      环境：ffmpeg ${esc(env.ffmpeg || '-')} ／ Python ${esc(env.python || '-')} ／ edge-tts ${esc(env.edgeTts || '-')}
      <br>示例工程：工程目录即声明式配置（params.json / manifest.json / subtitles/），可直接用 Git 管理；页面只是审阅台。`;
  }

  function renderAll() {
    renderTopbar();
    renderFinal();
    renderFlow();
    renderDetail();
    renderFooter();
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
    const sub = (S.stage === 'subtitle' && S.subtitles && S.subSeg === S.seg) ? S.subtitles.cues : null;
    return JSON.stringify({
      st,
      job: d.job ? [d.job.id, d.job.status, d.job.current, d.job.itemsDone, d.job.itemsTotal, d.job.error] : null,
      latest: d.latest,
      vers: (d.versions || []).map((v) => v.id),
      params: d.params,
      sub,
      preview: S.previewVersion,
      stage: S.stage,
      seg: S.seg,
    });
  }

  async function refreshState() {
    const d = await apiGet('/api/state');
    S.data = d;
    // 字幕阶段的字幕文件可能被重跑更新：未在编辑时拉取最新
    if (S.stage === 'subtitle' && S.seg && !isEditing() && !S.subDirty) {
      await loadSubtitles(S.seg);
    }
    S.lastSig = computeSig(d);
    renderAll();
    await loadItemLog();
  }

  async function loadItemLog() {
    const stage = currentStage();
    if (!stage) return;
    const seg = stage.scope === 'global' ? 'global' : S.seg;
    if (!seg) return;
    try {
      const r = await apiGet('/api/itemlog?stage=' + encodeURIComponent(stage.id) + '&segment=' + encodeURIComponent(seg));
      const txt = r.log || '';
      if (txt !== S.logText) {
        S.logText = txt;
        const pre = $('#item-log');
        if (pre) {
          const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 80;
          pre.textContent = txt || '（暂无日志：该阶段还没有运行过）';
          if (nearBottom || isJobRunning()) pre.scrollTop = pre.scrollHeight;
        }
      }
    } catch (e) { /* 忽略瞬态错误 */ }
  }

  async function tick() {
    if (S.busy || !S.data || S.saving) return;
    const running = isJobRunning();
    if (!running && isEditing()) return;
    S.busy = true;
    try {
      const d = await apiGet('/api/state');
      // 字幕文件在空闲时同步（未编辑、未保存脏数据）
      if (!running && S.stage === 'subtitle' && S.seg && !S.subDirty && !isEditing()) {
        try {
          const sub = await apiGet('/api/subtitles?segment=' + encodeURIComponent(S.seg));
          S.subtitles = sub;
          S.subSeg = S.seg;
        } catch (e) { /* ignore */ }
      }
      const sig = computeSig(d);
      const changed = sig !== S.lastSig;
      S.data = d;
      const job = d.job || {};
      const cur = job.status || 'idle';
      const wasRunning = S.lastJobStatus === 'starting' || S.lastJobStatus === 'running';
      if (wasRunning && cur === 'done') {
        toast(`任务完成（${job.itemsDone || 0} 项）：${job.action === 'all' ? '已重跑全部过期阶段' : '执行完毕'}`);
      } else if (wasRunning && cur === 'failed') {
        toast('任务失败：' + (job.error || '未知错误'), true);
      }
      S.lastJobStatus = cur;
      if (changed) { renderAll(); }
      await loadItemLog();
    } catch (e) { /* 忽略瞬态错误，下个周期再试 */ }
    finally { S.busy = false; }
  }

  // ---------- 操作 ----------
  async function runAction(payload) {
    try {
      await apiPost('/api/run', payload);
      S.lastJobStatus = 'starting';
      await refreshState();
    } catch (e) {
      toast(e.message, true);
    }
  }

  async function restoreVersion(id) {
    try {
      await apiPost('/api/versions/restore', { id });
      if (S.previewVersion === id) S.previewVersion = null;
      toast(`已把 ${id} 设为当前版本`);
      await refreshState();
    } catch (e) {
      toast('切换版本失败：' + e.message, true);
    }
  }

  function selectStage(id) {
    S.stage = id;
    S.subDirty = false;
    S.logText = '';
    const st = currentStage();
    if (st && st.scope === 'segment' && !S.data.segments.find((s) => s.id === S.seg)) {
      S.seg = S.data.segments[0] && S.data.segments[0].id;
    }
    renderFlow();
    renderDetail();
    S.lastSig = computeSig(S.data);
    loadItemLog();
  }
  function selectSeg(seg) {
    S.seg = seg;
    S.subtitles = null;
    S.subSeg = null;
    S.subDirty = false;
    S.logText = '';
    renderFlow();
    renderDetail();
    S.lastSig = computeSig(S.data);
    loadItemLog();
  }

  async function onParamChange(el) {
    const stage = currentStage();
    if (!stage) return;
    const key = el.getAttribute('data-param');
    let target;
    if (stage.scope === 'global') {
      target = (S.data.params.assemble = S.data.params.assemble || {});
    } else {
      const segP = ((S.data.params.segments || {})[S.seg] = (S.data.params.segments || {})[S.seg] || {});
      target = (segP[stage.paramsKey] = segP[stage.paramsKey] || {});
    }
    let val;
    if (el.getAttribute('data-bool')) {
      val = el.checked;
    } else if (el.getAttribute('data-number')) {
      if (el.value === '' || isNaN(Number(el.value))) {
        toast('请输入合法数字', true);
        await refreshState();
        return;
      }
      val = Number(el.value);
    } else {
      val = el.value;
    }
    setPath(target, key, val);
    await persistParams();
  }

  async function persistParams() {
    if (S.saving) return;
    S.saving = true;
    try {
      await apiPost('/api/params', { params: S.data.params });
      toast('参数已保存：本阶段及下游已标记过期');
      await refreshState();
    } catch (e) {
      toast('保存参数失败：' + e.message, true);
      await refreshState();
    } finally {
      S.saving = false;
    }
  }

  async function moveOrder(idx, dir) {
    const asm = (S.data.params.assemble = S.data.params.assemble || {});
    const arr = Array.isArray(asm.segment_order) ? asm.segment_order.slice() : S.data.segments.map((s) => s.id);
    const j = dir === 'up' ? idx - 1 : idx + 1;
    if (j < 0 || j >= arr.length) return;
    const tmp = arr[idx]; arr[idx] = arr[j]; arr[j] = tmp;
    asm.segment_order = arr;
    await persistParams();
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    document.addEventListener('click', async (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      const action = el.getAttribute('data-action');
      try {
        if (action === 'select-stage') selectStage(el.getAttribute('data-stage'));
        else if (action === 'select-seg') selectSeg(el.getAttribute('data-seg'));
        else if (action === 'run-all') await runAction({ action: 'all' });
        else if (action === 'run-stage') await runAction({ action: 'stage', stage: el.dataset.stage, segment: el.dataset.seg });
        else if (action === 'run-downstream') await runAction({ action: 'downstream', stage: el.dataset.stage, segment: el.dataset.seg });
        else if (action === 'realign-subtitles') await runAction({ action: 'stage', stage: 'subtitle', segment: el.dataset.seg, force: true });
        else if (action === 'preview-version') { S.previewVersion = el.dataset.id; renderFinal(); }
        else if (action === 'preview-latest') { S.previewVersion = null; renderFinal(); }
        else if (action === 'goto-assemble') selectStage('assemble');
        else if (action === 'restore-version') await restoreVersion(el.dataset.id);
        else if (action === 'save-subtitles') await saveSubtitles();
        else if (action === 'order-move') await moveOrder(Number(el.dataset.idx), el.dataset.dir);
      } catch (err) {
        toast(String(err && err.message || err), true);
      }
    });

    document.addEventListener('change', async (e) => {
      const el = e.target;
      if (el.matches && el.matches('[data-param]')) {
        await onParamChange(el);
        return;
      }
      if (el.id === 'version-select') {
        S.previewVersion = el.value === S.data.latest ? null : el.value;
        renderFinal();
        return;
      }
      if (el.closest && el.closest('#sub-editor')) S.subDirty = true;
    });

    document.addEventListener('input', (e) => {
      if (e.target.closest && e.target.closest('#sub-editor')) S.subDirty = true;
    });

    document.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('.flow-card[data-action]')) {
        e.preventDefault();
        selectStage(e.target.getAttribute('data-stage'));
      }
    });
  }

  // ---------- 启动 ----------
  async function init() {
    bindEvents();
    try {
      const d = await apiGet('/api/state');
      S.data = d;
      S.seg = d.segments && d.segments[0] ? d.segments[0].id : null;
      // 默认定位到第一个有过期/失败的阶段，否则 ingest
      let pick = null;
      for (const st of d.stages) {
        const segs = st.scope === 'global' ? ['global'] : d.segments.map((s) => s.id);
        if (segs.some((sg) => { const x = d.statuses[itemId(st.id, sg)]; return x && ['stale', 'failed', 'not_run'].includes(x.status); })) { pick = st.id; break; }
      }
      S.stage = pick || (d.stages[0] && d.stages[0].id);
      S.lastJobStatus = d.job ? d.job.status : 'idle';
      S.lastSig = computeSig(d);
      renderAll();
      await loadItemLog();
      setInterval(tick, 1200);
    } catch (e) {
      document.getElementById('app').innerHTML = `<div class="error-banner" style="margin:30px">加载审阅台失败：${esc(e.message)}</div>`;
    }
  }

  init();
})();
