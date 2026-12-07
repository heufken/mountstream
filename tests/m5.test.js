// Archive · tests/m5.test.js · added in M5
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/state');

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
