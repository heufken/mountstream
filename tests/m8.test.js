// Archive · tests/m8.test.js · added in M8
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/state');

const ID = '0123456789abcdef';

function tempCfg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-m8-'));
  return {
    cfg: { dataDir: dir, backupsDir: path.join(dir, 'backups') },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('state status reports a failed write, retries, and clears the error', (t) => {
  const tmp = tempCfg();
  t.after(tmp.cleanup);
  store.init(tmp.cfg);

  store.patchItem(ID, { fav: true });
  const original = fs.renameSync;
  fs.renameSync = () => { throw new Error('disk full'); };
  t.after(() => { fs.renameSync = original; });

  store.flushSync();
  const failed = store.status();
  assert.equal(failed.dirty, true);
  assert.match(failed.lastError, /disk full/);

  fs.renameSync = original;
  store.flushSync();
  const saved = store.status();
  assert.equal(saved.dirty, false);
  assert.equal(saved.lastError, '');
  assert.ok(saved.lastSavedAt > 0);
});
