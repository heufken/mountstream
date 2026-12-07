// Archive · lib/config.js · added in M1
'use strict';

const fs = require('fs');
const { randomUUID } = require('crypto');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const BOOTSTRAP_PORT = 47831;
const snapshots = new WeakMap();
const MACHINE_KEYS = ['sourceMode', 'sourceRoot', 'remote', 'driveLetter', 'diskCache',
  'browserMode', 'browserPath', 'vlcPath'];
const BROWSER_EXES = /^(chrome|chromium|msedge|helium|brave|vivaldi)\.exe$/i;
const REMOTE_NAME = /^[\w\p{L}\p{N}.+@]+(?:[ -]+[\w\p{L}\p{N}.+@-]+)*:/u;
const CONTROL = /[\x00-\x1f\x7f]/;

const DEFAULTS = {
  port: BOOTSTRAP_PORT,
  rcPort: 47832,
  sourceMode: '',
  sourceRoot: '',
  remote: '',
  driveLetter: 'X:',
  rcloneCacheDir: path.join(ROOT, 'rclone-cache'),
  rcloneCacheMaxSize: '5G',
  rcloneExtraFlags: [],
  rclonePath: 'rclone',
  browserMode: 'auto',
  browserPath: '',
  profileDir: path.join(ROOT, 'profile'),
  nodePath: 'node',
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
  vlcPath: '',
  extensions: ['mp4', 'mkv', 'avi', 'ts'],
  thumbPercent: 40,
  thumbWidth: 480,
  scanThreads: 4,
  graceSeconds: 120,
  privacy: { blurThumbsByDefault: false, coverKey: 'Backquote' },
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPort = (n) => Number.isInteger(n) && n >= 1024 && n <= 65535;
const safeString = (value) => typeof value === 'string' && !CONTROL.test(value);
const windowsAbsolute = (value) => /^(?:[a-z]:[\\/]|[\\/]{2}[^?.\\/][^\\/]*[\\/][^\\/]+)/i.test(value);
const isAbsolute = (value) => windowsAbsolute(value) || (process.platform !== 'win32' && path.isAbsolute(value));
const remoteName = (value) => {
  const match = safeString(value) && REMOTE_NAME.exec(value);
  // Rclone interprets a single ASCII letter followed by ":" as a drive on Windows.
  return match && !/^[a-z]:$/i.test(match[0]) ? match[0].slice(0, -1) : '';
};

function normalizePath(value) {
  if (!value) return '';
  const style = windowsAbsolute(value) ? path.win32 : path;
  const absolute = windowsAbsolute(value) ? style.normalize(value) : style.resolve(ROOT, value);
  const root = style.parse(absolute).root;
  const clean = root + absolute.slice(root.length).replace(/[\\/]+$/, '');
  return clean.replace(/^[a-z](?=:)/i, (ch) => ch.toUpperCase());
}

function legacyDiskCache(flags) {
  let mode = 'off';
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--vfs-cache-mode') mode = flags[++i];
    else if (flag.startsWith('--vfs-cache-mode=')) mode = flag.slice('--vfs-cache-mode='.length);
  }
  return /^(full|writes|minimal)$/i.test(mode);
}

function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { statusCode: 400 });
}

function normalize(user) {
  const cfg = { ...DEFAULTS, ...user, privacy: { ...DEFAULTS.privacy, ...user.privacy } };
  check(isPort(cfg.port), '"port" must be an integer from 1024 to 65535.');
  check(isPort(cfg.rcPort), '"rcPort" must be an integer from 1024 to 65535.');
  check(cfg.port !== cfg.rcPort, '"port" and "rcPort" must differ.');
  check(Number.isFinite(cfg.graceSeconds) && cfg.graceSeconds >= 5, '"graceSeconds" must be at least 5.');
  check(Array.isArray(cfg.extensions) && cfg.extensions.length > 0 && cfg.extensions.every(safeString),
    '"extensions" must be a non-empty list of strings.');
  check(Array.isArray(cfg.rcloneExtraFlags) && cfg.rcloneExtraFlags.every(
    (flag) => safeString(flag) || Number.isFinite(flag) || typeof flag === 'boolean' || flag === null),
  '"rcloneExtraFlags" must be a list of command arguments.');
  cfg.rcloneExtraFlags = cfg.rcloneExtraFlags.map(String);
  check((typeof cfg.rcloneCacheMaxSize === 'string' &&
    /^(?:off|(?:\d+(?:\.\d*)?|\.\d+)(?:b|[kmgtpe](?:i(?:b)?)?)?)$/i.test(cfg.rcloneCacheMaxSize)) ||
    (Number.isSafeInteger(cfg.rcloneCacheMaxSize) && cfg.rcloneCacheMaxSize >= 0),
  '"rcloneCacheMaxSize" must be a size like "5G" or "off".');
  for (const key of ['rcloneCacheDir', 'rclonePath', 'nodePath', 'ffmpegPath', 'ffprobePath', 'profileDir']) {
    check(safeString(cfg[key]) && cfg[key] !== '', '"' + key + '" must be a non-empty path.');
  }
  for (const key of ['sourceRoot', 'remote', 'driveLetter', 'browserPath', 'vlcPath']) {
    check(safeString(cfg[key]), '"' + key + '" must be text without control characters.');
  }
  cfg.profileDir = normalizePath(cfg.profileDir);
  cfg.rcloneCacheDir = normalizePath(cfg.rcloneCacheDir);
  cfg.browserPath = normalizePath(cfg.browserPath);
  cfg.vlcPath = normalizePath(cfg.vlcPath);
  cfg.diskCacheExplicit = Object.hasOwn(user, 'diskCache');
  check(!cfg.diskCacheExplicit || typeof cfg.diskCache === 'boolean', '"diskCache" must be true or false.');
  if (!cfg.diskCacheExplicit) cfg.diskCache = legacyDiskCache(cfg.rcloneExtraFlags);
  if (!Object.hasOwn(user, 'browserMode') && cfg.browserPath) cfg.browserMode = 'custom';
  check(['auto', 'custom', 'system'].includes(cfg.browserMode), 'Choose auto, custom, or system browser mode.');
  check(cfg.browserMode !== 'custom' || cfg.browserPath !== '', 'Choose a Chromium browser executable for custom mode.');
  check(['', 'local', 'rclone'].includes(cfg.sourceMode), 'Choose local or rclone source mode.');
  check(cfg.driveLetter === '' || /^[a-z]:$/i.test(cfg.driveLetter), 'Enter a drive letter like X:.');
  cfg.driveLetter = cfg.driveLetter.toUpperCase();

  if (!Object.hasOwn(user, 'sourceMode')) {
    cfg.sourceRoot = normalizePath(cfg.sourceRoot);
    const driveRoot = cfg.driveLetter + '\\';
    const onDrive = cfg.sourceRoot.startsWith(driveRoot);
    cfg.sourceMode = cfg.remote && (!cfg.sourceRoot || onDrive) ? 'rclone' : cfg.sourceRoot ? 'local' : '';
    if (cfg.sourceMode === 'rclone' && onDrive && cfg.sourceRoot !== driveRoot) {
      const joiner = /[\\/]$/.test(cfg.remote) || cfg.remote.indexOf(':') === cfg.remote.length - 1 ? '' : '/';
      cfg.remote += joiner + cfg.sourceRoot.slice(driveRoot.length).replace(/\\/g, '/');
    }
  }
  if (cfg.sourceMode === 'local') {
    check(isAbsolute(cfg.sourceRoot), 'Enter an absolute folder path, for example C:\\Videos or \\\\server\\share.');
    cfg.sourceRoot = normalizePath(cfg.sourceRoot);
  } else if (cfg.sourceMode === 'rclone') {
    check(remoteName(cfg.remote), 'Choose a named rclone remote, for example library: or library:Videos.');
    check(cfg.driveLetter !== '', 'Enter a drive letter like X:.');
    cfg.remote = cfg.remote.replace(/\\/g, '/');
    cfg.sourceRoot = cfg.driveLetter + '\\';
  } else {
    cfg.sourceRoot = '';
  }
  if (cfg.sourceMode !== 'rclone') {
    cfg.remote = '';
    cfg.driveLetter = DEFAULTS.driveLetter;
  }

  cfg.configError = '';
  cfg.extensions = cfg.extensions.map((e) => e.toLowerCase().replace(/^\./, ''));

  cfg.root = ROOT;
  cfg.dataDir = path.join(ROOT, 'data');
  cfg.logsDir = path.join(ROOT, 'data', 'logs');
  cfg.backupsDir = path.join(ROOT, 'data', 'backups');
  cfg.thumbsDir = path.join(ROOT, 'thumbs');
  cfg.previewsDir = path.join(ROOT, 'previews');
  cfg.publicDir = path.join(ROOT, 'public');
  return cfg;
}

function loadConfig(file = CONFIG_FILE) {
  let text = null;
  let user = {};
  let configError = '';
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (err) {
    if (err.code !== 'ENOENT') configError = 'Cannot read config.json. Check its permissions, then restart Archive.';
  }
  if (text !== null) {
    try {
      user = JSON.parse(text.replace(/^\uFEFF/, '')); // Notepad BOM
      if (!isObject(user)) throw new Error();
    } catch (_) {
      configError = 'config.json must contain a valid JSON object. Repair the file or move it aside, then restart Archive.';
    }
  }

  if (!configError) {
    try {
      const cfg = normalize(user);
      snapshots.set(cfg, { file, text, user });
      return cfg;
    } catch (err) {
      if (err.statusCode !== 400) throw err;
      configError = 'Fix config.json and restart Archive. ' + err.message;
    }
  }
  return { ...normalize({}), configError };
}

function machineSettings(cfg) {
  return Object.fromEntries(MACHINE_KEYS.map((key) => [key, cfg[key]]));
}

function prepareSettings(cfg, patch) {
  const snapshot = snapshots.get(cfg);
  check(snapshot && !cfg.configError, cfg.configError || 'Reload settings before saving.');
  check(isObject(patch) && Object.keys(patch).every((key) => MACHINE_KEYS.includes(key)),
    'Settings contain an unsupported field.');
  const { diskCache, ...settings } = machineSettings(cfg);
  const user = { ...snapshot.user, ...settings, ...patch };
  if (!cfg.diskCacheExplicit && user.diskCache === diskCache) delete user.diskCache;
  for (const [key, exe] of [['browserPath', BROWSER_EXES], ['vlcPath', /^vlc\.exe$/i]]) {
    if (Object.hasOwn(patch, key) && user[key] !== '' && user[key] !== cfg[key]) {
      check(safeString(user[key]) && isAbsolute(user[key]) && exe.test(path.win32.basename(user[key])),
        key === 'vlcPath' ? 'Choose an absolute path to vlc.exe.' : 'Choose an absolute path to a supported Chromium executable.');
    }
  }
  const next = normalize(user);
  Object.assign(user, machineSettings(next));
  if (!next.diskCacheExplicit) delete user.diskCache;
  if (next.sourceMode !== 'local') delete user.sourceRoot;
  if (next.sourceMode !== 'rclone') {
    delete user.remote;
    delete user.driveLetter;
  }
  snapshots.set(next, { ...snapshot, user, pending: true });
  return next;
}

function saveSettings(next) {
  const snapshot = snapshots.get(next);
  check(snapshot && snapshot.pending, 'Prepare settings before saving.');
  const { file, user } = snapshot;
  const text = JSON.stringify(user, null, 2) + '\n';
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, text, { flag: 'wx' });
    let current = null;
    try { current = fs.readFileSync(file, 'utf8'); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (current !== snapshot.text) {
      throw Object.assign(new Error('config.json changed on disk. Restart Archive before saving settings.'), { statusCode: 409 });
    }
    fs.renameSync(temp, file);
    snapshots.set(next, { file, text, user });
  } catch (err) {
    try { fs.unlinkSync(temp); } catch (_) { /* never created or already removed */ }
    if (err.statusCode === 409) throw err;
    throw new Error('Could not save config.json. Check that the Archive folder is writable and try again.');
  }
}

module.exports = { BOOTSTRAP_PORT, BROWSER_EXES, loadConfig, prepareSettings, saveSettings, machineSettings, remoteName, ROOT };