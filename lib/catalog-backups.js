'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const log = require('./log');

const SNAPSHOT = /^library-(daily|remove|prune|restore|upgrade)-(\d{13})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/;

function backupsDir(cfg) {
  const dir = cfg.backupsDir || path.join(cfg.dataDir, 'backups');
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('Catalog backups require a regular directory.');
  return dir;
}

function snapshotStat(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.nlink === 1) return stat;
}

function backupPath(cfg, name) {
  if (typeof name !== 'string' || !SNAPSHOT.test(name)) throw new Error('Invalid catalog backup name.');
  const file = path.join(backupsDir(cfg), name);
  if (!snapshotStat(file)) throw new Error('Catalog backup not found.');
  return file;
}

function listBackups(cfg) {
  const dir = backupsDir(cfg);
  let names;
  try { names = fs.readdirSync(dir); }
  catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const backups = [];
  for (const name of names) {
    const match = SNAPSHOT.exec(name);
    if (!match) continue;
    const stat = snapshotStat(path.join(dir, name));
    if (stat) backups.push({ name, createdAt: Number(match[2]), reason: match[1], size: stat.size });
  }
  return backups.sort((a, b) => b.createdAt - a.createdAt);
}

function pruneBackups(cfg, name, reason, backups) {
  // Reserve the new snapshot's slot even if the clock moved backwards.
  let daily = reason === 'daily' ? 1 : 0;
  let changes = reason === 'daily' ? 0 : 1;
  for (const backup of backups) {
    if (backup.name === name) continue;
    if (backup.reason === 'daily' ? ++daily <= 7 : ++changes <= 5) continue;
    try { fs.unlinkSync(backupPath(cfg, backup.name)); }
    catch (e) { log.warn('Cannot prune catalog backup ' + backup.name + ': ' + e.message); }
  }
}

const failed = new Set();

function backupCatalog(cfg, reason) {
  const kind = reason === 'daily' ? 'daily' : 'rollback';
  try {
    const name = snapshot(cfg, reason);
    failed.delete(kind);
    return name;
  } catch (e) {
    failed.add(kind);
    throw e;
  }
}

function snapshot(cfg, reason) {
  const now = Date.now();
  const name = `library-${reason}-${String(now).padStart(13, '0')}-${randomUUID()}.json`;
  if (typeof reason !== 'string' || !SNAPSHOT.test(name)) throw new Error('Invalid catalog backup reason.');
  const dir = backupsDir(cfg);
  let backups;
  if (reason === 'daily') {
    const day = new Date(now).toDateString();
    backups = listBackups(cfg);
    const existing = backups.find((b) => b.reason === 'daily' && new Date(b.createdAt).toDateString() === day);
    if (existing) return existing.name;
  }

  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const tmp = file + '.tmp';
  try {
    fs.copyFileSync(path.join(cfg.dataDir, 'library.json'), tmp, fs.constants.COPYFILE_EXCL);
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      if (e.code !== 'EEXIST' || e.syscall !== 'copyfile') fs.unlinkSync(tmp);
    } catch (_) { /* never created or already removed */ }
    throw e;
  }

  try { pruneBackups(cfg, name, reason, backups || listBackups(cfg)); }
  catch (e) { log.warn('Cannot list catalog backups for pruning: ' + e.message); }
  return name;
}

module.exports = { backupCatalog, listBackups, backupPath, backupFailed: () => failed.size > 0, SNAPSHOT };
