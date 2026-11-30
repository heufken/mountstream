// Archive · lib/mount.js · added in M2
'use strict';

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const log = require('./log');

const READY_POLL_MS = 500;
const READY_TIMEOUT_MS = 90000;
const EXIT_WAIT_MS = 5000;
const KILL_WAIT_MS = 2000;
const RC_TIMEOUT_MS = 4000;
const REFRESH_TIMEOUT_MS = 30000;
const WARN_DEDUPE_MS = 10000;
const STALE_WAIT_MS = 5000;

let cfg = null;
let mountState = null;
let onChange = () => {};

let child = null;
let owned = false;
let stopping = false;
let startPromise = null;
let rcUser = '';
let rcPass = '';
let pidFile = '';
let stderrTail = [];
const warnSeen = new Map();

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The mount is considered present when the source root exists. A stale letter
// from a previous crashed rclone still counts as external: leave it alone.
function drivePresent() {
  try { return fs.existsSync(cfg.sourceRoot); } catch (_) { return false; }
}

function setState(name, detail) {
  if (!mountState) return;
  mountState.state = name;
  mountState.detail = detail;
  mountState.managed = owned;
  mountState.drive = cfg.driveLetter;
  mountState.remote = cfg.remote;
  try { onChange(); } catch (_) { /* UI update is best-effort */ }
}

function redact(text) {
  let s = String(text);
  if (rcUser) s = s.split(rcUser).join('***');
  if (rcPass) s = s.split(rcPass).join('***');
  return s;
}

// ---------- rclone.pid ----------

function writePidFile(pid) {
  if (!pidFile) return;
  try {
    const tmp = pidFile + '.tmp';
    fs.writeFileSync(tmp, String(pid));
    fs.renameSync(tmp, pidFile);
  } catch (e) {
    log.warn('Cannot write ' + pidFile + ': ' + e.message);
  }
}

function readPidFile() {
  try {
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch (_) { return 0; }
}

function removePidFile() {
  try { fs.unlinkSync(pidFile); } catch (_) { /* already gone */ }
}

function isRclonePid(pid) {
  if (!pid) return false;
  const r = cp.spawnSync('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  if (r.error || !r.stdout) return false;
  const first = r.stdout.trim().split(/\r?\n/)[0] || '';
  return /^"rclone\.exe"/i.test(first);
}

function killPidTree(pid) {
  if (!pid) return false;
  try {
    const r = cp.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 10000,
      stdio: 'ignore',
    });
    return r.status === 0;
  } catch (e) {
    log.warn('taskkill ' + pid + ' failed: ' + e.message);
    return false;
  }
}

// A hard crash can leave rclone.exe and data\rclone.pid behind. Kill our
// orphan before deciding whether X: is an external mount.
async function cleanupStalePid() {
  const pid = readPidFile();
  if (!pid) {
    removePidFile();
    return true;
  }
  if (!isRclonePid(pid)) {
    log.debug('Removing stale rclone.pid (' + pid + ' is not a live rclone.exe)');
    removePidFile();
    return true;
  }

  log.warn('Stale rclone.exe pid ' + pid + ' from a previous run; killing it');
  killPidTree(pid);
  const until = Date.now() + STALE_WAIT_MS;
  while (Date.now() < until && isRclonePid(pid)) await delay(200);

  if (isRclonePid(pid)) {
    log.error('Stale rclone.exe pid ' + pid + ' survived taskkill');
    setState('error', 'Stale rclone.exe pid ' + pid + ' is still running; kill it or restart Windows');
    return false;
  }
  removePidFile();
  return true;
}

// ---------- process ----------

function buildArgs() {
  return [
    'mount', cfg.remote, cfg.driveLetter,
    '--read-only',
    '--network-mode',
    '--vfs-cache-mode', 'full',
    '--vfs-cache-max-size', String(cfg.rcloneCacheMaxSize),
    '--vfs-cache-max-age', '168h',
    '--dir-cache-time', '168h',
    '--vfs-read-chunk-size', '16M',
    '--vfs-read-chunk-size-limit', '256M',
    '--vfs-read-ahead', '128M',
    '--buffer-size', '32M',
    '--drive-pacer-min-sleep', '10ms',
    '--drive-pacer-burst', '200',
    '--cache-dir', cfg.rcloneCacheDir,
    '--rc',
    '--rc-addr', '127.0.0.1:' + cfg.rcPort,
  ].concat(cfg.rcloneExtraFlags.map(String));
}

function rcCall(method, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port: cfg.rcPort,
      path: '/' + method,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        Authorization: 'Basic ' + Buffer.from(rcUser + ':' + rcPass).toString('base64'),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; if (text.length > 65536) req.destroy(); });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('rc ' + method + ' HTTP ' + res.statusCode));
        try {
          const json = text ? JSON.parse(text) : {};
          if (json && json.error) return reject(new Error(json.error));
          return resolve(json && json.result !== undefined ? json.result : json);
        } catch (_) {
          return reject(new Error('rc ' + method + ' returned invalid JSON'));
        }
      });
    });
    req.setTimeout(timeoutMs || RC_TIMEOUT_MS, () => req.destroy(new Error('rc ' + method + ' timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

function waitExit(c, ms) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const onExit = () => finish(true);
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      c.removeListener('exit', onExit);
      resolve(ok);
    };
    c.once('exit', onExit);
    if (c.exitCode !== null || c.signalCode) return finish(true);
    timer = setTimeout(() => finish(false), ms);
  });
}

const TS_PREFIX = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?\s+/;

function logStderrLine(raw) {
  const line = redact(raw);
  const message = line.replace(TS_PREFIX, '');
  if (/\b(?:ERROR|NOTICE)\b/.test(message)) {
    const now = Date.now();
    if (now - (warnSeen.get(message) || 0) >= WARN_DEDUPE_MS) {
      warnSeen.set(message, now);
      log.warn('rclone: ' + message);
      if (warnSeen.size > 500) {
        for (const [key, t] of warnSeen) if (now - t >= 60000) warnSeen.delete(key);
      }
    }
  }
  log.debug('rclone: ' + line);
}

function readStderr(c) {
  let buf = '';
  c.stderr.setEncoding('utf8');
  c.stderr.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (!line) continue;
      stderrTail.push(redact(line));
      if (stderrTail.length > 12) stderrTail.shift();
      logStderrLine(line);
    }
    if (buf.length > 4096) buf = buf.slice(-4096);
  });
}

function notifyDriveRemoved() {
  const exe = path.join(cfg.root, 'Archive.exe');
  if (!fs.existsSync(exe)) {
    log.warn('Archive.exe is missing; cannot clear the Explorer drive icon for ' + cfg.driveLetter);
    return;
  }
  try {
    const p = cp.spawn(exe, ['--drive-removed', cfg.driveLetter], {
      windowsHide: true,
      stdio: 'ignore',
      detached: true,
    });
    p.on('error', (e) => log.warn('Drive-removed notification failed: ' + e.message));
    p.unref();
  } catch (e) {
    log.warn('Drive-removed notification failed: ' + e.message);
  }
}

async function waitUntilReady(deadline) {
  const c = child;
  while (!stopping && owned && child === c) {
    try {
      await fs.promises.readdir(cfg.sourceRoot);
      if (stopping || !owned || child !== c) return;
      setState('mounted', cfg.driveLetter + ' is ready (read-only)');
      log.info('Mount ready at ' + cfg.driveLetter);
      return;
    } catch (_) { /* WinFsp mount not ready yet */ }

    if (Date.now() >= deadline) {
      const secs = Math.round(READY_TIMEOUT_MS / 1000);
      let msg = 'Mount did not appear at ' + cfg.driveLetter + ' within ' + secs + ' s; rclone was stopped';
      log.error('Mount did not appear at ' + cfg.driveLetter + ' within ' + secs + ' s; stopping rclone');
      owned = false;
      child = null;
      killPidTree(c.pid);
      const gone = await waitExit(c, KILL_WAIT_MS);
      if (!gone && isRclonePid(c.pid)) {
        log.error('rclone pid ' + c.pid + ' survived taskkill after mount timeout');
        msg = 'Mount did not appear at ' + cfg.driveLetter + ' within ' + secs + ' s; rclone pid ' + c.pid + ' is still running';
        child = c;
        owned = true;
      } else {
        removePidFile();
      }
      setState('error', msg);
      return;
    }
    await delay(READY_POLL_MS);
  }
}

async function doStart() {
  if (!(await cleanupStalePid())) return;

  if (drivePresent()) {
    owned = false;
    setState('external', cfg.driveLetter + ' is already mounted; Archive leaves it alone');
    log.info('External mount at ' + cfg.driveLetter + '; not managing it');
    return;
  }

  try { fs.mkdirSync(cfg.rcloneCacheDir, { recursive: true }); }
  catch (e) { log.warn('Cannot create rclone cache dir ' + cfg.rcloneCacheDir + ': ' + e.message); }

  rcUser = 'archive-' + crypto.randomBytes(6).toString('hex');
  rcPass = crypto.randomBytes(24).toString('base64url');
  stderrTail = [];
  warnSeen.clear();
  owned = true;
  setState('starting', 'Mounting ' + cfg.remote + ' at ' + cfg.driveLetter + ' (read-only)...');
  log.info('Starting rclone mount at ' + cfg.driveLetter + ' (rc 127.0.0.1:' + cfg.rcPort + ')');

  const deadline = Date.now() + READY_TIMEOUT_MS;
  let c;
  try {
    c = cp.spawn(cfg.rclonePath, buildArgs(), {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: Object.assign({}, process.env, { RCLONE_RC_USER: rcUser, RCLONE_RC_PASS: rcPass }),
    });
  } catch (e) {
    owned = false;
    setState('error', 'Cannot start rclone: ' + e.message);
    log.error('Cannot start rclone', e);
    return;
  }
  child = c;
  if (c.pid) writePidFile(c.pid);
  readStderr(c);

  c.on('error', (e) => {
    if (child === c) child = null;
    if (!c.pid || c.exitCode !== null) removePidFile();
    if (stopping || !owned) return;
    owned = false;
    const msg = e.code === 'ENOENT'
      ? 'rclone not found ("' + cfg.rclonePath + '"); set "rclonePath" in config.json'
      : 'rclone failed to start: ' + e.message;
    setState('error', msg);
    log.error('Mount failed: ' + msg);
  });

  c.on('exit', (code, signal) => {
    if (child === c) child = null;
    removePidFile();
    if (stopping || !owned) return;
    owned = false;
    const how = code !== null ? 'code ' + code : 'signal ' + signal;
    const tail = stderrTail.length ? ': ' + stderrTail[stderrTail.length - 1] : '';
    const msg = 'rclone exited (' + how + ')' + tail;
    setState('error', msg);
    log.error('Mount failed: ' + msg);
  });

  await waitUntilReady(deadline);
}

function start() {
  if (!cfg) throw new Error('mount.init() was not called');
  if (stopping) return Promise.reject(new Error('mount manager is stopping'));
  if (!startPromise) startPromise = doStart();
  return startPromise;
}

async function stop(reason) {
  if (stopping) return;
  stopping = true;

  if (!owned || !child) return;

  setState('stopping', 'Unmounting ' + cfg.driveLetter + '...');
  log.info('Stopping rclone mount' + (reason ? ' (' + reason + ')' : ''));
  const c = child;

  try { await rcCall('core/quit', {}, 2000); }
  catch (e) { log.debug('rc core/quit: ' + e.message); }

  let exited = await waitExit(c, EXIT_WAIT_MS);
  if (!exited) {
    log.warn('rclone did not quit in time; killing its process tree');
    killPidTree(c.pid);
    exited = await waitExit(c, KILL_WAIT_MS);
  }

  if (exited) {
    owned = false;
    removePidFile();
    log.info('Mount stopped');
    setState('unmounted', 'Mount stopped');
    notifyDriveRemoved();
  } else {
    log.error('rclone still running, pid ' + c.pid);
    setState('error', 'rclone still running, pid ' + c.pid);
  }
}

// Last-resort synchronous kill for the uncaughtException handler.
function killSync() {
  const c = child;
  if (!c || !c.pid || !owned) return;
  killPidTree(c.pid);
  if (!isRclonePid(c.pid)) {
    removePidFile();
    child = null;
    owned = false;
  }
}

// Called by the scanner (M3) before a rescan. Owned mounts only.
async function refresh() {
  if (!owned) throw new Error('Mount is external; restart it to see new uploads');
  mountState.refreshWarning = '';
  try {
    const result = await rcCall('vfs/refresh', { recursive: 'true' }, REFRESH_TIMEOUT_MS);
    if (!result || result[''] !== 'OK') throw new Error('rclone root refresh failed: ' + (result && result[''] || 'missing result'));
  } catch (e) {
    mountState.refreshWarning = 'Using cached directory listings: ' + e.message;
    throw e;
  }
}

function init(config, sharedState, changed) {
  cfg = config;
  mountState = sharedState;
  onChange = typeof changed === 'function' ? changed : () => {};
  pidFile = path.join(cfg.dataDir, 'rclone.pid');
  setState('idle', 'Mount manager ready');
}

module.exports = { init, start, stop, refresh, killSync };
