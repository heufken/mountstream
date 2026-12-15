'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate } = require('node:timers/promises');
const { EventEmitter, once } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const cp = require('node:child_process');

const media = require('../lib/media');
const previews = require('../lib/previews');

// Only advance stream deadlines. Socket scheduling and filesystem work use real events.
function readClock(t) {
  let now = 0;
  const timers = new Set();
  t.mock.method(global, 'setTimeout', (fn, ms) => {
    const timer = { fn, refresh() { this.due = now + ms; } };
    timer.refresh();
    timers.add(timer);
    return timer;
  });
  t.mock.method(global, 'clearTimeout', (timer) => timers.delete(timer));
  return (ms) => {
    now += ms;
    for (const timer of timers) {
      if (timer.due > now) continue;
      timers.delete(timer);
      timer.fn();
    }
  };
}

function mediaStream(t, remux, blocked = false) {
  const id = '0123456789abcdef';
  const video = { size: 1000, paths: [{ rel: 'video.mp4', mtimeMs: 1 }] };
  let busy = 0;
  media.init({ sourceRoot: os.tmpdir(), ffmpegPath: 'ffmpeg' }, () => ({ videos: { [id]: video } }), {
    beginBusy() { busy++; return () => { busy--; }; },
  });
  t.mock.method(fs.promises, 'stat', async () => ({ size: 1000, mtimeMs: 1, isFile: () => true }));
  const source = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout: source, stderr: new PassThrough(), kill() { this.killed = true; },
  });
  if (remux) t.mock.method(cp, 'spawn', () => child);
  else t.mock.method(fs, 'createReadStream', () => source);
  let drain;
  const res = new Writable({
    highWaterMark: blocked ? 1 : 1024,
    write(_data, _encoding, done) { if (blocked) drain = done; else done(); },
  });
  res.setHeader = () => {};
  res.writeHead = (code) => { res.statusCode = code; res.headersSent = true; };
  const attempt = randomUUID();
  const url = new URL('http://127.0.0.1/?attempt=' + attempt + (remux ? '' : '&download=1'));
  const start = () => (remux ? media.remux : media.serve)({ method: 'GET', headers: {} }, res, url, id);
  return { source, res, child, start, drain: () => drain(), busy: () => busy, failure: () => media.playbackFailure(attempt) };
}

for (const remux of [false, true]) {
  test(`${remux ? 'remux' : 'direct'} timeout measures inactivity, not stream age`, async (t) => {
    const stream = mediaStream(t, remux);
    const tick = readClock(t);
    await stream.start();
    await setImmediate();
    tick(15000);
    stream.source.write('video');
    tick(15000);
    assert.equal(stream.res.destroyed, false);
    assert.equal(stream.busy(), 1);
    const closed = once(stream.res, 'close');
    tick(5000);
    await closed;
    assert.equal(stream.res.writableFinished, false);
    assert.equal(stream.failure(), 'transient');
    assert.equal(stream.busy(), 0);
    assert.equal(stream.source.destroyed, true);
    if (remux) assert.equal(stream.child.killed, true);
  });
}

test('only a transient mounted read marks its playback attempt for a retry', async (t) => {
  const stream = mediaStream(t, false);
  await stream.start();
  const closed = once(stream.res, 'close');
  stream.source.destroy(Object.assign(new Error('remote I/O'), { code: 'EIO' }));
  await closed;
  assert.equal(stream.failure(), 'transient');
  assert.equal(media.playbackFailure(randomUUID()), null);
  assert.equal(stream.busy(), 0);
});

test('a paused recipient has no read deadline until it drains', async (t) => {
  const stream = mediaStream(t, true, true);
  const tick = readClock(t);
  await stream.start();
  await setImmediate();
  stream.source.write('frame');
  assert.equal(stream.source.isPaused(), true);
  tick(60000);
  assert.equal(stream.busy(), 1);
  assert.equal(stream.failure(), null);
  stream.drain();
  await setImmediate();
  const closed = once(stream.res, 'close');
  tick(20000);
  await closed;
  assert.equal(stream.failure(), 'transient');
  assert.equal(stream.busy(), 0);
});

test('discarding a seek kills its remux without reporting a retryable failure', async (t) => {
  const stream = mediaStream(t, true);
  const tick = readClock(t);
  await stream.start();
  const closed = once(stream.res, 'close');
  stream.res.destroy();
  await closed;
  stream.child.emit('close', 1);
  tick(60000);
  assert.equal(stream.child.killed, true);
  assert.equal(stream.failure(), null);
  assert.equal(stream.busy(), 0);
});

test('remux startup deadline returns a retryable 504 and releases the worker', async (t) => {
  const stream = mediaStream(t, true);
  const tick = readClock(t);
  await stream.start();
  await setImmediate();
  const closed = once(stream.res, 'close');
  tick(20000);
  await closed;
  assert.equal(stream.res.statusCode, 504);
  assert.equal(stream.failure(), 'transient');
  assert.equal(stream.child.killed, true);
  assert.equal(stream.busy(), 0);
});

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
