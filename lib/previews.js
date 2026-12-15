// Archive · lib/previews.js · added in M7
'use strict';

const fs = require('fs');
const path = require('path');

const log = require('./log');
const media = require('./media');
const { abortError, isAbortError, run, withTimeout } = require('./util');

const ID_RE = /^[0-9a-f]{16}$/;
const CACHE_LIMIT = 64 * 1024 * 1024;
// Allow a quick return to the same tile to survive its 700 ms hover delay.
const LEAVE_GRACE_MS = 900;
const FAILURE_LIMIT = 3;
const COOLDOWN_MS = 60000;
const MAX_FAILURE_IDS = 256;
// Uncached mounts can spend several seconds on each remote seek.
const TIMEOUT_MS = 120000;
const TILE = 'trim=end_frame=1,setpts=PTS-STARTPTS,scale=192:108:' +
  'force_original_aspect_ratio=decrease:force_divisible_by=2,pad=192:108:(ow-iw)/2:(oh-ih)/2';

let cfg = null;
let getLibrary = () => ({ videos: {} });
let shouldWait = () => false;
let previewSource;
let job = null;
let pending = null;
let lastError = '';
const failures = new Map();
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
  failures.clear();
  cache.clear();
  bytesUsed = 0;
  fs.mkdirSync(cfg.previewsDir, { recursive: true });
  const sprites = [];
  for (const entry of fs.readdirSync(cfg.previewsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const file = path.join(cfg.previewsDir, name);
    try {
      if (/^[0-9a-f]{16}\.jpg$/.test(name)) {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1) continue;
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
    state: job ? 'running' : lastError ? 'error' : 'idle',
    detail: lastError,
  };
}

async function ffmpeg(args, signal) {
  const r = await run(cfg.ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...args], {
    timeoutMs: TIMEOUT_MS,
    maxBuffer: 256 * 1024,
    waitForClose: true,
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
  // The mount shares its HTTP listener across requests. Stop waiting, not the listener.
  const lookup = previewSource?.(file, entry.sourceId);
  const source = lookup && await withTimeout(Promise.resolve(lookup), TIMEOUT_MS, 'preview source', signal);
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
    if (signal.aborted) throw abortError();
    const st = fs.statSync(tmp);
    if (!st.isFile() || st.size === 0) throw new Error('empty preview sprite');
    if (st.size > CACHE_LIMIT || !trim(CACHE_LIMIT - st.size)) throw new Error('preview cache has no space');
    fs.renameSync(tmp, target);
    cache.set(video.id, st.size);
    bytesUsed += st.size;
    return true;
  } finally {
    for (const file of [tmp, ...samples]) {
      try { fs.unlinkSync(file); } catch (e) {
        if (e.code !== 'ENOENT') log.warn('Cannot remove preview work file for ' + video.id + ': ' + e.message);
      }
    }
  }
}

function recentFailures(id) {
  const now = Date.now();
  // Renewed entries move to the back, so only the expired prefix needs checking.
  for (const [key, failure] of failures) {
    if (failure.until > now) break;
    failures.delete(key);
  }
  return failures.get(id)?.count || 0;
}

function eligible(id) {
  if (!cfg.hoverScrub || shouldWait() || recentFailures(id) >= FAILURE_LIMIT) return null;
  const video = getLibrary().videos[id];
  return Number.isFinite(video?.durationSec) && video.durationSec > 0 ? video : null;
}

function subscribe(work, signal) {
  clearTimeout(work.grace);
  if (!signal) return work.shared ??= new Promise((resolve) => work.waiters.add(resolve));
  return new Promise((resolve) => {
    function finish(ready) {
      signal.removeEventListener('abort', leave);
      work.waiters.delete(finish);
      resolve(ready);
    }
    function leave() {
      finish(false);
      if (work.waiters.size) return;
      if (work === pending) pending = null;
      else if (!work.controller.signal.aborted) {
        work.grace = setTimeout(() => work.controller.abort(), LEAVE_GRACE_MS);
      }
    }
    work.waiters.add(finish);
    signal.addEventListener('abort', leave);
  });
}

function dropPending() {
  if (!pending) return;
  for (const finish of pending.waiters) finish(false);
  pending = null;
}

function start(video) {
  const work = pending;
  pending = null;
  job = work;
  lastError = '';
  work.controller = new AbortController();
  const { id, controller } = work;
  work.done = generate(video, controller.signal).catch((e) => {
    if (!controller.signal.aborted && !isAbortError(e) && work.waiters.size && !shouldWait()) {
      const count = recentFailures(id) + 1;
      failures.delete(id);
      if (failures.size >= MAX_FAILURE_IDS) failures.delete(failures.keys().next().value);
      failures.set(id, { count, until: Date.now() + COOLDOWN_MS });
      lastError = errText(e);
      log.warn('Preview failed for ' + id + ': ' + lastError);
    }
    return false;
  }).then((ready) => {
    if (ready) failures.delete(id);
    clearTimeout(work.grace);
    for (const finish of work.waiters) finish(ready);
    job = null;
    // Re-read the catalog and busy state only after all children closed and files were removed.
    if (pending) {
      const next = eligible(pending.id);
      if (next) start(next);
      else dropPending();
    }
  });
}

function request(id, signal) {
  if (!cfg.hoverScrub || signal?.aborted || !ID_RE.test(id)) return false;
  if (cache.has(id)) {
    if (fs.existsSync(filename(id))) return true;
    forget(id);
  }
  const video = eligible(id);
  if (!video) return false;
  if (pending && pending.id !== id) dropPending();
  if (job?.id === id && !job.controller.signal.aborted) return subscribe(job, signal);
  pending ??= { id, waiters: new Set() };
  const result = subscribe(pending, signal);
  if (!job) start(video);
  return result;
}

function cancel() {
  dropPending();
  if (!job) return;
  clearTimeout(job.grace);
  job.controller.abort();
  return job.done;
}

module.exports = { init, status, request, cancel, touch };
