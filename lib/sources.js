'use strict';

const path = require('path');
const { randomUUID } = require('node:crypto');
const { createCatalog } = require('./catalog');
const mount = require('./mount');
const scanner = require('./scanner');
const log = require('./log');

const ready = (state) => ['local', 'mounted', 'external'].includes(state);
const terminal = (state) => ['done', 'review', 'error', 'cancelled', 'interrupted', 'stalled'].includes(state);

function conflict(message) {
  return Object.assign(new Error(message), { statusCode: 409 });
}

function createSources(cfg, hooks) {
  let catalog;
  let entries = new Map();
  let enabled = [];
  let retiring = [];
  let running = null;
  let abortScan;
  let active;
  let browsing;
  let upgrading;
  let closing = false;

  function hold(entry, { previous, missing, found, signature }) {
    entry.review = { token: randomUUID(), previous, missing, found };
    entry.signature = signature;
    entry.scan.state = entry.scan.phase = 'review';
    entry.scan.detail = 'Previous video list kept for review.';
  }

  function replace(next, retainSourceId) {
    if (running || retiring.length) throw new Error('Sources are still busy.');
    const keep = new Map();
    const ports = new Set(next.sources.map((s) => s.rcPort).filter(Boolean));
    for (const source of next.sources) {
      const old = entries.get(source.id);
      if (!old?.manager || !source.enabled || old.source.driveLetter !== source.driveLetter ||
          old.source.diskCache !== source.diskCache) continue;
      keep.set(source.id, old);
      ports.delete(old.config.rcPort);
    }

    const removed = enabled.filter((e) => !keep.has(e.source.id));
    for (const { source } of removed) {
      if (source.sourceMode === 'rclone' && hooks.isStreaming?.(source.id)) {
        const error = new Error('This drive is in use. Stop playback or finish downloading before changing it.');
        error.statusCode = 409;
        throw error;
      }
    }
    const updated = new Map();
    for (const source of next.sources) {
      const old = keep.get(source.id);
      if (old) {
        updated.set(source.id, old);
        continue;
      }
      const config = { ...next, ...source };
      if (source.rcPort) {
        // The configuration assigns ports by order. Running mounts keep their original ports.
        config.rcPort = ports.values().next().value;
        ports.delete(config.rcPort);
        config.mountPidFile = path.join(next.dataDir, 'rclone.' + source.id + '.pid');
      }
      const scan = { state: 'idle', phase: 'idle', done: 0, total: 0 };
      const state = { state: source.enabled ? 'idle' : 'disabled', detail: '' };
      const manager = source.enabled ? mount.create(config, state, () => {
        if (entries.get(source.id)?.state === state) hooks.onStatus();
      }) : null;
      const rescan = entries.get(source.id)?.source.enabled === false;
      updated.set(source.id, { source, config, scan, state, manager, rescan });
    }

    // Open the catalog before handing any drive to the new configuration.
    const retained = entries.get(retainSourceId);
    catalog = createCatalog(next, retainSourceId, retained && label(retained));
    retiring = removed;
    entries = updated;
    enabled = [...entries.values()].filter((e) => e.manager);
    for (const entry of entries.values()) {
      if (keep.has(entry.source.id)) continue;
      const checkpoint = catalog.recovery(entry.source);
      if (checkpoint) {
        entry.discovered = checkpoint.files;
        entry.durationMs = checkpoint.durationMs;
        if (checkpoint.review && entry.manager && !entry.rescan) hold(entry, checkpoint.review);
      }
      if (!entry.review && catalog.needsRefresh(entry.source.id)) entry.rescan = true;
    }
  }
  replace(cfg);

  const label = ({ source }) => source.remote || source.sourceRoot;

  async function checkMount(entry) {
    try { await entry.manager.start(); }
    catch (e) {
      Object.assign(entry.state, { state: 'error', detail: e.message });
      log.error('Could not start source ' + label(entry), e);
      hooks.onStatus();
    }
  }

  function mountStatus() {
    if (!enabled.length) return entries.size
      ? { state: 'disabled', detail: 'No sources enabled' }
      : { state: 'unconfigured', detail: 'Choose a library source to get started.' };
    if (enabled.length === 1) return enabled[0].state;
    const available = enabled.filter((e) => ready(e.state.state));
    const pending = enabled.some((e) => ['idle', 'starting'].includes(e.state.state));
    const refreshWarning = enabled.some((e) => e.state.refreshWarning) ? 'A source could not refresh its directory cache' : '';
    return {
      state: available[0]?.state.state || (pending ? 'starting' : 'error'),
      offline: enabled.filter((e) => e.state.state === 'error').length,
      detail: available.length + ' of ' + enabled.length + ' sources ready',
      managed: available.some((e) => e.state.managed), refreshWarning,
    };
  }

  function impact(entry) {
    const id = entry.source.id;
    const previous = catalog.impact(id);
    const files = Math.max(previous.files, entry.discovered || 0);
    const durationMs = Math.max(previous.durationMs, entry.durationMs || 0);
    const heavy = files >= 500 || durationMs >= 5 * 60 * 1000;
    return { ...previous, files, durationMs, heavy, token: id + ':' + catalog.scannedAt(id) };
  }

  function sourceStatus() {
    return [...entries.values()].map((entry) => ({
      id: entry.source.id, sourceLabel: label(entry), ...entry.state, scan: entry.scan,
      scannedAt: catalog.scannedAt(entry.source.id), impact: impact(entry), review: entry.review || null,
    }));
  }

  function checkChanges(next, confirmSource, retainSourceId) {
    const targets = new Map(next.sources.map((source) => [source.id, source]));
    if (retainSourceId !== undefined && (!entries.has(retainSourceId) || targets.has(retainSourceId))) {
      throw Object.assign(new Error('Choose the source being removed to keep its video list.'), { statusCode: 400 });
    }
    for (const entry of entries.values()) {
      const target = targets.get(entry.source.id);
      if (target && (target.enabled || !entry.source.enabled)) continue;
      const cost = impact(entry);
      if (cost.heavy && cost.token !== confirmSource) {
        throw conflict('This source may take a long time to scan. Review the warning in Settings and confirm the change.');
      }
    }
  }

  function startScan({ refresh = false, onlyNew = false, legacyDecision, approved, scope } = {}) {
    let selected, scopedPartition;
    if (scope !== undefined) {
      selected = entries.get(scope?.sourceId);
      if (!selected?.manager || typeof scope.folder !== 'string' || refresh !== true || onlyNew || legacyDecision || approved) {
        throw Object.assign(new Error('Choose an enabled source and indexed folder.'), { statusCode: 400 });
      }
      if (running || retiring.length || closing || selected.rescan || selected.review) {
        throw conflict('Finish the current scan or review before scanning a folder.');
      }
      if (selected.source.sourceMode !== 'local' && !(selected.state.managed && selected.state.state === 'mounted')) {
        throw conflict('Folder scans require a local folder or a drive mounted by Archive. Use full Rescan.');
      }
      scopedPartition = catalog.forSource(selected.source, undefined, scope.folder);
    }
    if (running) return running;
    const upgrade = catalog.upgradeSource;
    const targets = selected ? [selected] : approved ? [approved.entry] : enabled.filter(({ source, rescan, paused, review }) => legacyDecision ? source.id === upgrade?.id :
      source.id !== upgrade?.id && (!onlyNew || rescan || (!paused && !review && !catalog.scannedAt(source.id))));
    if (!targets.length) return null;
    const requestedAt = process.hrtime.bigint();
    if (legacyDecision) upgrading = upgrade;
    const endBusy = hooks.beginBusy('library scan');
    const ac = new AbortController();
    abortScan = ac;
    const cancelled = new Promise((resolve) => ac.signal.addEventListener('abort', resolve, { once: true }));
    let tail = Promise.resolve();
    let complete = 0;
    let failed = 0;
    let held = 0;
    let addedFiles = 0;
    let filesFound = 0;
    let firstScan = false;

    const pending = Promise.all(targets.map(async (entry) => {
      const metrics = scanner.createScanMetrics(entry.source, requestedAt);
      const finish = () => {
        entry.scan.tookMs = metrics.finish(entry.scan.state);
        hooks.onStatus();
      };
      const cancelPending = () => {
        const state = ac.signal.reason === 'cancelled' ? 'cancelled' : 'interrupted';
        entry.scan = { state, phase: state, detail: 'Scan stopped', done: 0, total: 0 };
        finish();
      };
      entry.review = null;
      entry.paused = false;
      entry.rescan ||= refresh && !selected;
      await Promise.race([checkMount(entry), cancelled]);
      if (ac.signal.aborted) return cancelPending();
      if (!ready(entry.state.state) || (selected && entry.state.state === 'external')) {
        failed++;
        entry.rescan = false;
        const detail = selected ? 'Source unavailable for folder scan. Use full Rescan.' : 'Source is unavailable';
        entry.scan = { state: 'error', phase: 'error', detail, done: 0, total: 0 };
        return finish();
      }
      // Start as soon as this mount is ready; an unavailable mount does not hold up the queue.
      metrics.phase('queueMs');
      tail = tail.then(async () => {
        if (ac.signal.aborted) return cancelPending();
        metrics.phase('otherMs');
        active = entry;
        const report = () => {
          if (!selected && entry.scan.phase === 'identify') entry.discovered = entry.scan.total;
          if (!terminal(entry.scan.state)) hooks.onScan({ ...entry.scan, sourceId: entry.source.id });
        };
        try {
          const partition = scopedPartition || catalog.forSource(entry.source, approved?.signature);
          const fresh = !catalog.scannedAt(entry.source.id);
          scanner.init(entry.config, entry.scan, {
            onIdentified(groups, claims) {
              browsing = partition.browse(groups, claims);
              if (browsing) hooks.onBrowse?.();
            },
            playbackActive: hooks.playbackActive,
            catalog: partition, refresh: entry.manager.refresh, onStatus: report, metrics,
          });
          const last = await scanner.start({ refresh: entry.rescan && entry.state.state === 'mounted', legacyDecision });
          if (last.ok) {
            browsing = null;
            complete++;
            entry.discovered = 0;
            firstScan ||= fresh;
            addedFiles += partition.addedFiles;
            filesFound += last.files;
            hooks.onPublish(catalog.isIndexed);
          } else if (last.review) {
            held++;
            hold(entry, last.review);
          } else if (last.stopped && last.state !== 'stalled') ac.abort(last.state);
          else failed++;
        } catch (e) {
          failed++;
          Object.assign(entry.scan, { state: 'error', phase: 'error', detail: e.message });
          log.error('Cannot scan ' + label(entry), e);
        } finally {
          if (browsing) {
            browsing = null;
            hooks.onBrowse?.();
          }
          if (!ac.signal.aborted) entry.rescan = false;
          active = null;
          finish();
        }
      });
      await tail;
    }));

    running = (async () => {
      await pending;
      const stopped = ac.signal.aborted;
      const state = stopped ? (ac.signal.reason === 'cancelled' ? 'cancelled' : 'interrupted') :
        targets.length === 1 ? targets[0].scan.state : failed ? 'error' : held ? 'review' : 'done';
      upgrading = null;
      hooks.onScan({
        ...(targets.length === 1 ? targets[0].scan : null),
        ...(selected && { scoped: true }),
        state, phase: state, sourcesDone: complete, sourcesFailed: failed,
        addedFiles, filesFound, firstScan, sourceLabel: targets.length === 1 ? label(targets[0]) : undefined,
        detail: stopped ? 'Scan stopped' : targets.length === 1 ? targets[0].scan.detail :
          complete + ' sources scanned' + (held ? '; ' + held + ' need review' : '') + (failed ? '; ' + failed + ' failed' : ''),
      });
    })().finally(() => {
      running = null;
      abortScan = null;
      endBusy();
    });
    hooks.onScan({ state: 'starting', phase: 'starting', detail: 'Checking sources…', done: 0, total: 0 });
    return running;
  }

  async function stopScan(reason) {
    if (!running) return;
    abortScan.abort(reason || 'cancelled');
    if (active) await scanner.stop(reason);
    await running;
    if (reason !== 'sources changed') {
      for (const entry of enabled) {
        entry.rescan = false;
        entry.paused = true;
      }
    }
  }

  function decideReview(id, token, action) {
    const entry = entries.get(id);
    if (!entry?.review || entry.review.token !== token) throw conflict('This scan has changed. Review the latest results.');
    if (action === 'apply') return startScan({ refresh: true, approved: { entry, signature: entry.signature } });
    catalog.discardReview(id);
    entry.review = null;
    entry.discovered = 0;
    entry.scan = { state: 'idle', phase: 'idle', detail: 'Previous video list kept' };
    hooks.onStatus();
  }

  function restore(name) {
    const restored = catalog.restore(name);
    for (const id of restored) {
      const entry = entries.get(id);
      entry.review = null;
      entry.discovered = 0;
      entry.durationMs = 0;
      entry.scan = { state: 'idle', phase: 'idle', detail: 'Index restored' };
    }
    hooks.onPublish(catalog.isIndexed);
    return restored.size;
  }

  let unmounting;
  return {
    replace,
    checkChanges,
    decideReview,
    restore,
    async releaseRetired() {
      if (!retiring.length) return;
      unmounting = Promise.all(retiring.map((e) => e.manager.stop('sources changed')));
      await unmounting;
      retiring = [];
    },
    start() {
      if (closing) return;
      for (const entry of enabled) {
        if (entry.state.state === 'idle' && !entry.rescan &&
            (catalog.scannedAt(entry.source.id) || entry.source.id === catalog.upgradeSource?.id)) checkMount(entry);
      }
      return startScan({ onlyNew: true });
    },
    startScan,
    stopScan,
    stopMounts(reason) {
      closing = true;
      return Promise.all([unmounting, ...enabled.map((e) => e.manager.stop(reason))]);
    },
    killSync() { for (const entry of [...enabled, ...retiring]) entry.manager.killSync(); },
    checkpointNow(reason) { if (active) scanner.checkpointNow(reason); },
    get running() { return !!running || !!retiring.length; },
    get upgradeSource() { return upgrading || catalog.upgradeSource; },
    get hasEnabledSources() { return !!enabled.length; },
    get hasCachedCatalog() { return enabled.some((e) => catalog.scannedAt(e.source.id)); },
    getLibrary: () => browsing || catalog.getLibrary(),
    retained: () => catalog.retained(),
    discard: (id) => catalog.discard(id),
    thumbnailGuard: () => catalog.thumbnailGuard(),
    mountStatus,
    sourceStatus,
    ownsDrive: (letter) => enabled.some((e) => e.state.managed && e.state.state === 'mounted' && e.source.driveLetter === letter),
    rootFor(sourceId) {
      const entry = entries.get(sourceId);
      return entry && ready(entry.state.state) ? entry.source.sourceRoot : null;
    },
    previewSource: (file, sourceId) => entries.get(sourceId)?.manager?.previewSource(file),
  };
}

module.exports = { createSources };
