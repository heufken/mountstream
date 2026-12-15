'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { BOOTSTRAP_PORT, loadConfig, machineSettings, prepareSettings, saveSettings } = require('../lib/config');
const { checkSettings } = require('../lib/doctor');

function fixture(t, raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  if (raw !== undefined) fs.writeFileSync(file, typeof raw === 'string' ? raw : JSON.stringify(raw));
  return { cfg: loadConfig(file), file, dir, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('missing config opens setup without writing a file; first save normalizes the local source', (t) => {
  const { cfg, file, read } = fixture(t);
  assert.equal(cfg.port, BOOTSTRAP_PORT);
  assert.equal(cfg.configError, '');
  assert.equal(cfg.sourceMode, '');
  assert.equal(fs.existsSync(file), false);
  saveSettings(prepareSettings(cfg, { sourceMode: 'local', sourceRoot: 'c:/Media/../Videos/' }));
  assert.equal(read().sourceRoot, 'C:\\Videos');
  assert.equal(loadConfig(file).sourceMode, 'local');
});

test('malformed or invalid config enters safe setup without exposing values or replacing the file', (t) => {
  for (const [raw, message] of [
    ['{"privacy": "secret-contents"', /valid JSON object/],
    ['null', /valid JSON object/],
    ['{"port":49876,"sourceMode":"rclone","remote":"secret-contents"}', /named rclone remote/],
  ]) {
    const { cfg, file } = fixture(t, raw);
    assert.equal(cfg.port, BOOTSTRAP_PORT);
    assert.equal(cfg.sourceMode, '');
    assert.match(cfg.configError, message);
    assert.doesNotMatch(cfg.configError, /secret-contents|49876/);
    assert.throws(() => prepareSettings(cfg, { sourceMode: 'local', sourceRoot: 'C:\\Videos' }), message);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
});

test('legacy sources keep their path semantics and settings preserve file-owned fields', (t) => {
  const flags = ['--vfs-cache-mode=off', '--vfs-cache-mode', 'minimal', '--buffer-size=8M'];
  const { cfg, file, read } = fixture(t, '\uFEFF' + JSON.stringify({
    sourceRoot: 'z:/Collection/', remote: 'Media:/Series', driveLetter: 'z:',
    browserPath: 'C:/Browsers/Chromium/chrome.exe', rcloneExtraFlags: flags,
    rclonePath: 'C:\\Tools\\rclone.exe', futureSetting: { keep: 42 },
  }));
  assert.equal(cfg.sourceMode, 'rclone');
  assert.equal(cfg.sourceRoot, 'Z:\\');
  assert.equal(cfg.remote, 'Media:/Series/Collection');
  assert.equal(cfg.sourcesExplicit, false);
  assert.equal(cfg.sources[0].remote, cfg.remote);
  assert.equal(cfg.sources[0].diskCache, true);
  assert.equal(cfg.diskCacheExplicit, false);
  assert.equal(cfg.browserMode, 'custom');
  assert.equal(cfg.diskCache, true);
  const unchanged = prepareSettings(cfg, { browserMode: 'auto', diskCache: true });
  saveSettings(unchanged);
  const firstSave = read();
  assert.equal(Object.hasOwn(firstSave, 'diskCache'), false);
  assert.equal(Object.hasOwn(firstSave, 'sourceRoot'), false);
  assert.deepEqual(firstSave.rcloneExtraFlags, flags);
  assert.deepEqual(firstSave.futureSetting, { keep: 42 });
  assert.equal(firstSave.rclonePath, 'C:\\Tools\\rclone.exe');
  assert.equal(Object.hasOwn(machineSettings(unchanged), 'rclonePath'), false);
  assert.equal(Object.hasOwn(machineSettings(unchanged), 'futureSetting'), false);

  saveSettings(prepareSettings(unchanged, { diskCache: false }));
  const reloaded = loadConfig(file);
  assert.equal(reloaded.diskCache, false);
  assert.equal(reloaded.diskCacheExplicit, true);
  assert.deepEqual(reloaded.rcloneExtraFlags, flags);

  saveSettings(prepareSettings(reloaded, { sourceMode: 'local', sourceRoot: '\\\\nas\\video\\Season\\..' }));
  assert.equal(read().sourceRoot, '\\\\nas\\video\\');
  assert.equal(Object.hasOwn(read(), 'remote'), false);
  assert.equal(Object.hasOwn(read(), 'driveLetter'), false);

  const legacyLocal = fixture(t, { sourceRoot: 'C:/Media', driveLetter: 'X:', remote: 'Library:' }).cfg;
  assert.equal(legacyLocal.sourceMode, 'local');
  assert.equal(legacyLocal.sourceRoot, 'C:\\Media');
});

test('settings reject file-only options, ad-hoc remotes, relative folders, and wrong field types', (t) => {
  const { cfg } = fixture(t);
  for (const patch of [
    { rclonePath: 'evil.exe' }, { rcloneExtraFlags: ['--config=elsewhere'] },
    { sourceMode: 'rclone', remote: ':sftp:folder' }, { sourceMode: 'rclone', remote: 'R:/folder' },
    { sourceMode: 'rclone', remote: 'Library,option=value:folder' },
    { sourceMode: 'rclone', remote: 'Library:folder', driveLetter: 'ZZ:' },
    { sourceMode: 'local', sourceRoot: 'C:Videos' }, { diskCache: 'false' },
    { browserMode: 'other' }, { browserMode: 'custom', browserPath: 'C:/Tools/not-a-browser.exe' },
    { vlcPath: 'C:/Tools/not-vlc.exe' },
  ]) assert.throws(() => prepareSettings(cfg, patch), { statusCode: 400 });
});

const local = (sourceRoot, extra = {}) => ({ sourceMode: 'local', sourceRoot, ...extra });
const managed = (remote, driveLetter, extra = {}) => ({ sourceMode: 'rclone', remote, driveLetter, ...extra });

test('explicit sources save in order, retain disabled rows, and only change ID when repointed', (t) => {
  const { cfg, file, read } = fixture(t, { sourceMode: 'local', sourceRoot: 'C:/Videos', futureSetting: 42 });
  const next = prepareSettings(cfg, { sources: [
    local('C:/Videos', { enabled: false }),
    managed('Library:Shows/./Season/', 'x:', { diskCache: true }),
  ] });
  const saved = machineSettings(next);
  const [videos, library] = saved.sources;
  assert.equal(videos.id, cfg.sources[0].id);
  assert.equal(videos.enabled, false);
  assert.equal(library.sourceRoot, 'X:\\');
  assert.equal(saved.remote, library.remote);
  assert.equal(saved.diskCache, true);
  assert.equal(next.sourcesExplicit, true);
  assert.equal(next.diskCacheExplicit, true);
  assert.equal(Object.hasOwn(library, 'rcPort'), false);
  saveSettings(next);
  assert.deepEqual(read().sources, saved.sources);
  assert.equal(Object.hasOwn(read(), 'sourceMode'), false);
  assert.equal(read().futureSetting, 42);

  const reordered = prepareSettings(loadConfig(file), { sources: [
    { ...library, remote: 'Library:Shows\\Season', driveLetter: 'Y:', diskCache: false, enabled: false },
    local('c:/VIDEOS/./', { id: 'provided-id' }),
  ] });
  const changed = machineSettings(reordered);
  assert.equal(changed.sourceRoot, 'C:\\VIDEOS');
  assert.deepEqual(changed.sources.map((source) => source.id), [library.id, videos.id]);
  assert.equal(changed.sources[0].sourceRoot, 'Y:\\');
  assert.equal(changed.sources[0].diskCache, false);
  assert.equal(changed.sources[0].enabled, false);
  saveSettings(reordered);

  const repointed = prepareSettings(loadConfig(file), { sources: [
    { ...changed.sources[0], remote: 'Library:Movies' },
    { ...changed.sources[1], enabled: false },
  ] });
  assert.notEqual(repointed.sources[0].id, library.id);
  assert.equal(repointed.sources[1].id, videos.id);
  assert.equal(repointed.sourceMode, '');
  saveSettings(repointed);
  const inactive = loadConfig(file);
  assert.deepEqual(machineSettings(inactive).sources, machineSettings(repointed).sources);
  saveSettings(prepareSettings(inactive, { sources: [] }));
  assert.deepEqual(loadConfig(file).sources, []);
});

test('sources reject invalid shapes, normalized duplicates, and enabled overlaps', (t) => {
  const { cfg } = fixture(t);
  for (const [sources, message] of [
    [null, /must be a list/],
    [[null], /must be an object/],
    [[[]], /must be an object/],
    [[local('C:/Videos', { rclonePath: 'unsupported.exe' })], /supported source fields/],
    [[local('C:/Videos', { enabled: 'false' })], /"enabled"/],
    [[managed('Library:', 'X:', { diskCache: 0 })], /"diskCache"/],
    [[local('C:/Videos'), local('c:\\MEDIA\\..\\VIDEOS\\', { enabled: false })], /duplicate/i],
    [[managed('Library:Shows//Season/', 'X:'), managed('Library:Shows\\Season', 'Y:')], /duplicate/i],
    [[local('\\\\nas\\Share\\Videos'), local('//NAS/share/Videos/Series')], /overlap/],
    [[managed('Library:Shows', 'X:'), managed('Library:Shows/Series', 'Y:')], /overlap/],
    [[managed('Library:', 'X:'), local('x:/Videos')], /overlap/],
    [[managed('Library:', 'X:'), managed('Backup:', 'x:')], /different drive letters/],
  ]) assert.throws(() => prepareSettings(cfg, { sources }), message);

  const distinct = prepareSettings(cfg, { sources: [
    local('C:/Video'), local('c:/Videos'), local('C:/Video/Series', { enabled: false }),
    managed('Library:Shows', 'X:'), managed('Library:/Shows', 'Y:'),
    managed('Backup:', 'X:', { enabled: false }),
  ] });
  assert.equal(distinct.sourceRoot, 'C:\\Video');
});

test('enabled managed sources get distinct runtime RC ports that skip the HTTP port', (t) => {
  const sources = [
    local('C:/Videos'), managed('Library:', 'X:'),
    managed('Disabled:', 'Y:', { enabled: false }), managed('Backup:', 'Y:'),
  ];
  const { cfg } = fixture(t, { sources, rcPort: 47832, port: 47833 });
  assert.deepEqual(cfg.sources.map((source) => source.rcPort), [undefined, 47832, undefined, 47834]);
  const wrapped = fixture(t, { sources, rcPort: 65535, port: 65535 }).cfg;
  assert.deepEqual(wrapped.sources.map((source) => source.rcPort), [undefined, 1024, undefined, 1025]);
});

test('a scalar settings patch on explicit sources updates main without discarding other rows', (t) => {
  const { cfg, file } = fixture(t, { sources: [
    local('C:/Videos', { enabled: false }),
    managed('Library:', 'X:'),
    managed('Backup:', 'Y:', { diskCache: true }),
  ] });
  saveSettings(prepareSettings(cfg, { driveLetter: 'Z:' }));
  const reloaded = loadConfig(file);
  assert.deepEqual(reloaded.sources.map((source) => source.id), cfg.sources.map((source) => source.id));
  assert.equal(reloaded.driveLetter, 'Z:');
  assert.equal(reloaded.sources[0].enabled, false);
  assert.equal(reloaded.sources[2].diskCache, true);
});

test('save leaves the original intact on rename failure or an external edit', (t) => {
  const { cfg, dir, file } = fixture(t, '{"browserMode":"auto"}');
  const next = prepareSettings(cfg, { browserMode: 'system' });
  const rename = fs.renameSync;
  try {
    fs.renameSync = () => { throw new Error('synthetic secret'); };
    assert.throws(() => saveSettings(next), /Could not save config.json/);
  } finally { fs.renameSync = rename; }
  assert.deepEqual(fs.readdirSync(dir), ['config.json']);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"browserMode":"auto"}');
  fs.writeFileSync(file, '{unfinished edit');
  assert.throws(() => saveSettings(next), { statusCode: 409 });
  assert.equal(fs.readFileSync(file, 'utf8'), '{unfinished edit');
});

test('a failed catalog activation restores the previous settings or first-run state', (t) => {
  for (const raw of [undefined, '\uFEFF{"futureSetting":42}']) {
    const { cfg, file } = fixture(t, raw);
    const next = prepareSettings(cfg, { sources: [local('C:/Archive')] });
    assert.throws(() => saveSettings(next, () => { throw new Error('disk full'); }), /disk full/);
    assert.equal(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined, raw);
    saveSettings(prepareSettings(cfg, { browserMode: 'system' }));
    assert.equal(loadConfig(file).browserMode, 'system');
  }
});

test('source checks distinguish readable folders and non-directories without running tools', async (t) => {
  const { cfg, dir, file } = fixture(t, {});
  for (const [sourceRoot, level] of [[dir, 'ok'], [file, 'fail']]) {
    const local = prepareSettings(cfg, { sourceMode: 'local', sourceRoot });
    const checked = await checkSettings(local, { mode: 'source' });
    assert.deepEqual(checked.checks.map(({ key, level }) => [key, level]), [['sourceRoot', level]]);
  }
});

test('remote discovery and validation use named remotes and report nonzero listings safely', async (t) => {
  const { cfg } = fixture(t);
  const spawn = cp.spawn;
  const calls = [];
  cp.spawn = (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    calls.push([cmd, args]);
    process.nextTick(() => {
      const listing = args[0] === 'lsf';
      if (args[0] === 'listremotes') child.stdout.write('Library:\r\nBackup Drive:\n');
      if (args[0] === '-NoProfile') child.stdout.write('X:\\\r\n');
      if (listing) child.stderr.write('private provider output');
      child.emit('close', listing ? 3 : 0);
    });
    return child;
  };
  t.after(() => { cp.spawn = spawn; });

  const discovery = await checkSettings(cfg, { mode: 'remotes' });
  assert.deepEqual(discovery.remoteNames, ['Library', 'Backup Drive']);
  assert.deepEqual(calls.splice(0), [[cfg.rclonePath, ['listremotes']]]);
  const select = (remote) => prepareSettings(cfg, { sourceMode: 'rclone', remote, driveLetter: 'X:' });
  const missing = await checkSettings(select('Unlisted:Folder'), { mode: 'source' });
  assert.match(missing.checks.find((check) => check.key === 'remote').message, /choose a remote/i);
  assert.equal(calls.some(([, args]) => args[0] === 'lsf'), false);

  if (process.platform === 'win32') {
    assert.equal(missing.checks.find((check) => check.key === 'driveLetter').level, 'fail');
  }
  const owned = await checkSettings(select('Library:Sub Folder'), { mode: 'source', ownsDrive: (drive) => drive === 'X:' });
  if (process.platform === 'win32') {
    assert.equal(owned.checks.find((check) => check.key === 'driveLetter').level, 'ok');
  }
  const listing = calls.find(([, args]) => args[0] === 'lsf');
  assert.equal(listing[0], cfg.rclonePath);
  assert.deepEqual(listing[1].slice(-2), ['--', 'Library:Sub Folder']);
  assert.match(owned.checks.find((check) => check.key === 'remote').message, /Exited with code 3/);
  assert.doesNotMatch(JSON.stringify(owned), /private provider output/);
});
