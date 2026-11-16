// Archive · lib/log.js · added in M1
'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const emitter = new EventEmitter();
emitter.setMaxListeners(100);

const RING_MAX = 300;
const KEEP_DAYS = 14;
const ring = [];
const counts = { warn: 0, error: 0 };
let seq = 0;
let logsDir = null;
let stream = null;
let streamDay = '';

const pad = (n, w) => String(n).padStart(w || 2, '0');
const ymd = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const hms = (d) => pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);

function init(dir) {
  logsDir = dir;
  fs.mkdirSync(dir, { recursive: true });
  try {
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    for (const f of fs.readdirSync(dir)) {
      if (!/^archive-\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue;
      const full = path.join(dir, f);
      if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
    }
  } catch (_) { /* pruning is best-effort */ }
}

function getStream(d) {
  const day = ymd(d);
  if (!stream || day !== streamDay) {
    if (stream) stream.end();
    stream = fs.createWriteStream(path.join(logsDir, 'archive-' + day + '.log'), { flags: 'a' });
    stream.on('error', () => { /* never let logging crash the server */ });
    streamDay = day;
  }
  return stream;
}

function write(level, msg, err) {
  const d = new Date();
  let text = String(msg);
  if (err) text += ' | ' + (err.stack ? err.stack : String(err));

  const entry = { seq: ++seq, t: d.getTime(), level, msg: text };
  ring.push(entry);
  if (ring.length > RING_MAX) ring.shift();
  if (level === 'warn') counts.warn++;
  else if (level === 'error') counts.error++;

  const line = hms(d) + ' ' + level.toUpperCase().padEnd(5) + ' ' + text.replace(/\r?\n/g, '\n    ');
  if (logsDir) { try { getStream(d).write(line + '\n'); } catch (_) { /* ignore */ } }
  if (process.stdout && process.stdout.isTTY) console.log(line);
  emitter.emit('line', entry);
}

function flush() {
  return new Promise((resolve) => {
    if (!stream) return resolve();
    const s = stream;
    stream = null;
    streamDay = '';
    return s.end(resolve);
  });
}

module.exports = {
  init,
  info: (m, e) => write('info', m, e),
  warn: (m, e) => write('warn', m, e),
  error: (m, e) => write('error', m, e),
  debug: (m, e) => { if (process.env.ARCHIVE_DEBUG) write('debug', m, e); },
  tail: (n) => ring.slice(-n),
  counts: () => ({ warn: counts.warn, error: counts.error }),
  on: (ev, fn) => emitter.on(ev, fn),
  flush,
};