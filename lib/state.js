// Archive · lib/state.js · added in M5
'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const log = require('./log');
const { writeJsonAtomic } = require('./util');

const VERSION = 1;
const SAVE_DEBOUNCE_MS = 400;
const SAVE_RETRY_MS = 10000;
const DAILY_KEEP = 14;
const SNAPSHOT_KEEP = 5;
const DAILY = /^state-(\d{4}-\d{2}-\d{2})\.json$/;
const SNAPSHOT = /^state-(import|clear)-(\d{13})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/;
const MAX_TAGS = 100;
const MAX_TAG_LEN = 80;
const MAX_SAVED = 100;
const MAX_VIEW_HASH = 32768;
const ITEM_ID_RE = /^[0-9a-f]{16}$/;

let cfg = null;
let state = empty();
let dirty = false;
let timer = null;
let retryTimer = null;
let lastBackupDay = '';
let latestBackup = {};
let dailyFailed = false;
let snapshotFailed = false;
let lastSavedAt = 0;
let lastError = '';
let readOnly = false;

function empty() {
  return { version: VERSION, items: {}, savedSearches: [], prefs: {} };
}

function bad(message, status) {
  const err = new Error(message);
  err.status = status || 400;
  return err;
}

function requireWritable() {
  if (readOnly) throw bad(lastError, 503);
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stateFile() {
  return path.join(cfg.dataDir, 'state.json');
}

function backupsDir() {
  const dir = cfg.backupsDir || path.join(cfg.dataDir, 'backups');
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('State backups require a regular directory.');
  return dir;
}

function dayStamp(date) {
  const d = date || new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function cleanTag(value) {
  return String(value == null ? '' : value).trim().slice(0, MAX_TAG_LEN);
}

// Tags are case-insensitive for comparison, but the first spelling is kept.
function cleanTags(list, strict) {
  if (list == null) return [];
  if (!Array.isArray(list)) {
    if (strict) throw bad('"tags" must be a list of strings');
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const value of list) {
    if (typeof value !== 'string') {
      if (strict) throw bad('"tags" must be a list of strings');
      continue;
    }
    if (out.length >= MAX_TAGS) continue;
    const tag = cleanTag(value);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

function cleanSavedSearches(list, strict) {
  if (list == null) return [];
  if (!Array.isArray(list)) {
    if (strict) throw bad('"savedSearches" must be a list');
    return [];
  }
  const out = [];
  const names = new Set();
  for (const raw of list) {
    if (!isPlainObject(raw) || typeof raw.name !== 'string') {
      if (strict) throw bad('each saved search needs a "name" string');
      continue;
    }
    const { q, viewHash } = raw;
    const hasViewHash = 'viewHash' in raw;
    if ((!hasViewHash || 'q' in raw) && typeof q !== 'string') {
      if (strict) throw bad('saved search "q" must be a string');
      continue;
    }
    const name = raw.name.trim().slice(0, 80);
    if (!name) {
      if (strict) throw bad('saved search "name" must not be empty');
      continue;
    }
    if (out.length >= MAX_SAVED) continue;
    const key = name.toLowerCase();
    if (names.has(key)) continue;
    const validViewHash = hasViewHash && typeof viewHash === 'string' && viewHash.length <= MAX_VIEW_HASH;
    if (hasViewHash && !validViewHash && strict) {
      throw bad('saved view "viewHash" must be a string of at most ' + MAX_VIEW_HASH + ' characters');
    }
    if (validViewHash && new URLSearchParams(viewHash).getAll('location').some((id) => !/^[0-9a-f]+$/.test(id))) {
      if (strict) throw bad('Saved views must use library source IDs, not paths.');
      continue;
    }
    if (!validViewHash && typeof q !== 'string') continue;
    names.add(key);
    out.push(validViewHash ? { name, viewHash } : { name, q: q.slice(0, 4000) });
  }
  return out;
}

function cleanPrefs(raw, strict) {
  if (raw == null) return {};
  if (!isPlainObject(raw)) {
    if (strict) throw bad('"prefs" must be an object');
    return {};
  }
  const out = {};
  const fields = {
    view: (v) => v === 'grid' || v === 'list',
    density: Number.isFinite,
    blur: (v) => typeof v === 'boolean',
    hoverScrub: (v) => typeof v === 'boolean',
    autoplayNext: (v) => typeof v === 'boolean',
    showUpNext: (v) => typeof v === 'boolean',
    player: (v) => v === 'built-in' || v === 'vlc',
  };
  for (const [key, valid] of Object.entries(fields)) {
    if (!Object.hasOwn(raw, key)) continue;
    if (valid(raw[key])) out[key] = raw[key];
    else if (strict) throw bad('Invalid preference: ' + key);
  }
  return out;
}

function normalizeItem(raw) {
  if (!isPlainObject(raw)) throw bad('item must be an object');
  if (raw.tags === null) throw bad('"tags" must be a list of strings');
  return mergeItem(null, raw);
}

function isEmptyItem(item) {
  return !item || Object.keys(item).length === 0;
}

function mergeItem(base, patch) {
  if (!isPlainObject(patch)) throw bad('item patch must be an object');
  const out = Object.assign({}, base);
  for (const key of ['fav', 'seen', 'hidden']) {
    if (!(key in patch)) continue;
    if (typeof patch[key] !== 'boolean') throw bad('"' + key + '" must be true or false');
    if (patch[key]) out[key] = true;
    else delete out[key];
  }
  if ('tags' in patch) {
    const tags = cleanTags(patch.tags, true);
    if (tags.length) out.tags = tags;
    else delete out.tags;
  }
  if ('pos' in patch) {
    if (!Number.isFinite(patch.pos) || patch.pos < 0) throw bad('"pos" must be a non-negative number');
    if (patch.pos === 0) delete out.pos;
    else out.pos = patch.pos < Number.MAX_SAFE_INTEGER / 1000
      ? Math.round(patch.pos * 1000) / 1000 : patch.pos;
  }
  if ('lastPlayed' in patch) {
    if (!Number.isFinite(patch.lastPlayed) || patch.lastPlayed < 0) throw bad('"lastPlayed" must be a non-negative number');
    if (patch.lastPlayed > 0) out.lastPlayed = Math.floor(patch.lastPlayed);
    else delete out.lastPlayed;
  }
  if ('plays' in patch) {
    if (!Number.isInteger(patch.plays) || patch.plays < 0) throw bad('"plays" must be a non-negative integer');
    if (patch.plays > 0) out.plays = patch.plays;
    else delete out.plays;
  }
  return out;
}

function normalizeState(data) {
  if (!isPlainObject(data)) throw bad('state must be an object');
  if ('version' in data && data.version !== VERSION) throw bad('unsupported state version');
  if (!isPlainObject(data.items)) throw bad('"items" must be an object');
  if (data.savedSearches === null) throw bad('"savedSearches" must be a list');
  if (data.prefs === null) throw bad('"prefs" must be an object');

  const out = empty();
  for (const [id, item] of Object.entries(data.items)) {
    if (!ITEM_ID_RE.test(id)) throw bad('bad video id in "items"');
    const clean = normalizeItem(item);
    if (!isEmptyItem(clean)) out.items[id] = clean;
  }
  out.savedSearches = cleanSavedSearches(data.savedSearches, true);
  out.prefs = cleanPrefs(data.prefs, true);
  return out;
}

function load() {
  let raw;
  try {
    raw = fs.readFileSync(stateFile(), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return empty();
    throw e;
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (_) {
    throw new Error('invalid JSON');
  }
  return normalizeState(data);
}

function backupFailed() {
  return dailyFailed || snapshotFailed;
}

function regularBackup(stat) {
  return stat?.isFile() && stat.nlink === 1;
}

function pruneBackups() {
  const removed = { files: 0, bytes: 0 };
  if (!cfg || readOnly) return removed;
  const groups = { daily: [], import: [], clear: [] };
  try {
    const dir = backupsDir();
    for (const name of fs.readdirSync(dir)) {
      const snapshot = SNAPSHOT.exec(name);
      const daily = !snapshot && DAILY.exec(name);
      if (!snapshot && !daily) continue;
      const date = daily && new Date(daily[1] + 'T12:00:00');
      if (daily && dayStamp(date) !== daily[1]) continue;
      const stat = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
      if (!regularBackup(stat)) continue;
      const kind = snapshot ? snapshot[1] : 'daily';
      const time = snapshot ? Number(snapshot[2]) : date.getTime();
      groups[kind].push({ name, time, mtime: stat.mtimeMs });
    }
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('Cannot list state backups: ' + e.message);
    return removed;
  }

  for (const [kind, copies] of Object.entries(groups)) {
    const keep = kind === 'daily' ? DAILY_KEEP : SNAPSHOT_KEEP;
    if (copies.length <= keep) continue;
    // Protect the current copy across clock rollback and retries of failed deletes.
    const latest = latestBackup[kind];
    copies.sort((a, b) => (b.name === latest) - (a.name === latest) || b.time - a.time || b.mtime - a.mtime);
    for (let i = keep; i < copies.length; i++) {
      const { name } = copies[i];
      try {
        const file = path.join(backupsDir(), name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!regularBackup(stat)) continue;
        fs.unlinkSync(file);
        removed.files++;
        removed.bytes += stat.size;
      } catch (e) {
        log.warn('Cannot prune state backup ' + name + ': ' + e.message);
      }
    }
  }
  return removed;
}

function pruneAfterBackup() {
  const { files, bytes } = pruneBackups();
  if (files) log.info(`Pruned ${files} state backups (${bytes} bytes).`);
}

// One backup per day, separate from import and clear snapshots.
function backupDaily() {
  if (!cfg || readOnly) return;
  try {
    const file = stateFile();
    const source = fs.lstatSync(file, { throwIfNoEntry: false });
    if (source) {
      if (!source.isFile()) throw new Error('State backup requires a regular file.');
      const dir = backupsDir();
      fs.mkdirSync(dir, { recursive: true });
      const name = 'state-' + dayStamp() + '.json';
      const target = path.join(dir, name);
      const existing = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!existing) fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
      else if (!regularBackup(existing)) throw new Error('Daily backup is not a regular file.');
      latestBackup.daily = name;
      dailyFailed = false;
    }
  } catch (e) {
    dailyFailed = true;
    log.warn('Cannot create state backup: ' + e.message);
    return;
  }
  pruneAfterBackup();
}

function maybeDailyBackup() {
  const day = dayStamp();
  if (day === lastBackupDay && !dailyFailed) return;
  lastBackupDay = day;
  backupDaily();
}

function init(config) {
  cfg = config;
  latestBackup = {};
  dailyFailed = snapshotFailed = false;
  dirty = false;
  lastSavedAt = 0;
  lastError = '';
  readOnly = false;
  try {
    state = load();
  } catch (e) {
    lastError = 'Cannot load state.json: ' + (e.code || e.message);
    readOnly = true;
    state = empty();
    log.warn(lastError + '; curation is read-only');
  }
  backupDaily();
  lastBackupDay = dayStamp();
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  return state;
}

function get() {
  return state;
}

function scheduleSave() {
  requireWritable();
  dirty = true;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (timer || !cfg) return;
  timer = setTimeout(() => {
    timer = null;
    flushSync();
  }, SAVE_DEBOUNCE_MS);
  if (timer.unref) timer.unref();
}

function flushSync() {
  if (!cfg || readOnly || !dirty) return;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  try {
    maybeDailyBackup();
    writeSnapshot(state);
  } catch (e) {
    lastError = e.message;
    log.error('Cannot write state.json: ' + e.message);
    if (!retryTimer && cfg) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        flushSync();
      }, SAVE_RETRY_MS);
      if (retryTimer.unref) retryTimer.unref();
    }
  }
}

function writeSnapshot(next) {
  writeJsonAtomic(stateFile(), next);
  state = next;
  clearTimeout(timer);
  clearTimeout(retryTimer);
  timer = retryTimer = null;
  dirty = false;
  lastSavedAt = Date.now();
  lastError = '';
}

function savePrefs(patch) {
  requireWritable();
  if (!isPlainObject(patch) || !Object.keys(patch).length) throw bad('No preferences to save');
  const clean = cleanPrefs(patch, true);
  if (Object.keys(clean).length !== Object.keys(patch).length) throw bad('Unknown preference');
  const prefs = Object.assign({}, state.prefs, clean);
  maybeDailyBackup();
  try {
    writeSnapshot({ ...state, prefs });
  } catch (e) {
    log.error('Cannot write preferences', e);
    throw bad('Could not save preferences. Check the data folder and retry.', 500);
  }
}

function status() {
  return { dirty, lastSavedAt, lastError, readOnly };
}

function flush() {
  flushSync();
  return Promise.resolve();
}

function patchItem(id, patch) {
  requireWritable();
  if (!ITEM_ID_RE.test(String(id || ''))) throw bad('bad video id');
  const base = state.items[id] || {};
  const next = mergeItem(base, patch);
  if (isEmptyItem(next)) delete state.items[id];
  else state.items[id] = next;
  scheduleSave();
  return state.items[id] || null;
}

function removeItem(id) {
  requireWritable();
  if (!ITEM_ID_RE.test(String(id || ''))) throw bad('bad video id');
  delete state.items[id];
  scheduleSave();
}

function clearItems() {
  requireWritable();
  if (!Object.keys(state.items).length) return;
  backupSnapshot('clear');
  state.items = {};
  scheduleSave();
}

function patch(payload) {
  requireWritable();
  if (!isPlainObject(payload)) throw bad('body must be an object');

  // Validate everything before mutating so a bad bulk patch changes nothing.
  const staged = [];
  if ('items' in payload) {
    if (!isPlainObject(payload.items)) throw bad('"items" must be an object');
    for (const [id, itemPatch] of Object.entries(payload.items)) {
      if (!ITEM_ID_RE.test(id)) throw bad('bad video id in "items"');
      staged.push([id, mergeItem(state.items[id] || {}, itemPatch)]);
    }
  }
  const savedSearches = 'savedSearches' in payload
    ? cleanSavedSearches(payload.savedSearches, true) : null;
  const prefs = 'prefs' in payload
    ? Object.assign({}, state.prefs, cleanPrefs(payload.prefs, true)) : null;

  if (!staged.length && savedSearches === null && prefs === null) throw bad('nothing to update');

  for (const [id, item] of staged) {
    if (isEmptyItem(item)) delete state.items[id];
    else state.items[id] = item;
  }
  if (savedSearches !== null) state.savedSearches = savedSearches;
  if (prefs !== null) state.prefs = prefs;

  scheduleSave();
  return state;
}

function backupSnapshot(action) {
  try {
    const name = `state-${action}-${String(Date.now()).padStart(13, '0')}-${randomUUID()}.json`;
    writeJsonAtomic(path.join(backupsDir(), name), state);
    latestBackup[action] = name;
    snapshotFailed = false;
  } catch (e) {
    snapshotFailed = true;
    throw bad('Cannot back up state before ' + action + ': ' + e.message, 500);
  }
  pruneAfterBackup();
}

// Replace the whole state only after saving a snapshot of pending curation.
function replace(payload) {
  requireWritable();
  const next = normalizeState(payload);
  backupSnapshot('import');
  state = next;
  scheduleSave();
  return state;
}

module.exports = {
  VERSION,
  init, get, status, patch, patchItem, removeItem, clearItems, replace, savePrefs,
  scheduleSave, flush, flushSync, backupDaily, backupFailed, pruneBackups,
  // exposed for tests
  cleanTags, cleanSavedSearches, normalizeItem,
};
