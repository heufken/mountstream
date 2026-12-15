// Archive · lib/library.js · added in M3
'use strict';

const fs = require('fs');
const path = require('path');

const log = require('./log');
const { writeJsonAtomic } = require('./util');

const VERSION = 1;

function empty(root) {
  return {
    version: VERSION,
    scannedAt: 0,
    root,
    scan: { state: 'idle', phase: 'idle', done: 0, total: 0 },
    fileIndex: {},
    videos: {},
  };
}

function sameRoot(a, b) {
  const norm = (s) => String(s || '').replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

function sourceKey(cfg) {
  if (!cfg.sourceMode) return undefined;
  const root = path.resolve(cfg.sourceRoot);
  return JSON.stringify([
    cfg.sourceMode,
    process.platform === 'win32' ? root.toLowerCase() : root,
    cfg.sourceMode === 'rclone' ? cfg.remote : null,
  ]);
}

function catalogFile(cfg, staged) {
  return path.join(cfg.dataDir, staged ? 'library.staging.json' : 'library.json');
}

function load(cfg, staged = false, onPrior) {
  const key = sourceKey(cfg);
  const file = catalogFile(cfg, staged);
  const fallback = () => {
    if (staged) return null;
    const lib = empty(cfg.sourceRoot);
    if (key !== undefined) lib.sourceKey = key;
    return lib;
  };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return fallback();
  }

  let lib;
  try {
    lib = JSON.parse(raw);
    if (!lib || typeof lib !== 'object' || !lib.videos || typeof lib.videos !== 'object' ||
        !lib.fileIndex || typeof lib.fileIndex !== 'object') {
      throw new Error('unexpected shape');
    }
  } catch (e) {
    log.warn(path.basename(file) + ' is unreadable (' + e.message + '); a rescan will rebuild it');
    return fallback();
  }

  const rootMatches = sameRoot(lib.root, cfg.sourceRoot);
  if (!rootMatches || lib.sourceKey !== key) {
    if (!staged) {
      if (Number(lib.scannedAt) > 0) {
        onPrior?.(lib, rootMatches && lib.sourceKey === undefined && key !== undefined);
      }
      log.info('Saved catalog does not match the configured source');
    }
    return fallback();
  }

  lib.version = VERSION;
  lib.root = cfg.sourceRoot;
  lib.scannedAt = Number(lib.scannedAt) || 0;
  if (!lib.scan || typeof lib.scan !== 'object') lib.scan = { state: 'idle', phase: 'idle', done: 0, total: 0 };
  if (!staged) delete lib.legacyDecision;
  return lib;
}

function save(cfg, lib, destination, checkpoints) {
  const file = catalogFile(cfg, destination === 'stage' || destination === 'publish');
  writeJsonAtomic(file, lib, checkpoints);
  if (destination === 'publish') fs.renameSync(file, catalogFile(cfg, false));
}

function compact(lib) {
  const videos = Object.values(lib.videos || {});
  return {
    version: lib.version,
    scannedAt: lib.scannedAt,
    root: lib.root,
    scan: lib.scan,
    count: videos.length,
    videos,
  };
}

module.exports = { VERSION, empty, load, save, compact };
