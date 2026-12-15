// Archive · lib/media.js · added in M6
'use strict';

const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const log = require('./log');
const { abortError, statWithTimeout } = require('./util');

const ID_RE = /^[0-9a-f]{16}$/;
const MAX_REMUX = 3;
const FIRST_BYTE_TIMEOUT_MS = 20000;
const RESOLVE_TIMEOUT_MS = 5000;

const TYPES = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  ts: 'video/mp2t',
  m2ts: 'video/mp2t',
};

let cfg = null;
let getLibrary = () => ({ videos: {} });
let rootFor = null;
let onStream;
let beginBusy = null;
const remuxChildren = new Set();

function init(config, libraryGetter, opts) {
  cfg = config;
  if (libraryGetter) getLibrary = libraryGetter;
  rootFor = opts?.rootFor || null;
  onStream = opts?.onStream;
  beginBusy = opts && opts.beginBusy ? opts.beginBusy : null;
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

const SOURCE_UNAVAILABLE = 'File unavailable. Run Rescan to refresh the library.';

function matchesIndexedCopy(video, entry, stats) {
  return stats.size === video.size && Math.round(stats.mtimeMs) === entry.mtimeMs;
}

function videoById(id) {
  if (!ID_RE.test(String(id || ''))) return null;
  const lib = getLibrary();
  return lib && lib.videos ? lib.videos[id] || null : null;
}

// The client can select a catalog row, but only the catalog supplies filesystem paths.
async function resolvePath(video, copy = null, signal) {
  if (signal && signal.aborted) throw abortError();
  if (!video || !Array.isArray(video.paths) || !video.paths.length) return null;
  const deadline = performance.now() + RESOLVE_TIMEOUT_MS;
  for (const entry of video.paths) {
    const rel = entry?.rel;
    if (typeof rel !== 'string' || !rel || (copy !== null &&
      (entry.sourceId ? entry.sourceId + ':' + rel : rel) !== copy)) continue;
    const sourceRoot = rootFor ? rootFor(entry.sourceId) : cfg.sourceRoot;
    if (!sourceRoot) continue;
    const root = path.resolve(sourceRoot);
    const base = root.endsWith(path.sep) ? root : root + path.sep;
    const full = path.resolve(root, rel);
    if (full !== root && !full.startsWith(base)) continue;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    try {
      const st = await statWithTimeout(full, signal, remaining);
      if (signal && signal.aborted) throw abortError();
      // The user can remove a source or move its drive while stat is pending.
      if (rootFor && rootFor(entry.sourceId) !== sourceRoot) continue;
      if (!matchesIndexedCopy(video, entry, st)) continue;
      if (st.isFile()) return { file: full, entry, size: st.size };
    } catch (_) {
      if (signal && signal.aborted) throw abortError();
      // Try the next copy.
    }
  }
  return null;
}

// Single-range only. null = no Range header, {invalid:true} = unsatisfiable.
function parseRange(value, size) {
  if (!value) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(value).trim());
  if (!m || (m[1] === '' && m[2] === '')) return { invalid: true };
  let start;
  let end;
  if (m[1] === '') {
    const suffix = parseInt(m[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : parseInt(m[2], 10);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return { invalid: true };
  }
  return { start, end: Math.min(end, size - 1) };
}

async function serve(req, res, url, id) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
  const video = videoById(id);
  if (!video) return sendJson(res, 404, { error: 'not found' });
  const hit = await resolvePath(video, url.searchParams.get('copy'));
  if (res.destroyed) return;
  if (!hit) {
    log.warn('Media unavailable for ' + id);
    return sendJson(res, 404, { error: SOURCE_UNAVAILABLE });
  }

  const ext = String(hit.entry.ext || path.extname(hit.file).slice(1)).toLowerCase();
  res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');

  const range = parseRange(req.headers.range, hit.size);
  if (range && range.invalid) {
    res.writeHead(416, { 'Content-Range': 'bytes */' + hit.size });
    return res.end();
  }

  const download = url.searchParams.get('download') === '1';
  if (download) {
    const filename = encodeURIComponent(path.basename(hit.file)).replace(/['()*]/g,
      (c) => '%' + c.charCodeAt(0).toString(16));
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + filename);
  }

  let streamOpts;
  if (range) {
    res.writeHead(206, {
      'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + hit.size,
      'Content-Length': range.end - range.start + 1,
    });
    streamOpts = { start: range.start, end: range.end };
  } else {
    res.writeHead(200, { 'Content-Length': hit.size });
  }
  if (req.method === 'HEAD') return res.end();

  onStream?.(res, hit.entry.sourceId);
  const endDownload = download && beginBusy ? beginBusy('download ' + id) : null;
  const rs = fs.createReadStream(hit.file, streamOpts);
  res.once('close', () => {
    if (endDownload) endDownload();
    rs.destroy();
  });
  rs.on('error', (e) => {
    log.warn('Media read failed for ' + id + ': ' + e.message);
    res.destroy();
  });
  return rs.pipe(res);
}

function remuxArgs(config, file, start) {
  const a = ['-hide_banner', '-loglevel', 'error'];
  if (start > 0) a.push('-ss', String(start));
  a.push('-fflags', '+genpts', '-i', file);
  a.push('-map', '0:v:0', '-map', '0:a:0?');
  a.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ac', '2');
  a.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof');
  a.push('-f', 'mp4', 'pipe:1');
  return a;
}

async function remux(req, res, url, id) {
  if (req.method !== 'GET') return sendText(res, 405, 'Method not allowed');
  const video = videoById(id);
  if (!video) return sendJson(res, 404, { error: 'not found' });
  if (remuxChildren.size >= MAX_REMUX) return sendJson(res, 429, { error: 'too many remux streams' });

  const hit = await resolvePath(video, url.searchParams.get('copy'));
  if (res.destroyed) return;
  if (!hit) {
    log.warn('Remux source unavailable for ' + id);
    return sendJson(res, 404, { error: SOURCE_UNAVAILABLE });
  }
  if (remuxChildren.size >= MAX_REMUX) return sendJson(res, 429, { error: 'too many remux streams' });

  const rawStart = Number(url.searchParams.get('start'));
  const start = Number.isFinite(rawStart) && rawStart > 0 ? Math.floor(rawStart) : 0;
  const args = remuxArgs(cfg, hit.file, start);

  let child;
  try {
    child = cp.spawn(cfg.ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    log.error('Cannot start ffmpeg for remux', e);
    return sendJson(res, 500, { error: 'ffmpeg failed to start' });
  }
  remuxChildren.add(child);
  onStream?.(res, hit.entry.sourceId);
  const release = beginBusy ? beginBusy('remux ' + id) : null;
  const finish = () => {
    if (release) release();
    remuxChildren.delete(child);
  };

  let started = false;
  let stderr = '';
  let timer = null;
  let done = false;

  const fail = (code, message) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    finish();
    try { child.kill(); } catch (_) { /* already gone */ }
    if (!res.headersSent) sendJson(res, code, { error: message });
    else res.destroy();
    log.warn('Remux failed for ' + id + ': ' + message + (stderr ? ' | ' + stderr.slice(0, 300) : ''));
  };

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    if (stderr.length < 2000) stderr += d;
  });
  child.on('error', (e) => fail(500, e.message));
  child.on('close', (code) => {
    if (done) return;
    if (!started) return fail(500, 'ffmpeg exited with code ' + code);
    done = true;
    clearTimeout(timer);
    finish();
    if (!res.writableEnded) res.end();
    return undefined;
  });

  res.on('close', () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    finish();
    try { child.kill(); } catch (_) { /* already gone */ }
  });

  child.stdout.once('data', (chunk) => {
    if (done) return;
    started = true;
    clearTimeout(timer);
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'none',
    });
    res.write(chunk);
    child.stdout.pipe(res);
    log.info('Remux started for ' + id + ' at ' + start + ' s');
  });

  timer = setTimeout(() => fail(504, 'ffmpeg produced no output'), FIRST_BYTE_TIMEOUT_MS);
  return undefined;
}

function spawnDetached(cmd, args, extra) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, ...extra });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function openDataFolder() {
  return spawnDetached(path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [cfg.dataDir]);
}

async function reveal(req, res, url, id) {
  if (req.method !== 'POST') return sendText(res, 405, 'Method not allowed');
  const video = videoById(id);
  if (!video) return sendJson(res, 404, { error: 'not found' });
  const hit = await resolvePath(video, url.searchParams.get('copy'));
  if (res.destroyed) return;
  if (!hit) return sendJson(res, 404, { error: SOURCE_UNAVAILABLE });
  if (process.platform !== 'win32') return sendJson(res, 501, { error: 'reveal is Windows-only' });
  // Explorer needs the whole switch+path verbatim: /select,"C:\path with spaces\file.mp4".
  try { await spawnDetached('explorer.exe', ['/select,"' + hit.file + '"'], { windowsVerbatimArguments: true }); }
  catch (e) {
    log.warn('Cannot start Explorer: ' + e.message);
    return sendJson(res, 500, { error: 'Could not start Explorer.' });
  }
  log.info('Reveal requested for ' + id);
  return sendJson(res, 202, { ok: true });
}

async function openVlc(req, res, url, id) {
  if (req.method !== 'POST') return sendText(res, 405, 'Method not allowed');
  const video = videoById(id);
  if (!video) return sendJson(res, 404, { error: 'not found' });
  if (!cfg.vlcPath) return sendJson(res, 409, { error: 'Set the VLC executable in Settings → Playback.' });
  const vlc = await statWithTimeout(cfg.vlcPath).catch(() => null);
  if (res.destroyed) return;
  if (!vlc || !vlc.isFile()) return sendJson(res, 409, { error: 'VLC not found. Check its path in Settings → Playback.' });
  const hit = await resolvePath(video, url.searchParams.get('copy'));
  if (res.destroyed) return;
  if (!hit) return sendJson(res, 404, { error: SOURCE_UNAVAILABLE });
  try { await spawnDetached(cfg.vlcPath, [hit.file]); }
  catch (e) {
    log.warn('Cannot start VLC: ' + e.message);
    return sendJson(res, 500, { error: 'Could not start VLC. Check its path in Settings → Playback.' });
  }
  log.info('VLC requested for ' + id);
  return sendJson(res, 202, { ok: true });
}

function stop() {
  for (const child of remuxChildren) {
    try { child.kill(); } catch (_) { /* already gone */ }
  }
  remuxChildren.clear();
}

module.exports = {
  init, serve, remux, reveal, openDataFolder, openVlc, stop,
  parseRange, resolvePath, remuxArgs,
};
