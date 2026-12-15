// Archive · lib/config.js · added in M1
'use strict';

const fs = require('fs');
const { createHash, randomUUID } = require('crypto');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const BOOTSTRAP_PORT = 47831;
const snapshots = new WeakMap();
const SOURCE_KEYS = ['sourceMode', 'sourceRoot', 'remote', 'driveLetter', 'diskCache'];
const APP_KEYS = ['browserMode', 'browserPath', 'vlcPath'];
const MACHINE_KEYS = [...SOURCE_KEYS, ...APP_KEYS, 'sources'];
const SOURCE_RECORD_KEYS = new Set([...SOURCE_KEYS, 'id', 'enabled']);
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
const pick = (object, keys) => Object.fromEntries(keys.map((key) => [key, object[key]]));
const publicSources = (sources) => sources.map(({ rcPort, ...source }) => source);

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

function normalizeSource(input, legacy = false) {
  const inferMode = legacy && !Object.hasOwn(input, 'sourceMode');
  let { sourceMode, sourceRoot = '', remote = '', driveLetter = DEFAULTS.driveLetter } = input;
  const diskCache = Object.hasOwn(input, 'diskCache') ? input.diskCache : false;
  const enabled = Object.hasOwn(input, 'enabled') ? input.enabled : true;
  check(inferMode || sourceMode === 'local' || sourceMode === 'rclone' || (legacy && sourceMode === ''),
    'Choose local or rclone source mode.');
  check(typeof diskCache === 'boolean', '"diskCache" must be true or false.');
  check(typeof enabled === 'boolean', '"enabled" must be true or false.');
  for (const key of ['sourceRoot', 'remote', 'driveLetter']) {
    check(!Object.hasOwn(input, key) || safeString(input[key]), '"' + key + '" must be text without control characters.');
  }
  check(driveLetter === '' || /^[a-z]:$/i.test(driveLetter), 'Enter a drive letter like X:.');
  driveLetter = driveLetter.toUpperCase();
  if (inferMode) {
    sourceRoot = normalizePath(sourceRoot);
    const driveRoot = driveLetter + '\\';
    const onDrive = sourceRoot.startsWith(driveRoot);
    sourceMode = remote && (!sourceRoot || onDrive) ? 'rclone' : sourceRoot ? 'local' : '';
    if (sourceMode === 'rclone' && onDrive && sourceRoot !== driveRoot) {
      const joiner = /[\\/]$/.test(remote) || remote.indexOf(':') === remote.length - 1 ? '' : '/';
      remote += joiner + sourceRoot.slice(driveRoot.length).replace(/\\/g, '/');
    }
  }
  if (sourceMode === 'rclone') {
    check(remoteName(remote), 'Choose a named rclone remote, for example library: or library:Videos.');
    check(driveLetter !== '', 'Enter a drive letter like X:.');
    return { sourceMode, sourceRoot: driveLetter + '\\', remote: remote.replace(/\\/g, '/'), driveLetter, diskCache, enabled };
  }
  if (sourceMode === 'local') {
    check(isAbsolute(sourceRoot), 'Enter an absolute folder path, for example C:\\Videos or \\\\server\\share.');
    sourceRoot = normalizePath(sourceRoot);
  } else sourceRoot = '';
  return { sourceMode, sourceRoot, remote: '', driveLetter: '', diskCache, enabled };
}

function canonicalRemote(remote) {
  const colon = remote.indexOf(':') + 1;
  let subpath = path.posix.normalize(remote.slice(colon));
  if (subpath.length > 1 && subpath.endsWith('/')) subpath = subpath.slice(0, -1);
  return remote.slice(0, colon) + (subpath === '.' ? '' : subpath);
}

function containsRoot(root, child) {
  if (root === child) return true;
  if (root === '') return child !== '..' && !child.startsWith('../');
  return child.startsWith(root.endsWith('/') ? root : root + '/');
}

function overlaps(a, b) {
  return containsRoot(a, b) || containsRoot(b, a);
}

function overlapsRemote(a, b) {
  const colon = a.indexOf(':') + 1;
  if (!b.startsWith(a.slice(0, colon))) return false;
  a = a.slice(colon);
  b = b.slice(colon);
  // Absolute and home-relative targets can be different (for example on SFTP).
  return a.startsWith('/') === b.startsWith('/') && overlaps(a, b);
}

function assignSourceIdsAndPorts(cfg) {
  const ids = new Set();
  const active = [];
  let port = cfg.rcPort;
  const nextPort = (current) => current === 65535 ? 1024 : current + 1;
  for (const source of cfg.sources) {
    const { sourceMode, sourceRoot, driveLetter, enabled } = source;
    const root = windowsAbsolute(sourceRoot) ? sourceRoot.toLowerCase().replace(/\\/g, '/') : sourceRoot;
    const remote = sourceMode === 'rclone' ? canonicalRemote(source.remote) : '';
    const id = createHash('sha256').update(sourceMode + ':' + (remote || root)).digest('hex');
    check(!ids.has(id), 'Duplicate library source targets are not allowed.');
    ids.add(id);
    source.id = id;
    if (!enabled) continue;
    for (const previous of active) {
      check(!driveLetter || driveLetter !== previous.driveLetter, 'Enabled managed sources must use different drive letters.');
      check(!overlaps(root, previous.root) && !(remote && previous.remote && overlapsRemote(remote, previous.remote)),
        'Enabled library source roots must not overlap.');
    }
    active.push({ root, remote, driveLetter });
    if (remote) {
      if (port === cfg.port) port = nextPort(port);
      source.rcPort = port;
      port = nextPort(port);
    }
  }
}

function normalize(user) {
  const cfg = { ...DEFAULTS, ...user, privacy: { ...DEFAULTS.privacy, ...user.privacy } };
  check(isPort(cfg.port), '"port" must be an integer from 1024 to 65535.');
  check(isPort(cfg.rcPort), '"rcPort" must be an integer from 1024 to 65535.');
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
  for (const key of ['browserPath', 'vlcPath']) {
    check(safeString(cfg[key]), '"' + key + '" must be text without control characters.');
  }
  cfg.profileDir = normalizePath(cfg.profileDir);
  cfg.rcloneCacheDir = normalizePath(cfg.rcloneCacheDir);
  cfg.browserPath = normalizePath(cfg.browserPath);
  cfg.vlcPath = normalizePath(cfg.vlcPath);
  if (!Object.hasOwn(user, 'browserMode') && cfg.browserPath) cfg.browserMode = 'custom';
  check(['auto', 'custom', 'system'].includes(cfg.browserMode), 'Choose auto, custom, or system browser mode.');
  check(cfg.browserMode !== 'custom' || cfg.browserPath !== '', 'Choose a Chromium browser executable for custom mode.');
  cfg.sourcesExplicit = Object.hasOwn(user, 'sources');
  if (cfg.sourcesExplicit) {
    check(Array.isArray(user.sources), '"sources" must be a list of library source objects.');
    cfg.sources = Array.from(user.sources, (source) => {
      check(isObject(source) && Object.keys(source).every((key) => SOURCE_RECORD_KEYS.has(key)),
        'Each library source must be an object with only supported source fields.');
      check(!Object.hasOwn(source, 'id') || safeString(source.id), '"id" must be text without control characters.');
      return normalizeSource(source);
    });
    cfg.diskCacheExplicit = true;
    cfg.diskCache = false;
  } else {
    cfg.diskCacheExplicit = Object.hasOwn(user, 'diskCache');
    const legacy = normalizeSource({
      ...user, enabled: true, diskCache: cfg.diskCacheExplicit ? user.diskCache : legacyDiskCache(cfg.rcloneExtraFlags),
    }, true);
    cfg.sources = legacy.sourceMode ? [legacy] : [];
    cfg.diskCache = legacy.diskCache;
  }
  assignSourceIdsAndPorts(cfg);
  const main = cfg.sources.find((source) => source.enabled);
  cfg.sourceMode = main?.sourceMode || '';
  cfg.sourceRoot = main?.sourceRoot || '';
  cfg.remote = main?.remote || '';
  cfg.driveLetter = main?.driveLetter || DEFAULTS.driveLetter;
  cfg.diskCache = main?.diskCache ?? cfg.diskCache;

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
  return { ...pick(cfg, [...SOURCE_KEYS, ...APP_KEYS]), sources: publicSources(cfg.sources) };
}

function prepareSettings(cfg, patch) {
  const snapshot = snapshots.get(cfg);
  check(snapshot && !cfg.configError, cfg.configError || 'Reload settings before saving.');
  check(isObject(patch) && Object.keys(patch).every((key) => MACHINE_KEYS.includes(key)),
    'Settings contain an unsupported field.');
  const user = { ...snapshot.user, ...pick(cfg, APP_KEYS), ...patch };
  const sourceChanges = SOURCE_KEYS.filter((key) => Object.hasOwn(patch, key));
  if (!Object.hasOwn(user, 'sources')) {
    for (const key of SOURCE_KEYS) if (!Object.hasOwn(patch, key)) user[key] = cfg[key];
    if (!cfg.diskCacheExplicit && user.diskCache === cfg.diskCache) delete user.diskCache;
  } else if (!Object.hasOwn(patch, 'sources') && sourceChanges.length) {
    const sources = publicSources(cfg.sources);
    const mainIndex = sources.findIndex((source) => source.enabled);
    const source = { ...pick(cfg, SOURCE_KEYS), ...pick(patch, sourceChanges), enabled: true };
    if (mainIndex < 0) sources.unshift(source);
    else sources[mainIndex] = source;
    user.sources = sources;
  }
  for (const [key, exe] of [['browserPath', BROWSER_EXES], ['vlcPath', /^vlc\.exe$/i]]) {
    if (Object.hasOwn(patch, key) && user[key] !== '' && user[key] !== cfg[key]) {
      check(safeString(user[key]) && isAbsolute(user[key]) && exe.test(path.win32.basename(user[key])),
        key === 'vlcPath' ? 'Choose an absolute path to vlc.exe.' : 'Choose an absolute path to a supported Chromium executable.');
    }
  }
  const next = normalize(user);
  Object.assign(user, pick(next, APP_KEYS));
  if (Object.hasOwn(user, 'sources')) {
    user.sources = publicSources(next.sources);
    for (const key of SOURCE_KEYS) delete user[key];
  } else {
    Object.assign(user, pick(next, SOURCE_KEYS));
    if (!next.diskCacheExplicit) delete user.diskCache;
    if (next.sourceMode !== 'local') delete user.sourceRoot;
    if (next.sourceMode !== 'rclone') {
      delete user.remote;
      delete user.driveLetter;
    }
  }
  snapshots.set(next, { ...snapshot, user, pending: true });
  return next;
}

function saveSettings(next, apply) {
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
  } catch (err) {
    try { fs.unlinkSync(temp); } catch (_) { /* never created or already removed */ }
    if (err.statusCode === 409) throw err;
    throw new Error('Could not save config.json. Check that the Archive folder is writable and try again.');
  }

  // Keep the previous source list if the new catalog cannot be opened or published.
  try {
    apply?.();
  } catch (err) {
    if (fs.readFileSync(file, 'utf8') !== text) throw new Error('Settings changed during activation.', { cause: err });
    if (snapshot.text === null) fs.unlinkSync(file);
    else {
      fs.writeFileSync(temp, snapshot.text, { flag: 'wx' });
      try { fs.renameSync(temp, file); }
      finally { fs.rmSync(temp, { force: true }); }
    }
    throw err;
  }
  snapshots.set(next, { file, text, user });
}

module.exports = { BOOTSTRAP_PORT, BROWSER_EXES, loadConfig, prepareSettings, saveSettings, machineSettings, remoteName, ROOT };