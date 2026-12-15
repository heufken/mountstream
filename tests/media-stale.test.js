'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const media = require('../lib/media');
const previews = require('../lib/previews');

const ID = '0123456789abcdef';

test('an in-flight stat cannot resolve a source after its drive moved or was removed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-media-move-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'clip.mp4');
  fs.writeFileSync(file, 'a');
  const entry = { sourceId: 'first', rel: 'clip.mp4', mtimeMs: Math.round(fs.statSync(file).mtimeMs) };
  const video = { id: ID, paths: [entry], size: 1 };
  let currentRoot;
  media.init({}, () => ({ videos: { [ID]: video } }), { rootFor: () => currentRoot });
  for (const replacement of [null, path.join(root, 'other')]) {
    currentRoot = root;
    const resolving = media.resolvePath(video, 'first:clip.mp4');
    currentRoot = replacement;
    assert.equal(await resolving, null);
  }
});

test('stale copies are skipped and unavailable media and previews ask for a rescan', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-media-stale-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = path.join(root, 'first.mp4');
  const second = path.join(root, 'second.mp4');
  const firstTime = new Date('2025-01-01T00:00:00Z');
  const secondTime = new Date('2025-02-01T00:00:00Z');
  fs.writeFileSync(first, 'a');
  fs.writeFileSync(second, 'a');
  fs.utimesSync(first, firstTime, firstTime);
  fs.utimesSync(second, secondTime, secondTime);
  const video = {
    id: ID, size: fs.statSync(first).size, durationSec: 10,
    paths: [first, second].map((file) => ({
      rel: path.basename(file), ext: 'mp4', mtimeMs: Math.round(fs.statSync(file).mtimeMs),
    })),
  };
  const cfg = { sourceRoot: root, previewsDir: path.join(root, 'previews'), hoverScrub: true };
  const library = () => ({ videos: { [ID]: video } });
  media.init(cfg, library);
  previews.init(cfg, library);

  fs.writeFileSync(first, 'b');
  fs.utimesSync(first, secondTime, secondTime);
  assert.equal((await media.resolvePath(video)).file, second, 'skip a same-size copy with a changed mtime');
  assert.equal(await media.resolvePath(video, 'first.mp4'), null, 'do not fall back from an explicitly selected stale copy');

  fs.writeFileSync(second, 'bb');
  fs.utimesSync(second, secondTime, secondTime);
  assert.equal(await media.resolvePath(video, 'second.mp4'), null, 'reject a changed size even with the same mtime');

  let status;
  let body;
  const res = {
    writeHead(code) { status = code; },
    end(data) { body = JSON.parse(data); },
  };
  const attempt = randomUUID();
  await media.serve({ method: 'HEAD', headers: {} }, res, new URL('http://127.0.0.1/media/' + ID + '?attempt=' + attempt), ID);
  assert.equal(status, 404);
  assert.equal(media.playbackFailure(attempt), null, 'a stale copy is not a temporary read failure');
  assert.match(body.error, /Rescan/);
  assert.equal(await previews.request(ID), false);
  assert.match(previews.status().detail, /Rescan/);
  assert.deepEqual(fs.readdirSync(cfg.previewsDir), []);
});
