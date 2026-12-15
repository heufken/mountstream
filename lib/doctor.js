// Archive · lib/doctor.js · added in M1
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { BROWSER_EXES, remoteName } = require('./config');
const { probeHello, run: runTool, statWithTimeout, withTimeout } = require('./util');

const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const exec = (cmd, args, options) => runTool(cmd, args, { timeoutMs: 7000, maxBuffer: 128 * 1024, ...options });
const result = (key, level, message) => ({ key, level, message });

function toolFailed(run, hint) {
  if (run.timedOut) return 'Timed out. ' + hint;
  if (run.error && run.error.code === 'ENOENT') return 'Not found. ' + hint;
  if (run.error || run.code === null) return 'Could not run. ' + hint;
  return 'Exited with code ' + run.code + '. ' + hint;
}

async function version(key, cmd, args, hint) {
  const run = await exec(cmd, args);
  return run.code === 0 ? result(key, 'ok', 'Found.') : result(key, 'fail', toolFailed(run, hint));
}

async function listRemotes(cfg) {
  const run = await exec(cfg.rclonePath, ['listremotes']);
  if (run.code !== 0) return { remoteNames: [], error: toolFailed(run, 'Install rclone or check its configuration.') };
  const names = run.stdout.split(/\r?\n/).map((line) => line.endsWith(':') ? remoteName(line) : '').filter(Boolean);
  return { remoteNames: [...new Set(names)], error: '' };
}

async function checkRemote(cfg, discovery) {
  const { remoteNames, error } = await discovery;
  if (error) return result('remote', 'fail', error);
  if (!remoteNames.includes(remoteName(cfg.remote))) {
    return result('remote', 'fail', 'Choose a remote from rclone listremotes.');
  }
  const run = await exec(cfg.rclonePath, ['lsf', '--max-depth', '1', '--contimeout', '4s',
    '--timeout', '4s', '--retries', '1', '--low-level-retries', '1', '--', cfg.remote],
  { timeoutMs: 10000, maxBuffer: 1 });
  return run.code === 0 ? result('remote', 'ok', 'Remote folder is readable.')
    : result('remote', 'fail', toolFailed(run, 'Check the remote credentials and folder path.'));
}

async function listDrives() {
  if (process.platform !== 'win32') return ['/'];
  const cmd = path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = await exec(cmd, ['-NoProfile', '-NonInteractive', '-Command', '[System.Environment]::GetLogicalDrives()']);
  if (run.code !== 0) return null;
  return run.stdout.trim().toUpperCase().split(/\r?\n/).filter((line) => /^[A-Z]:\\$/.test(line));
}

async function checkDrive(cfg, ownsDrive) {
  if (process.platform !== 'win32') return result('driveLetter', 'fail', 'Managed drive mounting requires Windows.');
  if (ownsDrive?.(cfg.driveLetter)) return result('driveLetter', 'ok', 'In use by Archive.');
  const drives = await listDrives();
  if (!drives) return result('driveLetter', 'fail', 'Could not verify Windows drive assignments.');
  const occupied = drives.includes(cfg.sourceRoot);
  return occupied ? result('driveLetter', 'fail', 'Drive letter is already in use. Choose another.')
    : result('driveLetter', 'ok', 'Drive letter is available.');
}

async function checkWinFsp() {
  if (process.platform !== 'win32') return result('winfsp', 'fail', 'WinFsp requires Windows.');
  const cmd = path.join(SYSTEM32, 'reg.exe');
  const runs = await Promise.all(['64', '32'].map((bits) => exec(cmd, ['query', 'HKLM\\SOFTWARE\\WinFsp',
    '/v', 'InstallDir', '/reg:' + bits])));
  return runs.some((run) => run.code === 0) ? result('winfsp', 'ok', 'WinFsp is installed.')
    : result('winfsp', 'fail', 'WinFsp was not found. Install WinFsp before mounting.');
}

async function checkLocal(cfg) {
  try {
    const readable = fs.promises.opendir(cfg.sourceRoot).then((dir) => dir.close());
    await withTimeout(readable, 3000, 'folder check');
    return result('sourceRoot', 'ok', 'Folder is readable.');
  } catch (_) {
    return result('sourceRoot', 'fail', 'Cannot read the folder. Check its location and permissions.');
  }
}

async function hasFile(file) {
  const stat = await statWithTimeout(file).catch(() => null);
  return Boolean(stat?.isFile());
}

async function checkBrowser(cfg) {
  if (cfg.browserMode === 'system') return result('browserPath', 'ok', 'Uses your system browser and its normal history.');
  if (cfg.browserMode === 'custom') {
    return BROWSER_EXES.test(path.win32.basename(cfg.browserPath)) && await hasFile(cfg.browserPath)
      ? result('browserPath', 'ok', 'Configured Chromium browser found.')
      : result('browserPath', 'warn', 'Configured Chromium browser not found. Update its path or select auto mode.');
  }
  const locations = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
    process.env.ProgramW6432, process.env.LOCALAPPDATA].filter(Boolean);
  const candidates = [...new Set(locations)].flatMap((dir) => [
    path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]);
  return (await Promise.all(candidates.map(hasFile))).some(Boolean)
    ? result('browserPath', 'ok', 'Edge or Chrome found.')
    : result('browserPath', 'warn', 'Edge or Chrome not found. Install one, set a Chromium path, or use your system browser.');
}

async function checkVlc(cfg) {
  if (!cfg.vlcPath) return result('vlcPath', 'warn', 'VLC is not configured. The built-in player remains available.');
  return await hasFile(cfg.vlcPath) ? result('vlcPath', 'ok', 'Configured VLC executable found.')
    : result('vlcPath', 'warn', 'Configured VLC executable not found. Update its path to enable VLC playback.');
}

async function checkSettings(cfg, options = {}) {
  const mode = options.mode || 'all';
  const checks = [];
  let remoteNames = [];
  if (cfg.configError) checks.push(result('config', 'fail', cfg.configError));
  else if (mode === 'remotes') {
    const discovery = await listRemotes(cfg);
    remoteNames = discovery.remoteNames;
    checks.push(discovery.error ? result('rclone', 'fail', discovery.error)
      : result('rclone', 'ok', remoteNames.length ? 'Rclone remotes found.' : 'No remotes configured. Run rclone config first.'));
  } else {
    const targets = mode === 'all' ? cfg.sources.filter((source) => source.enabled) : cfg.sourceMode ? [cfg] : [];
    const managed = targets.some((source) => source.sourceMode === 'rclone');
    const discovery = managed ? listRemotes(cfg) : null;
    if (managed) {
      checks.push(...await Promise.all([
        version('rclone', cfg.rclonePath, ['version'], 'Install rclone or set "rclonePath" in config.json.'),
        checkWinFsp(),
      ]));
      ({ remoteNames } = await discovery);
    }
    for (const [i, source] of targets.entries()) {
      const target = { ...cfg, ...source };
      const rows = target.sourceMode === 'local' ? [await checkLocal(target)] : await Promise.all([
        checkRemote(target, discovery), checkDrive(target, options.ownsDrive),
      ]);
      if (targets.length > 1) for (const row of rows) row.key = 'Source ' + (i + 1) + ': ' + row.key;
      checks.push(...rows);
    }
    if (!targets.length) checks.push(result('sourceRoot', 'warn', 'No enabled library sources. Open Settings to connect one.'));
  }

  if (mode === 'all') {
    checks.push(...await Promise.all([
      version('ffmpeg', cfg.ffmpegPath, ['-version'], 'Install FFmpeg or set "ffmpegPath" in config.json.'),
      version('ffprobe', cfg.ffprobePath, ['-version'], 'Install FFmpeg or set "ffprobePath" in config.json.'),
      checkBrowser(cfg),
      checkVlc(cfg),
    ]));
  }
  return { remoteNames, checks };
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

async function checkDirectory(key, dir) {
  try {
    let existing = dir;
    while (true) {
      try {
        if (!(await fs.promises.stat(existing)).isDirectory()) throw new Error();
        await fs.promises.access(existing, fs.constants.W_OK);
        return result(key, 'ok', 'Folder is writable.');
      } catch (err) {
        const parent = path.dirname(existing);
        if (err.code !== 'ENOENT' || existing === parent) throw err;
        existing = parent;
      }
    }
  } catch (_) {
    return result(key, 'fail', 'Folder is not writable. Check its location and permissions.');
  }
}

async function run(cfg, version) {
  console.log('Archive ' + version + ' - environment check\n');

  const { checks } = await checkSettings(cfg);
  const major = Number(process.versions.node.split('.')[0]);
  checks.unshift(
    result('Node', major >= 18 ? 'ok' : 'fail', process.version + (major >= 18 ? '' : ' (need 18 or newer)')),
    result('Platform', process.platform === 'win32' ? 'ok' : 'warn', process.platform),
  );
  const hello = await probeHello(cfg.port);
  const port = !hello && await portFree(cfg.port);
  checks.push(result('Port ' + cfg.port, port || hello ? 'ok' : 'fail',
    hello ? 'In use by Archive.' : port ? 'Free.' : 'In use by another program.'));
  for (const { enabled, sourceMode, rcPort } of cfg.sources) {
    if (!enabled || sourceMode !== 'rclone') continue;
    const rc = await portFree(rcPort);
    checks.push(result('Port ' + rcPort + ' (rc)', rc ? 'ok' : 'warn',
      rc ? 'Free.' : 'In use. Archive needs this port for an rclone mount.'));
  }
  checks.push(...await Promise.all([
    checkDirectory('Data folder', cfg.dataDir),
    checkDirectory('Thumbnails folder', cfg.thumbsDir),
    ...(cfg.browserMode === 'system' ? [] : [withTimeout(checkDirectory('Browser profile', cfg.profileDir), 3000, 'profile check')
      .catch(() => result('Browser profile', 'fail', 'Could not check the profile folder in time.'))]),
  ]));
  const launcher = await hasFile(path.join(cfg.root, 'Archive.exe'));
  checks.push(result('Archive.exe', launcher ? 'ok' : 'warn', launcher ? 'Present.' : 'Missing (run build-launcher.bat).'));

  for (const { key, level, message } of checks) {
    const tag = level === 'ok' ? ' OK ' : level === 'warn' ? 'WARN' : 'FAIL';
    console.log('[' + tag + '] ' + key.padEnd(20) + message);
  }
  const fails = checks.filter((r) => r.level === 'fail').length;
  const warns = checks.filter((r) => r.level === 'warn').length;
  console.log('\n' + (checks.length - fails - warns) + ' OK, ' + warns + ' warning(s), ' + fails + ' failure(s)');
  return fails ? 1 : 0;
}

module.exports = { checkSettings, listDrives, run };