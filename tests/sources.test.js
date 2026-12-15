'use strict';

const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { once, EventEmitter } = require('node:events');
const { createSources } = require('../lib/sources');
const mount = require('../lib/mount');
const log = require('../lib/log');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-source-queue-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sources = ['main', 'side'].map((name) => ({
    id: (name === 'main' ? 'a' : 'b').repeat(24), enabled: true, sourceMode: 'rclone', remote: name + ':',
    sourceRoot: fs.mkdtempSync(path.join(root, name + '-')), driveLetter: name === 'main' ? 'X:' : 'Y:',
    rcPort: name === 'main' ? 48020 : 48021,
  }));
  const cfg = {
    root, sources, dataDir: path.join(root, 'data'), thumbsDir: path.join(root, 'thumbs'),
    extensions: ['mp4'], scanThreads: 2, scanRetryDelayMs: 0,
    ffmpegPath: 'unused-ffmpeg', ffprobePath: 'unused-ffprobe',
  };
  const files = sources.map((source) => path.join(source.sourceRoot, 'clip.mp4'));
  fs.writeFileSync(files[0], 'first media');
  fs.writeFileSync(files[1], 'second media');
  return { cfg, files };
}

function mocks(t, behavior = {}) {
  t.mock.method(mount, 'create', (cfg, state, changed) => ({
    async start() {
      await behavior.beforeMount?.(cfg);
      Object.assign(state, behavior.external ? { state: 'external', managed: false } : { state: 'mounted', managed: true });
      changed();
    },
    refresh: (signal, folder) => behavior.refresh?.(cfg, signal, folder),
    stop: () => behavior.stop?.(cfg),
  }));
}

function coordinator(cfg, isStreaming) {
  const events = new EventEmitter();
  const sources = createSources(cfg, {
    beginBusy: () => () => {}, onStatus: () => {}, onScan: (scan) => events.emit('scan', scan),
    onBrowse: () => events.emit('browse'), onPublish: () => events.emit('publish'), isStreaming,
  });
  return { sources, events };
}

const copies = (sources) => Object.values(sources.getLibrary().videos).flatMap((video) => video.paths);

function measurements(t) {
  const clock = { ms: 0, summaries: [] };
  t.mock.method(process.hrtime, 'bigint', () => BigInt(clock.ms) * 1000000n);
  t.mock.method(log, 'info', (line) => {
    if (line.startsWith('Scan summary: ')) clock.summaries.push(JSON.parse(line.slice('Scan summary: '.length)));
  });
  return clock;
}

test('summaries separate parallel mount wait, serial queue, stage writes and publication', async (t) => {
  const { cfg, files } = fixture(t);
  for (const file of files) fs.unlinkSync(file);
  const clock = measurements(t);
  mocks(t, {
    beforeMount({ remote }) { if (remote === 'main:') clock.ms += 5; },
    refresh() { clock.ms += 7; },
  });
  const { sources } = coordinator(cfg);
  const bytes = new Map();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (tmp, file) => {
    rename(tmp, file);
    if (file === path.join(cfg.dataDir, 'library.json')) clock.ms += 11;
    if (file.endsWith('.staging.json')) {
      bytes.set(file, (bytes.get(file) || 0) + fs.statSync(file).size);
      clock.ms += 2;
    }
  });
  await sources.startScan({ refresh: true });
  assert.equal(clock.summaries.length, 2);
  for (const [i, s] of clock.summaries.entries()) {
    const sourceId = cfg.sources[i].id;
    const stage = path.join(cfg.dataDir, 'library.' + sourceId + '.staging.json');
    assert.equal(s.sourceId, sourceId);
    assert.equal(s.state, 'done');
    assert.deepEqual([s.mountMs, s.queueMs, s.refreshMs, s.identifyMs, s.enrichMs, s.publishMs, s.otherMs, s.totalMs],
      [5, i * 20, 7, 0, 0, 11, 2, 25 + i * 20]);
    assert.deepEqual(s.checkpoints, { writes: 1, bytes: bytes.get(stage), ms: 2, failures: 0 });
    assert.equal(sources.sourceStatus()[i].scan.tookMs, s.totalMs);
    assert.doesNotMatch(JSON.stringify(s), /archive-source-|main:|side:|clip\.mp4/);
  }
});

test('a stalled pool keeps its published index while another source scans and publishes', { timeout: 5000 }, async (t) => {
  const { cfg, files } = fixture(t);
  const [main, side] = cfg.sources;
  cfg.scanThreads = 4;
  mocks(t);
  const { sources, events } = coordinator(cfg);
  await sources.start();
  const previous = sources.sourceStatus()[0].scannedAt;
  for (let i = 0; i < 5; i++) fs.copyFileSync(files[0], path.join(main.sourceRoot, `${i}.mp4`));
  fs.copyFileSync(files[1], path.join(side.sourceRoot, 'new.mp4'));

  const clock = measurements(t);
  const schedule = setTimeout;
  const deadlines = [];
  let dispatch;
  const full = new Promise((resolve) => { dispatch = resolve; });
  const stat = fs.promises.stat;
  let requests = 0;
  let stalled = true;
  t.mock.method(fs.promises, 'stat', (file) => {
    if (!stalled || path.dirname(file) !== main.sourceRoot) return stat(file);
    requests++;
    return new Promise(() => {});
  });
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (requests === deadlines.length || ms !== 60000) return schedule(fn, ms, ...args);
    deadlines.push(fn);
    if (deadlines.length === 4) dispatch();
    return {};
  });
  let status;
  events.on('scan', (scan) => { status = scan; });
  const scan = sources.startScan({ refresh: true });
  await full;
  clock.ms += 60000;
  for (const expire of deadlines.slice()) {
    expire();
    await new Promise((resolve) => setImmediate(resolve));
  }
  stalled = false;
  await scan;
  assert.equal(requests, 4);
  assert.equal(status.sourcesFailed, 1);
  assert.equal(status.sourcesDone, 1);
  assert.deepEqual(clock.summaries.map((s) => [s.state, s.walkMs, s.queueMs]),
    [['stalled', 60000, 0], ['done', 0, 60000]]);
  assert.equal(sources.sourceStatus()[0].scannedAt, previous);
  assert.deepEqual(copies(sources).filter((p) => p.sourceId === main.id).map((p) => p.rel), ['clip.mp4']);
  assert.ok(copies(sources).some((p) => p.sourceId === side.id && p.rel === 'new.mp4'));
  await sources.startScan({ refresh: true });
  assert.equal(sources.sourceStatus()[0].scan.state, 'done');
  assert.equal(copies(sources).filter((p) => p.sourceId === main.id).length, 6);
});

test('mount failure gets one path-free summary without starting a scanner', async (t) => {
  const { cfg } = fixture(t);
  const clock = measurements(t);
  mocks(t, { beforeMount({ sourceRoot }) {
    clock.ms += 19;
    throw new Error('Cannot open ' + sourceRoot);
  } });
  cfg.sources.length = 1;
  const { sources } = coordinator(cfg);
  await sources.start();
  assert.equal(clock.summaries.length, 1);
  const [s] = clock.summaries;
  assert.deepEqual([s.state, s.mountMs, s.totalMs, s.queueMs, s.checkpoints.writes], ['error', 19, 19, 0, 0]);
  assert.doesNotMatch(JSON.stringify(s), /archive-source-|main:|Cannot open/);
});

test('interrupted first scans still warn before dropping costly work, not on main changes', (t) => {
  const { cfg } = fixture(t);
  const [main, side] = cfg.sources;
  fs.mkdirSync(cfg.dataDir);
  const checkpoint = path.join(cfg.dataDir, 'library.' + main.id + '.staging.json');
  fs.writeFileSync(checkpoint, JSON.stringify({
    version: 1, root: main.sourceRoot, sourceId: main.id, scannedAt: 0, baseScannedAt: 0, fileIndex: {}, videos: {},
    scan: { state: 'interrupted', phase: 'identify', total: 1000, done: 10 },
  }));
  mocks(t);
  const { sources } = coordinator(cfg);
  const [{ impact }] = sources.sourceStatus();
  assert.equal(impact.files, 1000);
  assert.equal(impact.heavy, true);
  assert.throws(() => sources.checkChanges({ sources: [side] }), { statusCode: 409 });
  sources.checkChanges({ sources: [side, main] });
  sources.checkChanges({ sources: [side] }, impact.token);
  assert.equal(fs.existsSync(checkpoint), true);
});

test('a ready source publishes while another mount is pending; Stop cancels queued work', { timeout: 3000 }, async (t) => {
  const { cfg } = fixture(t);
  let resolveMain;
  const mainMount = new Promise((resolve) => { resolveMain = resolve; });
  mocks(t, { beforeMount: ({ remote }) => remote === 'main:' ? mainMount : undefined });
  const { sources, events } = coordinator(cfg);
  const firstPublish = once(events, 'publish');
  const clock = measurements(t);
  const running = sources.start();
  await firstPublish;
  assert.deepEqual(copies(sources).map((entry) => entry.sourceId), [cfg.sources[1].id]);
  clock.ms += 11;
  await sources.stopScan('cancelled');
  await running;
  resolveMain();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(clock.summaries.map((s) => [s.state, s.mountMs, s.totalMs]),
    [['done', 0, 0], ['cancelled', 11, 11]]);
  assert.deepEqual(copies(sources).map((entry) => entry.sourceId), [cfg.sources[1].id]);
  sources.replace({ ...cfg, sources: [...cfg.sources].reverse() });
  await sources.start();
  assert.deepEqual(copies(sources).map((entry) => entry.sourceId), [cfg.sources[1].id], 'promotion respects a user stop');
  await sources.startScan({ refresh: true });
  assert.equal(copies(sources).length, 2);
});

test('promote, remove, replace and change cache without restarting unrelated mounts or colliding ports', async (t) => {
  const { cfg } = fixture(t);
  const [main, side] = cfg.sources;
  const calls = [];
  const ports = new Set();
  mocks(t, {
    beforeMount({ remote, rcPort }) {
      calls.push('start ' + remote + rcPort);
      assert.ok(!ports.has(rcPort));
      ports.add(rcPort);
    },
    stop({ remote, rcPort }) {
      calls.push('stop ' + remote + rcPort);
      ports.delete(rcPort);
    },
  });
  const { sources } = coordinator(cfg);
  const change = async (...rows) => {
    sources.replace({ ...cfg, sources: rows.map((s, i) => ({ ...s, rcPort: 48020 + i })) });
    await sources.releaseRetired();
    await sources.start();
  };
  await sources.start();
  await change(side, main);
  await change(main, side);
  await change(side);
  assert.deepEqual(calls, ['start main:48020', 'start side:48021', 'stop main:48020']);
  assert.equal(sources.rootFor(main.id), null);
  assert.equal(sources.rootFor(side.id), side.sourceRoot);
  const third = { ...main, remote: 'third:', id: 'c'.repeat(24) };
  await change(side, third);
  assert.equal(calls.at(-1), 'start third:48020');
  assert.deepEqual(new Set(copies(sources).map((item) => item.sourceId)), new Set([side.id, third.id]));
  await change({ ...side, diskCache: true }, third);
  assert.deepEqual(calls.slice(-2), ['stop side:48021', 'start side:48021']);
  await change();
  assert.equal(ports.size, 0);
});

test('an active download blocks unmounting its drive, not promotion or other source edits', async (t) => {
  const { cfg } = fixture(t);
  const [main, side] = cfg.sources;
  mocks(t);
  const { sources } = coordinator(cfg, (id) => id === side.id);
  await sources.start();
  sources.replace({ ...cfg, sources: [side, main] });
  assert.throws(() => sources.replace({ ...cfg, sources: [main] }), { statusCode: 409 });
  assert.equal(sources.rootFor(side.id), side.sourceRoot);
  sources.replace({ ...cfg, sources: [side] });
  await sources.releaseRetired();
  assert.deepEqual(copies(sources).map((copy) => copy.sourceId), [side.id]);
});

test('changing sources during a pending refresh resumes only unfinished work', { timeout: 5000 }, async (t) => {
  const { cfg, files } = fixture(t);
  const [main, side] = cfg.sources;
  const started = new EventEmitter();
  let block = false;
  mocks(t, { refresh: ({ remote }, signal) => {
    if (!block || remote !== 'main:') return;
    started.emit('refresh');
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const { sources } = coordinator(cfg);
  await sources.start();
  fs.unlinkSync(files[0]);
  block = true;
  const refreshing = once(started, 'refresh');
  const clock = measurements(t);
  const scanning = sources.startScan({ refresh: true });
  await refreshing;
  clock.ms += 37;
  await sources.stopScan('sources changed');
  await scanning;
  assert.deepEqual(clock.summaries.map((s) => [s.state, s.refreshMs, s.queueMs, s.totalMs]),
    [['interrupted', 37, 0, 37], ['interrupted', 0, 37, 37]]);
  assert.equal(copies(sources).length, 2);
  block = false;
  sources.replace({ ...cfg, sources: [main] });
  await sources.releaseRetired();
  await sources.start();
  assert.equal(sources.rootFor(side.id), null);
  const [pending] = sources.sourceStatus();
  assert.equal(pending.review.missing, 1);
  assert.equal(copies(sources).length, 1);
  await sources.decideReview(main.id, pending.review.token, 'apply');
  assert.deepEqual(copies(sources), []);
});

test('managed folder scan targets one nested subtree, supports Stop and keeps failed refreshes private', async (t) => {
  const { cfg, files } = fixture(t);
  const [{ id: sourceId, sourceRoot }] = cfg.sources;
  const dir = path.join(sourceRoot, 'Shows', 'One');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(files[0], path.join(dir, 'episode.mp4'));
  const scope = { sourceId, folder: 'Shows/One' };
  const calls = [];
  const behavior = { refresh: (source, signal, folder) => calls.push([source.id, folder]) };
  mocks(t, behavior);
  const { sources, events } = coordinator(cfg);
  const scan = () => sources.startScan({ refresh: true, scope });
  await sources.start();
  const previous = sources.sourceStatus()[0].scannedAt;
  fs.mkdirSync(path.join(dir, 'Extras'));
  fs.copyFileSync(files[1], path.join(dir, 'Extras', 'bonus.mp4'));
  fs.unlinkSync(files[0]);
  const clock = measurements(t);
  let last;
  events.on('scan', (event) => { last = event; });
  await scan();
  assert.deepEqual(calls, [[sourceId, scope.folder]]);
  assert.equal(last.scoped, true);
  assert.equal(last.addedFiles, 1);
  assert.equal(last.filesFound, 2);
  assert.equal(sources.sourceStatus()[0].scannedAt, previous);
  assert.equal(copies(sources).length, 4);
  assert.equal(clock.summaries[0].files, 2);
  assert.equal(clock.summaries[0].checkpoints.writes, 0);
  assert.doesNotMatch(JSON.stringify(clock.summaries), /Shows/);

  const before = sources.getLibrary();
  behavior.refresh = () => { throw new Error('network down'); };
  await scan();
  assert.equal(last.state, 'error');
  assert.match(last.detail, /full Rescan/);
  assert.equal(sources.getLibrary(), before);
  behavior.refresh = (_, signal) => new Promise((resolve) => {
    signal.addEventListener('abort', resolve, { once: true });
    events.emit('refresh');
  });
  const refreshing = once(events, 'refresh');
  const pending = scan();
  await refreshing;
  assert.throws(scan, { statusCode: 409 });
  await sources.stopScan();
  await pending;
  assert.equal(last.state, 'cancelled');
  assert.equal(sources.getLibrary(), before);
  assert.equal(sources.running, false);
  assert.ok(!fs.readdirSync(cfg.dataDir).some((name) => name.endsWith('.staging.json')));
  behavior.refresh = undefined;
  await sources.startScan({ refresh: true });
  assert.equal(last.state, 'done');
  assert.equal(last.scoped, undefined);
  assert.equal(copies(sources).length, 3);
});

test('folder scan rejects invalid selections, external mounts and unfinished full scans synchronously', async (t) => {
  const { cfg, files } = fixture(t);
  const [{ id: sourceId, sourceRoot }] = cfg.sources;
  fs.mkdirSync(path.join(sourceRoot, 'Shows'));
  fs.renameSync(files[0], path.join(sourceRoot, 'Shows', 'episode.mp4'));
  const behavior = {};
  mocks(t, behavior);
  const { sources } = coordinator(cfg);
  const scan = (folder, id = sourceId) => sources.startScan({ refresh: true, scope: { sourceId: id, folder } });
  assert.throws(() => scan('Shows'), { statusCode: 409 });
  await sources.start();
  assert.throws(() => scan('Shows', 'other'), { statusCode: 400 });
  for (const invalid of ['', '(root)', '..', '/Shows', 'shows', 'Shows/', 'Z:/Shows', 'Shows\\One',
    'Shows/..', 'Shows//One', 'Shows/.', 'Shows:stream', 'Shows\0', 'Unknown', null]) {
    assert.throws(() => scan(invalid), { statusCode: 400 });
  }
  behavior.external = true;
  await sources.startScan({ refresh: true });
  assert.throws(() => scan('Shows'), { statusCode: 409 });
  behavior.external = false;
  behavior.refresh = () => { throw new Error('offline'); };
  await sources.startScan({ refresh: true });
  const stage = path.join(cfg.dataDir, `library.${sourceId}.staging.json`);
  const before = fs.readFileSync(stage);
  assert.throws(() => scan('Shows'), { statusCode: 409 });
  assert.deepEqual(fs.readFileSync(stage), before);
});

test('a failed managed refresh retains its catalog while a healthy source prunes', { timeout: 5000 }, async (t) => {
  const { cfg, files } = fixture(t);
  let fail = false;
  mocks(t, { refresh: ({ remote }) => {
    if (fail && remote === 'main:') throw new Error('Directory cache refresh failed');
  } });
  const { sources } = coordinator(cfg);
  await sources.start();
  assert.deepEqual(new Set(copies(sources).map((entry) => entry.sourceId)), new Set(cfg.sources.map(({ id }) => id)));
  fail = true;
  for (const file of files) fs.unlinkSync(file);
  const clock = measurements(t);
  await sources.startScan({ refresh: true });
  assert.deepEqual(clock.summaries.map((s) => [s.state, s.checkpoints.writes]), [['error', 2], ['review', 2]]);
  const [failed, held] = sources.sourceStatus();
  assert.equal(failed.review, null);
  assert.equal(held.review.found, 0);
  assert.equal(copies(sources).length, 2);
  await sources.decideReview(held.id, held.review.token, 'apply');
  assert.deepEqual(copies(sources).map((entry) => entry.sourceId), [cfg.sources[0].id]);
  assert.equal(sources.sourceStatus().find(({ id }) => id === cfg.sources[0].id).scan.state, 'error');
});

test('browse additions before enrichment, roll back on Stop, then resume with unavailable tools', async (t) => {
  const { cfg, files } = fixture(t);
  cfg.sources.length = 1;
  mocks(t);
  fs.copyFileSync(files[0], path.join(cfg.sources[0].sourceRoot, 'second.mp4'));
  const file = path.join(cfg.dataDir, 'library.json');
  const { sources, events } = coordinator(cfg);
  const views = [];
  events.on('browse', () => views.push(sources.getLibrary()));
  const ready = once(events, 'browse');
  const pending = sources.start();
  await ready;
  const [clip] = Object.values(views[0].videos);
  assert.equal(views[0].scan.state, 'scanning');
  assert.deepEqual(clip.paths.map((p) => p.rel), ['clip.mp4', 'second.mp4']);
  assert.equal(clip.durationSec, null);
  assert.equal(fs.existsSync(file), false);
  await sources.stopScan('cancelled');
  await pending;
  assert.deepEqual(views.at(-1).videos, {});
  assert.equal(fs.existsSync(file), false);

  const resumed = coordinator(cfg).sources;
  await resumed.start();
  const final = resumed.getLibrary();
  assert.equal(resumed.sourceStatus()[0].scan.state, 'done');
  assert.deepEqual(Object.keys(final.videos), [clip.id]);
  assert.deepEqual(final.videos[clip.id].paths, clip.paths);
  assert.equal(final.videos[clip.id].hasThumb, false);
  assert.equal(final.videos[clip.id].durationSec, null);
  assert.ok(final.scannedAt);
});

test('a partial read, missing copy or replacement never exposes pending additions', async (t) => {
  const { cfg, files } = fixture(t);
  cfg.sources.length = 1;
  mocks(t);
  const { sources, events } = coordinator(cfg);
  await sources.start();
  const original = sources.getLibrary();
  const browse = t.mock.fn();
  events.on('browse', browse);
  const added = path.join(cfg.sources[0].sourceRoot, 'new.mp4');
  fs.writeFileSync(added, 'new media');
  const stat = fs.promises.stat;
  const blocked = t.mock.method(fs.promises, 'stat', (name) => {
    if (name === files[0]) throw new Error('offline');
    return stat(name);
  });
  await sources.startScan({ refresh: true });
  assert.equal(sources.getLibrary(), original);
  blocked.mock.restore();
  fs.writeFileSync(files[0], 'changed media');
  await sources.startScan({ refresh: true });
  assert.equal(copies(sources).length, 2);
  fs.unlinkSync(files[0]);
  fs.writeFileSync(path.join(cfg.sources[0].sourceRoot, 'third.mp4'), 'three');
  await sources.startScan({ refresh: true });
  assert.equal(browse.mock.callCount(), 0);
  assert.deepEqual(copies(sources).map((p) => p.rel).sort(), ['new.mp4', 'third.mp4']);
});

test('a replacement during thumbnail extraction discards the stale video and its image', async (t) => {
  const { cfg, files } = fixture(t);
  cfg.sources.length = 1;
  mocks(t);
  const { sources, events } = coordinator(cfg);
  const file = path.join(cfg.dataDir, 'library.json');
  await sources.start();
  const previous = fs.readFileSync(file);
  const added = path.join(cfg.sources[0].sourceRoot, 'added.mp4');
  fs.writeFileSync(added, 'new');
  let pendingId;
  events.once('browse', () => {
    pendingId = Object.values(sources.getLibrary().videos).find((video) => video.name === 'added').id;
  });
  const spawn = t.mock.method(cp, 'spawn', (cmd, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    if (cmd === cfg.ffprobePath) child.stdout.write('{"format":{"duration":"14"}}');
    else {
      fs.writeFileSync(args.at(-1), 'image');
      if (args.includes(added)) fs.writeFileSync(added, 'replacement');
    }
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  await sources.startScan({ refresh: true });
  assert.ok(pendingId);
  assert.equal(sources.sourceStatus()[0].scan.state, 'error');
  assert.deepEqual(fs.readFileSync(file), previous);
  assert.deepEqual(copies(sources).map((p) => p.rel), [path.basename(files[0])]);
  assert.ok(!fs.readdirSync(cfg.thumbsDir).some((name) => name.startsWith(pendingId)));
  spawn.mock.restore();
  await sources.startScan({ refresh: true });
  assert.equal(copies(sources).length, 2);
  assert.equal(sources.getLibrary().videos[pendingId], undefined);
});
