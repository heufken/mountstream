'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const { create } = require('../lib/mount');
const IDENTITY = {
  pid: 1234,
  filetime: '134000000000000001',
  executable: 'C:\\tools & utilities\\rclone.exe',
};
const realSpawnSync = cp.spawnSync;

function fixture(t, { drive = true, spawn, probe, rcPort, source = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-mount-'));
  const cfg = {
    root: dir,
    dataDir: dir,
    sourceRoot: path.join(dir, 'source'),
    rcloneCacheDir: path.join(dir, 'cache'),
    driveLetter: 'X:',
    remote: 'test:',
    rclonePath: 'rclone',
    rcPort,
    rcloneExtraFlags: [],
    sourceMode: 'rclone',
    ...source,
  };
  const pidFile = cfg.mountPidFile || path.join(dir, 'rclone.pid');
  if (drive) fs.mkdirSync(cfg.sourceRoot);
  const launches = [];
  const probes = [];
  const realSpawn = cp.spawn;
  cp.spawn = (...args) => {
    launches.push(args);
    if (!spawn) throw new Error('Unexpected rclone launch');
    return spawn(cfg, ...args);
  };
  cp.spawnSync = (...args) => {
    probes.push(args);
    if (!probe) return { error: new Error('Unexpected probe') };
    return probe(...args);
  };
  t.after(() => {
    cp.spawn = realSpawn;
    cp.spawnSync = realSpawnSync;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const state = {};
  return { dir, cfg, pidFile, state, launches, probes, ...create(cfg, state) };
}

function writeIdentity(pidFile, record = IDENTITY) {
  fs.writeFileSync(pidFile, JSON.stringify(record));
}

for (const way of ['deadline', 'child exit', 'stop']) {
  test(`mount readiness unblocks a pending root read on ${way}`, { timeout: 2000 }, async (t) => {
    let read;
    const reading = new Promise((resolve) => { read = resolve; });
    let finishRead;
    const pendingRead = new Promise((resolve) => { finishRead = resolve; });
    t.after(() => finishRead([]));
    t.mock.method(fs.promises, 'readdir', () => {
      read();
      return pendingRead;
    });
    const c = Object.assign(new EventEmitter(), { pid: IDENTITY.pid, exitCode: null, stderr: new PassThrough() });
    const exit = () => { c.exitCode = 0; c.emit('exit', 0, null); };
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const f = fixture(t, {
      drive: false,
      spawn: () => {
        if (way === 'deadline') now += 89990;
        return c;
      },
      probe: (command) => {
        if (command === 'taskkill') {
          exit();
          return { status: 0 };
        }
        return { status: 0, stdout: JSON.stringify(IDENTITY) };
      },
    });
    const starting = f.start();
    await reading;
    if (way === 'deadline') now += 10;
    if (way === 'child exit') exit();
    if (way === 'stop') {
      t.mock.method(http, 'request', () => {
        exit();
        throw new Error('rclone exited before accepting quit');
      });
      await f.stop();
    }
    await starting;
    const expected = way === 'stop' ? 'unmounted' : 'error';
    assert.equal(f.state.state, expected);
    assert.equal(f.probes.filter(([command]) => command === 'taskkill').length, way === 'deadline' ? 1 : 0);
    finishRead([]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.state.state, expected);
  });
}

test('legacy and invalid PID files do not trigger a process probe', async (t) => {
  for (const [name, record] of [
    ['legacy', IDENTITY.pid],
    ['missing creation time', { ...IDENTITY, filetime: undefined }],
    ['lossy creation time', { ...IDENTITY, filetime: Number(IDENTITY.filetime) }],
    ['invalid PID', { ...IDENTITY, pid: `${IDENTITY.pid}; exit 1` }],
    ['relative executable', { ...IDENTITY, executable: 'rclone.exe' }],
  ]) {
    await t.test(name, async (t) => {
      const f = fixture(t);
      writeIdentity(f.pidFile, record);
      await f.start();
      assert.equal(f.state.state, 'error');
      assert.match(f.state.detail, /already occupied/);
      assert.equal(f.probes.length, 0);
      assert.equal(f.launches.length, 0);
      assert.equal(fs.existsSync(f.pidFile), false);
    });
  }
});

test('a time-limited probe failure preserves the record and refuses the occupied drive', async (t) => {
  const f = fixture(t, { probe: () => ({ error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }) });
  writeIdentity(f.pidFile);
  await f.start();
  assert.equal(f.state.state, 'error');
  assert.match(f.state.detail, /already occupied/);
  assert.equal(f.launches.length, 0);
  assert.equal(f.probes.length, 1);
  const [[command, , options]] = f.probes;
  assert.equal(path.win32.basename(command), 'powershell.exe');
  assert.ok(options.timeout > 0 && options.timeout <= 10000);
  assert.equal(options.env.ARCHIVE_MOUNT_PID, String(IDENTITY.pid));
  assert.equal(options.env.ARCHIVE_MOUNT_FILETIME, IDENTITY.filetime);
  assert.equal(options.env.ARCHIVE_MOUNT_EXE, IDENTITY.executable);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pidFile, 'utf8')), IDENTITY);
});

test('single-remote startup adopts the previous PID record before introducing per-source mounts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-pid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'rclone.test.pid');
  const f = fixture(t, {
    source: { sourcesExplicit: false, dataDir: dir, mountPidFile: target },
    probe: () => ({ error: new Error('temporarily unavailable') }),
  });
  const legacy = path.join(dir, 'rclone.pid');
  writeIdentity(legacy);
  await f.start();
  assert.equal(f.probes.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), IDENTITY);
  assert.equal(fs.existsSync(legacy), false);
});

test('a local folder bypasses rclone even with a stale mount record', async (t) => {
  const f = fixture(t, { source: { sourceMode: 'local' } });
  writeIdentity(f.pidFile);

  await f.start();
  assert.equal(f.state.state, 'local');
  assert.equal(f.state.managed, false);
  await f.refresh();
  await f.stop();
  f.killSync();
  assert.equal(f.probes.length, 0);
  assert.equal(f.launches.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pidFile, 'utf8')), IDENTITY);
});

test('local startup rejects a file without probing rclone', async (t) => {
  const f = fixture(t, { drive: false, source: { sourceMode: 'local' } });
  fs.writeFileSync(path.join(f.dir, 'source'), 'not a directory');
  await f.start();
  assert.equal(f.state.state, 'error');
  assert.match(f.state.detail, /Cannot read the library folder/);
  assert.equal(f.probes.length, 0);
  assert.equal(f.launches.length, 0);
});

for (const [name, cache, expected] of [
  ['enabled', { diskCache: true }, ['--vfs-cache-mode', 'full']],
  ['disabled', { diskCache: false, diskCacheExplicit: true }, ['--vfs-cache-mode', 'off']],
  ['legacy', { diskCache: false, diskCacheExplicit: false },
    ['--vfs-cache-mode', 'off', '--vfs-cache-mode=writes', '--vfs-cache-mode', 'minimal']],
]) {
  test(`managed mount respects ${name} disk cache`, async (t) => {
    const f = fixture(t, {
      drive: false,
      source: {
        remote: 'test:deep/folder',
        rcloneExtraFlags: ['--vfs-cache-mode=writes', '--vfs-cache-mode', 'minimal', '--fast-list'],
        ...cache,
      },
      spawn: (cfg) => {
        fs.mkdirSync(cfg.sourceRoot);
        return Object.assign(new EventEmitter(), { stderr: new PassThrough() });
      },
    });

    await f.start();
    assert.equal(f.state.state, 'mounted');
    const [, args] = f.launches[0];
    assert.deepEqual(args.slice(0, 3), ['mount', 'test:deep/folder', 'X:']);
    assert.deepEqual(args.flatMap((flag, i) => flag === '--vfs-cache-mode'
      ? [flag, args[i + 1]] : flag.startsWith('--vfs-cache-mode=') ? [flag] : []), expected);
    assert.ok(args.includes('--fast-list'));
  });
}

test('an unverifiable previous mount blocks a new launch until a later start can check it', async (t) => {
  const f = fixture(t, { drive: false, probe: () => ({ status: 1, stdout: '' }) });
  writeIdentity(f.pidFile);
  await f.start();
  assert.equal(f.state.state, 'error');
  assert.match(f.state.detail, /Cannot verify the previous rclone process/);
  assert.equal(f.probes.length, 1);
  assert.equal(f.launches.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pidFile, 'utf8')), IDENTITY);
});

test('a new mount records the probed executable and exact Windows creation time', async (t) => {
  const f = fixture(t, {
    drive: false,
    spawn: (cfg) => {
      fs.mkdirSync(cfg.sourceRoot);
      return Object.assign(new EventEmitter(), { pid: IDENTITY.pid, stderr: new PassThrough() });
    },
    probe: () => ({ status: 0, stdout: JSON.stringify(IDENTITY) }),
  });
  await f.start();
  assert.equal(f.state.state, 'mounted');
  assert.equal(f.probes.length, 1);
  const [[command, , options]] = f.probes;
  assert.equal(path.win32.basename(command), 'powershell.exe');
  assert.equal(options.env.ARCHIVE_MOUNT_PID, String(IDENTITY.pid));
  assert.equal(options.env.ARCHIVE_MOUNT_FILETIME, '');
  assert.equal(options.env.ARCHIVE_MOUNT_EXE, '');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pidFile, 'utf8')), IDENTITY);
});

test('a child error does not erase a PID record it did not write', async (t) => {
  const c = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  const f = fixture(t, {
    drive: false,
    spawn: () => {
      writeIdentity(f.pidFile);
      queueMicrotask(() => c.emit('error', new Error('spawn failed')));
      return c;
    },
  });
  await f.start();
  assert.equal(f.state.state, 'error');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pidFile, 'utf8')), IDENTITY);
});

// Run the actual PowerShell guards against a fake process whose Kill only writes a temp marker.
const FAKE_PROCESS = `
$ErrorActionPreference = 'Stop'
$fake = [pscustomobject]@{ Id = [int]$env:ARCHIVE_MOUNT_PID; HasExited = $false }
$fake | Add-Member ScriptProperty Handle { $script:held = $true; 1 }
$fake | Add-Member ScriptProperty StartTime {
  if (!$script:held) { throw 'Process not held' }
  [datetime]::FromFileTimeUtc([long]$env:ARCHIVE_TEST_FILETIME)
}
$fake | Add-Member ScriptProperty MainModule {
  if (!$script:held) { throw 'Process not held' }
  [pscustomobject]@{ FileName = $env:ARCHIVE_TEST_EXE }
}
$fake | Add-Member ScriptMethod Kill {
  if (!$script:held) { throw 'Process not held' }
  [IO.File]::WriteAllText($env:ARCHIVE_TEST_MARKER, 'killed')
  $this.HasExited = $env:ARCHIVE_TEST_SURVIVES -ne 'true'
}
$fake | Add-Member ScriptMethod WaitForExit { param([int]$ms) $this.HasExited }
$fake | Add-Member ScriptMethod Dispose { $script:held = $false }
`;

for (const [name, live, killed, survives] of [
  ['reused PID', { ...IDENTITY, filetime: '134000000000000002' }, false, false],
  ['different executable', { ...IDENTITY, executable: 'D:\\other\\rclone.exe' }, false, false],
  ['unverifiable executable', { ...IDENTITY, executable: '' }, false, false],
  ['matching orphan', IDENTITY, true, false],
  ['matching orphan that survives', IDENTITY, true, true],
]) {
  test(`stale cleanup: ${name}`, { skip: process.platform !== 'win32' }, async (t) => {
    let result;
    let marker;
    const f = fixture(t, {
      probe: (command, args, options) => {
        const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
        const fake = script.replace('[System.Diagnostics.Process]::GetProcessById([int]$env:ARCHIVE_MOUNT_PID)', '$fake');
        if (fake === script || /System\.Diagnostics\.Process|Get-Process|Stop-Process|taskkill/i.test(fake) ||
            path.win32.basename(command) !== 'powershell.exe') throw new Error('Unsafe test process probe');
        const encoded = Buffer.from(FAKE_PROCESS + fake, 'utf16le').toString('base64');
        result = realSpawnSync(command, [...args.slice(0, -1), encoded], {
          ...options,
          env: {
            ...options.env,
            ARCHIVE_TEST_FILETIME: live.filetime,
            ARCHIVE_TEST_EXE: live.executable,
            ARCHIVE_TEST_MARKER: marker,
            ARCHIVE_TEST_SURVIVES: String(survives),
          },
        });
        return result;
      },
    });
    marker = path.join(f.dir, 'kill-marker');
    writeIdentity(f.pidFile);
    await f.start();
    assert.equal(f.probes.length, 1);
    assert.equal(f.launches.length, 0);
    assert.equal(result?.error, undefined);
    assert.equal(result?.status, live.executable ? 0 : 1, result?.stderr);
    assert.equal(fs.existsSync(marker), killed);
    assert.equal(f.state.state, 'error');
    assert.match(f.state.detail, survives ? /is still running/ : /already occupied/);
    assert.equal(fs.existsSync(f.pidFile), survives || !live.executable);
  });
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  return server;
}

test('two managed mounts keep their PID records, RC requests and previews separate', { timeout: 2000 }, async (t) => {
  const children = [IDENTITY.pid, IDENTITY.pid + 1].map((pid) =>
    Object.assign(new EventEmitter(), { pid, exitCode: null, stderr: new PassThrough() }));
  const requests = [[], []];
  const servers = await Promise.all(children.map((c, i) => listen(t, (req, res) => {
    if (req.method === 'HEAD') return res.writeHead(401).end();
    requests[i].push([req.url, req.headers.authorization]);
    req.resume();
    if (req.url === '/serve/start') {
      return res.end(JSON.stringify({ id: 'preview', addr: '127.0.0.1:' + req.socket.localPort }));
    }
    if (req.url === '/core/quit') {
      c.exitCode = 0;
      c.emit('exit', 0, null);
      return res.end('{}');
    }
    res.writeHead(404).end();
  })));
  const [firstPort, secondPort] = servers.map((server) => server.address().port);
  const f = fixture(t, {
    drive: false,
    rcPort: firstPort,
    spawn: (cfg, _command, args) => {
      const first = args[2] === cfg.driveLetter;
      fs.mkdirSync(first ? cfg.sourceRoot : secondCfg.sourceRoot);
      return children[first ? 0 : 1];
    },
    probe: (command, _, { env }) => {
      if (command === 'taskkill' || command === 'tasklist') return { status: 0, stdout: '' };
      return { status: 0, stdout: JSON.stringify({ ...IDENTITY, pid: Number(env.ARCHIVE_MOUNT_PID) }) };
    },
  });
  const secondCfg = {
    ...f.cfg,
    sourceRoot: path.join(f.dir, 'second-source'),
    mountPidFile: path.join(f.dir, 'second.pid'),
    driveLetter: 'Y:',
    remote: 'other:',
    rcPort: secondPort,
  };
  const secondState = {};
  const second = create(secondCfg, secondState);
  await Promise.all([f.start(), second.start()]);
  assert.deepEqual([f.state.state, secondState.state], ['mounted', 'mounted']);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pidFile, 'utf8')), IDENTITY);
  assert.deepEqual(JSON.parse(fs.readFileSync(secondCfg.mountPidFile, 'utf8')), { ...IDENTITY, pid: children[1].pid });
  const [firstPreview, secondPreview] = await Promise.all([
    f.previewSource('X:\\first file.mp4'), second.previewSource('Y:\\second file.mp4'),
  ]);
  assert.equal(firstPreview.url, 'http://127.0.0.1:' + firstPort + '/first%20file.mp4');
  assert.equal(secondPreview.url, 'http://127.0.0.1:' + secondPort + '/second%20file.mp4');
  assert.equal(await second.previewSource('X:\\first file.mp4'), null);
  await f.stop();
  assert.deepEqual([f.state.state, secondState.state], ['unmounted', 'mounted']);
  assert.equal(fs.existsSync(f.pidFile), false);
  assert.equal(fs.existsSync(secondCfg.mountPidFile), true);
  assert.deepEqual(await second.previewSource('Y:\\second file.mp4'), secondPreview);
  const credentials = (drive) => {
    const { env } = f.launches.find(([, args]) => args[2] === drive)[2];
    return 'Basic ' + Buffer.from(env.RCLONE_RC_USER + ':' + env.RCLONE_RC_PASS).toString('base64');
  };
  assert.deepEqual(requests, [
    [['/serve/start', credentials('X:')], ['/core/quit', credentials('X:')]],
    [['/serve/start', credentials('Y:')]],
  ]);
  second.killSync();
  assert.equal(fs.existsSync(secondCfg.mountPidFile), false);
  assert.deepEqual(f.probes.filter(([command]) => command === 'taskkill').map(([, args]) => args[1]), [String(children[1].pid)]);
});

test('a recursive folder refresh requires success for exactly the requested directory', async (t) => {
  const folder = 'Shows/Season 1';
  const requests = [];
  let result = { '': 'OK' };
  const server = await listen(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.url, JSON.parse(body)]);
    res.end(JSON.stringify({ result }));
  });
  const f = fixture(t, {
    drive: false,
    rcPort: server.address().port,
    spawn: (cfg) => {
      fs.mkdirSync(cfg.sourceRoot);
      return Object.assign(new EventEmitter(), { pid: IDENTITY.pid, stderr: new PassThrough() });
    },
    probe: () => ({ status: 0, stdout: JSON.stringify(IDENTITY) }),
  });
  await f.start();
  await f.refresh();
  await assert.rejects(f.refresh(undefined, folder), /folder refresh failed/);
  result = { [folder]: 'OK', other: 'failed' };
  await assert.rejects(f.refresh(undefined, folder), /folder refresh failed/);
  result = { [folder]: 'OK' };
  await f.refresh(undefined, folder);
  assert.equal(f.state.refreshWarning, '');
  assert.deepEqual(requests[0], ['/vfs/refresh', { recursive: 'true' }]);
  for (const request of requests.slice(1)) {
    assert.deepEqual(request, ['/vfs/refresh', { recursive: 'true', dir: folder }]);
  }
});

test('cancelling a managed refresh closes its request without a cached fallback warning', { timeout: 2000 }, async (t) => {
  const server = await listen(t, (_req, res) => {
    res.write('{"result":');
  });
  const f = fixture(t, {
    drive: false,
    rcPort: server.address().port,
    spawn: (cfg) => {
      fs.mkdirSync(cfg.sourceRoot);
      return Object.assign(new EventEmitter(), { pid: IDENTITY.pid, stderr: new PassThrough() });
    },
    probe: () => ({ status: 0, stdout: JSON.stringify(IDENTITY) }),
  });
  await f.start();
  const ac = new AbortController();
  const received = new Promise((resolve) => server.once('request', (_, res) => resolve(res)));
  const refresh = f.refresh(ac.signal);
  const res = await received;
  const closed = new Promise((resolve) => res.once('close', resolve));
  ac.abort();
  await assert.rejects(refresh);
  await closed;
  assert.equal(f.state.refreshWarning, undefined);
});
