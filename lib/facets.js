// Archive · lib/facets.js · added in M4
'use strict';

const fs = require('fs');
const path = require('path');

const log = require('./log');

const EMPTY_RULES = { sources: [], series: [], stripPrefixes: [], stripSuffixes: [] };
let cache = { file: '', mtimeMs: -1, size: -1, rules: EMPTY_RULES };

function compileRules(list, kind) {
  const out = [];
  for (const rule of Array.isArray(list) ? list : []) {
    if (!rule || typeof rule.pattern !== 'string') continue;
    const flags = String(rule.flags || 'i').replace(/[gy]/g, '');
    try {
      out.push({ re: new RegExp(rule.pattern, flags), name: String(rule.name || rule.label || '') });
    } catch (e) {
      log.warn('facets.json: bad ' + kind + ' pattern ' + JSON.stringify(rule.pattern) + ': ' + e.message);
    }
  }
  return out;
}

function compilePatterns(list, kind) {
  return compileRules((Array.isArray(list) ? list : []).map((p) => ({ pattern: p })), kind)
    .map((rule) => rule.re);
}

function compile(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    sources: compileRules(data.sources, 'source'),
    series: compileRules(data.series, 'series'),
    stripPrefixes: compilePatterns(data.stripPrefixes, 'stripPrefix'),
    stripSuffixes: compilePatterns(data.stripSuffixes, 'stripSuffix'),
  };
}

function load(cfg) {
  const file = path.join(cfg.root, 'facets.json');
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code !== 'ENOENT') {
      log.warn('Cannot stat facets.json: ' + e.message);
      return cache.file === file ? cache.rules : EMPTY_RULES;
    }
    if (cache.file === file) cache = { file: '', mtimeMs: -1, size: -1, rules: EMPTY_RULES };
    return EMPTY_RULES;
  }
  if (cache.file === file && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.rules;

  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    log.warn('Cannot read facets.json: ' + e.message);
    return cache.rules;
  }
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1); // Notepad BOM

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    log.warn('facets.json is not valid JSON: ' + e.message);
    cache = { file, mtimeMs: st.mtimeMs, size: st.size, rules: EMPTY_RULES };
    return cache.rules;
  }

  cache = { file, mtimeMs: st.mtimeMs, size: st.size, rules: compile(data) };
  return cache.rules;
}

function sourceOf(name, rules) {
  for (const rule of rules.sources) {
    rule.re.lastIndex = 0;
    if (rule.re.test(name)) return rule.name || 'Other';
  }
  return 'Other';
}

function seriesOf(name, rules) {
  const base = String(name || '').trim();
  if (!base) return null;

  for (const rule of rules.series) {
    rule.re.lastIndex = 0;
    const m = rule.re.exec(base);
    if (!m) continue;
    let out = rule.name
      ? rule.name.replace(/\$(\d+)/g, (_, n) => m[Number(n)] || '')
      : (m[1] || m[0]);
    out = out.trim().toLowerCase();
    if (out) return out;
  }

  let out = base;
  for (const re of rules.stripPrefixes) out = out.replace(re, '');
  for (const re of rules.stripSuffixes) out = out.replace(re, '');
  out = out.trim().toLowerCase();
  return out || null;
}

function folderOf(rel) {
  const norm = String(rel || '').replace(/\\/g, '/');
  const i = norm.lastIndexOf('/');
  return i >= 0 ? norm.slice(0, i) : '(root)';
}

function yearOf(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  const year = new Date(n).getFullYear();
  return Number.isFinite(year) ? year : null;
}

function extOf(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  return i > 0 ? s.slice(i + 1).toLowerCase() : '';
}

function derive(video, rules) {
  const name = String(video.name || '');
  const paths = video.paths || [];
  const first = paths[0] || {};
  const ext = String(first.ext || extOf(name)).toLowerCase();
  return {
    ext,
    folders: [...new Set(paths.map((entry) => folderOf(entry.rel)))],
    year: yearOf(first.mtimeMs),
    source: sourceOf(name, rules),
    series: seriesOf(name, rules),
  };
}

function decorate(cfg, videos) {
  const rules = load(cfg);
  return (videos || []).map((video) => {
    try {
      return Object.assign({}, video, derive(video, rules));
    } catch (_) {
      return Object.assign({}, video, { ext: '', folders: [], year: null, source: 'Other', series: null });
    }
  });
}

module.exports = { load, compile, derive, decorate, folderOf };
