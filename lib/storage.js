'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setImmediate: yieldToLoop } = require('node:timers/promises');
const { SNAPSHOT } = require('./catalog-backups');
const { writeJsonAtomic } = require('./util');
const log = require('./log');

const DAY = 86400000;
const IMAGE = /^[0-9a-f]{16}\.jpg$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const CONFIG_TEMP = new RegExp(`^config\\.json\\.${UUID}\\.tmp$`);
const STATE_SNAPSHOT = new RegExp(`^state-(?:import|clear)-\\d{13}-${UUID}\\.json$`);
const CATALOG = /^library(?:\.(?:[a-z0-9_-]+\.)?staging)?\.json$/;
const DATA_TEMP = /^(?:(?:library(?:\.(?:[0-9a-f]{64}\.)?staging)?|state|housekeeping)\.json\.\d+|launch\.key|rclone(?:\.[0-9a-f]{64})?\.pid)\.tmp$/;
const LOG = /^(?:archive-\d{4}-\d\d-\d\d\.log|(?:startup-error|launcher)\.log(?:\.1)?)$/;

function category(dir, name) {
  switch (dir) {
    case 'root': return CONFIG_TEMP.test(name) && 'temporary';
    case 'thumbsDir':
      if (IMAGE.test(name)) return 'thumbnails';
      return /^[0-9a-f]{16}\.jpg\.\d+\.tmp\.jpg$/.test(name) && 'temporary';
    case 'previewsDir':
      if (IMAGE.test(name)) return 'previews';
      return /^[0-9a-f]{16}\.jpg\.\d+\.(?:tmp\.jpg|[012]\.tmp\.png)$/.test(name) && 'temporary';
    case 'dataDir':
      if (name === 'state.json') return 'curation';
      if (CATALOG.test(name) || name === 'housekeeping.json') return 'catalog';
      return DATA_TEMP.test(name) && 'temporary';
    case 'backupsDir':
      if (SNAPSHOT.test(name) || STATE_SNAPSHOT.test(name) || /^state-\d{4}-\d\d-\d\d\.json$/.test(name)) return 'backups';
      if (name.endsWith('.tmp') && (SNAPSHOT.test(name.slice(0, -4)) ||
          STATE_SNAPSHOT.test(name.replace(/\.\d+\.tmp$/, '')))) return 'temporary';
      break;
    case 'logsDir': return LOG.test(name) && 'logs';
  }
}

function regular(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1 ? stat : null;
}

function directory(dir) {
  return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
}

function readLedger(file) {
  if (!regular(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  try {
    const data = JSON.parse(text);
    if (Number.isSafeInteger(data?.lastCleanup) && data.orphans && typeof data.orphans === 'object') return data;
  } catch (e) { log.warn('Unreadable housekeeping history; restarting the thumbnail grace period.'); }
  return {};
}

function saveLedger(file, data) {
  const temp = file + '.' + process.pid + '.tmp';
  if (!directory(path.dirname(file)) || (fs.existsSync(file) && !regular(file)) ||
      fs.lstatSync(temp, { throwIfNoEntry: false })) {
    throw new Error('Unsafe housekeeping history file.');
  }
  writeJsonAtomic(file, data);
}

function conflict() {
  return Object.assign(new Error('Storage changed or a scan is running. Refresh storage and try again.'), { statusCode: 409 });
}

function lowSpace(dir) {
  try {
    const { bavail, bsize } = fs.statfsSync(dir);
    return bavail * bsize < 1024 ** 3;
  } catch (e) {
    log.warn('Cannot check free disk space: ' + e.message);
    return false;
  }
}

function createStorage(cfg, hooks) {
  const ledger = path.join(cfg.dataDir, 'housekeeping.json');
  let cleaning = false;
  let inspecting;
  let tracking = true;

  function protect(isIndexed) {
    if (!tracking) return;
    try {
      const history = readLedger(ledger);
      let changed = false;
      tracking = false;
      for (const id in history.orphans) {
        if (isIndexed(id)) {
          delete history.orphans[id];
          changed = true;
        } else tracking = true;
      }
      // A source can return and disappear again between daily passes.
      if (changed) saveLedger(ledger, history);
    } catch (e) {
      tracking = true;
      log.warn('Cannot update thumbnail grace period: ' + e.message);
    }
  }

  async function inventory(measure) {
    const now = Date.now();
    const revision = hooks.revision();
    if (!directory(cfg.dataDir)) throw new Error('Storage requires a regular data directory.');
    const previous = readLedger(ledger);
    const protectedId = !hooks.busy() && hooks.thumbnailGuard();
    const bytes = { thumbnails: 0, previews: 0, catalog: 0, backups: 0, logs: 0, curation: 0, temporary: 0 };
    const eligible = { thumbnails: { files: 0, bytes: 0 }, temporary: { files: 0, bytes: 0 } };
    const candidates = [];
    const orphans = {};
    const hash = createHash('sha256').update(String(revision));
    const current = () => revision === hooks.revision() && !hooks.busy();
    let processed = 0;
    for (const dir of ['dataDir', 'thumbsDir', 'previewsDir', 'backupsDir', 'root', 'logsDir']) {
      const folder = cfg[dir];
      if (!folder || (!measure && dir === 'logsDir') || !directory(folder)) continue;
      const names = await fs.promises.readdir(folder);
      for (const name of names) {
        if (++processed % 128 === 0) await yieldToLoop();
        const kind = category(dir, name);
        if (!kind) continue;
        const id = kind === 'thumbnails' ? name.slice(0, 16) : null;
        const unused = id && protectedId && !protectedId(id);
        if (!measure && !unused && kind !== 'temporary') continue;
        const file = path.join(folder, name);
        const stat = regular(file);
        if (!stat) continue;
        bytes[kind] += stat.size;
        if (unused) {
          // The image may be years old on the day its last source is removed.
          const since = previous.orphans?.[id];
          orphans[id] = Number.isSafeInteger(since) && since >= stat.mtimeMs && since <= now ? since : now;
          if (now - orphans[id] < 30 * DAY) continue;
        } else if (kind !== 'temporary' || now - stat.mtimeMs < DAY) continue;
        eligible[kind].files++;
        eligible[kind].bytes += stat.size;
        const { size, ino, mtimeMs, ctimeMs } = stat;
        candidates.push({ file, id, size, ino, mtimeMs, ctimeMs });
      }
    }
    candidates.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    for (const item of candidates) hash.update(JSON.stringify(item));
    const paused = !protectedId || !current();
    const summary = { bytes, eligible, paused, token: hash.digest('hex'), lastCleanup: previous.lastCleanup || null };
    return { summary, candidates, orphans, current };
  }

  async function clean(token, automatic = false) {
    if (cleaning || hooks.busy()) throw conflict();
    cleaning = true;
    try {
      const { summary, candidates, orphans, current } = await inventory(false);
      if (!current() || (!automatic && (summary.paused || summary.token !== token))) throw conflict();
      const result = { files: 0, bytes: 0, failed: 0 };
      for (const [i, item] of candidates.entries()) {
        if (i && i % 64 === 0) await yieldToLoop();
        if (!current()) {
          result.failed += candidates.length - i;
          break;
        }
        try {
          if (!directory(cfg.dataDir) || !directory(path.dirname(item.file))) throw new Error('Directory changed');
          const stat = regular(item.file);
          if (!stat || stat.ino !== item.ino || stat.size !== item.size || stat.mtimeMs !== item.mtimeMs ||
              stat.ctimeMs !== item.ctimeMs) throw new Error('File changed');
          fs.unlinkSync(item.file);
          if (item.id) delete orphans[item.id];
          result.files++;
          result.bytes += stat.size;
        } catch (e) {
          result.failed++;
          log.warn('Skipped cleanup of ' + path.basename(item.file) + ': ' + e.message);
        }
      }
      if (current() && directory(cfg.dataDir)) {
        saveLedger(ledger, { lastCleanup: Date.now(), orphans });
        tracking = Object.keys(orphans).length > 0;
      }
      log.info(`Storage cleanup removed ${result.files} files (${result.bytes} bytes); ${result.failed} skipped`);
      return result;
    } finally { cleaning = false; }
  }

  return {
    inspect() {
      inspecting ??= inventory(true).then(({ summary }) => summary).finally(() => { inspecting = null; });
      return inspecting;
    },
    clean,
    protect,
    automatic: () => clean(null, true),
  };
}

module.exports = { createStorage, lowSpace, DAY };
