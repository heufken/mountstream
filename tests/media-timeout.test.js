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

  const result = media.resolvePath(video, 0);
  await setImmediate();
  assert.equal(lookups, 1);
  assert.equal((await result).file, fallback);
  assert.equal(lookups, 2);
  failStalled(new Error('late filesystem failure'));
  await setImmediate();
});

test('stopping previews aborts a pending source-root check without replacing stopped status', { timeout: 1000 }, async (t) => {
  let lookups = 0;
  mockStat(t, () => {
    lookups++;
    return new Promise(() => {});
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-preview-abort-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  previews.init({ sourceRoot: root, previewsDir: path.join(root, 'previews'), hoverScrub: true });
  const job = previews.start();
  previews.stop('disabled');
  await job;
  assert.equal(lookups, 1);
  assert.equal(previews.status().state, 'off');
});
