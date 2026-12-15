'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCatalog } = require('../lib/catalog');
const { listBackups, backupPath } = require('../lib/catalog-backups');
const library = require('../lib/library');
const scanner = require('../lib/scanner');
const { contentId } = require('../lib/util');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-catalog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = { id: 'a', sourceMode: 'local', sourceRoot: path.join(root, 'a'), enabled: true };
  const b = { id: 'b', sourceMode: 'rclone', sourceRoot: path.join(root, 'b'), remote: 'fixture:b', enabled: true };
  const cfg = {
    sources: [a, b], dataDir: path.join(root, 'data'), thumbsDir: path.join(root, 'thumbs'),
    extensions: ['mp4'], scanThreads: 2, scanRetryDelayMs: 0,
  };
  for (const dir of [a.sourceRoot, b.sourceRoot, cfg.dataDir, cfg.thumbsDir]) fs.mkdirSync(dir);
  const file = path.join(cfg.dataDir, 'library.json');
  return { a, b, cfg, file };
}

async function clip(cfg, source, rel, body) {
  const file = path.join(source.sourceRoot, rel);
  fs.writeFileSync(file, body);
  const { size, mtimeMs } = fs.statSync(file);
  const id = await contentId(file, size);
  fs.writeFileSync(path.join(cfg.thumbsDir, id + '.jpg'), 'thumbnail');
  return { id, size, mtimeMs: Math.round(mtimeMs), rel };
}

function indexClips(index, clips) {
  index.scannedAt = 1;
  for (const { id, size, mtimeMs, rel } of clips) {
    index.fileIndex[rel] = { id, size, mtimeMs };
    index.videos[id] ??= { id, size, durationSec: 21, hasThumb: true, paths: [] };
    index.videos[id].paths.push({ rel, ext: 'mp4', mtimeMs });
  }
  return index;
}

function seed(catalog, cfg, source, clips) {
  const persistence = catalog.forSource(source);
  persistence.save(cfg, indexClips(library.empty(source.sourceRoot), clips), 'publish');
}

function init(catalog, cfg, source, hooks = {}) {
  const handle = catalog.forSource(source);
  scanner.init({ ...cfg, ...source }, {}, { catalog: handle, ...hooks });
  return handle;
}

function locations(catalog, id) {
  return catalog.getLibrary().videos[id]?.paths.map(({ sourceId, rel }) => [sourceId, rel]);
}

test('invalid or unsupported published catalogs block migration and cleanup without changing files', (t) => {
  const { a, cfg, file } = fixture(t);
  const id = 'a'.repeat(16);
  const row = { id, size: 123, mtimeMs: 1 };
  const sources = { a: { scannedAt: 1, fileIndex: { 'clip.mp4': row } } };
  const orphan = path.join(cfg.dataDir, 'library.orphan.staging.json');
  fs.writeFileSync(orphan, JSON.stringify({ ...library.empty(a.sourceRoot), sourceId: 'orphan', baseScannedAt: 0 }));
  for (const text of [
    '{broken',
    JSON.stringify({ ...library.empty(a.sourceRoot), version: 3 }),
    JSON.stringify({ version: 2, sources: { a: { scannedAt: 1 } }, videos: {} }),
    JSON.stringify({ version: 2, sources, videos: {} }),
    JSON.stringify({ version: 2, sources, videos: { [id]: { id, paths: [{ sourceId: 'b', rel: 'clip.mp4' }] } } }),
    JSON.stringify({ version: 2, sources: {}, videos: {}, legacy: { sourceId: 'a', index: {} } }),
    JSON.stringify({ ...library.empty(a.sourceRoot), videos: { [id]: { id, paths: null } } }),
  ]) {
    fs.writeFileSync(file, text);
    assert.throws(() => createCatalog(cfg), /Cannot read library\.json/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.ok(fs.existsSync(orphan));
  }
});

test('orphan cleanup keeps unrelated files, unsupported stages and mislabeled backups', (t) => {
  const { a, cfg } = fixture(t);
  const stage = { ...library.empty(a.sourceRoot), sourceId: a.id, baseScannedAt: 0 };
  const other = 'f'.repeat(64);
  const files = {
    'library.notes.staging.json': 'not a scan',
    'library.backup.staging.json': JSON.stringify(stage),
    ['library.' + other + '.staging.json']: JSON.stringify({ ...stage, version: 9, sourceId: other }),
  };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg.dataDir, name), text);
  createCatalog(cfg);
  for (const [name, text] of Object.entries(files)) assert.equal(fs.readFileSync(path.join(cfg.dataDir, name), 'utf8'), text);
});

test('an interrupted first v1 scan resumes privately without a published file', async (t) => {
  const { a, cfg, file } = fixture(t);
  const input = { ...cfg, ...a };
  const media = await clip(cfg, a, 'new.mp4', 'first scan');
  const stage = library.load(input);
  stage.fileIndex[media.rel] = { id: media.id, size: media.size, mtimeMs: media.mtimeMs };
  stage.scan = { state: 'interrupted', phase: 'identify', updatedAt: 2 };
  library.save(input, stage, 'stage');

  const catalog = createCatalog(cfg);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(catalog.getLibrary().videos, {});
  assert.equal(catalog.forSource(a).load(input, true).fileIndex[media.rel].id, media.id);
  t.mock.method(cp, 'spawn', () => { throw new Error('Invalid data found'); });
  const handle = init(catalog, cfg, a);
  const result = await scanner.start();
  assert.equal(result.ok, true);
  assert.equal(result.cached, 1);
  assert.equal(handle.addedFiles, 1);
  assert.deepEqual(locations(catalog, media.id), [['a', media.rel]]);
  assert.equal(createCatalog(cfg).forSource(a).load(input, true), null);
});

test('a completed v1 catalog wins over a stale stage; old per-source checkpoints cannot roll it back', async (t) => {
  const { a, cfg } = fixture(t);
  const input = { ...cfg, ...a };
  const media = await clip(cfg, a, 'clip.mp4', 'newer content');
  const stage = library.load(input);
  stage.scan = { state: 'cancelled', phase: 'identify', updatedAt: 10 };
  library.save(input, stage, 'stage');
  const published = indexClips(library.load(input), [media]);
  published.scannedAt = 20;
  library.save(input, published);

  const catalog = createCatalog(cfg);
  const handle = catalog.forSource(a);
  assert.equal(handle.load(input, true), null);
  handle.save(input, stage, 'stage');
  const checkpoint = path.join(cfg.dataDir, 'library.a.staging.json');
  const stale = fs.readFileSync(checkpoint);
  handle.save(input, published, 'publish');
  fs.writeFileSync(checkpoint, stale);
  const restarted = createCatalog(cfg);
  assert.equal(restarted.forSource(a).load(input, true), null);
  assert.deepEqual(locations(restarted, media.id), [['a', media.rel]]);
});

test('new file count compares copies and replacements against the last successful scan of this source', async (t) => {
  const { a, b, cfg, file } = fixture(t);
  const catalog = createCatalog(cfg);
  const shared = await clip(cfg, b, 'duplicate.mp4', 'copied content');
  seed(catalog, cfg, b, [shared]);
  const same = await clip(cfg, a, 'same.mp4', 'kept content');
  const old = await clip(cfg, a, 'changed.mp4', 'old');
  const removed = await clip(cfg, a, 'deleted.mp4', 'gone');
  seed(catalog, cfg, a, [same, old, removed]);
  await clip(cfg, a, 'duplicate.mp4', 'copied content');
  await clip(cfg, a, 'changed.mp4', 'kept content');
  fs.unlinkSync(path.join(a.sourceRoot, 'deleted.mp4'));
  fs.utimesSync(path.join(a.sourceRoot, 'same.mp4'), 1, 1);
  const handle = init(catalog, cfg, a);
  assert.equal((await scanner.start()).ok, true);
  assert.equal(handle.addedFiles, 2);
  assert.equal((await scanner.start()).ok, true);
  assert.equal(handle.addedFiles, 0);

  await clip(cfg, a, 'new.mp4', 'copied content');
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw new Error('catalog rename refused');
    return rename(from, to);
  });
  assert.match((await scanner.start()).error, /catalog rename refused/);
  assert.equal(handle.addedFiles, 0);
  fail.mock.restore();
  const resumed = init(createCatalog(cfg), cfg, a);
  assert.equal((await scanner.start()).ok, true);
  assert.equal(resumed.addedFiles, 1);
});

test('a failed probe on a copy keeps known metadata and its original date after pruning the first source', async (t) => {
  const { a, b, cfg } = fixture(t);
  const catalog = createCatalog(cfg);
  const first = await clip(cfg, a, 'one.mp4', 'same bytes');
  const copy = await clip(cfg, b, 'two.mp4', 'same bytes');
  const good = indexClips(library.empty(a.sourceRoot), [first]);
  Object.assign(good.videos[first.id], { addedAt: 5, width: 640 });
  catalog.forSource(a).save(cfg, good, 'publish');
  const failed = indexClips(library.empty(b.sourceRoot), [copy]);
  Object.assign(failed.videos[copy.id], { addedAt: 9, durationSec: null, metaFailures: 1, hasThumb: false });
  catalog.forSource(b).save(cfg, failed, 'publish');

  const remaining = createCatalog({ ...cfg, sources: [b] });
  const video = remaining.getLibrary().videos[first.id];
  assert.equal(video.durationSec, 21);
  assert.equal(video.width, 640);
  assert.equal(video.hasThumb, false);
  assert.equal(video.addedAt, 5);
  assert.deepEqual(locations(remaining, first.id), [['b', copy.rel]]);
});

function numbered(count, offset = 0) {
  return Array.from({ length: count }, (_, i) => ({
    id: (i + offset).toString(16).padStart(16, '0'), rel: `${i + offset}.mp4`, size: 10, mtimeMs: 1,
  }));
}

test('folder publication preserves other copies, full scan dates and the pre-replacement backup', (t) => {
  const { cfg, a, b, file } = fixture(t);
  const catalog = createCatalog(cfg);
  const [old, shared] = numbered(2);
  const rel = 'Shows\\One\\episode.mp4';
  seed(catalog, cfg, a, [
    { ...old, rel }, { ...old, rel: 'Shows\\One more\\copy.mp4' }, shared,
  ]);
  seed(catalog, cfg, b, [{ ...shared, rel }]);
  const before = fs.readFileSync(file);
  const scoped = catalog.forSource(a, undefined, 'Shows/One');
  const next = indexClips(library.empty(a.sourceRoot), [
    { ...shared, rel }, { ...old, rel: 'Shows\\One\\Extras\\new.mp4' },
  ]);
  next.scannedAt = 999;
  scoped.save(cfg, next, 'publish');
  assert.equal(scoped.addedFiles, 2);
  const reopened = createCatalog(cfg);
  assert.deepEqual(locations(reopened, shared.id), [[a.id, shared.rel], [a.id, rel], [b.id, rel]]);
  assert.deepEqual(new Set(locations(reopened, old.id).map(([, name]) => name)),
    new Set(['Shows\\One more\\copy.mp4', 'Shows\\One\\Extras\\new.mp4']));
  const after = JSON.parse(fs.readFileSync(file)).sources.a;
  assert.deepEqual({ ...after, fileIndex: null }, { ...JSON.parse(before).sources.a, fileIndex: null });
  const backup = listBackups(cfg).find(({ reason }) => reason === 'prune');
  assert.deepEqual(fs.readFileSync(backupPath(cfg, backup.name)), before);
});

test('large folder replacements require review against the entire source, even after restart', (t) => {
  const { cfg, a, file } = fixture(t);
  const catalog = createCatalog(cfg);
  const batch = numbered(10).map((item) => ({ ...item, rel: 'Batch\\' + item.rel }));
  const [outside] = numbered(1, 50);
  seed(catalog, cfg, a, [...batch, outside]);
  const before = fs.readFileSync(file);
  const next = indexClips(library.empty(a.sourceRoot), batch.map((item) => ({ ...item, id: outside.id })));
  const review = catalog.forSource(a, undefined, 'Batch').save(cfg, next, 'publish');
  assert.equal(review.missing, 10);
  assert.equal(review.found, 11);
  const reopened = createCatalog(cfg);
  assert.equal(reopened.recovery(a).review.signature, review.signature);
  assert.throws(() => reopened.forSource(a, undefined, 'Batch'), { statusCode: 409 });
  assert.deepEqual(fs.readFileSync(file), before);
});

test('the slow initial scan still counts after a quick cached scan and restart', (t) => {
  const { a, cfg } = fixture(t);
  const clips = numbered(2);
  const catalog = createCatalog(cfg);
  const first = indexClips(library.empty(a.sourceRoot), clips);
  first.scan = { startedAt: 2, finishedAt: 300002 };
  catalog.forSource(a).save(cfg, first, 'publish');
  seed(catalog, cfg, a, clips);
  assert.equal(createCatalog(cfg).impact(a.id).durationMs, 300000);
});

test('empty and large losses wait for review, normal edits still publish with a pre-change backup', (t) => {
  for (const [total, missing, held] of [[1, 1, true], [10, 9, false], [20, 10, true],
    [21, 10, false], [1200, 499, false], [1200, 500, true]]) {
    const { cfg, a, file } = fixture(t);
    const catalog = createCatalog(cfg);
    const clips = numbered(total);
    seed(catalog, cfg, a, clips);
    const before = fs.readFileSync(file);
    const index = indexClips(library.empty(a.sourceRoot), clips.slice(missing));
    const review = catalog.forSource(a).save(cfg, index, 'publish');
    assert.equal(!!review, held, `${missing}/${total}`);
    if (held) {
      assert.equal(review.missing, missing);
      assert.equal(review.found, total - missing);
      assert.deepEqual(fs.readFileSync(file), before);
      assert.equal(catalog.impact(a.id).files, total);
      assert.ok(!listBackups(cfg).some((item) => item.reason === 'prune'));
      catalog.forSource(a, review.signature).save(cfg, index, 'publish');
    }
    const backup = listBackups(cfg).find((item) => item.reason === 'prune');
    assert.deepEqual(fs.readFileSync(backupPath(cfg, backup.name)), before);
    assert.equal(catalog.impact(a.id).files, total - missing);
  }
});

test('review cannot authorize a different set of missing files, even at the same count', (t) => {
  const { a, cfg, file } = fixture(t);
  const catalog = createCatalog(cfg);
  const clips = numbered(20);
  seed(catalog, cfg, a, clips);
  const before = fs.readFileSync(file);
  const first = indexClips(library.empty(a.sourceRoot), clips.slice(10));
  const other = indexClips(library.empty(a.sourceRoot), clips.slice(0, 10));
  const review = catalog.forSource(a).save(cfg, first, 'publish');
  const changed = catalog.forSource(a, review.signature).save(cfg, other, 'publish');
  assert.notEqual(changed.signature, review.signature);
  assert.deepEqual(fs.readFileSync(file), before);
  const restarted = createCatalog(cfg);
  assert.equal(restarted.impact(a.id).videos, 20);
  assert.equal(restarted.forSource(a).save(cfg, first, 'publish').missing, 10);
});

test('retained indexes stay out of views and survive restart until the identical target returns', (t) => {
  const { a, b, cfg, file } = fixture(t);
  const catalog = createCatalog(cfg);
  const [one, shared] = numbered(2);
  seed(catalog, cfg, a, [one, shared]);
  seed(catalog, cfg, b, [shared]);
  const onlyB = { ...cfg, sources: [b] };
  createCatalog(onlyB, a.id);
  const hidden = createCatalog(onlyB);
  assert.equal(hidden.getLibrary().videos[one.id], undefined);
  assert.deepEqual(locations(hidden, shared.id), [[b.id, shared.rel]]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sources.a.retained, true);
  const repointed = createCatalog({ ...cfg, sources: [b, { ...a, id: 'other' }] });
  assert.equal(repointed.scannedAt('other'), 0);
  const back = createCatalog(cfg);
  assert.equal(back.needsRefresh(a.id), true);
  assert.equal(back.forSource(a).load(cfg, false).fileIndex[one.rel].id, one.id);
  assert.equal(createCatalog(cfg).needsRefresh(a.id), true);
  seed(back, cfg, a, [one, shared]);
  assert.equal(back.needsRefresh(a.id), false);
  createCatalog(onlyB);
  assert.equal(createCatalog(cfg).scannedAt(a.id), 0);
});

test('restore merges only matching partitions and invalidates checkpoints without losing newer sources', (t) => {
  const { a, b, cfg, file } = fixture(t);
  const catalog = createCatalog(cfg);
  const [one, shared, other] = numbered(3);
  seed(catalog, cfg, a, [one, shared]);
  seed(catalog, cfg, a, [shared]);
  const old = listBackups(cfg).find((item) => item.reason === 'prune');
  seed(catalog, cfg, b, [other, shared]);
  catalog.forSource(a).save(cfg, library.empty(a.sourceRoot), 'stage');
  const before = fs.readFileSync(file);
  assert.deepEqual([...catalog.restore(old.name)], [a.id]);
  assert.equal(catalog.forSource(a).load(cfg, true), null);
  assert.deepEqual(locations(catalog, shared.id), [[a.id, shared.rel], [b.id, shared.rel]]);
  assert.deepEqual(locations(catalog, other.id), [[b.id, other.rel]]);
  assert.deepEqual(locations(catalog, one.id), [[a.id, one.rel]]);
  const undo = listBackups(cfg).find((item) => item.reason === 'restore');
  assert.deepEqual(fs.readFileSync(backupPath(cfg, undo.name)), before);
  catalog.restore(undo.name);
  assert.equal(catalog.getLibrary().videos[one.id], undefined);
  const removed = createCatalog({ ...cfg, sources: [b] });
  assert.throws(() => removed.restore(old.name), /No sources match/);
  fs.writeFileSync(backupPath(cfg, old.name), '{');
  const good = fs.readFileSync(file);
  assert.throws(() => removed.restore(old.name), /invalid/i);
  assert.deepEqual(fs.readFileSync(file), good);
});

test('backup failure blocks pruning, removal, and restore, leaving disk and active views intact', (t) => {
  const { a, b, cfg, file } = fixture(t);
  const catalog = createCatalog(cfg);
  const clips = numbered(3);
  clips[0].rel = 'Batch\\one.mp4';
  seed(catalog, cfg, a, clips);
  const before = fs.readFileSync(file);
  const daily = listBackups(cfg)[0];
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.dirname(to) === path.dirname(backupPath(cfg, daily.name))) throw new Error('disk full');
    return original(from, to);
  });
  const scoped = catalog.forSource(a, undefined, 'Batch');
  const replacement = indexClips(library.empty(a.sourceRoot), [{ ...clips[0], id: clips[1].id }]);
  assert.throws(() => scoped.save(cfg, replacement, 'publish'), /back up/);
  assert.throws(() => seed(catalog, cfg, a, clips.slice(1)), /back up/);
  assert.throws(() => createCatalog({ ...cfg, sources: [b] }), /back up/);
  assert.throws(() => catalog.restore(daily.name), /back up/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(catalog.impact(a.id).videos, 3);
});

test('merges content across sources without sharing relative path indexes or pruning siblings', async (t) => {
  const { a, b, cfg, file } = fixture(t);
  const catalog = createCatalog(cfg);
  const shared = await clip(cfg, a, 'same.mp4', 'copied media');
  const onlyA = await clip(cfg, a, 'solo.mp4', 'media only in A');
  await clip(cfg, b, 'alternate.mp4', 'copied media');
  const onlyB = await clip(cfg, b, 'same.mp4', 'media only in B');
  seed(catalog, cfg, a, [shared, onlyA]);
  t.mock.method(cp, 'spawn', () => { throw new Error('Invalid data found'); });

  init(catalog, cfg, b, { refresh: async () => {} });
  const result = await scanner.start({ refresh: true });
  assert.equal(result.ok, true);
  assert.equal(result.probed, 1);
  assert.equal(catalog.getLibrary().videos[shared.id].durationSec, 21);
  assert.deepEqual(locations(catalog, shared.id), [['a', 'same.mp4'], ['b', 'alternate.mp4']]);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.sources.a.fileIndex['same.mp4'].id, shared.id);
  assert.equal(saved.sources.b.fileIndex['same.mp4'].id, onlyB.id);
  assert.equal(saved.version, 2);

  const before = catalog.getLibrary();
  fs.unlinkSync(path.join(a.sourceRoot, 'same.mp4'));
  fs.unlinkSync(path.join(a.sourceRoot, 'solo.mp4'));
  init(catalog, cfg, a, { refresh: async () => { throw new Error('must not refresh local'); } });
  const { review } = await scanner.start({ refresh: true });
  assert.equal(review.missing, 2);
  assert.deepEqual(locations(catalog, onlyA.id), [['a', 'solo.mp4']]);
  scanner.init({ ...cfg, ...a }, {}, { catalog: catalog.forSource(a, review.signature) });
  assert.equal((await scanner.start({ refresh: true })).ok, true);
  assert.deepEqual(locations(catalog, shared.id), [['b', 'alternate.mp4']]);
  assert.equal(catalog.getLibrary().videos[shared.id].name, 'alternate');
  assert.equal(catalog.getLibrary().videos[onlyA.id], undefined);
  assert.deepEqual(locations(catalog, onlyB.id), [['b', 'same.mp4']]);
  assert.equal(before.videos[shared.id].paths.length, 2);
});

test('promotion and disable only change the view; removal drops the saved partition', async (t) => {
  const { a, b, cfg, file } = fixture(t);
  const catalog = createCatalog(cfg);
  const first = await clip(cfg, a, 'alpha.mp4', 'copied media');
  const second = await clip(cfg, b, 'beta.mp4', 'copied media');
  seed(catalog, cfg, a, [first]);
  seed(catalog, cfg, b, [second]);
  const original = fs.readFileSync(file);

  const promoted = createCatalog({ ...cfg, sources: [b, a] });
  assert.equal(promoted.getLibrary().videos[first.id].name, 'beta');
  assert.deepEqual(locations(promoted, first.id), [['b', 'beta.mp4'], ['a', 'alpha.mp4']]);
  const disabled = createCatalog({ ...cfg, sources: [a, { ...b, enabled: false }] });
  assert.deepEqual(locations(disabled, first.id), [['a', 'alpha.mp4']]);
  assert.ok(disabled.scannedAt(b.id));
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(locations(createCatalog(cfg), first.id), [['a', 'alpha.mp4'], ['b', 'beta.mp4']]);
  const staged = { id: 'new', sourceRoot: b.sourceRoot, sourceMode: 'rclone', remote: 'fixture:new', enabled: true };
  const extraCfg = { ...cfg, sources: [a, b, staged] };
  createCatalog(extraCfg).forSource(staged).save(extraCfg, indexClips(library.empty(staged.sourceRoot), [second]), 'stage');
  assert.ok(createCatalog(extraCfg).forSource(staged).load(extraCfg, true));

  createCatalog({ ...cfg, sources: [a] });
  const readded = createCatalog(extraCfg);
  assert.equal(readded.scannedAt(b.id), 0);
  assert.deepEqual(locations(readded, first.id), [['a', 'alpha.mp4']]);
  assert.equal(readded.forSource(staged).load(extraCfg, true), null);
});

test('offline refresh, cancellation and failed publication never replace the completed catalog', async (t) => {
  const { a, b, cfg, file } = fixture(t);
  let catalog = createCatalog(cfg);
  const had = await clip(cfg, b, 'old.mp4', 'media retained in checkpoint');
  const other = await clip(cfg, a, 'old.mp4', 'another source');
  seed(catalog, cfg, a, [other]);
  seed(catalog, cfg, b, [had]);
  const original = fs.readFileSync(file);
  fs.renameSync(path.join(b.sourceRoot, 'old.mp4'), path.join(b.sourceRoot, 'moved.mp4'));

  const phases = [];
  init(catalog, cfg, b, {
    refresh: async () => { throw new Error('mount unavailable'); },
    onProgress: ({ phase }) => phases.push(phase),
  });
  assert.match((await scanner.start({ refresh: true })).error, /Directory refresh failed.+mount unavailable/);
  assert.ok(!phases.includes('enumerate'));
  assert.deepEqual(fs.readFileSync(file), original);

  let stopping;
  init(catalog, cfg, b, {
    onProgress: ({ state, phase }) => {
      if (state === 'scanning' && phase === 'enrich') stopping = scanner.stop('cancelled');
    },
  });
  assert.equal((await scanner.start()).state, 'cancelled');
  assert.equal(await stopping, true);
  assert.deepEqual(fs.readFileSync(file), original);

  catalog = createCatalog(cfg);
  const rename = fs.renameSync;
  let reject = true;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (reject && to === file) throw new Error('catalog rename refused');
    return rename(from, to);
  });
  init(catalog, cfg, b);
  const failed = await scanner.start();
  assert.match(failed.error, /catalog rename refused/);
  assert.equal(failed.cached, 1);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(locations(catalog, had.id), [['b', 'old.mp4']]);

  reject = false;
  catalog = createCatalog(cfg);
  init(catalog, cfg, b);
  assert.equal((await scanner.start()).ok, true);
  assert.deepEqual(locations(catalog, had.id), [['b', 'moved.mp4']]);
  assert.deepEqual(locations(catalog, other.id), [['a', 'old.mp4']]);
});

test('keyed v1 migration trusts only full identity and needs no media access', async (t) => {
  const { a, b, cfg, file } = fixture(t);
  const input = { ...cfg, ...b };
  const clipB = await clip(cfg, b, 'remote.mp4', 'saved catalog fixture');
  library.save(input, indexClips(library.load(input), [clipB]));
  fs.rmSync(b.sourceRoot, { recursive: true });

  const switched = createCatalog({ ...cfg, sources: [a, { ...b, id: 'new', remote: 'fixture:new' }] });
  assert.equal(switched.upgradeSource, null);
  assert.deepEqual(switched.getLibrary().videos, {});
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1);

  const migrated = createCatalog(cfg);
  assert.equal(migrated.scannedAt(b.id), 1);
  const saved = listBackups(cfg).find((item) => item.reason === 'upgrade');
  assert.equal(JSON.parse(fs.readFileSync(backupPath(cfg, saved.name))).version, 1);
  assert.deepEqual([...migrated.restore(saved.name)], [b.id]);
  assert.deepEqual(locations(migrated, clipB.id), [['b', 'remote.mp4']]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
});

test('a disabled root and a stale choice cannot bypass upgrade for the active source', async (t) => {
  const { a, b, cfg } = fixture(t);
  const inactive = { ...a, id: 'disabled', enabled: false };
  const next = { ...cfg, sources: [inactive, a, b] };
  const media = await clip(cfg, a, 'legacy.mp4', 'old data');
  const stale = { ...library.empty(a.sourceRoot), legacyDecision: 'reuse' };
  createCatalog(cfg).forSource(a).save(cfg, stale, 'stage');
  library.save(cfg, indexClips(library.empty(a.sourceRoot), [media]));

  const catalog = createCatalog(next);
  assert.equal(catalog.upgradeSource, a);
  const handle = catalog.forSource(a);
  assert.equal(handle.load(cfg, true), null);
  assert.throws(() => handle.save(cfg, stale, 'publish'), /Choose whether/);
  seed(catalog, cfg, b, []);
  const restarted = createCatalog({ ...cfg, sources: [b, a] });
  assert.equal(restarted.upgradeSource, a);
  init(restarted, cfg, a);
  await assert.rejects(scanner.start(), { code: 'CATALOG_UPGRADE_PENDING' });
});

test('an unkeyed legacy catalog stays private until its source explicitly adopts it', async (t) => {
  const { a, b, cfg, file } = fixture(t);
  const clipA = await clip(cfg, a, 'legacy.mp4', 'saved catalog fixture');
  const clipB = await clip(cfg, b, 'remote.mp4', 'different fixture');
  library.save(cfg, indexClips(library.empty(a.sourceRoot), [clipA]));
  const original = fs.readFileSync(file);
  let catalog = createCatalog(cfg);
  assert.deepEqual(catalog.upgradeSource, a);
  assert.deepEqual(catalog.getLibrary().videos, {});
  init(catalog, cfg, a);
  await assert.rejects(scanner.start(), { code: 'CATALOG_UPGRADE_PENDING' });
  assert.deepEqual(fs.readFileSync(file), original);

  seed(catalog, cfg, b, [clipB]);
  catalog = createCatalog(cfg);
  assert.deepEqual(catalog.upgradeSource, a);
  const handle = init(catalog, cfg, a);
  const result = await scanner.start({ legacyDecision: 'reuse' });
  assert.equal(handle.addedFiles, 0);
  assert.equal(result.ok, true);
  assert.equal(result.cached, 1);
  assert.equal(result.probed, 0);
  assert.equal(catalog.upgradeSource, null);
  assert.deepEqual(locations(catalog, clipA.id), [['a', 'legacy.mp4']]);
  assert.deepEqual(locations(catalog, clipB.id), [['b', 'remote.mp4']]);
});
