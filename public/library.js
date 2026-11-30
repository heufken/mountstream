// Archive · public/library.js · added in M4
(function () {
  'use strict';

  const S = window.ArchiveSearch;
  const $ = (id) => document.getElementById(id);

  const grid = $('grid');
  const facetList = $('facetList');
  const resultInfo = $('resultInfo');
  const libState = $('libState');
  const qInput = $('q');
  const sortEl = $('sort');
  const pathBtn = $('btnPath');
  const sentinel = $('sentinel');
  const bulkBar = $('bulkBar');
  const bulkControls = $('bulkControls');
  const bulkNotice = $('bulkNotice');
  const bulkMessage = $('bulkMessage');
  const bulkUndoBtn = $('btnUndoHide');
  const bulkDismissBtn = $('btnDismissBulk');
  const bulkHideBtn = bulkBar.querySelector('[data-bulk="hide"]');
  const bulkUnhideBtn = bulkBar.querySelector('[data-bulk="unhide"]');
  const bulkCount = $('bulkCount');
  const bulkTags = $('bulkTags');
  const savedList = $('savedList');
  const tagListEl = $('tagList');
  const tagDialog = $('tagDialog');
  const tagTitle = $('tagTitle');
  const tagCurrent = $('tagCurrent');
  const tagInput = $('tagInput');
  const curationInfo = $('curationInfo');
  const importFile = $('importFile');
  const viewGridBtn = $('btnViewGrid');
  const viewListBtn = $('btnViewList');
  const densityEl = $('density');
  const blurEl = $('chkBlur');
  const scrubEl = $('chkScrub');
  const previewState = $('previewState');
  const dupBtn = $('btnDuplicates');
  const dupCount = $('dupCount');
  const hiddenBtn = $('btnHidden');
  const hiddenCount = $('hiddenCount');
  const continueBtn = $('btnContinue');
  const copiesDialog = $('copiesDialog');
  const copiesTitle = $('copiesTitle');
  const copiesList = $('copiesList');
  const copiesNote = $('copiesNote');

  const GROUPS = [
    { key: 'source', label: 'Source', open: true, limit: 30 },
    { key: 'series', label: 'Series', open: false, limit: 30, sort: 'count' },
    { key: 'folder', label: 'Folder', open: true, limit: 30 },
    { key: 'ext', label: 'Extension', open: true, limit: 20 },
    { key: 'year', label: 'Year', open: true, limit: 20 },
  ];
  const SORTS = new Set(['path', 'newest', 'oldest', 'largest', 'smallest', 'longest', 'shortest', 'recent', 'continue', 'shuffle']);
  const CHUNK = 120;
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  const items = Object.create(null);
  const selectedIds = new Set();
  let undoHiddenIds = [];
  let hiddenBusy = false;
  let savedSearches = [];
  let tagTarget = null;
  let videos = [];
  let visible = [];
  let queryMatches = [];
  let parsed = { terms: [] };
  let q = '';
  let sort = 'path';
  let pathMode = false;
  let dupOnly = false;
  let hiddenOnly = false;
  let seed = randomSeed();
  let selected = emptySelected();
  const expanded = Object.create(null);
  let renderPos = 0;
  let debounce = null;
  let libraryReady = false;
  let libraryLoading = false;
  let libraryRevision = -1;
  let wantedLibraryRevision = 0;

  let prefs = {};
  let privacyDefaults = { blurThumbsByDefault: false };
  let previewsInfo = null;
  let previewFrames = 6;
  let view = 'grid';
  let density = 40;
  let blur = false;
  let hoverScrub = false;
  let viewFromHash = false;

  function randomSeed() {
    return Math.floor(Math.random() * 0x7fffffff);
  }

  function emptySelected() {
    const out = {};
    for (const group of GROUPS) out[group.key] = new Set();
    return out;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024 * 1024)).toFixed(2) + ' TB';
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
    if (n >= 1024 * 1024) return Math.round(n / (1024 * 1024)) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function fmtBitrate(bps) {
    const n = Number(bps);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + ' Mbps';
    return Math.round(n / 1000) + ' kbps';
  }

  function fmtDuration(sec) {
    const total = Number(sec);
    if (!Number.isFinite(total) || total <= 0) return '';
    const s = Math.round(total);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return h ? h + ':' + pad2(m) + ':' + pad2(ss) : m + ':' + pad2(ss);
  }

  function fmtDate(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '—';
    return new Date(n).toLocaleDateString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' });
  }

  function extOf(name) {
    const s = String(name || '');
    const i = s.lastIndexOf('.');
    return i > 0 ? s.slice(i + 1).toLowerCase() : '';
  }

  function prepare(video) {
    const paths = Array.isArray(video.paths) ? video.paths : [];
    video._name = String(video.name || '').toLowerCase();
    video._path = paths.map((p) => String(p.rel || '')).join(' ').toLowerCase();
    video._pathSort = paths.length ? String(paths[0].rel || '') : '';
    video._mtime = paths.length ? Number(paths[0].mtimeMs) || 0 : 0;
    video._ext = String(video.ext || (paths[0] && paths[0].ext) || extOf(video.name)).toLowerCase();
    video._source = String(video.source || 'Other');
    video._series = video.series == null ? '' : String(video.series);
    video._year = video.year == null ? '' : String(video.year);
    return video;
  }

  function valueOf(video, key) {
    switch (key) {
      case 'source': return video._source;
      case 'series': return video._series;
      case 'ext': return video._ext;
      case 'year': return video._year;
      default: return '';
    }
  }

  function passesFacets(video, skipKey) {
    for (const group of GROUPS) {
      if (group.key === skipKey) continue;
      const set = selected[group.key];
      if (!set.size) continue;
      if (group.key === 'folder' ? !video.folders.some((folder) => set.has(folder))
        : !set.has(valueOf(video, group.key))) return false;
    }
    return true;
  }

  function sortList(list) {
    const byPath = (a, b) => collator.compare(a._pathSort, b._pathSort);
    switch (sort) {
      case 'newest':
        list.sort((a, b) => b._mtime - a._mtime || byPath(a, b));
        break;
      case 'oldest':
        list.sort((a, b) => a._mtime - b._mtime || byPath(a, b));
        break;
      case 'largest':
        list.sort((a, b) => (b.size || 0) - (a.size || 0) || byPath(a, b));
        break;
      case 'smallest':
        list.sort((a, b) => (a.size || 0) - (b.size || 0) || byPath(a, b));
        break;
      case 'longest':
        list.sort((a, b) => (b.durationSec || 0) - (a.durationSec || 0) || byPath(a, b));
        break;
      case 'shortest':
        list.sort((a, b) => (a.durationSec || 0) - (b.durationSec || 0) || byPath(a, b));
        break;
      case 'recent':
      case 'continue':
        list.sort((a, b) => {
          const sa = items[a.id] || {};
          const sb = items[b.id] || {};
          return (sb.lastPlayed || 0) - (sa.lastPlayed || 0) || byPath(a, b);
        });
        break;
      case 'shuffle':
        list.sort((a, b) => hash32(a.id + ':' + seed) - hash32(b.id + ':' + seed) || byPath(a, b));
        break;
      default:
        list.sort(byPath);
    }
  }

  function hash32(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function addBadge(parent, kind, text) {
    if (!text) return;
    const span = document.createElement('span');
    span.className = 'badge b-' + kind;
    span.textContent = text;
    parent.append(span);
  }

  function actButton(act, text, label, active) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-small vact' + (active ? ' on' : '');
    btn.dataset.act = act;
    btn.textContent = text;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    if (act === 'hide') btn.disabled = hiddenBusy;
    return btn;
  }

  function clamp(value, lo, hi) {
    return Math.max(lo, Math.min(hi, value));
  }

  function hoverInfo(video) {
    const box = document.createElement('div');
    box.className = 'hoverinfo';
    const source = video._source && video._source !== 'Other' ? video._source : '';
    const head = document.createElement('div');
    head.className = 'hi-title';
    head.textContent = [source, video.folders.join(', ')].filter(Boolean).join(' · ') || 'Metadata';
    const facts = [];
    if (video.vcodec) facts.push(String(video.vcodec).toUpperCase());
    if (video.acodec) facts.push(String(video.acodec).toUpperCase());
    if (video.bitrate) facts.push(fmtBitrate(video.bitrate));
    const line = document.createElement('div');
    line.className = 'hi-meta';
    line.textContent = facts.join(' · ') || 'Codec details pending';
    box.append(head, line);
    return box;
  }

  function attachScrub(thumb, video) {
    const scrub = document.createElement('div');
    scrub.className = 'vscrub';
    thumb.append(scrub);
    let tried = false;
    let loaded = false;
    let retryAt = 0;
    const ensure = () => {
      if (tried || Date.now() < retryAt) return;
      tried = true;
      const img = new Image();
      img.onload = () => {
        loaded = true;
        scrub.style.backgroundImage = 'url("/preview/' + video.id + '.jpg")';
        scrub.dataset.ready = '1';
      };
      img.onerror = () => {
        tried = false;
        retryAt = Date.now() + 5000;
      };
      img.src = '/preview/' + video.id + '.jpg';
    };
    thumb.addEventListener('pointerenter', () => {
      if (hoverScrub) ensure();
    });
    thumb.addEventListener('pointermove', (e) => {
      if (!hoverScrub) return;
      ensure();
      if (!loaded) return;
      const rect = thumb.getBoundingClientRect();
      if (!rect.width) return;
      const n = Math.max(2, previewFrames || 6);
      const frac = Math.min(0.999, Math.max(0, (e.clientX - rect.left) / rect.width));
      const frame = Math.min(n - 1, Math.floor(frac * n));
      scrub.style.backgroundSize = (n * 100) + '% 100%';
      scrub.style.backgroundPosition = (n > 1 ? (frame / (n - 1)) * 100 : 0) + '% 0';
      thumb.classList.add('scrubbing');
    });
    thumb.addEventListener('pointerleave', () => thumb.classList.remove('scrubbing'));
  }

  function cell(cls, text) {
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = text;
    return span;
  }

  function flags(parent, item) {
    if (item.seen) {
      const seen = document.createElement('span');
      seen.className = 'vflag seen';
      seen.textContent = '✓ Seen';
      parent.append(' ', seen);
    }
    if (item.fav) {
      const fav = document.createElement('span');
      fav.className = 'vflag fav';
      fav.textContent = '★ Fav';
      parent.append(' ', fav);
    }
  }

  function listRow(video) {
    const item = items[video.id] || {};
    const paths = Array.isArray(video.paths) ? video.paths : [];
    const el = document.createElement('article');
    el.className = 'vrow' + (selectedIds.has(video.id) ? ' selected' : '');
    el.tabIndex = 0;
    el.dataset.id = video.id;
    el.title = (video.name || '') + (paths.length ? '\n' + paths.map((p) => p.rel).join('\n') : '');

    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.className = 'vsel';
    pick.checked = selectedIds.has(video.id);
    pick.dataset.id = video.id;
    pick.title = 'Select';
    pick.setAttribute('aria-label', 'Select ' + (video.name || 'video'));

    const thumb = document.createElement('div');
    thumb.className = 'vrow-thumb';
    if (video.hasThumb) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.src = '/thumb/' + video.id + '.jpg';
      img.addEventListener('error', () => {
        img.remove();
        thumb.classList.add('noimg');
        thumb.dataset.ext = video._ext.toUpperCase();
      });
      thumb.append(img);
    } else {
      thumb.classList.add('noimg');
      thumb.dataset.ext = video._ext.toUpperCase();
    }

    const nameWrap = document.createElement('div');
    nameWrap.className = 'vrow-name';
    const title = document.createElement('div');
    title.className = 'vrow-title';
    for (const part of S.segments(video.name || '', S.highlightRanges(video, parsed))) {
      if (part.mark) {
        const mark = document.createElement('mark');
        mark.textContent = part.text;
        title.append(mark);
      } else {
        title.append(document.createTextNode(part.text));
      }
    }
    flags(title, item);
    const sub = document.createElement('div');
    sub.className = 'vrow-sub';
    const bits = [video._source && video._source !== 'Other' ? video._source : '',
      video._series, video.folders.join(', ')].filter(Boolean);
    if (item.tags && item.tags.length) bits.push(item.tags.join(', '));
    sub.textContent = bits.join(' · ');
    nameWrap.append(title, sub);

    const acts = document.createElement('div');
    acts.className = 'vrow-acts';
    acts.append(
      actButton('fav', item.fav ? '★' : '☆', item.fav ? 'Remove favorite' : 'Favorite', item.fav),
      actButton('seen', item.seen ? '✓' : '○', item.seen ? 'Mark unseen' : 'Mark seen', item.seen),
      actButton('hide', item.hidden ? 'Unhide' : 'Hide', item.hidden ? 'Unhide' : 'Hide', false),
      actButton('tags', 'Tags', 'Edit tags', false)
    );
    if (paths.length > 1) acts.append(actButton('copies', '×' + paths.length, 'Show copies', false));

    el.append(pick, thumb, nameWrap,
      cell('vrow-cell vrow-ext', video._ext.toUpperCase()),
      cell('vrow-cell vrow-size', fmtSize(video.size)),
      cell('vrow-cell vrow-dur', fmtDuration(video.durationSec) || '—'),
      cell('vrow-cell vrow-res', video.height ? video.height + 'p' : '—'),
      cell('vrow-cell vrow-date', fmtDate(video._mtime)),
      acts);
    return el;
  }

  function sortHeader(label, key) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lhead-btn';
    btn.textContent = label;
    btn.dataset.sort = key;
    btn.addEventListener('click', () => cycleSort(key));
    return btn;
  }

  function listHead() {
    const head = document.createElement('div');
    head.className = 'listhead';
    head.append(
      document.createElement('span'),
      document.createElement('span'),
      sortHeader('Name', 'name'),
      cell('', 'Ext'),
      sortHeader('Size', 'size'),
      sortHeader('Dur', 'dur'),
      cell('', 'Res'),
      sortHeader('Date', 'date'),
      document.createElement('span')
    );
    return head;
  }

  function cycleSort(key) {
    const pairs = {
      name: ['path', 'path'],
      size: ['largest', 'smallest'],
      dur: ['longest', 'shortest'],
      date: ['newest', 'oldest'],
    };
    const pair = pairs[key];
    if (!pair) return;
    sort = key === 'name' || sort !== pair[0] ? pair[0] : pair[1];
    sortEl.value = sort;
    apply({ push: true });
  }

  function itemEl(video) {
    return view === 'list' ? listRow(video) : card(video);
  }

  function card(video) {
    const item = items[video.id] || {};
    const paths = Array.isArray(video.paths) ? video.paths : [];
    const el = document.createElement('article');
    el.className = 'vcard' + (selectedIds.has(video.id) ? ' selected' : '');
    el.tabIndex = 0;
    el.dataset.id = video.id;
    el.title = (video.name || '') + (paths.length ? '\n' + paths.map((p) => p.rel).join('\n') : '');

    const thumb = document.createElement('div');
    thumb.className = 'vthumb';
    if (video.hasThumb) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.src = '/thumb/' + video.id + '.jpg';
      img.addEventListener('error', () => {
        img.remove();
        thumb.classList.add('noimg');
        thumb.dataset.ext = video._ext.toUpperCase();
      });
      thumb.append(img);
    } else {
      thumb.classList.add('noimg');
      thumb.dataset.ext = video._ext.toUpperCase();
    }
    addBadge(thumb, 'ext', video._ext.toUpperCase());
    addBadge(thumb, 'dur', fmtDuration(video.durationSec));
    addBadge(thumb, 'res', video.height ? video.height + 'p' : '');
    addBadge(thumb, 'copies', paths.length > 1 ? '×' + paths.length : '');
    attachScrub(thumb, video);
    thumb.append(hoverInfo(video));

    const body = document.createElement('div');
    body.className = 'vbody';

    const name = document.createElement('div');
    name.className = 'vname';
    for (const part of S.segments(video.name || '', S.highlightRanges(video, parsed))) {
      if (part.mark) {
        const mark = document.createElement('mark');
        mark.textContent = part.text;
        name.append(mark);
      } else {
        name.append(document.createTextNode(part.text));
      }
    }

    const line1 = document.createElement('div');
    line1.className = 'vline';
    const facts = [fmtSize(video.size)];
    if (video.width && video.height) facts.push(video.width + '×' + video.height);
    line1.textContent = facts.join(' · ');
    flags(line1, item);

    const line2 = document.createElement('div');
    line2.className = 'vline dim';
    line2.textContent = 'File ' + fmtDate(video._mtime) + ' · Added ' + fmtDate(video.addedAt);

    body.append(name, line1, line2);

    if (item.tags && item.tags.length) {
      const tags = document.createElement('div');
      tags.className = 'vtags';
      for (const tag of item.tags) {
        const chip = document.createElement('span');
        chip.className = 'vtag';
        chip.textContent = tag;
        tags.append(chip);
      }
      body.append(tags);
    }

    const acts = document.createElement('div');
    acts.className = 'vacts';
    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.className = 'vsel';
    pick.checked = selectedIds.has(video.id);
    pick.dataset.id = video.id;
    pick.title = 'Select';
    pick.setAttribute('aria-label', 'Select ' + (video.name || 'video'));
    acts.append(pick);
    acts.append(actButton('fav', item.fav ? '★' : '☆', item.fav ? 'Remove favorite' : 'Favorite', item.fav));
    acts.append(actButton('seen', item.seen ? '✓' : '○', item.seen ? 'Mark unseen' : 'Mark seen', item.seen));
    acts.append(actButton('hide', item.hidden ? 'Unhide' : 'Hide', item.hidden ? 'Unhide' : 'Hide', false));
    acts.append(actButton('tags', 'Tags', 'Edit tags', false));
    if (paths.length > 1) acts.append(actButton('copies', 'Copies', 'Show copies', false));
    body.append(acts);

    el.append(thumb, body);
    return el;
  }

  function videoById(id) {
    for (const video of videos) if (video.id === id) return video;
    return null;
  }

  function localPatch(id, patch) {
    const cur = Object.assign({}, items[id] || {});
    for (const [key, value] of Object.entries(patch)) {
      if (value === false || value === 0 || value === '' || (Array.isArray(value) && value.length === 0)) {
        delete cur[key];
      } else {
        cur[key] = value;
      }
    }
    if (Object.keys(cur).length) items[id] = cur;
    else delete items[id];
  }

  function updateCurationInfo() {
    let fav = 0;
    let seen = 0;
    let hidden = 0;
    for (const item of Object.values(items)) {
      if (item.fav) fav++;
      if (item.seen) seen++;
      if (item.hidden) hidden++;
    }
    curationInfo.textContent = Object.keys(items).length + ' items · ' + fav + ' fav · ' +
      seen + ' seen · ' + hidden + ' hidden · ' + savedSearches.length + ' saved';
    hiddenCount.textContent = String(hidden);
  }

  function renderTagList() {
    const tags = new Set();
    for (const item of Object.values(items)) {
      for (const tag of item.tags || []) tags.add(tag);
    }
    tagListEl.textContent = '';
    for (const tag of Array.from(tags).sort((a, b) => collator.compare(a, b))) {
      const option = document.createElement('option');
      option.value = tag;
      tagListEl.append(option);
    }
  }

  function refreshCards(ids) {
    const map = new Map();
    for (const video of videos) map.set(video.id, video);
    for (const id of ids) {
      const el = grid.querySelector('.vcard[data-id="' + id + '"], .vrow[data-id="' + id + '"]');
      const video = map.get(id);
      if (el && video) el.replaceWith(itemEl(video));
    }
    updateBulkBar();
  }

  function canResume(video) {
    return window.ArchivePlayer.resumePosition(items[video.id]?.pos, video.durationSec) > 0;
  }

  function affectsResults(patch) {
    if ('hidden' in patch || ((sort === 'recent' || sort === 'continue') && 'lastPlayed' in patch)) return true;
    return parsed.terms.some((term) => {
      if (term.field === 'tag') return 'tags' in patch;
      if (term.field !== 'is') return false;
      return ('fav' in patch && term.values.includes('fav')) ||
        ('seen' in patch && (term.values.includes('seen') || term.values.includes('unseen')));
    });
  }

  function applyCurationPatches(patches) {
    const cards = [];
    let rebuild = false;
    let tagsChanged = false;
    for (const [id, patch] of Object.entries(patches)) {
      const video = sort === 'continue' && 'pos' in patch ? videoById(id) : null;
      const couldResume = video && canResume(video);
      localPatch(id, patch);
      rebuild ||= affectsResults(patch);
      if (video && couldResume !== canResume(video)) rebuild = true;
      if ('fav' in patch || 'seen' in patch || 'hidden' in patch || 'tags' in patch) cards.push(id);
      tagsChanged ||= 'tags' in patch;
    }
    if (rebuild) apply({ write: false });
    else if (cards.length) refreshCards(cards);
    if (cards.length) updateCurationInfo();
    if (tagsChanged) renderTagList();
  }

  async function savePatches(patches, optimistic = true) {
    const changes = Object.values(patches);
    if (!changes.length) return false;
    const changesHidden = changes.some((patch) => 'hidden' in patch);
    if (changesHidden && hiddenBusy) return false;
    if (changesHidden) setHiddenBusy(true);
    try {
      if (optimistic) applyCurationPatches(patches);
      const res = await fetch('/api/state', {
        method: 'PATCH',
        headers: { 'X-Archive': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: patches }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (!optimistic) applyCurationPatches(patches);
      if (changesHidden && optimistic && undoHiddenIds.length) {
        const remaining = undoHiddenIds.filter((id) => !('hidden' in (patches[id] || {})));
        if (remaining.length !== undoHiddenIds.length) {
          undoHiddenIds = remaining;
          showBulkNotice();
        }
      }
      return true;
    } catch (_) {
      await loadState();
      apply({ write: false });
      curationInfo.textContent = 'Could not save curation state; reloaded from disk.';
      return false;
    } finally {
      if (changesHidden) setHiddenBusy(false);
    }
  }

  async function patchTop(payload) {
    try {
      const res = await fetch('/api/state', {
        method: 'PATCH',
        headers: { 'X-Archive': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
    } catch (_) {
      await loadState();
      apply({ write: false });
      curationInfo.textContent = 'Could not save curation state; reloaded from disk.';
    }
  }

  function renderSavedSearches() {
    savedList.textContent = '';
    updateCurationInfo();
    if (!savedSearches.length) {
      const none = document.createElement('p');
      none.className = 'facet-none';
      none.textContent = 'No saved searches.';
      savedList.append(none);
      return;
    }
    savedSearches.forEach((entry, index) => {
      const row = document.createElement('div');
      row.className = 'saved-row';
      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'saved-name';
      name.textContent = entry.name;
      const params = entry.viewHash === undefined ? null : new URLSearchParams(entry.viewHash);
      name.title = params ? params.get('q') || 'Restore saved view' : entry.q || '(all videos)';
      name.addEventListener('click', () => {
        if (params) {
          restoreView(params, { push: true });
        } else {
          q = entry.q;
          qInput.value = q;
          clearTimeout(debounce);
          apply({ push: true });
        }
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'saved-del';
      del.textContent = '×';
      del.title = 'Remove saved search';
      del.setAttribute('aria-label', 'Remove saved search ' + entry.name);
      del.addEventListener('click', () => {
        savedSearches.splice(index, 1);
        renderSavedSearches();
        patchTop({ savedSearches });
      });
      row.append(name, del);
      savedList.append(row);
    });
  }

  async function loadState() {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      for (const id of Object.keys(items)) delete items[id];
      if (data.items) Object.assign(items, data.items);
      savedSearches = Array.isArray(data.savedSearches) ? data.savedSearches : [];
      prefs = data.prefs && typeof data.prefs === 'object' ? data.prefs : {};
      window.ArchivePlayer.setState(items, prefs);
      renderSavedSearches();
      renderTagList();
      updateCurationInfo();
    } catch (_) { /* curation state is optional for viewing */ }
  }

  function renderTagCurrent() {
    tagCurrent.textContent = '';
    const tags = (tagTarget && items[tagTarget] && items[tagTarget].tags) || [];
    if (!tags.length) {
      const none = document.createElement('p');
      none.className = 'facet-none';
      none.textContent = 'No tags.';
      tagCurrent.append(none);
      return;
    }
    for (const tag of tags) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'tag-chip';
      chip.dataset.tag = tag;
      chip.textContent = tag + ' ×';
      chip.title = 'Remove ' + tag;
      tagCurrent.append(chip);
    }
  }

  function openTagDialog(id) {
    tagTarget = id;
    const video = videoById(id);
    tagTitle.textContent = video ? video.name : 'Tags';
    tagInput.value = '';
    renderTagCurrent();
    if (typeof tagDialog.showModal === 'function') {
      if (!tagDialog.open) tagDialog.showModal();
    } else {
      tagDialog.setAttribute('open', '');
    }
    tagInput.focus();
  }

  function addTag() {
    if (!tagTarget) return;
    const tag = tagInput.value.trim();
    if (!tag) return;
    const tags = ((items[tagTarget] && items[tagTarget].tags) || []).slice();
    if (!tags.some((t) => t.toLowerCase() === tag.toLowerCase())) {
      tags.push(tag);
      savePatches({ [tagTarget]: { tags } });
    }
    tagInput.value = '';
    renderTagCurrent();
  }

  function copyButton(text, label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-small';
    btn.textContent = text;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    return btn;
  }

  async function copyAction(path) {
    copiesNote.textContent = '';
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'X-Archive': '1' } });
      if (res.ok) {
        copiesNote.textContent = path.indexOf('/vlc/') >= 0 ? 'Opening in VLC…' : 'Opening Explorer…';
        return;
      }
      const data = await res.json().catch(() => null);
      copiesNote.textContent = (data && data.error) || 'Request failed (' + res.status + ').';
    } catch (_) {
      copiesNote.textContent = 'Request failed.';
    }
  }

  function openCopiesDialog(id) {
    const video = videoById(id);
    if (!video) return;
    const paths = Array.isArray(video.paths) ? video.paths : [];
    copiesTitle.textContent = (video.name || 'Copies') + ' · ' + paths.length + ' copies';
    copiesList.textContent = '';
    copiesNote.textContent = '';

    paths.forEach((entry, index) => {
      const row = document.createElement('div');
      row.className = 'copy-row';
      const pathEl = document.createElement('div');
      pathEl.className = 'copy-path';
      pathEl.textContent = (index + 1) + '. ' + String(entry.rel || '');
      const meta = document.createElement('div');
      meta.className = 'copy-meta';
      meta.textContent = fmtSize(video.size) + ' · File ' + fmtDate(entry.mtimeMs);
      const actions = document.createElement('div');
      actions.className = 'copy-actions';

      const copyQuery = '?copy=' + encodeURIComponent(entry.rel);
      const play = copyButton('Play', 'Play this copy');
      play.addEventListener('click', () => {
        if (!visible.some((v) => v.id === video.id)) {
          copiesNote.textContent = 'This video is no longer in these results. Close Copies and try again.';
          return;
        }
        if (typeof copiesDialog.close === 'function') copiesDialog.close();
        else copiesDialog.removeAttribute('open');
        if (window.ArchivePlayer) window.ArchivePlayer.open(video.id, visible, { copy: entry.rel });
      });
      const reveal = copyButton('Reveal', 'Show this copy in Explorer');
      reveal.addEventListener('click', () => copyAction('/api/reveal/' + video.id + copyQuery));
      const vlc = copyButton('VLC', 'Open this copy in VLC');
      vlc.addEventListener('click', () => copyAction('/api/vlc/' + video.id + copyQuery));

      actions.append(play, reveal, vlc);
      row.append(pathEl, meta, actions);
      copiesList.append(row);
    });

    if (typeof copiesDialog.showModal === 'function') {
      if (!copiesDialog.open) copiesDialog.showModal();
    } else {
      copiesDialog.setAttribute('open', '');
    }
  }

  function updateBulkBar() {
    const n = selectedIds.size;
    bulkControls.hidden = n === 0;
    bulkBar.hidden = bulkControls.hidden && bulkNotice.hidden;
    bulkCount.textContent = n + ' selected';
  }

  function clearSelection() {
    selectedIds.clear();
    for (const cb of grid.querySelectorAll('.vsel')) cb.checked = false;
    for (const el of grid.querySelectorAll('.vcard.selected, .vrow.selected')) el.classList.remove('selected');
    updateBulkBar();
  }

  function setHiddenBusy(busy) {
    hiddenBusy = busy;
    bulkHideBtn.disabled = bulkUnhideBtn.disabled = bulkUndoBtn.disabled = bulkDismissBtn.disabled = busy;
    for (const btn of grid.querySelectorAll('button[data-act="hide"]')) btn.disabled = busy;
  }

  function showBulkNotice(message = '') {
    const count = undoHiddenIds.length;
    bulkMessage.textContent = message || (count ? count + (count === 1 ? ' video hidden.' : ' videos hidden.') : '');
    bulkNotice.hidden = !bulkMessage.textContent;
    bulkUndoBtn.hidden = !count;
    updateBulkBar();
  }

  async function changeBulkHidden(ids, hidden, trigger) {
    if (hiddenBusy || !ids.length) return;
    const restoreFocus = document.activeElement === trigger;
    showBulkNotice(hidden ? 'Hiding selected videos…' : 'Restoring hidden videos…');
    if (hidden) clearSelection();
    const saved = await savePatches(Object.fromEntries(ids.map((id) => [id, { hidden }])), false);
    if (saved) undoHiddenIds = hidden ? ids : [];
    showBulkNotice(saved
      ? (hidden ? '' : 'Restored ' + ids.length + (ids.length === 1 ? ' video.' : ' videos.'))
      : (hidden ? 'Could not hide the selected videos.' : 'Could not undo bulk Hide.'));
    if (restoreFocus && (document.activeElement === document.body || document.activeElement === trigger)) {
      (bulkUndoBtn.hidden ? bulkDismissBtn : bulkUndoBtn).focus();
    }
  }

  function appendChunk() {
    if (renderPos >= visible.length) {
      sentinel.hidden = true;
      return;
    }
    const end = Math.min(visible.length, renderPos + CHUNK);
    const frag = document.createDocumentFragment();
    for (let i = renderPos; i < end; i++) frag.append(itemEl(visible[i]));
    grid.append(frag);
    renderPos = end;
    sentinel.hidden = renderPos >= visible.length;
    if (!sentinel.hidden) requestAnimationFrame(maybeMore);
  }

  function maybeMore() {
    if (sentinel.hidden) return;
    if (sentinel.getBoundingClientRect().top < window.innerHeight + 600) appendChunk();
  }

  function renderGrid() {
    grid.textContent = '';
    grid.className = view === 'list' ? 'grid list' : 'grid';
    applyDensity();
    renderPos = 0;
    if (view === 'list') grid.append(listHead());
    if (!visible.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = videos.length ? 'No videos match.' : 'No videos in the library yet. Press Rescan.';
      grid.append(empty);
      sentinel.hidden = true;
      return;
    }
    appendChunk();
  }

  function displayValue(group, value) {
    return group.key === 'ext' ? value.toUpperCase() : value;
  }

  function renderFacets() {
    const sidebar = facetList.parentElement;
    const sidebarTop = sidebar.scrollTop;
    const focus = document.activeElement;
    const previous = Array.from(facetList.children, (facet) => ({
      open: facet.open,
      focused: facet.contains(focus),
      scrollTop: facet.lastElementChild.scrollTop,
    }));
    let nextFocus;
    facetList.textContent = '';
    for (const [i, group] of GROUPS.entries()) {
      const oldFacet = previous[i];
      const restoreFocus = oldFacet?.focused;
      const counts = new Map();
      for (const video of queryMatches) {
        if (!passesFacets(video, group.key)) continue;
        if (group.key === 'folder') {
          for (const folder of video.folders) counts.set(folder, (counts.get(folder) || 0) + 1);
          continue;
        }
        const value = valueOf(video, group.key);
        if (!value) continue;
        counts.set(value, (counts.get(value) || 0) + 1);
      }
      for (const value of selected[group.key]) {
        if (!counts.has(value)) counts.set(value, 0);
      }

      const values = Array.from(counts.entries());
      values.sort((a, b) => {
        const sa = selected[group.key].has(a[0]) ? 0 : 1;
        const sb = selected[group.key].has(b[0]) ? 0 : 1;
        if (sa !== sb) return sa - sb;
        const byName = collator.compare(displayValue(group, a[0]), displayValue(group, b[0]));
        // Series stays count-first: singleton fallback values would otherwise bury real series.
        return group.sort === 'count' ? b[1] - a[1] || byName : byName;
      });

      const details = document.createElement('details');
      details.className = 'facet';
      details.open = oldFacet?.open ?? group.open;

      const summary = document.createElement('summary');
      const selectedCount = selected[group.key].size;
      summary.textContent = group.label + (selectedCount ? ' · ' + selectedCount : '');
      details.append(summary);
      if (restoreFocus) nextFocus = summary;

      const body = document.createElement('div');
      body.className = 'facet-body';
      if (!values.length) {
        const none = document.createElement('p');
        none.className = 'facet-none';
        none.textContent = 'No values';
        body.append(none);
      } else {
        const limit = expanded[group.key] ? values.length : (group.limit || 30);
        for (const [value, count] of values.slice(0, limit)) {
          const row = document.createElement('label');
          row.className = 'facet-row' + (count ? '' : ' zero');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = selected[group.key].has(value);
          cb.dataset.group = group.key;
          cb.dataset.value = value;
          if (restoreFocus && value === focus.dataset.value) nextFocus = cb;
          const name = document.createElement('span');
          name.className = 'facet-name';
          name.textContent = displayValue(group, value);
          const num = document.createElement('span');
          num.className = 'facet-count';
          num.textContent = String(count);
          row.append(cb, name, num);
          body.append(row);
        }
        if (values.length > limit) {
          const more = document.createElement('button');
          more.type = 'button';
          more.className = 'btn btn-small facet-more';
          more.textContent = 'Show all ' + values.length;
          more.addEventListener('click', () => {
            expanded[group.key] = true;
            renderFacets();
          });
          body.append(more);
        }
      }

      details.append(body);
      facetList.append(details);
      body.scrollTop = oldFacet?.scrollTop || 0;
    }
    sidebar.scrollTop = sidebarTop;
    if (nextFocus) {
      nextFocus.focus({ preventScroll: true });
      const scroll = nextFocus.closest('.facet-body');
      if (scroll) {
        const row = nextFocus.getBoundingClientRect();
        const bounds = scroll.getBoundingClientRect();
        if (row.top < bounds.top) scroll.scrollTop += row.top - bounds.top;
        else if (row.bottom > bounds.bottom) scroll.scrollTop += row.bottom - bounds.bottom;
      }
    }
  }

  function updateInfo(ms) {
    resultInfo.textContent = visible.length + ' of ' + videos.length + ' videos · ' + ms.toFixed(1) + ' ms';
    resultInfo.classList.toggle('slow', ms > 50);
  }

  function applyDensity() {
    grid.style.setProperty('--card-min', Math.round(160 + density * 1.8) + 'px');
  }

  function syncDupButton() {
    dupBtn.classList.toggle('active', dupOnly);
    dupBtn.setAttribute('aria-pressed', dupOnly ? 'true' : 'false');
  }

  function syncHiddenButton() {
    hiddenBtn.classList.toggle('active', hiddenOnly);
    hiddenBtn.setAttribute('aria-pressed', hiddenOnly ? 'true' : 'false');
  }

  function updateDupCount() {
    let n = 0;
    for (const video of videos) {
      if (Array.isArray(video.paths) && video.paths.length > 1) n++;
    }
    dupCount.textContent = String(n);
  }

  function syncViewControls() {
    viewGridBtn.classList.toggle('active', view === 'grid');
    viewGridBtn.setAttribute('aria-pressed', view === 'grid' ? 'true' : 'false');
    viewListBtn.classList.toggle('active', view === 'list');
    viewListBtn.setAttribute('aria-pressed', view === 'list' ? 'true' : 'false');
    densityEl.value = String(Math.round(density));
    blurEl.checked = blur;
    scrubEl.checked = hoverScrub;
    document.body.classList.toggle('blur-thumbs', blur);
    applyDensity();
  }

  function applyPrefs() {
    if (!viewFromHash) view = prefs.view === 'list' ? 'list' : 'grid';
    const d = Number(prefs.density);
    density = Number.isFinite(d) ? clamp(d, 0, 100) : 40;
    blur = typeof prefs.blur === 'boolean' ? prefs.blur : !!(privacyDefaults && privacyDefaults.blurThumbsByDefault);
    hoverScrub = typeof prefs.hoverScrub === 'boolean'
      ? prefs.hoverScrub : !!(previewsInfo && previewsInfo.enabled);
    syncViewControls();
  }

  async function loadStatus() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) return;
      const s = await res.json();
      if (s.privacy) privacyDefaults = Object.assign({}, privacyDefaults, s.privacy);
      if (s.previews) {
        previewsInfo = s.previews;
        if (Number(s.previews.frames) >= 2) previewFrames = Number(s.previews.frames);
      }
    } catch (_) { /* defaults are enough */ }
  }

  function renderPreviewState(p) {
    if (!previewState) return;
    if (!p || !p.enabled) {
      previewState.textContent = 'Hover scrub off';
      previewState.removeAttribute('title');
      return;
    }
    if (p.state === 'running') previewState.textContent = 'Previews ' + p.done + ' / ' + p.total;
    else if (p.state === 'waiting') previewState.textContent = 'Previews waiting';
    else if (p.state === 'done') previewState.textContent = 'Previews ready' + (p.failed ? ' (' + p.failed + ' failed)' : '');
    else if (p.state === 'error') previewState.textContent = 'Previews failed';
    else if (p.state === 'stopped') previewState.textContent = 'Previews stopped';
    else previewState.textContent = 'Previews idle';
    if (p.detail) previewState.title = p.detail;
    else previewState.removeAttribute('title');
  }

  function savePrefs(patch) {
    prefs = Object.assign({}, prefs, patch);
    patchTop({ prefs: patch });
  }

  async function setPreviewEnabled(on) {
    try {
      const res = await fetch('/api/previews?on=' + (on ? '1' : '0'), {
        method: 'POST',
        headers: { 'X-Archive': '1' },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.previews) {
        previewsInfo = data.previews;
        renderPreviewState(data.previews);
      }
    } catch (_) { /* the toggle still works locally */ }
  }

  function viewParams() {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (sort !== 'path') params.set('sort', sort);
    if (pathMode) params.set('path', '1');
    if (dupOnly) params.set('dup', '1');
    if (hiddenOnly) params.set('hidden', '1');
    params.set('view', view);
    if (sort === 'shuffle') params.set('seed', String(seed));
    for (const group of GROUPS) {
      for (const value of selected[group.key]) params.append(group.key, value);
    }
    return params;
  }

  function writeHash(mode) {
    const hash = '#' + viewParams().toString();
    if (location.hash === hash) return;
    const url = location.pathname + location.search + hash;
    if (mode === 'push') history.pushState(null, '', url);
    else history.replaceState(null, '', url);
  }

  function readHash(params = new URLSearchParams(location.hash.slice(1))) {
    q = params.get('q') || '';
    sort = params.get('sort') || 'path';
    if (!SORTS.has(sort)) sort = 'path';
    pathMode = params.get('path') === '1';
    dupOnly = params.get('dup') === '1';
    hiddenOnly = params.get('hidden') === '1';
    const hashView = params.get('view');
    viewFromHash = hashView === 'grid' || hashView === 'list';
    view = viewFromHash ? hashView : (prefs.view === 'list' ? 'list' : 'grid');
    const parsedSeed = parseInt(params.get('seed'), 10);
    seed = Number.isInteger(parsedSeed) && parsedSeed >= 0 ? parsedSeed : randomSeed();
    selected = emptySelected();
    for (const group of GROUPS) {
      for (const value of params.getAll(group.key)) {
        if (value) selected[group.key].add(value);
      }
    }
  }

  function syncControls() {
    qInput.value = q;
    sortEl.value = sort;
    pathBtn.setAttribute('aria-pressed', pathMode ? 'true' : 'false');
    pathBtn.classList.toggle('active', pathMode);
  }

  function apply(opts) {
    const options = opts || {};
    const started = performance.now();
    parsed = S.parse(q);
    const continuing = sort === 'continue';
    continueBtn.classList.toggle('active', continuing);
    continueBtn.setAttribute('aria-pressed', String(continuing));
    const search = { pathMode, items, showHidden: hiddenOnly };
    queryMatches = videos.filter((video) =>
      (!continuing || canResume(video)) &&
      (!hiddenOnly || items[video.id]?.hidden) &&
      (!dupOnly || (Array.isArray(video.paths) && video.paths.length > 1)) &&
      S.matches(video, parsed, search));
    const list = queryMatches.filter((video) => passesFacets(video, null));
    sortList(list);
    visible = list;
    renderGrid();
    renderFacets();
    updateInfo(performance.now() - started);
    if (options.write !== false) writeHash(options.push ? 'push' : 'replace');
  }

  function restoreView(params, options) {
    readHash(params);
    clearTimeout(debounce);
    syncControls();
    syncViewControls();
    syncDupButton();
    syncHiddenButton();
    apply(options);
  }

  function applyFromHash() {
    restoreView(undefined, { write: false });
  }

  async function loadLibrary() {
    let res;
    let data;
    try {
      res = await fetch('/api/library', { cache: 'no-store' });
      if (res.ok) data = await res.json();
    } catch (_) {
      resultInfo.textContent = 'Could not load the library.';
      return;
    }
    if (res.status === 401) {
      grid.textContent = '';
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = 'Open Archive with Archive.exe (it signs this window in automatically).';
      grid.append(p);
      return;
    }
    if (!res.ok) {
      resultInfo.textContent = 'Library request failed (' + res.status + ').';
      return;
    }

    libraryRevision = data.revision;
    videos = (Array.isArray(data.videos) ? data.videos : []).map(prepare);
    updateDupCount();
    const scanned = data.scannedAt ? new Date(data.scannedAt).toLocaleString() : 'never';
    libState.textContent = 'Library scanned ' + scanned + (data.scan && data.scan.state === 'scanning' ? ' · scanning' : '');
    apply({ write: false });
  }

  async function refreshLibrary() {
    if (!libraryReady || libraryLoading || libraryRevision >= wantedLibraryRevision) return;
    libraryLoading = true;
    try {
      let requested;
      do {
        requested = wantedLibraryRevision;
        await loadLibrary();
      } while (wantedLibraryRevision > requested && wantedLibraryRevision > libraryRevision);
    } finally {
      libraryLoading = false;
    }
  }

  qInput.addEventListener('input', () => {
    q = qInput.value;
    clearTimeout(debounce);
    debounce = setTimeout(() => apply({ write: true }), 80);
  });

  qInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      q = '';
      qInput.value = '';
      clearTimeout(debounce);
      apply({ push: true });
    }
  });

  document.getElementById('searchForm').addEventListener('submit', (e) => e.preventDefault());

  document.addEventListener('keydown', (e) => {
    if (e.key !== '/') return;
    if (document.body.classList.contains('privacy-on') || document.body.classList.contains('player-open')) return;
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
    e.preventDefault();
    qInput.focus();
    qInput.select();
  });

  sortEl.addEventListener('change', () => {
    sort = sortEl.value;
    if (sort === 'shuffle') seed = randomSeed();
    apply({ push: true });
  });

  document.getElementById('btnShuffle').addEventListener('click', () => {
    sort = 'shuffle';
    sortEl.value = sort;
    seed = randomSeed();
    apply({ push: true });
  });

  pathBtn.addEventListener('click', () => {
    pathMode = !pathMode;
    syncControls();
    apply({ push: true });
  });

  viewGridBtn.addEventListener('click', () => {
    if (view === 'grid') return;
    view = 'grid';
    syncViewControls();
    apply({ push: true });
    savePrefs({ view: 'grid' });
  });

  viewListBtn.addEventListener('click', () => {
    if (view === 'list') return;
    view = 'list';
    syncViewControls();
    apply({ push: true });
    savePrefs({ view: 'list' });
  });

  densityEl.addEventListener('input', () => {
    density = clamp(Number(densityEl.value) || 0, 0, 100);
    applyDensity();
  });

  densityEl.addEventListener('change', () => {
    savePrefs({ density: Math.round(density) });
  });

  blurEl.addEventListener('change', () => {
    blur = blurEl.checked;
    document.body.classList.toggle('blur-thumbs', blur);
    savePrefs({ blur });
  });

  scrubEl.addEventListener('change', () => {
    hoverScrub = scrubEl.checked;
    if (!hoverScrub) {
      for (const el of grid.querySelectorAll('.vthumb.scrubbing')) el.classList.remove('scrubbing');
    }
    savePrefs({ hoverScrub });
    setPreviewEnabled(hoverScrub);
  });

  dupBtn.addEventListener('click', () => {
    dupOnly = !dupOnly;
    syncDupButton();
    apply({ push: true });
  });

  hiddenBtn.addEventListener('click', () => {
    hiddenOnly = !hiddenOnly;
    syncHiddenButton();
    apply({ push: true });
  });

  continueBtn.addEventListener('click', () => {
    sort = sort === 'continue' ? 'recent' : 'continue';
    syncControls();
    apply({ push: true });
  });

  window.addEventListener('archive:status', (e) => {
    const s = e.detail || {};
    if (s.privacy) privacyDefaults = Object.assign({}, privacyDefaults, s.privacy);
    if (s.previews) {
      previewsInfo = s.previews;
      if (Number(s.previews.frames) >= 2) previewFrames = Number(s.previews.frames);
      renderPreviewState(s.previews);
    }
    wantedLibraryRevision = Math.max(wantedLibraryRevision, s.libraryRevision || 0);
    refreshLibrary();
  });

  document.getElementById('btnClearFilters').addEventListener('click', () => {
    q = '';
    qInput.value = '';
    selected = emptySelected();
    dupOnly = false;
    hiddenOnly = false;
    syncDupButton();
    syncHiddenButton();
    if (sort === 'continue') {
      sort = 'recent';
      sortEl.value = sort;
    }
    clearTimeout(debounce);
    apply({ push: true });
  });

  facetList.addEventListener('change', (e) => {
    const cb = e.target;
    if (!cb || cb.type !== 'checkbox' || !cb.dataset.group) return;
    const group = cb.dataset.group;
    const value = cb.dataset.value;
    if (!selected[group]) return;
    if (cb.checked) selected[group].add(value);
    else selected[group].delete(value);
    apply({ push: true });
  });

  grid.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (btn) {
      if (btn.disabled) return;
      const cardEl = btn.closest('.vcard, .vrow');
      if (!cardEl) return;
      const id = cardEl.dataset.id;
      const item = items[id] || {};
      switch (btn.dataset.act) {
        case 'fav': savePatches({ [id]: { fav: !item.fav } }); break;
        case 'seen': savePatches({ [id]: { seen: !item.seen } }); break;
        case 'hide': savePatches({ [id]: { hidden: !item.hidden } }); break;
        case 'tags': openTagDialog(id); break;
        case 'copies': openCopiesDialog(id); break;
        default: break;
      }
      return;
    }
    if (e.target.closest('.vsel')) return;
    const cardEl = e.target.closest('.vcard, .vrow');
    if (cardEl && window.ArchivePlayer) window.ArchivePlayer.open(cardEl.dataset.id, visible);
  });

  grid.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (document.body.classList.contains('privacy-on')) return;
    const cardEl = e.target.closest('.vcard, .vrow');
    if (!cardEl || e.target !== cardEl) return;
    e.preventDefault();
    if (window.ArchivePlayer) window.ArchivePlayer.open(cardEl.dataset.id, visible);
  });

  // The player patches curation state; keep cards and facet counts in step.
  window.addEventListener('archive:state', (e) => {
    const detail = e.detail || {};
    if (!detail.id) return;
    applyCurationPatches({ [detail.id]: detail.patch || {} });
  });

  grid.addEventListener('change', (e) => {
    const cb = e.target;
    if (!cb || !cb.classList.contains('vsel')) return;
    const id = cb.dataset.id;
    const cardEl = cb.closest('.vcard, .vrow');
    if (cb.checked) selectedIds.add(id);
    else selectedIds.delete(id);
    if (cardEl) cardEl.classList.toggle('selected', cb.checked);
    updateBulkBar();
  });

  bulkBar.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-bulk]');
    if (!btn || btn.disabled) return;
    const ids = Array.from(selectedIds);
    if (!ids.length) return;
    const kind = btn.dataset.bulk;
    if (kind === 'hide') {
      const newlyHidden = ids.filter((id) => !items[id]?.hidden);
      if (newlyHidden.length) changeBulkHidden(newlyHidden, true, btn);
      else clearSelection();
      return;
    }

    if (kind === 'tagAdd' || kind === 'tagRemove') {
      const tag = bulkTags.value.trim();
      if (!tag) return;
      const key = tag.toLowerCase();
      const patches = {};
      for (const id of ids) {
        const cur = ((items[id] && items[id].tags) || []).slice();
        const has = cur.some((t) => t.toLowerCase() === key);
        if (kind === 'tagAdd' && !has) patches[id] = { tags: cur.concat(tag) };
        if (kind === 'tagRemove' && has) patches[id] = { tags: cur.filter((t) => t.toLowerCase() !== key) };
      }
      if (Object.keys(patches).length) savePatches(patches);
      if (kind === 'tagAdd') bulkTags.value = '';
      return;
    }

    const patches = {};
    const values = {
      fav: { fav: true }, unfav: { fav: false },
      seen: { seen: true }, unseen: { seen: false },
      unhide: { hidden: false },
    }[kind];
    if (!values) return;
    for (const id of ids) patches[id] = values;
    savePatches(patches);
    if (kind === 'unhide') clearSelection();
  });

  document.getElementById('btnClearSel').addEventListener('click', clearSelection);
  bulkUndoBtn.addEventListener('click', () => changeBulkHidden(undoHiddenIds, false, bulkUndoBtn));
  bulkDismissBtn.addEventListener('click', () => {
    if (hiddenBusy) return;
    const restoreFocus = document.activeElement === bulkDismissBtn;
    undoHiddenIds = [];
    showBulkNotice();
    if (restoreFocus) qInput.focus({ preventScroll: true });
  });

  document.getElementById('tagForm').addEventListener('submit', (e) => {
    e.preventDefault();
    addTag();
  });

  document.getElementById('tagClose').addEventListener('click', () => {
    if (typeof tagDialog.close === 'function') tagDialog.close();
    else tagDialog.removeAttribute('open');
  });

  tagCurrent.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tag]');
    if (!btn || !tagTarget) return;
    const key = btn.dataset.tag.toLowerCase();
    const tags = ((items[tagTarget] && items[tagTarget].tags) || []).filter((t) => t.toLowerCase() !== key);
    savePatches({ [tagTarget]: { tags } });
    renderTagCurrent();
  });

  tagDialog.addEventListener('close', () => { tagTarget = null; });

  document.getElementById('btnSaveSearch').addEventListener('click', () => {
    const name = window.prompt('Name for this saved view:', q.trim() || 'Library view');
    if (!name) return;
    const clean = name.trim().slice(0, 80);
    if (!clean) return;
    const viewHash = viewParams().toString();
    if (viewHash.length > 32768) {
      window.alert('This view is too large to save. Remove some filters and try again.');
      return;
    }
    const entry = { name: clean, viewHash };
    const index = savedSearches.findIndex((saved) => saved.name.toLowerCase() === clean.toLowerCase());
    if (index >= 0) savedSearches[index] = entry;
    else if (savedSearches.length < 100) savedSearches.push(entry);
    else {
      window.alert('Remove a saved search before saving another view.');
      return;
    }
    renderSavedSearches();
    patchTop({ savedSearches });
  });

  document.getElementById('btnImport').addEventListener('click', () => importFile.click());

  importFile.addEventListener('change', async () => {
    const file = importFile.files && importFile.files[0];
    importFile.value = '';
    if (!file) return;
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch (_) {
      window.alert('That file is not valid JSON.');
      return;
    }
    if (!window.confirm('Replace the current curation state with this file?')) return;
    // Drop redundant queries before upload so older exports can fit the request limit.
    if (Array.isArray(data?.savedSearches)) {
      for (const entry of data.savedSearches) {
        if (typeof entry?.q === 'string' && typeof entry.viewHash === 'string') delete entry.q;
      }
    }
    try {
      const res = await fetch('/api/state/import', {
        method: 'POST',
        headers: { 'X-Archive': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const failure = await res.json().catch(() => null);
        throw new Error(failure && failure.error ? failure.error : 'HTTP ' + res.status);
      }
      undoHiddenIds = [];
      showBulkNotice();
      await loadState();
      apply({ write: false });
    } catch (e) {
      window.alert('Import failed: ' + e.message);
    }
  });

  window.addEventListener('popstate', applyFromHash);
  window.addEventListener('hashchange', applyFromHash);

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) appendChunk();
    }, { rootMargin: '600px' });
    io.observe(sentinel);
  }
  window.addEventListener('scroll', maybeMore, { passive: true });

  readHash();
  syncControls();
  syncDupButton();
  syncHiddenButton();
  (async () => {
    await Promise.all([loadState(), loadStatus()]);
    applyPrefs();
    syncControls();
    writeHash('replace');
    renderPreviewState(previewsInfo);
    libraryReady = true;
    await refreshLibrary();
  })();
})();
