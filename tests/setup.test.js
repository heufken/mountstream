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

test('local setup checks, indexes and streams without rclone; settings persist separately', { skip: process.platform !== 'win32', timeout: 9000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-setup-'));
  const source = path.join(root, 'local private media');
  fs.mkdirSync(source);
  const content = Buffer.from('synthetic test media');
  fs.writeFileSync(path.join(source, 'private clip.mp4'), content);
  for (const name of ['lib', 'server.js']) fs.cpSync(path.join(__dirname, '..', name), path.join(root, name), { recursive: true });
  const basePort = await freePort();
  const base = 'http://127.0.0.1:' + basePort;
  const cfgFile = path.join(root, 'config.json');
  const initial = {
    port: basePort, rcPort: basePort === 47832 ? 47833 : 47832, sourceMode: '',
    rclonePath: 'missing-rclone', ffmpegPath: 'missing-ffmpeg', ffprobePath: 'missing-ffprobe',
    scanRetryDelayMs: 0,
  };
  fs.writeFileSync(cfgFile, JSON.stringify(initial));
  let child;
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
    return signedIn.headers.get('set-cookie').split(';')[0];
  }
  let cookie = await launch();
  const request = (p, method = 'GET', data, extra) => fetch(base + p, {
    method, headers: { Cookie: cookie, 'X-Archive': '1', 'Content-Type': 'application/json', ...extra },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  assert.equal((await fetch(base + '/api/settings')).status, 401);
  const unconfigured = await (await request('/api/settings')).json();
  assert.equal(unconfigured.configured, false);
  assert.equal((await request('/api/settings', 'PATCH', { prefs: { blur: true } }, { Origin: 'https://example.invalid' })).status, 403);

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
  cookie = await launch();
  const reopened = await (await request('/api/settings')).json();
  assert.equal(reopened.active.browserMode, 'system');
  assert.equal(reopened.nextLaunchRequired, false);
  assert.equal(reopened.prefs.hoverScrub, true);
  assert.equal(reopened.prefs.autoplayNext, false);
});
