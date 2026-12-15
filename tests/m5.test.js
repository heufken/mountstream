// Archive · tests/m5.test.js · added in M5
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/state');
const search = require('../public/search');

const ID_A = '0123456789abcdef';
const ID_B = 'fedcba9876543210';
const ID_C = '0011223344556677';

function tempCfg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-m5-'));
  return {
    dir,
    cfg: { dataDir: dir, backupsDir: path.join(dir, 'backups') },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('fav, seen, tags and prefs persist across reload', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);

  store.init(tmp.cfg);
  store.patchItem(ID_A, { fav: true, seen: true, tags: [' X ', 'x', 'y'] });
  store.patch({ prefs: { density: 2 }, savedSearches: [{ name: 'Ts', q: 'ext:ts' }] });
  store.flush();

  store.init(tmp.cfg);
  const state = store.get();
  assert.deepEqual(state.items[ID_A], { fav: true, seen: true, tags: ['X', 'y'] });
  assert.deepEqual(state.savedSearches, [{ name: 'Ts', q: 'ext:ts' }]);
  assert.equal(state.prefs.density, 2);
});

test('settings save publishes only after a write and survives clearing curation', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  store.init(tmp.cfg);
  store.savePrefs({ hoverScrub: false, autoplayNext: false });
  store.patchItem(ID_A, { fav: true });

  const file = path.join(tmp.dir, 'state.json');
  const before = fs.readFileSync(file, 'utf8');
  const fail = t.mock.method(fs, 'renameSync', () => { throw new Error('disk is full'); });
  assert.throws(() => store.savePrefs({ hoverScrub: true }), /Could not save preferences/);
  fail.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(store.get().prefs.hoverScrub, false);
  assert.equal(store.get().items[ID_A].fav, true);
  assert.throws(() => store.savePrefs({ vlcPath: 'not a preference' }), /Unknown preference/);

  store.savePrefs({ hoverScrub: true });
  store.clearItems();
  store.flushSync();
  store.init(tmp.cfg);
  assert.deepEqual(store.get().prefs, { hoverScrub: true, autoplayNext: false });
  assert.deepEqual(store.get().items, {});
});

test('complete saved views survive import and reload beside legacy queries', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  store.init(tmp.cfg);
  const savedSearches = [
    { name: 'Old search', q: 'is:fav' },
    { name: 'Full view', viewHash: 'q=demo&sort=shuffle&view=grid&seed=41&dup=1&folder=Sub+folder' },
    { name: 'Default view', viewHash: '' },
    { name: 'List view', viewHash: 'view=list' },
  ];
  store.replace({
    items: {},
    savedSearches: [
      savedSearches[0],
      { ...savedSearches[1], q: 'stale query' },
      { ...savedSearches[2], q: 'stale query' },
      savedSearches[3],
    ],
  });
  assert.deepEqual(store.get().savedSearches, savedSearches);
  store.patch({ savedSearches });
  store.flushSync();
  store.init(tmp.cfg);
  assert.deepEqual(store.get().savedSearches, savedSearches);
  assert.throws(() => store.patch({ savedSearches: [{ ...savedSearches[1], viewHash: 42 }] }), /viewHash/);
  assert.throws(() => store.patch({ savedSearches: [{ ...savedSearches[1], viewHash: 'x'.repeat(32769) }] }), /viewHash/);
  assert.throws(() => store.patch({ savedSearches: [{ ...savedSearches[1], q: 42 }] }), /"q"/);
  assert.throws(() => store.patch({ savedSearches: [{ name: 'Missing view' }] }), /"q"/);
  assert.deepEqual(store.get().savedSearches, savedSearches);
});

test('saved source filters keep IDs separate from filename categories and reject source paths', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  store.init(tmp.cfg);
  const params = new URLSearchParams({ sort: 'location', source: 'Music', folder: 'Shows' });
  params.append('location', 'a'.repeat(64));
  params.append('location', 'b'.repeat(64));
  const savedSearches = [{ name: 'Shows', viewHash: params.toString() }];
  store.patch({ savedSearches });
  store.flushSync();
  store.init(tmp.cfg);
  assert.deepEqual(store.get().savedSearches, savedSearches);

  params.append('location', 'D:\\Private media');
  const invalid = [{ name: 'Shows', viewHash: params.toString() }];
  assert.throws(() => store.patch({ savedSearches: invalid }), /source IDs/);
  assert.throws(() => store.replace({ items: {}, savedSearches: invalid }), /source IDs/);
  assert.deepEqual(store.get().savedSearches, savedSearches);
});

test('library source and folder select one copy and count each video once per matching value', () => {
  const paths = [
    { sourceId: 'a', rel: 'original.mp4' },
    { sourceId: 'a', rel: 'Shared/first.mp4' },
    { sourceId: 'b', rel: 'Shared\\second.mp4' },
    { sourceId: 'b', rel: 'Shared\\third.mp4' },
    { sourceId: 'b', rel: 'Only B\\Nested\\last.mp4' },
  ];
  const selected = { location: new Set(), folder: new Set() };
  const counts = (key, copies = paths) => {
    const result = new Map();
    search.countPaths(result, copies, selected, key);
    return Object.fromEntries(result);
  };
  assert.equal(search.preferredPath(paths, selected), paths[0]);
  assert.deepEqual(counts('location'), { a: 1, b: 1 });
  assert.deepEqual(counts('folder'), { '(root)': 1, Shared: 1, 'Only B/Nested': 1 });

  selected.location.add('b');
  assert.equal(search.preferredPath(paths, selected), paths[2]);
  selected.folder.add('(root)');
  assert.equal(search.preferredPath(paths, selected), undefined);
  assert.deepEqual(counts('location'), { a: 1 });
  assert.deepEqual(counts('folder'), { Shared: 1, 'Only B/Nested': 1 });

  selected.folder.add('Only B/Nested');
  assert.equal(search.preferredPath(paths, selected), paths[4]);
  assert.deepEqual(counts('location'), { a: 1, b: 1 });
  selected.location.add('a');
  assert.equal(search.preferredPath(paths, selected), paths[0]);

  selected.folder.clear();
  const matches = paths.filter(search.copyFilter(search.parse('folder:shared SECOND'), true));
  assert.deepEqual(counts('location', matches), { b: 1 });
  assert.equal(search.preferredPath(matches, selected), paths[2]);
  selected.location.delete('b');
  assert.equal(search.preferredPath(matches, selected), undefined);
  assert.deepEqual(counts('folder', matches), {});
});

test('source labels distinguish same-named folders without truncating the useful end', () => {
  const labels = new Map([
    ['a', 'C:\\Media\\Eastern\\Films'], ['b', 'C:\\Media\\Western\\films'],
    ['c', 'D:\\Videos\\Home'], ['d', 'Vault:Videos/Home'], ['e', 'E:\\'],
    ['f', 'C:\\Family\\Videos'], ['g', 'D:\\Family\\Videos'],
  ]);
  assert.deepEqual([...search.locationNames(labels).values()], [
    'Eastern\\Films', 'Western\\films', 'Home', 'Vault:Videos/Home', 'E:\\',
    'C:\\Family\\Videos', 'D:\\Family\\Videos',
  ]);
});

test('removed sources and their orphaned folders cannot trap a restored view', () => {
  const selected = { location: new Set(['a', 'b']), folder: new Set(['Shared', 'Gone']) };
  const labels = new Map([['b', 'Archive'], ['c', 'Empty']]);
  const videos = [{ paths: [{ sourceId: 'b', rel: 'Shared/one.mp4' }] }];
  assert.equal(search.pruneLocations(selected, labels, videos), true);
  assert.deepEqual([...selected.location], ['b']);
  assert.deepEqual([...selected.folder], ['Shared']);

  selected.location.clear();
  assert.equal(search.pruneLocations(selected, labels, [], true), true);
  assert.deepEqual([...selected.folder], []);
  selected.location.add('c');
  assert.equal(search.pruneLocations(selected, labels, []), false);
  assert.deepEqual([...selected.location], ['c']);
});

test('100 large saved views fit the API body limit after migration', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  const apiBodyLimit = 4 * 1024 * 1024;
  const q = '界'.repeat(3639) + 'abcde';
  const viewHash = new URLSearchParams({ q, view: 'grid' }).toString();
  assert.equal(viewHash.length, 32768);
  const savedSearches = Array.from({ length: 100 }, (_, i) => ({ name: 'View ' + (i + 1), viewHash }));
  const legacy = {
    version: store.VERSION,
    items: {},
    savedSearches: savedSearches.map((entry) => ({ ...entry, q })),
    prefs: {},
  };
  const legacyExport = JSON.stringify(legacy);
  assert.ok(Buffer.byteLength(legacyExport) > apiBodyLimit);
  fs.writeFileSync(path.join(tmp.dir, 'state.json'), legacyExport);

  store.init(tmp.cfg);
  assert.deepEqual(store.get().savedSearches, savedSearches);
  const patchBody = JSON.stringify({ savedSearches: store.get().savedSearches });
  assert.ok(Buffer.byteLength(patchBody) <= apiBodyLimit);
  store.patch(JSON.parse(patchBody));
  const exported = JSON.stringify(store.get());
  assert.ok(Buffer.byteLength(exported) <= apiBodyLimit);
  store.patch({ savedSearches: [] });
  store.replace(JSON.parse(exported));
  store.flushSync();
  store.init(tmp.cfg);
  assert.deepEqual(store.get().savedSearches, savedSearches);
});

test('false patches clear fields and empty items disappear', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);

  store.init(tmp.cfg);
  store.patchItem(ID_A, { fav: true, tags: ['a'] });
  store.patchItem(ID_A, { fav: false, tags: [] });
  assert.equal(store.get().items[ID_A], undefined);

  store.patchItem(ID_B, { hidden: true });
  assert.equal(store.get().items[ID_B].hidden, true);
  store.removeItem(ID_B);
  assert.equal(store.get().items[ID_B], undefined);
});

test('state is keyed by content id, not path', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);

  store.init(tmp.cfg);
  store.patchItem(ID_A, { fav: true });
  // A move only changes library.json paths; the state key is unchanged.
  const before = JSON.parse(JSON.stringify(store.get().items[ID_A]));
  store.flush();
  store.init(tmp.cfg);
  assert.deepEqual(store.get().items[ID_A], before);
});

test('one backup per day, pruned to 14', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);

  fs.writeFileSync(path.join(tmp.dir, 'state.json'), JSON.stringify({ version: 1, items: {}, savedSearches: [], prefs: {} }));
  fs.mkdirSync(tmp.cfg.backupsDir, { recursive: true });
  for (let i = 1; i <= 20; i++) {
    fs.writeFileSync(path.join(tmp.cfg.backupsDir, 'state-2020-01-' + String(i).padStart(2, '0') + '.json'), '{}');
  }

  store.init(tmp.cfg);
  const daily = fs.readdirSync(tmp.cfg.backupsDir).filter((name) => /^state-\d{4}-\d{2}-\d{2}\.json$/.test(name));
  assert.equal(daily.length, 14);
  const today = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = today.getFullYear() + '-' + pad(today.getMonth() + 1) + '-' + pad(today.getDate());
  assert.ok(daily.includes('state-' + stamp + '.json'));
});

function snapshotName(kind, index) {
  return `state-${kind}-${1700000000000 + index}-12345678-1234-4123-8123-123456789abc.json`;
}

test('startup trims old imports and clears separately; housekeeping counts only removed regular files', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  const dir = tmp.cfg.backupsDir;
  fs.mkdirSync(dir);
  const write = (name) => fs.writeFileSync(path.join(dir, name), 'café');
  const unrelated = ['state-import-123.json', 'state-import-1700000000000-not-a-uuid.json',
    snapshotName('manual', 1), snapshotName('import', 1) + '.tmp', 'state-2025-02-31.json'];
  unrelated.forEach(write);
  const hardLink = path.join(dir, snapshotName('import', 20));
  fs.linkSync(path.join(dir, unrelated[0]), hardLink);
  const junction = path.join(dir, snapshotName('clear', 20));
  const outside = path.join(tmp.dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, junction, 'junction');
  const expected = [...unrelated, path.basename(hardLink), path.basename(junction)];
  for (const kind of ['import', 'clear']) {
    for (let i = 0; i < 8; i++) {
      write(snapshotName(kind, i));
      if (i >= 3) expected.push(snapshotName(kind, i));
    }
  }

  const file = path.join(tmp.dir, 'state.json');
  fs.writeFileSync(file, '{');
  store.init(tmp.cfg);
  assert.deepEqual(store.pruneBackups(), { files: 0, bytes: 0 });
  assert.ok(fs.existsSync(path.join(dir, snapshotName('import', 0))));
  fs.unlinkSync(file);
  store.init(tmp.cfg);
  assert.deepEqual(fs.readdirSync(dir).sort(), expected.sort());

  write(snapshotName('import', 0));
  write(snapshotName('clear', 0));
  assert.deepEqual(store.pruneBackups(), { files: 2, bytes: 2 * Buffer.byteLength('café') });
  assert.deepEqual(fs.readdirSync(dir).sort(), expected);
  assert.equal(fs.lstatSync(junction).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(hardLink).nlink, 2);
});

test('same-millisecond and rolled-back changes keep the current backup, even after a locked delete', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  store.init(tmp.cfg);
  const dir = tmp.cfg.backupsDir;
  let now = 1750000000000;
  t.mock.method(Date, 'now', () => now);
  for (let i = 1; i <= 6; i++) {
    store.patchItem(ID_A, { plays: i });
    store.replace({ items: { [ID_A]: { plays: i } } });
    store.clearItems();
  }
  const copies = (kind) => fs.readdirSync(dir).filter((name) => name.startsWith('state-' + kind + '-'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).items[ID_A].plays);
  for (const kind of ['import', 'clear']) {
    const saved = copies(kind);
    assert.equal(saved.length, 5);
    assert.ok(saved.includes(6));
  }

  now -= 1000;
  store.patchItem(ID_A, { plays: 7 });
  const locked = t.mock.method(fs, 'unlinkSync', () => { throw new Error('file locked'); });
  store.replace({ items: { [ID_A]: { plays: 7 } } });
  locked.mock.restore();
  assert.equal(store.backupFailed(), false);
  assert.equal(store.pruneBackups().files, 1);
  store.clearItems();
  for (const kind of ['import', 'clear']) {
    const saved = copies(kind);
    assert.equal(saved.length, 5);
    assert.ok(saved.includes(7));
  }
  store.flushSync();
});

test('a linked backup directory cannot receive snapshots or lose files to cleanup', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  const outside = path.join(tmp.dir, 'outside');
  fs.mkdirSync(outside);
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(outside, snapshotName('import', i)), '{}');
  const before = fs.readdirSync(outside).sort();
  fs.symlinkSync(outside, tmp.cfg.backupsDir, 'junction');
  fs.writeFileSync(path.join(tmp.dir, 'state.json'), '{"items":{}}');
  store.init(tmp.cfg);
  assert.equal(store.backupFailed(), true);
  assert.throws(() => store.replace({ items: {} }), /regular directory/);
  assert.deepEqual(store.pruneBackups(), { files: 0, bytes: 0 });
  assert.deepEqual(fs.readdirSync(outside).sort(), before);
});

test('daily and pre-change backup errors clear independently without evicting earlier snapshots on failure', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  const dir = tmp.cfg.backupsDir;
  fs.mkdirSync(dir);
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, snapshotName('import', i)), '{}');
  fs.writeFileSync(path.join(tmp.dir, 'state.json'), '{"items":{}}');
  const copy = t.mock.method(fs, 'copyFileSync', () => { throw new Error('disk full'); });
  store.init(tmp.cfg);
  assert.equal(store.backupFailed(), true);
  store.patchItem(ID_A, { fav: true });
  store.clearItems();
  assert.equal(store.backupFailed(), true);
  copy.mock.restore();
  store.flushSync();
  assert.equal(store.backupFailed(), false);

  const before = fs.readdirSync(dir).sort();
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); });
  assert.throws(() => store.replace({ items: {} }), /disk full/);
  rename.mock.restore();
  assert.equal(store.backupFailed(), true);
  store.backupDaily();
  assert.equal(store.backupFailed(), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  store.replace({ items: {} });
  assert.equal(store.backupFailed(), false);
  store.flushSync();
});

test('unreadable state stays read-only without replacing its source', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  const file = path.join(tmp.dir, 'state.json');
  const empty = { version: 1, items: {}, savedSearches: [], prefs: {} };
  for (const [source, error] of [
    [null, /Cannot load state\.json/], // Reading a directory fails with a non-ENOENT error.
    ['{', /invalid JSON/],
    ['{}', /"items"/],
    ['{"version":2,"items":{}}', /version/],
    ['{"items":{"0123456789abcdef":false}}', /item must be an object/],
    ['{"items":{},"savedSearches":[false]}', /saved search/],
    ['{"items":{},"prefs":[]}', /"prefs"/],
  ]) {
    if (source === null) fs.mkdirSync(file);
    else fs.writeFileSync(file, source);

    assert.deepEqual(store.init(tmp.cfg), empty);
    assert.match(store.status().lastError, error);
    assert.throws(() => store.patch({ prefs: { view: 'list' } }), { status: 503 });
    assert.throws(() => store.patchItem(ID_A, { fav: true }), { status: 503 });
    assert.throws(() => store.removeItem(ID_A), { status: 503 });
    assert.throws(() => store.clearItems(), { status: 503 });
    assert.throws(() => store.replace({ items: {} }), { status: 503 });
    assert.throws(() => store.scheduleSave(), { status: 503 });
    store.flushSync();
    assert.deepEqual(store.get(), empty);
    assert.equal(store.status().dirty, false);
    assert.match(store.status().lastError, error);
    assert.equal(fs.existsSync(tmp.cfg.backupsDir), false);
    if (source === null) {
      assert.equal(fs.statSync(file).isDirectory(), true);
      fs.rmdirSync(file);
    } else {
      assert.equal(fs.readFileSync(file, 'utf8'), source);
    }
  }

  fs.writeFileSync(file, JSON.stringify(empty));
  store.init(tmp.cfg);
  assert.equal(store.status().lastError, '');
  store.patchItem(ID_A, { fav: true });
  store.flushSync();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).items[ID_A], { fav: true });
});

test('each import backs up pending curation without changing the daily backup', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  const disk = { version: 1, items: { [ID_A]: { fav: true } }, savedSearches: [], prefs: {} };
  fs.writeFileSync(path.join(tmp.dir, 'state.json'), JSON.stringify(disk));
  store.init(tmp.cfg);
  const [daily] = fs.readdirSync(tmp.cfg.backupsDir);

  store.patchItem(ID_A, { seen: true });
  store.patch({ prefs: { density: 2 }, savedSearches: [{ name: 'Favs', q: 'is:fav' }] });
  const before = structuredClone(store.get());
  store.replace({ items: { [ID_B]: { seen: true } } });
  const between = structuredClone(store.get());
  store.replace({ items: { [ID_C]: { pos: 2, lastPlayed: 100, plays: 3 } } });
  store.flushSync();
  store.init(tmp.cfg);
  assert.deepEqual(store.get().items[ID_C], { pos: 2, lastPlayed: 100, plays: 3 });

  const readBackup = (name) => JSON.parse(fs.readFileSync(path.join(tmp.cfg.backupsDir, name), 'utf8'));
  const imports = fs.readdirSync(tmp.cfg.backupsDir).filter((name) => /^state-import-.*\.json$/.test(name));
  assert.equal(imports.length, 2);
  assert.deepEqual(new Set(imports.map(readBackup)), new Set([before, between]));
  assert.deepEqual(readBackup(daily), disk);
});

test('clear backs up pending records without dropping views or preferences', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  store.init(tmp.cfg);
  store.patch({
    items: { [ID_A]: { hidden: true, pos: 12 }, [ID_B]: { fav: true, tags: ['keep'] } },
    prefs: { blur: true },
    savedSearches: [{ name: 'Favs', q: 'is:fav' }],
  });
  const original = structuredClone(store.get());
  store.clearItems();
  store.flushSync();
  const result = store.init(tmp.cfg);
  assert.deepEqual(result, { ...original, items: {} });

  const backups = fs.readdirSync(tmp.cfg.backupsDir).filter((name) => name.startsWith('state-clear-'));
  assert.equal(backups.length, 1);
  const backup = JSON.parse(fs.readFileSync(path.join(tmp.cfg.backupsDir, backups[0]), 'utf8'));
  assert.deepEqual(backup, original);
  store.clearItems();
  assert.equal(fs.readdirSync(tmp.cfg.backupsDir).filter((name) => name.startsWith('state-clear-')).length, 1);
});

test('a failed backup prevents clearing curation', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  store.init(tmp.cfg);
  store.patchItem(ID_A, { seen: true, pos: 12 });
  t.mock.method(fs, 'renameSync', () => { throw new Error('backup rename failed'); });
  assert.throws(() => store.clearItems(), /Cannot back up state before clear/);
  assert.deepEqual(store.get().items, { [ID_A]: { seen: true, pos: 12 } });
});

test('an import backup failure leaves pending curation and its save intact', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  store.init(tmp.cfg);
  store.patchItem(ID_A, { fav: true });
  const before = structuredClone(store.get());
  const status = store.status();
  const rename = fs.renameSync;
  fs.renameSync = () => { throw new Error('backup rename failed'); };
  try {
    assert.throws(() => store.replace({ items: {} }), { status: 500, message: /backup rename failed/ });
  } finally {
    fs.renameSync = rename;
  }
  const file = path.join(tmp.dir, 'state.json');
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(tmp.cfg.backupsDir), []);
  assert.deepEqual(store.get(), before);
  assert.deepEqual(store.status(), status);
  store.flushSync();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), before);
});

test('import replaces state and rejects malformed input', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);

  store.init(tmp.cfg);
  store.patchItem(ID_A, { fav: true });
  store.flush();

  store.replace({
    items: { [ID_B]: { seen: true, tags: ['imported'] } },
    savedSearches: [{ name: 'Favs', q: 'is:fav' }],
    prefs: { view: 'list' },
  });
  store.flush();

  store.init(tmp.cfg);
  const state = store.get();
  assert.equal(state.items[ID_A], undefined);
  assert.deepEqual(state.items[ID_B], { seen: true, tags: ['imported'] });
  assert.deepEqual(state.savedSearches, [{ name: 'Favs', q: 'is:fav' }]);
  assert.equal(state.prefs.view, 'list');

  assert.throws(() => store.replace({ items: [] }), /items/);
  assert.throws(() => store.replace({ items: { [ID_A]: false } }), /item must be an object/);
  assert.throws(() => store.replace({ items: { [ID_A]: { tags: ['valid', 123] } } }), /tags/);
  assert.deepEqual(store.get().items, { [ID_B]: { seen: true, tags: ['imported'] } });
  assert.throws(() => store.patchItem('not-an-id', { fav: true }), /video id/);
  assert.throws(() => store.patch({ items: { [ID_A]: { fav: 'yes' } } }), /true or false/);

  // A bad bulk patch must not partially apply the good entries.
  store.patchItem(ID_A, { fav: true });
  assert.throws(() => store.patch({
    items: { [ID_A]: { seen: true }, [ID_C]: { fav: 'yes' } },
  }), /true or false/);
  assert.deepEqual(store.get().items[ID_A], { fav: true });
  assert.equal(store.get().items[ID_C], undefined);
});
