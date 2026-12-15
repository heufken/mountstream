// Archive · lib/scanner.js · added in M3 (extended in M3.1a)
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { setImmediate: yieldToLoop, setTimeout: delay } = require('node:timers/promises');

const library = require('./library');
const log = require('./log');
const { contentId, run, withTimeout } = require('./util');

const PROGRESS_MS = 250;
const FFPROBE_TIMEOUT_MS = 60000;
const FFMPEG_TIMEOUT_MS = 60000;
const HASH_TIMEOUT_MS = 60000;
const WALK_TIMEOUT_MS = 60000;
const STALL_TIMEOUT_MS = 180000;
const READ_STALL_MS = 75000;
const WATCHDOG_MS = 5000;
const MAX_TOOL_OUTPUT = 4 * 1024 * 1024;
const CHECKPOINT_EVERY = 25;
const CHECKPOINT_MS = 5000;
const YIELD_EVERY = 64;
const RETRY_DELAY_MS = 5000;
const MAX_DETERMINISTIC_FAILURES = 3;

const TRANSIENT_RE = /(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EIO|ENETUNREACH|EHOSTUNREACH|ENOENT|wsarecv|connection|timed out|timeout|EOF|vfs cache|failed to download|TLS handshake|temporary failure|short read)/i;
const DETERMINISTIC_RE = /(moov atom not found|Invalid data found|no video stream|does not contain any stream|unsupported codec|Unknown decoder|Permission denied)/i;

let cfg = null;
let scanState = null;
let hooks = {};
let current = null;
let persistence = library;
// A replacement is private until its completed catalog has been committed.
let published = null;
let prior = null;
let legacy = false;
let running = null;

let lastReportAt = 0;
let lastCheckpointAt = 0;
let dirtyItems = 0;
let scanPhase = 'idle';
let scanDone = 0;
let scanTotal = 0;
let scanStartedAt = 0;
let scanCounts = null;
let scanCheckpoints = null;
let stopRequested = '';
let scanAbort = null;
let watchdogTimer = null;
let lastActivityAt = Date.now();
let lastReadAt = 0;

function createScanMetrics(source, requestedAt) {
  const start = requestedAt ?? process.hrtime.bigint();
  const times = {
    mountMs: 0, queueMs: 0, otherMs: 0, refreshMs: 0, walkMs: 0, identifyMs: 0, enrichMs: 0, publishMs: 0,
  };
  const checkpoints = { writes: 0, bytes: 0, ms: 0, failures: 0 };
  const counts = {
    files: 0, videos: 0, duplicatePaths: 0,
    hashAttempts: 0, hashed: 0, cached: 0, probed: 0,
    thumbAttempts: 0, thumbMigrations: 0, thumbsGenerated: 0, thumbFailures: 0,
    errors: 0, retried: 0, retrySucceeded: 0, retryFailed: 0,
    unresolvedHash: 0, unresolvedMeta: 0, unresolvedThumb: 0,
    walkFailures: 0, indexFailures: 0,
  };
  let currentPhase = requestedAt === undefined ? 'otherMs' : 'mountMs';
  let elapsed = 0;
  function phase(next) {
    // Round shared boundaries once, so the reported phases add up to the total.
    const now = Math.round(Number(process.hrtime.bigint() - start) / 1000);
    times[currentPhase] += now - elapsed;
    currentPhase = next;
    elapsed = now;
    return now / 1000;
  }
  function finish(state) {
    const totalMs = phase(null);
    for (const key in times) times[key] /= 1000;
    checkpoints.ms = Number(checkpoints.ms.toFixed(3));
    log.info('Scan summary: ' + JSON.stringify({
      sourceId: /^[a-f0-9]{12,64}$/.test(source.id) ? source.id : null,
      sourceMode: source.sourceMode || null, state, ...times, totalMs,
      checkpoints, ...counts,
    }));
    return Math.round(totalMs);
  }
  return { phase, finish, checkpoints, counts };
}

function checkpointEvery() {
  const n = Number(cfg.scanCheckpointEvery);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : CHECKPOINT_EVERY;
}

function checkpointMs() {
  const n = Number(cfg.scanCheckpointMs);
  return Number.isFinite(n) && n >= 0 ? n : CHECKPOINT_MS;
}

function retryDelayMs() {
  const n = Number(cfg.scanRetryDelayMs);
  return Number.isFinite(n) && n >= 0 ? n : RETRY_DELAY_MS;
}

function errText(e) {
  const s = String((e && e.message) || e).replace(/\r?\n/g, ' ');
  return s.length > 300 ? s.slice(0, 300) : s;
}

function classifyError(e) {
  const text = String((e && e.message) || e);
  if (DETERMINISTIC_RE.test(text)) return 'deterministic';
  if (TRANSIENT_RE.test(text)) return 'transient';
  return 'transient';
}

function stopError() {
  const e = new Error('scan stopped');
  e.code = 'ARCHIVE_STOP';
  return e;
}

function stopState(reason) {
  if (reason === 'stalled') return 'stalled';
  if (reason === 'cancelled') return 'cancelled';
  return 'interrupted';
}

function stallMs() {
  const n = Number(cfg.scanStallMs);
  return Number.isFinite(n) && n > 0 ? n : STALL_TIMEOUT_MS;
}

function watchdogMs() {
  const n = Number(cfg.scanWatchdogMs);
  return Number.isFinite(n) && n > 0 ? n : WATCHDOG_MS;
}

function stopWatchdog() {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
}

function startWatchdog() {
  stopWatchdog();
  watchdogTimer = setInterval(() => {
    if (!running || stopRequested) return;
    const reading = scanPhase === 'enumerate' ||
      ((scanPhase === 'identify' || scanPhase === 'retry-hash') && scanCounts.hashAttempts > scanCounts.hashed);
    const idle = Date.now() - (reading ? lastReadAt : lastActivityAt);
    if (idle >= (reading ? Math.min(stallMs(), READ_STALL_MS) : stallMs())) {
      log.error('Scan stalled: no progress for ' + Math.round(idle / 1000) + ' s');
      requestStop('stalled');
    }
  }, watchdogMs());
  if (watchdogTimer.unref) watchdogTimer.unref();
}

async function hashFile(file, size, signal) {
  const ac = new AbortController();
  const onScanAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) throw stopError();
    signal.addEventListener('abort', onScanAbort, { once: true });
  }
  const timer = setTimeout(() => ac.abort(), HASH_TIMEOUT_MS);
  try {
    return await contentId(file, size, { signal: ac.signal });
  } catch (e) {
    if (signal && signal.aborted) throw stopError();
    if (ac.signal.aborted) throw Object.assign(new Error('hash timed out'), { code: 'ETIMEDOUT' });
    throw e;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onScanAbort);
  }
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function natural(a, b) {
  return a.rel.localeCompare(b.rel, undefined, { numeric: true, sensitivity: 'base' });
}

function fileExists(file) {
  try { return fs.statSync(file).isFile(); } catch (_) { return false; }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  const n = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let next = 0;
  const workers = [];
  // A timed-out worker must not submit another read while the rest of its pool is still stuck.
  let timeouts = 0;
  let waiting;
  let release;
  const reads = {
    success() {
      lastReadAt = Date.now();
      timeouts = 0;
      if (waiting) {
        release();
        waiting = null;
      }
    },
    timeout() {
      if (++timeouts === n) {
        requestStop('stalled');
        throw stopError();
      }
      if (next < items.length) return waiting ??= new Promise((resolve) => { release = resolve; });
    },
  };
  for (let w = 0; w < n; w++) {
    workers.push((async () => {
      try {
        while (!stopRequested) {
          const i = next++;
          if (i >= items.length) return;
          out[i] = await fn(items[i], reads);
          if ((i + 1) % YIELD_EVERY === 0) await yieldToLoop();
        }
      } finally {
        if (waiting) release();
      }
    })());
  }
  try {
    await Promise.all(workers);
  } catch (e) {
    // Workers share scanner state. Drain in-flight work before another source can start.
    next = items.length;
    await Promise.allSettled(workers);
    throw e;
  }
  return out;
}

// ---------- lifecycle ----------

function init(config, state, h) {
  cfg = config;
  scanState = state;
  hooks = h || {};
  if (!hooks.beginBusy) hooks.beginBusy = () => () => {};
  if (!hooks.onStatus) hooks.onStatus = () => {};
  if (!hooks.onProgress) hooks.onProgress = () => {};
  persistence = hooks.catalog || library;

  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.mkdirSync(cfg.thumbsDir, { recursive: true });
  prior = null;
  legacy = false;
  current = persistence.load(cfg, false, (previous, ambiguous) => {
    prior = previous;
    legacy = ambiguous;
  });
  published = !hooks.catalog && !current.scannedAt ? current : null;
  if (hooks.catalog) current = persistence.load(cfg, true) || current;
  else if (published) current = persistence.load(cfg, true) || library.empty(cfg.sourceRoot);
  if (published?.sourceKey !== undefined) current.sourceKey = published.sourceKey;

  const s = current.scan || {};
  const incomplete = ['scanning', 'interrupted', 'cancelled', 'stalled'].includes(s.state);
  scanState.phase = s.phase || 'idle';
  scanState.done = Number(s.done) || 0;
  scanState.total = Number(s.total) || 0;
  if (catalogUpgradePending()) {
    scanState.detail = 'Choose whether to reuse the previous catalog or rebuild it.';
  } else if (incomplete) {
    log.info('Previous scan incomplete (' + (s.phase || '?') + ' ' +
      (Number(s.done) || 0) + '/' + (Number(s.total) || 0) + '); cached work will be reused');
    scanState.detail = 'Incomplete scan found (' + (s.phase || '?') + ' ' +
      (Number(s.done) || 0) + '/' + (Number(s.total) || 0) + '); Rescan resumes';
  } else if (current.scannedAt) {
    scanState.detail = s.state === 'error'
      ? 'Last scan failed. Using cached library; Rescan to retry.'
      : 'Using cached library. Rescan checks for changes.';
  } else if (s.state === 'error') {
    scanState.detail = 'Last scan failed. Rescan reuses cached work.';
  } else {
    scanState.detail = 'Scanner ready';
  }
}

function setState(name, detail, extra) {
  scanState.state = name;
  scanState.detail = detail;
  if (extra) Object.assign(scanState, extra);
}

function progress(phase, done, total, detail) {
  scanPhase = phase;
  scanDone = done;
  scanTotal = total;
  scanState.phase = phase;
  scanState.done = done;
  scanState.total = total;
  if (detail) scanState.detail = detail;
}

function report(force) {
  const now = Date.now();
  lastActivityAt = now;
  if (!force && now - lastReportAt < PROGRESS_MS) return;
  lastReportAt = now;
  hooks.onStatus();
  hooks.onProgress(scanState);
}

function saveCheckpoint() {
  persistence.save(cfg, current, hooks.catalog || published ? 'stage' : undefined, scanCheckpoints);
}

function checkpoint(force, stateOverride) {
  if (!current) return false;
  const now = Date.now();
  if (!force) {
    const elapsed = now - lastCheckpointAt;
    // Coalesce fast default batches between progress reports. Explicit limits still win.
    const tooSoon = cfg.scanCheckpointEvery == null && elapsed < PROGRESS_MS;
    if (!dirtyItems || (elapsed < checkpointMs() && (tooSoon || dirtyItems < checkpointEvery()))) return false;
  }

  const state = stateOverride || (stopRequested ? 'interrupted' : 'scanning');
  current.scan = {
    state,
    phase: scanPhase,
    done: scanDone,
    total: scanTotal,
    startedAt: scanStartedAt || 0,
    updatedAt: now,
    finishedAt: state === 'scanning' ? 0 : now,
    errors: scanCounts ? scanCounts.errors : 0,
    thumbFailures: scanCounts ? scanCounts.thumbFailures : 0,
    retried: scanCounts ? scanCounts.retried : 0,
    retrySucceeded: scanCounts ? scanCounts.retrySucceeded : 0,
    retryFailed: scanCounts ? scanCounts.retryFailed : 0,
  };
  try {
    saveCheckpoint();
    lastCheckpointAt = Date.now();
    dirtyItems = 0;
    return true;
  } catch (e) {
    log.error('Checkpoint failed: ' + e.message);
    return false;
  }
}

function maybeCheckpoint(changed) {
  if (stopRequested) return;
  if (changed) dirtyItems++;
  if (dirtyItems) checkpoint(false);
}

function checkpointNow(reason) {
  if (!current || !running) return false;
  if (current.scan && current.scan.state === 'done') return false;
  return checkpoint(true, reason || 'interrupted');
}

// ---------- filesystem ----------

async function walk(root, signal, counts, folder) {
  const files = [];
  let start = root;
  if (folder) {
    // A selected folder bypasses the normal walk's checks on its ancestors.
    for (const part of folder.split('/')) {
      start = path.join(start, part);
      const dir = await withTimeout(fs.promises.lstat(start), WALK_TIMEOUT_MS, 'Checking folder', signal);
      if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('Folder is missing or linked.');
    }
  }
  const stack = [{ abs: start, rel: folder ? folder.replaceAll('/', '\\') : '' }];
  const stopped = () => stopRequested || (signal && signal.aborted);
  while (stack.length) {
    if (stopped()) throw stopError();
    const dir = stack.pop();
    let entries;
    try {
      entries = await withTimeout(
        fs.promises.readdir(dir.abs, { withFileTypes: true }),
        WALK_TIMEOUT_MS,
        'readdir ' + (dir.rel || root),
        signal
      );
      lastReadAt = Date.now();
    } catch (e) {
      if (stopped()) throw stopError();
      counts.errors++;
      counts.walkFailures++;
      if (e.code === 'ETIMEDOUT') {
        // Directory enumeration has one reader.
        requestStop('stalled');
        throw stopError();
      }
      if (!dir.rel) throw e;
      log.warn('Cannot read folder ' + dir.rel + ': ' + e.message);
      continue;
    }
    for (const ent of entries) {
      if (stopped()) throw stopError();
      if ((folder || cfg.sourceMode === 'local') && ent.isSymbolicLink()) continue;
      const abs = path.join(dir.abs, ent.name);
      const rel = dir.rel ? dir.rel + '\\' + ent.name : ent.name;
      if (ent.isDirectory()) {
        stack.push({ abs, rel });
        continue;
      }
      const ext = path.extname(ent.name).slice(1).toLowerCase();
      if (!cfg.extensions.includes(ext)) continue;
      files.push({ abs, rel, ext });
    }
  }
  const checked = await mapLimit(files, cfg.scanThreads, async (file, reads) => {
    if (stopped()) throw stopError();
    let st;
    try {
      st = await withTimeout(fs.promises.stat(file.abs), WALK_TIMEOUT_MS, 'stat ' + file.rel, signal);
      reads.success();
    } catch (e) {
      if (stopped()) throw stopError();
      counts.errors++;
      counts.walkFailures++;
      if (e.code === 'ETIMEDOUT') await reads.timeout();
      log.warn('Cannot stat ' + file.rel + ': ' + e.message);
      return null;
    }
    if (!st.isFile()) return null;
    file.size = st.size;
    file.mtimeMs = Math.round(st.mtimeMs);
    return file;
  });
  return checked.filter(Boolean);
}

// ---------- metadata ----------

// Keep the group's worker slot while waiting. Let existing children finish,
// then share one tool slot during playback, including retries and fallback seeks.
let activeTools = 0;
const waitingTools = [];

async function runScanTool(counter, cmd, args, options) {
  if (activeTools && hooks.playbackActive?.()) {
    await new Promise((resolve) => waitingTools.push(resolve));
  } else {
    activeTools++;
  }
  try {
    if (options.signal.aborted) throw stopError();
    scanCounts[counter]++;
    return await run(cmd, args, options);
  } finally {
    activeTools--;
    while (waitingTools.length && (!activeTools || !hooks.playbackActive())) {
      activeTools++;
      waitingTools.shift()();
    }
  }
}

async function probe(file, signal) {
  const r = await runScanTool('probed', cfg.ffprobePath,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    { timeoutMs: FFPROBE_TIMEOUT_MS, maxBuffer: MAX_TOOL_OUTPUT, signal });
  if (r.error || r.code !== 0) {
    const why = r.error ? r.error.message
      : 'exit ' + r.code + (r.stderr ? ': ' + r.stderr.trim().split(/\r?\n/)[0] : '');
    throw new Error(why);
  }
  let j;
  try { j = JSON.parse(r.stdout); } catch (_) { throw new Error('ffprobe returned invalid JSON'); }

  const streams = Array.isArray(j.streams) ? j.streams : [];
  const video = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const audio = streams.find((s) => s.codec_type === 'audio');
  const duration = num(video && video.duration) || num(j.format && j.format.duration);

  return {
    durationSec: duration == null ? null : Math.round(duration * 10) / 10,
    width: video ? num(video.width) : null,
    height: video ? num(video.height) : null,
    vcodec: video && video.codec_name ? String(video.codec_name) : null,
    acodec: audio && audio.codec_name ? String(audio.codec_name) : null,
    bitrate: num(j.format && j.format.bit_rate),
  };
}

function metaFrom(v) {
  const src = v || {};
  return {
    durationSec: src.durationSec == null ? null : src.durationSec,
    width: src.width == null ? null : src.width,
    height: src.height == null ? null : src.height,
    vcodec: src.vcodec || null,
    acodec: src.acodec || null,
    bitrate: src.bitrate == null ? null : src.bitrate,
  };
}

function priorMetadata(id) {
  const old = hooks.catalog?.priorVideo(id) || prior?.videos[id];
  if (!old || old.id !== id || !Number.isFinite(old.durationSec) || old.durationSec < 0 ||
      old.metaFailures || old.metaError || old.metaFailedAt) return null;
  return {
    durationSec: old.durationSec,
    width: num(old.width),
    height: num(old.height),
    vcodec: typeof old.vcodec === 'string' && old.vcodec ? old.vcodec : null,
    acodec: typeof old.acodec === 'string' && old.acodec ? old.acodec : null,
    bitrate: num(old.bitrate),
    metaAt: num(old.metaAt),
    addedAt: num(old.addedAt),
  };
}

// ---------- thumbnails ----------

function legacyThumbId(rel) {
  return crypto.createHash('md5').update(rel.toLowerCase(), 'utf8').digest('hex').slice(0, 12);
}

function migrateThumb(entries, target) {
  if (!cfg.legacyThumbsDir) return false;
  if (path.resolve(cfg.legacyThumbsDir) === path.resolve(cfg.thumbsDir)) return false;
  for (const e of entries) {
    const src = path.join(cfg.legacyThumbsDir, legacyThumbId(e.rel) + '.jpg');
    try {
      const st = fs.statSync(src);
      if (!st.isFile() || st.size === 0) continue;
      fs.copyFileSync(src, target);
      return true;
    } catch (_) { /* no legacy thumb for this path */ }
  }
  return false;
}

function ffmpegThumb(file, seek, vf, out, signal) {
  return runScanTool('thumbAttempts', cfg.ffmpegPath,
    ['-hide_banner', '-loglevel', 'error', '-ss', String(seek), '-i', file,
      '-vf', vf, '-frames:v', '1', '-q:v', '4', '-y', out],
    { timeoutMs: FFMPEG_TIMEOUT_MS, maxBuffer: 256 * 1024, signal, waitForClose: true });
}

async function verifyInput(entry, signal) {
  const stat = await withTimeout(fs.promises.stat(entry.abs), WALK_TIMEOUT_MS, 'Checking ' + entry.rel, signal);
  if (!stat.isFile() || stat.size !== entry.size || Math.round(stat.mtimeMs) !== entry.mtimeMs) {
    throw new Error('File changed during indexing: ' + entry.rel);
  }
}

async function makeThumb(file, durationSec, tmp, signal) {
  const percent = Number(cfg.thumbPercent);
  const seek = durationSec && durationSec > 0
    ? Math.max(0, durationSec * (Number.isFinite(percent) ? percent : 40) / 100)
    : 30;
  const width = Number(cfg.thumbWidth) || 480;
  const vf = 'thumbnail=24,scale=' + width + ':-2';
  let r = await ffmpegThumb(file, seek, vf, tmp, signal);
  if (r.code !== 0 && !signal.aborted) r = await ffmpegThumb(file, 0, vf, tmp, signal);
  if (r.code !== 0) {
    const tail = (r.stderr || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
    throw new Error((r.error ? r.error.message : 'ffmpeg exit ' + r.code) + (tail ? ': ' + tail : ''));
  }
  let st;
  try { st = fs.statSync(tmp); } catch (_) { throw new Error('ffmpeg produced no thumbnail'); }
  if (!st.isFile() || st.size === 0) throw new Error('ffmpeg produced an empty thumbnail');
}

// ---------- one content ID (one video, all its paths) ----------

async function processGroup(group, counts, now, signal) {
  const stopped = () => stopRequested || (signal && signal.aborted);
  if (stopped()) throw stopError();
  const entries = group.entries.slice().sort(natural);
  const first = entries[0];
  const cached = current.videos[group.id] || group.priorRecord;
  const reusable = !cached || (hooks.catalog && cached.durationSec == null) ? priorMetadata(group.id) : null;
  const old = reusable || cached;

  let meta = old ? metaFrom(old) : null;
  let metaAt = old && old.metaAt ? old.metaAt : 0;
  let metaFailures = old && Number(old.metaFailures) || 0;
  let metaError = old && old.metaError ? old.metaError : null;
  let metaTransient = old && old.metaTransient != null ? !!old.metaTransient : (metaFailures > 0);
  let metaFailedAt = old && old.metaFailedAt ? old.metaFailedAt : 0;

  // M3 records used metaAt for any attempt. A null duration means it failed.
  if (old && old.durationSec == null && metaAt && metaFailures === 0) {
    metaFailures = 1;
    metaTransient = old.metaTransient !== false;
    metaFailedAt = old.metaFailedAt || metaAt;
  }

  const needProbe = !old || (old.durationSec == null &&
    (metaFailures === 0 || metaTransient !== false || metaFailures < MAX_DETERMINISTIC_FAILURES));

  if (needProbe) {
    try {
      meta = await probe(first.abs, signal);
      metaAt = Date.now();
      metaFailures = 0;
      metaError = null;
      metaTransient = false;
      metaFailedAt = 0;
    } catch (e) {
      if (stopped()) throw stopError();
      counts.errors++;
      metaFailures++;
      metaError = errText(e);
      metaTransient = classifyError(e) === 'transient';
      metaFailedAt = Date.now();
      log.warn('ffprobe failed for ' + first.rel + ': ' + metaError);
      if (!meta) meta = metaFrom(old);
    }
  } else if (meta && meta.durationSec != null && !metaAt) {
    metaAt = now;
  }
  if (stopped()) throw stopError();

  const thumbFile = path.join(cfg.thumbsDir, group.id + '.jpg');
  let hasThumb = fileExists(thumbFile);
  let thumbFailures = old && Number(old.thumbFailures) || 0;
  let thumbError = old && old.thumbError ? old.thumbError : null;
  let thumbTransient = old && old.thumbTransient != null ? !!old.thumbTransient : (thumbFailures > 0);
  let thumbFailedAt = old && old.thumbFailedAt ? old.thumbFailedAt : 0;

  // M3 records used thumbFailedAt for any failure.
  if (old && old.thumbFailedAt && thumbFailures === 0) {
    thumbFailures = 1;
    thumbTransient = old.thumbTransient !== false;
  }

  if (!hasThumb && !hooks.catalog && !published && migrateThumb(entries, thumbFile)) {
    counts.thumbMigrations++;
    hasThumb = true;
    thumbFailures = 0;
    thumbError = null;
    thumbTransient = false;
    thumbFailedAt = 0;
  }
  if (stopped()) throw stopError();

  const needThumb = !hasThumb &&
    (thumbFailures === 0 || thumbTransient !== false || thumbFailures < MAX_DETERMINISTIC_FAILURES);

  if (needThumb) {
    const tmp = thumbFile + '.' + process.pid + '.tmp.jpg';
    try {
      let failure;
      try { await makeThumb(first.abs, meta.durationSec, tmp, signal); }
      catch (e) { failure = e; }
      if (stopped()) throw stopError();
      // A tool failure is recoverable. A changed input invalidates the entire identification.
      await verifyInput(first, signal);
      if (!failure) {
        try { fs.renameSync(tmp, thumbFile); }
        catch (e) { failure = e; }
      }
      if (failure) {
        counts.thumbFailures++;
        thumbFailures++;
        thumbError = errText(failure);
        thumbTransient = classifyError(failure) === 'transient';
        thumbFailedAt = Date.now();
        log.warn('Thumbnail failed for ' + first.rel + ': ' + thumbError);
        hasThumb = fileExists(thumbFile);
      } else {
        counts.thumbsGenerated++;
        hasThumb = true;
      }
    } finally {
      try { fs.unlinkSync(tmp); } catch (_) { /* renamed or never created */ }
    }
  } else if (needProbe) await verifyInput(first, signal);

  if (hasThumb) {
    thumbFailures = 0;
    thumbError = null;
    thumbTransient = false;
    thumbFailedAt = 0;
  }
  if (stopped()) throw stopError();

  return {
    id: group.id,
    name: path.basename(first.rel, path.extname(first.rel)),
    size: first.size,
    durationSec: meta.durationSec,
    width: meta.width,
    height: meta.height,
    vcodec: meta.vcodec,
    acodec: meta.acodec,
    bitrate: meta.bitrate,
    hasThumb,
    metaAt,
    metaFailures,
    metaError,
    metaTransient,
    metaFailedAt,
    thumbFailures,
    thumbError,
    thumbTransient,
    thumbFailedAt,
    addedAt: old && old.addedAt ? old.addedAt : now,
    paths: entries.map((e) => ({ rel: e.rel, ext: e.ext, mtimeMs: e.mtimeMs })),
  };
}

function sameRecord(old, rec) {
  if (!old || !old.paths || old.paths.length !== rec.paths.length) return false;
  for (const key in rec) {
    if (key !== 'paths' && old[key] !== rec[key]) return false;
  }
  return rec.paths.every((p, i) => {
    const previous = old.paths[i];
    return previous && p.rel === previous.rel && p.ext === previous.ext && p.mtimeMs === previous.mtimeMs;
  });
}

function rememberGroup(group, rec) {
  let moved = false;
  if (group.replaces) {
    for (const [id, replaced] of group.replaces) {
      const old = current.videos[id];
      if (!old) continue;
      const paths = old.paths.filter((p) => !replaced.has(p.rel));
      if (paths.length === old.paths.length) continue;
      if (paths.length) current.videos[id] = { ...old, paths };
      else delete current.videos[id];
      moved = true;
    }
    group.replaces = null;
  }
  const old = current.videos[rec.id];
  if (sameRecord(old, rec)) {
    group.record = old;
    return moved;
  }
  let checkpointRecord = rec;
  // Checkpoints must keep unseen copies until a clean scan confirms deletions.
  if (old && old.paths) {
    const seen = new Set(rec.paths.map((p) => p.rel));
    const retained = old.paths.filter((p) => !seen.has(p.rel));
    if (retained.length) checkpointRecord = { ...rec, paths: rec.paths.concat(retained) };
  }
  const changed = checkpointRecord === rec || !sameRecord(old, checkpointRecord);
  if (changed) current.videos[rec.id] = checkpointRecord;
  group.record = rec;
  return changed || moved;
}

// ---------- scan ----------

function sameFile(row, entry) {
  return row?.size === entry.size && row.mtimeMs === entry.mtimeMs;
}

async function doScan({ refresh, legacyDecision }) {
  const metrics = hooks.metrics || createScanMetrics(cfg);
  const decision = legacyDecision || current.legacyDecision;
  const requireRefresh = cfg.sourceMode === 'rclone' && decision === 'reuse';
  const folder = hooks.catalog?.folder;
  refresh = requireRefresh || ((folder || refresh) && cfg.sourceMode !== 'local');
  const endBusy = hooks.beginBusy('scan');
  const startedAt = Date.now();
  const { counts, checkpoints } = metrics;
  scanCounts = counts;
  scanCheckpoints = checkpoints;
  scanStartedAt = startedAt;
  stopRequested = '';
  scanAbort = new AbortController();
  const signal = scanAbort.signal;
  lastActivityAt = Date.now();
  lastCheckpointAt = 0;
  dirtyItems = 0;
  const firstPhase = refresh ? 'refresh' : 'enumerate';
  const firstDetail = refresh ? 'Refreshing directory cache...' : 'Enumerating files...';
  progress(firstPhase, 0, 0, firstDetail);

  if (current) checkpoint(true);

  try {
    setState('starting', firstDetail, {
      errors: 0, videos: null, duplicates: null,
      hashed: 0, probed: 0, thumbnailsMigrated: 0, thumbnailsGenerated: 0, tookMs: 0,
      retried: 0, retrySucceeded: 0, retryFailed: 0,
    });
    report(true);

    if (refresh) {
      try {
        if (!hooks.refresh) throw new Error('No directory refresh configured');
        metrics.phase('refreshMs');
        try { await hooks.refresh(signal, folder); }
        finally { metrics.phase('otherMs'); }
        if (!signal.aborted) log.info('rclone directory cache refreshed');
      } catch (e) {
        if (signal.aborted) throw stopError();
        if (requireRefresh) throw new Error('Directory refresh required before reusing the previous catalog: ' + e.message);
        if (hooks.catalog) throw new Error('Directory refresh failed: ' + e.message + '; previous paths kept. Rescan to retry.');
        let msg = 'Directory refresh skipped: ' + e.message;
        if (!/external/i.test(e.message)) msg += '; scanning without a refresh';
        log.warn(msg);
      }
      if (signal.aborted) throw stopError();
    }
    if (legacyDecision) {
      current.legacyDecision = legacyDecision;
      if (!checkpoint(true)) {
        delete current.legacyDecision;
        throw new Error('Cannot save catalog upgrade choice; Rescan to retry.');
      }
    }
    if (refresh) {
      progress('enumerate', 0, 0, 'Enumerating files...');
      report(true);
    }

    let entries;
    lastReadAt = Date.now();
    metrics.phase('walkMs');
    try {
      entries = await walk(cfg.sourceRoot, signal, counts, folder);
    } catch (e) {
      if (stopRequested || signal.aborted) throw stopError();
      throw new Error('Cannot read ' + cfg.sourceRoot + ': ' + e.message);
    }
    if (stopRequested || signal.aborted) throw stopError();
    entries.sort(natural);
    counts.files = entries.length;

    metrics.phase('identifyMs');
    progress('identify', 0, entries.length, 'Reading files 0 / ' + entries.length);
    setState('scanning', scanState.detail, {
      phase: 'identify', done: 0, total: entries.length, videos: 0, duplicates: 0,
      errors: counts.errors, hashed: 0, probed: 0, retried: 0, retrySucceeded: 0, retryFailed: 0,
    });
    report(true);
    // Remember the size of a new source even if interrupted before the first hash.
    if (!lastCheckpointAt || (!current.scannedAt && entries.length)) checkpoint(true);

    const hashRetry = [];
    const legacyIndex = legacy && decision === 'reuse' && !counts.walkFailures ? prior.fileIndex : null;
    let identified = 0;
    const found = await mapLimit(entries, cfg.scanThreads, async (entry, reads) => {
      if (stopRequested || signal.aborted) return null;
      let item = null;
      let changed = false;
      try {
        const cached = current.fileIndex[entry.rel];
        let id;
        if (cached?.id && sameFile(cached, entry)) {
          id = cached.id;
          counts.cached++;
        } else {
          const old = legacyIndex?.[entry.rel];
          if (sameFile(old, entry) && typeof old.id === 'string' && /^[0-9a-f]{16}$/.test(old.id)) {
            id = old.id;
            counts.cached++;
          } else {
            counts.hashAttempts++;
            id = await hashFile(entry.abs, entry.size, signal);
            reads.success();
            counts.hashed++;
            changed = true;
          }
          current.fileIndex[entry.rel] = { size: entry.size, mtimeMs: entry.mtimeMs, id };
        }
        item = { entry, id, previous: cached };
      } catch (e) {
        if (stopRequested || signal.aborted) throw stopError();
        counts.errors++;
        if (e.code === 'ETIMEDOUT') await reads.timeout();
        const text = errText(e);
        log.warn('Cannot read ' + entry.rel + ': ' + text);
        if (classifyError(e) === 'transient') hashRetry.push({ entry, error: text });
      } finally {
        identified++;
        scanDone = identified;
        scanState.done = identified;
        scanState.detail = 'Reading files ' + identified + ' / ' + entries.length;
        scanState.errors = counts.errors;
        report(false);
        maybeCheckpoint(changed);
      }
      return item;
    });

    if (stopRequested || signal.aborted) throw stopError();

    if (hashRetry.length) {
      progress('retry-hash', 0, hashRetry.length, 'Retrying ' + hashRetry.length + ' unreadable files...');
      setState('scanning', scanState.detail, {
        phase: 'retry-hash', done: 0, total: hashRetry.length, errors: counts.errors,
      });
      report(true);
      if (dirtyItems || legacyIndex) checkpoint(true);
      await delay(retryDelayMs(), undefined, { signal });

      let retried = 0;
      const retryFound = await mapLimit(hashRetry, cfg.scanThreads, async (item, reads) => {
        if (stopRequested || signal.aborted) return null;
        counts.retried++;
        let changed = false;
        try {
          counts.hashAttempts++;
          const id = await hashFile(item.entry.abs, item.entry.size, signal);
          reads.success();
          counts.hashed++;
          counts.retrySucceeded++;
          const previous = current.fileIndex[item.entry.rel];
          current.fileIndex[item.entry.rel] = {
            size: item.entry.size, mtimeMs: item.entry.mtimeMs, id,
          };
          changed = true;
          return { entry: item.entry, id, previous };
        } catch (e) {
          if (stopRequested || signal.aborted) throw stopError();
          counts.errors++;
          counts.retryFailed++;
          if (e.code === 'ETIMEDOUT') await reads.timeout();
          log.warn('Retry failed for ' + item.entry.rel + ': ' + errText(e));
          return null;
        } finally {
          retried++;
          scanDone = retried;
          scanState.done = retried;
          scanState.detail = 'Retrying unreadable files ' + retried + ' / ' + hashRetry.length;
          scanState.errors = counts.errors;
          report(false);
          maybeCheckpoint(changed);
        }
      });
      for (const rec of retryFound) if (rec) found.push(rec);
    }
    if (stopRequested || signal.aborted) throw stopError();

    const usable = found.filter(Boolean);
    const groups = new Map();
    const claims = new Map();
    for (const item of usable) {
      let g = groups.get(item.id);
      if (!g) {
        g = { id: item.id, entries: [], priorRecord: current.videos[item.id] };
        groups.set(item.id, g);
      }
      g.entries.push(item.entry);
      claims.set(item.entry.rel, g);
    }
    // Use video records as owners: an identify checkpoint may already have the new file index.
    for (const id in current.videos) {
      for (const p of current.videos[id].paths || []) {
        const g = claims.get(p.rel);
        if (!g || g.id === id) continue;
        const moves = g.replaces ??= new Map();
        if (!moves.has(id)) moves.set(id, new Set());
        moves.get(id).add(p.rel);
      }
    }

    const groupList = Array.from(groups.values());
    counts.videos = groupList.length;
    counts.duplicatePaths = usable.length - groupList.length;
    if (!counts.walkFailures && usable.length === entries.length) hooks.onIdentified?.(groupList, claims);

    metrics.phase('enrichMs');
    progress('enrich', 0, groupList.length, 'Metadata and thumbnails 0 / ' + groupList.length);
    setState('scanning', scanState.detail, {
      phase: 'enrich', done: 0, total: groupList.length,
      videos: counts.videos, duplicates: counts.duplicatePaths, errors: counts.errors,
    });
    report(true);
    // Reused legacy paths can populate the index without a new hash.
    if (dirtyItems || legacyIndex) checkpoint(true);

    let enriched = 0;
    await mapLimit(groupList, cfg.scanThreads, async (g) => {
      if (stopRequested || signal.aborted) return;
      let changed = false;
      try {
        const rec = await processGroup(g, counts, Date.now(), signal);
        changed = rememberGroup(g, rec);
      } catch (e) {
        if (stopRequested || signal.aborted) throw stopError();
        counts.errors++;
        counts.indexFailures++;
        log.error('Cannot index ' + g.entries[0].rel + ': ' + errText(e));
      } finally {
        enriched++;
        scanDone = enriched;
        scanState.done = enriched;
        scanState.detail = 'Metadata and thumbnails ' + enriched + ' / ' + groupList.length;
        scanState.errors = counts.errors;
        report(false);
        maybeCheckpoint(changed);
      }
    });

    if (stopRequested || signal.aborted) throw stopError();

    const retryGroups = groupList.filter((g) => {
      const rec = current.videos[g.id];
      if (!rec) return false;
      const metaBad = rec.durationSec == null && rec.metaTransient !== false;
      const thumbBad = !rec.hasThumb && rec.thumbTransient !== false;
      return metaBad || thumbBad;
    });

    if (retryGroups.length) {
      progress('retry-enrich', 0, retryGroups.length,
        'Retrying ' + retryGroups.length + ' metadata/thumbnail failures...');
      setState('scanning', scanState.detail, {
        phase: 'retry-enrich', done: 0, total: retryGroups.length, errors: counts.errors,
      });
      report(true);
      if (dirtyItems) checkpoint(true);
      await delay(retryDelayMs(), undefined, { signal });

      let retried = 0;
      await mapLimit(retryGroups, cfg.scanThreads, async (g) => {
        if (stopRequested || signal.aborted) return;
        counts.retried++;
        let changed = false;
        try {
          const rec = await processGroup(g, counts, Date.now(), signal);
          changed = rememberGroup(g, rec);
          const bad = rec && ((rec.durationSec == null && rec.metaTransient !== false) ||
            (!rec.hasThumb && rec.thumbTransient !== false));
          if (bad) counts.retryFailed++;
          else counts.retrySucceeded++;
        } catch (e) {
          if (stopRequested || signal.aborted) throw stopError();
          counts.errors++;
          counts.indexFailures++;
          counts.retryFailed++;
          log.error('Retry failed for ' + g.entries[0].rel + ': ' + errText(e));
        } finally {
          retried++;
          scanDone = retried;
          scanState.done = retried;
          scanState.detail = 'Retrying metadata/thumbnails ' + retried + ' / ' + retryGroups.length;
          scanState.errors = counts.errors;
          report(false);
          maybeCheckpoint(changed);
        }
      });
    }

    if (stopRequested || signal.aborted) throw stopError();

    const finalIndex = {};
    for (const item of usable) {
      const rel = item.entry.rel;
      if (groups.get(item.id).record) {
        finalIndex[rel] = current.fileIndex[rel];
      } else if (item.previous) {
        current.fileIndex[rel] = item.previous;
      } else {
        delete current.fileIndex[rel];
      }
    }
    counts.unresolvedHash = entries.length - usable.length;
    if (counts.walkFailures || counts.unresolvedHash || counts.indexFailures) {
      throw new Error('Partial scan: ' + counts.walkFailures + ' directory/stat failures, ' +
        counts.unresolvedHash + ' unreadable files, ' + counts.indexFailures +
        ' indexing failures; previous paths kept. Rescan to retry.');
    }

    const finalVideos = {};
    for (const g of groupList) finalVideos[g.id] = g.record;

    counts.videos = Object.keys(finalVideos).length;
    counts.duplicatePaths = usable.length - counts.videos;
    counts.unresolvedMeta = Object.values(finalVideos).filter((v) => v.durationSec == null).length;
    counts.unresolvedThumb = Object.values(finalVideos).filter((v) => !v.hasThumb).length;

    const finishedAt = Date.now();
    const complete = {
      ...current,
      fileIndex: finalIndex,
      videos: finalVideos,
      scannedAt: finishedAt,
      scan: {
        state: 'done', phase: 'done', done: counts.files, total: counts.files,
        startedAt, updatedAt: finishedAt, finishedAt,
        errors: counts.errors, thumbFailures: counts.thumbFailures,
        retried: counts.retried, retrySucceeded: counts.retrySucceeded, retryFailed: counts.retryFailed,
        unresolvedHash: counts.unresolvedHash,
        unresolvedMeta: counts.unresolvedMeta,
        unresolvedThumb: counts.unresolvedThumb,
      },
    };
    metrics.phase('publishMs');
    const review = persistence.save(cfg, complete, hooks.catalog || published ? 'publish' : undefined,
      hooks.catalog ? checkpoints : undefined);
    const ms = Math.round(metrics.phase('otherMs'));
    if (review) {
      const detail = `${review.missing} of ${review.previous} files no longer match. Previous video list kept for review.`;
      log.warn(detail);
      setState('review', detail, { phase: 'review', done: counts.files, total: counts.files });
      report(true);
      return { review };
    }
    delete complete.legacyDecision;
    current = complete;
    published = null;
    prior = null;
    legacy = false;
    lastCheckpointAt = finishedAt;
    dirtyItems = 0;

    const detail = counts.files + ' files, ' + counts.videos + ' videos, ' +
      counts.duplicatePaths + ' duplicate paths';
    setState('done', detail + ' (' + (Math.round(ms / 100) / 10) + ' s)', {
      phase: 'done', done: counts.files, total: counts.files,
      videos: counts.videos, duplicates: counts.duplicatePaths, errors: counts.errors,
      unresolvedHash: counts.unresolvedHash,
      unresolvedMeta: counts.unresolvedMeta,
      unresolvedThumb: counts.unresolvedThumb,
      hashed: counts.hashed, probed: counts.probed,
      thumbnailsMigrated: counts.thumbMigrations,
      thumbnailsGenerated: counts.thumbsGenerated,
      thumbnailsFailed: counts.thumbFailures,
      retried: counts.retried,
      retrySucceeded: counts.retrySucceeded,
      retryFailed: counts.retryFailed,
      tookMs: ms,
    });
    report(true);
    return Object.assign({ ok: true, tookMs: ms }, counts);
  } catch (e) {
    metrics.phase('otherMs');
    if (stopRequested) {
      const state = stopState(stopRequested);
      const label = state === 'cancelled' ? 'Scan stopped'
        : state === 'stalled' ? 'Scan stalled' : 'Scan interrupted';
      log.info(label + ' (' + stopRequested + ') at ' + scanPhase + ' ' + scanDone + '/' + scanTotal);
      if (current) {
        current.scan = Object.assign({}, current.scan, {
          state, phase: scanPhase, done: scanDone, total: scanTotal,
          updatedAt: Date.now(), finishedAt: Date.now(),
          errors: counts.errors, thumbFailures: counts.thumbFailures,
          retried: counts.retried, retrySucceeded: counts.retrySucceeded, retryFailed: counts.retryFailed,
        });
        try { saveCheckpoint(); }
        catch (err) { log.error('Cannot save ' + state + ' scan state: ' + err.message); }
      }
      const retry = folder ? 'Previous index kept. Use full Rescan.' : 'Rescan resumes';
      setState(state, label + ' (' + scanPhase + ' ' + scanDone + '/' + scanTotal + '); ' + retry, {
        phase: scanPhase, done: scanDone, total: scanTotal, errors: counts.errors,
      });
      report(true);
      return Object.assign({ stopped: true, state, reason: stopRequested }, counts);
    }
    log.error('Scan failed', e);
    if (current) {
      current.scan = Object.assign({}, current.scan, {
        state: 'error', phase: 'error', updatedAt: Date.now(), finishedAt: Date.now(),
        error: errText(e),
        errors: counts.errors, thumbFailures: counts.thumbFailures,
        retried: counts.retried, retrySucceeded: counts.retrySucceeded, retryFailed: counts.retryFailed,
      });
      try { saveCheckpoint(); }
      catch (err) { log.error('Cannot save failed scan state: ' + err.message); }
    }
    const message = folder ? e.message + ' Previous index kept. Use full Rescan.' : e.message;
    setState('error', 'Scan failed: ' + message, { phase: 'error', errors: counts.errors });
    report(true);
    return Object.assign({ error: message }, counts);
  } finally {
    stopWatchdog();
    scanAbort = null;
    scanCounts = null;
    scanCheckpoints = null;
    endBusy();
    if (!hooks.metrics) scanState.tookMs = metrics.finish(scanState.state);
  }
}

function isLegacyDecision(choice) {
  return choice === 'reuse' || choice === 'rebuild';
}

function catalogUpgradePending() {
  return legacy && !isLegacyDecision(current.legacyDecision);
}

function start(opts) {
  const choice = opts?.legacyDecision;
  const pending = catalogUpgradePending();
  if (pending && choice === undefined) {
    const error = new Error('Choose whether to reuse the previous catalog or rebuild it.');
    error.code = 'CATALOG_UPGRADE_PENDING';
    return Promise.reject(error);
  }
  if (choice !== undefined && (!pending || !isLegacyDecision(choice))) {
    return Promise.reject(new Error('Invalid catalog upgrade choice'));
  }
  if (running) return running;
  running = doScan(opts || {}).finally(() => { running = null; });
  startWatchdog();
  return running;
}

function requestStop(reason) {
  stopRequested = reason || 'interrupted';
  if (scanAbort) scanAbort.abort();
  const state = stopState(stopRequested);
  setState('stopping', state === 'stalled' ? 'Scan stalled; stopping...' : 'Stopping scan...', {
    phase: scanPhase, done: scanDone, total: scanTotal,
  });
  report(true);
  checkpointNow(state);
}

async function stop(reason) {
  if (!running || current?.scan?.state === 'done') return false;
  requestStop(reason);
  await running;
  return true;
}

function isRunning() {
  return !!running;
}

function getLibrary() {
  if (hooks.catalog) return persistence.load(cfg, false);
  return published || current || library.empty(cfg.sourceRoot);
}

function compact() {
  return library.compact(getLibrary());
}

module.exports = { init, start, stop, isRunning, getLibrary, compact, checkpointNow, catalogUpgradePending, createScanMetrics };
