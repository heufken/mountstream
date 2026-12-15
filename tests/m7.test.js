// Archive · tests/m7.test.js · added in M7
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: turn } = require('node:timers/promises');

const media = require('../lib/media');
const previews = require('../lib/previews');

const ID = '0123456789abcdef';
const OTHER = '1111111111111111';
const THIRD = '2222222222222222';
const MiB = 1024 * 1024;

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-m7-'));
  return {
    dir,
    cfg: {
      sourceRoot: dir,
      previewsDir: path.join(dir, 'previews'),
      thumbsDir: path.join(dir, 'thumbs'),
      ffmpegPath: 'ffmpeg',
      hoverScrub: true,
    },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

function seedSprite(cfg, id, size, usedAt) {
  const file = path.join(cfg.previewsDir, id + '.jpg');
  fs.closeSync(fs.openSync(file, 'w'));
  fs.truncateSync(file, size);
  fs.utimesSync(file, usedAt, usedAt);
  return file;
}

test('reveal and VLC resolve the exact catalog copy', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('reveal/VLC are Windows-only');
    return;
  }

  const tmp = tempRoot();
  t.after(tmp.cleanup);
  const first = path.join(tmp.dir, 'first.mp4');
  const second = path.join(tmp.dir, 'second.mp4');
  const vlc = path.join(tmp.dir, 'vlc.exe');
  for (const file of [first, second, vlc]) fs.writeFileSync(file, 'x');

  const firstStats = fs.statSync(first);
  const video = {
    id: ID,
    size: firstStats.size,
    paths: [
      { rel: 'first.mp4', ext: 'mp4', mtimeMs: Math.round(firstStats.mtimeMs) },
      { rel: 'second.mp4', ext: 'mp4', mtimeMs: Math.round(fs.statSync(second).mtimeMs) },
    ],
  };
  const cfg = Object.assign({}, tmp.cfg, { vlcPath: vlc, dataDir: path.join(tmp.dir, 'Archive data') });
  media.init(cfg, () => ({ videos: { [ID]: video } }));

  const cp = require('node:child_process');
  const originalSpawn = cp.spawn;
  const calls = [];
  cp.spawn = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  t.after(() => { cp.spawn = originalSpawn; });

  const res = {
    code: 0,
    writeHead(code) { this.code = code; },
    end() {},
  };
  const req = { method: 'POST' };
  const revealUrl = new URL('http://127.0.0.1/api/reveal/' + ID + '?copy=second.mp4');
  const vlcUrl = new URL('http://127.0.0.1/api/vlc/' + ID + '?copy=first.mp4');
  video.paths.reverse();
  await media.reveal(req, res, revealUrl, ID);
  assert.equal(res.code, 202);
  assert.equal(calls[0].cmd, 'explorer.exe');
  assert.equal(calls[0].args[0], '/select,"' + second + '"');
  assert.equal(calls[0].options.windowsVerbatimArguments, true);

  await media.openVlc(req, res, vlcUrl, ID);
  assert.equal(res.code, 202);
  assert.equal(calls[1].cmd, vlc);
  assert.deepEqual(calls[1].args, [first]);

  video.paths.shift();
  await media.reveal(req, res, revealUrl, ID);
  assert.equal(res.code, 404);
  vlcUrl.searchParams.set('copy', 'second.mp4');
  await media.openVlc(req, res, vlcUrl, ID);
  assert.equal(res.code, 404);
  assert.equal(calls.length, 2);
  await media.openDataFolder();
  assert.equal(path.basename(calls[2].cmd), 'explorer.exe');
  assert.deepEqual(calls[2].args, [cfg.dataDir]);

  cp.spawn = () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('error', new Error('Cannot start test executable')));
    return child;
  };
  await media.openVlc(req, res, vlcUrl, ID);
  assert.equal(res.code, 404);
  vlcUrl.searchParams.set('copy', 'first.mp4');
  await media.openVlc(req, res, vlcUrl, ID);
  assert.equal(res.code, 500);
  await assert.rejects(media.openDataFolder(), /Cannot start/);
});

test('hover sandwiches the local thumbnail between two keyframes and evicts at the cap', async (t) => {
  const ffmpeg = cp.spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  if (ffmpeg.status !== 0) {
    t.skip('ffmpeg not available');
    return;
  }
  const tmp = tempRoot();
  t.after(tmp.cleanup);
  const sample = path.join(tmp.dir, 'sample.mp4');
  const colors = ['red', 'green', 'blue'];
  const marks = colors.map((color, i) =>
    `drawbox=w=iw:h=ih:c=${color}:t=fill:enable='eq(n,${i * 20})'`).filter((_, i) => i !== 1).join(',');
  const gen = cp.spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=10:d=6', '-vf', marks,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '20', '-sc_threshold', '0', '-bf', '0', sample,
  ], { windowsHide: true });
  assert.equal(gen.status, 0, String(gen.stderr));
  fs.mkdirSync(tmp.cfg.thumbsDir);
  const thumb = cp.spawnSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=green:s=96x96:d=1',
    '-frames:v', '1', path.join(tmp.cfg.thumbsDir, ID + '.jpg'),
  ], { windowsHide: true });
  assert.equal(thumb.status, 0, String(thumb.stderr));

  const stats = fs.statSync(sample);
  const video = {
    id: ID, name: 'sample', durationSec: 6, size: stats.size,
    paths: [{ rel: 'sample.mp4', ext: 'mp4', mtimeMs: Math.round(stats.mtimeMs) }],
  };
  const noThumb = { ...video, id: '3333333333333333' };
  const library = () => ({ videos: { [ID]: video, [noThumb.id]: noThumb } });
  media.init(tmp.cfg, library);
  previews.init(tmp.cfg, library);
  const older = seedSprite(tmp.cfg, OTHER, 32 * MiB, new Date('2025-01-01'));
  const newer = seedSprite(tmp.cfg, THIRD, 32 * MiB, new Date('2025-01-02'));
  previews.init(tmp.cfg, library);
  previews.touch(OTHER);

  const cached = path.join(tmp.cfg.previewsDir, ID + '.jpg');
  const job = previews.request(ID);
  assert.equal(previews.request(ID), job);
  assert.equal(await job, true);
  assert.ok(fs.existsSync(older));
  assert.equal(fs.existsSync(newer), false);
  assert.ok(fs.statSync(older).size + fs.statSync(cached).size <= 64 * MiB);
  assert.equal(previews.request(ID), true, 'the next hover can reuse the published sprite');
  // The source only has red and blue keyframes. Green must come from the thumbnail.
  const decoded = cp.spawnSync('ffmpeg', [
    '-v', 'error', '-i', cached, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { windowsHide: true });
  assert.equal(decoded.status, 0, String(decoded.stderr));
  const width = 576;
  assert.equal(decoded.stdout.length, width * 108 * 3);
  for (const [i, color] of colors.entries()) {
    const offset = (54 * width + 96 + i * 192) * 3;
    const channels = decoded.stdout.subarray(offset, offset + 3);
    const others = channels.filter((_, channel) => channel !== i);
    assert.ok(channels[i] > Math.max(...others) + 50, `expected ${color} tile, got RGB ${channels.join(',')}`);
  }
  assert.equal(await previews.request(noThumb.id), true, 'a missing thumbnail does not prevent generation');
});

test('startup trims only preview sprites and leaves recent work files for housekeeping', (t) => {
  const tmp = tempRoot();
  t.after(tmp.cleanup);
  fs.mkdirSync(tmp.cfg.previewsDir);
  const older = seedSprite(tmp.cfg, ID, 40 * MiB, new Date('2025-01-01'));
  const newer = seedSprite(tmp.cfg, OTHER, 40 * MiB, new Date('2025-01-02'));
  const abandoned = newer + '.123.tmp.jpg';
  const abandonedSample = newer + '.123.2.tmp.png';
  fs.writeFileSync(abandonedSample, 'partially written');
  const unrelated = path.join(tmp.cfg.previewsDir, 'notes.txt');
  fs.writeFileSync(abandoned, 'partially written');
  fs.writeFileSync(unrelated, 'keep');
  previews.init(tmp.cfg, () => ({ videos: {} }));
  assert.equal(fs.existsSync(older), false);
  assert.equal(fs.existsSync(abandoned), true);
  assert.equal(fs.existsSync(abandonedSample), true);
  assert.equal(fs.statSync(newer).size, 40 * MiB);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
});

function hoverFixture(t, previewSource) {
  const tmp = tempRoot();
  const videos = {};
  for (const id of [ID, OTHER, THIRD]) videos[id] = { id, durationSec: 2 };
  const live = new Set();
  const timers = new Set();
  let now = Date.now();
  const f = {
    live, videos, lookups: [], busy: false, exitCode: null,
    dir: tmp.cfg.previewsDir,
    files: () => fs.readdirSync(tmp.cfg.previewsDir),
    tick(ms) {
      now += ms;
      for (const timer of timers) {
        if (timer.due > now) continue;
        timers.delete(timer);
        timer.fn();
      }
    },
    close(code) {
      for (const child of live) child.close(code);
    },
  };
  t.mock.method(Date, 'now', () => now);
  t.mock.method(global, 'setTimeout', (fn, ms) => {
    const timer = { fn, due: now + ms };
    timers.add(timer);
    return timer;
  });
  t.mock.method(global, 'clearTimeout', (timer) => timers.delete(timer));
  previews.init(tmp.cfg, () => ({ videos }), { shouldWait: () => f.busy, previewSource });
  t.mock.method(media, 'resolvePath', async ({ id }) => {
    f.lookups.push(id);
    return { file: id, entry: { sourceId: 'local' } };
  });
  t.mock.method(cp, 'spawn', (_cmd, args) => {
    const out = args.at(-1);
    fs.writeFileSync(out, 'partial');
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kills: 0,
      kill() { this.kills++; },
      close(code) {
        // A killed writer can still flush before its close event.
        fs.appendFileSync(out, 'last bytes');
        live.delete(this);
        this.emit('close', code);
      },
    });
    live.add(child);
    if (f.exitCode !== null) queueMicrotask(() => child.close(f.exitCode));
    return child;
  });
  t.after(async () => {
    const drained = previews.cancel();
    f.close(1);
    await drained;
    tmp.cleanup();
  });
  return f;
}

test('A–B–C keeps only C and waits for both abandoned writers to close before starting it', async (t) => {
  const f = hoverFixture(t);
  const pointer = new AbortController();
  const a = previews.request(ID, pointer.signal);
  await turn();
  const [first, second] = f.live;
  pointer.abort();
  assert.equal(await a, false);
  f.tick(700);
  const b = previews.request(OTHER);
  assert.equal(previews.request(OTHER), b);
  const c = previews.request(THIRD);
  assert.equal(await b, false);
  f.tick(199);
  assert.equal(first.kills + second.kills, 0);
  f.tick(1);
  assert.equal(first.kills, 1);
  assert.equal(second.kills, 1);
  first.close(1);
  second.emit('error', new Error('late child error'));
  f.tick(2001);
  await turn();
  assert.deepEqual(f.lookups, [ID], 'neither error nor the usual kill fallback releases the writer');
  f.exitCode = 0;
  second.close(1);
  assert.equal(await c, true);
  assert.deepEqual(f.lookups, [ID, THIRD]);
  assert.equal(f.live.size, 0);
  assert.deepEqual(f.files(), [THIRD + '.jpg']);
});

test('one viewer leaving does not cancel another; returning to A during grace reuses it instead of queued B', async (t) => {
  const f = hoverFixture(t);
  const one = new AbortController();
  const two = new AbortController();
  const a = previews.request(ID, one.signal);
  const shared = previews.request(ID, two.signal);
  await turn();
  one.abort();
  assert.equal(await a, false);
  f.tick(1000);
  two.abort();
  assert.equal(await shared, false);
  f.tick(899);
  const b = previews.request(OTHER);
  const back = previews.request(ID, new AbortController().signal);
  assert.equal(await b, false);
  f.tick(1000);
  for (const child of f.live) assert.equal(child.kills, 0);
  f.exitCode = 0;
  f.close(0);
  assert.equal(await back, true);
  assert.deepEqual(f.lookups, [ID]);
  assert.deepEqual(f.files(), [ID + '.jpg']);
});

test('abandoning both current and pending hovers leaves no work, even with no replacement request', async (t) => {
  const f = hoverFixture(t);
  const first = new AbortController();
  const other = new AbortController();
  const a = previews.request(ID, first.signal);
  const b = previews.request(OTHER, other.signal);
  await turn();
  first.abort();
  other.abort();
  assert.deepEqual(await Promise.all([a, b]), [false, false]);
  assert.equal(previews.request(OTHER, other.signal), false);
  f.tick(900);
  for (const child of f.live) assert.equal(child.kills, 1);
  f.close(1);
  await turn();
  assert.equal(previews.status().state, 'idle');
  assert.deepEqual(f.lookups, [ID]);
  assert.deepEqual(f.files(), []);
});

test('a return after grace waits for a fresh extraction of the same video', async (t) => {
  const f = hoverFixture(t);
  const first = new AbortController();
  const a = previews.request(ID, first.signal);
  await turn();
  first.abort();
  assert.equal(await a, false);
  f.tick(900);
  const back = previews.request(ID);
  await turn();
  assert.deepEqual(f.lookups, [ID]);
  f.exitCode = 0;
  f.close(1);
  assert.equal(await back, true);
  assert.deepEqual(f.lookups, [ID, ID]);
  assert.deepEqual(f.files(), [ID + '.jpg']);
});

test('playback interrupts final sprite assembly immediately and discards all waiting hovers', async (t) => {
  const f = hoverFixture(t);
  const job = previews.request(ID);
  await turn();
  f.close(0); // End frames
  await turn();
  f.close(0); // Missing thumbnail
  await turn();
  assert.ok(f.files().some((name) => name.endsWith('.tmp.jpg')));
  const pending = previews.request(OTHER);
  f.busy = true;
  const drained = previews.cancel();
  assert.equal(await pending, false);
  assert.equal(previews.request(THIRD), false);
  assert.equal(f.live.size, 1);
  for (const child of f.live) assert.equal(child.kills, 1);
  f.close(0);
  await drained;
  assert.equal(await job, false);
  assert.deepEqual(f.files(), []);
  assert.deepEqual(f.lookups, [ID]);
  assert.equal(previews.status().state, 'idle');
});

test('scan and shutdown drain both seeks, clear the queue, and never count busy or cancellation as failures', async (t) => {
  const f = hoverFixture(t);
  for (let i = 0; i < 3; i++) {
    const active = previews.request(ID);
    const pending = previews.request(OTHER);
    await turn();
    f.busy = true;
    const drained = Promise.all([previews.cancel(), previews.cancel()]);
    assert.equal(await pending, false);
    assert.equal(previews.request(ID), false);
    assert.equal(f.live.size, 2);
    for (const child of f.live) assert.equal(child.kills, 1);
    f.close(1);
    await drained;
    assert.equal(await active, false);
    assert.deepEqual(f.files(), []);
    f.busy = false;
  }
  f.exitCode = 0;
  assert.equal(await previews.request(ID), true);
  assert.deepEqual(f.lookups, [ID, ID, ID, ID]);
});

test('leaving during mount HTTP startup unblocks the next hover and ignores late source resolution', async (t) => {
  let release;
  const f = hoverFixture(t, (file) => file === ID ? new Promise((resolve) => { release = resolve; }) : null);
  const pointer = new AbortController();
  const a = previews.request(ID, pointer.signal);
  await turn();
  pointer.abort();
  assert.equal(await a, false);
  f.exitCode = 0;
  const b = previews.request(OTHER);
  f.tick(900);
  assert.equal(await b, true);
  release(null);
  await turn();
  assert.deepEqual(f.files(), [OTHER + '.jpg']);
  assert.equal(f.live.size, 0);
});

test('pending work rechecks the current catalog and scanner state before starting', async (t) => {
  const f = hoverFixture(t);
  f.exitCode = 0;
  const first = previews.request(ID);
  const removed = previews.request(OTHER);
  delete f.videos[OTHER];
  assert.equal(await first, true);
  assert.equal(await removed, false);

  f.videos[OTHER] = { id: OTHER, durationSec: 2 };
  const next = previews.request(THIRD);
  const pending = previews.request(OTHER);
  f.busy = true;
  await next;
  assert.equal(await pending, false);
  assert.deepEqual(f.lookups, [ID, THIRD]);
});

test('three extraction failures cool only that ID for a minute, then it can recover', async (t) => {
  const f = hoverFixture(t);
  f.exitCode = 1;
  for (let i = 0; i < 3; i++) assert.equal(await previews.request(ID), false);
  assert.deepEqual(f.files(), []);
  assert.equal(previews.status().state, 'error');
  f.exitCode = 0;
  assert.equal(previews.request(ID), false);
  assert.equal(await previews.request(OTHER), true);
  f.tick(59999);
  assert.equal(previews.request(ID), false);
  assert.deepEqual(f.lookups, [ID, ID, ID, OTHER]);
  f.tick(1);
  assert.equal(await previews.request(ID), true);
  assert.equal(previews.status().state, 'idle');
});

test('old failures and failures before a successful extraction do not accumulate', async (t) => {
  const f = hoverFixture(t);
  f.exitCode = 1;
  for (let i = 0; i < 2; i++) assert.equal(await previews.request(ID), false);
  f.tick(60000);
  for (let i = 0; i < 2; i++) assert.equal(await previews.request(ID), false);
  f.exitCode = 0;
  assert.equal(await previews.request(ID), true);
  fs.unlinkSync(path.join(f.dir, ID + '.jpg'));
  f.exitCode = 1;
  assert.equal(await previews.request(ID), false);
  f.exitCode = 0;
  assert.equal(await previews.request(ID), true);
  assert.equal(f.lookups.length, 7);
});

test('failure history evicts the oldest ID when many different videos fail', async (t) => {
  const f = hoverFixture(t);
  t.mock.method(require('../lib/log'), 'warn', () => {});
  media.resolvePath.mock.mockImplementation(async () => null);
  for (let i = 0; i < 3; i++) await previews.request(ID);
  assert.equal(previews.request(ID), false);
  for (let i = 0; i < 256; i++) {
    const id = i.toString(16).padStart(16, '0');
    f.videos[id] = { id, durationSec: 2 };
    await previews.request(id);
  }
  media.resolvePath.mock.mockImplementation(async () => ({ file: ID, entry: {} }));
  f.exitCode = 0;
  assert.equal(await previews.request(ID), true);
});
