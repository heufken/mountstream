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

function load(cfg) {
  const file = path.join(cfg.dataDir, 'library.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('Cannot read library.json: ' + e.message);
    return empty(cfg.sourceRoot);
  }

  let lib;
  try {
    lib = JSON.parse(raw);
    if (!lib || typeof lib !== 'object' || !lib.videos || typeof lib.videos !== 'object' ||
        !lib.fileIndex || typeof lib.fileIndex !== 'object') {
      throw new Error('unexpected shape');
    }
  } catch (e) {
    log.warn('library.json is unreadable (' + e.message + '); a rescan will rebuild it');
    return empty(cfg.sourceRoot);
  }

  if (!sameRoot(lib.root, cfg.sourceRoot)) {
    log.info('library.json was built for ' + lib.root + '; rebuilding for ' + cfg.sourceRoot);
    return empty(cfg.sourceRoot);
  }

  lib.version = VERSION;
  lib.root = cfg.sourceRoot;
  lib.scannedAt = Number(lib.scannedAt) || 0;
  if (!lib.scan || typeof lib.scan !== 'object') lib.scan = { state: 'idle', phase: 'idle', done: 0, total: 0 };
  return lib;
}

function save(cfg, lib) {
  writeJsonAtomic(path.join(cfg.dataDir, 'library.json'), lib);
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
