'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate } = require('node:timers/promises');

const media = require('../lib/media');
const previews = require('../lib/previews');

function mockStat(t, stat) {
  const original = fs.promises.stat;
  fs.promises.stat = stat;
  t.after(() => { fs.promises.stat = original; });
}

test('a stalled preferred copy times out and falls back without blocking JavaScript', { timeout: 4500 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-media-timeout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fallback = path.join(root, 'copy.mp4');
  fs.writeFileSync(fallback, 'x');
  const stat = fs.statSync(fallback);
  const mtimeMs = Math.round(stat.mtimeMs);
  const video = { size: stat.size, paths: [{ rel: 'stall.mp4', mtimeMs }, { rel: 'copy.mp4', mtimeMs }] };
  media.init({ sourceRoot: root });

  let failStalled;
  let lookups = 0;
  const original = fs.promises.stat;
  mockStat(t, (file) => {
    lookups++;
    return file === fallback ? original(file) : new Promise((_, reject) => { failStalled = reject; });
  });

  const result = media.resolvePath(video);
  await setImmediate();
  assert.equal(lookups, 1);
  assert.equal((await result).file, fallback);
  assert.equal(lookups, 2);
  failStalled(new Error('late filesystem failure'));
  await setImmediate();
});

test('cancelling a preview aborts a pending mounted file lookup', { timeout: 1000 }, async (t) => {
  let lookups = 0;
  mockStat(t, () => {
    lookups++;
    return new Promise(() => {});
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-preview-abort-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '0123456789abcdef';
  const videos = { [id]: { id, size: 1, durationSec: 10, paths: [{ rel: 'stall.mp4' }] } };
  const cfg = { sourceRoot: root, previewsDir: path.join(root, 'previews'), hoverScrub: true };
  media.init(cfg);
  previews.init(cfg, () => ({ videos }));
  const job = previews.request(id);
  await setImmediate();
  assert.equal(lookups, 1);
  await previews.cancel();
  assert.equal(await job, false);
  assert.deepEqual(fs.readdirSync(cfg.previewsDir), []);
});
