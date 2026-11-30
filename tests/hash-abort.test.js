'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setImmediate } = require('node:timers/promises');

const { contentId } = require('../lib/util');

function mockOpen(t, open) {
  const original = fs.promises.open;
  fs.promises.open = open;
  t.after(() => { fs.promises.open = original; });
}

test('hash abort before open does not touch the filesystem', async (t) => {
  let opened = false;
  mockOpen(t, () => { opened = true; });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(contentId('clip.mp4', 1, { signal: controller.signal }), { code: 'ABORT_ERR' });
  assert.equal(opened, false);
});

test('hash abort while opening closes the late handle once without reading', { timeout: 1000 }, async (t) => {
  let finishOpen;
  mockOpen(t, () => new Promise((resolve) => { finishOpen = resolve; }));
  const controller = new AbortController();
  const result = contentId('clip.mp4', 1, { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, { code: 'ABORT_ERR' });

  let closes = 0;
  let reads = 0;
  finishOpen({ close() { closes++; }, read() { reads++; } });
  await setImmediate();
  assert.equal(closes, 1);
  assert.equal(reads, 0);
});

test('hash abort consumes a late open rejection', { timeout: 1000 }, async (t) => {
  let failOpen;
  mockOpen(t, () => new Promise((_, reject) => { failOpen = reject; }));
  const controller = new AbortController();
  const result = contentId('clip.mp4', 1, { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, { code: 'ABORT_ERR' });

  failOpen(new Error('late filesystem failure'));
  await setImmediate();
});

test('hash abort during a read closes without waiting and stops partial reads', { timeout: 1000 }, async (t) => {
  let finishRead;
  let finishClose;
  let closes = 0;
  let reads = 0;
  mockOpen(t, async () => ({
    read() {
      reads++;
      return new Promise((resolve) => { finishRead = resolve; });
    },
    close() {
      closes++;
      return new Promise((resolve) => { finishClose = resolve; });
    },
  }));

  const controller = new AbortController();
  const result = contentId('clip.mp4', 2, { signal: controller.signal });
  await setImmediate();
  assert.equal(reads, 1);
  controller.abort();
  await assert.rejects(result, { code: 'ABORT_ERR' });
  assert.equal(closes, 1);

  finishRead({ bytesRead: 1 });
  finishClose();
  await setImmediate();
  assert.equal(reads, 1);
  assert.equal(closes, 1);
});
