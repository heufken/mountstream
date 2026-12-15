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

test('hover misses do not start another extraction while busy, and cancellation leaves no sprite', async (t) => {
  const tmp = tempRoot();
  t.after(tmp.cleanup);
  let busy = true;
  const videos = {
    [ID]: { id: ID, durationSec: 2 },
    [OTHER]: { id: OTHER, durationSec: 2 },
  };
  previews.init(tmp.cfg, () => ({ videos }), { shouldWait: () => busy });
  t.mock.method(media, 'resolvePath', async () => ({ file: 'source.mp4' }));

  let spawned;
  const killed = [];
  let started = 0;
  const writing = new Promise((resolve) => { spawned = resolve; });
  t.mock.method(cp, 'spawn', (_cmd, args) => {
    fs.writeFileSync(args.at(-1), 'partial sprite');
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    child.kill = () => {
      killed.push(child);
      queueMicrotask(() => child.emit('close', 1));
    };
    if (++started === 2) spawned();
    return child;
  });

  assert.equal(previews.request(ID), false);
  busy = false;
  const job = previews.request(ID);
  await writing;
  assert.equal(previews.request(OTHER), false);
  busy = true;
  await previews.cancel();
  assert.equal(await job, false);
  assert.equal(killed.length, 2);
  assert.deepEqual(fs.readdirSync(tmp.cfg.previewsDir), []);
});
