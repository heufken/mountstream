'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const library = require('../lib/library');
const scanner = require('../lib/scanner');
const mount = require('../lib/mount');
const { contentId, run } = require('../lib/util');

const BLOCKED = 'nested\\blocked.mp4';
const COPIED = 'duplicate fixture';
const TARGET = 'replacement fixture';

async function fixture(t, extra = 0, source = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    sourceRoot: path.join(root, 'source'), dataDir: path.join(root, 'data'),
    thumbsDir: path.join(root, 'thumbs'), extensions: ['mp4'],
    scanThreads: 2, scanRetryDelayMs: 0, scanCheckpointEvery: 1,
    ...source,
  };
  const abs = (rel) => path.join(cfg.sourceRoot, ...rel.split('\\'));
  fs.mkdirSync(abs('nested'), { recursive: true });
  fs.mkdirSync(cfg.thumbsDir);

  const before = library.load(cfg);
  before.scannedAt = 1;
  before.scan.state = 'done';
  for (const [rel, body] of Object.entries({
    [BLOCKED]: COPIED, 'copy.mp4': COPIED, 'target.mp4': TARGET,
    'replace.mp4': 'old fixture', 'deleted.mp4': 'deleted fixture',
    'deleted-copy.mp4': COPIED,
    ...Object.fromEntries(Array.from({ length: extra }, (_, i) => [`warm-${i}.mp4`, `warm fixture ${i}`])),
  })) {
    const file = abs(rel);
    fs.writeFileSync(file, body);
    const stat = fs.statSync(file);
    const mtimeMs = Math.round(stat.mtimeMs);
    const id = await contentId(file, stat.size);
    before.fileIndex[rel] = { id, size: stat.size, mtimeMs };
    if (!before.videos[id]) {
      before.videos[id] = { id, durationSec: 1, hasThumb: true, paths: [] };
      fs.writeFileSync(path.join(cfg.thumbsDir, id + '.jpg'), 'fixture');
    }
    before.videos[id].paths.push({ rel, ext: 'mp4', mtimeMs });
  }
  library.save(cfg, before);
  const state = {};
  scanner.init(cfg, state);

  fs.unlinkSync(abs('deleted.mp4'));
  fs.unlinkSync(abs('deleted-copy.mp4'));
  fs.writeFileSync(abs('added.mp4'), COPIED);
  fs.writeFileSync(abs('replace.mp4'), TARGET);
  return { cfg, abs, before, state };
}

function failWhen(t, object, method, predicate) {
  const original = object[method];
  object[method] = function (...args) {
    if (predicate(...args)) throw new Error('EIO: synthetic scan failure');
    return original.apply(this, args);
  };
  t.after(() => { object[method] = original; });
}

test('scanner startup preserves an unreadable catalog until it can be loaded', async (t) => {
  const { cfg, before } = await fixture(t);
  const file = path.join(cfg.dataDir, 'library.json');
  const original = fs.readFileSync(file);
  let unreadable = true;
  failWhen(t, fs, 'readFileSync', (target) => unreadable && target === file);

  assert.throws(() => scanner.init(cfg, {}), /EIO/);
  unreadable = false;
  assert.deepEqual(fs.readFileSync(file), original);
  scanner.init(cfg, {});
  assert.deepEqual(scanner.getLibrary(), before);
});

test('scanner startup succeeds without a catalog', async (t) => {
  const { cfg } = await fixture(t);
  cfg.dataDir = path.join(cfg.dataDir, 'first-run');
  scanner.init(cfg, {});
  assert.equal(scanner.compact().count, 0);
});

test('a same-drive remote switch stages new paths and resumes after cancellation', async (t) => {
  const { cfg, abs, before } = await fixture(t, 0, {
    sourceMode: 'rclone', driveLetter: 'X:', remote: 'fixture:old/folder',
  });
  const file = abs('copy.mp4');
  const old = before.fileIndex['copy.mp4'];
  for (const name of fs.readdirSync(cfg.sourceRoot)) {
    if (name !== 'copy.mp4') fs.rmSync(abs(name), { recursive: true });
  }
  fs.writeFileSync(file, 'x'.repeat(old.size));
  fs.utimesSync(file, old.mtimeMs / 1000, old.mtimeMs / 1000);
  assert.equal(Math.round(fs.statSync(file).mtimeMs), old.mtimeMs);
  const replacement = await contentId(file, old.size);
  assert.notEqual(replacement, old.id);
  fs.writeFileSync(path.join(cfg.thumbsDir, replacement + '.jpg'), 'fixture');
  t.mock.method(cp, 'spawn', () => { throw new Error('Invalid data found'); });

  const completed = path.join(cfg.dataDir, 'library.json');
  const original = fs.readFileSync(completed);
  const next = { ...cfg, remote: 'fixture:new/folder' };
  let stopping;
  scanner.init(next, {}, {
    onProgress(scan) {
      if (scan.state === 'scanning' && scan.phase === 'enrich') {
        stopping = scanner.stop('cancelled');
      }
    },
  });

  assert.equal(scanner.compact().count, 0);
  assert.equal((await scanner.start()).state, 'cancelled');
  assert.equal(await stopping, true);
  assert.equal(scanner.compact().count, 0);
  assert.deepEqual(fs.readFileSync(completed), original);
  assert.equal(library.load(next, true).fileIndex['copy.mp4'].id, replacement);
  assert.equal(library.load({ ...next, remote: 'fixture:third/folder' }, true), null);

  const resumedState = {};
  scanner.init(next, resumedState);
  assert.match(resumedState.detail, /^Incomplete scan found/);
  assert.equal(scanner.compact().count, 0);
  const result = await scanner.start();
  assert.equal(result.ok, true);
  assert.equal(result.cached, 1);
  assert.equal(result.hashed, 0);
  assert.deepEqual(scanner.compact().videos.map((video) => video.id), [replacement]);
  assert.equal(scanner.compact().videos[0].durationSec, null);
  assert.equal(library.load(next).fileIndex['copy.mp4'].id, replacement);
  assert.equal(library.load(next, true), null);
});

test('a legacy rebuild survives failed replacement and publishes on success', async (t) => {
  const { cfg } = await fixture(t);
  const completed = path.join(cfg.dataDir, 'library.json');
  const original = fs.readFileSync(completed);
  const next = { ...cfg, sourceMode: 'rclone', driveLetter: 'X:', remote: 'fixture:' };
  fs.rmSync(next.sourceRoot, { recursive: true });
  scanner.init(next, {});
  assert.equal(scanner.compact().count, 0);
  assert.match((await scanner.start({ legacyDecision: 'rebuild' })).error, /Cannot read/);
  assert.deepEqual(fs.readFileSync(completed), original);

  fs.mkdirSync(next.sourceRoot);
  let rejectPublish = true;
  failWhen(t, fs, 'renameSync', (_, to) => rejectPublish && to === completed);
  scanner.init(next, {});
  assert.equal(scanner.catalogUpgradePending(), false);
  assert.match((await scanner.start()).error, /synthetic scan failure/);
  assert.deepEqual(fs.readFileSync(completed), original);
  assert.equal(scanner.getLibrary().scannedAt, 0);

  rejectPublish = false;
  scanner.init(next, {});
  assert.equal((await scanner.start()).ok, true);
  assert.ok(library.load(next).scannedAt > 0);
  assert.deepEqual(library.load(next).videos, {});
});

test('legacy reuse keeps a keyed stage and only adopts paths after a complete listing', async (t) => {
  const { cfg, abs, before } = await fixture(t);
  fs.unlinkSync(abs('added.mp4'));
  fs.unlinkSync(abs('replace.mp4'));
  const next = { ...cfg, sourceMode: 'rclone', remote: 'fixture:' };
  const target = abs('target.mp4');
  const row = before.fileIndex['target.mp4'];
  fs.writeFileSync(target, 'x'.repeat(row.size));
  row.mtimeMs = Math.round(fs.statSync(target).mtimeMs);
  before.videos[row.id].paths[0].mtimeMs = row.mtimeMs;
  before.root = before.root.toUpperCase() + '/';
  library.save(cfg, before);
  const completed = path.join(cfg.dataDir, 'library.json');
  const original = fs.readFileSync(completed);

  const stage = library.load(next);
  const targetId = await contentId(target, row.size);
  stage.fileIndex['target.mp4'] = { ...row, id: targetId };
  stage.videos[targetId] = { id: targetId, durationSec: 2, paths: [] };
  Object.assign(stage.scan, { state: 'cancelled', phase: 'identify', done: 1, total: 3 });
  library.save(next, stage, 'stage');
  fs.writeFileSync(path.join(cfg.thumbsDir, targetId + '.jpg'), 'fixture');
  const media = t.mock.method(cp, 'spawn', () => { throw new Error('Invalid data found'); });
  let refreshFails = true;
  const refresh = t.mock.method(mount, 'refresh', async () => {
    if (refreshFails) throw new Error('fixture refresh unavailable');
  });
  let listingFails = true;
  failWhen(t, fs.promises, 'readdir', (file) => listingFails && file === abs('nested'));

  const state = {};
  scanner.init(next, state);
  assert.equal(scanner.catalogUpgradePending(), true);
  assert.equal(scanner.compact().count, 0);
  await assert.rejects(scanner.start(), { code: 'CATALOG_UPGRADE_PENDING' });
  await assert.rejects(scanner.start({ legacyDecision: 'other' }), /Invalid catalog upgrade choice/);
  assert.equal(refresh.mock.callCount(), 0);
  const failed = await scanner.start({ legacyDecision: 'reuse' });
  assert.match(failed.error, /refresh required.+fixture refresh unavailable/);
  assert.match(state.detail, /fixture refresh unavailable/);
  assert.deepEqual(fs.readFileSync(completed), original);
  assert.equal(scanner.catalogUpgradePending(), true);

  scanner.init(next, {});
  assert.equal(scanner.catalogUpgradePending(), true);
  refreshFails = false;
  const partial = await scanner.start({ legacyDecision: 'reuse' });
  assert.match(partial.error, /^Partial scan:/);
  assert.equal(partial.hashed, 1);
  assert.equal(scanner.compact().count, 0);
  assert.deepEqual(fs.readFileSync(completed), original);

  listingFails = false;
  const result = await scanner.start();
  assert.equal(result.ok, true);
  assert.equal(result.hashed, 0);
  assert.equal(result.cached, 3);
  assert.equal(media.mock.callCount(), 0);
  assert.equal(refresh.mock.callCount(), 3);
  const clean = library.load(next);
  assert.equal(clean.fileIndex['target.mp4'].id, targetId);
  assert.equal(clean.fileIndex[BLOCKED].id, before.fileIndex[BLOCKED].id);
  assert.equal(clean.fileIndex['deleted.mp4'], undefined);
  assert.equal(clean.videos[before.fileIndex['deleted.mp4'].id], undefined);
  assert.equal(library.load(next, true), null);
});

test('a cancelled reuse choice refreshes again after restart and hashes changed files', async (t) => {
  const { cfg, before } = await fixture(t);
  const next = { ...cfg, sourceMode: 'rclone', remote: 'fixture:' };
  const completed = path.join(cfg.dataDir, 'library.json');
  const original = fs.readFileSync(completed);
  let refreshFails = false;
  const refresh = t.mock.method(mount, 'refresh', async () => {
    if (refreshFails) throw new Error('fixture refresh unavailable');
  });
  let stopping;
  scanner.init(next, {}, {
    onProgress(scan) {
      if (scan.state === 'scanning' && scan.phase === 'identify') stopping = scanner.stop('cancelled');
    },
  });
  assert.equal((await scanner.start({ legacyDecision: 'reuse' })).state, 'cancelled');
  assert.equal(await stopping, true);
  assert.deepEqual(fs.readFileSync(completed), original);

  scanner.init(next, {});
  assert.equal(scanner.catalogUpgradePending(), false);
  await assert.rejects(scanner.start({ legacyDecision: 'rebuild' }), /Invalid catalog upgrade choice/);
  refreshFails = true;
  assert.match((await scanner.start()).error, /refresh required.+fixture refresh unavailable/);
  assert.deepEqual(fs.readFileSync(completed), original);
  assert.equal(scanner.compact().count, 0);
  refreshFails = false;
  const result = await scanner.start();
  assert.equal(result.ok, true);
  assert.equal(result.hashed, 2);
  assert.equal(result.cached, 3);
  assert.equal(result.probed, 0);
  assert.equal(refresh.mock.callCount(), 3);
  const clean = library.load(next);
  assert.equal(clean.fileIndex['replace.mp4'].id, before.fileIndex['target.mp4'].id);
  assert.equal(clean.fileIndex['added.mp4'].id, before.fileIndex[BLOCKED].id);
  assert.equal(clean.fileIndex['deleted.mp4'], undefined);
});

for (const scenario of ['legacy rebuild', 'source switch']) {
  test(`${scenario} hashes current paths before reusing healthy metadata by ID`, async (t) => {
    const legacy = scenario === 'legacy rebuild';
    const { cfg, abs, before } = await fixture(t, 0, legacy ? {} : {
      sourceMode: 'rclone', remote: 'fixture:old',
    });
    for (const name of fs.readdirSync(cfg.sourceRoot)) {
      if (name !== 'target.mp4') fs.rmSync(abs(name), { recursive: true });
    }
    const id = before.fileIndex['target.mp4'].id;
    const metadata = before.videos[id];
    Object.assign(metadata, {
      name: 'old name', width: 640, vcodec: 'h264', metaAt: 2, addedAt: 4,
      thumbFailures: 3, thumbError: 'old error', thumbTransient: false, thumbFailedAt: 5,
    });
    before.fileIndex['old-target.mp4'] = before.fileIndex['target.mp4'];
    metadata.paths.push({ ...metadata.paths[0], rel: 'old-target.mp4' });
    library.save(cfg, before);

    const next = { ...cfg, sourceMode: 'rclone', remote: 'fixture:new' };
    scanner.init(next, {});
    assert.equal(scanner.catalogUpgradePending(), legacy);
    assert.equal(scanner.compact().count, 0);
    const result = await scanner.start(legacy ? { legacyDecision: 'rebuild' } : undefined);
    assert.equal(result.ok, true);
    assert.equal(result.hashed, 1);
    assert.equal(result.cached, 0);
    assert.equal(result.probed, 0);
    const [video] = scanner.compact().videos;
    assert.equal(video.id, id);
    assert.equal(video.name, 'target');
    assert.equal(video.width, 640);
    assert.equal(video.vcodec, 'h264');
    assert.equal(video.metaAt, 2);
    assert.equal(video.addedAt, 4);
    assert.equal(video.thumbError, null);
    assert.deepEqual(video.paths.map((p) => p.rel), ['target.mp4']);
  });
}

test('a local rescan skips rclone refresh and junctions outside the library', async (t) => {
  const { cfg, abs } = await fixture(t, 0, { sourceMode: 'local' });
  fs.rmSync(cfg.sourceRoot, { recursive: true });
  fs.mkdirSync(cfg.sourceRoot);
  const outside = path.join(cfg.sourceRoot, '..', 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'escaped.mp4'), 'outside');
  fs.symlinkSync(outside, abs('linked'), 'junction');
  const refresh = t.mock.method(mount, 'refresh', async () => {});
  scanner.init(cfg, {});

  const result = await scanner.start({ refresh: true });
  assert.equal(result.ok, true);
  assert.equal(result.files, 0);
  assert.equal(refresh.mock.callCount(), 0);
});

for (const kind of ['readdir', 'stat', 'hash', 'index']) {
  test(`partial scan preserves prior paths after ${kind} failure`, async (t) => {
    const { cfg, abs, before, state } = await fixture(t);
    const copyId = before.fileIndex[BLOCKED].id;
    const replacedId = before.fileIndex['replace.mp4'].id;
    const targetId = before.fileIndex['target.mp4'].id;
    const deletedId = before.fileIndex['deleted.mp4'].id;
    let enabled = true;
    if (kind === 'readdir') {
      const folder = abs('nested');
      failWhen(t, fs.promises, 'readdir', (file) => enabled && file === folder);
    } else if (kind === 'stat' || kind === 'hash') {
      const target = abs(BLOCKED);
      if (kind === 'hash') fs.writeFileSync(target, TARGET);
      failWhen(t, fs.promises, kind === 'stat' ? 'stat' : 'open', (file) => enabled && file === target);
    } else {
      fs.writeFileSync(abs('z-target-new.mp4'), TARGET);
      failWhen(t, path, 'join', (dir, name) => enabled && dir === cfg.thumbsDir && name === targetId + '.jpg');
    }

    const result = await scanner.start();
    assert.match(result.error, /^Partial scan:/);
    assert.equal(result.walkFailures, kind === 'readdir' || kind === 'stat' ? 1 : 0);
    assert.equal(result.unresolvedHash, kind === 'hash' ? 1 : 0);
    assert.equal(result.retryFailed, kind === 'hash' ? 1 : 0);
    assert.equal(result.indexFailures, kind === 'index' ? 1 : 0);
    assert.equal(state.state, 'error');
    assert.match(state.detail, /previous paths kept/);

    const partial = library.load(cfg);
    assert.equal(partial.scan.state, 'error');
    assert.equal(partial.scannedAt, before.scannedAt);
    assert.deepEqual(partial.fileIndex[BLOCKED], before.fileIndex[BLOCKED]);
    assert.deepEqual(partial.fileIndex['deleted.mp4'], before.fileIndex['deleted.mp4']);
    assert.deepEqual(partial.fileIndex['deleted-copy.mp4'], before.fileIndex['deleted-copy.mp4']);
    assert.deepEqual(partial.videos[deletedId], before.videos[deletedId]);
    assert.equal(partial.fileIndex['added.mp4'].id, copyId);
    assert.deepEqual(partial.videos[copyId].paths.map((p) => p.rel).sort(),
      ['added.mp4', 'copy.mp4', 'deleted-copy.mp4', BLOCKED]);
    if (kind === 'index') {
      assert.deepEqual(partial.fileIndex['replace.mp4'], before.fileIndex['replace.mp4']);
      assert.deepEqual(partial.videos[replacedId], before.videos[replacedId]);
      assert.deepEqual(partial.videos[targetId], before.videos[targetId]);
      assert.equal(partial.fileIndex['z-target-new.mp4'], undefined);
    } else {
      assert.equal(partial.fileIndex['replace.mp4'].id, targetId);
      assert.equal(partial.videos[replacedId], undefined);
      assert.deepEqual(partial.videos[targetId].paths.map((p) => p.rel), ['replace.mp4', 'target.mp4']);
    }

    enabled = false;
    assert.equal((await scanner.start()).ok, true);
    const clean = library.load(cfg);
    assert.equal(clean.scan.state, 'done');
    assert.ok(clean.scannedAt > partial.scannedAt);
    assert.equal(clean.fileIndex['deleted.mp4'], undefined);
    assert.equal(clean.videos[deletedId], undefined);
    assert.equal(clean.fileIndex['deleted-copy.mp4'], undefined);
    assert.deepEqual(clean.videos[copyId].paths.map((p) => p.rel),
      kind === 'hash' ? ['added.mp4', 'copy.mp4'] : ['added.mp4', 'copy.mp4', BLOCKED]);
    assert.equal(clean.fileIndex[BLOCKED].id, kind === 'hash' ? targetId : copyId);
    assert.equal(clean.fileIndex['replace.mp4'].id, targetId);
    assert.equal(clean.videos[replacedId], undefined);
  });
}

test('a successful hash retry still allows clean pruning', async (t) => {
  const { cfg, abs, before } = await fixture(t);
  const target = abs(BLOCKED);
  fs.writeFileSync(target, TARGET);
  let attempts = 0;
  failWhen(t, fs.promises, 'open', (file) => file === target && attempts++ === 0);

  const result = await scanner.start();
  assert.equal(result.ok, true);
  assert.equal(result.retrySucceeded, 1);
  const clean = library.load(cfg);
  assert.equal(clean.fileIndex[BLOCKED].id, before.fileIndex['target.mp4'].id);
  assert.equal(clean.fileIndex['deleted.mp4'], undefined);
});

function observeSaves(t, observe) {
  const save = library.save;
  t.mock.method(library, 'save', (cfg, index) => {
    save(cfg, index);
    observe(cfg, index);
  });
}

test('refresh reports progress and can be stopped before enumeration', { timeout: 1000 }, async (t) => {
  const { cfg, state } = await fixture(t);
  const progress = [];
  scanner.init(cfg, state, { onProgress: (scan) => progress.push([scan.state, scan.phase, scan.detail]) });
  let entered;
  const refreshing = new Promise((resolve) => { entered = resolve; });
  t.mock.method(mount, 'refresh', (signal) => new Promise((resolve, reject) => {
    entered(signal);
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const scan = scanner.start({ refresh: true });
  const signal = await refreshing;
  assert.deepEqual(progress[0], ['starting', 'refresh', 'Refreshing directory cache...']);
  assert.equal(signal?.aborted, false);
  assert.equal(await scanner.stop('cancelled'), true);
  assert.equal(signal.aborted, true);
  assert.equal((await scan).state, 'cancelled');
  assert.equal(scanner.isRunning(), false);
  assert.ok(progress.every(([, phase]) => phase === 'refresh'));
  assert.equal(library.load(cfg).scan.state, 'cancelled');
});

test('changing sources drains both probe workers without killing a settings check', { timeout: 2000 }, async (t) => {
  const { cfg, abs } = await fixture(t);
  fs.writeFileSync(abs('one.mp4'), 'new content one');
  fs.writeFileSync(abs('two.mp4'), 'new content two');
  let entered;
  const probing = new Promise((resolve) => { entered = resolve; });
  const children = [];
  let closed = 0;
  t.mock.method(cp, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const index = children.push(child);
    child.kill = t.mock.fn(() => {
      const close = () => { closed++; child.emit('close', 1); };
      if (index === 3) setImmediate(close);
      else queueMicrotask(close);
    });
    if (index === 3) entered();
    return child;
  });
  const settings = run('settings-check', []);
  const scan = scanner.start();
  await probing;
  await scanner.stop('sources changed');
  children[0].emit('close', 0);
  assert.equal((await settings).code, 0);
  assert.equal(children[0].kill.mock.callCount(), 0);
  assert.equal(closed, 2);
  assert.equal((await scan).state, 'interrupted');
  assert.equal(scanner.isRunning(), false);
});

test('changing sources interrupts the retry wait', { timeout: 1000 }, async (t) => {
  const { cfg, abs } = await fixture(t, 0, { scanRetryDelayMs: 5000 });
  failWhen(t, fs.promises, 'open', (file) => file === abs('added.mp4'));
  scanner.init(cfg, {}, {
    onProgress({ state, phase }) {
      if (state === 'scanning' && phase === 'retry-hash') setImmediate(() => scanner.stop('sources changed'));
    },
  });
  const result = await scanner.start();
  assert.equal(result.state, 'interrupted');
  assert.equal(result.retried, 0);
});

test('temp cleanup removes only Archive scan files', async (t) => {
  const { cfg } = await fixture(t);
  const temp = (dir, name) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'temporary');
    fs.utimesSync(file, 1, 1);
    return file;
  };
  const checkpoint = temp(cfg.dataDir, 'library.' + 'a'.repeat(64) + '.staging.json.123.tmp');
  const thumb = temp(cfg.thumbsDir, '0123456789abcdef.jpg.123.tmp.jpg');
  const other = temp(cfg.dataDir, 'library.notes.json.123.tmp');
  scanner.init(cfg, {});
  assert.equal(fs.existsSync(checkpoint), false);
  assert.equal(fs.existsSync(thumb), false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'temporary');
});

test('rescan overlaps file stats and finds uploads across folders', async (t) => {
  const { cfg, abs, before } = await fixture(t);
  fs.writeFileSync(abs('nested\\upload.mp4'), COPIED);
  const stat = fs.promises.stat;
  let active = 0;
  let peak = 0;
  t.mock.method(fs.promises, 'stat', async (...args) => {
    peak = Math.max(peak, ++active);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await stat(...args);
    } finally {
      active--;
    }
  });

  const result = await scanner.start();
  assert.equal(result.ok, true);
  assert.equal(peak, cfg.scanThreads);
  const catalog = library.load(cfg);
  assert.equal(catalog.fileIndex['nested\\upload.mp4'].id, before.fileIndex[BLOCKED].id);
  assert.equal(catalog.fileIndex['deleted.mp4'], undefined);
});

test('stopping during file stats keeps the last catalog', { timeout: 1000 }, async (t) => {
  const { cfg, before } = await fixture(t);
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const pending = new Promise(() => {});
  let reads = 0;
  t.mock.method(fs.promises, 'stat', () => {
    if (++reads === cfg.scanThreads) entered();
    return pending;
  });

  const scan = scanner.start();
  await started;
  assert.equal(await scanner.stop('cancelled'), true);
  assert.equal((await scan).state, 'cancelled');
  assert.equal(reads, cfg.scanThreads);
  const catalog = library.load(cfg);
  assert.equal(catalog.scannedAt, before.scannedAt);
  assert.deepEqual(catalog.videos, before.videos);
});

test('cached rescan only writes phase markers and final state', async (t) => {
  const { cfg, state } = await fixture(t, 70);
  assert.equal((await scanner.start()).ok, true);
  cfg.scanCheckpointMs = 0;
  cfg.scanThreads = 1;

  let progress;
  scanner.init(cfg, state, {
    onProgress(scan) {
      if (scan.phase === 'enrich' && scan.done === 0) {
        progress = new Promise((resolve) => setImmediate(() => resolve({ ...state })));
      }
    },
  });
  const writes = [];
  observeSaves(t, (_, index) => writes.push([index.scan.phase, index.scan.done]));

  const result = await scanner.start();
  assert.equal(result.ok, true);
  assert.equal(result.cached, result.files);
  assert.equal(result.probed, 0);
  assert.deepEqual(writes, [['enumerate', 0], ['identify', 0], ['enrich', 0], ['done', result.files]]);
  const duringEnrich = await progress;
  assert.equal(duringEnrich.phase, 'enrich');
  assert.ok(duringEnrich.done > 0 && duringEnrich.done < duringEnrich.total);
});

for (const rule of ['count', 'time']) {
  test(`dirty ${rule} checkpoint recovers changed records before final pruning`, async (t) => {
    const { cfg, abs, before, state } = await fixture(t);
    cfg.scanCheckpointEvery = rule === 'count' ? 1 : Number.MAX_SAFE_INTEGER;
    cfg.scanCheckpointMs = rule === 'count' ? Number.MAX_SAFE_INTEGER : 0;
    const copy = abs('copy.mp4');
    fs.utimesSync(copy, 1000000000, 1000000000);
    const mtimeMs = Math.round(fs.statSync(copy).mtimeMs);
    const copyId = before.fileIndex['copy.mp4'].id;

    let checkpoint;
    observeSaves(t, (config, index) => {
      if (!checkpoint && index.scan.phase === 'enrich' && index.scan.done > 0 &&
        index.videos[copyId].paths.some((p) => p.rel === 'added.mp4')) {
        checkpoint = library.load(config);
      }
    });

    assert.equal((await scanner.start()).ok, true);
    assert.ok(checkpoint, 'changed video was saved during enrichment');
    assert.equal(checkpoint.scan.state, 'scanning');
    assert.equal(checkpoint.scannedAt, before.scannedAt);
    assert.equal(checkpoint.fileIndex['added.mp4'].id, copyId);
    assert.equal(checkpoint.fileIndex['copy.mp4'].mtimeMs, mtimeMs);
    assert.deepEqual(checkpoint.fileIndex['deleted.mp4'], before.fileIndex['deleted.mp4']);
    assert.deepEqual(checkpoint.videos[copyId].paths.map((p) => p.rel),
      ['added.mp4', 'copy.mp4', BLOCKED, 'deleted-copy.mp4']);
    assert.equal(checkpoint.videos[copyId].paths[1].mtimeMs, mtimeMs);

    library.save(cfg, checkpoint);
    scanner.init(cfg, state);
    assert.match(state.detail, /^Incomplete scan found/);
    const resumed = await scanner.start();
    assert.equal(resumed.ok, true);
    assert.equal(resumed.hashed, 0);
    assert.equal(resumed.probed, 0);
    const clean = library.load(cfg);
    assert.equal(clean.scan.state, 'done');
    assert.equal(clean.fileIndex['deleted.mp4'], undefined);
    assert.equal(clean.fileIndex['deleted-copy.mp4'], undefined);
  });
}

for (const targetFirst of [false, true]) {
  test(`cancelled checkpoint transfers a replacement with its new group ${targetFirst ? 'first' : 'second'}`, async (t) => {
    const { cfg, abs, before, state } = await fixture(t);
    const copyId = before.fileIndex['copy.mp4'].id;
    const targetId = before.fileIndex['target.mp4'].id;
    const oldId = before.fileIndex['replace.mp4'].id;
    before.fileIndex['replace.mp4'].id = copyId;
    before.videos[copyId].paths.push(...before.videos[oldId].paths);
    delete before.videos[oldId];
    library.save(cfg, before);
    if (targetFirst) fs.writeFileSync(abs('0-target.mp4'), TARGET);
    cfg.scanThreads = 1;
    scanner.init(cfg, state);

    const checkpoints = [];
    let stopped;
    observeSaves(t, (config, index) => {
      if (index.scan.state !== 'scanning' || index.scan.phase !== 'enrich' ||
          !index.videos[targetId].paths.some((p) => p.rel === 'replace.mp4')) return;
      checkpoints.push(library.load(config));
      if (index.scan.done === 2) stopped = scanner.stop('cancelled');
    });

    assert.equal((await scanner.start()).state, 'cancelled');
    assert.equal(await stopped, true);
    assert.equal(checkpoints[0].scan.done, targetFirst ? 1 : 2);
    const cancelled = library.load(cfg);
    assert.equal(cancelled.scan.state, 'cancelled');
    for (const catalog of [...checkpoints, cancelled]) {
      assert.equal(catalog.fileIndex['replace.mp4'].id, targetId);
      assert.ok(catalog.videos[targetId].paths.some((p) => p.rel === 'replace.mp4'));
      assert.ok(!catalog.videos[copyId].paths.some((p) => p.rel === 'replace.mp4'));
      assert.ok(catalog.videos[copyId].paths.some((p) => p.rel === 'deleted-copy.mp4'));
    }
  });
}
