'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { contentId } = require('../lib/util');

async function until(check) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(30);
  }
  assert.fail('Archive did not reach the expected state');
}

async function freePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  listener.close();
  await once(listener, 'close');
  return port;
}

function archiveFixture(t, root, port) {
  for (const name of ['lib', 'server.js']) fs.cpSync(path.join(__dirname, '..', name), path.join(root, name), { recursive: true });
  const base = 'http://127.0.0.1:' + port;
  let child;
  let cookie;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  t.after(async () => { await stop(); fs.rmSync(root, { recursive: true, force: true }); });
  async function launch() {
    child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true, stdio: 'ignore' });
    await until(async () => (await fetch(base + '/api/hello').catch(() => null))?.ok);
    const key = fs.readFileSync(path.join(root, 'data', 'launch.key'), 'utf8');
    const signedIn = await fetch(base + '/launch?k=' + encodeURIComponent(key), { redirect: 'manual' });
    assert.equal(signedIn.status, 302);
    cookie = signedIn.headers.get('set-cookie').split(';')[0];
  }
  const request = (p, method = 'GET', data, extra) => fetch(base + p, {
    method, headers: { Cookie: cookie, 'X-Archive': '1', 'Content-Type': 'application/json', ...extra },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { base, launch, request, stop };
}

test('local setup checks, indexes and streams without rclone; settings persist separately', { skip: process.platform !== 'win32', timeout: 9000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-setup-'));
  const source = path.join(root, 'local private media');
  fs.mkdirSync(source);
  const content = Buffer.from('synthetic test media');
  fs.writeFileSync(path.join(source, 'private clip.mp4'), content);
  const basePort = await freePort();
  const { base, launch, request, stop } = archiveFixture(t, root, basePort);
  const cfgFile = path.join(root, 'config.json');
  const initial = {
    port: basePort, rcPort: basePort === 47832 ? 47833 : 47832, sourceMode: '',
    rclonePath: 'missing-rclone', ffmpegPath: 'missing-ffmpeg', ffprobePath: 'missing-ffprobe',
    scanRetryDelayMs: 0,
  };
  fs.writeFileSync(cfgFile, JSON.stringify(initial));
  await launch();
  assert.equal((await fetch(base + '/api/settings')).status, 401);
  const unconfigured = await (await request('/api/settings')).json();
  assert.equal(unconfigured.configured, false);
  assert.equal((await request('/api/settings', 'PATCH', { prefs: { blur: true } }, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await fetch(base + '/api/settings/browse-folder', { method: 'POST' })).status, 401);
  assert.equal((await request('/api/settings/browse-folder')).status, 405);
  assert.equal((await request('/api/settings/browse-folder', 'POST', undefined, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await request('/api/settings/browse-folder', 'POST', undefined, { 'X-Archive': '' })).status, 403);

  const missing = { sourceMode: 'local', sourceRoot: path.join(root, 'missing') };
  const rejected = await request('/api/settings', 'PATCH', { machine: missing });
  assert.equal(rejected.status, 400);
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).sourceMode, '');
  const checked = await (await request('/api/settings/check', 'POST', { sourceMode: 'local', sourceRoot: source })).json();
  assert.ok(checked.checks.some((row) => row.key === 'sourceRoot' && row.level === 'ok'));
  assert.equal((await request('/api/settings', 'PATCH', { machine: { sourceMode: 'local', sourceRoot: source } })).status, 200);

  let library;
  await until(async () => {
    library = await (await request('/api/library')).json();
    return library.scannedAt > 0 && library.videos.length === 1;
  });
  const media = await request('/media/' + library.videos[0].id);
  assert.equal(media.status, 200);
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), content);
  const status = await (await request('/api/status')).json();
  assert.equal(status.mount.state, 'local');

  const saved = await request('/api/settings', 'PATCH', { machine: { browserMode: 'system' }, prefs: { hoverScrub: true, autoplayNext: false } });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).nextLaunchRequired, true);
  assert.equal((await (await request('/api/previews')).json()).enabled, true);
  const support = await (await request('/api/diagnostics')).text();
  assert.equal(JSON.parse(support).source, 'local');
  assert.doesNotMatch(support, /private|missing-rclone|launch\.key/);

  await stop();
  await launch();
  const reopened = await (await request('/api/settings')).json();
  assert.equal(reopened.active.browserMode, 'system');
  assert.equal(reopened.nextLaunchRequired, false);
  assert.equal(reopened.prefs.hoverScrub, true);
  assert.equal(reopened.prefs.autoplayNext, false);
});

test('older catalog waits for an explicit upgrade choice before publishing', { skip: process.platform !== 'win32', timeout: 9000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-upgrade-'));
  const port = await freePort();
  const { launch, request } = archiveFixture(t, root, port);
  const source = path.join(root, 'videos');
  const data = path.join(root, 'data');
  const thumbs = path.join(root, 'thumbs');
  for (const dir of [source, data, thumbs]) fs.mkdirSync(dir);
  const cfg = { sourceMode: 'local', sourceRoot: source, port, rcPort: port === 47832 ? 47833 : 47832,
    ffmpegPath: 'missing-ffmpeg', ffprobePath: 'missing-ffprobe', scanRetryDelayMs: 0 };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg));

  const rel = 'clip.mp4';
  const clip = path.join(source, rel);
  fs.writeFileSync(clip, 'older catalog test media');
  const { size, mtimeMs: modified } = fs.statSync(clip);
  const mtimeMs = Math.round(modified);
  const id = await contentId(clip, size);
  fs.writeFileSync(path.join(thumbs, id + '.jpg'), 'existing thumbnail');
  const old = {
    version: 1, root: source, scannedAt: 1,
    fileIndex: { [rel]: { id, size, mtimeMs } },
    videos: { [id]: { id, name: 'clip', size, durationSec: 21, hasThumb: true, paths: [{ rel, ext: 'mp4', mtimeMs }] } },
  };
  const file = path.join(data, 'library.json');
  const original = JSON.stringify(old);
  fs.writeFileSync(file, original);

  await launch();
  const getStatus = async () => (await request('/api/status')).json();
  await until(async () => (await getStatus()).mount.state === 'local');
  assert.deepEqual((await getStatus()).catalogUpgrade, { kind: 'local', source });
  assert.deepEqual((await (await request('/api/library')).json()).videos, []);
  assert.equal((await request('/api/rescan', 'POST')).status, 409);
  assert.equal((await request('/api/rescan?legacy=typo', 'POST')).status, 400);
  assert.equal(fs.readFileSync(file, 'utf8'), original);

  assert.equal((await request('/api/rescan?legacy=reuse', 'POST')).status, 202);
  await until(async () => (await getStatus()).scan.state === 'done');
  assert.equal((await getStatus()).catalogUpgrade, null);
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(catalog.sourceKey);
  assert.equal(catalog.videos[id].durationSec, 21);
  assert.equal((await request('/api/rescan?legacy=rebuild', 'POST')).status, 409);
});

test('unreadable curation is unavailable, not an empty state or backup', { timeout: 9000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-state-read-'));
  const port = await freePort();
  const { launch, request, stop } = archiveFixture(t, root, port);
  const file = path.join(root, 'data', 'state.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    port, rcPort: port === 47832 ? 47833 : 47832, sourceMode: '',
  }));
  await launch();
  for (const route of ['/api/state', '/api/state/export']) {
    const response = await request(route);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /restore a backup, then restart/i);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), '{');

  await stop();
  const restored = { items: {}, savedSearches: [{ name: 'Favorites', q: 'is:fav' }] };
  fs.writeFileSync(file, JSON.stringify(restored));
  await launch();
  const response = await request('/api/state');
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).savedSearches, restored.savedSearches);
});
