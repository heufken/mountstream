'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const log = require('../lib/log');

const DAY = 86400000;
const MIB = 1024 * 1024;
const TODAY = 'archive-2025-01-20.log';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-logs-'));
  t.after(async () => {
    await log.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const clock = { now: new Date(2025, 0, 20, 12).getTime() };
  t.mock.method(Date, 'now', () => clock.now);
  function sized(name, bytes, age = 0) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '');
    fs.truncateSync(file, bytes);
    const time = new Date(clock.now - age);
    fs.utimesSync(file, time, time);
    return file;
  }
  return { dir, sized, clock };
}

test('age uses mtime, keeps the exact 14-day boundary and ignores unrelated or invalid dates', (t) => {
  const { dir, sized, clock } = fixture(t);
  const keep = ['archive-2000-02-29.log', 'archive-2025-02-29.log', 'archive-2025-01-01.log.1',
    'archive-extra.log', 'launcher.log', 'startup-error.log', 'startup-error.log.1'];
  for (const name of keep) sized(name, 20, name === keep[0] ? 14 * DAY : 15 * DAY);
  sized(TODAY, 123, 14 * DAY + 1000);
  assert.deepEqual(log.prune(dir), { files: 1, bytes: 123 });
  assert.deepEqual(fs.readdirSync(dir).sort(), keep.sort());
  clock.now += 1000;
  assert.deepEqual(log.prune(dir), { files: 1, bytes: 20 });
  assert.deepEqual(log.prune(dir), { files: 0, bytes: 0 });
});

test('50 MiB is inclusive; pressure evicts the oldest mtime regardless of filename', (t) => {
  const { dir, sized, clock } = fixture(t);
  const oldest = sized(TODAY, 21, DAY);
  const recent = sized('archive-2024-12-10.log', 50 * MIB - 21);
  assert.deepEqual(log.prune(dir), { files: 0, bytes: 0 });
  fs.appendFileSync(recent, 'x');
  fs.utimesSync(recent, new Date(clock.now), new Date(clock.now));
  assert.deepEqual(log.prune(dir), { files: 1, bytes: 21 });
  assert.equal(fs.existsSync(oldest), false);
  assert.equal(fs.statSync(recent).size, 50 * MIB - 20);
});

test('queued writes count toward the budget, recycling a full active day without losing later lines', async (t) => {
  const { dir, sized } = fixture(t);
  const prefix = '12:00:00.000 INFO  ';
  const first = prefix + 'café\n';
  const active = sized(TODAY, 50 * MIB - Buffer.byteLength(first));
  const older = sized('archive-2025-01-19.log', 1, DAY);
  log.init(dir);
  log.info('café');
  assert.equal(fs.existsSync(older), false);
  log.warn('second');
  log.info('third');
  await log.flush();
  const expected = '12:00:00.000 WARN  second\n' + prefix + 'third\n';
  assert.equal(fs.statSync(active).size, Buffer.byteLength(expected));
  assert.equal(fs.readFileSync(active, 'utf8'), expected);
});

test('midnight and housekeeping prune while writing and flush drains both days', async (t) => {
  const { dir, sized, clock } = fixture(t);
  const old = sized('archive-2025-01-06.log', 31, 14 * DAY);
  // The OS stamps async writes with its own clock, independent of Date.now().
  const before = path.join(dir, TODAY);
  const next = path.join(dir, 'archive-2025-01-21.log');
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const stat = lstat(file, options);
    if (stat && (file === before || file === next)) stat.mtimeMs = clock.now;
    return stat;
  });
  log.init(dir);
  log.info('before');
  clock.now = new Date(2025, 0, 21, 12).getTime();
  log.info('after');
  await log.flush();
  assert.equal(fs.existsSync(old), false);
  assert.match(fs.readFileSync(before, 'utf8'), /before\n$/);
  assert.match(fs.readFileSync(next, 'utf8'), /after\n$/);
  log.info('pending');
  sized('archive-2025-01-01.log', 17, 15 * DAY);
  assert.deepEqual(log.prune(dir), { files: 1, bytes: 17 });
  log.info('last');
  await log.flush();
  assert.match(fs.readFileSync(next, 'utf8'), /pending\n.*last\n$/);
});

test('startup errors include ISO timestamps and rotate before a UTF-8 append would exceed 1 MiB', (t) => {
  const { dir, sized, clock } = fixture(t);
  const line = new Date(clock.now).toISOString() + ' café\n';
  const file = sized('startup-error.log', MIB - Buffer.byteLength(line));
  const previous = sized('startup-error.log.1', 12);
  log.appendStartup(dir, 'café');
  assert.equal(fs.statSync(file).size, MIB);
  assert.equal(fs.statSync(previous).size, 12);
  log.appendStartup(dir, 'fatal');
  assert.equal(fs.statSync(previous).size, MIB);
  assert.ok(fs.readFileSync(previous, 'utf8').endsWith(line));
  assert.equal(fs.readFileSync(file, 'utf8'), new Date(clock.now).toISOString() + ' fatal\n');
  log.appendStartup(dir, '界'.repeat(350000));
  assert.equal(fs.readFileSync(previous, 'utf8'), new Date(clock.now).toISOString() + ' fatal\n');
  assert.ok(fs.statSync(file).size <= MIB);
  assert.equal(fs.readFileSync(file, 'utf8').includes('\ufffd'), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['startup-error.log', 'startup-error.log.1']);
});

test('pruning and both writers reject hard links, linked previous copies and non-files', async (t) => {
  const { dir, sized } = fixture(t);
  const original = sized('private.txt', 42, 20 * DAY);
  const startup = path.join(dir, 'startup-error.log');
  fs.linkSync(original, path.join(dir, TODAY));
  fs.linkSync(original, startup);
  fs.mkdirSync(path.join(dir, 'archive-2025-01-19.log'));
  fs.symlinkSync(dir, path.join(dir, 'archive-2025-01-18.log'), 'junction');
  log.init(dir);
  log.warn('in memory');
  await log.flush();
  log.appendStartup(dir, 'fatal');
  assert.equal(log.tail(1)[0].msg, 'in memory');
  assert.deepEqual(log.prune(dir), { files: 0, bytes: 0 });
  assert.equal(fs.statSync(original).nlink, 3);
  fs.unlinkSync(startup);
  sized('startup-error.log', MIB);
  fs.linkSync(original, startup + '.1');
  log.appendStartup(dir, 'fatal');
  assert.equal(fs.statSync(startup).size, MIB);
  assert.equal(fs.statSync(original).nlink, 3);
  assert.equal(fs.statSync(original).size, 42);
});

test('file symlinks never redirect writes or become pruning targets', async (t) => {
  const { dir, sized } = fixture(t);
  const target = sized('private.txt', 47, 20 * DAY);
  const daily = path.join(dir, TODAY);
  const startup = path.join(dir, 'startup-error.log');
  try { fs.symlinkSync(target, daily, 'file'); }
  catch (e) {
    if (process.platform === 'win32' && e.code === 'EPERM') return t.skip('Windows file symlink privilege unavailable');
    throw e;
  }
  fs.symlinkSync(target, startup, 'file');
  log.init(dir);
  log.info('ignored');
  await log.flush();
  log.appendStartup(dir, 'ignored');
  assert.equal(fs.statSync(target).size, 47);
  assert.equal(fs.lstatSync(daily).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(startup).isSymbolicLink(), true);
});

test('a junction at or above logs cannot redirect writes, cleanup or folder creation', async (t) => {
  const { dir, sized } = fixture(t);
  const target = sized(TODAY, 99, 20 * DAY);
  const junction = path.join(dir, 'redirect');
  fs.symlinkSync(dir, junction, 'junction');
  for (const linked of [junction, path.join(junction, 'logs')]) {
    log.init(linked);
    log.error('not on disk');
    await log.flush();
    log.appendStartup(linked, 'not on disk');
    assert.deepEqual(log.prune(linked), { files: 0, bytes: 0 });
  }
  assert.equal(fs.statSync(target).size, 99);
  assert.deepEqual(fs.readdirSync(dir).sort(), [TODAY, 'redirect']);
});

test('one locked file does not prevent other removals or inflate totals', (t) => {
  const { dir, sized } = fixture(t);
  const locked = sized('archive-2025-01-01.log', 30, 19 * DAY);
  sized('archive-2025-01-02.log', 40, 18 * DAY);
  const unlink = fs.unlinkSync;
  const refusal = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === locked) throw new Error('file locked');
    unlink(file);
  });
  assert.deepEqual(log.prune(dir), { files: 1, bytes: 40 });
  refusal.mock.restore();
  assert.deepEqual(log.prune(dir), { files: 1, bytes: 30 });
});
