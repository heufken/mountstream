// Archive · public/app.js · added in M1
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const statusBtn = $('btnStatus');
  const statusIcon = statusBtn.querySelector('use');
  const statusHealth = $('statusHealth');
  const statusHealthDetail = $('statusHealthDetail');
  const statusAnnouncement = $('statusAnnouncement');
  const statusTint = $('statusTint');
  const storageWarnings = document.querySelectorAll('.storage-warnings');
  const easeOut = getComputedStyle(document.documentElement).getPropertyValue('--ease-out').trim();
  const logEl = $('log');
  const statusLog = $('statusLog');
  const overlay = $('overlay');
  const rescanBtn = $('btnRescan');
  const scanFolderBtn = $('btnScanFolder');
  const scanContent = $('scanContent');
  const scanIcon = scanContent.querySelector('use');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const scanLabel = $('scanLabel');
  const scanProgress = $('scanProgress');
  const scanStop = $('scanStop');
  const scanSummary = $('scanSummary');
  const scanRecovery = $('scanRecovery');
  const scanAnnouncement = $('scanAnnouncement');
  const catalogUpgradeNotice = $('catalogUpgrade');
  const catalogUpgradeError = $('catalogUpgradeError');
  const catalogReuseBtn = $('btnCatalogReuse');
  const catalogRebuildBtn = $('btnCatalogRebuild');
  const catalogChoiceButtons = [catalogReuseBtn, catalogRebuildBtn];
  const coverEl = $('privacyCover');

  let es = null;
  let stopped = false;
  let diagnosing = false;
  let lastSeq = 0;
  let privacy = { coverKey: 'Backquote', blurThumbsByDefault: false };
  let quitErrorPending = false;
  let scan = {};
  let scanRequest = '';
  let scanUnavailable = '';
  let scanRequestError = '';
  let catalogUpgrade = null;
  let scanFeedback = '';
  let scanFeedbackTimer;
  let scanMotion;
  let statusMotion;
  let scanCollapse;
  let statusCollapse;
  let statusFeedbackTimer;
  const FEEDBACK_MS = 3500;
  const SCAN_RESULTS = {
    done: 'Scan complete', cancelled: 'Scan stopped', interrupted: 'Scan interrupted',
    stalled: 'Scan stalled', error: 'Scan failed', review: 'Previous list kept',
  };
  const SCAN_PHASES = {
    refresh: 'Refreshing…', enumerate: 'Finding files…', identify: 'Reading files',
    enrich: 'Indexing videos', 'retry-hash': 'Retrying files', 'retry-enrich': 'Retrying videos',
  };

  function collapsePill(button, from) {
    if (!from) return;
    const to = button.offsetWidth;
    if (from > to) {
      return button.animate([{ width: from + 'px' }, { width: to + 'px' }],
        { duration: 220, easing: easeOut });
    }
  }

  function setStatusPill(kind, text, brief = kind === 'ok') {
    const textChanged = statusHealthDetail.textContent !== text;
    if (!textChanged && statusBtn.dataset.kind === kind) return;

    statusMotion?.cancel();
    statusCollapse?.cancel();
    clearTimeout(statusFeedbackTimer);
    statusBtn.dataset.kind = kind;
    statusHealthDetail.dataset.kind = kind;
    const href = kind === 'bad' || (kind === 'warn' && !brief) ? '/icons.svg#warning' : '/icons.svg#status';
    if (statusIcon.getAttribute('href') !== href) statusIcon.setAttribute('href', href);
    if (textChanged) {
      statusBtn.title = 'Status: ' + text;
      statusHealthDetail.textContent = text;
      statusAnnouncement.textContent = text;
    }
    statusHealth.textContent = text;
    if (brief) statusFeedbackTimer = setTimeout(() => {
      const from = reducedMotion.matches ? 0 : statusBtn.offsetWidth;
      statusHealth.textContent = 'Status';
      statusCollapse = collapsePill(statusBtn, from);
    }, FEEDBACK_MS);
    statusMotion = kind === 'wait' || kind === 'warn' ? statusTint.animate(
      [{ opacity: reducedMotion.matches ? .9 : .65 }, { opacity: 1 }],
      { duration: 160, easing: easeOut },
    ) : null;
  }

  function showOverlay(title, text) {
    $('ovTitle').textContent = title;
    $('ovText').textContent = text;
    overlay.hidden = false;
  }

  function hideOverlay() { overlay.hidden = true; }

  function keyLabel(code) {
    return code === 'Backquote' ? '`' : String(code || '');
  }

  function toggleCover() {
    if (coverEl.open) {
      document.body.classList.remove('privacy-on');
      coverEl.close();
      if (quitErrorPending) showQuitError();
      return;
    }
    document.body.classList.add('privacy-on');
    document.title = 'Archive';
    coverEl.showModal();
    window.ArchivePlayer?.pauseForPrivacy();
  }

  coverEl.addEventListener('cancel', (e) => e.preventDefault());

  function fmtDuration(sec) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return (h ? h + 'h ' : '') + (h || m ? m + 'm ' : '') + s + 's';
  }

  function renderKV(el, rows) {
    el.textContent = '';
    rows.forEach((row) => {
      const dt = document.createElement('dt');
      dt.textContent = row[0];
      const dd = document.createElement('dd');
      dd.textContent = String(row[1]);
      el.append(dt, dd);
    });
  }

  function chipFor(s) {
    if (s.mount?.state === 'error') return ['bad', 'Library unavailable'];
    if (s.mount?.offline) return ['warn', s.mount.offline + (s.mount.offline === 1 ? ' source offline' : ' sources offline')];
    if (s.state && s.state.lastError) return ['bad', 'State not saved'];
    if (s.sources?.some((source) => source.review)) return ['warn', 'Review scan'];
    if (s.mount && s.mount.refreshWarning) return ['warn', 'Directory refresh failed'];
    const m = s.mount ? s.mount.state : '';
    if (m === 'starting') return ['warn', 'Mounting...', true];
    if (m === 'idle') return ['warn', 'Starting...'];
    if (m === 'unconfigured') return ['warn', 'Setup needed'];
    if (m === 'disabled') return ['warn', 'No sources enabled'];
    if (m === 'stopping') return ['warn', 'Stopping...'];
    if (m === 'mounted') return ['ok', 'Mounted'];
    if (m === 'local') return ['ok', 'Folder ready'];
    if (m === 'external') return ['ok', 'External mount'];
    if (m === 'unmounted') return ['warn', 'Unmounted'];
    return ['ok', 'Connected'];
  }

  function scanning() {
    return scan.state === 'starting' || scan.state === 'scanning';
  }

  function renderCatalogUpgrade(upgrade) {
    catalogUpgrade = upgrade;
    if (upgrade) {
      const remote = upgrade.kind === 'rclone';
      const target = `${remote ? 'Current remote' : 'Current folder'}: ${upgrade.source}`;
      const el = $('catalogUpgradeTarget');
      if (el.textContent !== target) {
        el.textContent = target;
        $('catalogUpgradeSourceType').textContent = remote ? 'remote and subfolder' : 'folder';
      }
    } else if (catalogUpgradeNotice.contains(document.activeElement)) {
      $('libraryTitle').focus();
    }
    catalogUpgradeNotice.hidden = !upgrade;
  }

  function syncScanButton(requestedStart = false) {
    const stopping = !stopped && (scan.state === 'stopping' || scanRequest === 'stop');
    const busy = !stopped && (scanning() || stopping);
    const starting = !stopped && (scan.state === 'starting' || (!busy && scanRequest === 'start'));
    const choiceRequired = !!catalogUpgrade && !busy;
    const choiceDisabled = stopped || busy || !!scanRequest;
    scanFolderBtn.disabled = choiceDisabled || choiceRequired || !!scanUnavailable;
    for (const button of catalogChoiceButtons) {
      if (choiceDisabled) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
    }
    const phase = scanning() && busy && !stopping ? SCAN_PHASES[scan.phase] : '';
    const label = stopping ? 'Stopping…' : scanFeedback || phase ||
      (starting ? 'Starting…' : busy ? 'Scanning…' : 'Rescan');
    const progress = phase && !scanFeedback && scan.total > 0 ? scan.done + '/' + scan.total : '';
    if (scanProgress.textContent !== progress) scanProgress.textContent = progress;
    scanProgress.hidden = !progress;
    const glyph = stopping ? 'stop' : scanFeedback
      ? scanFeedback === SCAN_RESULTS.done ? 'check' : scanFeedback === SCAN_RESULTS.cancelled ? 'stop' : 'warning'
      : starting || busy ? 'scan-dot' : 'rescan';
    const previousLabel = scanLabel.textContent;
    let from = 0;
    if (previousLabel !== label) {
      scanCollapse?.cancel();
      if (label === 'Rescan' && !stopped && !reducedMotion.matches) from = rescanBtn.offsetWidth;
      scanLabel.textContent = label;
      const href = '/icons.svg#' + glyph;
      if (scanIcon.getAttribute('href') !== href) scanIcon.setAttribute('href', href);
      scanMotion?.cancel();
      const began = (starting || busy) && !stopping && (requestedStart || previousLabel === 'Rescan');
      const outcome = scanFeedback && label === scanFeedback;
      scanMotion = began || outcome ? scanContent.animate(
        [{ opacity: .65, translate: reducedMotion.matches ? 'none' : '0 2px' }, { opacity: 1, translate: 'none' }],
        { duration: 160, easing: easeOut },
      ) : null;
    }
    const announcement = label === 'Rescan' ? '' : label;
    if (scanAnnouncement.textContent !== announcement) scanAnnouncement.textContent = announcement;
    scanStop.hidden = !busy || stopping || !!scanRequest;
    const action = busy ? 'Stop scan' : 'Rescan';
    if (rescanBtn.getAttribute('aria-label') !== action) rescanBtn.setAttribute('aria-label', action);
    rescanBtn.title = !scanStop.hidden ? 'Stop scan' : busy || starting ? label
      : choiceRequired ? 'Choose whether to reuse your previous scan in Library' : scanUnavailable || 'Check for new or changed files';
    rescanBtn.classList.toggle('scan-active', busy || starting || !!scanFeedback);
    rescanBtn.classList.toggle('scan-busy', busy || starting);
    rescanBtn.classList.toggle('scanning', glyph === 'scan-dot');
    if (stopped || stopping || scanRequest || choiceRequired || scanUnavailable) rescanBtn.setAttribute('aria-disabled', 'true');
    else rescanBtn.removeAttribute('aria-disabled');
    if (from) scanCollapse = collapsePill(rescanBtn, from);
  }

  function showScanFeedback(text) {
    clearTimeout(scanFeedbackTimer);
    scanFeedback = text;
    if (text) scanFeedbackTimer = setTimeout(() => {
      scanFeedback = '';
      syncScanButton();
    }, FEEDBACK_MS);
  }

  function renderScanSummary() {
    const summary = scanRequestError === 'start' ? 'Rescan failed'
      : scanRequestError === 'stop' ? 'Could not stop scan' : scan.detail || 'Scanner ready';
    const recovery = scanRequestError === 'stop' ? 'If the scan is still running, try Stop again.'
      : scan.state === 'review' ? 'Review missing or changed files in Library. Archive kept your previous video list.'
      : scanRequestError === 'start' || scan.state === 'error' || scan.state === 'stalled'
        ? 'Check that the library source is available, then try Rescan again.' : '';
    if (scanSummary.textContent !== summary) scanSummary.textContent = summary;
    if (scanRecovery.textContent !== recovery) scanRecovery.textContent = recovery;
    scanRecovery.hidden = !recovery;
  }

  function renderScan(s = {}) {
    const previousState = scan.state;
    scan = s;
    if (s.state !== previousState) {
      const initialDone = (!previousState || previousState === 'review') && s.state === 'done' && scanRequest !== 'start';
      scanRequestError = '';
      showScanFeedback(initialDone ? '' : SCAN_RESULTS[s.state] || '');
      if (catalogUpgrade && s.state === 'error') {
        catalogUpgradeError.textContent = s.detail || 'Scan failed. Try again.';
      }
    }
    syncScanButton();
    renderScanSummary();
    renderKV($('kv-scan'), scanRows(s));
  }

  function scanRows(s) {
    return [
      ['State', s.state],
      ['Detail', s.detail || '-'],
      ['Progress', s.total ? s.done + ' / ' + s.total : '-'],
      ['Videos / duplicate paths', (s.videos == null ? '-' : s.videos) + ' / ' + (s.duplicates == null ? '-' : s.duplicates)],
      ['Errors', s.errors == null ? '-' : s.errors],
      ['Retries', s.retried == null ? '-' : s.retried + ' (' + (s.retrySucceeded || 0) + ' ok / ' + (s.retryFailed || 0) + ' failed)'],
      ['Unresolved', s.unresolvedHash == null && s.unresolvedMeta == null && s.unresolvedThumb == null
        ? '-' : (s.unresolvedHash || 0) + ' hash / ' + (s.unresolvedMeta || 0) + ' meta / ' + (s.unresolvedThumb || 0) + ' thumb'],
    ];
  }

  window.addEventListener('archive:status', ({ detail }) => {
    const text = (detail.storageWarnings || []).join(' ');
    for (const notice of storageWarnings) {
      if (notice.textContent !== text) notice.textContent = text;
    }
  });

  function renderStatus(s) {
    if (s.privacy) privacy = Object.assign({}, privacy, s.privacy);
    setStatusPill(...chipFor(s));
    renderKV($('kv-server'), [
      ['Version', s.version], ['Uptime', fmtDuration(s.uptimeSec)],
      ['PID', s.pid], ['Node', s.node], ['Port', s.port],
      ['Warnings / errors', s.logCounts.warn + ' / ' + s.logCounts.error],
      ['State save', !s.state ? '-' : s.state.lastError ? 'FAILED: ' + s.state.lastError
        : s.state.dirty ? 'pending' : s.state.lastSavedAt ? 'saved' : 'idle'],
    ]);
    renderKV($('kv-window'), [
      ['Windows connected', s.window.connected],
      ['Auto-quit', s.graceSeconds + ' s after the last window closes'],
      ['Privacy cover', keyLabel(privacy.coverKey)],
      ['Busy jobs', s.busy.length ? s.busy.join(', ') : 'none'],
    ]);
    renderKV($('kv-mount'), [
      ['State', s.mount.state],
      ['Detail', s.mount.detail || '-'],
      ['Drive', s.mount.drive || '-'],
      ['Managed by Archive', s.mount.managed ? 'yes' : 'no'],
      ['Directory refresh', s.mount.refreshWarning || '-'],
    ]);
    scanUnavailable = s.sources?.some((source) => source.state !== 'disabled') ? ''
      : s.mount.state === 'error' ? s.mount.detail : 'Add or enable a source in Settings first';
    renderCatalogUpgrade(s.catalogUpgrade);
    renderScan(s.scan);
    window.dispatchEvent(new CustomEvent('archive:status', { detail: s }));
  }

  function addLog(entry) {
    if (entry.seq <= lastSeq) return;
    lastSeq = entry.seq;
    const near = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 30;
    const line = document.createElement('div');
    if (entry.level === 'warn') line.className = 'l-warn';
    if (entry.level === 'error') line.className = 'l-error';
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = new Date(entry.t).toLocaleTimeString() + '  ';
    line.append(t, document.createTextNode(entry.msg));
    logEl.append(line);
    while (logEl.childNodes.length > 300) logEl.removeChild(logEl.firstChild);
    if (near) logEl.scrollTop = logEl.scrollHeight;
  }

  function stopWith(title, text, chipText) {
    stopped = true;
    if (es) es.close();
    showScanFeedback('');
    syncScanButton();
    setStatusPill('bad', chipText);
    showOverlay(title, text);
  }

  // Called when the live connection drops: find out why.
  async function diagnose() {
    if (diagnosing || stopped) return;
    diagnosing = true;
    try {
      let hello = null;
      try { hello = await fetch('/api/hello', { cache: 'no-store' }); } catch (_) { hello = null; }
      if (!hello || !hello.ok) {
        setStatusPill('warn', 'Server not responding...');
        // try once more shortly; EventSource keeps retrying by itself
        await new Promise((r) => setTimeout(r, 4000));
        let again = null;
        try { again = await fetch('/api/hello', { cache: 'no-store' }); } catch (_) { again = null; }
        if (!again || !again.ok) stopWith('Server stopped', 'Start Archive again from its shortcut. You can close this window.', 'Stopped');
        return;
      }
      const st = await fetch('/api/status', { cache: 'no-store' });
      if (st.status === 401) {
        stopWith('Session expired', 'The server was restarted. Close this window and start Archive again.', 'Session expired');
      } else {
        setStatusPill('warn', 'Reconnecting...');
      }
    } finally {
      diagnosing = false;
    }
  }

  function scanNotice(result) {
    const { state, addedFiles, sourceLabel, firstScan, sourcesFailed } = result;
    if (coverEl.open || stopped || addedFiles == null) return;
    const name = sourceLabel?.split(/[\\/]/).filter(Boolean).pop();
    const count = addedFiles.toLocaleString() + (addedFiles === 1 ? ' new file' : ' new files');
    let message;
    if (result.scoped && state === 'done') {
      message = 'Folder checked. ' + count + '.';
    } else if (result.scoped && (state === 'error' || state === 'stalled')) {
      message = 'Folder scan incomplete. Previous list kept. Use Rescan to check the full source.';
    } else if (state === 'done') {
      if (!addedFiles && (!firstScan || result.filesFound)) return;
      message = (addedFiles ? count : 'No videos found') + (name ? ' in ' + name : '') + '.';
    } else if (state === 'review') {
      message = 'Archive kept your previous video list. Review missing or changed files in Library.';
    } else if (state === 'cancelled') {
      message = 'Scan stopped. Choose Rescan to continue.';
    } else {
      const failure = sourcesFailed > 1 ? sourcesFailed + ' sources could not be scanned.' : 'Scan incomplete.';
      message = (addedFiles ? count + '. ' : '') + failure + ' Check Settings → Library for details.';
    }
    window.dispatchEvent(new CustomEvent('archive:notice', { detail: { state, message, kind: state === 'done' ? 'ok' : 'warn' } }));
  }

  function connect() {
    es = new EventSource('/api/events');
    es.addEventListener('status', (e) => {
      hideOverlay();
      renderStatus(JSON.parse(e.data));
    });
    es.addEventListener('log', (e) => addLog(JSON.parse(e.data)));
    es.addEventListener('scan', (e) => {
      const result = JSON.parse(e.data);
      renderScan(result);
      scanNotice(result);
    });
    es.addEventListener('shutdown', () => {
      stopWith('Archive is shutting down', 'You can close this window.', 'Stopping...');
    });
    es.onerror = () => {
      if (stopped) return;
      setStatusPill('warn', 'Reconnecting...');
      diagnose();
    };
  }

  async function start() {
    let res;
    try { res = await fetch('/api/status', { cache: 'no-store' }); }
    catch (_) { return stopWith('Server not reachable', 'Start Archive from its shortcut.', 'Stopped'); }
    if (res.status === 401) {
      return stopWith('Not signed in', 'Open Archive with Archive.exe (it signs this window in automatically).', 'Not signed in');
    }
    renderStatus(await res.json());
    try {
      const lr = await fetch('/api/log?n=200', { cache: 'no-store' });
      (await lr.json()).entries.forEach(addLog);
    } catch (_) { /* log tail is optional */ }
    connect();
    return undefined;
  }

  // Heartbeat (fallback signal; the open event stream is the primary one)
  setInterval(() => {
    if (stopped) return;
    fetch('/api/ping', { method: 'POST', headers: { 'X-Archive': '1' } }).catch(() => { /* handled by diagnose() */ });
  }, 10000);

  async function applyCatalogUpgrade(choice, button) {
    if (!catalogUpgrade || button.hasAttribute('aria-disabled')) return;
    scanRequest = 'start';
    scanRequestError = '';
    renderScanSummary();
    catalogUpgradeError.textContent = '';
    showScanFeedback('');
    syncScanButton(true);
    try {
      const res = await fetch('/api/rescan?legacy=' + choice, {
        method: 'POST', headers: { 'X-Archive': '1' },
      });
      if (res.ok) return;
      const data = await res.json().catch(() => null);
      catalogUpgradeError.textContent = data?.error || `Could not update the video list (${res.status}).`;
    } catch (_) {
      catalogUpgradeError.textContent = 'Could not reach Archive to update the video list. Try again.';
      return;
    } finally {
      scanRequest = '';
      syncScanButton();
    }
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (res.ok && !stopped) renderStatus(await res.json());
    } catch (_) {
      // Keep the request error visible; the event stream can still refresh the choice.
    }
  }

  catalogReuseBtn.addEventListener('click', () => applyCatalogUpgrade('reuse', catalogReuseBtn));
  catalogRebuildBtn.addEventListener('click', () => applyCatalogUpgrade('rebuild', catalogRebuildBtn));

  rescanBtn.addEventListener('click', () => requestScan());
  scanFolderBtn.addEventListener('click', () => {
    const { sourceId, folder } = scanFolderBtn.dataset;
    requestScan({ sourceId, folder });
  });

  async function requestScan(scope) {
    if (rescanBtn.disabled || rescanBtn.hasAttribute('aria-disabled') || (scope && scanning())) return;
    const stop = scanning();
    scanRequest = stop ? 'stop' : 'start';
    scanRequestError = '';
    renderScanSummary();
    catalogUpgradeError.textContent = '';
    showScanFeedback('');
    syncScanButton(!stop);
    let failed;
    try {
      const r = await fetch(stop ? '/api/scan/cancel' : scope ? '/api/rescan/folder' : '/api/rescan', {
        method: 'POST', headers: { 'X-Archive': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(scope),
      });
      failed = !r.ok && (!!scope || r.status !== 409);
      if (scope && failed) {
        const data = await r.json().catch(() => null);
        const message = data?.error || 'Cannot scan this folder. Use Rescan instead.';
        window.dispatchEvent(new CustomEvent('archive:notice', { detail: { kind: 'warn', message } }));
      }
    } catch (_) {
      failed = true;
    } finally {
      if (failed && !scanFeedback && (stop ? scanning() : !scanning())) {
        scanRequestError = scanRequest;
        showScanFeedback(stop ? 'Could not stop scan' : 'Rescan failed');
        renderScanSummary();
      }
      scanRequest = '';
      syncScanButton();
    }
  }

  const statusPanel = $('statusPanel');

  statusBtn.addEventListener('click', () => {
    statusPanel.showModal();
    statusBtn.setAttribute('aria-expanded', 'true');
  });

  statusPanel.addEventListener('close', () => {
    statusBtn.setAttribute('aria-expanded', 'false');
  });

  statusLog.addEventListener('toggle', () => {
    if (statusLog.open) logEl.scrollTop = logEl.scrollHeight;
  });

  document.addEventListener('keydown', (e) => {
    if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
    const key = String(privacy.coverKey || 'Backquote');
    const hit = e.code === key || e.key === key ||
      (key.length === 1 && String(e.key).toLowerCase() === key.toLowerCase());
    if (!hit) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    toggleCover();
  }, true);

  const quitBtn = $('btnQuit');
  const quitDialog = $('quitDialog');
  const retryQuit = $('btnRetryQuit');
  const discardQuit = $('btnDiscardQuit');
  const exportQuit = $('btnExportQuit');

  function showQuitError() {
    quitErrorPending = coverEl.open;
    if (!quitErrorPending && !stopped && !quitDialog.open) quitDialog.showModal();
  }

  async function requestQuit(discard = false) {
    quitBtn.disabled = retryQuit.disabled = discardQuit.disabled = true;
    try {
      const res = await fetch('/api/shutdown' + (discard ? '?discard=1' : ''), {
        method: 'POST', headers: { 'X-Archive': '1' },
      });
      if (res.ok) {
        quitDialog.close();
        stopWith('Archive is shutting down', 'You can close this window.', 'Stopping...');
        window.close();
        return;
      }
      const data = await res.json().catch(() => null);
      discardQuit.hidden = exportQuit.hidden = !(data && data.unsaved);
      $('quitError').textContent = data && data.error ? data.error : 'Quit request failed (' + res.status + ').';
    } catch (_) {
      discardQuit.hidden = exportQuit.hidden = true;
      $('quitError').textContent = 'Could not reach Archive to request shutdown.';
    } finally {
      quitBtn.disabled = retryQuit.disabled = discardQuit.disabled = false;
    }
    showQuitError();
  }

  quitBtn.addEventListener('click', () => {
    if (window.confirm('Quit Archive? The server and managed mount will stop.')) requestQuit();
  });
  retryQuit.addEventListener('click', () => requestQuit());
  discardQuit.addEventListener('click', () => requestQuit(true));

  start();
})();