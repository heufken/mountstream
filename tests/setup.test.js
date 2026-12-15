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
const { loadConfig } = require('../lib/config');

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
  const send = (p, method, body, extra) => fetch(base + p, {
    method, headers: { Cookie: cookie, 'X-Archive': '1', 'Content-Type': 'application/json', ...extra },
    body, duplex: 'half',
  });
  const request = (p, method = 'GET', data, extra) => send(p, method, JSON.stringify(data), extra);
  return { base, launch, request, send, stop };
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

  const browse = (folder) => request('/api/settings/browse-folder', 'POST', { folder });
  const drives = await (await browse('')).json();
  assert.ok(drives.folders.some((drive) => drive.path === path.parse(root).root));
  const nested = ['Album 10', 'Album 2', '春 & summer'];
  for (const dir of nested) fs.mkdirSync(path.join(source, dir));
  const directories = await (await browse(source)).json();
  assert.equal(directories.folder, source);
  assert.equal(directories.parent, root);
  assert.deepEqual(directories.folders.map(({ name }) => name).sort(), [...nested].sort());
  assert.ok(directories.folders.findIndex((d) => d.name === 'Album 2') < directories.folders.findIndex((d) => d.name === 'Album 10'));
  const leaf = await (await browse(directories.folders[0].path)).json();
  assert.deepEqual(leaf.folders, []);
  assert.equal(leaf.parent, source);
  for (const input of [1, null, '..', '\\\\?\\C:\\', 'C:\\test\0x']) assert.equal((await browse(input)).status, 400);
  for (const input of ['private clip.mp4', 'deleted']) assert.equal((await browse(path.join(source, input))).status, 404);
  assert.equal((await browse(root)).status, 200);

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

test('folder scans accept only an indexed folder and never pick up changes in a sibling', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-folder-scan-'));
  const port = await freePort();
  const { launch, request } = archiveFixture(t, root, port);
  const sourceRoot = path.join(root, 'media');
  const folder = 'Spring & 夏';
  fs.mkdirSync(path.join(sourceRoot, folder), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, folder, 'one.mp4'), 'sample');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    sourceMode: 'local', sourceRoot, port, rcPort: port === 47832 ? 47833 : 47832,
    ffmpegPath: 'missing-ffmpeg', ffprobePath: 'missing-ffprobe', scanRetryDelayMs: 0,
  }));
  await launch();
  const status = async () => (await request('/api/status')).json();
  await until(async () => (await status()).scan.state === 'done');
  const { libraryRevision, sources: [source] } = await status();
  const scope = { sourceId: source.id, folder };
  const url = '/api/rescan/folder';
  fs.writeFileSync(path.join(sourceRoot, 'ignored.mp4'), 'sibling');
  fs.copyFileSync(path.join(sourceRoot, folder, 'one.mp4'), path.join(sourceRoot, folder, 'two.mp4'));
  assert.equal((await request(url, 'GET')).status, 405);
  assert.equal((await request(url, 'POST', scope, { 'X-Archive': '' })).status, 403);
  for (const data of [null, {}, { ...scope, folder: '..' }, { ...scope, sourceId: 'missing' }]) {
    assert.equal((await request(url, 'POST', data)).status, 400);
  }
  assert.equal((await request(url + '?legacy=rebuild', 'POST', scope)).status, 400);
  assert.equal((await status()).libraryRevision, libraryRevision);
  assert.equal((await request(url, 'POST', scope)).status, 202);
  // Identified copies can advance the visible revision before the scan commits.
  await until(async () => (await status()).scan.state === 'done');
  const result = await status();
  assert.ok(result.libraryRevision > libraryRevision);
  assert.equal(result.scan.scoped, true);
  assert.equal(result.scan.addedFiles, 1);
  const { videos } = await (await request('/api/library')).json();
  assert.deepEqual(videos.map((v) => v.paths.map((p) => p.rel)), [[folder + '\\one.mp4', folder + '\\two.mp4']]);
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
  assert.equal((await request('/api/settings', 'PATCH', { machine: { sources: [] } })).status, 409);
  assert.equal((await request('/api/settings', 'PATCH', { machine: { browserMode: 'system' } })).status, 200);
  assert.equal(fs.readFileSync(file, 'utf8'), original);

  assert.equal((await request('/api/rescan?legacy=reuse', 'POST')).status, 202);
  await until(async () => (await getStatus()).scan.state === 'done');
  assert.equal((await getStatus()).catalogUpgrade, null);
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(catalog.version, 2);
  assert.ok(catalog.sources[catalog.videos[id].paths[0].sourceId].fileIndex[rel]);
  assert.equal(catalog.videos[id].durationSec, 21);
  assert.equal((await request('/api/rescan?legacy=rebuild', 'POST')).status, 409);
});

test('local sources preserve catalog identity through promotion, disable, outage and removal', { timeout: 15000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-sources-'));
  const port = await freePort();
  const { launch, request, stop } = archiveFixture(t, root, port);
  const a = path.join(root, 'first');
  const b = path.join(root, 'second');
  for (const dir of [a, b]) fs.mkdirSync(dir);
  const fixture = { sourceMode: 'local' };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    port, rcPort: port === 47832 ? 47833 : 47832,
    sources: [{ ...fixture, sourceRoot: a }, { ...fixture, sourceRoot: b }],
    rclonePath: 'must-not-use-rclone', ffmpegPath: 'missing-ffmpeg', ffprobePath: 'missing-ffprobe',
    scanRetryDelayMs: 0,
  }));

  const sameName = 'same.mp4';
  const stamp = new Date('2024-01-01T00:00:00Z');
  for (const [dir, contents] of [[a, 'aaaa'], [b, 'bbbb']]) {
    const file = path.join(dir, sameName);
    fs.writeFileSync(file, contents);
    fs.utimesSync(file, stamp, stamp);
    fs.writeFileSync(path.join(dir, 'shared.mp4'), 'same content');
  }
  const aContent = await contentId(path.join(a, sameName), 4);
  const bContent = await contentId(path.join(b, sameName), 4);
  const shared = await contentId(path.join(a, 'shared.mp4'), 12);
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data', 'state.json'), JSON.stringify({ items: { [aContent]: { fav: true } } }));
  const get = async (route) => (await request(route)).json();
  const status = () => get('/api/status');
  const library = () => get('/api/library');
  const setSources = async (sources) => {
    const saved = await request('/api/settings', 'PATCH', { machine: { sources } });
    assert.equal(saved.status, 200, await saved.clone().text());
    const { active, saved: onDisk, sourceRevision } = await saved.json();
    assert.deepEqual(active.sources, onDisk.sources);
    assert.deepEqual(active.sources.map((s) => s.sourceRoot), sources.map((s) => s.sourceRoot));
    assert.equal((await status()).sourceRevision, sourceRevision);
  };
  const copyRoute = (id, copy) => '/media/' + id + '?copy=' + encodeURIComponent(copy);

  await launch();
  await until(async () => (await status()).scan.state === 'done');
  const { active } = await get('/api/settings');
  const [first, second] = active.sources;
  const catalog = () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'library.json'), 'utf8'));
  const scannedAt = catalog().sources[first.id].scannedAt;
  let videos = (await library()).videos;
  assert.deepEqual(videos.find((v) => v.id === aContent).paths.map((p) => p.sourceId), [first.id]);
  assert.deepEqual(videos.find((v) => v.id === bContent).paths.map((p) => p.sourceId), [second.id]);
  const copies = videos.find((v) => v.id === shared).paths;
  assert.deepEqual(copies.map((p) => p.sourceId), [first.id, second.id]);
  assert.notEqual(copies[0].copy, copies[1].copy);
  const explicit = await request(copyRoute(shared, copies[1].copy));
  assert.equal(explicit.status, 200);
  assert.equal(await explicit.text(), 'same content');

  const revision = (await status()).sourceRevision;
  const processId = (await status()).pid;
  await setSources([second, first]);
  assert.deepEqual((await library()).videos.find((v) => v.id === shared).paths.map((p) => p.sourceId), [second.id, first.id]);
  assert.deepEqual((await library()).locations, [{ id: second.id, label: b }, { id: first.id, label: a }]);
  assert.equal((await request('/api/settings', 'PATCH', { machine: { sources: [] }, sourceRevision: revision })).status, 409);
  assert.equal((await status()).sources.length, 2);
  await setSources([first, second]);
  assert.equal((await library()).videos.find((v) => v.id === shared).paths[0].sourceId, first.id);
  await setSources([second, { ...first, enabled: false }]);
  assert.deepEqual((await library()).locations, [{ id: second.id, label: b }]);
  assert.deepEqual((await library()).videos.find((v) => v.id === shared).paths.map((p) => p.sourceId), [second.id]);
  assert.equal(catalog().sources[first.id].scannedAt, scannedAt);
  assert.equal((await request(copyRoute(shared, copies[0].copy))).status, 404);

  fs.writeFileSync(path.join(a, 'while disabled.mp4'), 'added offline');
  await setSources([first, second]);
  await until(async () => (await status()).scan.state === 'done');
  assert.equal((await status()).scan.addedFiles, 1);
  assert.ok((await library()).videos.some((v) => v.name === 'while disabled'));
  assert.deepEqual((await library()).videos.find((v) => v.id === shared).paths.map((p) => p.sourceId), [first.id, second.id]);
  await setSources([first, second].map((s) => ({ ...s, enabled: false })));
  assert.equal((await status()).mount.state, 'disabled');
  assert.deepEqual((await library()).videos, []);
  assert.equal((await request('/api/rescan', 'POST')).status, 409);
  assert.equal((await request('/media/' + shared)).status, 404);
  await setSources([first, second]);
  await until(async () => (await status()).scan.state === 'done');
  assert.equal((await status()).scan.addedFiles, 0);

  fs.renameSync(b, b + '-offline');
  fs.unlinkSync(path.join(a, sameName));
  fs.writeFileSync(path.join(a, 'new.mp4'), 'new content');
  assert.equal((await request('/api/rescan', 'POST')).status, 202);
  await until(async () => (await status()).scan.state === 'error');
  videos = (await library()).videos;
  assert.ok(videos.some((v) => v.name === 'new'));
  assert.ok(!videos.some((v) => v.id === aContent));
  assert.ok(videos.some((v) => v.id === bContent));
  assert.equal((await request(copyRoute(shared, copies[1].copy))).status, 404);
  assert.equal((await request('/media/' + shared)).status, 200);

  assert.equal((await status()).mount.offline, 1);
  await setSources([first, { ...second, enabled: false }]);
  const offline = await request('/api/settings', 'PATCH', { machine: { sources: [first, second] } });
  assert.equal(offline.status, 400);
  assert.deepEqual((await library()).locations, [{ id: first.id, label: a }]);
  assert.ok(catalog().sources[second.id].scannedAt);
  await setSources([first]);
  assert.ok(!(await library()).videos.some((v) => v.id === bContent));
  assert.equal(catalog().sources[second.id], undefined);
  await setSources([]);
  assert.equal((await status()).pid, processId);
  assert.equal((await status()).configured, false);
  assert.deepEqual((await library()).videos, []);
  assert.deepEqual(catalog().sources, {});
  assert.equal((await get('/api/state')).items[aContent].fav, true);

  fs.renameSync(b + '-offline', b);
  await setSources([second]);
  await until(async () => (await status()).scan.state === 'done');
  assert.equal((await status()).scan.addedFiles, 2);
  await setSources([second, first]);
  await until(async () => (await status()).scan.state === 'done');
  assert.equal((await status()).scan.addedFiles, 3);
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  await setSources([second, first, { ...fixture, sourceRoot: empty }]);
  await until(async () => (await status()).scan.state === 'done');
  assert.equal((await status()).scan.addedFiles, 0);
  assert.equal((await status()).scan.firstScan, true);
  assert.equal((await status()).scan.filesFound, 0);
  assert.equal((await library()).locations.at(-1).label, empty);
  await setSources([second, first]);
  assert.equal((await status()).pid, processId);
  await stop();
  await launch();
  await until(async () => (await status()).mount.detail === '2 of 2 sources ready');
  assert.deepEqual((await library()).videos.find((v) => v.id === shared).paths.map((p) => p.sourceId), [second.id, first.id]);
  assert.equal((await get('/api/state')).items[aContent].fav, true);
});

function savedIndex(root, sourceId, files, durationMs = 100, copies = false) {
  const fileIndex = {};
  const videos = {};
  for (let i = 1; i <= files; i++) {
    const rel = `movie-${i}.mp4`;
    const id = (copies ? 1 : i).toString(16).padStart(16, '0');
    fileIndex[rel] = { id, size: 20, mtimeMs: 10 };
    videos[id] ??= { id, size: 20, name: rel, paths: [] };
    videos[id].paths.push({ rel, sourceId, mtimeMs: 10, ext: 'mp4' });
  }
  const scan = { state: 'done', startedAt: 1, finishedAt: durationMs + 1 };
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'library.json'), JSON.stringify({
    version: 2, sources: { [sourceId]: { fileIndex, scannedAt: scan.finishedAt, scan } }, videos,
  }));
}

test('expensive sources require current confirmation for disable, repoint and removal, including after restart', { timeout: 12000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-impact-'));
  const port = await freePort();
  const { launch, stop, request } = archiveFixture(t, root, port);
  const source = { sourceMode: 'local', sourceRoot: path.join(root, 'clips') };
  fs.mkdirSync(source.sourceRoot);
  const config = path.join(root, 'config.json');
  const original = JSON.stringify({ port, sources: [source] });
  fs.writeFileSync(config, original);
  const id = loadConfig(config).sources[0].id;
  for (const [files, duration, heavy, copies] of [
    [499, 299999, false, false], [500, 1, true, false], [1000, 1, true, true], [1, 300000, true, false],
  ]) {
    fs.writeFileSync(config, original);
    savedIndex(root, id, files, duration, copies);
    await launch();
    const status = async () => (await (await request('/api/status')).json()).sources[0];
    const { impact } = await status();
    assert.equal(impact.files, files);
    assert.equal(impact.videos, copies ? 1 : files);
    assert.equal(impact.durationMs, duration);
    assert.equal(impact.heavy, heavy);
    const change = (sources, confirmSource) => request('/api/settings', 'PATCH', { machine: { sources }, confirmSource });
    const disabled = [{ ...source, enabled: false }];
    if (heavy) {
      assert.equal((await change(disabled)).status, 409);
      assert.equal((await change([], 'old-confirmation')).status, 409);
      assert.equal((await change([{ ...source, sourceRoot: path.join(root, 'other') }])).status, 409);
      assert.equal(fs.readFileSync(config, 'utf8'), original);
    }
    assert.equal((await change(disabled, heavy ? impact.token : undefined)).status, 200);
    const after = await status();
    assert.equal(after.state, 'disabled');
    assert.equal(after.impact.files, files);
    if (heavy) assert.equal((await change([])).status, 409);
    assert.equal((await change([], after.impact.token)).status, 200);
    await stop();
  }
});

test('empty listing requires a fresh review; restore, retained re-add and undo never touch media or curation', { timeout: 12000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-review-'));
  const port = await freePort();
  const { base, launch, request, stop } = archiveFixture(t, root, port);
  const source = { sourceMode: 'local', sourceRoot: path.join(root, 'clips') };
  fs.mkdirSync(source.sourceRoot);
  const original = path.join(source.sourceRoot, 'example.mp4');
  fs.writeFileSync(original, 'sample media');
  const mediaId = await contentId(original, 12);
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data', 'state.json'), JSON.stringify({ items: { [mediaId]: { fav: true } } }));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ port, sources: [source],
    ffmpegPath: 'missing-ffmpeg', ffprobePath: 'missing-ffprobe', scanRetryDelayMs: 0 }));
  const get = async (url) => (await request(url)).json();
  const status = () => get('/api/status');
  const videos = async () => (await get('/api/library')).videos;
  const backups = () => get('/api/catalog/backups');
  const review = (token, action) => request('/api/catalog/review', 'POST', { token, action, sourceId: id });
  const restore = (list, name) => request('/api/catalog/restore', 'POST', {
    name, libraryRevision: list.libraryRevision, sourceRevision: list.sourceRevision,
  });
  await launch();
  await until(async () => (await status()).scan.state === 'done');
  const [{ id }] = (await status()).sources;
  const [video] = await videos();
  assert.equal((await fetch(base + '/api/catalog/backups')).status, 401);
  assert.equal((await request('/api/catalog/restore', 'POST', {}, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await request('/api/catalog/review')).status, 405);
  assert.equal((await review('bad', 'delete')).status, 400);
  const before = await backups();
  assert.equal((await restore(before, '../config.json')).status, 400);
  assert.equal((await request('/api/settings', 'PATCH', {
    machine: { sources: [] }, retainSourceId: 'different-source',
  })).status, 400);

  const remove = () => request('/api/settings', 'PATCH', { machine: { sources: [] }, retainSourceId: id });
  assert.equal((await remove()).status, 200);
  assert.deepEqual(await videos(), []);
  await stop();
  await launch();
  assert.deepEqual(await videos(), []);
  assert.equal((await request('/api/settings', 'PATCH', { machine: { sources: [source] } })).status, 200);
  await until(async () => (await status()).scan.state === 'done');
  assert.equal((await status()).scan.hashed, 0);
  assert.equal((await videos())[0].id, video.id);

  const hold = async () => {
    assert.equal((await request('/api/rescan', 'POST')).status, 202);
    await until(async () => (await status()).scan.state === 'review');
    const { review: pending } = (await status()).sources[0];
    assert.equal(pending.missing, 1);
    assert.equal(pending.found, 0);
    assert.equal((await videos())[0].id, video.id);
    return pending.token;
  };
  fs.renameSync(original, path.join(root, 'outside.mp4'));
  const first = await hold();
  await stop();
  await launch();
  const resumed = (await status()).sources[0].review;
  assert.equal(resumed.missing, 1);
  assert.equal((await review(first, 'apply')).status, 409);
  assert.equal((await review(resumed.token, 'keep')).status, 200);
  assert.equal((await status()).sources[0].review, null);
  const again = await hold();
  assert.equal((await review(first, 'apply')).status, 409);
  fs.renameSync(path.join(root, 'outside.mp4'), original);
  assert.equal((await review(again, 'apply')).status, 202);
  await until(async () => (await status()).scan.state === 'done');
  assert.equal((await videos())[0].id, video.id);
  assert.equal((await status()).scan.hashed, 0);
  fs.renameSync(original, path.join(root, 'outside.mp4'));
  const approved = await hold();
  const old = await backups();
  assert.equal((await review(approved, 'apply')).status, 202);
  await until(async () => (await status()).scan.state === 'done');
  assert.deepEqual(await videos(), []);
  const list = await backups();
  const snapshot = list.backups.find((item) => item.reason === 'prune');
  assert.equal((await restore(old, snapshot.name)).status, 409);
  const response = await restore(list, snapshot.name);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { restored: 1 });
  assert.equal((await videos())[0].id, video.id);
  const after = await backups();
  assert.equal((await restore(after, after.backups.find((item) => item.reason === 'restore').name)).status, 200);
  assert.deepEqual(await videos(), []);
  assert.equal(fs.readFileSync(path.join(root, 'outside.mp4'), 'utf8'), 'sample media');
  assert.equal((await get('/api/state')).items[mediaId].fav, true);
});

test('storage cleanup uses the previewed files only and discard cannot target an active or stale source', { timeout: 9000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-storage-api-'));
  const port = await freePort();
  const { base, launch, request } = archiveFixture(t, root, port);
  const source = { sourceMode: 'local', sourceRoot: path.join(root, 'media') };
  fs.mkdirSync(source.sourceRoot);
  const config = path.join(root, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ port, sources: [source] }));
  const id = loadConfig(config).sources[0].id;
  savedIndex(root, id, 1);
  const temp = path.join(root, 'data', 'state.json.456.tmp');
  const stale = () => { fs.writeFileSync(temp, 'abandoned'); fs.utimesSync(temp, 1, 1); };
  stale();
  const storage = async () => (await request('/api/storage')).json();
  const post = (action, body) => request('/api/storage/' + action, 'POST', body);
  const discard = (report) => post('discard', {
    sourceId: id, libraryRevision: report.libraryRevision, sourceRevision: report.sourceRevision,
  });
  await launch();
  await until(async () => (await storage()).lastCleanup > 0);
  assert.equal(fs.existsSync(temp), false);
  assert.equal((await fetch(base + '/api/storage')).status, 401);
  for (const name of ['open', 'clean', 'discard']) {
    const url = '/api/storage/' + name;
    assert.equal((await request(url)).status, 405);
    assert.equal((await request(url, 'POST', {}, { Origin: 'https://example.invalid' })).status, 403);
  }
  assert.equal((await post('clean', { path: config })).status, 400);
  const initial = await storage();
  assert.equal((await discard(initial)).status, 409);
  assert.equal(initial.bytes.catalog > 0, true);
  assert.equal(initial.bytes.backups > 0, true);
  assert.equal(initial.paused, false);
  stale();
  const plan = await storage();
  assert.deepEqual(plan.eligible.temporary, { files: 1, bytes: 9 });
  assert.equal(fs.existsSync(temp), true);
  assert.equal((await post('clean', { token: initial.token })).status, 409);
  const cleaned = await post('clean', { token: plan.token });
  assert.deepEqual(await cleaned.json(), { files: 1, bytes: 9, failed: 0 });
  assert.equal(fs.existsSync(temp), false);
  const removed = await request('/api/settings', 'PATCH', { machine: { sources: [] }, retainSourceId: id });
  assert.equal(removed.status, 200);
  const kept = await storage();
  assert.equal(kept.retained[0].label, source.sourceRoot);
  assert.equal(kept.retained[0].videos, 1);
  assert.equal((await discard(initial)).status, 409);
  assert.equal((await discard(kept)).status, 200);
  assert.deepEqual((await storage()).retained, []);
  assert.equal((await discard(kept)).status, 409);
  assert.equal(fs.existsSync(config), true);
  const catalog = JSON.parse(fs.readFileSync(path.join(root, 'data', 'library.json')));
  assert.deepEqual(catalog.sources, {});
  assert.deepEqual(catalog.videos, {});
});

test('an unwritable backup directory warns without preventing startup or pruning saved indexes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-storage-warning-'));
  const port = await freePort();
  const { launch, request } = archiveFixture(t, root, port);
  const source = { sourceMode: 'local', sourceRoot: path.join(root, 'media') };
  fs.mkdirSync(source.sourceRoot);
  const config = path.join(root, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ port, sources: [source] }));
  savedIndex(root, loadConfig(config).sources[0].id, 1);
  const data = path.join(root, 'data');
  const library = fs.readFileSync(path.join(data, 'library.json'));
  fs.writeFileSync(path.join(data, 'state.json'), '{"items":{}}');
  fs.writeFileSync(path.join(data, 'backups'), 'not a directory');
  await launch();
  const status = await (await request('/api/status')).json();
  assert.ok(status.storageWarnings.some((line) => /Library backup failed/.test(line)));
  assert.ok(status.storageWarnings.some((line) => /history backup failed/.test(line)));
  assert.equal((await request('/api/settings', 'PATCH', { machine: { sources: [] } })).status, 503);
  assert.deepEqual(fs.readFileSync(path.join(data, 'library.json')), library);
  assert.equal(JSON.parse(fs.readFileSync(config)).sources.length, 1);
  assert.equal((await (await request('/api/library')).json()).videos.length, 1);
});

test('unreadable catalog rejects a live source change without committing or discarding the working library', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-settings-failure-'));
  const port = await freePort();
  const { launch, request } = archiveFixture(t, root, port);
  const sourceRoot = path.join(root, 'original');
  fs.mkdirSync(sourceRoot);
  fs.writeFileSync(path.join(sourceRoot, 'kept.mp4'), 'kept');
  const config = JSON.stringify({ port, sources: [{ sourceMode: 'local', sourceRoot }],
    ffmpegPath: 'missing-ffmpeg', ffprobePath: 'missing-ffprobe', scanRetryDelayMs: 0 });
  const file = path.join(root, 'config.json');
  fs.writeFileSync(file, config);
  await launch();
  await until(async () => (await (await request('/api/status')).json()).scan.state === 'done');
  const catalog = path.join(root, 'data', 'library.json');
  const working = fs.readFileSync(catalog);
  fs.writeFileSync(catalog, '{');
  const remove = () => request('/api/settings', 'PATCH', { machine: { sources: [] } });
  assert.equal((await remove()).status, 500);
  assert.equal(fs.readFileSync(file, 'utf8'), config);
  assert.equal(fs.readFileSync(catalog, 'utf8'), '{');
  const [kept] = (await (await request('/api/library')).json()).videos;
  assert.equal(await (await request('/media/' + kept.id)).text(), 'kept');
  fs.writeFileSync(catalog, working);
  assert.equal((await remove()).status, 200);
  assert.equal((await (await request('/api/status')).json()).configured, false);
});

async function curationFixture(t, minBytes = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-state-import-'));
  const port = await freePort();
  const server = archiveFixture(t, root, port);
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    port, rcPort: port === 47832 ? 47833 : 47832, sourceMode: '',
  }));
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  const file = path.join(data, 'state.json');
  // Write repeated records directly so the fixture doesn't retain a second full export.
  const tags = Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0') + '界'.repeat(78));
  const item = JSON.stringify({ fav: true, tags, pos: 12.345 });
  const count = Math.floor(minBytes / (Buffer.byteLength(item) + 20)) + 1;
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, '{"version":1,"items":{');
    for (let i = 0; i < count; i++) {
      fs.writeSync(fd, (i ? ',' : '') + `"${i.toString(16).padStart(16, '0')}":${item}`);
    }
    fs.writeSync(fd, '},"savedSearches":[{"name":"Films","q":"films"}],"prefs":{"view":"list"}}');
  } finally {
    fs.closeSync(fd);
  }
  await server.launch();
  return { ...server, file, backups: path.join(data, 'backups') };
}

test('HTTP state export above 4 MiB restores unchanged, but regular patches stay bounded', async (t) => {
  const { request, send, file } = await curationFixture(t, 4 * 1024 * 1024);
  const exported = await request('/api/state/export');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition'), /archive-state-\d{4}-\d\d-\d\d\.json/);
  const bytes = Buffer.from(await exported.arrayBuffer());
  assert.ok(bytes.length > 4 * 1024 * 1024);
  assert.ok(bytes.equals(fs.readFileSync(file)));
  assert.equal((await send('/api/state', 'PATCH', bytes)).status, 413);

  assert.equal((await request('/api/state/import', 'POST', { items: {} })).status, 200);
  assert.deepEqual((await (await request('/api/state')).json()).items, {});
  assert.equal((await send('/api/state/import', 'POST', bytes)).status, 200);
  const restored = await request('/api/state');
  assert.ok(bytes.equals(Buffer.from(await restored.arrayBuffer())));
  await until(async () => !(await (await request('/api/status')).json()).state.dirty);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(bytes));
});

test('oversized exports remain downloadable for manual recovery; chunked imports enforce the byte limit', async (t) => {
  const limit = 32 * 1024 * 1024;
  const { request, send, backups } = await curationFixture(t, limit);
  const exported = await request('/api/state/export');
  assert.equal(exported.status, 200);
  assert.equal(Number(exported.headers.get('x-archive-import-limit')), limit);
  assert.ok(Number(exported.headers.get('content-length')) > limit);
  assert.match(exported.headers.get('content-disposition'), /manual-restore-only/);
  // Change the live state before sending the original download back without a Content-Length.
  assert.equal((await request('/api/state/items', 'DELETE')).status, 200);
  const items = { '0123456789abcdef': { fav: true, pos: 42 } };
  assert.equal((await request('/api/state', 'PATCH', { items })).status, 200);
  const rejected = await send('/api/state/import', 'POST', exported.body);
  assert.equal(rejected.status, 413);
  assert.match((await rejected.json()).error, /32 MiB/);
  assert.deepEqual((await (await request('/api/state')).json()).items, items);
  assert.equal(fs.readdirSync(backups).some((name) => name.startsWith('state-import-')), false);
});

test('malformed imports and a failed backup preserve current and pending edits over HTTP', async (t) => {
  const { request, send, file, backups } = await curationFixture(t);
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  const pending = { hidden: true, pos: 37 };
  const id = '0123456789abcdef';
  const patch = () => request('/api/state/' + id, 'PATCH', pending);
  assert.equal((await patch()).status, 200);
  before.items[id] = pending;
  for (const invalid of ['{"items":', '{"items":{"0123456789abcdef":{"tags":[123]}}}',
    Buffer.concat([Buffer.from('{"items":{},"note":"'), Buffer.of(0xff), Buffer.from('"}')])]) {
    assert.equal((await send('/api/state/import', 'POST', invalid)).status, 400);
    assert.deepEqual(await (await request('/api/state')).json(), before);
  }
  assert.equal(fs.readdirSync(backups).some((name) => name.startsWith('state-import-')), false);
  fs.renameSync(backups, backups + '-saved');
  fs.writeFileSync(backups, 'not a directory');
  pending.pos = 42;
  assert.equal((await patch()).status, 200);
  const failed = await request('/api/state/import', 'POST', { items: {} });
  assert.equal(failed.status, 500);
  assert.match((await failed.json()).error, /Cannot back up state before import/);
  assert.deepEqual(await (await request('/api/state/export')).json(), before);
  await until(async () => !(await (await request('/api/status')).json()).state.dirty);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), before);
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
