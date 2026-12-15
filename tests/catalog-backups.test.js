'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { backupCatalog, listBackups, backupPath } = require('../lib/catalog-backups');
const log = require('../lib/log');

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-backups-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'library.json');
  fs.writeFileSync(file, '{"title":"café"}\n');
  const clock = { now: new Date(2025, 0, 1, 12).getTime() };
  t.mock.method(Date, 'now', () => clock.now);
  return { cfg: { dataDir }, file, dir: path.join(dataDir, 'backups'), clock };
}

test('daily snapshots keep the first copy until local midnight and report byte sizes', (t) => {
  const { cfg, file, clock } = fixture(t);
  cfg.backupsDir = path.join(cfg.dataDir, 'custom');
  assert.deepEqual(listBackups(cfg), []);
  const original = fs.readFileSync(file);
  const createdAt = clock.now;
  const name = backupCatalog(cfg, 'daily');
  fs.writeFileSync(file, '{}');
  clock.now = new Date(2025, 0, 1, 23, 59, 59, 999).getTime();
  backupCatalog(cfg, 'daily');
  clock.now++;
  const next = backupCatalog(cfg, 'daily');
  assert.deepEqual(listBackups(cfg), [
    { name: next, createdAt: clock.now, reason: 'daily', size: 2 },
    { name, createdAt, reason: 'daily', size: original.length },
  ]);
  assert.equal(backupPath(cfg, name), path.join(cfg.backupsDir, name));
  assert.deepEqual(fs.readFileSync(backupPath(cfg, name)), original);
  assert.equal(fs.readFileSync(backupPath(cfg, next), 'utf8'), '{}');
});

test('retention keeps seven days and five changes across reasons, ignoring unrelated files', (t) => {
  const { cfg, dir, clock } = fixture(t);
  fs.mkdirSync(dir);
  const unrelated = ['state-2020-01-01.json', 'state-import-123.json', 'library.json',
    'library-daily-123.json', 'library-prune-1700000000000-not-a-uuid.json'];
  for (const name of unrelated) fs.writeFileSync(path.join(dir, name), 'private');
  const expected = [];
  const reasons = ['upgrade', 'prune', 'restore', 'remove'];
  for (let day = 1; day <= 9; day++) {
    clock.now = new Date(2025, 0, day, 12).getTime();
    const daily = backupCatalog(cfg, 'daily');
    if (day > 2) expected.unshift(daily);
    clock.now++;
    const change = backupCatalog(cfg, reasons[day % reasons.length]);
    if (day > 4) expected.unshift(change);
  }
  assert.deepEqual(listBackups(cfg).map((b) => b.name), expected);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...unrelated, ...expected].sort());
  for (const name of unrelated) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'private');
});

test('same-millisecond changes are distinct and clock rollback never prunes the new copy', (t) => {
  const { cfg, clock, file } = fixture(t);
  for (let i = 0; i < 5; i++) backupCatalog(cfg, 'remove');
  assert.equal(listBackups(cfg).length, 5);
  clock.now -= 1000;
  fs.writeFileSync(file, '{"latest":true}');
  const newest = backupCatalog(cfg, 'restore');
  assert.equal(listBackups(cfg).length, 5);
  assert.equal(fs.readFileSync(backupPath(cfg, newest), 'utf8'), '{"latest":true}');
});

test('backup resolution rejects traversal, non-catalog files, missing files and links', (t) => {
  const { cfg, file, dir } = fixture(t);
  const name = backupCatalog(cfg, 'prune');
  const snapshot = backupPath(cfg, name);
  for (const invalid of [null, [name], '../' + name, '..\\' + name, snapshot, name + ':stream',
    name + '.tmp', 'launch.key', 'state-2025-01-01.json', 'library.json']) {
    assert.throws(() => backupPath(cfg, invalid), /Invalid catalog backup/);
  }
  assert.throws(() => backupCatalog(cfg, '../remove'), /Invalid catalog backup/);
  fs.unlinkSync(snapshot);
  assert.throws(() => backupPath(cfg, name), /not found/);
  fs.linkSync(file, snapshot);
  assert.throws(() => backupPath(cfg, name), /not found/);
  assert.deepEqual(listBackups(cfg), []);
  fs.unlinkSync(snapshot);
  fs.mkdirSync(snapshot);
  assert.throws(() => backupPath(cfg, name), /not found/);
  fs.rmdirSync(snapshot);
  const other = path.join(cfg.dataDir, 'other');
  fs.mkdirSync(other);
  // A junction needs no elevated symlink privilege on Windows.
  fs.symlinkSync(other, snapshot, 'junction');
  for (let i = 0; i < 6; i++) backupCatalog(cfg, 'prune');
  assert.equal(fs.lstatSync(snapshot).isSymbolicLink(), true);
  assert.throws(() => backupPath(cfg, name), /not found/);
  const linked = { ...cfg, backupsDir: snapshot };
  assert.throws(() => listBackups(linked), /regular directory/);
  assert.throws(() => backupCatalog(linked, 'remove'), /regular directory/);
  assert.throws(() => backupPath(linked, name), /regular directory/);
  assert.deepEqual(fs.readdirSync(other), []);
  assert.equal(fs.readdirSync(dir).length, 6);
});

test('failed copy or rename leaves all prior snapshots intact and no partial backup', (t) => {
  const { cfg, file, dir } = fixture(t);
  for (let i = 0; i < 5; i++) backupCatalog(cfg, 'prune');
  const before = fs.readdirSync(dir).sort();
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, '{}');
  const fail = t.mock.method(fs, 'renameSync', () => { throw new Error('rename refused'); });
  assert.throws(() => backupCatalog(cfg, 'restore'), /rename refused/);
  fail.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
  fs.unlinkSync(file);
  assert.throws(() => backupCatalog(cfg, 'remove'), { code: 'ENOENT' });
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  for (const name of before) assert.deepEqual(fs.readFileSync(backupPath(cfg, name)), original);
});

test('prune failure warns without blocking the snapshot or removing a newer one', (t) => {
  const { cfg, clock } = fixture(t);
  const first = backupCatalog(cfg, 'upgrade');
  clock.now++;
  for (let i = 0; i < 4; i++) backupCatalog(cfg, 'prune');
  clock.now++;
  const warn = t.mock.method(log, 'warn', () => {});
  const fail = t.mock.method(fs, 'unlinkSync', () => { throw new Error('file locked'); });
  const saved = backupCatalog(cfg, 'remove');
  fail.mock.restore();
  assert.match(warn.mock.calls[0].arguments[0], /file locked/);
  assert.equal(listBackups(cfg).length, 6);
  clock.now++;
  backupCatalog(cfg, 'restore');
  assert.equal(listBackups(cfg).length, 5);
  assert.throws(() => backupPath(cfg, first), /not found/);
  assert.equal(fs.existsSync(backupPath(cfg, saved)), true);
});
