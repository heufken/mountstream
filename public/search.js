// Archive · public/search.js · added in M4
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ArchiveSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SIZE_UNITS = { b: 1, kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024, tb: 1024 * 1024 * 1024 * 1024 };
  const DUR_UNITS = { s: 1, m: 60, h: 3600 };
  const FIELD_RE = /^(ext|folder|tag|series|size|dur|is):(.*)$/i;
  const EMPTY_ITEM = {};

  function tokenize(query) {
    const s = String(query || '');
    const out = [];
    let i = 0;
    while (i < s.length) {
      while (i < s.length && /\s/.test(s[i])) i++;
      if (i >= s.length) break;

      let neg = false;
      if (s[i] === '-') { neg = true; i++; }

      let value = '';
      let quote = '';
      let hadQuote = false;
      while (i < s.length) {
        const ch = s[i];
        if (quote) {
          if (ch === quote) { quote = ''; i++; continue; }
          value += ch;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; hadQuote = true; i++; continue; }
        if (/\s/.test(ch)) break;
        value += ch;
        i++;
      }
      if (value) out.push({ value, neg, hadQuote });
    }
    return out;
  }

  function parseCmp(text, units) {
    const m = /^(>=|<=|>|<|=)?\s*([0-9]*\.?[0-9]+)\s*([a-z]*)$/i.exec(String(text).trim());
    if (!m) return null;
    const unit = m[3].toLowerCase();
    if (unit && units[unit] == null) return null;
    return { op: m[1] || '=', n: parseFloat(m[2]) * (units[unit] || 1) };
  }

  function listValue(value) {
    return String(value).split(',').map((v) => v.trim()).filter(Boolean);
  }

  function parse(query) {
    const terms = [];
    for (const token of tokenize(query)) {
      const m = FIELD_RE.exec(token.value);
      if (!m) {
        terms.push({ kind: token.hadQuote ? 'phrase' : 'text', value: token.value, neg: token.neg });
        continue;
      }

      const field = m[1].toLowerCase();
      const raw = m[2];
      if (!raw) {
        terms.push({ kind: 'text', value: token.value, neg: token.neg });
        continue;
      }

      if (field === 'size' || field === 'dur') {
        const cmp = parseCmp(raw, field === 'size' ? SIZE_UNITS : DUR_UNITS);
        if (!cmp) {
          terms.push({ kind: 'text', value: token.value, neg: token.neg });
          continue;
        }
        terms.push({ kind: 'field', field, op: cmp.op, n: cmp.n, neg: token.neg, raw: token.value });
        continue;
      }

      if (field === 'ext') {
        const values = listValue(raw).map((v) => v.replace(/^\./, '').toLowerCase());
        terms.push({ kind: 'field', field, values, neg: token.neg, raw: token.value });
        continue;
      }

      if (field === 'is' || field === 'tag') {
        const values = listValue(raw).map((v) => v.toLowerCase());
        terms.push({ kind: 'field', field, values, neg: token.neg, raw: token.value });
        continue;
      }

      terms.push({ kind: 'field', field, value: raw.trim().toLowerCase(), neg: token.neg, raw: token.value });
    }
    return { terms };
  }

  function cmpNum(value, term) {
    const n = Number(value);
    if (!Number.isFinite(n)) return false;
    switch (term.op) {
      case '>': return n > term.n;
      case '>=': return n >= term.n;
      case '<': return n < term.n;
      case '<=': return n <= term.n;
      default: return n === term.n;
    }
  }

  function isValue(video, item, value) {
    switch (value) {
      case 'fav': return !!item.fav;
      case 'seen': return !!item.seen;
      case 'unseen': return !item.seen;
      case 'hidden': return !!item.hidden;
      case 'dup': return (video.paths || []).length > 1;
      default: return false;
    }
  }

  function matchField(video, item, term) {
    switch (term.field) {
      case 'ext':
        return term.values.includes(String(video.ext || '').toLowerCase());
      case 'folder':
        return String(video.folder || '').toLowerCase().includes(term.value);
      case 'series': {
        const series = String(video.series || '').toLowerCase();
        if (term.value.endsWith('*')) return series.startsWith(term.value.slice(0, -1));
        return series === term.value;
      }
      case 'tag': {
        const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t).toLowerCase()) : [];
        return term.values.some((v) => tags.includes(v));
      }
      case 'size':
        return cmpNum(video.size, term);
      case 'dur':
        return cmpNum(video.durationSec, term);
      case 'is':
        return term.values.some((v) => isValue(video, item, v));
      default:
        return false;
    }
  }

  function addRanges(out, text, needle) {
    if (!needle) return;
    let i = 0;
    while ((i = text.indexOf(needle, i)) !== -1) {
      out.push([i, i + needle.length]);
      i += needle.length;
    }
  }

  function mergeRanges(ranges) {
    if (ranges.length < 2) return ranges;
    ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = [ranges[0]];
    for (let i = 1; i < ranges.length; i++) {
      const last = out[out.length - 1];
      const cur = ranges[i];
      if (cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
      else out.push(cur);
    }
    return out;
  }

  function match(video, parsed, opts) {
    const options = opts || {};
    const pathMode = !!options.pathMode;
    const showHidden = !!options.showHidden;
    const items = options.items || {};
    const item = items[video.id] || EMPTY_ITEM;
    const name = video._name != null ? video._name : String(video.name || '').toLowerCase();
    const relPath = video._path != null
      ? video._path
      : (video.paths || []).map((p) => String(p.rel || '')).join(' ').toLowerCase();

    let wantsHidden = false;
    for (const term of parsed.terms) {
      if (term.kind === 'field' && term.field === 'is' && !term.neg && term.values.includes('hidden')) {
        wantsHidden = true;
        break;
      }
    }
    if (item.hidden && !wantsHidden && !showHidden) return { ok: false, ranges: [] };

    const ranges = [];
    for (const term of parsed.terms) {
      let hit;
      if (term.kind === 'text' || term.kind === 'phrase') {
        const haystack = pathMode ? relPath : name;
        const needle = term.value.toLowerCase();
        hit = haystack.includes(needle);
        if (hit && !term.neg) addRanges(ranges, name, needle);
      } else {
        hit = matchField(video, item, term);
      }
      if (term.neg ? hit : !hit) return { ok: false, ranges: [] };
    }
    return { ok: true, ranges: mergeRanges(ranges) };
  }

  function segments(text, ranges) {
    const s = String(text || '');
    if (!ranges || ranges.length === 0) return [{ text: s, mark: false }];
    const out = [];
    let pos = 0;
    for (const range of ranges) {
      const start = Math.max(pos, Math.min(range[0], s.length));
      const end = Math.max(start, Math.min(range[1], s.length));
      if (start > pos) out.push({ text: s.slice(pos, start), mark: false });
      if (end > start) out.push({ text: s.slice(start, end), mark: true });
      pos = end;
    }
    if (pos < s.length) out.push({ text: s.slice(pos), mark: false });
    return out;
  }

  return { parse, match, segments, tokenize };
});
