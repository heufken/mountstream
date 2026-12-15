// Archive · lib/log.js · added in M1
'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const emitter = new EventEmitter();
emitter.setMaxListeners(100);

const RING_MAX = 300;
const KEEP_DAYS = 14;
const LOG_LIMIT = 50 * 1024 * 1024;
const STARTUP_LIMIT = 1024 * 1024;
const ring = [];
const counts = { warn: 0, error: 0 };
let seq = 0;
let logsDir = null;
let active = null;
let closing = null;
let retryAt = 0;

const pad = (n, w) => String(n).padStart(w || 2, '0');
const ymd = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const hms = (d) => pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);

// Check parents first so even creating a missing logs folder can't cross a junction.
function directory(dir, create) {
  const parent = path.dirname(dir);
  if (dir !== parent && !directory(parent, create)) return false;
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat) return stat.isDirectory();
  if (!create) return false;
  fs.mkdirSync(dir);
  return true;
}

function logStat(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Not a private log file');
  return stat;
}

function openLog(file, stat) {
  const { O_WRONLY, O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  const flags = O_WRONLY | O_APPEND | (O_NOFOLLOW || 0) | (stat ? 0 : O_CREAT | O_EXCL);
  const fd = fs.openSync(file, flags);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 ||
        (stat && (stat.ino !== opened.ino || stat.dev !== opened.dev))) throw new Error('Log file changed');
    return fd;
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

// Buffer.write never splits a UTF-8 character. Always leave room for the newline.
function encode(line, limit) {
  const data = Buffer.allocUnsafe(Math.min(limit, Buffer.byteLength(line) + 1));
  const end = data.write(line, 0, data.length - 1);
  data[end] = 10;
  return end + 1 === data.length ? data : data.subarray(0, end + 1);
}

function appendStartup(dir, msg) {
  try {
    dir = path.resolve(dir);
    if (!directory(dir, true)) return;
    const file = path.join(dir, 'startup-error.log');
    const line = encode(new Date(Date.now()).toISOString() + ' ' + msg, STARTUP_LIMIT);
    let stat = logStat(file);
    if (stat && stat.size + line.length > STARTUP_LIMIT) {
      logStat(file + '.1');
      fs.renameSync(file, file + '.1');
      stat = undefined;
    }
    const fd = openLog(file, stat);
    try { fs.writeFileSync(fd, line); }
    finally { fs.closeSync(fd); }
  } catch (_) { /* logging a startup failure must not mask it */ }
}

function trim(dir, target, reserve = 0) {
  const cutoff = Date.now() - KEEP_DAYS * 86400000;
  const candidates = [];
  const removed = { files: 0, bytes: 0 };
  let free = LOG_LIMIT;
  function remove(file, stat) {
    try {
      const current = logStat(file);
      if (!current || current.ino !== stat.ino || current.dev !== stat.dev ||
          current.mtimeMs !== stat.mtimeMs || current.size !== stat.size) return;
      fs.unlinkSync(file);
      removed.files++;
      removed.bytes += stat.size;
      free += stat.size;
    } catch (_) { /* leave locked files for the next pass */ }
  }

  for (const name of fs.readdirSync(dir)) {
    if (!/^archive-\d{4}-\d\d-\d\d\.log$/.test(name)) continue;
    const date = name.slice(8, 18);
    const day = new Date(date);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) continue;
    const file = path.join(dir, name);
    let stat;
    try { stat = logStat(file); } catch (_) { continue; }
    if (!stat) continue;
    if (file === active?.file && active.stream.writableLength) {
      free -= Math.max(active.size, stat.size);
      continue;
    }
    free -= stat.size;
    if (stat.mtimeMs < cutoff || stat.size + (file === target ? reserve : 0) > LOG_LIMIT) remove(file, stat);
    else if (file !== target) candidates.push({ file, stat });
  }
  if (free < reserve) {
    candidates.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);
    for (const { file, stat } of candidates) {
      if (free >= reserve) break;
      remove(file, stat);
    }
  }
  return { free, removed };
}

function prune(dir) {
  try {
    dir = path.resolve(dir);
    if (dir === logsDir) retryAt = 0;
    if (dir === active?.dir) closeStream();
    if (directory(dir, false)) return trim(dir).removed;
  } catch (_) { /* pruning is best-effort */ }
  return { files: 0, bytes: 0 };
}

function init(dir) {
  closeStream();
  logsDir = null;
  retryAt = 0;
  try {
    dir = path.resolve(dir);
    if (!directory(dir, true)) return;
    logsDir = dir;
    trim(dir);
  } catch (_) { /* keep the in-memory log available */ }
}

function closeStream() {
  if (active && !closing) closing = new Promise((resolve) => active.stream.close(resolve));
  return closing;
}

function diskError() {
  // A locked log must not turn every subsequent line into a synchronous disk probe.
  retryAt = Date.now() + 60000;
}

function append(dir, day, data) {
  if (retryAt && Date.now() < retryAt) return;
  // Drain queued writes before recycling a full day's file, including on Windows.
  if (active && (closing || active.dir !== dir || active.day !== day || active.free < data.length)) {
    closeStream().then(() => append(dir, day, data));
    return;
  }
  try {
    if (!active) {
      const file = path.join(dir, 'archive-' + day + '.log');
      if (!directory(dir, true)) return diskError();
      const { free } = trim(dir, file, data.length);
      if (free < data.length) return diskError();
      const stat = logStat(file);
      const stream = fs.createWriteStream(file, { fd: openLog(file, stat), flags: 'a' });
      stream.on('error', diskError);
      stream.once('close', () => { active = closing = null; });
      active = { dir, file, day, stream, free, size: stat?.size || 0 };
      retryAt = 0;
    }
    active.free -= data.length;
    active.size += data.length;
    active.stream.write(data);
  } catch (_) { diskError(); }
}

function write(level, msg, err) {
  const d = new Date(Date.now());
  let text = String(msg);
  if (err) text += ' | ' + (err.stack ? err.stack : String(err));

  const entry = { seq: ++seq, t: d.getTime(), level, msg: text };
  ring.push(entry);
  if (ring.length > RING_MAX) ring.shift();
  if (level === 'warn') counts.warn++;
  else if (level === 'error') counts.error++;

  const line = hms(d) + ' ' + level.toUpperCase().padEnd(5) + ' ' + text.replace(/\r?\n/g, '\n    ');
  if (logsDir && entry.t >= retryAt) append(logsDir, ymd(d), encode(line, LOG_LIMIT));
  if (process.stdout && process.stdout.isTTY) console.log(line);
  emitter.emit('line', entry);
}

async function flush() {
  while (active) await closeStream();
}

module.exports = {
  init,
  prune,
  appendStartup,
  info: (m, e) => write('info', m, e),
  warn: (m, e) => write('warn', m, e),
  error: (m, e) => write('error', m, e),
  debug: (m, e) => { if (process.env.ARCHIVE_DEBUG) write('debug', m, e); },
  tail: (n) => ring.slice(-n),
  counts: () => ({ warn: counts.warn, error: counts.error }),
  on: (ev, fn) => emitter.on(ev, fn),
  flush,
};