// Archive · lib/previews.js · added in M7
'use strict';

const fs = require('fs');
const path = require('path');

const log = require('./log');
const media = require('./media');
const { abortError, delay, run, statWithTimeout } = require('./util');

const ID_RE = /^[0-9a-f]{16}$/;
const TIMEOUT_MS = 120000;
const GAP_MS = 1200;
const WAIT_MS = 1000;
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;
const MIN_FRAMES = 2;
const MAX_FRAMES = 12;

let cfg = null;
let getLibrary = () => ({ videos: {} });
let shouldWait = () => false;
let running = null;
let abort = null;
let stopFlag = false;

let state = 'idle';
let detail = 'Previews ready';
let done = 0;
let total = 0;
let generated = 0;
let failed = 0;

function framesFor(config) {
  const n = Number(config && config.previewFrames);
  return Number.isFinite(n) ? Math.max(MIN_FRAMES, Math.min(MAX_FRAMES, Math.round(n))) : 6;
}

function errText(e) {
  const s = String((e && e.message) || e).replace(/\r?\n/g, ' ');
  return s.length > 300 ? s.slice(0, 300) : s;
}

function has(id) {
  if (!cfg || !ID_RE.test(String(id || ''))) return false;
  try {
    return fs.statSync(path.join(cfg.previewsDir, id + '.jpg')).isFile();
  } catch (_) {
    return false;
  }
}

function cleanupTemps() {
  let names;
  try { names = fs.readdirSync(cfg.previewsDir); } catch (_) { return; }
  const now = Date.now();
  for (const name of names) {
    if (!/^[0-9a-f]{16}\.\d+\.tmp\.jpg$/.test(name)) continue;
    const file = path.join(cfg.previewsDir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > TEMP_MAX_AGE_MS) fs.unlinkSync(file);
    } catch (_) { /* ignore */ }
  }
}

function init(config, libraryGetter, opts) {
  cfg = config;
  if (libraryGetter) getLibrary = libraryGetter;
  if (opts && opts.shouldWait) shouldWait = opts.shouldWait;
  fs.mkdirSync(cfg.previewsDir, { recursive: true });
  cleanupTemps();
  state = 'idle';
  detail = 'Previews ready';
  done = total = generated = failed = 0;
}

function status() {
  return {
    enabled: !!(cfg && cfg.hoverScrub),
    state,
    detail,
    done,
    total,
    generated,
    failed,
    frames: framesFor(cfg),
  };
}

// One horizontal strip: N evenly spaced frames, each padded to 16:9.
function spriteArgs(config, file, durationSec, out) {
  const n = framesFor(config);
  const width = Math.max(80, Math.round((Number(config.thumbWidth) || 480) / 2) * 2);
  const height = Math.max(46, Math.round(width * 9 / 16 / 2) * 2);
  const duration = Math.max(0.1, Number(durationSec) || 0.1);
  const args = ['-hide_banner', '-loglevel', 'error', '-threads', '1'];
  const parts = [];
  const labels = [];
  for (let i = 0; i < n; i++) {
    const at = duration * (i + 0.5) / n;
    args.push('-ss', String(Math.round(at * 1000) / 1000), '-i', file);
    parts.push('[' + i + ':v]scale=' + width + ':' + height +
      ':force_original_aspect_ratio=decrease:force_divisible_by=2,pad=' + width + ':' + height +
      ':(ow-iw)/2:(oh-ih)/2[v' + i + ']');
    labels.push('[v' + i + ']');
  }
  args.push('-filter_complex', parts.join(';') + ';' + labels.join('') + 'hstack=inputs=' + n + '[out]');
  args.push('-map', '[out]', '-frames:v', '1', '-q:v', '4', '-y', out);
  return args;
}

async function generate(video, signal) {
  if (!cfg) throw new Error('previews not initialised');
  if (!video || !ID_RE.test(String(video.id || ''))) throw new Error('bad video id');
  if (has(video.id)) return false;

  const duration = Number(video.durationSec);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('duration unknown');
  const hit = await media.resolvePath(video, null, signal);
  if (signal && signal.aborted) throw abortError();
  if (!hit) throw new Error('Source unavailable. Run Rescan to refresh the library.');

  fs.mkdirSync(cfg.previewsDir, { recursive: true });
  const target = path.join(cfg.previewsDir, video.id + '.jpg');
  const tmp = target + '.' + process.pid + '.tmp.jpg';
  try {
    const r = await run(cfg.ffmpegPath, spriteArgs(cfg, hit.file, duration, tmp), {
      timeoutMs: TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      signal,
    });
    if (r.aborted) throw new Error('aborted');
    if (r.code !== 0) {
      const tail = String(r.stderr || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
      throw new Error((r.error ? r.error.message : 'ffmpeg exit ' + r.code) + (tail ? ': ' + tail : ''));
    }
    const st = fs.statSync(tmp);
    if (!st.isFile() || st.size === 0) throw new Error('empty preview sprite');
    fs.renameSync(tmp, target);
    return true;
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* already renamed or never created */ }
  }
}

async function runLoop(signal) {
  try {
    if (!(await statWithTimeout(cfg.sourceRoot, signal)).isDirectory()) throw new Error('not a directory');
  } catch (_) {
    if (signal.aborted) return;
    state = 'error';
    detail = 'Previews paused: source is unavailable';
    log.warn('Preview job skipped: source root is unavailable');
    return;
  }
  if (signal.aborted) return;

  let videos = [];
  try { videos = Object.values((getLibrary() || {}).videos || {}); } catch (_) { /* empty */ }

  const pending = videos.filter((video) => video && ID_RE.test(String(video.id || '')) &&
    Number(video.durationSec) > 0 && !has(video.id));
  total = pending.length;
  done = generated = failed = 0;
  if (!pending.length) {
    state = 'done';
    detail = 'Previews up to date';
    return;
  }

  for (const video of pending) {
    while (!stopFlag) {
      let wait = false;
      try { wait = !!shouldWait(); } catch (_) { wait = false; }
      if (!wait) break;
      state = 'waiting';
      detail = 'Previews waiting for playback or scan';
      await delay(WAIT_MS);
    }
    if (stopFlag) return;
    if (has(video.id)) {
      done++;
      continue;
    }

    state = 'running';
    detail = 'Generating preview sprites ' + (done + 1) + ' / ' + total;
    try {
      await generate(video, signal);
      generated++;
    } catch (e) {
      if (stopFlag) return;
      failed++;
      log.warn('Preview failed for ' + video.id + ': ' + errText(e));
    }
    done++;
    if (done < total) await delay(GAP_MS);
  }

  state = 'done';
  detail = 'Previews ready (' + generated + ' generated, ' + failed + ' failed)';
  log.info('Preview sprites complete: ' + generated + ' generated, ' + failed + ' failed');
}

function start() {
  if (!cfg || !cfg.hoverScrub) {
    state = 'off';
    detail = 'Hover scrub is off';
    return Promise.resolve(false);
  }
  if (running) {
    if (!stopFlag) return running;
    return running.then(() => start());
  }
  stopFlag = false;
  abort = new AbortController();
  state = 'running';
  detail = 'Starting previews';
  running = runLoop(abort.signal)
    .catch((e) => {
      if (stopFlag) return;
      state = 'error';
      detail = 'Previews failed: ' + errText(e);
      log.error('Preview job failed', e);
    })
    .finally(() => {
      running = null;
      abort = null;
    });
  return running;
}

function stop(reason) {
  stopFlag = true;
  if (abort) abort.abort();
  if (reason === 'disabled') {
    state = 'off';
    detail = 'Hover scrub is off';
  } else {
    state = 'stopped';
    detail = 'Previews stopped';
  }
}

module.exports = {
  init, start, stop, status, generate, spriteArgs, has, framesFor,
};
