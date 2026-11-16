// Archive · lib/doctor.js · added in M1
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const cp = require('child_process');
const { probeHello } = require('./util');

const results = [];

function add(level, name, detail) {
  results.push(level);
  const tag = level === 'ok' ? ' OK ' : level === 'warn' ? 'WARN' : 'FAIL';
  console.log('[' + tag + '] ' + name.padEnd(20) + detail);
}

function checkTool(name, cmd, cmdArgs, hint) {
  const r = cp.spawnSync(cmd, cmdArgs, { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (r.error) {
    const why = r.error.code === 'ENOENT' ? 'not found ("' + cmd + '")' : r.error.message;
    return add('fail', name, why + '. ' + hint);
  }
  const first = ((r.stdout || '') + (r.stderr || '')).split(/\r?\n/)[0].trim();
  return add('ok', name, first || ('exit code ' + r.status));
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

function checkWritable(name, dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, '.doctor-' + process.pid + '.tmp');
    fs.writeFileSync(f, 'x');
    fs.unlinkSync(f);
    add('ok', name, dir);
  } catch (e) {
    add('fail', name, 'not writable: ' + dir + ' (' + e.message + ')');
  }
}

async function run(cfg, version) {
  console.log('Archive ' + version + ' - environment check\n');

  const major = parseInt(process.versions.node.split('.')[0], 10);
  add(major >= 18 ? 'ok' : 'fail', 'Node', process.version + (major >= 18 ? '' : ' (need 18 or newer)'));
  add(process.platform === 'win32' ? 'ok' : 'warn', 'Platform', process.platform);
  add('ok', 'config.json', 'loaded from ' + path.join(cfg.root, 'config.json'));

  checkTool('ffmpeg', cfg.ffmpegPath, ['-version'], 'Install it (winget install Gyan.FFmpeg) or set "ffmpegPath".');
  checkTool('ffprobe', cfg.ffprobePath, ['-version'], 'It ships with ffmpeg; set "ffprobePath" if needed.');
  checkTool('rclone', cfg.rclonePath, ['version'], 'Install rclone or set "rclonePath".');

  if (cfg.vlcPath) {
    add(fs.existsSync(cfg.vlcPath) ? 'ok' : 'warn', 'VLC', cfg.vlcPath + (fs.existsSync(cfg.vlcPath) ? '' : ' (not found, "Open in VLC" will be disabled)'));
  } else {
    add('warn', 'VLC', 'vlcPath not set ("Open in VLC" will be disabled)');
  }

  add(fs.existsSync(cfg.browserPath) ? 'ok' : 'fail', 'Browser (Helium)',
    cfg.browserPath + (fs.existsSync(cfg.browserPath) ? '' : ' (not found, fix "browserPath")'));

  try {
    fs.mkdirSync(cfg.profileDir, { recursive: true });
    add('ok', 'Browser profile', cfg.profileDir);
  } catch (e) {
    add('fail', 'Browser profile', 'cannot create ' + cfg.profileDir + ' (' + e.message + ')');
  }

  const hello = await probeHello(cfg.port);
  if (hello) add('ok', 'Port ' + cfg.port, 'in use by the running Archive server (' + hello.version + ')');
  else add((await portFree(cfg.port)) ? 'ok' : 'fail', 'Port ' + cfg.port, (await portFree(cfg.port)) ? 'free' : 'used by another program');
  add((await portFree(cfg.rcPort)) ? 'ok' : 'warn', 'Port ' + cfg.rcPort + ' (rc)', (await portFree(cfg.rcPort)) ? 'free' : 'in use (Archive needs it for the rclone mount)');

  checkWritable('Data folder', cfg.dataDir);
  checkWritable('Thumbnails folder', cfg.thumbsDir);

  add(fs.existsSync(cfg.sourceRoot) ? 'ok' : 'warn', 'Source (' + cfg.sourceRoot + ')',
    fs.existsSync(cfg.sourceRoot) ? 'reachable' : 'not available now (Archive mounts it when it starts)');

  add(fs.existsSync(path.join(cfg.root, 'Archive.exe')) ? 'ok' : 'warn', 'Archive.exe',
    fs.existsSync(path.join(cfg.root, 'Archive.exe')) ? 'present' : 'missing (run build-launcher.bat)');

  const fails = results.filter((r) => r === 'fail').length;
  const warns = results.filter((r) => r === 'warn').length;
  console.log('\n' + (results.length - fails - warns) + ' OK, ' + warns + ' warning(s), ' + fails + ' failure(s)');
  return fails ? 1 : 0;
}

module.exports = { run };