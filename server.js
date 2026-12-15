// Archive · server.js · added in M1
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const { loadConfig, prepareSettings, saveSettings, machineSettings } = require('./lib/config');
const { checkSettings } = require('./lib/doctor');
const log = require('./lib/log');
const auth = require('./lib/auth');
const mount = require('./lib/mount');
const scanner = require('./lib/scanner');
const facets = require('./lib/facets');
const store = require('./lib/state');
const media = require('./lib/media');
const previews = require('./lib/previews');
const { delay, probeHello, killChildren, statWithTimeout, run, POWERSHELL } = require('./lib/util');

const VERSION = '0.10.0';
const args = process.argv.slice(2);
const FOLDER_PICKER = Buffer.from(`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
$dialog.Description = 'Choose a folder for Archive'
$dialog.ShowNewFolderButton = $false
$owner = [System.Windows.Forms.Form]::new()
$owner.TopMost = $true
try {
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::WriteLine($dialog.SelectedPath)
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`, 'utf16le').toString('base64');

let cfg = null;
let savedCfg = null;
let sourceInitialized = false;
let previewDefault = false;
let vlcAvailable = false;
let settingsBusy = false;
let pickingFolder = false;
const EMPTY_VIDEOS = { videos: {} };
const SOURCE_KEYS = ['sourceMode', 'sourceRoot', 'remote', 'driveLetter'];
let httpServer = null;
let shuttingDown = false;
let libraryRevision = 0;
let mediaReads = 0;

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
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'startup-error.log'), new Date().toISOString() + ' ' + msg + '\n');
  } catch (_) { /* ignore */ }
  try { console.error(msg); } catch (_) { /* ignore */ }
  log.flush().then(() => process.exit(code));
}

function ensureDirs() {
  for (const d of [cfg.dataDir, cfg.logsDir, cfg.backupsDir, cfg.thumbsDir, cfg.previewsDir]) {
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

function configured() { return !!cfg.sourceMode && !cfg.configError; }

function sourceReady() {
  return sourceInitialized && ['local', 'mounted', 'external'].includes(state.mount.state);
}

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
    catalogUpgrade: sourceInitialized && scanner.catalogUpgradePending()
      ? { kind: cfg.sourceMode, source: cfg.sourceMode === 'rclone' ? cfg.remote : cfg.sourceRoot }
      : null,
    libraryRevision,
    previews: previews.status(),
    state: store.status(),
    privacy: cfg ? cfg.privacy : null,
    configured: configured(),
    prefs: preferences(),
    vlcAvailable,
    logCounts: log.counts(),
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

const MAX_BODY = 4 * 1024 * 1024;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { tooBig = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (shuttingDown) return reject(httpError(503, 'Archive is shutting down'));
      if (tooBig) return reject(httpError(413, 'body too large'));
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(httpError(400, 'invalid JSON'));
      }
      return undefined;
    });
    req.on('error', () => reject(httpError(400, 'read failed')));
  });
}

async function handleState(req, res, p) {
  const method = req.method;
  if (shuttingDown && method !== 'GET' && method !== 'HEAD') {
    return sendJson(res, 503, { error: 'Archive is shutting down' });
  }
  if ((method === 'GET' || method === 'HEAD') && (p === '/api/state' || p === '/api/state/export') && store.status().readOnly) {
    return sendJson(res, 503, { error: 'Saved curation could not be read. Restore a backup, then restart Archive.' });
  }

  if (p === '/api/state/export') {
    if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', 'attachment; filename="archive-state-' + day + '.json"');
    return sendJson(res, 200, store.get());
  }

  if (p === '/api/state') {
    if (method === 'GET' || method === 'HEAD') return sendJson(res, 200, store.get());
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
    store.replace(await readJsonBody(req));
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
    restartRequired: [...SOURCE_KEYS, 'diskCache'].some((key) => active[key] !== saved[key]),
    nextLaunchRequired: active.browserMode !== saved.browserMode || active.browserPath !== saved.browserPath,
  };
}

function diagnosticSnapshot() {
  return {
    app: 'Archive', version: VERSION, platform: process.platform, node: process.versions.node,
    source: cfg.sourceMode || 'unconfigured',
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

function sourceCheckOptions(next, mode) {
  const activeDrive = state.mount.managed && state.mount.state === 'mounted' &&
    next.driveLetter === cfg.driveLetter ? cfg.driveLetter : '';
  return { mode, activeDrive };
}

function settingsCandidate(patch) {
  if (cfg.configError) throw httpError(409, cfg.configError);
  try { return prepareSettings(savedCfg, patch); }
  catch (e) { throw httpError(400, e.message); }
}

async function browseFolder(res) {
  if (process.platform !== 'win32') throw httpError(501, 'Folder browsing needs Windows. Enter the path instead.');
  if (shuttingDown) throw httpError(503, 'Archive is shutting down.');
  if (pickingFolder) throw httpError(409, 'A folder picker is already open.');
  const request = new AbortController();
  const onClose = () => request.abort();
  res.once('close', onClose);
  pickingFolder = true;
  try {
    const picked = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', FOLDER_PICKER],
      { signal: request.signal, timeoutMs: 300000, maxBuffer: 65536 });
    if (request.signal.aborted) return;
    if (picked.code !== 0) throw httpError(503, picked.timedOut
      ? 'The folder picker timed out. Open it again or enter the path.'
      : 'Could not open the Windows folder picker. Enter the path instead.');
    const folder = picked.stdout.replace(/\r?\n$/, '');
    if (folder && (!path.isAbsolute(folder) || /[\r\n\0]/.test(folder))) {
      throw httpError(500, 'The folder picker did not return a folder path. Enter the path instead.');
    }
    return sendJson(res, 200, { folder: folder || null });
  } finally {
    pickingFolder = false;
    res.removeListener('close', onClose);
  }
}

async function handleSettings(req, res, p) {
  if (p === '/api/settings/browse-folder' && req.method === 'POST') return browseFolder(res);
  if (p === '/api/settings/check' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Invalid settings check.');
    const { mode, ...patch } = body;
    const next = mode === 'remotes' ? savedCfg : settingsCandidate(patch);
    return sendJson(res, 200, await checkSettings(next, sourceCheckOptions(next, mode === 'all' || mode === 'remotes' ? mode : 'source')));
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
      if (configured() && !next.sourceMode) throw httpError(400, 'Choose a library source.');
      if (next.sourceMode && SOURCE_KEYS.some((key) => next[key] !== savedCfg[key])) {
        const result = await checkSettings(next, sourceCheckOptions(next, 'source'));
        if (result.checks.some((check) => check.level === 'fail')) {
          return sendJson(res, 400, { error: 'Could not connect to the source.', ...result });
        }
      }
      if (next.browserMode === 'custom' && (next.browserMode !== savedCfg.browserMode ||
          next.browserPath !== savedCfg.browserPath) && !(await toolFileAvailable(next.browserPath))) {
        throw httpError(400, 'The browser executable was not found.');
      }
      const nextVlcAvailable = await toolFileAvailable(next.vlcPath);
      if (next.vlcPath && next.vlcPath !== savedCfg.vlcPath && !nextVlcAvailable) {
        throw httpError(400, 'The VLC executable was not found.');
      }
      if (body.prefs?.player === 'vlc' && !nextVlcAvailable) throw httpError(400, 'Set an available VLC executable first.');
      if (shuttingDown) throw httpError(503, 'Archive is shutting down.');
      try { saveSettings(next); }
      catch (e) {
        if (e.statusCode === 409) throw httpError(409, 'config.json changed outside Archive. Restart before saving settings.');
        log.error('Cannot save machine settings', e);
        throw httpError(500, 'Could not save settings. Check the install folder and retry.');
      }
      savedCfg = next;
      machineSaved = true;
      if (!configured() && next.sourceMode) {
        const { browserMode, browserPath } = cfg;
        Object.assign(cfg, next, { browserMode, browserPath });
        startConfiguredSource();
      } else {
        cfg.vlcPath = next.vlcPath;
      }
      vlcAvailable = nextVlcAvailable;
    }
    if (Object.hasOwn(body, 'prefs')) {
      if (body.prefs?.player === 'vlc' && !vlcAvailable) throw httpError(400, 'Set an available VLC executable first.');
      store.savePrefs(body.prefs);
    }
    syncPreferences();
    return sendJson(res, 200, settingsSnapshot());
  } catch (e) {
    if (!machineSaved) throw e;
    syncPreferences();
    return sendJson(res, e.status || 500, { ...settingsSnapshot(), error: 'Machine settings saved. ' + e.message });
  } finally {
    settingsBusy = false;
  }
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
    mediaReads++;
    res.once('close', () => { mediaReads--; });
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
    if (!p.startsWith('/api/state') && p !== '/api/settings' && p !== '/api/settings/check') req.resume();
  }

  if (p === '/api/status') return sendJson(res, 200, statusSnapshot());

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
    const lib = sourceInitialized ? scanner.compact() : { videos: [], scannedAt: 0 };
    lib.revision = libraryRevision;
    lib.videos = facets.decorate(cfg, lib.videos);
    return sendJson(res, 200, lib);
  }

  if (p === '/api/rescan') {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    if (shuttingDown) return sendJson(res, 503, { error: 'Archive is shutting down' });
    if (!sourceInitialized) return sendJson(res, 409, { error: 'No available library source' });
    if (scanner.isRunning()) return sendJson(res, 409, { error: 'scan already running' });
    if (!sourceReady() || cfg.sourceMode === 'local') await mount.start();
    if (shuttingDown) return sendJson(res, 503, { error: 'Archive is shutting down' });
    if (!sourceReady()) return sendJson(res, 503, { error: 'Library source is unavailable' });
    if (scanner.isRunning()) return sendJson(res, 409, { error: 'scan already running' });
    const legacyDecision = url.searchParams.get('legacy');
    if (legacyDecision !== null && legacyDecision !== 'reuse' && legacyDecision !== 'rebuild') {
      return sendJson(res, 400, { error: 'Choose Reuse previous scan or Rebuild.' });
    }
    if (scanner.catalogUpgradePending() !== (legacyDecision !== null)) {
      return sendJson(res, 409, { error: legacyDecision === null
        ? 'Choose how to upgrade the previous catalog first.' : 'The previous catalog no longer needs an upgrade choice.' });
    }
    previews.cancel();
    sendJson(res, 202, { ok: true, started: true });
    scanner.start({ refresh: true, legacyDecision: legacyDecision ?? undefined })
      .catch((e) => log.error('Rescan failed', e));
    return undefined;
  }

  if (p === '/api/scan/cancel') {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    if (!scanner.isRunning()) return sendJson(res, 409, { error: 'no scan running' });
    sendJson(res, 202, { ok: true, state: 'stopping' });
    scanner.stop('cancelled').catch((e) => log.error('Scan cancel failed', e));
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
    const ready = await previews.request(previewJob[1]);
    if (!res.destroyed) res.writeHead(ready ? 204 : 409).end();
    return undefined;
  }

  const thumb = /^\/thumb\/([0-9a-f]{16})\.jpg$/.exec(p);
  if (thumb) return serveThumb(req, res, thumb[1]);

  const preview = /^\/preview\/([0-9a-f]{16})\.jpg$/.exec(p);
  if (preview) return servePreview(req, res, preview[1]);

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

// Mount, then scan only if no completed catalog exists. Failures use UI status states,
// so a rejected start never leaves the chip on "Starting..." forever.
async function boot() {
  try {
    await mount.start();
  } catch (e) {
    if (state.mount.state !== 'error') {
      state.mount.state = 'error';
      state.mount.detail = 'Mount start failed: ' + (e.message || e);
    }
    log.error('Mount start failed', e);
    broadcast('status', statusSnapshot());
    return;
  }
  if (shuttingDown || !sourceReady() || scanner.catalogUpgradePending()) return;
  try {
    if (!scanner.getLibrary().scannedAt) await scanner.start();
  } catch (e) {
    if (state.scan.state !== 'error') {
      state.scan.state = 'error';
      state.scan.detail = 'Scan start failed: ' + (e.message || e);
    }
    log.error('Scan start failed', e);
    broadcast('status', statusSnapshot());
    return;
  }
}

function startConfiguredSource() {
  try {
    mount.init(cfg, state.mount, () => broadcast('status', statusSnapshot()));
    scanner.init(cfg, state.scan, {
      beginBusy,
      onStatus: () => {
        if (['done', 'error', 'cancelled', 'stalled', 'interrupted'].includes(state.scan.state)) libraryRevision++;
        broadcast('status', statusSnapshot());
      },
      onProgress: (progress) => broadcast('scan', progress),
    });
    sourceInitialized = true;
    libraryRevision++;
    boot();
  } catch (e) {
    state.mount.state = 'error';
    state.mount.detail = 'Cannot start library: ' + e.message;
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

  media.init(cfg, () => sourceReady() ? scanner.getLibrary() : EMPTY_VIDEOS, { beginBusy });
  onShutdown(() => media.stop());

  previewDefault = !!cfg.hoverScrub;
  cfg.hoverScrub = preferences().hoverScrub;
  state.mount.state = configured() ? 'idle' : 'unconfigured';
  if (!configured()) state.mount.detail = cfg.configError || 'Choose a library source to get started.';
  onShutdown(() => mount.stop('server shutdown'));
  onShutdown(() => previews.cancel());
  onShutdown(() => scanner.stop('server shutdown'));

  process.on('uncaughtException', (e) => {
    log.error('Uncaught exception', e);
    try { scanner.checkpointNow('interrupted'); } catch (err) { log.error('Scan checkpoint failed', err); }
    try { mount.killSync(); } catch (err) { log.error('Synchronous mount kill failed', err); }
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
    previews.init(cfg, () => sourceReady() ? scanner.getLibrary() : EMPTY_VIDEOS, {
      shouldWait: () => scanner.isRunning() || mediaReads > 0,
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
    if (configured()) startConfiguredSource();
  });

  return undefined;
}

// Handle passed to modules added in M2+ (mount, scanner, ...).
module.exports = { state, broadcast, statusSnapshot, beginBusy, onShutdown, shutdown };

try { main(); }
catch (e) { fatal('Startup failed: ' + e.message, 4); }