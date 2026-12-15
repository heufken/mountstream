// Archive · lib/mount.js · added in M2
'use strict';

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { setTimeout: delay } = require('node:timers/promises');
const log = require('./log');
const { withTimeout, POWERSHELL } = require('./util');

const READY_POLL_MS = 500;
const READY_TIMEOUT_MS = 90000;
const SOURCE_CHECK_TIMEOUT_MS = 3000;
const EXIT_WAIT_MS = 5000;
const KILL_WAIT_MS = 2000;
const RC_TIMEOUT_MS = 4000;
const REFRESH_TIMEOUT_MS = 30000;
const WARN_DEDUPE_MS = 10000;
const STALE_WAIT_MS = 5000;
const PROCESS_QUERY_MS = 5000;

const PID_PROBE = Buffer.from(`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try { $target = [System.Diagnostics.Process]::GetProcessById([int]$env:ARCHIVE_MOUNT_PID) }
catch [System.ArgumentException] { exit 0 }
try {
  # Keep the process handle open so Windows cannot reuse the PID during verification or termination.
  $null = $target.Handle
  $filetime = $target.StartTime.ToFileTimeUtc().ToString([System.Globalization.CultureInfo]::InvariantCulture)
  if ($env:ARCHIVE_MOUNT_FILETIME -and $filetime -cne $env:ARCHIVE_MOUNT_FILETIME) { exit 0 }
  $executable = $target.MainModule.FileName
  if (!$executable) { exit 1 }
  if (!$env:ARCHIVE_MOUNT_FILETIME) {
    @{ pid = $target.Id; filetime = $filetime; executable = $executable } | ConvertTo-Json -Compress
    exit 0
  }
  if (![string]::Equals($executable, $env:ARCHIVE_MOUNT_EXE, [StringComparison]::Ordinal)) { exit 0 }
  try {
    if (!$target.HasExited) { $target.Kill() }
    if (!$target.WaitForExit(${STALE_WAIT_MS})) { 'running'; exit 0 }
  } catch {
    if (!$target.HasExited) { 'running'; exit 0 }
  }
  'stopped'
} finally {
  $target.Dispose()
}
`, 'utf16le').toString('base64');

function inspectPid(pid, stale) {
  try {
    const r = cp.spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', PID_PROBE], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: PROCESS_QUERY_MS + (stale ? STALE_WAIT_MS : 0),
      env: {
        ...process.env,
        ARCHIVE_MOUNT_PID: String(pid),
        ARCHIVE_MOUNT_FILETIME: stale ? stale.filetime : '',
        ARCHIVE_MOUNT_EXE: stale ? stale.executable : '',
      },
    });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error('PowerShell exited with ' + (r.status ?? r.signal));
    return r.stdout.trim();
  } catch (e) {
    log.warn('Cannot inspect rclone pid ' + pid + ': ' + e.message);
    return null;
  }
}

function parsePidIdentity(text) {
  const record = JSON.parse(text);
  if (!Number.isInteger(record?.pid) || record.pid < 1 || record.pid > 0x7fffffff) return null;
  if (typeof record.filetime !== 'string' || !/^[1-9]\d{0,18}$/.test(record.filetime)) return null;
  if (typeof record.executable !== 'string' || !path.win32.isAbsolute(record.executable) ||
      record.executable.includes('\0')) return null;
  return { pid: record.pid, filetime: record.filetime, executable: record.executable };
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

function create(cfg, mountState, changed) {
  const pidFile = cfg.mountPidFile || path.join(cfg.dataDir, 'rclone.pid');
  let child = null;
  let owned = false;
  let stopping = false;
  let startPromise = null;
  let startAbort = null;
  let rcUser = '';
  let rcPass = '';
  let previewHttp = null;
  let previewPass = '';
  let ownedPid = null;
  let stderrTail = [];
  const warnSeen = new Map();

  function setState(name, detail) {
    if (!mountState) return;
    mountState.state = name;
    mountState.detail = detail;
    mountState.managed = owned;
    mountState.drive = cfg.driveLetter;
    mountState.remote = cfg.remote;
    try { if (typeof changed === 'function') changed(); } catch (_) { /* UI update is best-effort */ }
  }

  function redact(text) {
    let s = String(text);
    if (rcUser) s = s.split(rcUser).join('***');
    if (rcPass) s = s.split(rcPass).join('***');
    if (previewPass) s = s.split(previewPass).join('***');
    return s;
  }

  // ---------- rclone.pid ----------

  function writePidFile(pid) {
    try {
      const result = inspectPid(pid);
      if (!result) return;
      const identity = parsePidIdentity(result);
      if (identity?.pid !== pid) throw new Error('invalid process identity');
      const tmp = pidFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(identity));
      fs.renameSync(tmp, pidFile);
      ownedPid = identity;
    } catch (e) {
      log.warn('Cannot write ' + pidFile + ': ' + e.message);
    }
  }

  function readPidFile() {
    try {
      return parsePidIdentity(fs.readFileSync(pidFile, 'utf8'));
    } catch (_) { return null; }
  }

  function removePidFile() {
    try { fs.unlinkSync(pidFile); } catch (_) { /* already gone */ }
  }

  function removeChildPidFile() {
    if (!ownedPid) return;
    const record = readPidFile();
    if (record?.pid === ownedPid.pid && record.filetime === ownedPid.filetime &&
        record.executable === ownedPid.executable) removePidFile();
  }

  // A hard crash can leave an rclone process and its PID record behind. Only stop a
  // verified orphan before deciding whether the drive is available.
  async function cleanupStalePid() {
    const stale = readPidFile();
    if (stale) {
      const result = inspectPid(stale.pid, stale);
      if (result === 'running') {
        log.error('Stale rclone pid ' + stale.pid + ' survived termination');
        setState('error', 'Stale rclone pid ' + stale.pid + ' is still running; kill it or restart Windows');
        return false;
      }
      if (result === 'stopped') log.warn('Stale rclone pid ' + stale.pid + ' stopped');
      else if (result !== '') return null;
    }
    removePidFile();
    return true;
  }

  // ---------- process ----------

  function buildArgs() {
    const explicitCache = cfg.diskCacheExplicit ?? (typeof cfg.diskCache === 'boolean');
    const args = [
      'mount', cfg.remote, cfg.driveLetter,
      '--read-only',
      '--network-mode',
      '--vfs-cache-mode', explicitCache && cfg.diskCache ? 'full' : 'off',
      '--vfs-cache-max-size', String(cfg.rcloneCacheMaxSize),
      '--dir-cache-time', '168h',
      '--vfs-read-chunk-size', '16M',
      '--vfs-read-chunk-size-limit', '256M',
      '--buffer-size', '32M',
      '--drive-pacer-min-sleep', '10ms',
      '--drive-pacer-burst', '200',
      '--cache-dir', cfg.rcloneCacheDir,
      '--rc',
      '--rc-addr', '127.0.0.1:' + cfg.rcPort,
    ];
    const flags = cfg.rcloneExtraFlags;
    for (let i = 0; i < flags.length; i++) {
      const flag = String(flags[i]);
      if (/^--rc(?:=|$)/.test(flag)) continue;
      if (/^--rc-addr(?:=|$)/.test(flag) ||
          (explicitCache && /^--vfs-cache-mode(?:=|$)/.test(flag))) {
        if (!flag.includes('=') && i + 1 < flags.length && !String(flags[i + 1]).startsWith('-')) i++;
        continue;
      }
      args.push(flag);
    }
    return args;
  }

  function rcCall(method, body, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          req.destroy();
          reject(error);
        } else {
          resolve(result);
        }
      };
      const req = http.request({
        host: '127.0.0.1',
        port: cfg.rcPort,
        path: '/' + method,
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
          Authorization: 'Basic ' + Buffer.from(rcUser + ':' + rcPass).toString('base64'),
        },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('error', finish);
        res.on('aborted', () => finish(new Error('rc ' + method + ' response aborted')));
        res.on('data', (d) => {
          text += d;
          if (text.length > 65536) finish(new Error('rc ' + method + ' response too large'));
        });
        res.on('end', () => {
          if (res.statusCode !== 200) return finish(new Error('rc ' + method + ' HTTP ' + res.statusCode));
          try {
            const json = text ? JSON.parse(text) : {};
            if (json && json.error) return finish(new Error(json.error));
            return finish(null, json && json.result !== undefined ? json.result : json);
          } catch (_) {
            return finish(new Error('rc ' + method + ' returned invalid JSON'));
          }
        });
      });
      const timer = setTimeout(() => finish(new Error('rc ' + method + ' timed out')), timeoutMs || RC_TIMEOUT_MS);
      req.on('error', finish);
      req.end(payload);
    });
  }

  async function startPreviewHttp() {
    previewPass = crypto.randomBytes(24).toString('base64url');
    const { id, addr } = await rcCall('serve/start', {
      type: 'http',
      fs: cfg.remote,
      opt: {
        HTTP: { ListenAddr: ['127.0.0.1:0'] },
        Auth: { BasicUser: rcUser, BasicPass: previewPass },
        DisableDirList: true,
        DisableZip: true,
      },
      vfsOpt: { ReadOnly: true, CacheMode: 'off' },
    });
    try {
      if (!/^127\.0\.0\.1:\d+$/.test(addr)) throw new Error('rclone did not bind to loopback');
      const base = 'http://' + addr;
      const check = await fetch(base, {
        method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(RC_TIMEOUT_MS),
      });
      if (check.status !== 401) throw new Error('rclone HTTP did not require authentication');
      const authorization = 'Basic ' + Buffer.from(rcUser + ':' + previewPass).toString('base64');
      return { base, authorization };
    } catch (e) {
      await rcCall('serve/stop', { id }).catch(() => {});
      throw e;
    }
  }

  async function previewSource(file) {
    if (!owned || mountState.state !== 'mounted') return null;
    const rel = path.win32.relative(cfg.driveLetter + '\\', file);
    if (!rel || path.win32.isAbsolute(rel) || rel === '..' || rel.startsWith('..\\')) return null;
    // The listener lives inside the owned rclone process and stops with the mount.
    previewHttp ??= startPreviewHttp().catch((e) => {
      log.warn('Preview HTTP unavailable; using mounted files: ' + redact(e.message));
      return null;
    });
    const server = await previewHttp;
    if (!server) return null;
    return {
      url: server.base + '/' + rel.split('\\').map(encodeURIComponent).join('/'),
      authorization: server.authorization,
    };
  }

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

  async function waitUntilReady(deadline, signal) {
    const c = child;
    while (!signal.aborted) {
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        try {
          await withTimeout(fs.promises.readdir(cfg.sourceRoot), remaining, 'mount readdir', signal);
          if (signal.aborted) return;
          if (Date.now() < deadline) {
            setState('mounted', cfg.driveLetter + ' is ready (read-only)');
            log.info('Mount ready at ' + cfg.driveLetter);
            return;
          }
        } catch (_) { /* WinFsp mount not ready yet */ }
      }
      if (signal.aborted) return;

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
          removeChildPidFile();
        }
        setState('error', msg);
        return;
      }
      try {
        await delay(Math.min(READY_POLL_MS, deadline - Date.now()), undefined, { signal });
      } catch (e) {
        if (!signal.aborted) throw e;
      }
    }
  }

  async function doStart() {
    const signal = startAbort.signal;
    if (cfg.sourceMode === 'local') {
      setState('starting', 'Checking the library folder...');
      try {
        const readable = fs.promises.opendir(cfg.sourceRoot).then((dir) => dir.close());
        await withTimeout(readable, SOURCE_CHECK_TIMEOUT_MS, 'Folder check', signal);
        if (!signal.aborted) setState('local', 'Library folder is ready');
      } catch (e) {
        if (!signal.aborted) setState('error', 'Cannot read the library folder: ' + e.message);
      }
      return;
    }

    // Keep one PID filename for this remote, even if a second source is added later.
    if (cfg.mountPidFile && cfg.sourcesExplicit === false && !fs.existsSync(pidFile)) {
      try { fs.renameSync(path.join(cfg.dataDir, 'rclone.pid'), pidFile); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    const cleaned = await cleanupStalePid();
    if (cleaned === false) return;

    if (stopping) return;
    try {
      await withTimeout(fs.promises.stat(cfg.sourceRoot), SOURCE_CHECK_TIMEOUT_MS, 'Drive check', signal);
      if (stopping) return;
      if (cfg.sourceMode === 'rclone') {
        setState('error', cfg.driveLetter + ' is already occupied; choose a free drive or use an existing folder');
      } else {
        setState('external', cfg.driveLetter + ' is already mounted; Archive leaves it alone');
      }
      return;
    } catch (e) {
      if (stopping) return;
      if (e.code !== 'ENOENT') {
        setState('error', 'Cannot check drive ' + cfg.driveLetter + ': ' + e.message);
        return;
      }
    }
    if (cleaned === null) {
      setState('error', 'Cannot verify the previous rclone process; restart Archive to retry');
      return;
    }

    rcUser = 'archive-' + crypto.randomBytes(6).toString('hex');
    rcPass = crypto.randomBytes(24).toString('base64url');
    previewHttp = null;
    previewPass = '';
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
      startAbort?.abort();
      if (child === c) child = null;
      if (!c.pid || c.exitCode !== null) removeChildPidFile();
      if (stopping || !owned) return;
      owned = false;
      const msg = e.code === 'ENOENT'
        ? 'rclone not found ("' + cfg.rclonePath + '"); set "rclonePath" in config.json'
        : 'rclone failed to start: ' + e.message;
      setState('error', msg);
      log.error('Mount failed: ' + msg);
    });

    c.on('exit', (code, signal) => {
      startAbort?.abort();
      if (child === c) child = null;
      removeChildPidFile();
      if (stopping || !owned) return;
      owned = false;
      const how = code !== null ? 'code ' + code : 'signal ' + signal;
      const tail = stderrTail.length ? ': ' + stderrTail[stderrTail.length - 1] : '';
      const msg = 'rclone exited (' + how + ')' + tail;
      setState('error', msg);
      log.error('Mount failed: ' + msg);
    });

    await waitUntilReady(deadline, signal);
  }

  function start() {
    if (stopping) return Promise.reject(new Error('mount manager is stopping'));
    if (owned && child && !startPromise) return Promise.resolve();
    if (!startPromise) {
      startAbort = new AbortController();
      startPromise = doStart().finally(() => {
        startAbort = null;
        startPromise = null;
      });
    }
    return startPromise;
  }

  async function stop(reason) {
    if (stopping) return;
    stopping = true;
    startAbort?.abort();
    if (startPromise) {
      // A readiness timeout may already be stopping this child.
      try { await startPromise; }
      catch (e) { log.debug('Mount startup: ' + e.message); }
    }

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
      removeChildPidFile();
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
      removeChildPidFile();
      child = null;
      owned = false;
    }
  }

  // Called by the scanner (M3) before a rescan. Owned mounts only.
  async function refresh(signal, folder) {
    if (cfg.sourceMode === 'local') return;
    if (!owned) throw new Error('Mount is external; restart it to see new uploads');
    try {
      const result = await rcCall('vfs/refresh', { recursive: 'true', dir: folder }, REFRESH_TIMEOUT_MS, signal);
      const key = folder ?? '';
      if (result?.[key] !== 'OK' || Object.keys(result).length !== 1) {
        throw new Error(`rclone ${folder ? 'folder' : 'root'} refresh failed: ` + (result?.[key] || 'missing result'));
      }
      mountState.refreshWarning = '';
    } catch (e) {
      if (!signal?.aborted) mountState.refreshWarning = 'Directory refresh failed: ' + e.message;
      throw e;
    }
  }

  setState('idle', 'Mount manager ready');
  return { start, stop, refresh, killSync, previewSource };
}

module.exports = { create };
