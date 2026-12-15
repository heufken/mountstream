(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const settingsPanel = $('settingsPanel');
  const settingsButton = $('btnSettings');
  const settingsSave = $('settingsSave');
  const settingsBody = settingsPanel.querySelector('.settings-body');
  const tabs = [...settingsPanel.querySelectorAll('[role="tab"]')];
  const libraryMain = $('libraryMain');
  const setupView = $('setupView');
  const prefsKeys = ['blur', 'hoverScrub', 'autoplayNext', 'showUpNext', 'player'];
  const mountLabels = {
    unconfigured: 'No library source connected.', local: 'Local source connected.',
    starting: 'Connecting to the source…', mounted: 'Managed remote connected.',
    error: 'The library source is unavailable. See Status for details.',
  };
  const checkLabels = { ok: 'Passed', warn: 'Warning', fail: 'Failed' };
  let snapshot;
  let loading;
  let saving = false;
  let mountState;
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
      browse: fields.querySelector('[data-browse-folder]'), folderFeedback: fields.querySelector('[data-folder-feedback]'),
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

  function machineDraft(form) {
    const remote = value(form, 'remote');
    const driveLetter = value(form, 'driveLetter');
    const source = {
      sourceMode: value(form, 'sourceMode'), sourceRoot: value(form, 'sourceRoot'),
      remote: remote && !remote.includes(':') ? remote + ':' : remote,
      driveLetter: /^[a-z]:?$/i.test(driveLetter) ? driveLetter[0].toUpperCase() + ':' : driveLetter,
      diskCache: value(form, 'diskCache'),
    };
    return form === setup.form ? source : {
      ...source, browserMode: value(form, 'browserMode'), browserPath: value(form, 'browserPath'), vlcPath: value(form, 'vlcPath'),
    };
  }

  function sourceDraft({ sourceMode, sourceRoot, remote, driveLetter, diskCache }) {
    return sourceMode === 'rclone' ? { sourceMode, remote, driveLetter, diskCache } : { sourceMode, sourceRoot };
  }

  function changed(draft, baseline) {
    return Object.fromEntries(Object.entries(draft).filter(([key, current]) => current !== baseline[key]));
  }

  function changes() {
    const draft = machineDraft(settings.form);
    const source = changed(sourceDraft(draft), settings.baseline);
    if (Object.keys(source).length && draft.sourceMode !== snapshot.saved.sourceMode) source.sourceMode = draft.sourceMode;
    const machine = {
      ...source, ...changed({ browserMode: draft.browserMode, vlcPath: draft.vlcPath,
        ...(draft.browserMode === 'custom' ? { browserPath: draft.browserPath } : {}) }, settings.baseline),
    };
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

  function fill(view) {
    const { form } = view;
    const { saved, prefs } = snapshot;
    for (const key of ['sourceRoot', 'remote', 'driveLetter', 'diskCache']) setValue(form, key, saved[key]);
    setValue(form, 'sourceMode', saved.sourceMode === 'rclone' ? 'rclone' : 'local');
    if (view === settings) {
      for (const key of ['browserMode', 'browserPath', 'vlcPath']) setValue(form, key, saved[key]);
      for (const key of prefsKeys) setValue(form, key, prefs[key]);
    }
    view.baseline = machineDraft(form);
    updateFields(view);
  }

  function updateActions() {
    const busy = saving || Boolean(loading);
    setup.controls.disabled = busy;
    settings.controls.disabled = busy || !snapshot;
    $('setupRetry').disabled = Boolean(loading);
    $('settingsRetry').disabled = Boolean(loading);
    const browsing = Boolean(setup.folderRequest || settings.folderRequest);
    setup.form.querySelector('[type="submit"]').disabled = busy || browsing;
    for (const view of [setup, settings]) {
      view.check.disabled = busy || browsing || Boolean(view.checkRequest);
      if (browsing) view.browse.setAttribute('aria-disabled', 'true');
      else view.browse.removeAttribute('aria-disabled');
    }
    if (!settings.baseline) return;
    const { machine, prefs } = changes();
    settingsSave.disabled = busy || browsing || !(machine || prefs);
    settingsSave.textContent = !snapshot.configured && machine?.sourceMode ? 'Connect & scan' : 'Save changes';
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
    const response = await fetch(url, method && {
      method, signal, headers: { 'Content-Type': 'application/json', 'X-Archive': '1' }, body: JSON.stringify(data),
    }).catch(() => { throw new Error(fallback); });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) throw Object.assign(new Error(body?.error || fallback), { body });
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

  async function browseFolder(view) {
    if (loading || saving || setup.folderRequest || settings.folderRequest) return;
    const request = new AbortController();
    const input = field(view.form, 'sourceRoot');
    const feedback = view.folderFeedback;
    view.folderRequest = request;
    feedback.dataset.kind = '';
    feedback.textContent = 'Choose a folder in the Windows dialog…';
    updateActions();
    try {
      const { folder } = await json('/api/settings/browse-folder', 'Could not open the folder picker. Enter the path instead.',
        'POST', undefined, request.signal);
      if (request.signal.aborted) return;
      feedback.textContent = '';
      if (folder !== null) {
        input.value = folder;
        cancelCheck(view);
        result(view);
        feedback.textContent = 'Folder selected.';
        if (document.activeElement === view.browse) input.focus();
      }
    } catch (error) {
      if (!request.signal.aborted) {
        feedback.dataset.kind = 'fail';
        feedback.textContent = error.message;
      }
    } finally {
      view.folderRequest = null;
      updateActions();
    }
  }

  function cancelBrowse(view) {
    view.folderRequest?.abort();
    view.folderFeedback.textContent = '';
  }

  async function checkSource(view) {
    if (saving || view.checkRequest || setup.folderRequest || settings.folderRequest) return;
    const request = new AbortController();
    view.checkRequest = request;
    const source = sourceDraft(machineDraft(view.form));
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

  function sourceLabel(machine) {
    if (machine.sourceMode === 'rclone') return `${machine.remote} on ${machine.driveLetter} · Disk cache ${machine.diskCache ? 'on' : 'off'}`;
    return machine.sourceMode === 'local' ? machine.sourceRoot : 'Not connected';
  }

  function browserLabel(machine) {
    if (machine.browserMode === 'custom') return `Custom app window · ${machine.browserPath}`;
    return machine.browserMode === 'system' ? 'System browser tab' : 'Detected browser app window';
  }

  function updateMount() {
    const state = snapshot?.configured && mountState === 'unconfigured' ? 'starting' : mountState;
    const label = mountLabels[state] || (snapshot?.configured ? 'Waiting for source status…' : mountLabels.unconfigured);
    const mount = $('settingsMountState');
    if (mount.textContent !== label) mount.textContent = label;
  }

  function accept(next) {
    const first = !snapshot;
    const focused = document.activeElement;
    const moveToLibrary = !setupView.hidden && next.configured && !document.querySelector('dialog[open]');
    const refreshSettings = first || !settingsPanel.open || !saving && !Object.keys(changes()).length;
    snapshot = next;
    if (first) fill(setup);
    if (refreshSettings) fill(settings);
    window.ArchivePrefs.apply(snapshot.prefs);
    $('setupLoading').hidden = true;
    setupView.hidden = snapshot.configured;
    libraryMain.hidden = !snapshot.configured;
    for (const id of ['searchForm', 'chkBlur', 'btnRescan']) $(id).hidden = !snapshot.configured;
    for (const id of ['setupConfigError', 'settingsConfigError']) {
      $(id).textContent = snapshot.configError;
      $(id).hidden = !snapshot.configError;
    }
    $('settingsSourceSummary').hidden = false;
    $('settingsActiveSource').textContent = sourceLabel(snapshot.active);
    $('settingsSavedSource').textContent = sourceLabel(snapshot.saved);
    $('settingsRestart').hidden = !snapshot.restartRequired;
    $('settingsBrowserSummary').hidden = false;
    $('settingsActiveBrowser').textContent = browserLabel(snapshot.active);
    $('settingsSavedBrowser').textContent = browserLabel(snapshot.saved);
    $('vlcAvailability').textContent = snapshot.vlcAvailable ? 'VLC is available.' : 'VLC was not found for the saved settings.';
    updateMount();
    updateActions();
    if (!snapshot.configured) {
      discoverRemotes(setup);
      if (focused === $('setupRetry') || first && focused === document.body && !document.querySelector('dialog[open]')) $('setupTitle').focus();
    } else if (moveToLibrary || focused === $('setupRetry')) $('libraryTitle').focus();
  }

  function loadSettings() {
    if (loading || saving) return;
    $('setupLoadingMessage').textContent = 'Loading your library settings…';
    if (!snapshot) result(settings, 'Loading settings…');
    loading = json('/api/settings', 'Could not load settings.')
      .then((next) => {
        const first = !snapshot;
        accept(next);
        $('setupRetry').hidden = true;
        $('settingsRetry').hidden = true;
        if (first) result(settings);
        if (settingsPanel.open) discoverRemotes(settings);
      })
      .catch((error) => {
        if (!snapshot) {
          $('setupLoadingMessage').textContent = error.message;
          $('setupRetry').hidden = false;
        }
        result(settings, error.message, 'fail');
        $('settingsRetry').hidden = false;
      })
      .finally(() => { loading = null; updateActions(); });
    updateActions();
  }

  async function save(view) {
    if (loading || saving || !snapshot || setup.folderRequest || settings.folderRequest ||
        view === settings && settingsSave.disabled) return;
    const source = sourceDraft(machineDraft(view.form));
    const patch = view === setup
      ? { machine: { ...changed(source, setup.baseline), sourceMode: source.sourceMode } }
      : changes();
    const connecting = !snapshot.configured && Boolean(patch.machine?.sourceMode);
    cancelCheck(setup);
    cancelCheck(settings);
    saving = true;
    const fallback = connecting ? 'Could not connect the library.' : 'Could not save settings.';
    result(view, connecting ? 'Checking and connecting your library…' : 'Saving settings…');
    updateActions();
    try {
      accept(await json('/api/settings', fallback, 'PATCH', patch));
      fill(settings);
      const reminders = [
        snapshot.restartRequired && 'Restart Archive to use the saved source settings.',
        snapshot.nextLaunchRequired && 'The browser change applies the next time you launch Archive.',
      ].filter(Boolean);
      result(view, (connecting ? 'Library source saved.' : 'Settings saved.') + (reminders.length ? ' ' + reminders.join(' ') : ''));
    } catch (error) {
      if (error.body?.saved) {
        accept(error.body);
        fill(settings);
        for (const [key, value] of Object.entries(patch.prefs || {})) setValue(settings.form, key, value);
      }
      if (error.body?.remoteNames?.length) setRemotes(error.body.remoteNames);
      result(view, error.message, 'fail', error.body?.checks);
    } finally {
      saving = false;
      updateActions();
      if (view === settings || !snapshot.configured) focusFeedback(view);
    }
  }

  for (const view of [setup, settings]) {
    view.check.addEventListener('click', () => checkSource(view));
    view.browse.addEventListener('click', () => browseFolder(view));
    view.form.addEventListener('submit', (event) => {
      event.preventDefault();
      save(view);
    });
    view.form.addEventListener('input', (event) => {
      if (event.target.name === 'sourceMode' || event.target.name === 'sourceRoot') cancelBrowse(view);
      cancelCheck(view);
      result(view);
      updateFields(view);
      if (event.target.name === 'sourceMode') discoverRemotes(view);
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
    if (settingsPanel.open) {
      selectTab(tab);
      tab.focus();
      return;
    }
    if (snapshot && !saving) {
      fill(settings);
      result(settings);
    }
    selectTab(tab);
    updateActions();
    settingsPanel.showModal();
    settingsButton.setAttribute('aria-expanded', 'true');
    if (tab !== tabs[0]) tab.focus();
    if (!snapshot) loadSettings();
  }
  settingsButton.addEventListener('click', () => openSettings(tabs[0]));
  window.addEventListener('archive:settings', ({ detail }) => openSettings(detail === 'playback' ? tabs[1] : tabs[0]));
  settingsPanel.addEventListener('close', () => {
    cancelCheck(settings);
    cancelBrowse(settings);
    settingsButton.setAttribute('aria-expanded', 'false');
  });
  $('setupRetry').addEventListener('click', loadSettings);
  $('settingsRetry').addEventListener('click', loadSettings);

  window.addEventListener('archive:status', ({ detail }) => {
    const state = detail.mount?.state;
    if (state === mountState) return;
    mountState = state;
    updateMount();
    if (snapshot && !snapshot.configured && state && state !== 'unconfigured') loadSettings();
  });
  window.addEventListener('archive:prefs', ({ detail }) => {
    if (!snapshot || detail === snapshot.prefs) return;
    for (const key of prefsKeys) {
      if (value(settings.form, key) === snapshot.prefs[key]) setValue(settings.form, key, detail[key]);
    }
    snapshot.prefs = detail;
    updateActions();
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
