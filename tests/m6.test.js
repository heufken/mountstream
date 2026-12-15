// Archive · tests/m6.test.js · added in M6
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { randomUUID } = require('node:crypto');

const media = require('../lib/media');

const ID = '0123456789abcdef';

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-m6-'));
  return {
    dir,
    cfg: { sourceRoot: dir, ffmpegPath: 'ffmpeg' },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

function videoFor(root, rel, ext) {
  const stats = fs.statSync(path.join(root, rel));
  return {
    id: ID, name: 'sample', size: stats.size, durationSec: 2,
    paths: [{ rel, ext, mtimeMs: Math.round(stats.mtimeMs) }],
  };
}

function httpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      await handler(req, res, url);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        base: 'http://127.0.0.1:' + server.address().port,
        close() { return new Promise((done) => server.close(done)); },
      });
    });
  });
}

test('parseRange handles open, suffix, clamped and invalid ranges', () => {
  assert.equal(media.parseRange(null, 1000), null);
  assert.deepEqual(media.parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(media.parseRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(media.parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  assert.deepEqual(media.parseRange('bytes=900-2000', 1000), { start: 900, end: 999 });
  assert.deepEqual(media.parseRange('bytes=1000-', 1000), { invalid: true });
  assert.deepEqual(media.parseRange('bytes=9-2', 1000), { invalid: true });
  assert.deepEqual(media.parseRange('bytes=0-1,4-5', 1000), { invalid: true });
});

test('resolvePath falls back only without an explicit catalog path', async (t) => {
  const tmp = tempRoot();
  t.after(tmp.cleanup);
  const sourceRoot = path.join(tmp.dir, 'source');
  fs.mkdirSync(sourceRoot);

  const good = path.join(sourceRoot, 'good.mp4');
  fs.writeFileSync(good, 'x');
  fs.writeFileSync(path.join(sourceRoot, 'unindexed.mp4'), 'x');
  const stats = fs.statSync(good);
  const video = {
    id: ID,
    size: stats.size,
    paths: [
      { rel: 'missing.mp4', ext: 'mp4' },
      { rel: 'good.mp4', ext: 'mp4', mtimeMs: Math.round(stats.mtimeMs) },
    ],
  };
  media.init({ ...tmp.cfg, sourceRoot }, () => ({ videos: { [ID]: video } }));
  assert.equal((await media.resolvePath(video)).file, good);
  assert.equal((await media.resolvePath(video, 'good.mp4')).file, good);
  assert.equal(await media.resolvePath(video, 'missing.mp4'), null, 'do not fall back from an unreachable copy');
  assert.equal(await media.resolvePath(video, 'unindexed.mp4'), null, 'do not resolve a path outside the roster');
  assert.equal(await media.resolvePath({ id: ID, paths: [] }), null);

  const outside = path.join(tmp.dir, 'outside.mp4');
  fs.writeFileSync(outside, 'x');
  const evil = { ...video, paths: videoFor(tmp.dir, 'outside.mp4', 'mp4').paths };
  evil.paths[0].rel = '..' + path.sep + evil.paths[0].rel;
  assert.equal(await media.resolvePath(evil), null);
});

test('media serves byte ranges and rejects unsatisfiable ones', async (t) => {
  const tmp = tempRoot();
  t.after(tmp.cleanup);

  const body = Buffer.alloc(1000);
  for (let i = 0; i < body.length; i++) body[i] = i % 251;
  fs.writeFileSync(path.join(tmp.dir, 'clip.mp4'), body);
  const video = videoFor(tmp.dir, 'clip.mp4', 'mp4');

  const srv = await httpServer((req, res, url) => media.serve(req, res, url, ID));
  t.after(() => srv.close());
  media.init(tmp.cfg, () => ({ videos: { [ID]: video } }));

  const full = await fetch(srv.base + '/media/' + ID);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('content-disposition'), null, 'normal playback stays inline');
  assert.equal((await full.arrayBuffer()).byteLength, 1000);

  const part = await fetch(srv.base + '/media/' + ID, { headers: { Range: 'bytes=100-199' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 100-199/1000');
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), body.subarray(100, 200));

  const suffix = await fetch(srv.base + '/media/' + ID, { headers: { Range: 'bytes=-10' } });
  assert.equal(suffix.status, 206);
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), body.subarray(990));

  const bad = await fetch(srv.base + '/media/' + ID, { headers: { Range: 'bytes=1000-' } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-range'), 'bytes */1000');

  const head = await fetch(srv.base + '/media/' + ID, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '1000');
});

test('media selects an encoded copy across catalog reordering and rejects a removed row', async (t) => {
  const tmp = tempRoot();
  t.after(tmp.cleanup);
  const copy = path.join('copies', 'clip + & %.mp4');
  fs.mkdirSync(path.join(tmp.dir, 'copies'));
  fs.writeFileSync(path.join(tmp.dir, copy), 'picked');
  fs.writeFileSync(path.join(tmp.dir, 'other.mp4'), 'second');
  const video = videoFor(tmp.dir, copy, 'mp4');
  video.paths.push(...videoFor(tmp.dir, 'other.mp4', 'mp4').paths);

  const srv = await httpServer((req, res, url) => media.serve(req, res, url, ID));
  t.after(() => srv.close());
  media.init(tmp.cfg, () => ({ videos: { [ID]: video } }));
  const url = srv.base + '/media/' + ID + '?copy=' + encodeURIComponent(copy);

  video.paths.reverse();
  const selected = await fetch(url);
  assert.equal(selected.status, 200);
  assert.equal(await selected.text(), 'picked');

  video.paths.pop();
  const removed = await fetch(url);
  assert.equal(removed.status, 404);
  assert.match((await removed.json()).error, /Rescan/);
  const defaultCopy = await fetch(srv.base + '/media/' + ID);
  assert.equal(defaultCopy.status, 200);
  assert.equal(await defaultCopy.text(), 'second');
});

test('downloads the exact original copy with a UTF-8 filename and byte ranges', async (t) => {
  const tmp = tempRoot();
  t.after(tmp.cleanup);
  const name = "Café + 100% (director's cut).ts";
  const copy = path.join('copies', name);
  const body = Buffer.from([0x47, 0xff, 0x00, 0x13, 0x80]);
  fs.mkdirSync(path.join(tmp.dir, 'copies'));
  fs.writeFileSync(path.join(tmp.dir, copy), body);
  fs.writeFileSync(path.join(tmp.dir, 'other.ts'), Buffer.alloc(body.length));
  const video = videoFor(tmp.dir, 'other.ts', 'ts');
  video.paths.push(...videoFor(tmp.dir, copy, 'ts').paths);
  const srv = await httpServer((req, res, url) => media.serve(req, res, url, ID));
  t.after(() => srv.close());
  media.init(tmp.cfg, () => ({ videos: { [ID]: video } }));
  const url = srv.base + '/media/' + ID + '?download=1&copy=' + encodeURIComponent(copy);
  const disposition = "attachment; filename*=UTF-8''Caf%C3%A9%20%2B%20100%25%20%28director%27s%20cut%29.ts";

  const full = await fetch(url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-disposition'), disposition);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), body);

  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-disposition'), disposition);
  assert.equal(head.headers.get('content-length'), String(body.length));
  assert.equal(await head.text(), '');

  const part = await fetch(url, { headers: { Range: 'bytes=2-' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-disposition'), disposition);
  assert.equal(part.headers.get('content-range'), 'bytes 2-4/5');
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), body.subarray(2));

  const bad = await fetch(url, { headers: { Range: 'bytes=5-' } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-disposition'), null);

  fs.unlinkSync(path.join(tmp.dir, copy));
  const missing = await fetch(url);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('content-disposition'), null);
  assert.match((await missing.json()).error, /Rescan/);
});

test('remuxArgs copies video and encodes audio to AAC', () => {
  const args = media.remuxArgs({}, 'X:\\a.ts', 42);
  const line = args.join(' ');
  assert.match(line, /-ss 42/);
  assert.match(line, /-c:v copy/);
  assert.match(line, /-c:a aac/);
  assert.match(line, /-movflags frag_keyframe\+empty_moov\+default_base_moof/);
  assert.equal(args[args.length - 1], 'pipe:1');
});

test('remux never advertises a clean EOF when ffmpeg fails after output', { timeout: 3000 }, async (t) => {
  const tmp = tempRoot();
  t.after(tmp.cleanup);
  fs.writeFileSync(path.join(tmp.dir, 'sample.ts'), 'source');
  const video = videoFor(tmp.dir, 'sample.ts', 'ts');
  const server = await httpServer((req, res, url) => media.remux(req, res, url, ID));
  t.after(() => { media.stop(); return server.close(); });
  media.init(tmp.cfg, () => ({ videos: { [ID]: video } }));
  let child;
  t.mock.method(cp, 'spawn', () => {
    child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    child.stdout.write('partial mp4');
    return child;
  });

  for (const [reason, expected] of [['Unsupported codec', 'failed'], ['Input/output error', 'transient']]) {
    const attempt = randomUUID();
    const res = await fetch(`${server.base}/remux/${ID}?attempt=${attempt}`);
    assert.equal(res.status, 200);
    const body = res.arrayBuffer();
    const ended = once(child.stdout, 'end');
    child.stderr.end(reason);
    child.stdout.end();
    await ended;
    child.emit('close', 1);
    await assert.rejects(body, /terminated|aborted|network/i);
    assert.equal(media.playbackFailure(attempt), expected);
  }
});

test('remux streams fragmented MP4 from a .ts file', async (t) => {
  const probe = cp.spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  if (probe.status !== 0) {
    t.skip('ffmpeg not available');
    return;
  }

  const tmp = tempRoot();
  t.after(tmp.cleanup);
  const sample = path.join(tmp.dir, 'sample.ts');
  const gen = cp.spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-f', 'mpegts', sample,
  ], { windowsHide: true });
  assert.equal(gen.status, 0, String(gen.stderr));

  const video = videoFor(tmp.dir, 'sample.ts', 'ts');
  const srv = await httpServer((req, res, url) => media.remux(req, res, url, ID));
  t.after(() => { media.stop(); return srv.close(); });
  media.init(tmp.cfg, () => ({ videos: { [ID]: video } }));

  const res = await fetch(srv.base + '/remux/' + ID + '?start=0&copy=sample.ts');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /video\/mp4/);
  const out = Buffer.from(await res.arrayBuffer());
  assert.ok(out.length > 1000, 'expected a non-trivial MP4 stream');
  assert.equal(out.subarray(4, 8).toString('ascii'), 'ftyp');

  const missing = await fetch(srv.base + '/remux/' + ID + '?start=0&copy=removed.ts');
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /Rescan/);
});
