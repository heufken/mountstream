// Archive · public/player.js · added in M6
(function () {
  'use strict';

  const P = window.ArchivePrefs;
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
  let errorAnnouncement = null;
  let msgActions = null;
  let titleEl = null;
  let queueEl = null;
  let queueToggle = null;
  let upNext = null;
  let overview = null;
  let techBody = null;
  let playbackMode = null;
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
  let downloadLink = null;
  let volEl = null;
  let autoEl = null;
  let noteEl = null;

  let queue = [];
  let index = -1;
  let current = null;
  let copy = '';
  let item = null;
  let stateItems = null;
  let vlcAvailable = false;
  let duration = 0;
  let baseOffset = 0;
  let isRemux = false;
  let remuxForced = false;
  let positionReady = false;
  let pendingStart = 0;
  let attempt = null;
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

  function icon(name) {
    return '<svg class="icon" aria-hidden="true"><use href="/icons.svg#' + name + '"/></svg>';
  }

  function iconButton(name, label) {
    const btn = button('', label);
    btn.classList.add('icon-btn');
    btn.innerHTML = icon(name);
    return btn;
  }

  function setButtonIcon(btn, name, label) {
    btn.querySelector('use').setAttribute('href', '/icons.svg#' + name);
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  function extOf(video) {
    const paths = Array.isArray(video.paths) ? video.paths : [];
    const ext = (copy && paths.find((entry) => entry.copy === copy)?.ext) ||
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
        if (noteEl.textContent === text) {
          noteEl.textContent = '';
          noteEl.title = '';
        }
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
    return Number.isFinite(n) && n > 0
      ? new Date(n).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : '';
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
    const identity = el('div', 'player-identity');
    titleEl = el('h1', 'player-title');
    titleEl.id = 'playerTitle';
    queueEl = el('div', 'player-queue');
    identity.append(titleEl, queueEl);
    prevBtn = iconButton('previous', 'Previous video');
    nextBtn = iconButton('next', 'Next video');
    queueToggle = button('Up Next', 'Up Next');
    queueToggle.classList.add('player-next-toggle');
    queueToggle.insertAdjacentHTML('afterbegin', icon('up-next'));
    queueToggle.setAttribute('aria-controls', 'playerUpNext');
    queueToggle.setAttribute('aria-expanded', 'false');
    autoEl = el('input', 'sr-only');
    autoEl.type = 'checkbox';
    autoEl.setAttribute('role', 'switch');
    autoEl.id = 'playerAutoplay';
    autoEl.checked = P.get().autoplayNext !== false;
    const autoLabel = el('label', 'player-auto');
    const autoSwitch = el('span', 'player-switch');
    autoSwitch.setAttribute('aria-hidden', 'true');
    autoLabel.append(autoEl, el('span', '', 'Autoplay next'), autoSwitch);
    revealBtn = button('Show in Explorer', 'Show the file in Explorer');
    vlcBtn = button('', '');
    syncVlc();
    const closeBtn = button('', 'Back to library');
    closeBtn.classList.add('player-back');
    closeBtn.innerHTML = icon('back');
    closeBtn.append(el('span', '', 'Back to library'));
    closeBtn.addEventListener('click', close);
    const actions = el('div', 'player-actions');
    actions.append(queueToggle, autoLabel);
    top.append(closeBtn, identity, actions);

    stage = el('div', 'player-stage');
    video = document.createElement('video');
    video.className = 'player-video';
    video.playsInline = true;
    video.preload = 'metadata';
    msg = el('div', 'player-msg');
    msg.hidden = true;
    msgText = el('p', '');
    msgText.setAttribute('aria-hidden', 'true');
    errorAnnouncement = el('p', 'sr-only');
    errorAnnouncement.setAttribute('role', 'alert');
    msgActions = el('div', 'player-msg-actions');
    msg.append(msgText, msgActions);
    stage.append(video, msg);

    const controls = el('div', 'player-controls');
    playBtn = iconButton('play', 'Play');
    playBtn.classList.add('player-play');
    seekEl = document.createElement('input');
    seekEl.type = 'range';
    seekEl.className = 'player-seek';
    seekEl.min = '0';
    seekEl.max = '1000';
    seekEl.step = '1';
    seekEl.value = '0';
    seekEl.setAttribute('aria-label', 'Seek');
    timeEl = el('span', 'player-time', '0:00');
    muteBtn = iconButton('volume', 'Mute');
    volEl = document.createElement('input');
    volEl.type = 'range';
    volEl.className = 'player-vol';
    volEl.min = '0';
    volEl.max = '100';
    volEl.step = '1';
    volEl.value = '100';
    volEl.setAttribute('aria-label', 'Volume');
    speedBtn = document.createElement('select');
    speedBtn.className = 'select select-trigger player-speed';
    speedBtn.title = 'Playback speed';
    speedBtn.setAttribute('aria-label', 'Playback speed');
    const speedTrigger = el('button', '');
    speedTrigger.type = 'button';
    speedTrigger.innerHTML = '<selectedcontent></selectedcontent>' + icon('chevron');
    speedBtn.append(speedTrigger);
    for (const rate of RATES) {
      const opt = document.createElement('option');
      opt.value = String(rate);
      opt.textContent = rate + '×';
      speedBtn.append(opt);
    }
    speedBtn.value = '1';
    pipBtn = iconButton('pip', 'Picture in picture');
    pipBtn.hidden = !document.pictureInPictureEnabled || !video.requestPictureInPicture;
    fullBtn = iconButton('fullscreen', 'Fullscreen');
    const transport = el('div', 'player-transport');
    transport.append(prevBtn, playBtn, nextBtn, timeEl);
    const options = el('div', 'player-options');
    options.append(muteBtn, volEl, speedBtn, pipBtn, fullBtn);
    const toolbar = el('div', 'player-toolbar');
    toolbar.append(transport, options);
    controls.append(seekEl, toolbar);

    const info = el('div', 'player-info');
    const details = el('details', 'player-details');
    details.append(disclosure('File details'));
    overview = el('p', 'player-overview');
    const fileActions = el('div', 'player-file-actions');
    downloadLink = el('a', 'btn btn-small', 'Download original');
    downloadLink.download = '';
    fileActions.append(revealBtn, vlcBtn, downloadLink);
    const technical = el('details', 'player-technical');
    techBody = el('div', 'player-details-body');
    technical.append(disclosure('Technical details'), techBody);
    details.append(overview, fileActions, technical);
    noteEl = el('span', 'player-note');
    noteEl.setAttribute('role', 'status');
    info.append(details, noteEl);

    upNext = el('aside', 'player-next');
    upNext.id = 'playerUpNext';
    upNext.setAttribute('aria-labelledby', 'playerUpNextTitle');
    const nextTitle = el('h2', '', 'Up Next');
    nextTitle.id = 'playerUpNextTitle';
    upNextBtn = button('', 'Play next video');
    upNextImage = el('img', '');
    upNextImage.alt = '';
    upNextImage.addEventListener('error', () => { upNextImage.hidden = true; });
    upNextName = el('span', '');
    const nextText = el('span', 'player-next-text');
    const nextPlay = el('span', 'player-next-play');
    nextPlay.innerHTML = icon('play');
    nextText.append(upNextName, nextPlay);
    upNextEnd = el('p', 'muted', 'No more videos in this view.');
    upNextBtn.append(upNextImage, nextText);
    upNextBtn.addEventListener('click', () => step(1));
    upNext.append(nextTitle, upNextBtn, upNextEnd);
    root.append(top, stage, errorAnnouncement, controls, info, upNext);
    document.body.append(root);

    wire();
    syncUpNext();
  }

  function disclosure(label) {
    const summary = el('summary', '', label);
    summary.insertAdjacentHTML('beforeend', icon('chevron'));
    return summary;
  }

  function savePreference(patch) {
    P.save(patch).catch((e) => setNote(e.message, 3500));
  }

  function syncUpNext() {
    const visible = P.get().showUpNext === true;
    if (!visible && upNext.contains(document.activeElement)) queueToggle.focus();
    upNext.hidden = !visible;
    queueToggle.setAttribute('aria-expanded', String(visible));
    if (!visible) return;

    const upcoming = queue[index + 1];
    upNextBtn.hidden = !upcoming;
    upNextEnd.hidden = !!upcoming;
    if (!upcoming) {
      upNextImage.removeAttribute('src');
      return;
    }
    upNextName.textContent = upcoming.name || '(untitled)';
    upNextBtn.setAttribute('aria-label', 'Play next: ' + upNextName.textContent);
    const src = upcoming.hasThumb ? '/thumb/' + upcoming.id + '.jpg' : '';
    if (!src) {
      upNextImage.hidden = true;
      upNextImage.removeAttribute('src');
    } else if (upNextImage.getAttribute('src') !== src) {
      upNextImage.hidden = false;
      upNextImage.src = src;
    }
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
    document.addEventListener('fullscreenchange', () => {
      const full = document.fullscreenElement === root;
      setButtonIcon(fullBtn, full ? 'fullscreen-exit' : 'fullscreen', full ? 'Exit fullscreen' : 'Fullscreen');
      if (full && (document.activeElement === queueToggle || upNext.contains(document.activeElement))) fullBtn.focus();
    });
    prevBtn.addEventListener('click', () => step(-1));
    nextBtn.addEventListener('click', () => step(1));
    revealBtn.addEventListener('click', () => {
      if (current) post('/api/reveal/' + current.id);
    });
    vlcBtn.addEventListener('click', openVlc);
    queueToggle.addEventListener('click', () => savePreference({ showUpNext: P.get().showUpNext !== true }));
    autoEl.addEventListener('change', () => {
      const value = autoEl.checked;
      autoEl.checked = P.get().autoplayNext !== false;
      savePreference({ autoplayNext: value });
    });

    seekEl.addEventListener('pointerdown', () => { dragging = true; });
    seekEl.addEventListener('input', () => {
      dragging = true;
      updateTime();
    });
    seekEl.addEventListener('change', () => {
      const target = (Number(seekEl.value) / 1000) * duration;
      dragging = false;
      seekTo(target);
      updateTime();
    });
    seekEl.addEventListener('pointercancel', cancelScrub);
    seekEl.addEventListener('pointerup', () => requestAnimationFrame(cancelScrub));
    seekEl.addEventListener('blur', cancelScrub);

    video.addEventListener('loadedmetadata', () => {
      if (!isRemux && pendingStart > 0) {
        try { video.currentTime = pendingStart; } catch (_) { /* ignore */ }
      }
      pendingStart = 0;
      syncDuration();
      updateTime();
    });
    video.addEventListener('durationchange', syncDuration);
    video.addEventListener('timeupdate', () => {
      updateTime();
      if (attempt && positionReady && !video.seeking && !video.error && !video.ended && video.readyState >= video.HAVE_CURRENT_DATA) {
        attempt.position = absPos();
        maybeSeen();
      }
    });
    video.addEventListener('play', () => {
      if (video.paused) return;
      if (document.body.classList.contains('privacy-on')) {
        video.pause();
        return;
      }
      if (attempt) attempt.autoplay = true;
      setButtonIcon(playBtn, 'pause', 'Pause');
      setMediaState('playing');
      startSaveTimer();
    });
    video.addEventListener('pause', () => {
      if (!video.paused) return; // stale pause queued by a source swap
      if (attempt && !video.ended && !video.error) attempt.autoplay = false;
      setButtonIcon(playBtn, 'play', 'Play');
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
      if (video.error) finishPlayback(false);
    });
    video.addEventListener('ended', () => {
      if (video.ended) finishPlayback(true);
    });
    video.addEventListener('enterpictureinpicture', () => {
      if (document.body.classList.contains('privacy-on')) {
        pauseForPrivacy();
        return;
      }
      setButtonIcon(pipBtn, 'pip-exit', 'Exit picture in picture');
      minimizeForPip();
    });
    video.addEventListener('leavepictureinpicture', () => {
      setButtonIcon(pipBtn, 'pip', 'Picture in picture');
      restoreFromPip();
    });

    syncVolume();
    document.addEventListener('keydown', onKey);
    document.getElementById('privacyCover').addEventListener('close', () => {
      if (root.getAttribute('aria-modal') === 'true' && !root.contains(document.activeElement)) root.focus();
    });
  }

  function setState(items) {
    stateItems = items;
    if (current) item = stateItems?.[current.id] || null;
  }

  window.addEventListener('archive:prefs', () => {
    if (!root) return;
    autoEl.checked = P.get().autoplayNext !== false;
    syncUpNext();
  });

  function syncVlc() {
    if (!vlcBtn) return;
    const text = vlcAvailable ? 'Open in VLC' : 'Configure VLC';
    vlcBtn.textContent = vlcBtn.title = text;
    vlcBtn.setAttribute('aria-label', text);
  }

  function openVlc() {
    if (vlcAvailable && current) return post('/api/vlc/' + current.id);
    close();
    window.dispatchEvent(new CustomEvent('archive:settings', { detail: 'playback' }));
    return undefined;
  }

  window.addEventListener('archive:status', (event) => {
    vlcAvailable = event.detail.vlcAvailable === true;
    syncVlc();
  });

  function emitState(patch) {
    window.dispatchEvent(new CustomEvent('archive:state', {
      detail: { id: current.id, patch },
    }));
  }

  function patchItem(patch) {
    if (!current || !stateItems) return;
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

  function cancelScrub() {
    if (!dragging) return;
    dragging = false;
    updateTime();
  }

  function syncDuration() {
    if (!current || isRemux || video.duration === duration || !Number.isFinite(video.duration) || video.duration <= 0) return;
    duration = video.duration;
    renderOverview();
    updateTime();
  }

  function updateTime(pos = absPos()) {
    const value = dragging ? seekEl.valueAsNumber : duration ? Math.round(clamp01(pos / duration) * 1000) : 0;
    if (!dragging && seekEl.valueAsNumber !== value) seekEl.valueAsNumber = value;
    const fraction = value / 1000;
    seekEl.style.setProperty('--seek-progress', (fraction * 100) + '%');
    const time = fmtTime(dragging ? fraction * duration : pos);
    const total = duration ? fmtTime(duration) : '';
    const display = time + ' / ' + (total || '—');
    if (timeEl.textContent !== display) {
      timeEl.textContent = display;
      seekEl.setAttribute('aria-valuetext', total ? time + ' of ' + total : 'Duration unavailable');
    }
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
    if (!current || (!forceZero && (!positionReady || video.ended || video.error || attempt.checking))) return;
    const pos = forceZero ? 0 : Math.max(0, absPos());
    patchItem({ pos: Math.round(pos * 1000) / 1000 });
  }

  function resolution() {
    return current.width && current.height ? current.width + ' × ' + current.height : '';
  }

  function renderOverview() {
    const facts = [duration ? fmtTime(duration) : '', resolution(), extOf(current).toUpperCase(),
      current.size != null ? fmtSize(current.size) : ''].filter(Boolean);
    overview.textContent = facts.join(' · ') || 'File information is unavailable.';
  }

  function fmtBitrate(bits) {
    if (!(bits > 0)) return '';
    const [value, unit] = bits >= 1e6 ? [bits / 1e6, 'Mbps']
      : bits >= 1000 ? [bits / 1000, 'kbps'] : [bits, 'bps'];
    return value.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + unit;
  }

  function renderDetails() {
    renderOverview();
    const paths = Array.isArray(current.paths) ? current.paths : [];
    const rows = [
      ['Resolution', resolution()],
      ['Exact size', current.size != null ? current.size.toLocaleString() + ' bytes' : ''],
      ['Video codec', current.vcodec],
      ['Audio codec', current.acodec],
      ['Overall bitrate', fmtBitrate(current.bitrate)],
      ['Added to library', fmtDate(current.addedAt)],
    ];
    const dl = el('dl', 'kv');
    for (const [key, value] of rows) {
      if (value) dl.append(el('dt', '', key), el('dd', '', value));
    }
    playbackMode = el('dd', '');
    dl.append(el('dt', '', 'Playback mode'), playbackMode);
    techBody.replaceChildren(dl);
    if (!paths.length) return;

    const label = el('h3', 'player-paths-label', paths.length === 1 ? 'File path' : 'File copies (' + paths.length + ')');
    const list = el('ul', 'player-paths');
    for (const entry of paths) {
      const path = el('li', '', (entry.sourceLabel ? entry.sourceLabel + ' · ' : '') + entry.rel);
      const modified = fmtDate(entry.mtimeMs);
      const meta = [copy === entry.copy ? 'Selected copy' : '', modified ? 'Modified ' + modified : ''].filter(Boolean);
      if (meta.length) path.append(el('span', 'muted', meta.join(' · ')));
      list.append(path);
    }
    techBody.append(label, list);
  }

  function loadCurrent() {
    current = queue[index];
    if (!current) return;
    copy = current.preferredCopy || '';
    item = stateItems?.[current.id] || {};
    duration = Number(current.durationSec) || 0;
    titleEl.textContent = current.name || '(untitled)';
    queueEl.textContent = (index + 1) + ' of ' + queue.length;
    downloadLink.href = '/media/' + current.id + '?download=1' + (copy ? '&copy=' + encodeURIComponent(copy) : '');
    const focused = document.activeElement;
    const upcoming = queue[index + 1];
    if ((focused === prevBtn && index <= 0) || ((focused === nextBtn || focused === upNextBtn) && !upcoming)) {
      root.focus();
    }
    prevBtn.disabled = index <= 0;
    nextBtn.disabled = index >= queue.length - 1;
    syncUpNext();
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

  function loadAt(start, autoplay, forceRemux, retried = false) {
    if (!current) return;
    const id = crypto.randomUUID();
    attempt = { id, position: start, autoplay, retried, checking: false };
    positionReady = false;
    remuxForced = !!forceRemux;
    isRemux = remuxForced || extOf(current) !== 'mp4';
    baseOffset = isRemux ? Math.max(0, Math.floor(start)) : 0;
    pendingStart = isRemux ? 0 : Math.max(0, start);
    if (isRemux && !duration) duration = Number(current.durationSec) || 0;
    playbackMode.textContent = isRemux ? 'Remuxed (audio converted to AAC when present)' : 'Direct';
    dragging = false;

    if (msg.contains(document.activeElement)) root.focus();
    msg.hidden = true;
    errorAnnouncement.textContent = '';
    setNote(retried ? 'Reconnecting…' : 'Opening…');
    video.pause();
    video.removeAttribute('src');
    video.load();
    const query = new URLSearchParams({ attempt: id });
    if (copy) query.set('copy', copy);
    if (isRemux) query.set('start', baseOffset);
    video.src = (isRemux ? '/remux/' : '/media/') + current.id + '?' + query;
    video.load();
    updateTime(start);
    if (autoplay && !document.body.classList.contains('privacy-on')) {
      video.play().catch(() => {
        if (attempt?.id !== id || video.error || !msg.hidden) return;
        setButtonIcon(playBtn, 'play', 'Play');
        setNote('Press play to start.');
      });
    }
  }

  function showError(retryAt, interrupted = false) {
    stopSaveTimer();
    const paths = Array.isArray(current.paths) ? current.paths : [];
    const codec = [current.vcodec, current.acodec].filter(Boolean).join(' / ');
    const reason = (video.error && ERROR_TEXT[video.error.code]) || 'Playback failed.';
    msgText.textContent = interrupted ? 'Playback interrupted. Check the connection, then retry from ' + fmtTime(retryAt) + '.' :
      reason + (codec ? ' Codec: ' + codec + '.' : '') +
      (paths.length > 1 && vlcAvailable ? ' Try another copy in VLC.' : '') +
      ' If the file moved or changed, close the player and run Rescan.';
    if (errorAnnouncement.textContent !== msgText.textContent) errorAnnouncement.textContent = msgText.textContent;
    if (msgActions.contains(document.activeElement)) root.focus();
    msgActions.textContent = '';
    if (interrupted) {
      const retry = button('Retry playback', 'Retry from the last playable position');
      retry.addEventListener('click', () => loadAt(retryAt, true, remuxForced));
      msgActions.append(retry);
    }
    const vlcLabel = vlcAvailable ? 'Open in VLC' : 'Configure VLC';
    const vlc = button(vlcLabel, vlcLabel);
    vlc.addEventListener('click', openVlc);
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

  async function finishPlayback(ended) {
    const previous = attempt;
    if (!previous || previous.checking) return;
    previous.checking = true;
    stopSaveTimer();
    // A truncated remux can look like an ordinary end to the browser.
    let failure;
    try {
      const res = await fetch('/api/playback-failure/' + previous.id, { signal: AbortSignal.timeout(3000) });
      if (res.ok) failure = (await res.json()).failure;
    } catch (_) { /* Never retry an unconfirmed failure or erase progress. */ }
    if (previous !== attempt) return;
    if (ended && !video.error && failure === null) {
      previous.checking = false;
      if (!video.ended) return;
      savePos(true);
      if (!document.body.classList.contains('privacy-on') && autoEl.checked && index < queue.length - 1) step(1, true);
      return;
    }
    positionReady = false;
    // The media element may have reset to zero since the last playable frame.
    if (previous.position > 0 && previous.position !== item?.pos) patchItem({ pos: previous.position });
    const interrupted = failure === 'transient' && video.error?.code !== 1;
    if (interrupted && !previous.retried && !document.body.classList.contains('privacy-on')) {
      loadAt(previous.position, previous.autoplay, remuxForced, true);
    } else {
      showError(previous.position, interrupted);
    }
  }

  function step(delta, skipSave) {
    if (!current) return;
    if (!skipSave) savePos();
    const next = index + delta;
    if (next < 0 || next >= queue.length) return;
    index = next;
    loadCurrent();
  }

  function seekTo(target) {
    if (!duration || !current) return;
    const clamped = Math.max(0, Math.min(Number(target) || 0, duration - 0.25));
    if (isRemux || attempt.checking || video.error) {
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
    const label = muted ? 'Unmute' : 'Mute';
    if (muteBtn.title !== label) setButtonIcon(muteBtn, muted ? 'volume-off' : 'volume', label);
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
    window.dispatchEvent(new CustomEvent('archive:restore-video', { detail: lastFocusId }));
    const target = lastFocus?.isConnected && lastFocus !== document.body ? lastFocus
      : document.querySelector('#grid > [data-id="' + CSS.escape(lastFocusId) + '"] .vplay-button');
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
      const controls = Array.from(root.querySelectorAll('button:not(:disabled, select button), input:not(:disabled), select:not(:disabled), a[href], summary'))
        .filter((el) => el.getClientRects().length && !el.closest('details:not([open]) > :not(summary)'));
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
    if (e.key === ' ' && (tag === 'button' || tag === 'a' || tag === 'summary')) return;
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
    setButtonIcon(pipBtn, 'pip', 'Picture in picture');
    syncVolume();
    queue = list.map((entry) => entry.paths.length > 1 ? { ...entry } : entry);
    index = queue.findIndex((v) => v.id === id);
    if (index < 0) return;
    if (typeof opts?.copy === 'string') queue[index].preferredCopy = opts.copy;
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
    errorAnnouncement.textContent = '';
    root.classList.remove('pip-min');
    document.body.classList.remove('player-pip');
    setPlayerModal(false);
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.metadata = null; } catch (_) { /* ignore */ }
      setMediaState('none');
    }
    current = null;
    attempt = null;
    queue = [];
    copy = '';
    window.scrollTo(0, libraryScroll);
    restoreLibraryFocus();
  }

  function pauseForPrivacy() {
    if (root && !root.hidden) video.pause();
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  }

  window.ArchivePlayer = { open, close, pauseForPrivacy, resumePosition, setState };
})();
