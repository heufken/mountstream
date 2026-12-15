'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createStorage, lowSpace, DAY } = require('../lib/storage');
const { createCatalog } = require('../lib/catalog');
const { backupFailed, listBackups } = require('../lib/catalog-backups');

const ID = '0123456789abcdef';
const SECOND = 'abcde01234567890';
const old = 1700000000000;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    root, dataDir: path.join(root, 'data'), backupsDir: path.join(root, 'data', 'backups'),
    logsDir: path.join(root, 'data', 'logs'), thumbsDir: path.join(root, 'thumbs'), previewsDir: path.join(root, 'previews'),
  };
  for (const dir of Object.values(cfg)) fs.mkdirSync(dir, { recursive: true });
  const control = { now: old + 100 * DAY, revision: 1, busy: false, protected: new Set() };
  t.mock.method(Date, 'now', () => control.now);
  const hooks = {
    busy: () => control.busy, revision: () => control.revision,
    thumbnailGuard: () => control.protected && ((id) => control.protected.has(id)),
  };
  const put = (dir, name, when = old, data = 'abc') => {
    const file = path.join(cfg[dir], name);
    fs.writeFileSync(file, data);
    fs.utimesSync(file, new Date(when), new Date(when));
    return file;
  };
  const storage = createStorage(cfg, hooks);
  return { cfg, control, hooks, storage, put };
}

test('orphan age begins with confirmed absence, survives restart, and resets when a copy returns', async (t) => {
  const { cfg, hooks, control, put, storage } = fixture(t);
  const orphan = put('thumbsDir', ID + '.jpg');
  const back = put('thumbsDir', SECOND + '.jpg');
  assert.equal((await storage.automatic()).files, 0);
  const initial = control.now;
  control.now += 29 * DAY;
  control.protected.add(SECOND);
  const restarted = createStorage(cfg, hooks);
  assert.equal((await restarted.inspect()).lastCleanup, initial);
  assert.equal((await restarted.automatic()).files, 0);
  control.protected.clear();
  control.now += DAY;
  const view = await restarted.inspect();
  assert.deepEqual(view.eligible.thumbnails, { files: 1, bytes: 3 });
  assert.equal(view.bytes.thumbnails, 6);
  assert.equal(fs.existsSync(orphan), true);
  assert.deepEqual(await restarted.clean(view.token), { files: 1, bytes: 3, failed: 0 });
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(back), true);
  await assert.rejects(restarted.clean(view.token), { statusCode: 409 });
  control.now += 30 * DAY;
  await restarted.automatic();
  assert.equal(fs.existsSync(back), false);
});

test('short-lived catalog recovery between sweeps restarts the grace period even after a restart', async (t) => {
  const { cfg, control, hooks, storage, put } = fixture(t);
  const file = put('thumbsDir', ID + '.jpg');
  await storage.automatic();
  control.now += 29 * DAY;
  storage.protect((id) => id === ID);
  control.now += DAY;
  const restarted = createStorage(cfg, hooks);
  await restarted.automatic();
  assert.equal(fs.existsSync(file), true);
  control.now += 30 * DAY;
  await restarted.automatic();
  assert.equal(fs.existsSync(file), false);
});

test('recent rewrites, clock rollback, damaged history and an unavailable catalog cannot expire a thumbnail', async (t) => {
  const { cfg, put, control, storage } = fixture(t);
  const image = put('thumbsDir', ID + '.jpg');
  await storage.automatic();
  control.now -= 40 * DAY;
  await storage.automatic();
  control.now += 31 * DAY;
  fs.utimesSync(image, new Date(control.now), new Date(control.now));
  await storage.automatic();
  control.now += 31 * DAY;
  fs.writeFileSync(path.join(cfg.dataDir, 'housekeeping.json'), '{');
  await storage.automatic();
  control.now += 31 * DAY;
  control.protected = null;
  assert.equal((await storage.inspect()).paused, true);
  await storage.automatic();
  control.protected = new Set();
  assert.equal((await storage.inspect()).eligible.thumbnails.files, 0);
  assert.equal(fs.readFileSync(image, 'utf8'), 'abc');
});

test('only exact abandoned work files expire after 24 hours; unrelated files and journals survive', async (t) => {
  const { control, storage, put } = fixture(t);
  const time = control.now - DAY;
  const stale = [
    put('dataDir', 'library.' + 'a'.repeat(64) + '.staging.json.123.tmp', time),
    put('dataDir', 'state.json.123.tmp'), put('dataDir', 'library.json.123.tmp'),
    put('dataDir', 'rclone.' + 'b'.repeat(64) + '.pid.tmp'), put('dataDir', 'launch.key.tmp'),
    put('thumbsDir', ID + '.jpg.123.tmp.jpg'), put('previewsDir', ID + '.jpg.123.2.tmp.png'),
    put('previewsDir', SECOND + '.jpg.123.tmp.jpg'), put('root', 'config.json.' + randomUUID() + '.tmp'),
    put('backupsDir', `library-daily-${old}-${randomUUID()}.json.tmp`),
    put('backupsDir', `state-import-${old}-${randomUUID()}.json.123.tmp`),
  ];
  const keep = [
    put('dataDir', 'library.notes.json.123.tmp'), put('dataDir', 'library.staging.json'),
    put('dataDir', 'library.json.234.tmp', time + 1000), put('dataDir', 'state.json'),
    put('previewsDir', ID + '.jpg'), put('thumbsDir', 'family.jpg'), put('thumbsDir', ID + '.jpg'),
    put('logsDir', 'launcher.log'), put('backupsDir', 'state-2025-01-01.json'),
    put('backupsDir', 'state-import-0-fake.json.123.tmp'), put('root', 'config.json'), put('root', 'file.tmp'),
  ];
  const view = await storage.inspect();
  assert.deepEqual(view.bytes, { catalog: 3, curation: 3, previews: 3, thumbnails: 3, backups: 3, logs: 3, temporary: (stale.length + 1) * 3 });
  assert.deepEqual(view.eligible.temporary, { files: stale.length, bytes: stale.length * 3 });
  assert.deepEqual(await storage.automatic(), { files: stale.length, bytes: stale.length * 3, failed: 0 });
  for (const file of stale) assert.equal(fs.existsSync(file), false, file);
  for (const file of keep) assert.equal(fs.readFileSync(file, 'utf8'), 'abc', file);
});

test('cleanup ignores links, directories, and files beyond the managed roots', async (t) => {
  const { cfg, put, storage } = fixture(t);
  const target = put('root', 'outside');
  fs.linkSync(target, path.join(cfg.thumbsDir, ID + '.jpg.999.tmp.jpg'));
  fs.mkdirSync(path.join(cfg.dataDir, 'state.json.123.tmp'));
  const nested = put('backupsDir', SECOND + '.jpg.999.tmp.jpg');
  fs.rmdirSync(cfg.previewsDir);
  fs.symlinkSync(cfg.backupsDir, cfg.previewsDir, 'junction');
  assert.equal((await storage.automatic()).files, 0);
  assert.equal(fs.statSync(target).nlink, 2);
  assert.equal(fs.readFileSync(nested, 'utf8'), 'abc');
});

test('new files, changed catalogue revisions, or a scan starting during inventory invalidate cleanup confirmation', async (t) => {
  const { storage, control, put } = fixture(t);
  const work = put('dataDir', 'library.json.99.tmp');
  const view = await storage.inspect();
  const added = put('dataDir', 'state.json.44.tmp');
  await assert.rejects(storage.clean(view.token), { statusCode: 409 });
  fs.unlinkSync(added);
  control.revision++;
  await assert.rejects(storage.clean(view.token), { statusCode: 409 });
  const { token } = await storage.inspect();
  const pending = storage.clean(token);
  control.busy = true;
  await assert.rejects(pending, { statusCode: 409 });
  await assert.rejects(storage.automatic(), { statusCode: 409 });
  control.busy = false;
  const real = fs.unlinkSync;
  const locked = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === work) throw new Error('busy');
    return real(file);
  });
  assert.deepEqual(await storage.clean(token), { files: 0, bytes: 0, failed: 1 });
  locked.mock.restore();
  assert.equal(fs.readFileSync(work, 'utf8'), 'abc');
});

test('active, disabled, retained and pending-only images stay protected; corrupt inputs pause collection', async (t) => {
  const { cfg, hooks, control, put } = fixture(t);
  const ids = [ID, SECOND, '3333333333333333', '4444444444444444', '5555555555555555'];
  const sources = {}, videos = {};
  cfg.sources = [];
  for (const [index, id] of ids.entries()) {
    put('thumbsDir', id + '.jpg');
    if (index >= 3) continue;
    const sourceId = String(index).repeat(64);
    const rel = id + '.mp4';
    sources[sourceId] = { scannedAt: 1, retained: index === 2, fileIndex: { [rel]: { id, size: 3, mtimeMs: 1 } } };
    if (index !== 2) cfg.sources.push({ id: sourceId, enabled: index === 0 });
    videos[id] = { id, paths: [{ sourceId, rel }] };
  }
  const file = put('dataDir', 'library.json', old, JSON.stringify({ version: 2, sources, videos }));
  const stage = put('dataDir', 'library.' + cfg.sources[0].id + '.staging.json', old, JSON.stringify({
    version: 1, sourceId: cfg.sources[0].id, baseScannedAt: 1, root: 'test', scannedAt: 0, scan: { state: 'review' },
    fileIndex: { 'unpublished.mp4': { id: ids[3], size: 3, mtimeMs: 1 } }, videos: {},
  }));
  const catalog = createCatalog(cfg);
  const storage = createStorage(cfg, { ...hooks, thumbnailGuard: catalog.thumbnailGuard });
  await storage.automatic();
  control.now += 31 * DAY;
  assert.equal((await storage.automatic()).files, 1);
  for (const [i, id] of ids.entries()) assert.equal(fs.existsSync(path.join(cfg.thumbsDir, id + '.jpg')), i !== 4);
  fs.writeFileSync(stage, '{');
  assert.equal((await storage.inspect()).paused, true);
  fs.unlinkSync(stage);
  fs.writeFileSync(file, '{');
  assert.equal((await storage.inspect()).paused, true);
  assert.throws(() => catalog.discard('2'.repeat(64)), { statusCode: 409 });
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
});

test('discard snapshots first, preserves siblings, and refuses active or already discarded indexes', (t) => {
  const { cfg, put } = fixture(t);
  const row = { id: ID, size: 1, mtimeMs: 1 };
  cfg.sources = [{ id: 'a', enabled: true }];
  const file = put('dataDir', 'library.json', old, JSON.stringify({
    version: 2, sources: {
      a: { fileIndex: { 'one.mp4': row }, scannedAt: 1 },
      b: { fileIndex: { 'two.mp4': row }, scannedAt: 2, retained: true, retainedLabel: 'vault:' },
    }, videos: { [ID]: { id: ID, paths: [{ sourceId: 'a', rel: 'one.mp4' }, { sourceId: 'b', rel: 'two.mp4' }] } },
  }));
  const catalog = createCatalog(cfg);
  assert.deepEqual(catalog.retained(), [{ id: 'b', label: 'vault:', files: 1, videos: 1, scannedAt: 2 }]);
  const before = fs.readFileSync(file);
  const fail = t.mock.method(fs, 'copyFileSync', () => { throw new Error('disk full'); });
  assert.throws(() => catalog.discard('b'), /back up/);
  assert.equal(backupFailed(), true);
  assert.deepEqual(fs.readFileSync(file), before);
  fail.mock.restore();
  assert.throws(() => catalog.discard('a'), { statusCode: 409 });
  catalog.discard('b');
  assert.equal(backupFailed(), false);
  assert.throws(() => catalog.discard('b'), { statusCode: 409 });
  const snapshot = listBackups(cfg).find(({ reason }) => reason === 'remove');
  assert.deepEqual(fs.readFileSync(path.join(cfg.backupsDir, snapshot.name)), before);
  const restarted = createCatalog(cfg);
  assert.deepEqual(restarted.retained(), []);
  assert.deepEqual(restarted.getLibrary().videos[ID].paths, [{ sourceId: 'a', rel: 'one.mp4' }]);
});

test('free space warning uses available blocks and clears at one GiB', (t) => {
  let available = 262143;
  t.mock.method(fs, 'statfsSync', () => ({ bavail: available, bsize: 4096 }));
  assert.equal(lowSpace('.'), true);
  available++;
  assert.equal(lowSpace('.'), false);
});
