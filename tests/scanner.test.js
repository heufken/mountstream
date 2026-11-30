'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const library = require('../lib/library');
const scanner = require('../lib/scanner');
const { contentId } = require('../lib/util');

const BLOCKED = 'nested\\blocked.mp4';
const COPIED = 'duplicate fixture';
const TARGET = 'replacement fixture';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    sourceRoot: path.join(root, 'source'), dataDir: path.join(root, 'data'),
    thumbsDir: path.join(root, 'thumbs'), extensions: ['mp4'],
    scanThreads: 2, scanRetryDelayMs: 0, scanCheckpointEvery: 1,
  };
  const abs = (rel) => path.join(cfg.sourceRoot, ...rel.split('\\'));
  fs.mkdirSync(abs('nested'), { recursive: true });
  fs.mkdirSync(cfg.thumbsDir);

  const before = library.empty(cfg.sourceRoot);
  before.scannedAt = 1;
  before.scan.state = 'done';
  for (const [rel, body] of Object.entries({
    [BLOCKED]: COPIED, 'copy.mp4': COPIED, 'target.mp4': TARGET,
    'replace.mp4': 'old fixture', 'deleted.mp4': 'deleted fixture',
    'deleted-copy.mp4': COPIED,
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
