(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const settingsPanel = $('settingsPanel');
  const settingsButton = $('btnSettings');
  const settingsSave = $('settingsSave');
  const sourceManager = $('settingsSourceManager');
  const sourceList = $('settingsSourceList');
  const sourceEditor = $('settingsSourceEditor');
  const sourceEditorTitle = $('settingsSourceEditorTitle');
  const addSource = $('settingsAddSource');
  const confirmation = $('settingsConfirm');
  const keepIndex = $('settingsKeepIndex');
  const reviewPanel = $('catalogReview');
  const reviewList = $('catalogReviewList');
  const reviewError = $('catalogReviewError');
  const backupSelect = $('catalogBackup');
  const backupRefresh = $('catalogBackupsRefresh');
  const backupRestore = $('catalogRestore');
  const backupFeedback = $('catalogBackupFeedback');
  const storageRefresh = $('storageRefresh');
  const storageOpen = $('storageOpen');
  const storageClean = $('storageClean');
  const storageFeedback = $('storageFeedback');
  const storageBusy = $('storageBusy');
  const retainedControls = $('storageRetainedControls');
  const folderDialog = $('folderDialog');
  const folderPath = $('folderPath');
  const folderList = $('folderList');
  const folderFeedback = $('folderFeedback');
  const folderChoose = $('folderChoose');
  const cancelSource = $('settingsCancelSource');
  const settingsBody = settingsPanel.querySelector('.settings-body');
  const tabs = [...settingsPanel.querySelectorAll('[role="tab"]')];
  const libraryMain = $('libraryMain');
  const setupView = $('setupView');
  const prefsKeys = ['blur', 'hoverScrub', 'autoplayNext', 'showUpNext', 'player'];
  const scanDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
  const checkLabels = { ok: 'Passed', warn: 'Warning', fail: 'Failed' };
  let snapshot;
  let loading;
  let saving = false;
  let latestRevision = 0;
  let libraryRevision = 0;
  let browsing;
  let sourceStatuses = new Map();
  let scanBusy = false;
  let reviews = [];
  let backupList;
  let loadingBackups = false;
  let storage;
  let loadingStorage = false;
  let jobsRunning = false;
  let sourceRows = [];
  let sourceEdit = null;
  let remoteDiscovery;
  let remotesLoaded = false;

  const setup = createView('setup');
  const settings = createView('settings');

  function createView(name) {
    const form = $(name + 'Form');
    const fields = form.querySelector('[data-source-fields]');
    fields.append($('sourceFields').content.cloneNode(true));
    const remotes = fields.querySelector('[data-rclone-remotes]');
    remotes.id = name + 'Remotes';
    field(form, 'remote').setAttribute('list', remotes.id);
    for (const hint of fields.querySelectorAll('[data-source-hint]')) {
      const group = hint.closest('.settings-field');
      const control = group.querySelector('input');
      const label = group.querySelector('label, span');
      label.id = name + '-' + control.name + '-label';
      hint.id = name + '-' + control.name + '-hint';
      if (label instanceof HTMLLabelElement) label.htmlFor = control.id = name + '-' + control.name;
      control.setAttribute('aria-labelledby', label.id);
      control.setAttribute('aria-describedby', hint.id);
    }
    return {
      form, remotes, controls: $(name + 'Controls'), feedback: $(name + 'Feedback'), checks: $(name + 'Checks'),
      remoteStatus: fields.querySelector('[data-remote-status]'),
      browse: fields.querySelector('[data-browse-folder]'),
      sourceModes: fields.querySelectorAll('[data-source-mode]'), check: form.querySelector('[data-check-source]'),
    };
  }

  function field(form, key) { return form.elements.namedItem(key); }

  function value(form, key) {
    const control = field(form, key);
    return control.type === 'checkbox' ? control.checked : control.value.trim();
  }

  function setValue(form, key, value) {
    const control = field(form, key);
    if (control.type === 'checkbox') control.checked = Boolean(value);
    else control.value = value ?? '';
  }

  function sourceDraft(form) {
    if (value(form, 'sourceMode') !== 'rclone') return { sourceMode: 'local', sourceRoot: value(form, 'sourceRoot') };
    const remote = value(form, 'remote');
    const driveLetter = value(form, 'driveLetter');
    return {
      sourceMode: 'rclone', remote: remote && !remote.includes(':') ? remote + ':' : remote,
      driveLetter: /^[a-z]:?$/i.test(driveLetter) ? driveLetter[0].toUpperCase() + ':' : driveLetter,
      diskCache: value(form, 'diskCache'),
    };
  }

  function sourceTarget(source) { return source.sourceMode === 'rclone' ? source.remote : source.sourceRoot; }

  function sameTarget(source, baseline) {
    if (source.sourceMode !== baseline.sourceMode) return false;
    const target = (entry) => {
      const path = sourceTarget(entry).replace(/\\/g, '/');
      if (entry.sourceMode === 'rclone') return path.replace(/([^:/])\/+$/, '$1');
      return (/^(?:[a-z]:\/|\/\/)/i.test(path) ? path.toLowerCase() : path).replace(/\/+$/, '');
    };
    return target(source) === target(baseline);
  }

  function count(n, noun, plural = noun + 's') { return `${n.toLocaleString()} ${n === 1 ? noun : plural}`; }

  function sourceChanged(view) {
    return Object.keys(changed(sourceDraft(view.form), view.originalSource)).length > 0;
  }

  function appDraft(form) {
    return { browserMode: value(form, 'browserMode'), browserPath: value(form, 'browserPath'), vlcPath: value(form, 'vlcPath') };
  }

  function changed(draft, baseline) {
    return Object.fromEntries(Object.entries(draft).filter(([key, current]) => current !== baseline[key]));
  }

  function preferenceChanges() {
    const { browserMode, browserPath, vlcPath } = appDraft(settings.form);
    const machine = changed({ browserMode, vlcPath, ...(browserMode === 'custom' ? { browserPath } : {}) }, snapshot.saved);
    const prefs = {};
    for (const key of prefsKeys) {
      const current = value(settings.form, key);
      if (current !== snapshot.prefs[key]) prefs[key] = current;
    }
    const patch = {};
    if (Object.keys(machine).length) patch.machine = machine;
    if (Object.keys(prefs).length) patch.prefs = prefs;
    return patch;
  }

  function updateFields(view) {
    const sourceMode = value(view.form, 'sourceMode');
    for (const group of view.sourceModes) {
      group.hidden = group.dataset.sourceMode !== sourceMode;
      for (const control of group.querySelectorAll('input')) control.disabled = group.hidden;
    }
    if (view === settings) {
      const mode = value(view.form, 'browserMode');
      $('settingsBrowserPath').hidden = mode !== 'custom';
      field(view.form, 'browserPath').disabled = mode !== 'custom';
      $('systemBrowserWarning').hidden = mode !== 'system';
    }
  }

  function fillSource(view, source = {}) {
    for (const key of ['sourceRoot', 'remote', 'driveLetter', 'diskCache']) setValue(view.form, key, source[key]);
    setValue(view.form, 'sourceMode', source.sourceMode === 'rclone' ? 'rclone' : 'local');
  }

  function fillSettings(pending = {}) {
    for (const key of ['browserMode', 'browserPath', 'vlcPath']) {
      setValue(settings.form, key, pending.machine?.[key] ?? snapshot.saved[key]);
    }
    for (const key of prefsKeys) setValue(settings.form, key, pending.prefs?.[key] ?? snapshot.prefs[key]);
    $('vlcSettings').open = value(settings.form, 'player') === 'vlc' || !!value(settings.form, 'vlcPath');
    setSourceEditor(null);
    renderSources();
    updateFields(settings);
  }

  function setSourceEditor(index) {
    sourceEdit = index;
    sourceEditor.hidden = sourceEditor.disabled = index === null;
    sourceManager.hidden = index !== null;
  }

  function renderSources() {
    const { sources } = snapshot.saved;
    const main = sources.findIndex((source) => source.enabled);
    const template = $('settingsSourceRow').content.firstElementChild;
    const names = window.ArchiveSearch.locationNames(new Map(sources.map((source) => [source.id, sourceTarget(source)])));
    const nodes = sources.map((source, index) => {
      const row = template.cloneNode(true);
      const target = sourceTarget(source);
      row.dataset.index = index;
      const title = row.querySelector('[data-source-target]');
      title.textContent = names.get(source.id);
      title.title = target;
      const type = source.sourceMode === 'rclone'
        ? `rclone on ${source.driveLetter} · Disk cache ${source.diskCache ? 'on' : 'off'}` : 'Local folder';
      row.querySelector('[data-source-meta]').textContent = index === main ? 'Main source · ' + type : type;
      row.querySelector('[data-source-action="toggle"]').textContent = source.enabled ? 'Disable' : 'Enable';
      row.querySelector('[data-source-action="main"]').hidden = !source.enabled || index === main;
      for (const button of row.querySelectorAll('button')) button.setAttribute('aria-label', `${button.textContent}: ${target}`);
      return row;
    });
    sourceRows = nodes.map((row) => row.querySelector('[data-source-status]'));
    sourceList.replaceChildren(...nodes);
    $('settingsSourcesEmpty').hidden = sources.length !== 0;
    $('settingsSourcesDisabled').hidden = !sources.length || main !== -1;
    $('settingsSourceHint').hidden = !sources.length;
    updateSourceStatuses();
  }

  function updateSourceStatuses() {
    sourceRows.forEach((element, index) => {
      const { id, enabled } = snapshot.saved.sources[index];
      const status = sourceStatuses.get(id);
      const scan = status?.scan;
      const offline = status?.state === 'error' || status?.state === 'offline';
      const failed = ['error', 'stalled', 'interrupted', 'cancelled'].includes(scan?.state);
      let label;
      if (!enabled) label = 'Disabled · Videos hidden';
      else if (offline) label = 'Offline · Check the connection or path, then rescan';
      else if (!status || ['idle', 'starting', 'disabled'].includes(status.state)) label = 'Connecting…';
      else if (failed) label = (scan.state === 'error' ? 'Scan failed' : 'Scan stopped') + ' · Rescan to try again';
      else if (scan?.state === 'starting' || scan?.state === 'scanning') label = 'Scanning…';
      else if (scan?.state === 'stopping') label = 'Stopping scan…';
      else if (scan?.state === 'done' && scan.videos === 0) label = 'Online · No videos found';
      else if (scan?.state === 'done' && scan.videos > 0) label = `Online · ${scan.videos} video${scan.videos === 1 ? '' : 's'}`;
      else label = 'Online';
      const warning = enabled && (offline || failed || status?.refreshWarning || status?.review);
      const text = [label, enabled && status?.review && 'Review missing files in Library',
        enabled && status?.refreshWarning && 'Could not refresh folders',
        enabled && status?.scannedAt && 'Last scanned ' + scanDate.format(status.scannedAt)].filter(Boolean).join(' · ');
      if (element.textContent !== text) element.textContent = text;
      const kind = warning ? 'warn' : enabled ? '' : 'disabled';
      if (element.dataset.kind !== kind) element.dataset.kind = kind;
      const details = element.nextElementSibling;
      const reason = warning ? [offline && status.detail, !offline && failed && scan.detail, status.refreshWarning].filter(Boolean).join(' ') : '';
      if (details.lastElementChild.textContent !== reason) details.lastElementChild.textContent = reason;
      details.hidden = !reason;
    });
  }

  function openSourceEditor(index) {
    const source = snapshot.saved.sources[index];
    setSourceEditor(index);
    fillSource(settings, source);
    settings.originalSource = sourceDraft(settings.form);
    sourceEditorTitle.textContent = source ? `Edit source: ${sourceTarget(source)}` : 'Add source';
    settingsBody.scrollTop = 0;
    result(settings);
    updateFields(settings);
    discoverRemotes(settings);
    updateActions();
    sourceEditorTitle.focus();
  }

  function focusSource(index, action = 'edit') {
    const button = sourceList.children[index]?.querySelector(`[data-source-action="${action}"]`);
    (button || addSource).focus();
  }

  function confirmChange(title, text, action, onConfirm, retain) {
    $('settingsKeepIndexOption').hidden = retain === undefined;
    keepIndex.checked = !!retain;
    $('settingsConfirmTitle').textContent = title;
    $('settingsConfirmText').textContent = text;
    $('settingsConfirmAction').textContent = action;
    confirmation.returnValue = '';
    confirmation.addEventListener('close', () => {
      if (confirmation.returnValue === 'confirm') onConfirm(keepIndex.checked);
      else reconcileSources();
    }, { once: true });
    confirmation.showModal();
  }

  function cancelEdit() {
    const close = () => {
      const index = sourceEdit;
      cancelCheck(settings);
      setSourceEditor(null);
      result(settings);
      updateActions();
      focusSource(index);
      reconcileSources();
    };
    if (sourceChanged(settings)) confirmChange('Discard source changes?', 'Your other preferences will stay as they are.', 'Discard', close);
    else close();
  }

  addSource.addEventListener('click', () => openSourceEditor(-1));
  cancelSource.addEventListener('click', cancelEdit);
  sourceList.addEventListener('click', (event) => {
    const button = event.target.closest('[data-source-action]');
    if (!button) return;
    const action = button.dataset.sourceAction;
    const index = Number(button.closest('li').dataset.index);
    if (action === 'edit') return openSourceEditor(index);
    const sources = snapshot.saved.sources.slice();
    const source = sources[index];
    if (action === 'remove') {
      sources.splice(index, 1);
      saveSources(sources, 'Source removed.', index, action);
    } else if (action === 'toggle') {
      sources[index] = { ...source, enabled: !source.enabled };
      saveSources(sources, source.enabled ? 'Source disabled. Its videos are hidden.' : 'Source enabled.', index, 'toggle');
    } else {
      const first = sources.findIndex((row) => row.enabled);
      sources.splice(index, 1);
      sources.splice(first, 0, source);
      saveSources(sources, 'Main source changed.', first);
    }
  });

  function updateActions() {
    const busy = saving || Boolean(loading);
    updateDataActions();
    reviewList.disabled = saving || scanBusy;
    setup.controls.disabled = busy;
    settings.controls.disabled = busy || !snapshot;
    $('settingsDone').disabled = saving;
    settingsButton.disabled = saving;
    for (const id of ['setupRetry', 'setupReload', 'settingsRetry', 'settingsCancelSource', 'settingsSourcePending']) $(id).disabled = busy;
    setup.form.querySelector('[type="submit"]').disabled = busy;
    for (const view of [setup, settings]) view.check.disabled = busy || Boolean(view.checkRequest);
    if (!snapshot) return;
    const editing = sourceEdit !== null;
    const onLibrary = !$('settingsLibrary').hidden;
    const pending = Object.keys(preferenceChanges()).length > 0;
    $('settingsTargetWarning').hidden = !editing || sourceEdit < 0 ||
      sameTarget(sourceDraft(settings.form), settings.originalSource);
    $('settingsPending').hidden = !pending;
    $('settingsSourcePending').hidden = !editing || onLibrary;
    cancelSource.hidden = !editing || !onLibrary;
    settingsSave.hidden = editing ? !onLibrary : !pending && (onLibrary || !$('settingsData').hidden);
    settingsSave.disabled = busy || settingsSave.hidden || (editing ? sourceEdit >= 0 && !sourceChanged(settings) : !pending);
    settingsSave.textContent = editing ? 'Save source' : 'Save preferences';
  }

  function result(view, message = '', kind = '', checks = []) {
    for (const control of view.form.querySelectorAll('[aria-errormessage]')) {
      control.removeAttribute('aria-invalid');
      control.removeAttribute('aria-errormessage');
    }
    view.checks.replaceChildren(...checks.map(({ key, level, message }, index) => {
      const item = document.createElement('li');
      const label = document.createElement('strong');
      item.id = view.checks.id + '-' + index;
      item.dataset.kind = level;
      label.textContent = checkLabels[level];
      item.append(label, message);
      const control = field(view.form, key);
      if (level === 'fail' && control instanceof HTMLElement) {
        control.setAttribute('aria-invalid', 'true');
        control.setAttribute('aria-errormessage', item.id);
      }
      return item;
    }));
    view.checks.hidden = !checks.length;
    view.feedback.dataset.kind = kind;
    view.feedback.textContent = message;
  }

  async function json(url, fallback, method, data, signal) {
    const response = await fetch(url, {
      method, signal, headers: { 'Content-Type': 'application/json', 'X-Archive': '1' }, body: JSON.stringify(data),
    }).catch(() => { throw new Error(fallback); });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) throw Object.assign(new Error(body?.error || fallback), { body, status: response.status });
    return body;
  }

  function showRemoteStatus(message) {
    for (const { remoteStatus } of [setup, settings]) {
      remoteStatus.textContent = message;
      remoteStatus.hidden = !message;
    }
  }

  function setRemotes(names) {
    for (const { remotes } of [setup, settings]) {
      remotes.replaceChildren(...names.map((name) => {
        const option = document.createElement('option');
        option.value = name.endsWith(':') ? name : name + ':';
        return option;
      }));
    }
    remotesLoaded = true;
    showRemoteStatus(names.length ? '' : 'No rclone remotes found. Add a remote in rclone before connecting.');
  }

  function discoverRemotes(view) {
    if (view === settings && sourceEditor.hidden) return;
    if (remotesLoaded || remoteDiscovery || value(view.form, 'sourceMode') !== 'rclone') return;
    showRemoteStatus('Looking for existing rclone remotes…');
    remoteDiscovery = json('/api/settings/check', 'Could not list rclone remotes.', 'POST', { mode: 'remotes' })
      .then(({ remoteNames, checks }) => {
        if (remotesLoaded) return;
        const failure = checks.find(({ level }) => level === 'fail');
        if (failure) showRemoteStatus(failure.message);
        else setRemotes(remoteNames);
      })
      .catch((error) => { if (!remotesLoaded) showRemoteStatus(error.message); })
      .finally(() => { remoteDiscovery = null; });
  }

  function cancelCheck(view) {
    view.checkRequest?.abort();
    view.checkRequest = null;
  }

  function browseFolder(view) {
    if (loading || saving || browsing) return;
    browsing = { view, folder: '', parent: '' };
    folderDialog.showModal();
    openFolder(value(view.form, 'sourceRoot'));
  }

  function closeBrowser(choose) {
    const { view, folder, request } = browsing;
    request?.abort();
    browsing = null;
    folderDialog.close();
    if (choose) {
      const input = field(view.form, 'sourceRoot');
      input.value = folder;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    }
    reconcileSources();
  }

  async function openFolder(folder) {
    browsing.request?.abort();
    const request = new AbortController();
    browsing.request = request;
    const fromList = folderList.contains(document.activeElement) || document.activeElement === $('folderUp');
    if (fromList || document.activeElement === $('folderRetry')) folderPath.focus();
    folderPath.value = folder;
    folderPath.scrollLeft = folderPath.scrollWidth;
    folderChoose.disabled = true;
    $('folderRetry').hidden = true;
    $('folderUp').disabled = !folder;
    folderList.replaceChildren();
    folderFeedback.dataset.kind = '';
    folderFeedback.textContent = folder ? 'Loading folders…' : 'Looking for drives…';
    try {
      const page = await json('/api/settings/browse-folder', 'Could not read this location. Check the path or try again.',
        'POST', { folder }, request.signal);
      if (request.signal.aborted) return;
      const previous = browsing.folder;
      browsing.folder = folderPath.value = page.folder;
      browsing.parent = page.parent;
      folderPath.scrollLeft = folderPath.scrollWidth;
      folderChoose.disabled = !page.folder;
      $('folderUp').disabled = !page.folder;
      const template = $('folderRow').content.firstElementChild;
      const fragment = document.createDocumentFragment();
      let selected;
      for (const { name, path } of page.folders) {
        const row = template.cloneNode(true);
        row.tabIndex = -1;
        row.dataset.path = path;
        row.firstElementChild.textContent = name;
        fragment.append(row);
        if (path === previous) selected = row;
      }
      selected ??= fragment.firstElementChild;
      if (selected) selected.tabIndex = 0;
      folderList.append(fragment);
      folderList.scrollTop = 0;
      folderFeedback.textContent = page.folder
        ? page.folders.length ? 'Open a subfolder or use this folder.' : 'No subfolders. Videos aren’t shown here.'
        : page.folders.length ? 'Open a drive or enter a folder path.' : 'No drives found. Enter a folder path.';
      if (fromList && document.activeElement === folderPath) (selected || folderChoose).focus();
    } catch (error) {
      if (request.signal.aborted) return;
      folderFeedback.dataset.kind = 'fail';
      folderFeedback.textContent = error.message;
      $('folderRetry').hidden = false;
    }
  }

  folderPath.addEventListener('input', () => {
    browsing.request?.abort();
    folderList.replaceChildren();
    $('folderRetry').hidden = true;
    folderChoose.disabled = true;
    $('folderUp').disabled = false;
    folderFeedback.dataset.kind = '';
    folderFeedback.textContent = 'Press Enter or Go to open this path.';
  });
  $('folderForm').addEventListener('submit', (event) => {
    event.preventDefault();
    openFolder(folderPath.value.trim());
  });
  $('folderRetry').addEventListener('click', () => openFolder(folderPath.value.trim()));
  $('folderDrives').addEventListener('click', () => openFolder(''));
  $('folderUp').addEventListener('click', () => openFolder(folderPath.value === browsing.folder ? browsing.parent : browsing.folder));
  folderList.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (button) openFolder(button.dataset.path);
  });
  folderList.addEventListener('keydown', (event) => {
    const next = { ArrowUp: event.target.previousElementSibling, ArrowDown: event.target.nextElementSibling,
      Home: folderList.firstElementChild, End: folderList.lastElementChild }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    if (!next) return;
    event.target.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  });
  folderChoose.addEventListener('click', () => closeBrowser(true));
  $('folderCancel').addEventListener('click', () => closeBrowser(false));
  folderDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeBrowser(false);
  });

  async function checkSource(view) {
    if (saving || view.checkRequest || browsing) return;
    const request = new AbortController();
    view.checkRequest = request;
    const source = sourceDraft(view.form);
    result(view, 'Checking the library source…');
    updateActions();
    try {
      const { remoteNames, checks } = await json('/api/settings/check', 'Could not check the library source.', 'POST', source, request.signal);
      if (request.signal.aborted) return;
      if (source.sourceMode === 'rclone' && (remoteNames.length || !checks.some(({ key, level }) => key === 'rclone' && level === 'fail'))) {
        setRemotes(remoteNames);
      }
      const kind = checks.some(({ level }) => level === 'fail') ? 'fail' : checks.some(({ level }) => level === 'warn') ? 'warn' : 'ok';
      const summary = { fail: 'Source check failed.', warn: 'Source checked with warnings.', ok: 'Source check passed.' };
      result(view, summary[kind], kind, checks);
    } catch (error) {
      if (request.signal.aborted) return;
      result(view, error.message, 'fail', error.body?.checks);
    } finally {
      if (!request.signal.aborted) {
        view.checkRequest = null;
        updateActions();
        if (document.activeElement === document.body || document.activeElement === view.check) focusFeedback(view);
      }
    }
  }

  function focusFeedback(view) {
    if (view.feedback.getClientRects().length &&
      (view === settings ? settingsPanel.open : !document.querySelector('dialog[open]'))) view.feedback.focus();
  }

  function browserLabel(machine) {
    if (machine.browserMode === 'custom') return `Custom app window · ${machine.browserPath}`;
    return machine.browserMode === 'system' ? 'System browser tab' : 'Detected browser app window';
  }

  function accept(next, pending, resetSetup = false) {
    const first = !snapshot;
    const focused = document.activeElement;
    const moveToLibrary = !setupView.hidden && next.configured && !document.querySelector('dialog[open]');
    if (first || resetSetup || snapshot.configured !== next.configured) {
      cancelCheck(setup);
      fillSource(setup, next.configured ? undefined : next.saved);
      setup.originalSource = sourceDraft(setup.form);
      updateFields(setup);
      result(setup);
    }
    snapshot = next;
    fillSettings(pending);
    $('settingsRetry').hidden = $('setupReload').hidden = $('setupRetry').hidden = true;
    window.ArchivePrefs.apply(snapshot.prefs);
    $('setupLoading').hidden = true;
    setupView.hidden = snapshot.configured;
    libraryMain.hidden = !snapshot.configured;
    for (const id of ['searchForm', 'chkBlur', 'btnRescan']) $(id).hidden = !snapshot.configured;
    for (const id of ['setupConfigError', 'settingsConfigError']) {
      $(id).textContent = snapshot.configError;
      $(id).hidden = !snapshot.configError;
    }
    $('settingsBrowserSummary').hidden = !snapshot.nextLaunchRequired;
    $('settingsActiveBrowser').textContent = browserLabel(snapshot.active);
    $('settingsSavedBrowser').textContent = browserLabel(snapshot.saved);
    $('vlcAvailability').textContent = snapshot.vlcAvailable ? 'VLC is available.' : 'VLC not found. Enter the full path to vlc.exe to use it.';
    updateActions();
    if (!snapshot.configured) {
      discoverRemotes(setup);
      if (focused === $('setupRetry') || first && focused === document.body && !document.querySelector('dialog[open]')) $('setupTitle').focus();
    } else if (moveToLibrary || focused === $('setupRetry')) $('libraryTitle').focus();
  }

  function setupDirty() {
    return snapshot && !snapshot.configured && sourceChanged(setup);
  }

  function offerReload() {
    $('settingsRetry').hidden = false;
    $('settingsRetry').textContent = snapshot ? 'Reload sources' : 'Retry loading settings';
    $('setupReload').hidden = !snapshot;
    if (snapshot && latestRevision > snapshot.sourceRevision) {
      for (const view of [setup, settings]) {
        if (!view.feedback.textContent) result(view, 'Library sources changed in another window. Reload to see the latest list.', 'warn');
      }
    }
  }

  function reconcileSources() {
    if (!snapshot || saving || loading || !(latestRevision > snapshot.sourceRevision)) return;
    if (browsing || confirmation.open || sourceEdit !== null || setupDirty() ||
        settingsPanel.open && Object.keys(preferenceChanges()).length) {
      offerReload();
      return;
    }
    loadSettings();
  }

  function reloadSources() {
    if (setupDirty() || sourceEdit !== null && sourceChanged(settings)) {
      confirmChange('Reload sources?', 'This discards unsaved folder and remote changes. Your other preferences will stay as they are.',
        'Discard and reload', loadSettings);
    } else loadSettings();
  }

  function loadSettings() {
    if (loading || saving) return;
    $('setupLoadingMessage').textContent = 'Loading your library settings…';
    const restoreFocus = settingsPanel.contains(document.activeElement);
    cancelCheck(settings);
    result(settings, 'Loading settings…');
    loading = json('/api/settings', 'Could not load settings.')
      .then((next) => {
        const pending = settingsPanel.open && snapshot ? preferenceChanges() : undefined;
        accept(next, pending, true);
        result(settings);
      })
      .catch((error) => {
        if (!snapshot) {
          $('setupLoadingMessage').textContent = error.message;
          $('setupRetry').hidden = false;
        } else if (!snapshot.configured) result(setup, error.message, 'fail');
        result(settings, error.message, 'fail');
        offerReload();
      })
      .finally(() => {
        loading = null;
        updateActions();
        if (restoreFocus && settingsPanel.open && document.activeElement === document.body) {
          settingsPanel.querySelector('[aria-selected="true"]').focus();
        }
        if ($('settingsRetry').hidden) reconcileSources();
      });
    updateActions();
  }

  function saveSources(sources, message, index, action) {
    const patch = { machine: { sources } };
    const commit = () => save(settings, patch, message, Math.min(index, sources.length - 1), action === 'toggle' ? action : 'edit');
    const source = snapshot.saved.sources[index];
    const disable = action === 'toggle' && source.enabled;
    const repoint = action === 'edit' && !sameTarget(sources[index], source);
    if (!disable && !repoint && action !== 'remove') return commit();

    const impact = sourceStatuses.get(source.id)?.impact;
    if (!impact) return result(settings, 'Waiting for index details. Try again in a moment.', 'warn');
    if (disable && !impact.heavy) return commit();
    const { videos, files, durationMs, heavy, token } = impact;
    const actionLabel = disable ? 'Disable source' : repoint ? 'Change location' : 'Remove source';
    const target = sourceTarget(source);
    const seconds = Math.ceil(durationMs / 1000);
    const duration = seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
    const details = `${count(videos, 'video')} · ${count(files, 'file')}` + (seconds ? ` · Longest scan: ${duration}` : '');
    const indexed = sourceStatuses.get(source.id).scannedAt && videos > 0;
    const effect = disable ? 'Archive hides these videos but keeps the saved index. Checking this source again when you enable it may take a while.'
      : !indexed ? 'Archive removes this source from the library.'
      : 'Archive removes this source from the library and clears its index unless you keep it.' +
        (heavy ? ' Rebuilding the index can take a long time.' : '');
    const text = `${target}\n${details}\n\n` + (repoint ? `New location: ${sourceTarget(sources[index])}\n\n` : '') +
      `${effect} Your files and favorites are not deleted.`;
    confirmChange(actionLabel + '?', text, actionLabel, (keep) => {
      patch.confirmSource = token;
      if (keep) patch.retainSourceId = source.id;
      commit();
    }, !disable && indexed ? heavy : undefined);
  }

  function submit(view) {
    if (loading || saving || !snapshot || browsing || view === settings && settingsSave.disabled) return;
    if (view === settings && sourceEdit === null) return save(settings, preferenceChanges(), 'Preferences saved.');
    const draft = sourceDraft(view.form);
    const checks = [];
    if (!sourceTarget(draft)) {
      const remote = draft.sourceMode === 'rclone';
      checks.push({ key: remote ? 'remote' : 'sourceRoot', level: 'fail',
        message: remote ? 'Enter an rclone remote.' : 'Choose a folder or enter a path.' });
    }
    if (draft.sourceMode === 'rclone' && !/^[A-Z]:$/.test(draft.driveLetter)) {
      checks.push({ key: 'driveLetter', level: 'fail', message: 'Enter a drive letter, such as X:.' });
    }
    if (checks.length) {
      cancelCheck(view);
      result(view, 'Complete the source fields.', 'fail', checks);
      updateActions();
      field(view.form, checks[0].key).focus();
      return;
    }
    if (view === setup) {
      const machine = { ...changed(draft, setup.originalSource), sourceMode: draft.sourceMode };
      return save(setup, { machine }, 'Library connected.');
    }
    const sources = snapshot.saved.sources.slice();
    const adding = sourceEdit === -1;
    const index = adding ? sources.length : sourceEdit;
    sources[index] = { ...draft, enabled: sources[index]?.enabled ?? true };
    return saveSources(sources, adding ? 'Source added.' : 'Source updated.', index, adding ? 'add' : 'edit');
  }

  async function save(view, patch, message, index, action) {
    const sourceSave = view === setup || index !== undefined;
    if (sourceSave) patch.sourceRevision = snapshot.sourceRevision;
    const pending = sourceSave && settingsPanel.open ? preferenceChanges() : undefined;
    cancelCheck(view);
    saving = true;
    const connecting = view === setup || sourceEdit !== null;
    const fallback = connecting ? 'Could not connect the library.' : 'Could not save settings.';
    result(view, connecting ? 'Checking and saving the source…' : 'Saving changes…');
    updateActions();
    let saved = false;
    try {
      accept(await json('/api/settings', fallback, 'PATCH', patch), pending);
      saved = true;
      if (view === setup) {
        $('connectedNotice').textContent = message;
        setTimeout(() => { $('connectedNotice').textContent = ''; }, 6000);
      } else {
        if (!sourceSave && snapshot.nextLaunchRequired) message += ' Browser changes apply next time you open Archive.';
        result(view, message, 'ok');
      }
    } catch (error) {
      if (!sourceSave && error.body?.saved) accept(error.body, { prefs: patch.prefs });
      const conflict = sourceSave && error.status === 409;
      if (conflict) offerReload();
      if (error.body?.remoteNames?.length) setRemotes(error.body.remoteNames);
      const retry = conflict && patch.confirmSource ? ' Reload sources and check the latest counts before trying again.' : '';
      result(view, error.message + retry, 'fail', error.body?.checks);
    } finally {
      saving = false;
      updateActions();
      if (saved && view === settings && sourceSave) focusSource(index, action);
      else if (view === settings || !snapshot.configured) focusFeedback(view);
      if (saved) reconcileSources();
    }
  }

  for (const view of [setup, settings]) {
    view.check.addEventListener('click', () => checkSource(view));
    view.browse.addEventListener('click', () => browseFolder(view));
    view.form.addEventListener('submit', (event) => {
      event.preventDefault();
      submit(view);
    });
    view.form.addEventListener('input', (event) => {
      cancelCheck(view);
      result(view);
      updateFields(view);
      if (event.target.name === 'sourceMode') discoverRemotes(view);
      if (event.target.name === 'player' && event.target.value === 'vlc') $('vlcSettings').open = true;
      updateActions();
    });
  }

  function selectTab(tab) {
    for (const item of tabs) {
      const selected = item === tab;
      item.setAttribute('aria-selected', String(selected));
      item.tabIndex = selected ? 0 : -1;
      $(item.getAttribute('aria-controls')).hidden = !selected;
    }
    settingsBody.scrollTop = 0;
    if (tab === tabs[0] && snapshot) discoverRemotes(settings);
    if (tab.id === 'settingsDataTab') refreshData();
    updateActions();
  }

  for (const tab of tabs) tab.addEventListener('click', () => selectTab(tab));
  settingsPanel.querySelector('[role="tablist"]').addEventListener('keydown', (event) => {
    const index = tabs.indexOf(event.target);
    if (index === -1) return;
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1)
      : step ? tabs[(index + step + tabs.length) % tabs.length] : null;
    if (!next) return;
    event.preventDefault();
    selectTab(next);
    next.focus();
  });

  function openSettings(tab) {
    if (saving || browsing || confirmation.open || $('privacyCover').open) return;
    if (settingsPanel.open) {
      selectTab(tab);
      tab.focus();
      return;
    }
    if (snapshot) {
      fillSettings();
      if ($('settingsRetry').hidden) result(settings);
    }
    selectTab(tab);
    settingsPanel.showModal();
    settingsButton.setAttribute('aria-expanded', 'true');
    if (tab !== tabs[0]) tab.focus();
    if (!snapshot) loadSettings();
  }
  settingsButton.addEventListener('click', () => openSettings(tabs[0]));
  window.addEventListener('archive:settings', ({ detail }) => openSettings(detail === 'playback' ? tabs[1] : tabs[0]));
  function closeSettings() {
    if (saving) return;
    if (snapshot && (sourceEdit !== null && sourceChanged(settings) || Object.keys(preferenceChanges()).length)) {
      confirmChange('Discard unsaved changes?', 'Your last saved settings will stay in effect.', 'Discard', () => settingsPanel.close());
    } else settingsPanel.close();
  }

  $('settingsDone').addEventListener('click', closeSettings);
  $('settingsSourcePending').addEventListener('click', () => {
    selectTab(tabs[0]);
    sourceEditorTitle.focus();
  });
  settingsPanel.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (saving || loading) return;
    if (sourceEdit !== null && !$('settingsLibrary').hidden) cancelEdit();
    else closeSettings();
  });
  settingsPanel.addEventListener('close', () => {
    cancelCheck(settings);
    setSourceEditor(null);
    settingsButton.setAttribute('aria-expanded', 'false');
    reconcileSources();
  });
  $('setupRetry').addEventListener('click', loadSettings);
  $('setupReload').addEventListener('click', reloadSources);
  $('settingsRetry').addEventListener('click', reloadSources);

  function renderReviews(sources) {
    if (!reviews.length && !sources.some((source) => source.review)) return;
    const pending = sources.filter((source) => source.review);
    reviewList.disabled = saving || scanBusy;
    $('catalogReviewBusy').hidden = !scanBusy;
    if (pending.length === reviews.length && pending.every(({ id, review }, index) =>
      reviews[index].id === id && reviews[index].review.token === review.token)) return;

    const focused = reviewPanel.contains(document.activeElement);
    reviews = pending;
    reviewPanel.hidden = !pending.length;
    reviewError.textContent = '';
    const template = $('catalogReviewRow').content.firstElementChild;
    reviewList.replaceChildren(...pending.map((source) => {
      const { sourceLabel, review: { missing, previous, found } } = source;
      const row = template.cloneNode(true);
      row.querySelector('[data-review-source]').textContent = sourceLabel;
      row.querySelector('[data-review-counts]').textContent =
        `${missing.toLocaleString()} of ${count(previous, 'indexed file')} missing or changed. ${count(found, 'file')} found.`;
      for (const button of row.querySelectorAll('button')) {
        button.setAttribute('aria-label', `${button.textContent}: ${sourceLabel}`);
        button.addEventListener('click', () => {
          const action = button.dataset.reviewAction;
          if (action === 'keep') return decideReview(source, action);
          const text = `Archive will scan ${sourceLabel} again. It will remove ${count(missing, 'entry', 'entries')} ` +
            'from the index only if the same files are still missing or changed. No files will be deleted.';
          confirmChange('Remove missing entries?', text, 'Recheck and remove', () => decideReview(source, action));
        });
      }
      return row;
    }));
    if (focused) $(pending.length ? 'catalogReviewTitle' : 'libraryTitle').focus();
  }

  async function decideReview({ id, review }, action) {
    if (saving || scanBusy || sourceStatuses.get(id)?.review?.token !== review.token) {
      reviewError.textContent = 'The scan changed. Check the latest results before deciding.';
      return;
    }
    clearNotice();
    reviewError.textContent = '';
    $('catalogReviewTitle').focus({ preventScroll: true });
    saving = $('btnRescan').disabled = true;
    updateActions();
    try {
      await json('/api/catalog/review', 'Could not save this decision. Try again.', 'POST', { sourceId: id, token: review.token, action });
    } catch (error) {
      reviewError.textContent = error.message;
    } finally {
      saving = $('btnRescan').disabled = false;
      updateActions();
      reconcileSources();
    }
  }

  function storageBlock() {
    if (scanBusy || jobsRunning) return 'Archive is busy. Select Refresh when it finishes.';
    if (!storage) return '';
    if (latestRevision > storage.sourceRevision || libraryRevision > storage.libraryRevision) {
      return 'The library changed. Refresh local storage before making changes.';
    }
    return storage.paused ? 'Archive can’t check which files are still in use. Cleanup is paused. Refresh to try again.' : '';
  }

  function updateDataActions() {
    const busy = loadingBackups || saving || !!loading;
    backupRefresh.disabled = busy;
    backupSelect.disabled = busy || !backupList?.backups.length;
    const reason = !snapshot || backupSelect.disabled ? ''
      : !snapshot.saved.sources.length ? 'Add the original folder or remote before restoring its video list.'
      : scanBusy ? 'Wait for the scan to finish before restoring.'
      : latestRevision > backupList.sourceRevision || libraryRevision > backupList.libraryRevision
        ? 'The library changed. Refresh the backup list before restoring.' : '';
    backupRestore.disabled = backupSelect.disabled || loadingStorage || !snapshot || !!reason;
    const hint = $('catalogBackupBusy');
    if (hint.textContent !== reason) hint.textContent = reason;

    storageRefresh.disabled = storageOpen.disabled = loadingStorage || saving || !!loading;
    const blocked = storageBlock();
    if (storageBusy.textContent !== blocked) storageBusy.textContent = blocked;
    retainedControls.disabled = busy || loadingStorage || !storage || !!blocked;
    const eligible = storage?.eligible;
    const empty = eligible && !eligible.thumbnails.files && !eligible.temporary.files;
    storageClean.disabled = retainedControls.disabled || empty;
    $('storageEmpty').hidden = !empty || !!blocked;
  }

  function refreshData() {
    return Promise.all([loadBackups(), loadStorage()]);
  }

  function formatBytes(size) {
    if (size >= 1073741824) return `${(size / 1073741824).toFixed(1)} GB`;
    if (size >= 1048576) return `${(size / 1048576).toFixed(1)} MB`;
    return size >= 1024 ? `${Math.round(size / 1024)} KB` : `${size} B`;
  }

  function fileTotals({ files, bytes }) {
    return `${count(files, 'file')} · ${count(bytes, 'byte')}` + (bytes >= 1024 ? ` (${formatBytes(bytes)})` : '');
  }

  function renderStorage(report) {
    const { bytes, eligible, lastCleanup, retained } = report;
    $('settingsStorageWarnings').textContent = report.warnings.join(' ');
    let total = 0;
    for (const cell of $('storageBreakdown').querySelectorAll('[data-size]')) {
      const size = bytes[cell.dataset.size];
      cell.textContent = formatBytes(size);
      cell.title = count(size, 'byte');
      total += size;
    }
    $('storageTotal').textContent = formatBytes(total);
    $('storageTotal').title = count(total, 'byte');
    $('storageLastCleanup').textContent = 'Last cleanup: ' + (lastCleanup === null ? 'None yet' : scanDate.format(lastCleanup));
    $('storageThumbnails').textContent = 'Thumbnails for videos unlisted for at least 30 days: ' + fileTotals(eligible.thumbnails);
    $('storageTemporary').textContent = 'Leftover temporary files at least 24 hours old: ' + fileTotals(eligible.temporary);

    const template = $('storageRetainedRow').content.firstElementChild;
    const empty = $('storageRetainedEmpty');
    empty.hidden = retained.length > 0;
    empty.textContent = report.paused ? 'Saved lists may be unavailable.' : 'No lists kept.';
    $('storageRetained').replaceChildren(...retained.map(({ id, label, files, videos, scannedAt }) => {
      const row = template.cloneNode(true);
      const details = `${count(videos, 'video')} · ${count(files, 'file')}` +
        (scannedAt ? ' · Last scanned ' + scanDate.format(scannedAt) : '');
      row.querySelector('strong').textContent = label;
      row.querySelector('p').textContent = details;
      const discard = row.querySelector('button');
      discard.setAttribute('aria-label', 'Discard list: ' + label);
      discard.addEventListener('click', () => confirmDiscard(report, id, label, details));
      return row;
    }));
  }

  function confirmDiscard(report, sourceId, label, details) {
    const { sourceRevision, libraryRevision } = report;
    const text = `${label}\n${details}\n\nIf you add this source again, Archive will scan it from scratch. ` +
      'Only the list will be removed. Your videos, favorites, tags and history won’t change.';
    confirmChange('Discard this video list?', text, 'Discard list', () => changeData(storageFeedback, 'Discarding list…', async () => {
      await json('/api/storage/discard', 'Could not discard this video list.', 'POST', { sourceId, sourceRevision, libraryRevision });
      return { message: 'Video list discarded.' };
    }, report));
  }

  storageClean.addEventListener('click', () => {
    const report = storage;
    const { thumbnails, temporary } = report.eligible;
    const total = fileTotals({ files: thumbnails.files + temporary.files, bytes: thumbnails.bytes + temporary.bytes });
    const text = `${$('storageThumbnails').textContent}\n${$('storageTemporary').textContent}\n\n` +
      `Total: ${total}.\nOnly these files will be removed. Your videos, favorites, tags and history won’t change.`;
    confirmChange('Clean up local storage?', text, 'Clean up', () => changeData(storageFeedback, 'Cleaning up…', async () => {
      const removed = await json('/api/storage/clean', 'Could not clean up local storage.', 'POST', { token: report.token });
      const failed = removed.failed ? ` Could not remove ${count(removed.failed, 'file')}.` : '';
      return { message: `Removed ${fileTotals(removed)}.${failed}`, failed: removed.failed };
    }, report));
  });

  async function loadStorage() {
    if (loadingStorage) return;
    loadingStorage = true;
    storageFeedback.dataset.kind = '';
    storageFeedback.textContent = 'Checking local storage…';
    updateDataActions();
    try {
      storage = await json('/api/storage', 'Could not load local storage. Try Refresh.');
      renderStorage(storage);
      storageFeedback.textContent = '';
    } catch (error) {
      storage = null;
      storageFeedback.dataset.kind = 'fail';
      storageFeedback.textContent = error.message;
    } finally {
      $('storageDetails').hidden = !storage;
      loadingStorage = false;
      updateDataActions();
    }
  }

  storageRefresh.addEventListener('click', async () => {
    await loadStorage();
    if (document.activeElement === document.body) storageRefresh.focus();
  });
  storageOpen.addEventListener('click', async () => {
    loadingStorage = true;
    updateDataActions();
    storageFeedback.dataset.kind = '';
    storageFeedback.textContent = 'Opening data folder…';
    try {
      await json('/api/storage/open', 'Could not open the data folder.', 'POST', {});
      storageFeedback.textContent = 'Data folder opened.';
    } catch (error) {
      storageFeedback.dataset.kind = 'fail';
      storageFeedback.textContent = error.message;
    } finally {
      loadingStorage = false;
      updateDataActions();
      if (document.activeElement === document.body) storageOpen.focus();
    }
  });

  async function loadBackups() {
    if (loadingBackups) return;
    loadingBackups = true;
    backupList = null;
    backupFeedback.textContent = '';
    backupSelect.replaceChildren(new Option('Loading backups…', ''));
    updateDataActions();
    try {
      backupList = await json('/api/catalog/backups', 'Could not load video list backups. Select Refresh to try again.');
      const reasons = { daily: 'Daily backup', remove: 'Before removing a source or list', prune: 'Before updating the list',
        restore: 'Before restore', upgrade: 'Before upgrading the library' };
      const options = backupList.backups.map(({ name, createdAt, reason, size }) =>
        new Option(`${new Date(createdAt).toLocaleString()} · ${reasons[reason]} · ${formatBytes(size)}`, name));
      backupSelect.replaceChildren(...(options.length ? options : [new Option('No video list backups yet', '')]));
    } catch (error) {
      backupSelect.replaceChildren(new Option('Backups unavailable', ''));
      backupFeedback.dataset.kind = 'fail';
      backupFeedback.textContent = error.message;
    } finally {
      loadingBackups = false;
      updateDataActions();
    }
  }

  backupRefresh.addEventListener('click', loadBackups);
  backupRestore.addEventListener('click', () => {
    const { sourceRevision, libraryRevision } = backupList;
    const { value: name, text } = backupSelect.selectedOptions[0];
    confirmChange('Restore this video list?', `${text}\n\nArchive will replace the list for every source in both your library and this backup, even disabled sources. ` +
      'Newer videos may disappear from the list until you rescan.\n\nYour files, favorites, tags, history and settings won’t change.',
    'Restore list', () => changeData(backupFeedback, 'Restoring video list…', async () => {
      const selection = { name, sourceRevision, libraryRevision };
      const { restored } = await json('/api/catalog/restore', 'Could not restore this video list.', 'POST', selection);
      return { message: `Restored the video list for ${count(restored, 'source')}. Choose Rescan in Library to check for changes.` };
    }));
  });

  async function changeData(feedback, progress, submit, report) {
    const blocked = report && (report !== storage ? 'Local storage changed. Check the latest details.' : storageBlock());
    if (blocked || saving || loading || loadingStorage || loadingBackups || scanBusy) {
      feedback.dataset.kind = 'warn';
      feedback.textContent = blocked || 'Archive is busy. Wait for it to finish, then refresh.';
      feedback.focus();
      return;
    }
    saving = true;
    $('curationActions').inert = settingsPanel.querySelector('[role="tablist"]').inert = true;
    clearNotice();
    updateActions();
    feedback.dataset.kind = '';
    feedback.textContent = progress;
    try {
      const { message, failed } = await submit();
      await refreshData();
      if (failed && !feedback.dataset.kind) feedback.dataset.kind = 'warn';
      feedback.textContent = [message, feedback.textContent].filter(Boolean).join(' ');
    } catch (error) {
      if (error.status === 409) await refreshData();
      feedback.dataset.kind = 'fail';
      feedback.textContent = error.message + (error.status === 409 ? ' Check the latest details before trying again.' : '');
    } finally {
      saving = false;
      $('curationActions').inert = settingsPanel.querySelector('[role="tablist"]').inert = false;
      updateActions();
      if (!$('settingsData').hidden && !$('privacyCover').open) feedback.focus();
      reconcileSources();
    }
  }

  window.addEventListener('archive:status', ({ detail }) => {
    sourceStatuses = new Map(detail.sources.map((source) => [source.id, source]));
    scanBusy = ['starting', 'scanning', 'stopping'].includes(detail.scan.state);
    jobsRunning = detail.busy?.length > 0;
    renderReviews(detail.sources);
    if (notice && (detail.sourceRevision !== latestRevision || detail.scan.state !== notice.state ||
      notice.state === 'review' && !reviews.length)) clearNotice();
    latestRevision = detail.sourceRevision;
    libraryRevision = detail.libraryRevision;
    if (settingsPanel.open && !$('settingsData').hidden) updateDataActions();
    reconcileSources();
    if (settingsPanel.open && !loading) updateSourceStatuses();
  });
  window.addEventListener('archive:prefs', ({ detail }) => {
    if (!snapshot || detail === snapshot.prefs) return;
    for (const key of prefsKeys) {
      if (value(settings.form, key) === snapshot.prefs[key]) setValue(settings.form, key, detail[key]);
    }
    snapshot.prefs = detail;
    updateActions();
  });

  // Keep scan notices separate from form feedback and wait out the privacy cover or a nested dialog.
  let notice;
  let noticeTimer;
  function clearNotice() {
    clearTimeout(noticeTimer);
    notice = null;
    $('settingsNotice').textContent = '';
    $('scanNotice').textContent = '';
  }

  function showNotice() {
    if (!notice) return;
    clearTimeout(noticeTimer);
    const target = settingsPanel.open ? $('settingsNotice') : $('scanNotice');
    const blocked = document.hidden || document.querySelector('dialog[open]:not(#settingsPanel)') ||
      (!settingsPanel.open && document.body.classList.contains('player-open'));
    for (const area of [$('settingsNotice'), $('scanNotice')]) {
      if (area !== target || blocked) area.textContent = '';
    }
    if (blocked) return;
    target.dataset.kind = notice.kind;
    target.textContent = notice.message;
    noticeTimer = setTimeout(clearNotice, notice.kind === 'warn' ? 12000 : 8000);
  }

  const noticeObserver = new MutationObserver(showNotice);
  for (const dialog of document.querySelectorAll('dialog')) noticeObserver.observe(dialog, { attributeFilter: ['open'] });
  noticeObserver.observe(document.body, { attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', showNotice);
  window.addEventListener('archive:notice', ({ detail }) => {
    notice = detail;
    showNotice();
  });

  const copyDiagnostics = $('btnCopyDiagnostics');
  copyDiagnostics.addEventListener('click', async () => {
    const feedback = $('diagnosticsFeedback');
    const manual = $('diagnosticsText');
    copyDiagnostics.disabled = true;
    manual.hidden = true;
    feedback.dataset.kind = '';
    feedback.textContent = 'Preparing diagnostics…';
    try {
      const data = await json('/api/diagnostics', 'Could not load diagnostics.');
      const text = JSON.stringify(data, null, 2);
      try {
        await navigator.clipboard.writeText(text);
        feedback.textContent = 'Diagnostics copied.';
      } catch (_) {
        feedback.textContent = 'Clipboard unavailable. Select the diagnostics below and press Ctrl+C.';
        manual.value = text;
        manual.hidden = false;
        if ($('statusPanel').open) { manual.focus(); manual.select(); }
      }
    } catch (error) {
      feedback.dataset.kind = 'fail';
      feedback.textContent = error.message;
    } finally {
      copyDiagnostics.disabled = false;
      if ($('statusPanel').open && document.activeElement === document.body) copyDiagnostics.focus();
    }
  });

  loadSettings();
})();
