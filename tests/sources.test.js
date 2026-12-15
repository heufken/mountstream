'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { once, EventEmitter } = require('node:events');
const { createSources } = require('../lib/sources');
const mount = require('../lib/mount');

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
      Object.assign(state, { state: 'mounted', managed: true });
      changed();
    },
    refresh: (signal) => behavior.refresh?.(cfg, signal),
    stop: () => behavior.stop?.(cfg),
  }));
}

function coordinator(cfg, isStreaming) {
  const events = new EventEmitter();
  const sources = createSources(cfg, {
    beginBusy: () => () => {}, onStatus: () => {}, onScan: (scan) => events.emit('scan', scan),
    onPublish: () => events.emit('publish'), isStreaming,
  });
  return { sources, events };
}

const copies = (sources) => Object.values(sources.getLibrary().videos).flatMap((video) => video.paths);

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
  const running = sources.start();
  await firstPublish;
  assert.deepEqual(copies(sources).map((entry) => entry.sourceId), [cfg.sources[1].id]);
  await sources.stopScan('cancelled');
  await running;
  resolveMain();
  await new Promise((resolve) => setImmediate(resolve));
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
  const scanning = sources.startScan({ refresh: true });
  await refreshing;
  await sources.stopScan('sources changed');
  await scanning;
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
  await sources.startScan({ refresh: true });
  const [failed, held] = sources.sourceStatus();
  assert.equal(failed.review, null);
  assert.equal(held.review.found, 0);
  assert.equal(copies(sources).length, 2);
  await sources.decideReview(held.id, held.review.token, 'apply');
  assert.deepEqual(copies(sources).map((entry) => entry.sourceId), [cfg.sources[0].id]);
  assert.equal(sources.sourceStatus().find(({ id }) => id === cfg.sources[0].id).scan.state, 'error');
});
