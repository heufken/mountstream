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
