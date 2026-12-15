// Archive · lib/previews.js · added in M7
'use strict';

const fs = require('fs');
const path = require('path');

const log = require('./log');
const media = require('./media');
const { abortError, run } = require('./util');

const ID_RE = /^[0-9a-f]{16}$/;
const CACHE_LIMIT = 64 * 1024 * 1024;
// Uncached mounts can spend several seconds on each remote seek.
const TIMEOUT_MS = 120000;
const TILE = 'trim=end_frame=1,setpts=PTS-STARTPTS,scale=192:108:' +
  'force_original_aspect_ratio=decrease:force_divisible_by=2,pad=192:108:(ow-iw)/2:(oh-ih)/2';

let cfg = null;
let getLibrary = () => ({ videos: {} });
let shouldWait = () => false;
let previewSource;
let job = null;
let lastError = '';
const cache = new Map();
let bytesUsed = 0;

function errText(e) {
  const s = String((e && e.message) || e).replace(/\r?\n/g, ' ');
  return s.length > 300 ? s.slice(0, 300) : s;
}

function filename(id) {
  return path.join(cfg.previewsDir, id + '.jpg');
}

function forget(id) {
  bytesUsed -= cache.get(id);
  cache.delete(id);
}

function trim(limit) {
  for (const id of cache.keys()) {
    if (bytesUsed <= limit) break;
    try {
      fs.unlinkSync(filename(id));
    } catch (e) {
      if (e.code !== 'ENOENT') continue;
    }
    forget(id);
  }
  return bytesUsed <= limit;
}

function touch(id) {
  const size = cache.get(id);
  if (size === undefined) return;
  cache.delete(id);
  cache.set(id, size);
  // Record recency explicitly: filesystem reads need not update access time.
  const now = new Date();
  fs.utimes(filename(id), now, now, (e) => {
    if (e && e.code !== 'ENOENT') log.warn('Cannot update preview recency for ' + id + ': ' + e.message);
  });
}

function init(config, libraryGetter, opts) {
  cfg = config;
  getLibrary = libraryGetter;
  shouldWait = opts?.shouldWait || (() => false);
  previewSource = opts?.previewSource;
  lastError = '';
  cache.clear();
  bytesUsed = 0;
  fs.mkdirSync(cfg.previewsDir, { recursive: true });
  const sprites = [];
  for (const entry of fs.readdirSync(cfg.previewsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const file = path.join(cfg.previewsDir, name);
    try {
      if (/^[0-9a-f]{16}\.jpg\.\d+\.(?:tmp\.jpg|[012]\.tmp\.png)$/.test(name)) {
        fs.unlinkSync(file);
      } else if (/^[0-9a-f]{16}\.jpg$/.test(name)) {
        const stat = fs.statSync(file);
        sprites.push({ id: name.slice(0, 16), size: stat.size, usedAt: stat.mtimeMs });
      }
    } catch (e) {
      if (e.code !== 'ENOENT') log.warn('Cannot inspect preview ' + name + ': ' + e.message);
    }
  }
  for (const { id, size } of sprites.sort((a, b) => a.usedAt - b.usedAt)) {
    cache.set(id, size);
    bytesUsed += size;
  }
  if (!trim(CACHE_LIMIT)) log.warn('Could not trim preview cache to 64 MiB');
}

function status() {
  return {
    enabled: !!cfg?.hoverScrub,
    state: job && !job.controller.signal.aborted ? 'running' : lastError ? 'error' : 'idle',
    detail: lastError,
  };
}

async function ffmpeg(args, signal) {
  const r = await run(cfg.ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...args], {
    timeoutMs: TIMEOUT_MS,
    maxBuffer: 256 * 1024,
    signal,
  });
  if (signal.aborted || r.aborted) throw abortError();
  if (r.code !== 0) {
    const tail = String(r.stderr || '').trim().split(/\r?\n/).pop() || '';
    throw new Error((r.error ? r.error.message : 'ffmpeg exit ' + r.code) + (tail ? ': ' + tail : ''));
  }
}

async function renderSprite(video, hit, samples, out, signal) {
  const { file, entry } = hit;
  const source = await previewSource?.(file, entry.sourceId);
  if (signal.aborted) throw abortError();
  const input = source
    ? ['-protocol_whitelist', 'http,tcp', '-headers', 'Authorization: ' + source.authorization + '\r\n', '-i', source.url]
    : ['-i', file];
  const sample = (i) => ffmpeg([
    '-threads', '1', '-ss', (video.durationSec * (i + 0.5) / 3).toFixed(3), '-noaccurate_seek', ...input,
    '-map', '0:v:0', '-vf', TILE, '-frames:v', '1', '-threads', '1', '-y', samples[i],
  ], signal);
  const ends = await Promise.allSettled([sample(0), sample(2)]);
  for (const end of ends) if (end.status === 'rejected') throw end.reason;

  const thumb = path.join(cfg.thumbsDir, video.id + '.jpg');
  const middle = fs.existsSync(thumb) ? thumb : samples[1];
  if (middle === samples[1]) await sample(1);
  await ffmpeg([
    '-i', samples[0], '-i', middle, '-i', samples[2],
    '-filter_complex', '[1:v]' + TILE + '[mid];[0:v][mid][2:v]hstack=inputs=3[out]',
    '-map', '[out]', '-frames:v', '1', '-q:v', '4', '-y', out,
  ], signal);
}

async function generate(video, signal) {
  const hit = await media.resolvePath(video, null, signal);
  if (signal.aborted) throw abortError();
  if (!hit) throw new Error('Source unavailable. Run Rescan to refresh the library.');

  const target = filename(video.id);
  const work = target + '.' + process.pid;
  const tmp = work + '.tmp.jpg';
  const samples = [0, 1, 2].map((i) => work + '.' + i + '.tmp.png');
  try {
    await renderSprite(video, hit, samples, tmp, signal);
    const st = fs.statSync(tmp);
    if (!st.isFile() || st.size === 0) throw new Error('empty preview sprite');
    if (st.size > CACHE_LIMIT || !trim(CACHE_LIMIT - st.size)) throw new Error('preview cache has no space');
    fs.renameSync(tmp, target);
    cache.set(video.id, st.size);
    bytesUsed += st.size;
    return true;
  } finally {
    for (const file of [tmp, ...samples]) {
      try { fs.unlinkSync(file); } catch (_) { /* already renamed or never created */ }
    }
  }
}

function request(id) {
  if (!cfg.hoverScrub || !ID_RE.test(id)) return false;
  if (cache.has(id)) {
    if (fs.existsSync(filename(id))) return true;
    forget(id);
  }
  if (shouldWait()) return false;
  if (job) return job.id === id && !job.controller.signal.aborted ? job.done : false;
  const video = getLibrary().videos[id];
  if (!video || !Number.isFinite(video.durationSec) || video.durationSec <= 0) return false;

  lastError = '';
  const controller = new AbortController();
  const done = generate(video, controller.signal).catch((e) => {
    if (!controller.signal.aborted) {
      lastError = errText(e);
      log.warn('Preview failed for ' + id + ': ' + lastError);
    }
    return false;
  }).finally(() => { job = null; });
  job = { id, controller, done };
  return done;
}

function cancel() {
  job?.controller.abort();
  return job?.done;
}

module.exports = { init, status, request, cancel, touch };
