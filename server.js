// Archive · server.js · added in M1
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const { loadConfig } = require('./lib/config');
const log = require('./lib/log');
const auth = require('./lib/auth');
const mount = require('./lib/mount');
const scanner = require('./lib/scanner');
const facets = require('./lib/facets');
const store = require('./lib/state');
const media = require('./lib/media');
const previews = require('./lib/previews');
const { delay, probeHello, killChildren } = require('./lib/util');

const VERSION = '0.9.0';
const args = process.argv.slice(2);

let cfg = null;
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
    libraryRevision,
    previews: previews.status(),
    state: store.status(),
    privacy: cfg ? cfg.privacy : null,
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

  if (p === '/api/state/export') {
    if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', 'attachment; filename="archive-state-' + day + '.json"');
    return sendJson(res, 200, store.get());
  }

  if (p === '/api/state') {
    if (method === 'GET' || method === 'HEAD') return sendJson(res, 200, store.get());
    if (method === 'PATCH') {
      store.patch(await readJsonBody(req));
      return sendJson(res, 200, { ok: true });
    }
    return sendText(res, 405, 'Method not allowed');
  }

  if (p === '/api/state/import') {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    store.replace(await readJsonBody(req));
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
    // State routes read their own body; every other write has no body to keep.
    if (!p.startsWith('/api/state')) req.resume();
  }

  if (p === '/api/status') return sendJson(res, 200, statusSnapshot());

  if (p === '/api/state' || p.startsWith('/api/state/')) {
    stateRoute(req, res, p);
    return undefined;
  }

  if (p === '/api/library') {
    if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
    const lib = scanner.compact();
    lib.revision = libraryRevision;
    lib.videos = facets.decorate(cfg, lib.videos);
    return sendJson(res, 200, lib);
  }

  if (p === '/api/rescan') {
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    if (!shuttingDown && (state.mount.state === 'idle' || state.mount.state === 'starting')) {
      await mount.start();
    }
    if (shuttingDown) return sendJson(res, 503, { error: 'Archive is shutting down' });
    if (state.mount.state !== 'mounted' && state.mount.state !== 'external') {
      return sendJson(res, 503, { error: 'Library mount is unavailable' });
    }
    if (scanner.isRunning()) return sendJson(res, 409, { error: 'scan already running' });
    previews.cancel();
    sendJson(res, 202, { ok: true, started: true });
    scanner.start({ refresh: true })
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
    if (method !== 'POST') return sendText(res, 405, 'Method not allowed');
    if (shuttingDown) return sendJson(res, 503, { error: 'Archive is shutting down' });
    const on = url.searchParams.get('on') === '1';
    cfg.hoverScrub = on;
    if (!on) previews.cancel();
    return sendJson(res, 200, { ok: true, previews: previews.status() });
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
  if (shuttingDown || state.mount.state === 'error') return;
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
  try { cfg = loadConfig(); }
  catch (e) { return fatal(e.message, 3); }

  if (args.includes('--doctor')) {
    require('./lib/doctor').run(cfg, VERSION).then((code) => process.exit(code));
    return undefined;
  }

  ensureDirs();
  log.init(cfg.logsDir);
  store.init(cfg);
  onShutdown(() => store.flush());

  media.init(cfg, () => scanner.getLibrary(), { beginBusy });
  onShutdown(() => media.stop());

  const savedPrefs = store.get().prefs || {};
  if (typeof savedPrefs.hoverScrub === 'boolean') cfg.hoverScrub = savedPrefs.hoverScrub;

  mount.init(cfg, state.mount, () => broadcast('status', statusSnapshot()));
  onShutdown(() => mount.stop('server shutdown'));
  onShutdown(() => previews.cancel());
  scanner.init(cfg, state.scan, {
    beginBusy,
    onStatus: () => {
      if (['done', 'error', 'cancelled', 'stalled', 'interrupted'].includes(state.scan.state)) libraryRevision++;
      broadcast('status', statusSnapshot());
    },
    onProgress: (progress) => broadcast('scan', progress),
  });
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
    previews.init(cfg, () => scanner.getLibrary(), {
      shouldWait: () => scanner.isRunning() || mediaReads > 0,
    });
    if (!fs.existsSync(path.join(cfg.publicDir, 'index.html'))) log.warn('public/index.html is missing');
    log.info('Archive ' + VERSION + ' listening on 127.0.0.1:' + cfg.port +
      ' (pid ' + process.pid + ', grace ' + cfg.graceSeconds + ' s)');
    startIdleWatch();
    setInterval(() => broadcast('status', statusSnapshot()), 5000).unref();
    boot();
  });

  return undefined;
}

// Handle passed to modules added in M2+ (mount, scanner, ...).
module.exports = { state, broadcast, statusSnapshot, beginBusy, onShutdown, shutdown };

try { main(); }
catch (e) { fatal('Startup failed: ' + e.message, 4); }