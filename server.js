// Archive · server.js · added in M1
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const { loadConfig, prepareSettings, saveSettings, machineSettings } = require('./lib/config');
const { checkSettings, listDrives } = require('./lib/doctor');
const log = require('./lib/log');
const auth = require('./lib/auth');
const { createSources } = require('./lib/sources');
const { listBackups, backupFailed } = require('./lib/catalog-backups');
const { createStorage, lowSpace, DAY } = require('./lib/storage');
const { compact: compactLibrary } = require('./lib/library');
const facets = require('./lib/facets');
const store = require('./lib/state');
const media = require('./lib/media');
const previews = require('./lib/previews');
const { delay, probeHello, killChildren, statWithTimeout, withTimeout } = require('./lib/util');

const VERSION = '0.10.1';
const args = process.argv.slice(2);

let cfg = null;
let savedCfg = null;
let sources = null;
let previewDefault = false;
let vlcAvailable = false;
let settingsBusy = false;
let sourceRevision = 0;
let applyingSources = false;
const EMPTY_VIDEOS = { videos: {} };
let httpServer = null;
let shuttingDown = false;
let libraryRevision = 0;
let storage;
let diskLow = false;
let scanRevision = 0;
const mediaReads = new Map();
let playbackUntil = 0;

const startedAt = Date.now();
let lastSeen = Date.now();   // grace-period baseline: last moment a window was known to exist
let lastPingAt = 0;          // last heartbeat from a window (0 = never)
const sseClients = new Set();
const busy = new Map();      // running jobs (scan, remux...) keep the server alive
let busySeq = 0;
const shutdownHooks = [];

// Shared state that later milestones (mount, scanner) update.
const state = {
  mount: { state: 'idle', detail: 'Mount manager not started' },
  scan: { state: 'idle', detail: 'Scanner ready', phase: 'idle', done: 0, total: 0 },
};

// ---------- helpers ----------

function fatal(msg, code) {
  try { log.error(msg); } catch (_) { /* ignore */ }
  try {
    const dir = path.join(__dirname, 'data', 'logs');
    log.appendStartup(dir, msg);
  } catch (_) { /* ignore */ }
  try { console.error(msg); } catch (_) { /* ignore */ }
  log.flush().then(() => process.exit(code));
}

function ensureDirs() {
  for (const d of [cfg.dataDir, cfg.logsDir, cfg.thumbsDir, cfg.previewsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

function beginBusy(name) {
  const id = ++busySeq;
  busy.set(id, name);
  return () => busy.delete(id);
}

function onShutdown(fn) { shutdownHooks.push(fn); }

function windowOpen() {
  return sseClients.size > 0 || (lastPingAt > 0 && Date.now() - lastPingAt < 25000);
}

function configured() { return !cfg.configError && cfg.sources.length > 0; }

function getLibrary() { return sources?.getLibrary() || EMPTY_VIDEOS; }

function preferences() {
  const prefs = store.get().prefs;
  return {
    ...prefs,
    blur: prefs.blur ?? !!cfg.privacy.blurThumbsByDefault,
    hoverScrub: prefs.hoverScrub ?? previewDefault,
    autoplayNext: prefs.autoplayNext ?? true,
    showUpNext: prefs.showUpNext ?? false,
    player: prefs.player ?? 'built-in',
  };
}

function syncPreferences() {
  const enabled = preferences().hoverScrub;
  if (!enabled && cfg.hoverScrub) previews.cancel();
  cfg.hoverScrub = enabled;
  broadcast('status', statusSnapshot());
}

function statusSnapshot() {
  const upgrade = sources?.upgradeSource;
  const now = Date.now();
  return {
    app: 'archive',
    version: VERSION,
    pid: process.pid,
    node: process.version,
    port: cfg.port,
    startedAt,
    uptimeSec: Math.round((now - startedAt) / 1000),
    graceSeconds: cfg.graceSeconds,
    window: { connected: sseClients.size, recentPing: lastPingAt > 0 && now - lastPingAt < 25000 },
    busy: Array.from(busy.values()),
    mount: state.mount,
    scan: state.scan,
    sources: sources?.sourceStatus() || [],
    catalogAvailable: !!sources?.hasCachedCatalog || state.mount.state === 'disabled',
    catalogUpgrade: upgrade
      ? { kind: upgrade.sourceMode, source: upgrade.remote || upgrade.sourceRoot } : null,
    libraryRevision, sourceRevision,
    previews: previews.status(),
    state: store.status(),
    privacy: cfg ? cfg.privacy : null,
    configured: configured(),
    prefs: preferences(),
    vlcAvailable,
    logCounts: log.counts(),
    storageWarnings: storageWarnings(),
  };
}

function sendEvent(res, event, data) {
  try { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (_) { /* client gone */ }
}

function broadcast(event, data) {
  for (const res of sseClients) sendEvent(res, event, data);
}

// ---------- responses ----------

function applySecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; media-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
}

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

function sendText(res, code, text) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

function sendNeedLauncher(res) {
  const body = Buffer.from('<!doctype html><meta charset="utf-8"><title>Archive</title><body>Open Archive with <b>Archive.exe</b>.</body>', 'utf8');
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

const MIB = 1024 * 1024;
const MAX_BODY = 4 * MIB;
const MAX_STATE_IMPORT = 32 * MIB;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function readJsonBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    function fail(status, message) {
      text = '';
      req.off('data', read);
      req.off('end', finish);
      req.resume();
      reject(httpError(status, message));
    }
    function tooLarge() {
      fail(413, limit === MAX_STATE_IMPORT ? `Import accepts files up to ${limit / MIB} MiB.` : 'body too large');
    }
    function read(chunk) {
      size += chunk.length;
      if (size > limit) return tooLarge();
      try {
        text += decoder.decode(chunk, { stream: true });
      } catch (_) {
        fail(400, 'invalid UTF-8');
      }
    }
    function finish() {
      if (shuttingDown) return reject(httpError(503, 'Archive is shutting down'));
      if (!size) return resolve({});
      try {
        resolve(JSON.parse(text + decoder.decode()));
      } catch (_) {
        reject(httpError(400, 'invalid JSON'));
      } finally {
        text = '';
      }
    }
    req.on('error', () => reject(httpError(400, 'read failed')));
    if (Number(req.headers['content-length']) > limit) return tooLarge();
    req.on('data', read);
    req.on('end', finish);
  });
}

async function handleState(req, res, p) {
  const method = req.method;
  if (shuttingDown && method !== 'GET' && method !== 'HEAD') {
    return sendJson(res, 503, { error: 'Archive is shutting down' });
  }
  if ((method === 'GET' || method === 'HEAD') && (p === '/api/state' || p === '/api/state/export')) {
    res.setHeader('X-Archive-Import-Limit', MAX_STATE_IMPORT);
    if (store.status().readOnly) {
      return sendJson(res, 503, { error: 'Archive couldn’t read your favorites, tags and history. Restore a backup, then restart Archive.' });
    }
    const body = JSON.stringify(store.get());
    const bytes = Buffer.byteLength(body);
    if (p === '/api/state/export') {
      const day = new Date().toISOString().slice(0, 10);
      // Never block an emergency download of unsaved edits.
      const suffix = bytes > MAX_STATE_IMPORT ? '-manual-restore-only' : '';
      res.setHeader('Content-Disposition', `attachment; filename="archive-state-${day}${suffix}.json"`);
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes });
    return res.end(method === 'HEAD' ? undefined : body);
  }
  if (p === '/api/state/export') return sendText(res, 405, 'Method not allowed');

  if (p === '/api/state') {
    if (method === 'PATCH') {
      const patch = await readJsonBody(req);
      if (patch && Object.hasOwn(patch, 'prefs')) throw httpError(400, 'Use Settings to save preferences.');
      store.patch(patch);
      return sendJson(res, 200, { ok: true });
    }
    return sendText(res, 405, 'Method not allowed');
  }

  if (p === '/api/state/import') {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    store.replace(await readJsonBody(req, MAX_STATE_IMPORT));
    syncPreferences();
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/state/items') {
    if (method !== 'DELETE') return sendText(res, 405, 'Method not allowed');
    store.clearItems();
    return sendJson(res, 200, { ok: true });
  }

  const m = /^\/api\/state\/([0-9a-f]{16})$/.exec(p);
  if (m) {
    if (method === 'PATCH') {
      const item = store.patchItem(m[1], await readJsonBody(req));
      return sendJson(res, 200, { ok: true, item });
    }
    if (method === 'DELETE') {
      store.removeItem(m[1]);
      return sendJson(res, 200, { ok: true });
    }
    return sendText(res, 405, 'Method not allowed');
  }

  return sendJson(res, 404, { error: 'not found' });
}

function stateRoute(req, res, p) {
  handleState(req, res, p).catch((e) => {
    if (e.status && e.status < 500) log.warn('State request rejected: ' + e.message);
    else log.error('State request failed', e);
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message });
  });
}

function settingsSnapshot() {
  const active = machineSettings(cfg);
  const saved = machineSettings(savedCfg);
  return {
    configured: configured(), configError: cfg.configError || '', active, saved,
    prefs: preferences(), vlcAvailable,
    sourceRevision,
    nextLaunchRequired: active.browserMode !== saved.browserMode || active.browserPath !== saved.browserPath,
  };
}

function diagnosticSnapshot() {
  return {
    app: 'Archive', version: VERSION, platform: process.platform, node: process.versions.node,
    source: cfg.sources.length > 1 ? 'multiple' : cfg.sourceMode || 'unconfigured',
    mount: state.mount.state, scan: state.scan.state,
    scanErrors: state.scan.errors || 0,
    previews: previews.status().enabled,
    stateSave: store.status().lastError ? 'error' : store.status().dirty ? 'pending' : 'ok',
    vlc: vlcAvailable ? 'available' : 'not configured or unavailable',
  };
}

async function toolFileAvailable(file) {
  return !!file && !!(await statWithTimeout(file).catch(() => null))?.isFile();
}

function sourceCheckOptions(mode) {
  return { mode, ownsDrive: sources?.ownsDrive };
}

function settingsCandidate(patch) {
  if (cfg.configError) throw httpError(409, cfg.configError);
  try { return prepareSettings(savedCfg, patch); }
  catch (e) { throw httpError(400, e.message); }
}

async function browseFolder(req, res) {
  const input = await readJsonBody(req);
  if (typeof input?.folder !== 'string' || /[\x00-\x1f\x7f]/.test(input.folder)) {
    throw httpError(400, 'Enter a folder path or choose a drive.');
  }
  if (!input.folder) {
    const drives = await listDrives();
    if (!drives) throw httpError(503, 'Cannot list drives. Enter the folder path instead.');
    return sendJson(res, 200, { folder: '', parent: '', folders: drives.map((drive) => ({ name: drive, path: drive })) });
  }

  const target = settingsCandidate({ sources: [{ sourceMode: 'local', sourceRoot: input.folder }] });
  const folder = target.sourceRoot;
  let entries;
  try {
    entries = await withTimeout(fs.promises.readdir(folder, { withFileTypes: true }), 5000, 'Folder listing');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw httpError(404, 'Folder not found. Check the path or choose another folder.');
    if (e.code === 'EACCES' || e.code === 'EPERM') throw httpError(403, 'Access denied. Choose a folder you can open.');
    throw httpError(503, 'Cannot open this folder. Check the drive or network and try again.');
  }
  if (res.destroyed) return;
  const parent = path.dirname(folder);
  const folders = entries.filter((item) => item.isDirectory()).map(({ name }) => ({ name, path: path.join(folder, name) }));
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  folders.sort((a, b) => collator.compare(a.name, b.name));
  return sendJson(res, 200, { folder, parent: parent === folder ? '' : parent, folders });
}

async function handleSettings(req, res, p) {
  if (p === '/api/settings/browse-folder' && req.method === 'POST') return browseFolder(req, res);
  if (p === '/api/settings/check' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Invalid settings check.');
    const { mode, ...patch } = body;
    const next = mode === 'remotes' ? savedCfg : mode === 'all' ? settingsCandidate(patch)
      : settingsCandidate({ sources: [patch] });
    return sendJson(res, 200, await checkSettings(next, sourceCheckOptions(mode === 'all' || mode === 'remotes' ? mode : 'source')));
  }
  if (p !== '/api/settings') return sendText(res, 405, 'Method not allowed');
  if (req.method === 'GET' || req.method === 'HEAD') return sendJson(res, 200, settingsSnapshot());
  if (req.method !== 'PATCH') return sendText(res, 405, 'Method not allowed');
  if (settingsBusy) throw httpError(409, 'Another settings save is in progress. Try again.');
  settingsBusy = true;
  let machineSaved = false;
  try {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body) || (!Object.hasOwn(body, 'machine') && !Object.hasOwn(body, 'prefs'))) {
      throw httpError(400, 'No settings to save.');
    }
    if (Object.hasOwn(body, 'machine')) {
      const next = settingsCandidate(body.machine);
      if (body.sourceRevision !== undefined && body.sourceRevision !== sourceRevision) {
        throw httpError(409, 'Sources changed in another window. Reopen Settings before editing them.');
      }
      const changed = JSON.stringify(savedCfg.sources) !== JSON.stringify(next.sources);
      if (changed) {
        try { sources?.checkChanges(next, body.confirmSource, body.retainSourceId); }
        catch (e) { throw httpError(e.statusCode, e.message); }
      }
      for (const source of next.sources) {
        if (!source.enabled || savedCfg.sources.some((old) =>
          old.enabled && old.id === source.id && old.driveLetter === source.driveLetter)) continue;
        if (source.sourceMode === 'local' && sources?.ownsDrive(source.sourceRoot.slice(0, 2))) {
          throw httpError(400, 'Archive manages that drive. Choose a folder on a different drive.');
        }
        const target = { ...next, ...source };
        const result = await checkSettings(target, sourceCheckOptions('source'));
        if (result.checks.some((check) => check.level === 'fail')) {
          return sendJson(res, 400, { error: 'Could not connect to the source.', ...result });
        }
      }
      if (next.browserMode === 'custom' && (next.browserMode !== savedCfg.browserMode ||
          next.browserPath !== savedCfg.browserPath) && !(await toolFileAvailable(next.browserPath))) {
        throw httpError(400, 'Browser not found. Check the path to your browser’s .exe file in App.');
      }
      const nextVlcAvailable = await toolFileAvailable(next.vlcPath);
      if (next.vlcPath && next.vlcPath !== savedCfg.vlcPath && !nextVlcAvailable) {
        throw httpError(400, 'VLC not found. Check the path to vlc.exe in Playback.');
      }
      if (body.prefs?.player === 'vlc' && !nextVlcAvailable) throw httpError(400, 'Enter the path to vlc.exe under Playback → VLC location.');
      if (changed && sources?.upgradeSource) {
        throw httpError(409, 'Choose whether to reuse your previous scan in Library before changing sources.');
      }
      const resume = changed && sources?.running;
      if (changed) {
        applyingSources = true;
        await Promise.all([previews.cancel(), sources?.stopScan('sources changed')]);
      }
      if (shuttingDown) throw httpError(503, 'Archive is shutting down.');
      try {
        saveSettings(next, changed ? () => {
          if (sources) {
            // A scan may have completed while the new target was being checked.
            sources.checkChanges(next, body.confirmSource, body.retainSourceId);
            sources.replace(next, body.retainSourceId);
          } else sources = createSources(next, sourceHooks);
        } : undefined);
      } catch (e) {
        if (resume) startSources();
        if (e.statusCode) throw httpError(e.statusCode, e.message);
        log.error('Cannot save machine settings', e);
        throw httpError(500, 'Could not save settings. Check config.json and data\\library.json in the Archive folder.');
      }
      savedCfg = next;
      machineSaved = true;
      vlcAvailable = nextVlcAvailable;
      const { browserMode, browserPath, hoverScrub } = cfg;
      Object.assign(cfg, next, { browserMode, browserPath, hoverScrub });
      if (changed) {
        sourceRevision++;
        libraryRevision++;
        state.scan = { state: 'idle', phase: 'idle', done: 0, total: 0 };
        updateSourceStatus();
        await sources.releaseRetired();
        if (!shuttingDown) startSources();
      }
    }
    if (Object.hasOwn(body, 'prefs')) {
      if (body.prefs?.player === 'vlc' && !vlcAvailable) throw httpError(400, 'Enter the path to vlc.exe under Playback → VLC location.');
      store.savePrefs(body.prefs);
    }
    syncPreferences();
    return sendJson(res, 200, settingsSnapshot());
  } catch (e) {
    if (!machineSaved) throw e;
    syncPreferences();
    return sendJson(res, e.status || 500, { ...settingsSnapshot(), error: 'Machine settings saved. ' + e.message });
  } finally {
    applyingSources = false;
    settingsBusy = false;
  }
}

async function handleCatalog(req, res, route) {
  if (route === '/api/catalog/backups') {
    if (req.method !== 'GET') return sendText(res, 405, 'Method not allowed');
    return sendJson(res, 200, { backups: listBackups(cfg), libraryRevision, sourceRevision });
  }
  if (req.method !== 'POST') return sendText(res, 405, 'Method not allowed');
  const body = await readJsonBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Invalid catalog request.');
  if (!sources) throw httpError(409, 'The video list is unavailable. Check Status before restoring a backup.');
  if (settingsBusy || sources.running || sources.upgradeSource) {
    throw httpError(409, 'Wait for the current scan or settings change to finish before trying again.');
  }
  if (route === '/api/catalog/review') {
    const { sourceId, token, action } = body;
    if (action !== 'keep' && action !== 'apply') throw httpError(400, 'Choose whether to keep or update the video list.');
    if (action === 'apply') previews.cancel();
    const pending = sources.decideReview(sourceId, token, action);
    if (pending) {
      pending.catch((e) => log.error('Source recheck failed', e));
      return sendJson(res, 202, { ok: true });
    }
  } else {
    if (body.libraryRevision !== libraryRevision || body.sourceRevision !== sourceRevision) {
      throw httpError(409, 'Your library changed. Refresh the backup list before restoring.');
    }
    let restored;
    try { restored = sources.restore(body.name); }
    catch (e) {
      if (e.statusCode) throw e;
      if (e.code) throw httpError(500, 'Could not restore this video list. Check disk space and permissions.');
      throw httpError(400, e.message);
    }
    previews.cancel();
    state.scan = { state: 'idle', phase: 'idle', detail: 'Video list restored. Rescan to check for changes.' };
    updateSourceStatus();
    return sendJson(res, 200, { restored });
  }
  if (state.scan.state === 'review' && !sources.sourceStatus().some((source) => source.review)) {
    state.scan = { state: 'idle', phase: 'idle', detail: 'Previous video list kept' };
    updateSourceStatus();
  }
  return sendJson(res, 200, { ok: true });
}

function storageWarnings() {
  const warnings = [];
  if (diskLow) warnings.push('Less than 1 GiB free on the Archive drive. Free disk space before scanning.');
  if (backupFailed()) warnings.push('Library backup failed. Check free space and permissions in data\\backups.');
  if (store.backupFailed()) warnings.push('Favorites and history backup failed. Check free space and permissions in data\\backups.');
  return warnings;
}

function storageBusy() {
  return shuttingDown || settingsBusy || sources?.running || previews.status().state === 'running';
}

function startHousekeeping() {
  storage = createStorage(cfg, {
    revision: () => `${libraryRevision}:${scanRevision}`,
    busy: storageBusy,
    thumbnailGuard: () => sources?.thumbnailGuard(),
  });
  diskLow = lowSpace(cfg.dataDir);
  const monitor = setInterval(() => { diskLow = lowSpace(cfg.dataDir); }, 5 * 60 * 1000);
  monitor.unref();
  let timer;
  async function sweep() {
    if (shuttingDown) return;
    let next = DAY;
    try {
      if (storageBusy()) {
        next = 5000;
        return;
      }
      const logs = log.prune(cfg.logsDir);
      const backups = store.pruneBackups();
      if (logs.files || backups.files) {
        log.info(`Retention removed ${logs.files + backups.files} files (${logs.bytes + backups.bytes} bytes).`);
      }
      await storage.automatic();
      diskLow = lowSpace(cfg.dataDir);
    } catch (e) {
      if (e.statusCode === 409) next = 5000;
      else log.warn('Cannot complete storage cleanup: ' + e.message);
    } finally {
      if (!shuttingDown) timer = setTimeout(sweep, next).unref();
    }
  }
  onShutdown(() => { clearInterval(monitor); clearTimeout(timer); });
  sweep();
}

async function handleStorage(req, res, route) {
  if (route === '/api/storage') {
    if (req.method !== 'GET') return sendText(res, 405, 'Method not allowed');
    const summary = await storage.inspect();
    diskLow = lowSpace(cfg.dataDir);
    return sendJson(res, 200, {
      ...summary, warnings: storageWarnings(), retained: sources?.retained() || [], libraryRevision, sourceRevision,
    });
  }
  if (req.method !== 'POST') return sendText(res, 405, 'Method not allowed');
  const body = await readJsonBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Invalid storage request.');
  if (route === '/api/storage/open') {
    if (process.platform !== 'win32') throw httpError(501, 'Opening Explorer requires Windows.');
    try { await media.openDataFolder(); }
    catch (e) { throw httpError(503, 'Could not open the data folder in Explorer.'); }
  } else if (route === '/api/storage/clean') {
    if (typeof body.token !== 'string') throw httpError(400, 'Preview unused files before cleaning.');
    const result = await storage.clean(body.token);
    diskLow = lowSpace(cfg.dataDir);
    broadcast('status', statusSnapshot());
    return sendJson(res, 200, result);
  } else {
    if (!sources || sources.upgradeSource || storageBusy() || libraryRevision !== body.libraryRevision ||
        sourceRevision !== body.sourceRevision) throw httpError(409, 'Library changed or busy. Refresh local storage before discarding a video list.');
    sources.discard(body.sourceId);
    libraryRevision++;
    updateSourceStatus();
  }
  return sendJson(res, 200, { ok: true });
}

// ---------- static files ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (_) { return sendText(res, 400, 'Bad request'); }
  if (rel === '/') rel = '/index.html';
  // NUL bytes and Windows-special characters (also blocks NTFS alternate streams "file:stream")
  if (/[\0:*?"<>|]/.test(rel)) return sendText(res, 400, 'Bad request');

  const full = path.resolve(cfg.publicDir, '.' + rel);
  if (full !== cfg.publicDir && !full.startsWith(cfg.publicDir + path.sep)) return sendText(res, 403, 'Forbidden');

  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) return sendText(res, 404, 'Not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
    });
    if (req.method === 'HEAD') return res.end();
    const rs = fs.createReadStream(full);
    rs.on('error', () => res.destroy());
    rs.pipe(res);
  });
}

function serveImage(req, res, dir, id, onRead) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
  const file = path.join(dir, id + '.jpg');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendText(res, 404, 'Not found');
    if (!onRead) res.setHeader('Cache-Control', 'private, max-age=86400');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    if (onRead) onRead(id);
    const rs = fs.createReadStream(file);
    rs.on('error', () => res.destroy());
    return rs.pipe(res);
  });
}

function serveThumb(req, res, id) {
  return serveImage(req, res, cfg.thumbsDir, id);
}

function servePreview(req, res, id) {
  return serveImage(req, res, cfg.previewsDir, id, previews.touch);
}

function streamMedia(req, res, url, id, serve) {
  if (req.method === 'GET') {
    mediaReads.set(res, null);
    res.once('close', () => {
      mediaReads.delete(res);
      // A seek can close one range or remux before opening the next.
      playbackUntil = Date.now() + 500;
    });
    previews.cancel();
  }
  return serve(req, res, url, id);
}

// ---------- routes ----------

function handleLaunch(req, res, url) {
  if (req.method !== 'GET') return sendText(res, 405, 'Method not allowed');
  if (!auth.checkLaunchKey(url.searchParams.get('k'))) {
    log.warn('Launch rejected: wrong or missing key');
    return sendText(res, 403, 'Forbidden');
  }
  const sid = auth.createSession();
  res.writeHead(302, { 'Set-Cookie': auth.cookieHeader(sid), Location: '/' });
  res.end();
  log.info('Window session started');
}

function handleEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  if (res.socket) res.socket.setNoDelay(true);
  sseClients.add(res);
  lastSeen = Date.now();
  sendEvent(res, 'status', statusSnapshot());

  const keepAlive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch (_) { /* ignore */ } }, 15000);
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    clearInterval(keepAlive);
    sseClients.delete(res);
    lastSeen = Date.now();
  };
  // NB: use res 'close' (req 'close' fires early on modern Node).
  res.on('close', done);
  res.on('error', done);
}

async function onRequest(req, res) {
  try {
    await handleRequest(req, res);
  } catch (e) {
    log.error('Request failed: ' + req.method + ' ' + (req.url || ''), e);
    if (res.destroyed) return;
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    else try { res.destroy(); } catch (_) { /* ignore */ }
  }
}

async function handleRequest(req, res) {
  applySecurityHeaders(res);

  if (!auth.hostOk(req, cfg.port)) return sendText(res, 403, 'Forbidden');

  let url;
  try { url = new URL(req.url, 'http://127.0.0.1'); } catch (_) { return sendText(res, 400, 'Bad request'); }
  const p = url.pathname;
  const method = req.method;

  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST' &&
      method !== 'PATCH' && method !== 'DELETE') {
    return sendText(res, 405, 'Method not allowed');
  }

  // Unauthenticated routes
  if (p === '/api/hello') {
    return sendJson(res, 200, { ok: true, app: 'archive', version: VERSION, windowOpen: windowOpen() });
  }
  if (p === '/launch') return handleLaunch(req, res, url);

  // Everything else needs the session cookie
  if (!auth.isAuthed(req)) {
    if (p.startsWith('/api/')) return sendJson(res, 401, { error: 'unauthorized' });
    return sendNeedLauncher(res);
  }

  // State-changing requests: custom header + same-origin check (CSRF defence in depth)
  if (method !== 'GET' && method !== 'HEAD') {
    if (req.headers['x-archive'] !== '1' || !auth.originOk(req, cfg.port)) {
      return sendJson(res, 403, { error: 'forbidden' });
    }
    if (!p.startsWith('/api/state') && !p.startsWith('/api/settings') && p !== '/api/rescan/folder' &&
        !p.startsWith('/api/catalog/') && !p.startsWith('/api/storage/')) req.resume();
  }

  if (p === '/api/status') return sendJson(res, 200, statusSnapshot());

  if (p === '/api/storage' || p === '/api/storage/open' || p === '/api/storage/clean' || p === '/api/storage/discard') {
    try { return await handleStorage(req, res, p); }
    catch (e) {
      const code = e.status || e.statusCode || 500;
      if (code >= 500) log.error('Storage request failed', e);
      if (!res.destroyed) return sendJson(res, code, { error: code === 500 ? 'Cannot access local storage. Check folder permissions.' : e.message });
      return;
    }
  }

  if (p === '/api/catalog/backups' || p === '/api/catalog/restore' || p === '/api/catalog/review') {
    try { return await handleCatalog(req, res, p); }
    catch (e) {
      const code = e.status || e.statusCode || 500;
      if (code >= 500) log.error('Catalog request failed', e);
      if (!res.destroyed) return sendJson(res, code, { error: code === 500 ? 'Catalog operation failed. Check Status.' : e.message });
      return;
    }
  }

  if (p === '/api/settings' || p === '/api/settings/check' || p === '/api/settings/browse-folder') {
    try { return await handleSettings(req, res, p); }
    catch (e) {
      if (!e.status || e.status >= 500) log.error('Settings request failed', e);
      if (!res.destroyed) return sendJson(res, e.status || 500, { error: e.status ? e.message : 'Settings request failed.' });
      return undefined;
    }
  }
  if (p === '/api/diagnostics') {
    if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
    return sendJson(res, 200, diagnosticSnapshot());
  }

  if (p === '/api/state' || p.startsWith('/api/state/')) {
    stateRoute(req, res, p);
    return undefined;
  }

  if (p === '/api/library') {
    if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
    const lib = sources ? compactLibrary(getLibrary()) : { videos: [], scannedAt: 0 };
    lib.revision = libraryRevision;
    lib.locations = cfg.sources.filter((s) => s.enabled).map((s) => ({ id: s.id, label: s.remote || s.sourceRoot }));
    const labels = new Map(lib.locations.map((s) => [s.id, s.label]));
    lib.videos = facets.decorate(cfg, lib.videos);
    for (const video of lib.videos) {
      video.paths = video.paths.map((entry) => ({
        ...entry, copy: entry.sourceId + ':' + entry.rel, sourceLabel: labels.get(entry.sourceId),
      }));
    }
    return sendJson(res, 200, lib);
  }

  if (p === '/api/rescan' || p === '/api/rescan/folder') {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    let scope;
    if (p === '/api/rescan/folder') {
      if (url.searchParams.has('legacy')) return sendJson(res, 400, { error: 'Upgrade requires a full Rescan.' });
      let body;
      try { body = await readJsonBody(req, 64 * 1024); }
      catch (e) { return sendJson(res, e.status, { error: e.message }); }
      if (typeof body?.sourceId !== 'string' || typeof body.folder !== 'string') {
        return sendJson(res, 400, { error: 'Select a library source and a folder.' });
      }
      scope = { sourceId: body.sourceId, folder: body.folder };
    }
    if (shuttingDown) return sendJson(res, 503, { error: 'Archive is shutting down' });
    if (applyingSources) return sendJson(res, 409, { error: 'Library sources are changing' });
    if (!sources?.hasEnabledSources) return sendJson(res, 409, { error: 'No enabled library sources' });
    if (sources.running) return sendJson(res, 409, { error: 'scan already running' });
    const legacyDecision = url.searchParams.get('legacy');
    if (legacyDecision !== null && legacyDecision !== 'reuse' && legacyDecision !== 'rebuild') {
      return sendJson(res, 400, { error: 'Choose Reuse previous scan or Rebuild.' });
    }
    if (!!sources.upgradeSource !== (legacyDecision !== null)) {
      return sendJson(res, 409, { error: legacyDecision === null
        ? 'Choose how to upgrade the previous catalog first.' : 'The previous catalog no longer needs an upgrade choice.' });
    }
    try {
      sources.startScan({ refresh: true, legacyDecision: legacyDecision ?? undefined, scope })
        ?.catch((e) => log.error('Rescan failed', e));
    } catch (e) {
      if (!e.statusCode) throw e;
      return sendJson(res, e.statusCode, { error: e.message });
    }
    previews.cancel();
    return sendJson(res, 202, { ok: true, started: true });
  }

  if (p === '/api/scan/cancel') {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    if (!sources?.running) return sendJson(res, 409, { error: 'no scan running' });
    sendJson(res, 202, { ok: true, state: 'stopping' });
    sources.stopScan('cancelled').catch((e) => log.error('Scan cancel failed', e));
    return undefined;
  }

  if (p === '/api/events') {
    if (method !== 'GET') return sendText(res, 405, 'Method not allowed');
    return handleEvents(req, res);
  }

  if (p === '/api/log') {
    const n = Math.max(1, Math.min(300, parseInt(url.searchParams.get('n'), 10) || 100));
    return sendJson(res, 200, { entries: log.tail(n) });
  }

  if (p === '/api/previews') {
    if (method === 'GET' || method === 'HEAD') return sendJson(res, 200, previews.status());
    return sendText(res, 405, 'Method not allowed');
  }

  const previewJob = /^\/api\/previews\/([0-9a-f]{16})$/.exec(p);
  if (previewJob) {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    if (shuttingDown) return sendJson(res, 503, { error: 'Archive is shutting down' });
    if (res.destroyed) return undefined;
    const controller = new AbortController();
    const leave = () => controller.abort();
    res.once('close', leave);
    const ready = await previews.request(previewJob[1], controller.signal);
    res.off('close', leave);
    if (!res.destroyed) res.writeHead(ready ? 204 : 409).end();
    return undefined;
  }

  const thumb = /^\/thumb\/([0-9a-f]{16})\.jpg$/.exec(p);
  if (thumb) return serveThumb(req, res, thumb[1]);

  const preview = /^\/preview\/([0-9a-f]{16})\.jpg$/.exec(p);
  if (preview) return servePreview(req, res, preview[1]);

  const playback = /^\/api\/playback-failure\/([a-f0-9-]{36})$/.exec(p);
  if (playback) {
    if (method !== 'GET') return sendText(res, 405, 'Method not allowed');
    return sendJson(res, 200, { failure: media.playbackFailure(playback[1]) });
  }

  const mediaFile = /^\/media\/([0-9a-f]{16})$/.exec(p);
  if (mediaFile) return streamMedia(req, res, url, mediaFile[1], media.serve);

  const remuxFile = /^\/remux\/([0-9a-f]{16})$/.exec(p);
  if (remuxFile) return streamMedia(req, res, url, remuxFile[1], media.remux);

  const reveal = /^\/api\/reveal\/([0-9a-f]{16})$/.exec(p);
  if (reveal) return media.reveal(req, res, url, reveal[1]);

  const vlc = /^\/api\/vlc\/([0-9a-f]{16})$/.exec(p);
  if (vlc) return media.openVlc(req, res, url, vlc[1]);

  if (p === '/api/ping') {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    lastSeen = lastPingAt = Date.now();
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/shutdown') {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    store.flushSync();
    const { dirty, lastError } = store.status();
    if (dirty && url.searchParams.get('discard') !== '1') {
      return sendJson(res, 409, { error: 'Curation was not saved: ' + lastError, unsaved: true });
    }
    sendJson(res, 202, { ok: true });
    shutdown('quit requested from the window');
    return undefined;
  }

  if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });

  if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
  return serveStatic(req, res, p);
}

// ---------- lifecycle ----------

function cleanupSync() {
  try { store.flushSync(); } catch (_) { /* ignore */ }
  try { killChildren(); } catch (_) { /* ignore */ }
  auth.removeKeyFile();
  try { fs.unlinkSync(path.join(cfg.dataDir, 'server.pid')); } catch (_) { /* ignore */ }
}

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  previews.cancel();
  log.info('Shutting down: ' + reason);
  broadcast('shutdown', { reason });

  const force = setTimeout(() => { cleanupSync(); process.exit(0); }, 20000);
  force.unref();

  await delay(300); // let the shutdown event reach the window
  for (const hook of shutdownHooks.slice().reverse()) {
    try { await Promise.race([Promise.resolve().then(hook), delay(10000)]); }
    catch (e) { log.error('Shutdown hook failed', e); }
  }
  for (const res of sseClients) { try { res.end(); } catch (_) { /* ignore */ } }
  if (httpServer) {
    httpServer.close();
    if (httpServer.closeAllConnections) httpServer.closeAllConnections();
  }
  cleanupSync();
  await log.flush();
  process.exit(0);
}

function updateSourceStatus() {
  state.mount = sources.mountStatus();
  broadcast('status', statusSnapshot());
}

const sourceHooks = {
  beginBusy, onStatus: updateSourceStatus,
  playbackActive: () => mediaReads.size > 0 || Date.now() < playbackUntil,
  isStreaming(id) {
    for (const sourceId of mediaReads.values()) if (sourceId === id) return true;
    return false;
  },
  onScan(scan) {
    if (scan.state === 'starting') scanRevision++;
    if (applyingSources && ['stopping', 'interrupted', 'cancelled'].includes(scan.state)) return;
    state.scan = scan;
    broadcast('scan', scan);
    updateSourceStatus();
  },
  onBrowse() {
    libraryRevision++;
  },
  onPublish(isIndexed) {
    libraryRevision++;
    storage?.protect(isIndexed);
  },
};

function startSources() {
  sources.start()?.catch((e) => {
    state.scan = { state: 'error', phase: 'error', detail: e.message };
    log.error('Startup scan failed', e);
    updateSourceStatus();
  });
}

function startConfiguredSource() {
  try {
    sources = createSources(cfg, sourceHooks);
    libraryRevision++;
    updateSourceStatus();
    startSources();
  } catch (e) {
    state.mount = { state: 'error', detail: 'Cannot start library: ' + e.message };
    log.error('Cannot start library', e);
    broadcast('status', statusSnapshot());
  }
}

function startIdleWatch() {
  const t = setInterval(() => {
    if (shuttingDown) return;
    const now = Date.now();
    if (sseClients.size > 0 || busy.size > 0 || store.status().dirty) { lastSeen = now; return; }
    if (now - lastSeen > cfg.graceSeconds * 1000) {
      shutdown('no window for ' + cfg.graceSeconds + ' s');
    }
  }, 2000);
  t.unref();
}

function main() {
  try { savedCfg = loadConfig(); }
  catch (e) { return fatal(e.message, 3); }
  cfg = { ...savedCfg };

  if (args.includes('--doctor')) {
    require('./lib/doctor').run(cfg, VERSION).then((code) => process.exit(code));
    return undefined;
  }

  ensureDirs();
  log.init(cfg.logsDir);
  store.init(cfg);
  onShutdown(() => store.flush());

  media.init(cfg, getLibrary, {
    beginBusy, rootFor: (id) => sources?.rootFor(id),
    onStream: (res, id) => mediaReads.set(res, id),
  });
  onShutdown(() => media.stop());

  previewDefault = !!cfg.hoverScrub;
  cfg.hoverScrub = preferences().hoverScrub;
  state.mount.state = configured() ? 'idle' : 'unconfigured';
  if (!configured()) state.mount.detail = cfg.configError || 'Choose a library source to get started.';
  onShutdown(() => sources?.stopMounts('server shutdown'));
  onShutdown(() => previews.cancel());
  onShutdown(() => sources?.stopScan('server shutdown'));

  process.on('uncaughtException', (e) => {
    log.error('Uncaught exception', e);
    try { sources?.checkpointNow('interrupted'); } catch (err) { log.error('Scan checkpoint failed', err); }
    try { sources?.killSync(); } catch (err) { log.error('Synchronous mount kill failed', err); }
    try { cleanupSync(); } catch (_) { /* ignore */ }
    log.flush().then(() => process.exit(1));
  });
  process.on('unhandledRejection', (e) => log.error('Unhandled rejection', e));
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    process.on(sig, () => shutdown('signal ' + sig));
  }
  log.on('line', (entry) => broadcast('log', entry));

  httpServer = http.createServer(onRequest);
  httpServer.on('clientError', (err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (_) { /* ignore */ }
  });

  httpServer.on('error', async (err) => {
    if (err.code === 'EADDRINUSE') {
      const other = await probeHello(cfg.port);
      if (other) {
        log.info('Archive is already running on port ' + cfg.port + '; this instance exits.');
        return log.flush().then(() => process.exit(0));
      }
      return fatal('Port ' + cfg.port + ' is used by another program. Change "port" in config.json.', 2);
    }
    return fatal('Server error: ' + err.message, 1);
  });

  httpServer.listen(cfg.port, '127.0.0.1', () => {
    // Only now is it safe to rotate the launch key: we definitely own the port.
    try { auth.init(cfg.dataDir); }
    catch (e) { return fatal('Cannot write data\\launch.key: ' + e.message, 3); }
    try { fs.writeFileSync(path.join(cfg.dataDir, 'server.pid'), String(process.pid)); }
    catch (e) { log.warn('Cannot write data\\server.pid: ' + e.message); }
    previews.init(cfg, getLibrary, {
      shouldWait: () => shuttingDown || applyingSources || sources?.running || mediaReads.size > 0,
      previewSource: (file, id) => sources?.previewSource(file, id),
    });
    if (!fs.existsSync(path.join(cfg.publicDir, 'index.html'))) log.warn('public/index.html is missing');
    log.info('Archive ' + VERSION + ' listening on 127.0.0.1:' + cfg.port +
      ' (pid ' + process.pid + ', grace ' + cfg.graceSeconds + ' s)');
    startIdleWatch();
    setInterval(() => broadcast('status', statusSnapshot()), 5000).unref();
    const initialVlcPath = cfg.vlcPath;
    toolFileAvailable(initialVlcPath).then((available) => {
      if (cfg.vlcPath !== initialVlcPath) return;
      vlcAvailable = available;
      broadcast('status', statusSnapshot());
    });
    if (configured() || (cfg.sourcesExplicit && !cfg.configError)) startConfiguredSource();
    startHousekeeping();
  });

  return undefined;
}

// Handle passed to modules added in M2+ (mount, scanner, ...).
module.exports = { state, broadcast, statusSnapshot, beginBusy, onShutdown, shutdown };

try { main(); }
catch (e) { fatal('Startup failed: ' + e.message, 4); }