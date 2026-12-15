'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { backupCatalog, backupPath } = require('./catalog-backups');
const log = require('./log');
const library = require('./library');
const { writeJsonAtomic } = require('./util');

const VERSION = 2;
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isTime = (n) => Number.isSafeInteger(n) && n >= 0;
const isId = (id) => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id);
const isRel = (rel) => typeof rel === 'string' && rel.length > 0 && !/^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)|\0/i.test(rel);
const incomplete = (index) => !index.scannedAt || ['scanning', 'interrupted', 'cancelled', 'stalled', 'error'].includes(index.scan?.state);

function validCatalog(value, checkpoint) {
  if (!isMap(value) || !isMap(value.videos)) return false;
  const single = value.version === library.VERSION;
  if (single) {
    if (typeof value.root !== 'string' || !value.root ||
        (value.sourceKey !== undefined && typeof value.sourceKey !== 'string')) return false;
  } else {
    if (checkpoint || value.version !== VERSION || !isMap(value.sources)) return false;
    if (value.legacy !== undefined) {
      const legacy = value.legacy;
      if (!isMap(legacy) || typeof legacy.sourceId !== 'string' || !legacy.sourceId ||
          Object.hasOwn(value.sources, legacy.sourceId) || !validCatalog(legacy.index, true)) return false;
    }
  }

  // An interrupted identify pass can have new hashes before the corresponding video records.
  const partial = checkpoint || (single && incomplete(value));
  const sources = single ? { '': value } : value.sources;
  let files = 0;
  for (const sourceId in sources) {
    const source = sources[sourceId];
    if (!isMap(source) || !isMap(source.fileIndex) || !isTime(source.scannedAt) ||
        (source.scan !== undefined && !isMap(source.scan))) return false;
    for (const rel in source.fileIndex) {
      const row = source.fileIndex[rel];
      if (!isRel(rel) || !isMap(row) || !isId(row.id) || !Number.isFinite(row.size) ||
          row.size < 0 || !Number.isFinite(row.mtimeMs)) return false;
      files++;
    }
  }
  for (const id in value.videos) {
    const video = value.videos[id];
    if (!isId(id) || video?.id !== id || !Array.isArray(video.paths) || (!partial && !video.paths.length)) return false;
    const seen = !partial && video.paths.length > 1 ? new Set() : null;
    for (const entry of video.paths) {
      if (!isRel(entry?.rel)) return false;
      if (partial) continue;
      const sourceId = single ? '' : entry.sourceId;
      if (typeof sourceId !== 'string' || !Object.hasOwn(sources, sourceId)) return false;
      const row = sources[sourceId].fileIndex[entry.rel];
      if (row?.id !== id || (seen && seen.has(row))) return false;
      seen?.add(row);
      files--;
    }
  }
  return partial || files === 0;
}

function read(file, checkpoint = false) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return null;
  }
  try {
    const value = JSON.parse(text);
    if (isMap(value) && value.version !== VERSION && value.version !== library.VERSION) {
      throw new Error('unsupported catalog version ' + value.version);
    }
    if (!validCatalog(value, checkpoint)) throw new Error('invalid catalog data');
    return value;
  } catch (e) {
    const message = 'Cannot read ' + path.basename(file) + ': ' + e.message;
    if (!checkpoint) throw new Error(message);
    log.warn(message + '; ignoring this checkpoint');
    return null;
  }
}

function sameRoot(old, source) {
  const norm = (root) => String(root || '').replace(/[\\/]+$/, '').toLowerCase();
  return norm(old.root) === norm(source.sourceRoot);
}

function keyedMatch(old, source) {
  const root = path.resolve(source.sourceRoot);
  return sameRoot(old, source) && old.sourceKey === JSON.stringify([
    source.sourceMode,
    process.platform === 'win32' ? root.toLowerCase() : root,
    source.sourceMode === 'rclone' ? source.remote : null,
  ]);
}

function withoutPaths(videos, remove) {
  const kept = {};
  for (const [id, video] of Object.entries(videos)) {
    if (!video.paths.some((entry) => remove(entry.sourceId, entry.rel))) {
      kept[id] = video;
      continue;
    }
    const paths = video.paths.filter((entry) => !remove(entry.sourceId, entry.rel));
    if (paths.length) kept[id] = { ...video, paths };
  }
  return kept;
}

function scanDuration(partition) {
  const scan = partition?.scan;
  const elapsed = (scan?.finishedAt || scan?.updatedAt) - scan?.startedAt;
  return Math.max(isTime(partition?.peakScanMs) ? partition.peakScanMs : 0, isTime(elapsed) ? elapsed : 0);
}

function impact(partition) {
  const ids = new Set();
  let files = 0;
  for (const rel in partition?.fileIndex) {
    files++;
    ids.add(partition.fileIndex[rel].id);
  }
  return { files, videos: ids.size, durationMs: scanDuration(partition) };
}

function removalRisk(previous, index, approval) {
  if (!previous) return null;
  let missing = 0;
  let total = 0;
  for (const rel in previous) {
    total++;
    if (previous[rel].id !== index.fileIndex[rel]?.id) missing++;
  }
  if (!missing) return null;
  const large = missing >= 500 || (missing >= 10 && missing * 2 >= total);
  if (!approval && !large && missing < total) return { missing };
  const found = Object.keys(index.fileIndex).length;
  if (!approval && !large && found) return { missing };

  // A recheck may lose different files, even when the number missing is identical.
  const hash = createHash('sha256');
  for (const rel in previous) {
    if (previous[rel].id !== index.fileIndex[rel]?.id) hash.update(rel).update('\0').update(previous[rel].id);
  }
  const signature = hash.digest('hex');
  return { previous: total, missing, found, signature, review: signature !== approval };
}

function fromSingle(index, sourceId) {
  const { fileIndex, scannedAt, scan } = index;
  const videos = {};
  for (const [id, video] of Object.entries(index.videos)) {
    videos[id] = { ...video, paths: video.paths.map((entry) => ({ ...entry, sourceId })) };
  }
  return { version: VERSION, sources: { [sourceId]: { fileIndex, scannedAt, scan } }, videos };
}

function createCatalog(cfg, retainSourceId, retainedLabel) {
  const file = path.join(cfg.dataDir, 'library.json');
  const stageFile = (id) => path.join(cfg.dataDir, 'library.' + id + '.staging.json');
  const configured = new Map(cfg.sources.map((source) => [source.id, source]));
  const enabled = cfg.sources.filter((source) => source.enabled);
  const order = new Map(enabled.map((source, i) => [source.id, i]));
  const scannedAt = (id) => Number(completed.sources[id]?.scannedAt) || 0;
  const initial = read(file);
  function diskStamp() {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.nlink === 1 ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null;
  }
  let stamp = diskStamp();
  let diskVersion = initial?.version;
  let completed = diskVersion === VERSION ? initial : { version: VERSION, sources: {}, videos: {} };
  const stats = new Map();

  let lastBackupDay;
  function daily() {
    const day = new Date().toDateString();
    if (lastBackupDay === day) return;
    try {
      backupCatalog(cfg, 'daily');
      lastBackupDay = day;
    } catch (e) { log.warn('Cannot create daily library backup: ' + e.message); }
  }

  function publish(next, reason) {
    if (diskVersion === library.VERSION) reason = 'upgrade';
    if (diskVersion && reason) {
      try { backupCatalog(cfg, reason); }
      catch (e) {
        log.error('Cannot back up library before ' + reason, e);
        const error = new Error('Could not back up the library. Check free space and permissions in data\\backups. Your video list hasn’t changed.');
        error.statusCode = 503;
        throw error;
      }
    }
    writeJsonAtomic(file, next);
    stamp = diskStamp();
    completed = next;
    diskVersion = VERSION;
    view = null;
    daily();
  }
  let oldVideos = null;
  let view = null;

  const baseTime = (id) => id === completed.legacy?.sourceId ? completed.legacy.index.scannedAt : scannedAt(id);

  function loadStage(source) {
    const staged = read(stageFile(source.id), true);
    if (!staged || staged.sourceId !== source.id || staged.baseScannedAt !== baseTime(source.id)) return null;
    if (source.id !== completed.legacy?.sourceId) delete staged.legacyDecision;
    staged.root = source.sourceRoot;
    return staged;
  }

  function saveStage(source, index, checkpoints) {
    writeJsonAtomic(stageFile(source.id), {
      ...index, sourceId: source.id, baseScannedAt: baseTime(source.id),
    }, checkpoints);
  }

  function removeStage(id) {
    try { fs.unlinkSync(stageFile(id)); }
    catch (e) { if (e.code !== 'ENOENT') log.warn('Cannot remove scan checkpoint: ' + e.message); }
  }

  if (initial?.version !== VERSION) {
    const match = initial && cfg.sources.find((source) => keyedMatch(initial, source));
    if (match && !incomplete(initial)) {
      completed = fromSingle(initial, match.id);
    } else if (match) {
      if (!loadStage(match)) saveStage(match, initial);
    } else if (initial?.scannedAt) {
      const matches = (entry) => sameRoot(initial, entry);
      const source = initial.sourceKey === undefined && (enabled.find(matches) || cfg.sources.find(matches));
      if (source) completed.legacy = { sourceId: source.id, index: initial };
      else oldVideos = initial.videos;
    }

    // v1 staged the very first scan separately, before library.json existed.
    const stage = read(path.join(cfg.dataDir, 'library.staging.json'), true);
    const stagedSource = stage && cfg.sources.find((source) => keyedMatch(stage, source));
    if (stagedSource && !scannedAt(stagedSource.id) && !loadStage(stagedSource) &&
        (!initial?.scannedAt || stage.scan?.updatedAt >= initial.scannedAt)) {
      saveStage(stagedSource, stage);
    }
    if (match && scannedAt(match.id)) publish(completed, 'upgrade');
  } else daily();

  const removes = (id) => !configured.has(id);
  const removedLegacy = completed.legacy && removes(completed.legacy.sourceId);
  const drop = new Set();
  let changed = false;
  for (const [id, partition] of Object.entries(completed.sources)) {
    if (removes(id)) {
      if (partition.retained === true) continue;
      if (id === retainSourceId) {
        partition.retained = true;
        partition.retainedLabel = retainedLabel;
      } else drop.add(id);
      changed = true;
    } else if (partition.retained === true) {
      delete partition.retained;
      delete partition.retainedLabel;
      partition.needsRefresh = true;
      changed = true;
    }
  }
  if (changed || removedLegacy) {
    for (const id of drop) delete completed.sources[id];
    if (drop.size) completed.videos = withoutPaths(completed.videos, (id) => drop.has(id));
    if (removedLegacy) delete completed.legacy;
    publish(completed, drop.size || removedLegacy || retainSourceId ? 'remove' : undefined);
  }
  let names;
  try { names = fs.readdirSync(cfg.dataDir, { withFileTypes: true }); }
  catch (e) { if (e.code !== 'ENOENT') log.warn('Cannot list scan checkpoints: ' + e.message); }
  for (const entry of names || []) {
    const id = /^library\.([a-z0-9_-]+)\.staging\.json$/.exec(entry.name)?.[1];
    if (!id || !removes(id) || !entry.isFile()) continue;
    try {
      const stage = read(stageFile(id), true);
      if (stage?.sourceId === id && isTime(stage.baseScannedAt)) removeStage(id);
    } catch (e) { log.warn('Cannot inspect scan checkpoint: ' + e.message); }
  }

  const upgrade = configured.get(completed.legacy?.sourceId);
  let decision = upgrade && loadStage(upgrade)?.legacyDecision;
  const needsChoice = () => completed.legacy && decision !== 'reuse' && decision !== 'rebuild';

  function visibleVideo(video, paths) {
    paths.sort((a, b) => order.get(a.sourceId) - order.get(b.sourceId) ||
      a.rel.localeCompare(b.rel, undefined, { numeric: true, sensitivity: 'base' }) ||
      (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    const rel = paths[0].rel;
    return { ...video, name: path.win32.basename(rel, path.win32.extname(rel)), paths };
  }

  function getLibrary() {
    if (view) return view;
    const videos = {};
    for (const [id, video] of Object.entries(completed.videos)) {
      const paths = video.paths.filter((entry) => order.has(entry.sourceId));
      if (paths.length) videos[id] = visibleVideo(video, paths);
    }
    const at = enabled.reduce((latest, source) => Math.max(latest, scannedAt(source.id)), 0);
    view = { version: VERSION, scannedAt: at, videos };
    return view;
  }

  // The checkpoint holds the proposed index, never permission to publish it.
  function recovery(source) {
    let stage;
    try { stage = loadStage(source); }
    catch (e) {
      log.warn('Cannot inspect scan checkpoint: ' + e.message);
      return null;
    }
    if (!stage) return null;
    const { scan } = stage;
    const files = scan?.phase === 'identify' && isTime(scan.total) ? scan.total : Object.keys(stage.fileIndex).length;
    const previous = source.id === completed.legacy?.sourceId ? completed.legacy.index : completed.sources[source.id];
    const review = scan?.state === 'review' && removalRisk(previous?.fileIndex, stage, 'pending');
    return { files, durationMs: scanDuration(stage), review: review?.review ? review : null };
  }

  function discardReview(id) {
    removeStage(id);
    if (id === upgrade?.id) decision = undefined;
  }

  function retained() {
    const rows = [];
    for (const [id, source] of Object.entries(completed.sources)) {
      if (source.retained !== true || configured.has(id)) continue;
      const label = source.retainedLabel || 'Saved index ' + id.slice(0, 12);
      const { files, videos } = sourceImpact(id);
      rows.push({ id, label, files, videos, scannedAt: scannedAt(id) });
    }
    return rows;
  }

  function discard(id) {
    if (typeof id !== 'string' || configured.has(id) || completed.sources[id]?.retained !== true ||
        !stamp || stamp !== diskStamp()) {
      throw Object.assign(new Error('This video list has changed or is no longer available. Refresh local storage first.'), { statusCode: 409 });
    }
    const sources = { ...completed.sources };
    delete sources[id];
    const videos = withoutPaths(completed.videos, (sourceId) => sourceId === id);
    publish({ ...completed, sources, videos }, 'remove');
    stats.delete(id);
  }

  function sourceImpact(id) {
    if (!stats.has(id)) stats.set(id, impact(id === completed.legacy?.sourceId ? completed.legacy.index : completed.sources[id]));
    return stats.get(id);
  }

  // Never use the visible library for cleanup: it excludes disabled and retained sources.
  function thumbnailGuard() {
    if (diskVersion !== VERSION || completed.legacy || !stamp || stamp !== diskStamp()) return null;
    const pending = new Set();
    for (const entry of fs.readdirSync(cfg.dataDir, { withFileTypes: true })) {
      if (!/^library(?:\.[a-z0-9_-]+)?\.staging\.json$/.test(entry.name)) continue;
      if (!entry.isFile()) return null;
      const checkpoint = read(path.join(cfg.dataDir, entry.name), true);
      if (!checkpoint) return null;
      for (const rel in checkpoint.fileIndex) pending.add(checkpoint.fileIndex[rel].id);
      for (const id in checkpoint.videos) pending.add(id);
    }
    return (id) => Object.hasOwn(completed.videos, id) || pending.has(id);
  }

  function restore(name) {
    let backup;
    try { backup = read(backupPath(cfg, name)); }
    catch (e) { log.warn('Cannot read library backup: ' + e.message); }
    if (!backup) throw new Error('Backup not found or invalid. Choose another backup.');
    if (backup.version === library.VERSION) {
      const match = cfg.sources.find((source) => keyedMatch(backup, source));
      if (!match || incomplete(backup)) throw new Error('Archive can’t match this older backup to a source. Choose another backup.');
      backup = fromSingle(backup, match.id);
    }
    const ids = new Set(Object.keys(backup.sources).filter((id) => configured.has(id)));
    if (!ids.size) throw new Error('No sources match this backup. Add the original source first.');
    if (ids.has(completed.legacy?.sourceId)) throw new Error('Choose whether to reuse your previous scan in Library before restoring.');
    for (const id of ids) {
      if (incomplete(backup.sources[id])) throw new Error('This backup has an incomplete video list. Choose another backup.');
    }
    const sources = { ...completed.sources };
    for (const id of ids) {
      const { fileIndex, scan, scannedAt, peakScanMs } = backup.sources[id];
      sources[id] = { fileIndex, scan, scannedAt, peakScanMs };
    }
    const videos = withoutPaths(completed.videos, (id) => ids.has(id));
    for (const [id, video] of Object.entries(backup.videos)) {
      const paths = video.paths.filter((entry) => ids.has(entry.sourceId));
      if (!paths.length) continue;
      // Current metadata for an unaffected copy takes precedence over old metadata.
      const other = videos[id];
      videos[id] = other ? { ...other, paths: other.paths.concat(paths) } : { ...video, paths };
    }
    publish({ ...completed, sources, videos }, 'restore');
    for (const id of ids) {
      stats.delete(id);
      removeStage(id);
    }
    return ids;
  }

  function forSource(source, approval, folder) {
    const sourceId = source.id;
    let prefix, base;
    if (folder !== undefined) {
      base = completed.sources[sourceId];
      if (!scannedAt(sourceId) || incomplete(base) || base.needsRefresh || completed.legacy || approval ||
          fs.lstatSync(stageFile(sourceId), { throwIfNoEntry: false })) {
        throw Object.assign(new Error('Finish the full Rescan or review its results first.'), { statusCode: 409 });
      }
      const invalid = () => Object.assign(new Error('Choose an indexed folder below the source root.'), { statusCode: 400 });
      if (typeof folder !== 'string' || folder === '(root)' || folder.split('/').some((part) =>
        !part || /[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part))) throw invalid();
      prefix = folder.replaceAll('/', '\\') + '\\';
      let indexed = false;
      for (const rel in base.fileIndex) {
        if (rel.startsWith(prefix) && rel.lastIndexOf('\\') === prefix.length - 1) {
          indexed = true;
          break;
        }
      }
      if (!indexed) throw invalid();
    }
    let addedFiles = 0;
    return {
      get addedFiles() { return addedFiles; },
      folder,
      // A temporary view may add copies, never remove or replace a committed path.
      browse(groups, claims) {
        if (approval || completed.legacy?.sourceId === sourceId) return null;
        const previous = completed.sources[sourceId]?.fileIndex;
        let existing = 0;
        for (const rel in previous) {
          if (prefix && !rel.startsWith(prefix)) continue;
          if (claims.get(rel)?.id !== previous[rel].id) return null;
          existing++;
        }
        if (existing === claims.size) return null;

        const saved = getLibrary();
        const videos = { ...saved.videos };
        for (const { id, entries } of groups) {
          const old = videos[id];
          let paths;
          for (const { rel, ext, mtimeMs } of entries) {
            if (previous?.[rel]) continue;
            paths ??= old ? old.paths.slice() : [];
            paths.push({ sourceId, rel, ext, mtimeMs });
          }
          if (paths) videos[id] = visibleVideo(old || {
            id, size: entries[0].size, durationSec: null, hasThumb: false,
          }, paths);
        }
        return { ...saved, videos, scan: { state: 'scanning', phase: 'enrich' } };
      },
      load(_cfg, staged, onPrior) {
        if (staged) {
          if (prefix) return null;
          const checkpoint = loadStage(source);
          if (checkpoint?.scan?.state === 'review') {
            // A temporarily empty mount must not force a full rehash when it returns.
            const previous = completed.sources[sourceId]?.fileIndex;
            for (const rel in previous) checkpoint.fileIndex[rel] ??= { ...previous[rel] };
          }
          return checkpoint;
        }
        const index = library.empty(source.sourceRoot);
        const partition = completed.sources[sourceId];
        if (!partition) {
          if (sourceId === completed.legacy?.sourceId) onPrior?.(completed.legacy.index, true);
          return index;
        }
        index.scannedAt = scannedAt(sourceId);
        index.scan = partition.scan || index.scan;
        for (const rel in partition.fileIndex) {
          if (prefix && !rel.startsWith(prefix)) continue;
          const row = partition.fileIndex[rel];
          index.fileIndex[rel] = { ...row };
          if (index.videos[row.id]) continue;
          const video = completed.videos[row.id];
          index.videos[row.id] = { ...video, paths: video.paths.filter((entry) =>
            entry.sourceId === sourceId && (!prefix || entry.rel.startsWith(prefix))) };
        }
        return index;
      },
      save(_cfg, index, destination, checkpoints) {
        if (destination === 'stage') {
          // A subtree must never become a resumable full-source checkpoint.
          if (prefix) return;
          saveStage(source, index, checkpoints);
          if (sourceId === completed.legacy?.sourceId) decision = index.legacyDecision;
          return;
        }
        const adopting = sourceId === completed.legacy?.sourceId;
        if (adopting && needsChoice()) throw new Error('Choose whether to reuse the previous catalog or rebuild it.');
        const previous = adopting && decision === 'reuse' ? completed.legacy.index.fileIndex : completed.sources[sourceId]?.fileIndex;
        if (prefix) {
          if (base !== completed.sources[sourceId] || !stamp || stamp !== diskStamp() ||
              fs.lstatSync(stageFile(sourceId), { throwIfNoEntry: false })) {
            throw new Error('The index changed during the folder scan.');
          }
          // Only replacements and additions are safe without a full reconciliation.
          for (const rel in previous) {
            if (rel.startsWith(prefix) && !Object.hasOwn(index.fileIndex, rel)) {
              throw new Error('An indexed file is missing or moved.');
            }
          }
          for (const rel in index.fileIndex) {
            if (!rel.startsWith(prefix)) throw new Error('Unexpected file outside the selected folder.');
          }
        }
        const fileIndex = prefix ? { ...previous, ...index.fileIndex } : {};
        const loss = removalRisk(previous, prefix ? { fileIndex } : index, approval);
        if (loss?.review) {
          // Approval always rechecks the whole source. Keep its other paths in the review checkpoint.
          if (prefix) {
            index.fileIndex = fileIndex;
            for (const id in completed.videos) {
              const old = completed.videos[id];
              for (const entry of old.paths) {
                if (entry.sourceId !== sourceId || entry.rel.startsWith(prefix)) continue;
                index.videos[id] ??= { ...old, paths: [] };
                index.videos[id].paths.push(entry);
              }
            }
          }
          saveStage(source, { ...index, scan: { ...index.scan, state: 'review' } }, checkpoints);
          return loss;
        }
        const videos = withoutPaths(completed.videos, (id, rel) => id === sourceId && (!prefix || rel.startsWith(prefix)));
        let added = 0;
        for (const [id, video] of Object.entries(index.videos)) {
          const old = completed.videos[id];
          const sibling = videos[id];
          const paths = video.paths.map((entry) => {
            if (previous?.[entry.rel]?.id !== id) added++;
            fileIndex[entry.rel] = { ...index.fileIndex[entry.rel] };
            return { ...entry, sourceId };
          });
          const merged = { ...video, paths: sibling ? sibling.paths.concat(paths) : paths };
          if (old?.durationSec != null && video.durationSec == null) {
            // A failed probe must not erase shared metadata or undo the latest thumbnail check.
            for (const key of ['durationSec', 'width', 'height', 'vcodec', 'acodec', 'bitrate',
              'metaAt', 'metaFailures', 'metaError', 'metaTransient', 'metaFailedAt']) merged[key] = old[key];
          }
          if (old?.addedAt && (!merged.addedAt || old.addedAt < merged.addedAt)) merged.addedAt = old.addedAt;
          videos[id] = merged;
        }
        const partition = prefix ? { ...base, fileIndex } : {
          fileIndex, scannedAt: Math.max(index.scannedAt, scannedAt(sourceId) + 1), scan: index.scan,
          peakScanMs: Math.max(scanDuration(index), scanDuration(completed.sources[sourceId])),
        };
        const next = { ...completed, sources: { ...completed.sources, [sourceId]: partition }, videos };
        if (adopting) delete next.legacy;
        publish(next, loss ? 'prune' : undefined);
        stats.delete(sourceId);
        addedFiles = added;
        if (!prefix) removeStage(sourceId);
      },
      priorVideo(id) {
        return completed.videos[id] || completed.legacy?.index.videos[id] || oldVideos?.[id];
      },
    };
  }

  return {
    getLibrary,
    scannedAt,
    restore,
    recovery,
    discardReview,
    needsRefresh: (id) => !!completed.sources[id]?.needsRefresh,
    impact: sourceImpact,
    thumbnailGuard,
    isIndexed: (id) => Object.hasOwn(completed.videos, id),
    retained,
    discard,
    get upgradeSource() {
      return needsChoice() && upgrade.enabled ? upgrade : null;
    },
    forSource,
  };
}

module.exports = { createCatalog };
