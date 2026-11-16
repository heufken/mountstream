// Archive · lib/config.js · added in M1
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  port: 47831,
  rcPort: 47832,
  sourceRoot: 'X:\\',
  remote: 'gdrive-encrypted:',
  driveLetter: 'X:',
  rcloneCacheDir: 'D:\\rclone-cache',
  rcloneCacheMaxSize: '50G',
  rcloneExtraFlags: [],
  rclonePath: 'rclone',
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

const isPort = (n) => Number.isInteger(n) && n >= 1024 && n <= 65535;

function loadConfig() {
  const file = path.join(ROOT, 'config.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { throw new Error('Cannot read ' + file + ': ' + e.message); }
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1); // Notepad BOM

  let user;
  try { user = JSON.parse(raw); }
  catch (e) { throw new Error('config.json is not valid JSON: ' + e.message); }

  const cfg = Object.assign({}, DEFAULTS, user, {
    privacy: Object.assign({}, DEFAULTS.privacy, user.privacy || {}),
  });

  const problems = [];
  if (!isPort(cfg.port)) problems.push('"port" must be an integer 1024-65535');
  if (!isPort(cfg.rcPort)) problems.push('"rcPort" must be an integer 1024-65535');
  if (cfg.port === cfg.rcPort) problems.push('"port" and "rcPort" must differ');
  if (!Number.isFinite(cfg.graceSeconds) || cfg.graceSeconds < 5) problems.push('"graceSeconds" must be at least 5');
  if (!Array.isArray(cfg.extensions) || cfg.extensions.length === 0) problems.push('"extensions" must be a non-empty list');
  if (!Array.isArray(cfg.rcloneExtraFlags)) problems.push('"rcloneExtraFlags" must be a list');
  if (problems.length) throw new Error('config.json: ' + problems.join('; '));

  cfg.extensions = cfg.extensions.map((e) => String(e).toLowerCase().replace(/^\./, ''));

  cfg.root = ROOT;
  cfg.dataDir = path.join(ROOT, 'data');
  cfg.logsDir = path.join(ROOT, 'data', 'logs');
  cfg.backupsDir = path.join(ROOT, 'data', 'backups');
  cfg.thumbsDir = path.join(ROOT, 'thumbs');
  cfg.previewsDir = path.join(ROOT, 'previews');
  cfg.publicDir = path.join(ROOT, 'public');
  return cfg;
}

module.exports = { loadConfig, ROOT };