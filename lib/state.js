// Archive · lib/state.js · added in M5
'use strict';

const fs = require('fs');
const path = require('path');

const log = require('./log');
const { writeJsonAtomic } = require('./util');

const VERSION = 1;
const SAVE_DEBOUNCE_MS = 400;
const SAVE_RETRY_MS = 10000;
const BACKUP_KEEP = 14;
const MAX_TAGS = 100;
const MAX_TAG_LEN = 80;
const MAX_SAVED = 100;
const ITEM_ID_RE = /^[0-9a-f]{16}$/;

let cfg = null;
let state = empty();
let dirty = false;
let timer = null;
let retryTimer = null;
let lastBackupDay = '';
let lastSavedAt = 0;
let lastError = '';

function empty() {
  return { version: VERSION, items: {}, savedSearches: [], prefs: {} };
}

function bad(message, status) {
  const err = new Error(message);
  err.status = status || 400;
  return err;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stateFile() {
  return path.join(cfg.dataDir, 'state.json');
}

function backupsDir() {
  return cfg.backupsDir || path.join(cfg.dataDir, 'backups');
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
    const tag = cleanTag(value);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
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
    if (!isPlainObject(raw) || typeof raw.name !== 'string' || typeof raw.q !== 'string') {
      if (strict) throw bad('each saved search needs "name" and "q" strings');
      continue;
    }
    const name = raw.name.trim().slice(0, 80);
    if (!name) {
      if (strict) throw bad('saved search "name" must not be empty');
      continue;
    }
    const key = name.toLowerCase();
    if (names.has(key)) continue;
    names.add(key);
    out.push({ name, q: raw.q.slice(0, 4000) });
    if (out.length >= MAX_SAVED) break;
  }
  return out;
}

function cleanPrefs(raw, strict) {
  if (raw == null) return {};
  if (!isPlainObject(raw)) {
    if (strict) throw bad('"prefs" must be an object');
    return {};
  }
  return Object.assign({}, raw);
}

function normalizeItem(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const key of ['fav', 'seen', 'hidden']) {
    if (raw[key] === true) out[key] = true;
  }
  const tags = cleanTags(raw.tags, false);
  if (tags.length) out.tags = tags;
  if (Number.isFinite(raw.pos) && raw.pos > 0) out.pos = Math.round(raw.pos * 1000) / 1000;
  if (Number.isFinite(raw.lastPlayed) && raw.lastPlayed > 0) out.lastPlayed = Math.floor(raw.lastPlayed);
  if (Number.isInteger(raw.plays) && raw.plays > 0) out.plays = raw.plays;
  return out;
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
    if (patch.pos > 0) out.pos = Math.round(patch.pos * 1000) / 1000;
    else delete out.pos;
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

function load(config) {
  cfg = config;
  const file = stateFile();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('Cannot read state.json: ' + e.message);
    return empty();
  }

  let data;
  try {
    data = JSON.parse(raw);
    if (!isPlainObject(data)) throw new Error('not an object');
  } catch (e) {
    log.warn('state.json is unreadable (' + e.message + '); starting with empty curation state');
    return empty();
  }

  const out = empty();
  if (isPlainObject(data.items)) {
    for (const [id, item] of Object.entries(data.items)) {
      if (!ITEM_ID_RE.test(id)) continue;
      const clean = normalizeItem(item);
      if (!isEmptyItem(clean)) out.items[id] = clean;
    }
  }
  out.savedSearches = cleanSavedSearches(data.savedSearches, false);
  out.prefs = cleanPrefs(data.prefs, false);
  return out;
}

function pruneBackups(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  const daily = names
    .filter((name) => /^state-\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .sort();
  while (daily.length > BACKUP_KEEP) {
    const name = daily.shift();
    try { fs.unlinkSync(path.join(dir, name)); } catch (_) { /* ignore */ }
  }
}

// One backup per day. force=true overwrites today's copy (used before an import).
function backupDaily(force) {
  const file = stateFile();
  if (!fs.existsSync(file)) return;
  const dir = backupsDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'state-' + dayStamp() + '.json');
    if (force || !fs.existsSync(target)) fs.copyFileSync(file, target);
    pruneBackups(dir);
  } catch (e) {
    log.warn('Cannot create state backup: ' + e.message);
  }
}

function maybeDailyBackup() {
  const day = dayStamp();
  if (day === lastBackupDay) return;
  lastBackupDay = day;
  backupDaily(false);
}

function init(config) {
  cfg = config;
  state = load(config);
  backupDaily(false);
  lastBackupDay = dayStamp();
  dirty = false;
  lastSavedAt = 0;
  lastError = '';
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
  if (!cfg || !dirty) return;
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
    writeJsonAtomic(stateFile(), state);
    dirty = false;
    lastSavedAt = Date.now();
    lastError = '';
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

function status() {
  return { dirty, lastSavedAt, lastError };
}

function flush() {
  flushSync();
  return Promise.resolve();
}

function patchItem(id, patch) {
  if (!ITEM_ID_RE.test(String(id || ''))) throw bad('bad video id');
  const base = state.items[id] || {};
  const next = mergeItem(base, patch);
  if (isEmptyItem(next)) delete state.items[id];
  else state.items[id] = next;
  scheduleSave();
  return state.items[id] || null;
}

function removeItem(id) {
  if (!ITEM_ID_RE.test(String(id || ''))) throw bad('bad video id');
  delete state.items[id];
  scheduleSave();
}

function patch(payload) {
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

// Replace the whole state (import). The current file is backed up first.
function replace(payload) {
  if (!isPlainObject(payload)) throw bad('body must be an object');
  if (!isPlainObject(payload.items)) throw bad('import needs an "items" object');

  const next = empty();
  for (const [id, item] of Object.entries(payload.items)) {
    if (!ITEM_ID_RE.test(id)) throw bad('bad video id in import');
    const clean = normalizeItem(item);
    if (!isEmptyItem(clean)) next.items[id] = clean;
  }
  next.savedSearches = cleanSavedSearches(payload.savedSearches, true);
  next.prefs = cleanPrefs(payload.prefs, true);

  backupDaily(true);
  state = next;
  scheduleSave();
  return state;
}

module.exports = {
  VERSION,
  init, get, status, patch, patchItem, removeItem, replace,
  scheduleSave, flush, flushSync, backupDaily,
  // exposed for tests
  cleanTags, cleanSavedSearches, normalizeItem,
};
