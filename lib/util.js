// Archive · lib/util.js · added in M1 (extended in M3, M3.1b)
'use strict';

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const POWERSHELL = path.win32.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function abortError() {
  const e = new Error('aborted');
  e.name = 'AbortError';
  e.code = 'ABORT_ERR';
  return e;
}

function isAbortError(e) {
  return !!e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
}

// Resolves with the /api/hello JSON if an Archive server answers on the port, else null.
function probeHello(port, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({
      host: '127.0.0.1',
      port,
      path: '/api/hello',
      timeout: timeoutMs || 1500,
      headers: { Host: '127.0.0.1:' + port },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; if (body.length > 4000) req.destroy(); });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          resolve(j && j.app === 'archive' ? j : null);
        } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

const SMALL_FILE = 512 * 1024;
const HASH_CHUNK = 256 * 1024;

async function readChunk(fh, position, length, signal) {
  if (signal && signal.aborted) throw abortError();
  const buf = Buffer.allocUnsafe(length);
  let off = 0;
  while (off < length) {
    const { bytesRead } = await fh.read(buf, off, length - off, position + off);
    if (signal && signal.aborted) throw abortError();
    if (!bytesRead) break;
    off += bytesRead;
  }
  if (off !== length) {
    throw new Error('short read: expected ' + length + ' bytes at ' + position + ', got ' + off);
  }
  return buf;
}

// Content identity: sha1("v1|" + size + "|" + first 256 KB + last 256 KB).
// Files <= 512 KB are hashed whole.
async function contentId(file, size, opts) {
  const signal = opts && opts.signal;
  if (signal && signal.aborted) throw abortError();

  let fh;
  const close = async () => {
    if (!fh) return;
    const handle = fh;
    fh = null;
    try { await handle.close(); } catch (_) { /* ignore */ }
  };
  let onAbort;
  const abortPromise = signal && new Promise((_, reject) => {
    onAbort = () => {
      reject(abortError());
      void close();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  const work = (async () => {
    const handle = await fs.promises.open(file, 'r');
    fh = handle;
    try {
      if (signal && signal.aborted) throw abortError();
      const h = crypto.createHash('sha1');
      h.update('v1|' + size + '|');
      if (size <= SMALL_FILE) {
        if (size > 0) h.update(await readChunk(handle, 0, size, signal));
      } else {
        h.update(await readChunk(handle, 0, HASH_CHUNK, signal));
        h.update(await readChunk(handle, size - HASH_CHUNK, HASH_CHUNK, signal));
      }
      return h.digest('hex').slice(0, 16);
    } finally {
      await close();
    }
  })();

  if (!signal) return work;
  try {
    const id = await Promise.race([work, abortPromise]);
    if (signal.aborted) throw abortError();
    return id;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

const activeChildren = new Set();

function killChildren() {
  for (const child of activeChildren) {
    try { child.kill(); } catch (_) { /* already gone */ }
  }
}

// Runs a tool without a shell, collects capped output, kills it on timeout or abort.
function run(cmd, cmdArgs, opts) {
  const options = opts || {};
  const signal = options.signal;
  const timeoutMs = options.timeoutMs || 30000;
  const maxBuffer = options.maxBuffer || 1024 * 1024;
  return new Promise((resolve) => {
    let done = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;
    let killTimer = null;
    let childError = null;
    let child = null;
    let onAbort = null;

    const finish = (code, stdout, stderr, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (child) activeChildren.delete(child);
      resolve({ code, stdout, stderr, timedOut, aborted, error });
    };

    if (signal && signal.aborted) {
      return resolve({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: true, error: abortError() });
    }

    try {
      child = cp.spawn(cmd, cmdArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: false, error: e });
    }
    activeChildren.add(child);

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { if (stdout.length < maxBuffer) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < maxBuffer) stderr += d; });

    const kill = (why) => {
      clearTimeout(timer);
      // File-producing jobs must not clean up or reuse a path while the child can still write.
      try { child.kill(options.waitForClose ? 'SIGKILL' : undefined); } catch (_) { /* already gone */ }
      if (options.waitForClose || done) return;
      clearTimeout(killTimer);
      killTimer = setTimeout(() => finish(-1, stdout, stderr, why), 2000);
    };

    timer = setTimeout(() => {
      timedOut = true;
      kill(new Error(cmd + ' timed out'));
    }, timeoutMs);

    if (signal) {
      onAbort = () => {
        if (done) return;
        aborted = true;
        kill(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (e) => {
      if (options.waitForClose) childError = e;
      else finish(-1, stdout, stderr, e);
    });
    child.on('close', (code) => {
      if (aborted) finish(-1, stdout, stderr, abortError());
      else if (timedOut) finish(-1, stdout, stderr, new Error(cmd + ' timed out'));
      else if (childError) finish(-1, stdout, stderr, childError);
      else finish(code, stdout, stderr, null);
    });
    return undefined;
  });
}

// Races a promise against a timeout and an optional abort signal.
function withTimeout(promise, ms, label, signal) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    let onAbort = null;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value);
    };
    promise.then((v) => finish(null, v), (e) => finish(e));
    if (signal) {
      if (signal.aborted) return finish(abortError());
      onAbort = () => finish(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => finish(Object.assign(new Error(label + ' timed out'), { code: 'ETIMEDOUT' })), ms);
    return undefined;
  });
}

const STAT_TIMEOUT_MS = 2000;

function statWithTimeout(file, signal, remainingMs = STAT_TIMEOUT_MS) {
  if (signal && signal.aborted) return Promise.reject(abortError());
  return withTimeout(fs.promises.stat(file), Math.min(STAT_TIMEOUT_MS, remainingMs), 'stat', signal);
}

function writeJsonAtomic(file, obj, checkpoints) {
  const started = checkpoints && process.hrtime.bigint();
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const json = JSON.stringify(obj);
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, file);
    if (checkpoints) {
      checkpoints.writes++;
      checkpoints.bytes += Buffer.byteLength(json);
    }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* never created */ }
    if (checkpoints) checkpoints.failures++;
    throw e;
  } finally {
    if (checkpoints) checkpoints.ms += Number(process.hrtime.bigint() - started) / 1e6;
  }
}

module.exports = {
  delay, probeHello, contentId, run, withTimeout, statWithTimeout, POWERSHELL,
  killChildren, abortError, isAbortError, writeJsonAtomic,
};
