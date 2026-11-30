// Archive · public/player.js · added in M6
(function () {
  'use strict';

  const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const SAVE_MS = 5000;
  const SEEN_AT = 0.9;
  const ERROR_TEXT = {
    1: 'Playback was aborted.',
    2: 'The file could not be read.',
    3: 'The browser cannot decode this file.',
    4: 'This file format is not supported.',
  };

  let root = null;
  let stage = null;
  let video = null;
  let msg = null;
  let msgText = null;
  let msgActions = null;
  let titleEl = null;
  let queueEl = null;
  let detailsEl = null;
  let detailsBody = null;
  let playBtn = null;
  let muteBtn = null;
  let seekEl = null;
  let timeEl = null;
  let speedBtn = null;
  let pipBtn = null;
  let fullBtn = null;
  let prevBtn = null;
  let nextBtn = null;
  let upNextBtn = null;
  let upNextImage = null;
  let upNextName = null;
  let upNextEnd = null;
  let revealBtn = null;
  let vlcBtn = null;
  let volEl = null;
  let autoEl = null;
  let noteEl = null;

  let queue = [];
  let index = -1;
  let current = null;
  let copy = '';
  let item = null;
  let stateItems = Object.create(null);
  let prefs = {};
  let duration = 0;
  let baseOffset = 0;
  let isRemux = false;
  let remuxForced = false;
  let positionReady = false;
  let pendingStart = 0;
  let requestedStart = 0;
  let lastVolume = 1;
  let noteTimer = null;
  let dragging = false;
  let saveTimer = null;
  let lastFocus = null;
  let lastFocusId = null;
  let libraryScroll = 0;

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(text, label) {
    const btn = el('button', 'btn btn-small', text);
    btn.type = 'button';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    return btn;
  }

  function extOf(video) {
    const paths = Array.isArray(video.paths) ? video.paths : [];
    const ext = (copy && paths.find((entry) => entry.rel === copy)?.ext) ||
      video._ext || (paths[0] && paths[0].ext) || '';
    if (ext) return String(ext).toLowerCase();
    const m = /\.([a-z0-9]+)$/i.exec(String(video.name || ''));
    return m ? m[1].toLowerCase() : '';
  }

  function clamp01(value) {
    return Math.max(0, Math.min(1, Number(value) || 0));
  }

  function setNote(text, ttl) {
    if (noteTimer) {
      clearTimeout(noteTimer);
      noteTimer = null;
    }
    noteEl.textContent = text;
    noteEl.title = text || '';
    if (ttl) {
      noteTimer = setTimeout(() => {
        noteTimer = null;
        if (noteEl.textContent === text) noteEl.textContent = '';
      }, ttl);
    }
  }

  function fmtTime(sec) {
    const total = Math.max(0, Number(sec) || 0);
    const s = Math.floor(total % 60);
    const m = Math.floor((total / 60) % 60);
    const h = Math.floor(total / 3600);
    const pad = (n) => String(n).padStart(2, '0');
    return h ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s);
  }

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
    if (n >= 1024 * 1024) return Math.round(n / (1024 * 1024)) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function fmtDate(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '—';
    return new Date(n).toLocaleDateString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' });
  }

  function build() {
    if (root) return;
    root = el('div', 'player');
    root.id = 'player';
    root.hidden = true;
    root.tabIndex = -1;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-labelledby', 'playerTitle');

    const top = el('div', 'player-top');
    titleEl = el('div', 'player-title', '');
    titleEl.id = 'playerTitle';
    queueEl = el('div', 'player-queue', '');
    prevBtn = button('', 'Previous video');
    nextBtn = button('', 'Next video');
    prevBtn.innerHTML = '<svg class="icon" aria-hidden="true"><use href="/icons.svg#previous"/></svg>';
    nextBtn.innerHTML = '<svg class="icon" aria-hidden="true"><use href="/icons.svg#next"/></svg>';
    autoEl = document.createElement('input');
    autoEl.type = 'checkbox';
    autoEl.id = 'playerAutoplay';
    autoEl.checked = prefs.autoplayNext !== false;
    const autoLabel = el('label', 'player-auto');
    autoLabel.append(autoEl, document.createTextNode(' Autoplay'));
    revealBtn = button('Reveal', 'Show the file in Explorer');
    vlcBtn = button('VLC', 'Open this file in VLC');
    const closeBtn = button('Back to library', 'Back to library');
    closeBtn.insertAdjacentHTML('afterbegin', '<svg class="icon" aria-hidden="true"><use href="/icons.svg#back"/></svg>');
    closeBtn.addEventListener('click', close);
    const actions = el('div', 'player-actions');
    actions.append(prevBtn, nextBtn, autoLabel);
    top.append(closeBtn, titleEl, queueEl, actions);

    stage = el('div', 'player-stage');
    video = document.createElement('video');
    video.className = 'player-video';
    video.playsInline = true;
    video.preload = 'metadata';
    msg = el('div', 'player-msg');
    msg.hidden = true;
    msgText = el('p', '');
    msgActions = el('div', 'player-msg-actions');
    msg.append(msgText, msgActions);
    stage.append(video, msg);

    const controls = el('div', 'player-controls');
    playBtn = button('▶', 'Play or pause');
    seekEl = document.createElement('input');
    seekEl.type = 'range';
    seekEl.className = 'player-seek';
    seekEl.min = '0';
    seekEl.max = '1000';
    seekEl.step = '1';
    seekEl.value = '0';
    seekEl.setAttribute('aria-label', 'Seek');
    timeEl = el('span', 'player-time', '0:00');
    muteBtn = button('🔊', 'Mute');
    volEl = document.createElement('input');
    volEl.type = 'range';
    volEl.className = 'player-vol';
    volEl.min = '0';
    volEl.max = '100';
    volEl.step = '1';
    volEl.value = '100';
    volEl.setAttribute('aria-label', 'Volume');
    speedBtn = document.createElement('select');
    speedBtn.className = 'select player-speed';
    speedBtn.title = 'Playback speed';
    speedBtn.setAttribute('aria-label', 'Playback speed');
    for (const rate of RATES) {
      const opt = document.createElement('option');
      opt.value = String(rate);
      opt.textContent = rate + '×';
      speedBtn.append(opt);
    }
    speedBtn.value = '1';
    pipBtn = button('PiP', 'Picture in picture');
    fullBtn = button('⛶', 'Fullscreen');
    controls.append(playBtn, seekEl, timeEl, muteBtn, volEl, speedBtn, pipBtn, fullBtn);

    detailsEl = document.createElement('details');
    detailsEl.className = 'player-details';
    const summary = document.createElement('summary');
    summary.append(document.createTextNode('File details'));
    noteEl = el('span', 'player-note', '');
    summary.append(noteEl);
    detailsBody = el('div', 'player-details-body');
    const fileActions = el('div', 'player-file-actions');
    fileActions.append(revealBtn, vlcBtn);
    detailsEl.append(summary, detailsBody, fileActions);

    const upNext = el('aside', 'player-next');
    upNextBtn = button('', 'Play next video');
    upNextImage = el('img', '');
    upNextImage.alt = '';
    upNextImage.addEventListener('error', () => { upNextImage.hidden = true; });
    upNextName = el('span', '');
    upNextEnd = el('p', 'muted', 'No more videos in this view.');
    upNextBtn.append(upNextImage, upNextName);
    upNextBtn.addEventListener('click', () => step(1));
    upNext.append(el('h2', '', 'Up next'), upNextBtn, upNextEnd);
    root.append(top, stage, controls, detailsEl, upNext);
    document.body.append(root);

    wire();
  }

  function wire() {
    playBtn.addEventListener('click', togglePlay);
    muteBtn.addEventListener('click', toggleMute);
    volEl.addEventListener('input', () => {
      const value = clamp01(Number(volEl.value) / 100);
      video.volume = value;
      video.muted = value === 0;
      if (value > 0) lastVolume = value;
      syncVolume();
    });
    video.addEventListener('volumechange', syncVolume);
    speedBtn.addEventListener('change', () => applyRate(Number(speedBtn.value)));
    pipBtn.addEventListener('click', togglePip);
    fullBtn.addEventListener('click', toggleFullscreen);
    prevBtn.addEventListener('click', () => step(-1));
    nextBtn.addEventListener('click', () => step(1));
    revealBtn.addEventListener('click', () => {
      if (current) post('/api/reveal/' + current.id);
    });
    vlcBtn.addEventListener('click', () => {
      if (current) post('/api/vlc/' + current.id);
    });
    autoEl.addEventListener('change', () => {
      prefs.autoplayNext = autoEl.checked;
      fetch('/api/state', {
        method: 'PATCH',
        headers: { 'X-Archive': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefs: { autoplayNext: autoEl.checked } }),
      }).catch(() => { /* keep the local choice */ });
    });

    seekEl.addEventListener('pointerdown', () => { dragging = true; });
    seekEl.addEventListener('input', () => {
      dragging = true;
      if (duration) timeEl.textContent = fmtTime((seekEl.value / 1000) * duration) + ' / ' + fmtTime(duration);
    });
    seekEl.addEventListener('change', () => {
      const target = (Number(seekEl.value) / 1000) * duration;
      dragging = false;
      seekTo(target);
    });

    video.addEventListener('loadedmetadata', () => {
      if (!isRemux && pendingStart > 0) {
        try { video.currentTime = pendingStart; } catch (_) { /* ignore */ }
      }
      pendingStart = 0;
      if (!isRemux && Number.isFinite(video.duration) && video.duration > 0) duration = video.duration;
      updateTime();
    });
    video.addEventListener('durationchange', () => {
      if (!isRemux && Number.isFinite(video.duration) && video.duration > 0) duration = video.duration;
    });
    video.addEventListener('timeupdate', updateTime);
    video.addEventListener('play', () => {
      if (video.paused) return;
      if (document.body.classList.contains('privacy-on')) {
        video.pause();
        return;
      }
      playBtn.textContent = '⏸';
      setMediaState('playing');
      startSaveTimer();
    });
    video.addEventListener('pause', () => {
      if (!video.paused) return; // stale pause queued by a source swap
      playBtn.textContent = '▶';
      setMediaState('paused');
      stopSaveTimer();
      savePos();
    });
    video.addEventListener('waiting', () => { setNote('Buffering…'); });
    video.addEventListener('playing', () => { setNote(''); });
    const readyToSave = () => {
      if (video.readyState >= video.HAVE_CURRENT_DATA) positionReady = true;
      setNote('');
    };
    video.addEventListener('loadeddata', readyToSave);
    video.addEventListener('canplay', readyToSave);
    video.addEventListener('error', () => {
      if (!current || root.hidden) return;
      const retryAt = positionReady ? absPos() : requestedStart;
      positionReady = false;
      showError(retryAt);
    });
    video.addEventListener('ended', onEnded);
    video.addEventListener('enterpictureinpicture', () => {
      if (document.body.classList.contains('privacy-on')) {
        pauseForPrivacy();
        return;
      }
      pipBtn.textContent = 'Exit PiP';
      pipBtn.title = 'Exit picture in picture';
      pipBtn.setAttribute('aria-label', 'Exit picture in picture');
      minimizeForPip();
    });
    video.addEventListener('leavepictureinpicture', () => {
      pipBtn.textContent = 'PiP';
      pipBtn.title = 'Picture in picture';
      pipBtn.setAttribute('aria-label', 'Picture in picture');
      restoreFromPip();
    });

    syncVolume();
    document.addEventListener('keydown', onKey);
    document.getElementById('privacyCover').addEventListener('close', () => {
      if (root.getAttribute('aria-modal') === 'true' && !root.contains(document.activeElement)) root.focus();
    });
  }

  function setState(items, savedPrefs) {
    stateItems = items;
    prefs = savedPrefs;
    if (autoEl) autoEl.checked = prefs.autoplayNext !== false;
    if (current) item = stateItems[current.id] || null;
  }

  function emitState(patch) {
    window.dispatchEvent(new CustomEvent('archive:state', {
      detail: { id: current.id, patch },
    }));
  }

  function patchItem(patch) {
    if (!current) return;
    emitState(patch);
    item = stateItems[current.id] || null;
    fetch('/api/state/' + current.id, {
      method: 'PATCH',
      headers: { 'X-Archive': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).catch(() => { /* the next save retries */ });
  }

  function absPos() {
    const t = Number(video.currentTime) || 0;
    return isRemux ? baseOffset + t : t;
  }

  function resumePosition(position, duration) {
    const pos = Number(position) || 0;
    if (pos < 5) return 0;
    if (duration && pos > duration - 5) return 0;
    return pos;
  }

  function updateTime() {
    const pos = absPos();
    if (!dragging && duration) {
      seekEl.value = String(Math.round(Math.min(1, pos / duration) * 1000));
    }
    timeEl.textContent = fmtTime(pos) + ' / ' + (duration ? fmtTime(duration) : '—');
    maybeSeen();
  }

  function maybeSeen() {
    if (!current || item?.seen || !duration || duration < 1) return;
    if (absPos() / duration >= SEEN_AT) patchItem({ seen: true });
  }

  function startSaveTimer() {
    if (saveTimer) return;
    saveTimer = setInterval(() => {
      if (!video.paused && !video.ended) savePos();
    }, SAVE_MS);
  }

  function stopSaveTimer() {
    if (!saveTimer) return;
    clearInterval(saveTimer);
    saveTimer = null;
  }

  function savePos(forceZero) {
    if (!current || (!forceZero && (!positionReady || video.ended))) return;
    const pos = forceZero ? 0 : Math.max(0, absPos());
    patchItem({ pos: Math.round(pos * 1000) / 1000 });
  }

  function renderDetails() {
    detailsBody.textContent = '';
    const paths = Array.isArray(current.paths) ? current.paths : [];
    const rows = [
      ['Name', current.name || '—'],
      ['Duration', duration ? fmtTime(duration) : '—'],
      ['Size', fmtSize(current.size)],
      ['Resolution', current.width && current.height ? current.width + '×' + current.height : '—'],
      ['Codecs', [current.vcodec, current.acodec].filter(Boolean).join(' / ') || '—'],
      ['File date', fmtDate(paths[0] && paths[0].mtimeMs)],
      ['Added', fmtDate(current.addedAt)],
      ['Copies', String(paths.length)],
    ];
    const dl = el('dl', 'kv');
    for (const [key, value] of rows) {
      dl.append(el('dt', '', key), el('dd', '', String(value)));
    }
    detailsBody.append(dl);
    if (paths.length) {
      detailsBody.append(el('p', 'player-paths-label', 'Paths'));
      const list = el('ul', 'player-paths');
      for (const p of paths) list.append(el('li', '', String(p.rel || '')));
      detailsBody.append(list);
    }
  }

  function loadCurrent() {
    current = queue[index];
    if (!current) return;
    item = stateItems[current.id] || {};
    duration = Number(current.durationSec) || 0;
    titleEl.textContent = current.name || '(untitled)';
    queueEl.textContent = (index + 1) + ' / ' + queue.length;
    const focused = document.activeElement;
    const upcoming = queue[index + 1];
    if ((focused === prevBtn && index <= 0) || ((focused === nextBtn || focused === upNextBtn) && !upcoming)) {
      root.focus();
    }
    prevBtn.disabled = index <= 0;
    nextBtn.disabled = index >= queue.length - 1;
    upNextBtn.hidden = !upcoming;
    upNextEnd.hidden = !!upcoming;
    if (upcoming) {
      upNextName.textContent = upcoming.name || '(untitled)';
      upNextBtn.setAttribute('aria-label', 'Play next: ' + upNextName.textContent);
      upNextImage.hidden = !upcoming.hasThumb;
      if (upcoming.hasThumb) upNextImage.src = '/thumb/' + upcoming.id + '.jpg';
    } else {
      upNextImage.removeAttribute('src');
    }
    renderDetails();
    if ('mediaSession' in navigator && 'MediaMetadata' in window) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({ title: current.name || 'Archive', artist: 'Archive' });
      } catch (_) { /* ignore */ }
    }
    const resume = resumePosition(item.pos, duration);
    patchItem({ lastPlayed: Date.now(), plays: (Number(item.plays) || 0) + 1 });
    loadAt(resume, true, false);
  }

  function loadAt(start, autoplay, forceRemux) {
    if (!current) return;
    requestedStart = start;
    positionReady = false;
    remuxForced = !!forceRemux;
    isRemux = remuxForced || extOf(current) !== 'mp4';
    baseOffset = isRemux ? Math.max(0, Math.floor(start)) : 0;
    pendingStart = isRemux ? 0 : Math.max(0, start);
    if (isRemux && !duration) duration = Number(current.durationSec) || 0;

    if (msg.contains(document.activeElement)) root.focus();
    msg.hidden = true;
    setNote('Opening…');
    video.pause();
    video.removeAttribute('src');
    video.load();
    const query = copy ? 'copy=' + encodeURIComponent(copy) : '';
    const src = isRemux
      ? '/remux/' + current.id + '?start=' + baseOffset + (query ? '&' + query : '')
      : '/media/' + current.id + (query ? '?' + query : '');
    video.src = src;
    video.load();
    if (autoplay && !document.body.classList.contains('privacy-on')) {
      video.play().catch(() => { playBtn.textContent = '▶'; setNote('Press play to start.'); });
    }
  }

  function showError(retryAt) {
    stopSaveTimer();
    const paths = Array.isArray(current.paths) ? current.paths : [];
    const codec = [current.vcodec, current.acodec].filter(Boolean).join(' / ');
    const reason = (video.error && ERROR_TEXT[video.error.code]) || 'Playback failed.';
    msgText.textContent = reason + (codec ? ' Codec: ' + codec + '.' : '') +
      (paths.length > 1 ? ' Try another copy in VLC.' : '') +
      ' If the file moved or changed, close the player and run Rescan.';
    if (msgActions.contains(document.activeElement)) root.focus();
    msgActions.textContent = '';
    const vlc = button('Open in VLC', 'Open this file in VLC');
    vlc.addEventListener('click', () => post('/api/vlc/' + current.id));
    msgActions.append(vlc);
    if (!isRemux) {
      const retry = button('Try remux', 'Repackage the stream and try again');
      retry.addEventListener('click', () => loadAt(retryAt, true, true));
      msgActions.append(retry);
    }
    const closeBtn = button('Close', 'Close player');
    closeBtn.addEventListener('click', close);
    msgActions.append(closeBtn);
    msg.hidden = false;
    setNote('');
  }

  function onEnded() {
    savePos(true);
    if (!document.body.classList.contains('privacy-on') && autoEl.checked && index < queue.length - 1) step(1, true);
  }

  function step(delta, skipSave) {
    if (!current) return;
    if (!skipSave) savePos();
    const next = index + delta;
    if (next < 0 || next >= queue.length) return;
    index = next;
    copy = '';
    loadCurrent();
  }

  function seekTo(target) {
    if (!duration || !current) return;
    const clamped = Math.max(0, Math.min(Number(target) || 0, duration - 0.25));
    if (isRemux) {
      loadAt(clamped, true, remuxForced);
    } else {
      try { video.currentTime = clamped; } catch (_) { /* ignore */ }
      savePos();
    }
  }

  function seekBy(delta) {
    seekTo(absPos() + delta);
  }

  function jumpPct(n) {
    if (!duration) return;
    seekTo(duration * (n / 10));
  }

  function togglePlay() {
    if (video.paused || video.ended) video.play().catch(() => { /* ignore */ });
    else video.pause();
  }

  function setRate(delta) {
    let i = RATES.indexOf(Number(speedBtn.value));
    if (i < 0) i = RATES.indexOf(1);
    applyRate(RATES[Math.max(0, Math.min(RATES.length - 1, i + delta))]);
  }

  function applyRate(rate) {
    video.playbackRate = rate;
    speedBtn.value = String(rate);
  }

  function toggleMute() {
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = lastVolume || 1;
    } else {
      lastVolume = video.volume;
      video.muted = true;
    }
    syncVolume();
  }

  function syncVolume() {
    const muted = video.muted || video.volume === 0;
    muteBtn.textContent = muted ? '🔇' : '🔊';
    muteBtn.title = muted ? 'Unmute' : 'Mute';
    muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    volEl.value = String(Math.round(clamp01(video.volume) * 100));
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => { /* ignore */ });
      return;
    }
    root.requestFullscreen().catch(() => { /* ignore */ });
  }

  function togglePip() {
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(() => { /* ignore */ });
      return;
    }
    if (video.requestPictureInPicture) video.requestPictureInPicture().catch(() => { /* ignore */ });
  }

  function setPlayerModal(on) {
    document.getElementById('archiveSurface').inert = on;
    root.inert = !on;
    if (on) root.setAttribute('aria-modal', 'true');
    else root.removeAttribute('aria-modal');
    document.body.classList.toggle('player-open', on);
  }

  function restoreLibraryFocus() {
    const target = lastFocus?.isConnected && lastFocus !== document.body ? lastFocus
      : document.querySelector('#grid [data-id="' + CSS.escape(lastFocusId) + '"][tabindex]');
    (target || document.getElementById('q')).focus({ preventScroll: true });
  }

  // PiP keeps the video alive; hide the full-screen overlay so the library is usable.
  function minimizeForPip() {
    root.classList.add('pip-min');
    setPlayerModal(false);
    document.body.classList.add('player-pip');
    restoreLibraryFocus();
  }

  function restoreFromPip() {
    root.classList.remove('pip-min');
    document.body.classList.remove('player-pip');
    if (!root.hidden) {
      setPlayerModal(true);
      if (!document.body.classList.contains('privacy-on')) root.focus();
    }
  }

  function setMediaState(state) {
    if (!('mediaSession' in navigator)) return;
    try { navigator.mediaSession.playbackState = state; } catch (_) { /* ignore */ }
  }

  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safe = (action, fn) => {
      try {
        ms.setActionHandler(action, (detail) => {
          if (!document.body.classList.contains('privacy-on')) fn(detail);
        });
      } catch (_) { /* unsupported action */ }
    };
    safe('play', () => { video.play().catch(() => { /* ignore */ }); });
    safe('pause', () => video.pause());
    safe('stop', close);
    safe('seekbackward', (d) => seekBy(-(d && d.seekOffset ? d.seekOffset : 10)));
    safe('seekforward', (d) => seekBy(d && d.seekOffset ? d.seekOffset : 10));
    safe('nexttrack', () => step(1));
    safe('previoustrack', () => step(-1));
  }

  function onKey(e) {
    if (!root || root.getAttribute('aria-modal') !== 'true' || e.defaultPrevented) return;
    if (document.body.classList.contains('privacy-on')) return;
    if (!root.contains(e.target)) {
      if (e.target !== document.body || document.querySelector('dialog:modal')) return;
      root.focus();
    }
    if (e.key === 'Tab') {
      const controls = Array.from(root.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary'))
        .filter((el) => el.getClientRects().length);
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (first && (e.shiftKey ? e.target === first || document.activeElement === root : e.target === last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    const t = e.target;
    const tag = (t && t.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === ' ' && (tag === 'button' || tag === 'a')) return;
    switch (e.key) {
      case ' ':
        e.preventDefault();
        togglePlay();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        seekBy(e.shiftKey ? -30 : -5);
        break;
      case 'ArrowRight':
        e.preventDefault();
        seekBy(e.shiftKey ? 30 : 5);
        break;
      case '[':
        e.preventDefault();
        setRate(-1);
        break;
      case ']':
        e.preventDefault();
        setRate(1);
        break;
      case 'f':
      case 'F':
        e.preventDefault();
        toggleFullscreen();
        break;
      case 'm':
      case 'M':
        e.preventDefault();
        toggleMute();
        break;
      case 'p':
      case 'P':
        e.preventDefault();
        togglePip();
        break;
      default:
        if (/^[0-9]$/.test(e.key)) {
          e.preventDefault();
          jumpPct(Number(e.key));
        }
    }
  }

  async function post(path) {
    setNote('');
    if (copy) path += '?copy=' + encodeURIComponent(copy);
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'X-Archive': '1' } });
      if (res.ok) {
        setNote(path.indexOf('/vlc/') >= 0 ? 'Opening in VLC…' : 'Opening Explorer…', 3500);
        return;
      }
      const data = await res.json().catch(() => null);
      setNote((data && data.error) || 'Request failed (' + res.status + ').');
    } catch (_) {
      setNote('Request failed.');
    }
  }

  function open(id, list, opts) {
    build();
    setupMediaSession();
    pipBtn.textContent = 'PiP';
    pipBtn.title = 'Picture in picture';
    pipBtn.setAttribute('aria-label', 'Picture in picture');
    syncVolume();
    queue = Array.isArray(list) ? list.filter((v) => v && v.id).slice() : [];
    index = queue.findIndex((v) => v.id === id);
    if (index < 0) return;
    copy = typeof opts?.copy === 'string' ? opts.copy : '';
    lastFocus = document.activeElement;
    lastFocusId = id;
    libraryScroll = window.scrollY;
    root.classList.remove('pip-min');
    document.body.classList.remove('player-pip');
    root.hidden = false;
    setPlayerModal(true);
    root.focus();
    loadCurrent();
  }

  function close() {
    if (!root || root.hidden) return;
    savePos();
    stopSaveTimer();
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(() => { /* ignore */ });
    }
    positionReady = false;
    video.pause();
    video.removeAttribute('src');
    video.load();
    root.hidden = true;
    root.classList.remove('pip-min');
    document.body.classList.remove('player-pip');
    setPlayerModal(false);
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.metadata = null; } catch (_) { /* ignore */ }
      setMediaState('none');
    }
    current = null;
    copy = '';
    restoreLibraryFocus();
    window.scrollTo(0, libraryScroll);
  }

  function pauseForPrivacy() {
    if (root && !root.hidden) video.pause();
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  }

  window.ArchivePlayer = { open, close, pauseForPrivacy, resumePosition, setState };
})();
