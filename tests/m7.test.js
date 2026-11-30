// Archive · tests/m7.test.js · added in M7
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const timers = require('node:timers/promises');

const media = require('../lib/media');
const previews = require('../lib/previews');

const ID = '0123456789abcdef';

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-m7-'));
  return {
    dir,
    cfg: {
      sourceRoot: dir,
      previewsDir: path.join(dir, 'previews'),
      ffmpegPath: 'ffmpeg',
      ffprobePath: 'ffprobe',
      thumbWidth: 80,
      previewFrames: 6,
    },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

function previewJob(t, shouldWait = () => false) {
  const tmp = tempRoot();
  t.after(() => {
    previews.stop('shutdown');
    tmp.cleanup();
  });
  const cfg = { ...tmp.cfg, hoverScrub: true };
  let videos;
  previews.init(cfg, () => ({ videos }), { shouldWait });
  return {
    cfg,
    setVideo(id) { videos = { [id]: { id, durationSec: 2 } }; },
  };
}

test('spriteArgs builds one horizontal strip of evenly spaced frames', () => {
  const args = previews.spriteArgs({ previewFrames: 6, thumbWidth: 480 }, 'X:\\a.mp4', 600, 'out.jpg');
  const line = args.join(' ');
  assert.equal((line.match(/-ss /g) || []).length, 6);
  assert.equal((line.match(/-i /g) || []).length, 6);
  assert.match(line, /hstack=inputs=6/);
  assert.match(line, /scale=480:270:force_original_aspect_ratio=decrease/);
  assert.match(line, /-frames:v 1/);
  assert.equal(args[args.length - 1], 'out.jpg');
});

test('preview frame count is clamped', () => {
  assert.equal(previews.framesFor({ previewFrames: 1 }), 2);
  assert.equal(previews.framesFor({ previewFrames: 99 }), 12);
  assert.equal(previews.framesFor({}), 6);
});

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
  const cfg = Object.assign({}, tmp.cfg, { vlcPath: vlc });
  media.init(cfg, () => ({ videos: { [ID]: video } }));

  const cp = require('node:child_process');
  const originalSpawn = cp.spawn;
  const calls = [];
  cp.spawn = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    return { on() {}, unref() {} };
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
});

test('generate writes a six-frame JPEG strip from the library path', async (t) => {
  const ffmpeg = cp.spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  if (ffmpeg.status !== 0) {
    t.skip('ffmpeg not available');
    return;
  }
  const ffprobe = cp.spawnSync('ffprobe', ['-version'], { windowsHide: true });
  if (ffprobe.status !== 0) {
    t.skip('ffprobe not available');
    return;
  }

  const tmp = tempRoot();
  t.after(tmp.cleanup);
  const sample = path.join(tmp.dir, 'sample.mp4');
  const gen = cp.spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25',
    '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', sample,
  ], { windowsHide: true });
  assert.equal(gen.status, 0, String(gen.stderr));

  const stats = fs.statSync(sample);
  const video = {
    id: ID, name: 'sample', durationSec: 2, size: stats.size,
    paths: [{ rel: 'sample.mp4', ext: 'mp4', mtimeMs: Math.round(stats.mtimeMs) }],
  };
  const library = () => ({ videos: { [ID]: video } });
  media.init(tmp.cfg, library);
  previews.init(tmp.cfg, library);
  assert.equal(previews.has(ID), false);

  assert.equal(await previews.generate(video), true);
  assert.equal(previews.has(ID), true);
  assert.equal(await previews.generate(video), false, 'existing sprite is not regenerated');

  const file = path.join(tmp.cfg.previewsDir, ID + '.jpg');
  assert.ok(fs.statSync(file).size > 1000, 'expected a non-trivial JPEG');
  const probe = cp.spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file,
  ], { windowsHide: true, encoding: 'utf8' });
  assert.equal(probe.status, 0, String(probe.stderr));
  assert.equal(probe.stdout.trim(), '480,46');
});

test('starts after a snapshot coalesce into one pass over the newest catalog', { timeout: 2000 }, async (t) => {
  const { setVideo } = previewJob(t);
  const newest = '2222222222222222';
  const checked = [];
  const starts = [];
  t.mock.method(media, 'resolvePath', async (video) => {
    checked.push(video.id);
    if (video.id === ID) {
      setVideo('1111111111111111');
      starts.push(previews.start());
      setVideo(newest);
      starts.push(previews.start());
    }
    return null;
  });

  setVideo(ID);
  const job = previews.start();
  await job;
  assert.equal(starts.length, 2);
  for (const start of starts) assert.equal(start, job);
  assert.deepEqual(checked, [ID, newest]);
  assert.equal(previews.status().failed, 1);

  const retry = previews.start();
  assert.equal(previews.start(), retry, 'starts before the snapshot share one batch');
  await retry;
  assert.deepEqual(checked, [ID, newest, newest]);
});

test('playback starting during source resolution defers and revalidates the same item', { timeout: 2000 }, async (t) => {
  let busy = false;
  const { setVideo } = previewJob(t, () => busy);
  const checked = [];
  t.mock.method(media, 'resolvePath', async (video) => {
    checked.push(video.id);
    if (checked.length > 1) return { file: 'fresh.mp4' };
    await Promise.resolve();
    busy = true;
    return { file: 'old.mp4' };
  });
  const spawn = t.mock.method(cp, 'spawn', () => { throw new Error('test ffmpeg failure'); });
  const waits = [];
  t.mock.method(timers, 'setTimeout', async () => {
    waits.push([previews.status().state, spawn.mock.callCount()]);
    busy = false;
  });

  setVideo(ID);
  await previews.start();
  assert.deepEqual(waits, [['waiting', 0]]);
  assert.deepEqual(checked, [ID, ID]);
  assert.equal(spawn.mock.callCount(), 1);
  assert.ok(spawn.mock.calls[0].arguments[1].includes('fresh.mp4'));
});

test('stop drops queued work while waiting and reenable can start before abort settles', { timeout: 2000 }, async (t) => {
  let busy = false;
  let notifyWaiting;
  const { cfg, setVideo } = previewJob(t, () => {
    if (busy) notifyWaiting();
    return busy;
  });
  const newest = '2222222222222222';
  const checked = [];
  t.mock.method(media, 'resolvePath', async (video) => {
    checked.push(video.id);
    if (video.id !== ID) return null;
    busy = true;
    return { file: 'old.mp4' };
  });
  const spawn = t.mock.method(cp, 'spawn', () => { throw new Error('unexpected ffmpeg'); });

  for (const reason of ['shutdown', 'disabled']) {
    busy = false;
    setVideo(ID);
    const waiting = new Promise((resolve) => { notifyWaiting = resolve; });
    const job = previews.start();
    await waiting;
    assert.equal(previews.status().state, 'waiting');
    setVideo(newest);
    previews.start();
    if (reason === 'disabled') cfg.hoverScrub = false;
    previews.stop(reason);
    assert.equal(previews.status().state, reason === 'disabled' ? 'off' : 'stopped');
    if (reason === 'disabled') {
      cfg.hoverScrub = true;
      busy = false;
      assert.equal(previews.start(), job);
    }
    await job;
    assert.deepEqual(checked, reason === 'disabled' ? [ID, ID, newest] : [ID]);
  }
  assert.equal(spawn.mock.callCount(), 0);
});
