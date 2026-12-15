// Archive · public/library.js · added in M4
(function () {
  'use strict';

  const S = window.ArchiveSearch;
  const P = window.ArchivePrefs;
  const $ = (id) => document.getElementById(id);

  function focusLibraryControl(control) {
    control.focus({ preventScroll: true });
    control.scrollIntoView({ block: 'nearest' });
  }

  const grid = $('grid');
  const skeleton = $('librarySkeleton');
  const facetList = $('facetList');
  const facets = $('facets');
  const filtersBtn = $('btnFilters');
  const filterCount = $('filterCount');
  const resultInfo = $('resultInfo');
  const libraryNotice = $('libraryNotice');
  const retryLibrary = $('btnRetryLibrary');
  const curationNotice = $('curationNotice');
  const retryCuration = $('btnRetryCuration');
  const libState = $('libState');
  const qInput = $('q');
  const sortEl = $('sort');
  const pathBtn = $('btnPath');
  const folderScan = $('folderScan');
  const scanFolderBtn = $('btnScanFolder');
  const bulkBar = $('bulkBar');
  const bulkActionsBtn = $('btnBulkActions');
  const bulkControls = $('bulkControls');
  const bulkMenu = $('bulkMenu');
  const bulkNotice = $('bulkNotice');
  const bulkNoticeTint = $('bulkNoticeTint');
  const easeOut = getComputedStyle(document.documentElement).getPropertyValue('--ease-out').trim();
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const bulkMessage = $('bulkMessage');
  const bulkUndoBtn = $('btnUndoHide');
  const bulkDismissBtn = $('btnDismissBulk');
  const bulkHideBtn = bulkBar.querySelector('[data-bulk="hide"]');
  const bulkUnhideBtn = bulkBar.querySelector('[data-bulk="unhide"]');
  const bulkCount = $('bulkCount');
  const bulkTagChoice = $('bulkTagChoice');
  const bulkTags = $('bulkTags');
  const savedList = $('savedList');
  const savedFeedback = $('savedFeedback');
  const savedUndoBtn = $('btnUndoSavedView');
  const saveViewBtn = $('btnSaveSearch');
  const importBtn = $('btnImport');
  const tagDialog = $('tagDialog');
  const tagTitle = $('tagTitle');
  const tagCurrent = $('tagCurrent');
  const tagChoice = $('tagChoice');
  const tagInput = $('tagInput');
  const curationInfo = $('curationInfo');
  const curationClear = $('curationClear');
  const importFile = $('importFile');
  const viewGridBtn = $('btnViewGrid');
  const viewListBtn = $('btnViewList');
  const viewBtn = $('btnView');
  const viewMenu = $('viewMenu');
  const densityOptions = viewMenu.querySelectorAll('[data-density]');
  const blurEl = $('chkBlur');
  const previewState = $('previewState');
  const dupBtn = $('btnDuplicates');
  const dupCount = $('dupCount');
  const hiddenBtn = $('btnHidden');
  const hiddenCount = $('hiddenCount');
  const continueBtn = $('btnContinue');
  const allBtn = $('btnAll');
  const favoritesBtn = $('btnFavorites');
  const favoriteCount = $('favoriteCount');
  const shelvesBtn = $('btnShelves');
  const shelves = $('shelves');
  const shelfLabel = $('shelfLabel');
  const copiesDialog = $('copiesDialog');
  const copiesTitle = $('copiesTitle');
  const copiesList = $('copiesList');
  const copiesNote = $('copiesNote');

  const GROUPS = [
    { key: 'location', label: 'Library source', open: true, limit: 30 },
    { key: 'folder', label: 'Folder', open: true, limit: 30 },
    { key: 'source', label: 'Filename category', open: false, limit: 30 },
    { key: 'series', label: 'Series', open: false, limit: 30, sort: 'count' },
    { key: 'tag', label: 'Tags', open: false, limit: 30 },
    { key: 'ext', label: 'Extension', open: false, limit: 20 },
    { key: 'year', label: 'Year', open: false, limit: 20 },
  ];
  const VIDEO_GROUPS = GROUPS.filter(({ key }) => key !== 'location' && key !== 'folder');
  const SORTS = new Set(['path', 'location', 'newest', 'oldest', 'largest', 'smallest', 'longest', 'shortest', 'recent', 'shuffle']);
  const COLLECTIONS = new Set(['continue', 'favorite']);
  const ACTION_ICONS = { fav: 'star', seen: 'seen', hide: 'eye-off', tags: 'tag', copies: 'copies' };
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  const items = Object.create(null);
  const tagLabels = new Map();
  let locationLabels = new Map();
  let locationNames = new Map();
  let sourceStatus = [];
  const selectedIds = new Set();
  let undoHiddenIds = [];
  let bulkNoticeMotion;
  let hiddenBusy = false;
  let savedSearches = [];
  let removedSavedView = null;
  let savedViewsBusy = false;
  let curationAvailable = false;
  let importLimit = 0;
  let curationViewBlocked = false;
  let tagTarget = null;
  let videos = [];
  const videosById = new Map();
  let pathOrder = null;
  let visible = [];
  let queryMatches = [];
  let activeGroups = [];
  let parsed = { terms: [] };
  let q = '';
  let sort = 'path';
  let pathMode = false;
  let dupOnly = false;
  let hiddenOnly = false;
  let collection = '';
  let openCardActions = null;
  let seed = randomSeed();
  let selected = emptySelected();
  const expanded = Object.create(null);
  let viewport = null;
  let debounce = null;
  let libraryReady = false;
  let libraryLoading = false;
  let libraryRevision = -1;
  let sourceRevision = -1;
  let wantedLibraryRevision = 0;
  let catalogFailure = '';

  let mountState = 'idle';
  let catalogAvailable = false;
  let emptyState = 'No videos indexed yet. Use Rescan to check your source.';
  let previewsInfo = null;
  let view = 'grid';
  let density = 40;
  let blur = false;
  let hoverScrub = false;
  let scrub = null;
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
    if (video.folders.length === 1) for (const entry of paths) entry._folder = video.folders[0];
    video._ext = String(video.ext || (paths[0] && paths[0].ext) || extOf(video.name)).toLowerCase();
    video._source = String(video.source || 'Other');
    video._series = video.series == null ? '' : String(video.series);
    video._year = video.year == null ? '' : String(video.year);
  }

  function setVideos(next) {
    videos = next;
    videosById.clear();
    pathOrder = null;
    for (const video of videos) {
      prepare(video);
      videosById.set(video.id, video);
    }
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
    if (skipKey !== 'location' && skipKey !== 'folder' && !video._preferred) return false;
    for (const group of activeGroups) {
      if (group.key === skipKey) continue;
      const set = selected[group.key];
      if (group.key === 'tag') {
        if (!items[video.id]?.tags?.some((tag) => set.has(tag.toLowerCase()))) return false;
      } else if (!set.has(valueOf(video, group.key))) return false;
    }
    return true;
  }

  function sortList(list) {
    const byPath = (a, b) => collator.compare(a._preferred.rel, b._preferred.rel);
    switch (sort) {
      case 'location':
        list.sort((a, b) => collator.compare(locationNames.get(a._preferred.sourceId),
          locationNames.get(b._preferred.sourceId)) || byPath(a, b));
        break;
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

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    svg.classList.add('icon');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '/icons.svg#' + name);
    svg.append(use);
    return svg;
  }

  function actButton(act, label, active = false) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn vact' + (active ? ' on' : '');
    btn.dataset.act = act;
    btn.append(icon(act === 'hide' && label === 'Unhide' ? 'eye' : ACTION_ICONS[act]));
    btn.title = label;
    btn.setAttribute('aria-label', label);
    if (act === 'fav' || act === 'seen') btn.setAttribute('aria-pressed', String(active));
    if (act === 'tags') btn.setAttribute('aria-haspopup', 'dialog');
    btn.disabled = act !== 'copies' && (!curationAvailable || act === 'hide' && hiddenBusy);
    return btn;
  }

  function playButton(video) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vplay-button';
    btn.setAttribute('aria-label', 'Play ' + (video.name || 'video'));
    return btn;
  }

  function resetScrub() {
    if (!scrub) return;
    clearTimeout(scrub.timer);
    scrub.controller?.abort();
    scrub.thumb.classList.remove('scrubbing');
    scrub.strip?.remove();
    scrub.cue?.remove();
    scrub = null;
  }

  function scrubAllowed() {
    return hoverScrub && !document.hidden && !document.body.matches('.privacy-on, .player-open');
  }

  function showScrubFrame(run) {
    const rect = run.thumb.getBoundingClientRect();
    if (!rect.width) return;
    const frac = Math.min(0.999, Math.max(0, (run.x - rect.left) / rect.width));
    const frame = Math.floor(frac * run.frames);
    if (frame === run.frame) return;
    run.frame = frame;
    run.img.style.transform = 'translateX(' + (-100 * frame / run.frames) + '%)';
  }

  function loadScrub(run, mayGenerate) {
    const current = () => scrub === run && scrubAllowed();
    if (!current()) return;
    const img = new Image();
    img.alt = '';
    img.decoding = 'async';
    img.onload = () => {
      if (!current()) return;
      const strip = document.createElement('div');
      strip.className = 'vscrub';
      strip.append(img);
      run.img = img;
      run.strip = strip;
      // Cached strips can have a different number of 16:9 tiles.
      run.frames = Math.round(img.naturalWidth * 9 / (img.naturalHeight * 16));
      img.style.width = (run.frames * 100) + '%';
      showScrubFrame(run);
      run.thumb.append(strip);
      run.thumb.classList.add('scrubbing');
    };
    if (mayGenerate) img.onerror = () => {
      if (!current()) return;
      run.timer = setTimeout(async () => {
        if (!current()) return;
        run.timer = setTimeout(() => {
          if (!current()) return;
          const cue = document.createElement('span');
          cue.className = 'badge vscrub-pending';
          cue.setAttribute('role', 'status');
          cue.textContent = 'Preparing preview…';
          run.cue = cue;
          run.thumb.append(cue);
        }, 300);
        run.controller = new AbortController();
        try {
          const res = await fetch('/api/previews/' + run.id, {
            method: 'POST',
            signal: run.controller.signal,
            headers: { 'X-Archive': '1' },
          });
          if (res.ok) loadScrub(run, false);
        } catch (_) { /* keep the thumbnail */ } finally {
          run.controller = null;
          clearTimeout(run.timer);
          run.cue?.remove();
        }
      }, Math.max(0, 700 - (performance.now() - run.started)));
    };
    // A reused decoded image would bypass the server's recency update.
    img.src = '/preview/' + run.id + '.jpg?t=' + (performance.timeOrigin + run.started) + (mayGenerate ? '' : '-ready');
  }

  grid.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch' || e.buttons || !scrubAllowed()) return;
    const thumb = e.target.closest('.vthumb');
    if (thumb !== scrub?.thumb) {
      resetScrub();
      if (!thumb) return;
      const run = { thumb, id: thumb.closest('.vcard').dataset.id, x: e.clientX, started: performance.now() };
      scrub = run;
      run.timer = setTimeout(() => loadScrub(run, true), 150);
    } else {
      scrub.x = e.clientX;
      if (scrub.img) showScrubFrame(scrub);
    }
  });
  grid.addEventListener('pointerout', (e) => {
    if (scrub && !scrub.thumb.contains(e.relatedTarget)) resetScrub();
  });
  grid.addEventListener('pointerdown', resetScrub);
  grid.addEventListener('pointercancel', resetScrub);
  window.addEventListener('scroll', resetScrub, { capture: true, passive: true });
  window.addEventListener('blur', resetScrub);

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
      seen.setAttribute('role', 'img');
      seen.setAttribute('aria-label', 'Seen');
      seen.title = 'Seen';
      seen.append(icon('check'));
      parent.append(' ', seen);
    }
    if (item.fav) {
      const fav = document.createElement('span');
      fav.className = 'vflag fav';
      fav.setAttribute('role', 'img');
      fav.setAttribute('aria-label', 'Favorite');
      fav.title = 'Favorite';
      fav.append(icon('star'));
      parent.append(' ', fav);
    }
  }

  function folderLabel(video) {
    const entry = video._preferred;
    const folder = S.copyFolder(entry);
    return locationLabels.size > 1 || sort === 'location' || selected.location.size
      ? locationNames.get(entry.sourceId) + ' · ' + folder : folder;
  }

  function videoTitle(video) {
    let title = video.name;
    for (const entry of video.paths) title += '\n' + entry.sourceLabel + ' · ' + entry.rel;
    return title;
  }

  function renderTitle(title, video) {
    title.replaceChildren();
    for (const part of S.segments(video.name || '', S.highlightRanges(video, parsed))) {
      if (part.mark) {
        const mark = document.createElement('mark');
        mark.textContent = part.text;
        title.append(mark);
      } else {
        title.append(document.createTextNode(part.text));
      }
    }
    if (view === 'list') flags(title, curationAvailable && items[video.id] || {});
  }

  function listRow(video) {
    const item = curationAvailable && items[video.id] || {};
    const paths = Array.isArray(video.paths) ? video.paths : [];
    const el = document.createElement('article');
    el.className = 'vrow' + (selectedIds.has(video.id) ? ' selected' : '');
    el.dataset.id = video.id;
    el.title = videoTitle(video);

    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.className = 'vsel';
    pick.checked = selectedIds.has(video.id);
    pick.disabled = !curationAvailable;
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
    renderTitle(title, video);
    const sub = document.createElement('div');
    sub.className = 'vrow-sub';
    const bits = [folderLabel(video), video._source !== 'Other' ? video._source : '', video._series].filter(Boolean);
    if (item.tags && item.tags.length) bits.push(item.tags.join(', '));
    sub.textContent = bits.join(' · ');
    nameWrap.append(title, sub);

    const acts = document.createElement('div');
    acts.className = 'vrow-acts';
    acts.append(
      actButton('fav', item.fav ? 'Remove favorite' : 'Favorite', item.fav),
      actButton('seen', item.seen ? 'Mark unseen' : 'Mark seen', item.seen),
      actButton('hide', item.hidden ? 'Unhide' : 'Hide'),
      actButton('tags', 'Edit tags')
    );
    if (paths.length > 1) acts.append(actButton('copies', 'Show copies'));

    el.append(playButton(video), pick, thumb, nameWrap,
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

  function itemEl(index) {
    const video = visible[index];
    const el = view === 'list' ? listRow(video) : card(video);
    el.setAttribute('aria-posinset', index + 1);
    el.setAttribute('aria-setsize', visible.length);
    return el;
  }

  function card(video) {
    const item = curationAvailable && items[video.id] || {};
    const paths = Array.isArray(video.paths) ? video.paths : [];
    const el = document.createElement('article');
    el.className = 'vcard' + (selectedIds.has(video.id) ? ' selected' : '');
    el.dataset.id = video.id;
    el.title = videoTitle(video);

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
    addBadge(thumb, 'dur', fmtDuration(video.durationSec));
    const badges = document.createElement('div');
    badges.className = 'vbadges';
    if (video.height) addBadge(badges, 'res', video.height + 'p');
    if (paths.length > 1) addBadge(badges, 'copies', '×' + paths.length);
    if (badges.childElementCount) thumb.append(badges);
    syncProgress(thumb, video);
    const play = document.createElement('span');
    play.className = 'vplay';
    play.append(icon('play'));
    thumb.append(playButton(video), play);

    const body = document.createElement('div');
    body.className = 'vbody';

    const name = document.createElement('div');
    name.className = 'vname';
    renderTitle(name, video);

    const line1 = document.createElement('div');
    line1.className = 'vline';
    line1.textContent = folderLabel(video);
    flags(line1, item);

    const metadata = document.createElement('div');
    metadata.className = 'vline vmeta';
    metadata.textContent = [video.size == null ? '' : fmtSize(video.size), video._ext.toUpperCase()].filter(Boolean).join(' · ');
    body.append(name, line1, metadata);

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
    pick.disabled = !curationAvailable;
    pick.dataset.id = video.id;
    pick.title = 'Select';
    pick.setAttribute('aria-label', 'Select ' + (video.name || 'video'));
    acts.append(
      actButton('fav', item.fav ? 'Remove favorite' : 'Favorite', item.fav),
      actButton('seen', item.seen ? 'Mark unseen' : 'Mark seen', item.seen),
      actButton('hide', item.hidden ? 'Unhide' : 'Hide'),
      actButton('tags', 'Edit tags')
    );
    if (paths.length > 1) acts.append(actButton('copies', 'Show copies'));

    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'btn vmore';
    more.setAttribute('aria-label', 'Video actions');
    more.setAttribute('aria-expanded', 'false');
    more.append(icon('more'));
    thumb.append(pick, more, acts);
    el.append(thumb, body);
    return el;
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
    hiddenCount.hidden = favoriteCount.hidden = !curationAvailable;
    if (!curationAvailable) {
      curationClear.disabled = true;
      curationInfo.textContent = 'Favorites, tags and history are unavailable. Choose Retry loading saved data in the library.';
      return;
    }
    let count = 0;
    let fav = 0;
    let seen = 0;
    let hidden = 0;
    for (const item of Object.values(items)) {
      count++;
      if (item.fav) fav++;
      if (item.seen) seen++;
      if (item.hidden) hidden++;
    }
    curationInfo.textContent = 'Saved activity for ' + count + (count === 1 ? ' video' : ' videos') + ' · ' +
      fav + (fav === 1 ? ' favorite' : ' favorites') + ' · ' + seen + ' seen · ' + hidden + ' hidden · ' +
      savedSearches.length + (savedSearches.length === 1 ? ' saved view' : ' saved views');
    curationClear.disabled = count === 0;
    updateShelfCounts();
  }

  function refreshTags() {
    tagLabels.clear();
    for (const item of Object.values(items)) {
      for (const tag of item.tags || []) {
        const key = tag.toLowerCase();
        if (!tagLabels.has(key)) tagLabels.set(key, tag);
      }
    }
    if (tagDialog.open) renderTagCurrent();
    if (bulkMenu.matches(':popover-open')) renderTagOptions(bulkTagChoice, bulkTags);
  }

  function renderTagOptions(choice, input, applied = []) {
    const assigned = new Set(applied.map((tag) => tag.toLowerCase()));
    const previous = choice.value;
    const options = document.createDocumentFragment();
    for (const tag of [...tagLabels.values()].sort(collator.compare)) {
      if (!assigned.has(tag.toLowerCase())) options.append(new Option(tag, tag));
    }
    choice.length = 1;
    choice.append(options);
    choice.value = previous;
    if (choice.selectedIndex < 0) choice.selectedIndex = 0;
    input.hidden = !!choice.value;
  }

  function restoreCardFocus(focus) {
    const card = focus?.closest('.vcard, .vrow');
    if (!card || focus.isConnected || document.activeElement !== document.body) return;
    const next = grid.querySelector(`:scope > [data-id="${CSS.escape(card.dataset.id)}"]`);
    const selector = focus.dataset.act ? `[data-act="${CSS.escape(focus.dataset.act)}"]` :
      focus.matches('.vsel') ? '.vsel' : focus.matches('.vmore') ? '.vmore' : '.vplay-button';
    const target = next?.querySelector(selector);
    (target && !target.disabled ? target : next?.querySelector('.vplay-button') || qInput).focus({ preventScroll: true });
  }

  function refreshCards(ids) {
    const focus = document.activeElement;
    for (const el of grid.querySelectorAll('article')) {
      if (ids.has(el.dataset.id)) el.replaceWith(itemEl(Number(el.getAttribute('aria-posinset')) - 1));
    }
    restoreCardFocus(focus);
    updateBulkBar();
  }

  function canResume(video) {
    return window.ArchivePlayer.resumePosition(items[video.id]?.pos, video.durationSec) > 0;
  }

  function syncProgress(thumb, video) {
    const pos = curationAvailable ? window.ArchivePlayer.resumePosition(items[video.id]?.pos, video.durationSec) : 0;
    const existing = thumb.querySelector('progress');
    if (!pos || !video.durationSec) { existing?.remove(); return; }
    const meter = existing || document.createElement('progress');
    meter.max = video.durationSec;
    meter.value = pos;
    if (!existing) {
      meter.setAttribute('aria-label', 'Playback progress');
      thumb.append(meter);
    }
  }

  function affectsResults(patch) {
    if ('hidden' in patch || (sort === 'recent' && 'lastPlayed' in patch) ||
        (collection === 'favorite' && 'fav' in patch) || (selected.tag.size && 'tags' in patch)) return true;
    return parsed.terms.some((term) => {
      if (term.field === 'tag') return 'tags' in patch;
      if (term.field !== 'is') return false;
      return ('fav' in patch && term.values.includes('fav')) ||
        ('seen' in patch && (term.values.includes('seen') || term.values.includes('unseen')));
    });
  }

  function applyCurationPatches(patches) {
    const cards = new Set();
    let rebuild = false;
    let countChanged = false;
    let tagsChanged = false;
    for (const [id, patch] of Object.entries(patches)) {
      const video = 'pos' in patch ? videosById.get(id) : null;
      const couldResume = video && canResume(video);
      const hadItem = !!items[id];
      localPatch(id, patch);
      countChanged ||= hadItem !== !!items[id];
      rebuild ||= affectsResults(patch);
      if (video && !rebuild) {
        const thumb = grid.querySelector(`.vcard[data-id="${CSS.escape(id)}"] .vthumb`);
        if (thumb) syncProgress(thumb, video);
      }
      if (collection === 'continue' && video && couldResume !== canResume(video)) rebuild = true;
      if ('fav' in patch || 'seen' in patch || 'hidden' in patch || 'tags' in patch) cards.add(id);
      tagsChanged ||= 'tags' in patch;
    }
    if (tagsChanged) refreshTags();
    if (rebuild) apply({ write: false, keepDepth: true });
    else if (cards.size) refreshCards(cards);
    if (cards.size || countChanged) updateCurationInfo();
    if (tagsChanged && !rebuild && !facets.hidden) renderFacets('tag');
  }

  async function savePatches(patches, optimistic = true) {
    if (!curationAvailable) return false;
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
      const reloaded = await loadState();
      apply({ write: false, keepDepth: true });
      if (reloaded) curationInfo.textContent = 'Could not save your changes. Archive reloaded your last saved data.';
      return false;
    } finally {
      if (changesHidden) setHiddenBusy(false);
    }
  }

  function syncSavedViewActions() {
    saveViewBtn.disabled = !curationAvailable;
    savedUndoBtn.hidden = !curationAvailable || !removedSavedView;
    for (const btn of [saveViewBtn, savedUndoBtn, importBtn, ...savedList.querySelectorAll('.saved-del')]) {
      if (savedViewsBusy) btn.setAttribute('aria-disabled', 'true');
      else btn.removeAttribute('aria-disabled');
    }
  }

  async function saveSavedViews(next, trigger, removed = null) {
    if (!curationAvailable || savedViewsBusy) return;
    savedViewsBusy = true;
    syncSavedViewActions();
    const restoring = trigger === savedUndoBtn ? removedSavedView : null;
    try {
      const res = await fetch('/api/state', {
        method: 'PATCH',
        headers: { 'X-Archive': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ savedSearches: next }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const focused = trigger === document.activeElement;
      savedSearches = next;
      removedSavedView = removed;
      savedFeedback.textContent = removed ? 'Saved view removed.' : restoring ? 'Saved view restored.' : 'View saved.';
      renderSavedSearches();
      if (focused && removed) savedUndoBtn.focus();
      else if (focused && restoring) savedList.children[restoring.index]?.querySelector('.saved-name').focus();
    } catch (_) {
      savedFeedback.textContent = restoring ? 'Could not restore the saved view. Try Undo again.' :
        removed ? 'Could not remove the saved view. Try again.' : 'Could not save the view. Try again.';
    } finally {
      savedViewsBusy = false;
      syncSavedViewActions();
    }
  }

  function renderSavedSearches() {
    savedList.textContent = '';
    updateCurationInfo();
    if (!curationAvailable || !savedSearches.length) {
      const none = document.createElement('p');
      none.className = 'facet-none';
      none.textContent = curationAvailable ? 'No saved views.' : 'Saved views unavailable.';
      savedList.append(none);
      syncSavedViewActions();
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
      del.title = 'Remove saved view';
      del.setAttribute('aria-label', 'Remove saved view ' + entry.name);
      del.addEventListener('click', () => {
        const next = savedSearches.slice();
        next.splice(index, 1);
        saveSavedViews(next, del, { entry, index });
      });
      row.append(name, del);
      savedList.append(row);
    });
    syncSavedViewActions();
  }

  function showImportLimit(bytes) {
    const note = `Import accepts files up to ${importLimit / (1024 * 1024)} MiB. Larger exports require manual recovery.`;
    $('importLimit').textContent = bytes > importLimit ? 'Your saved activity exceeds the import limit. ' + note : note;
    $('quitImportLimit').textContent = note;
  }

  async function loadState() {
    let failure = '';
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) {
        failure = (await res.json().catch(() => null))?.error || '';
        throw new Error('HTTP ' + res.status);
      }
      importLimit = Number(res.headers.get('X-Archive-Import-Limit'));
      showImportLimit(Number(res.headers.get('Content-Length')));
      const data = await res.json();
      if (!data?.items || Array.isArray(data.items) || typeof data.items !== 'object' ||
          !Array.isArray(data.savedSearches)) throw new Error('Invalid curation response');
      for (const id of Object.keys(items)) delete items[id];
      Object.assign(items, data.items);
      savedSearches = data.savedSearches;
      curationAvailable = true;
    } catch (_) {
      curationAvailable = false;
    }
    curationNotice.textContent = curationAvailable ? '' :
      (failure || 'Could not load your favorites, tags and history.') + ' Hidden videos may appear. Playback progress will not be saved.';
    retryCuration.hidden = curationAvailable;
    window.ArchivePlayer.setState(curationAvailable ? items : null);
    renderSavedSearches();
    if (curationAvailable) refreshTags();
    else if (tagDialog.open) tagDialog.close();
    setHiddenBusy(hiddenBusy);
    updateBulkBar();
    return curationAvailable;
  }

  function renderTagCurrent() {
    tagCurrent.textContent = '';
    const tags = (tagTarget && items[tagTarget] && items[tagTarget].tags) || [];
    renderTagOptions(tagChoice, tagInput, tags);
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
      chip.setAttribute('aria-label', 'Remove tag ' + tag);
      tagCurrent.append(chip);
    }
  }

  function openTagDialog(id) {
    tagTarget = id;
    const video = videosById.get(id);
    tagTitle.textContent = video ? video.name : 'Tags';
    tagChoice.selectedIndex = 0;
    tagInput.value = '';
    renderTagCurrent();
    if (typeof tagDialog.showModal === 'function') {
      if (!tagDialog.open) tagDialog.showModal();
    } else {
      tagDialog.setAttribute('open', '');
    }
    (tagChoice.options.length > 1 ? tagChoice : tagInput).focus();
  }

  function addTag() {
    if (!tagTarget) return;
    const tag = tagChoice.value || tagInput.value.trim();
    if (!tag) return;
    const tags = items[tagTarget]?.tags || [];
    tagChoice.selectedIndex = 0;
    tagInput.value = '';
    tagInput.hidden = false;
    if (!tags.some((t) => t.toLowerCase() === tag.toLowerCase())) {
      savePatches({ [tagTarget]: { tags: tags.concat(tag) } });
    }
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

  async function copyAction(path, feedback = copiesNote) {
    feedback.textContent = '';
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'X-Archive': '1' } });
      if (res.ok) {
        feedback.textContent = path.indexOf('/vlc/') >= 0 ? 'Opened in VLC.' : 'Opening Explorer…';
        return;
      }
      const data = await res.json().catch(() => null);
      feedback.textContent = (data && data.error) || 'Request failed (' + res.status + ').';
    } catch (_) {
      feedback.textContent = 'Request failed.';
    }
  }

  function playFromLibrary(id) {
    if (P.get().player === 'vlc') {
      const copy = videosById.get(id).preferredCopy;
      return copyAction('/api/vlc/' + id + (copy ? '?copy=' + encodeURIComponent(copy) : ''), resultInfo);
    }
    return window.ArchivePlayer.open(id, visible);
  }

  function openCopiesDialog(id) {
    const video = videosById.get(id);
    if (!video) return;
    const paths = Array.isArray(video.paths) ? video.paths : [];
    copiesDialog.dataset.id = id;
    copiesTitle.textContent = (video.name || 'Copies') + ' · ' + paths.length + ' copies';
    copiesList.textContent = '';
    copiesNote.textContent = '';

    paths.forEach((entry, index) => {
      const row = document.createElement('div');
      row.className = 'copy-row';
      const pathEl = document.createElement('div');
      pathEl.className = 'copy-path';
      pathEl.textContent = (index + 1) + '. ' + (entry.sourceLabel ? entry.sourceLabel + ' · ' : '') + entry.rel;
      const meta = document.createElement('div');
      meta.className = 'copy-meta';
      meta.textContent = fmtSize(video.size) + ' · File ' + fmtDate(entry.mtimeMs);
      const actions = document.createElement('div');
      actions.className = 'copy-actions';

      const copyQuery = '?copy=' + encodeURIComponent(entry.copy);
      const play = copyButton('Play in Archive', 'Play this copy in Archive');
      play.addEventListener('click', () => {
        if (!visible.some((v) => v.id === video.id)) {
          copiesNote.textContent = 'This video is no longer in these results. Close Copies and try again.';
          return;
        }
        if (typeof copiesDialog.close === 'function') copiesDialog.close();
        else copiesDialog.removeAttribute('open');
        if (window.ArchivePlayer) window.ArchivePlayer.open(video.id, visible, { copy: entry.copy });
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
    if (n === 0 && bulkMenu.matches(':popover-open')) bulkMenu.hidePopover();
    bulkControls.hidden = n === 0;
    bulkBar.hidden = bulkControls.hidden && bulkNotice.hidden;
    bulkActionsBtn.disabled = !curationAvailable;
    const label = n + ' selected';
    if (bulkCount.textContent !== label) bulkCount.textContent = label;
  }

  function clearSelection() {
    selectedIds.clear();
    for (const cb of grid.querySelectorAll('.vsel')) cb.checked = false;
    for (const el of grid.querySelectorAll('.vcard.selected, .vrow.selected')) el.classList.remove('selected');
    updateBulkBar();
  }

  function setHiddenBusy(busy) {
    hiddenBusy = busy;
    bulkDismissBtn.disabled = busy;
    bulkHideBtn.disabled = bulkUnhideBtn.disabled = bulkUndoBtn.disabled = busy || !curationAvailable;
    for (const btn of grid.querySelectorAll('button[data-act="hide"]')) btn.disabled = bulkHideBtn.disabled;
  }

  function showBulkNotice(message = '') {
    bulkNoticeMotion?.cancel();
    delete bulkNotice.dataset.hideConfirmed;
    const count = undoHiddenIds.length;
    bulkMessage.textContent = message || (count ? count + (count === 1 ? ' video hidden.' : ' videos hidden.') : '');
    bulkNotice.hidden = !bulkMessage.textContent;
    bulkUndoBtn.hidden = !count;
    updateBulkBar();
  }

  async function changeBulkHidden(ids, hidden, trigger, clear = false) {
    if (!curationAvailable) return;
    if (hiddenBusy || !ids.length) return;
    const focused = document.activeElement === trigger;
    showBulkNotice(hidden ? 'Hiding videos…' : 'Restoring videos…');
    const saved = await savePatches(Object.fromEntries(ids.map((id) => [id, { hidden }])), false);
    if (saved && hidden) {
      if (clear) clearSelection();
      else for (const id of ids) selectedIds.delete(id);
    }
    if (saved) undoHiddenIds = hidden ? ids : [];
    showBulkNotice(saved
      ? (hidden ? '' : 'Restored ' + ids.length + (ids.length === 1 ? ' video.' : ' videos.'))
      : (hidden ? 'Could not hide videos.' : 'Could not restore videos.'));
    if (saved && hidden) {
      bulkNotice.dataset.hideConfirmed = '';
      bulkNoticeMotion = bulkNoticeTint.animate(
        [{ opacity: reducedMotion.matches ? .75 : 0 }, { opacity: 1 }],
        { duration: 160, easing: easeOut },
      );
    }
    const active = document.activeElement;
    if (focused && (active === document.body || active === trigger || active === qInput || active === bulkActionsBtn)) {
      (bulkUndoBtn.hidden ? bulkDismissBtn : bulkUndoBtn).focus({ preventScroll: true });
    }
  }

  function mountRows(row) {
    const v = viewport;
    const first = Math.max(0, Math.min(row - v.buffer, v.rows - v.capacity));
    const start = first * v.columns;
    const last = Math.min(first + v.capacity, row + v.capacity - v.buffer);
    const end = Math.min(visible.length, last * v.columns);
    if (start === v.start && end === v.end) return;

    // Leave overlapping nodes in place, including their focus and decoded images.
    const focus = document.activeElement;
    const keyboard = grid.contains(focus) && focus.matches(':focus-visible');
    const firstItem = () => v.head ? v.head.nextElementSibling : grid.firstElementChild;
    while (v.start < v.end && v.start < start) {
      firstItem().remove();
      v.start++;
    }
    while (v.end > v.start && v.end > end) {
      grid.lastElementChild.remove();
      v.end--;
    }
    if (v.start === v.end) v.start = v.end = start;
    const frag = document.createDocumentFragment();
    for (let i = start; i < v.start; i++) frag.append(itemEl(i));
    if (frag.childElementCount) grid.insertBefore(frag, firstItem());
    for (let i = v.end; i < end; i++) frag.append(itemEl(i));
    grid.append(frag);
    v.start = start;
    v.end = end;
    if (v.head) v.head.style.marginBottom = first * v.pitch + 'px';
    else grid.style.paddingTop = first * v.pitch + 'px';
    grid.style.paddingBottom = Math.max(0, v.rows - last) * v.pitch + 'px';
    if (openCardActions && !openCardActions.isConnected) closeCardActions();
    if (keyboard && !focus.isConnected) rowElement(row)?.querySelector('.vplay-button').focus({ preventScroll: true });
  }

  function rowElement(row) {
    const v = viewport;
    return grid.children[row * v.columns - v.start + (v.head ? 1 : 0)];
  }

  function updateWindow() {
    const v = viewport;
    if (!v || !grid.clientWidth) return;
    if (v.width !== grid.clientWidth || v.height !== innerHeight) {
      renderGrid(true);
      return;
    }
    const edge = (innerWidth > 900 ? (bulkBar.hidden ? libraryBar : bulkBar) : topBar).getBoundingClientRect().bottom;
    const start = v.start / v.columns;
    const first = rowElement(start).getBoundingClientRect();
    const origin = first.top - start * v.pitch;
    let row = start;
    let y = first.top;
    // Only skipped rows are estimates. Titles and tags can make any mounted row taller.
    if (y <= edge && grid.lastElementChild.getBoundingClientRect().bottom > edge) {
      while ((row + 1) * v.columns < v.end) {
        const next = rowElement(row + 1).getBoundingClientRect().top;
        if (next > edge) break;
        row++;
        y = next;
      }
    } else {
      row = Math.max(0, Math.min(v.rows - 1, Math.floor((edge - origin) / v.pitch)));
      y = origin + row * v.pitch;
    }
    const bottom = scrollY + innerHeight >= document.documentElement.scrollHeight - 1;
    mountRows(bottom ? v.rows - 1 : row);
    if (start !== v.start / v.columns) {
      if (bottom) window.scrollTo(0, document.documentElement.scrollHeight);
      else {
        const shift = rowElement(row).getBoundingClientRect().top - y;
        if (Math.abs(shift) >= 0.5) window.scrollBy(0, shift);
      }
    }
    v.anchor = row * v.columns;
    v.y = y;
  }

  window.addEventListener('archive:restore-video', ({ detail: id }) => {
    if (!viewport) return;
    let target = grid.querySelector(`article[data-id="${CSS.escape(id)}"]`);
    if (!target) {
      const index = visible.findIndex((video) => video.id === id);
      if (index < 0) return;
      mountRows(Math.floor(index / viewport.columns));
      target = grid.querySelector(`article[data-id="${CSS.escape(id)}"]`);
    }
    const rect = target.getBoundingClientRect();
    if (rect.bottom <= libraryBar.getBoundingClientRect().bottom || rect.top >= innerHeight) {
      target.scrollIntoView({ block: 'center' });
    }
  });

  function sourceAvailable() {
    if (catalogAvailable) return true;
    return mountState === 'mounted' || mountState === 'external' || mountState === 'local';
  }

  function renderAvailability() {
    const connecting = mountState === 'idle' || mountState === 'starting';
    const available = sourceAvailable();
    const message = mountState === 'unconfigured' ? 'Add a library source in Settings to get started.'
      : connecting && !available ? 'Connecting to the library sources…'
      : !available ? 'Library source unavailable. Open Status for details.'
        : libraryRevision < 0 ? 'Loading library…' : '';
    skeleton.hidden = available ? libraryRevision >= 0 || !!catalogFailure : !connecting;
    grid.hidden = !!message;
    if (message) {
      if (resultInfo.textContent !== message) resultInfo.textContent = message;
      resultInfo.removeAttribute('title');
    }
  }

  // A longer query often changes only the highlights in the mounted window.
  function refreshTitles(list) {
    if (!viewport || viewport.start || scrollY || visible.length !== list.length) return false;
    for (let i = 0; i < viewport.end; i++) if (visible[i] !== list[i]) return false;
    const titles = grid.querySelectorAll('.vname, .vrow-title');
    for (let i = 0; i < titles.length; i++) renderTitle(titles[i], list[i]);
    return true;
  }

  function renderGrid(keepDepth) {
    const focused = document.activeElement;
    const previous = keepDepth && viewport;
    const atTop = !scrollY;
    viewport = null;
    closeCardActions();
    resetScrub();
    grid.replaceChildren();
    grid.style.paddingTop = grid.style.paddingBottom = '';
    grid.className = view === 'list' ? 'grid list' : 'grid';
    applyDensity();
    if (grid.hidden) return;
    const head = view === 'list' && !curationViewBlocked ? listHead() : null;
    if (head) grid.append(head);
    if (curationViewBlocked || !visible.length) {
      grid.append(emptyResults());
      restoreCardFocus(focused);
      return;
    }

    const width = grid.clientWidth;
    if (!width) return;
    const style = getComputedStyle(grid);
    const columns = head ? 1 : style.gridTemplateColumns.split(' ').length;
    const rows = Math.ceil(visible.length / columns);
    const row = previous ? Math.min(rows - 1, Math.floor(previous.anchor / columns)) : 0;
    const start = row * columns;
    const sample = itemEl(start);
    grid.append(sample);
    const rect = sample.getBoundingClientRect();
    const pitch = head ? rect.height : sample.querySelector('.vthumb').getBoundingClientRect().height +
      parseFloat(style.rowGap) + 75;
    const buffer = head ? 6 : 2;
    viewport = {
      columns, rows, pitch, buffer, head, width, height: innerHeight,
      capacity: Math.ceil(innerHeight / pitch) + 2 * buffer + 1,
      start, end: start + 1, anchor: start, y: rect.top,
    };
    mountRows(row);
    if (!atTop && previous) window.scrollBy(0, sample.getBoundingClientRect().top - previous.y);
    else if (!atTop) window.scrollTo(0, 0);
    restoreCardFocus(focused);
    if (!atTop) updateWindow();
  }

  function displayValue(group, value) {
    if (group.key === 'location') return locationNames.get(value) || 'Loading source…';
    if (group.key === 'tag') return tagLabels.get(value) || value;
    return group.key === 'ext' ? value.toUpperCase() : value;
  }

  function emptyResults() {
    const empty = document.createElement('p');
    empty.className = 'empty';
    if (curationViewBlocked || !videos.length) {
      empty.textContent = curationViewBlocked ? 'Choose Retry loading saved data to see this view.' : emptyState;
      return empty;
    }

    const scope = collection === 'favorite' ? 'Favorites' : collection === 'continue' ? 'Continue watching'
      : hiddenOnly ? 'Hidden' : dupOnly ? 'Duplicates' : '';
    const query = q.trim();
    const filters = [];
    for (const group of GROUPS) {
      const values = selected[group.key];
      if (values.size === 1) filters.push(group.label + ': ' + displayValue(group, values.values().next().value));
      else if (values.size > 1) filters.push(group.label + ' (' + values.size + ')');
    }
    if (query || filters.length) empty.textContent = scope ? 'No matching videos in ' + scope + '.' : 'No matching videos.';
    else empty.textContent = scope === 'Continue watching' ? 'No videos to continue.'
      : scope ? 'No ' + (scope === 'Favorites' ? 'favorites' : scope === 'Hidden' ? 'hidden videos' : 'duplicates') + '.' :
        'No videos in this view.';
    if (!query && !filters.length && !scope) return empty;

    const panel = document.createElement('div');
    empty.className = '';
    panel.className = 'empty';
    panel.append(empty);
    if (query || filters.length) {
      const details = document.createElement('p');
      details.textContent = [query && 'Search: “' + query + '”', filters.length && 'Filters: ' + filters.join(' · ')].filter(Boolean).join(' — ');
      panel.append(details);
    }
    const actions = document.createElement('div');
    actions.className = 'empty-actions';
    const resets = [];
    if (query) resets.push(['Clear search', clearSearch]);
    if (filters.length) resets.push(['Clear filters', clearFilters]);
    if (!resets.length) resets.push(['All videos', openAllVideos]);
    for (const [label, action] of resets) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-small';
      button.textContent = label;
      button.addEventListener('click', action);
      actions.append(button);
    }
    panel.append(actions);
    return panel;
  }

  function syncFilterCount() {
    let count = 0;
    for (const group of GROUPS) count += selected[group.key].size;
    $('btnClearFilters').disabled = count === 0;
    filtersBtn.classList.toggle('active', !facets.hidden || count > 0);
    filterCount.hidden = count === 0;
    if (count) {
      filterCount.textContent = '· ' + count;
      filtersBtn.setAttribute('aria-label', 'Filters: ' + count + ' active');
    } else {
      filtersBtn.removeAttribute('aria-label');
    }
  }

  function syncFolderScan() {
    const folder = selected.folder.values().next().value;
    folderScan.hidden = selected.folder.size !== 1 || folder === '(root)' || libraryRevision < 0;
    if (folderScan.hidden) return;
    const choices = selected.location.size ? selected.location : locationLabels;
    const id = choices.size === 1 ? choices.keys().next().value : null;
    const source = sourceStatus.find((entry) => entry.id === id);
    const supported = source && (source.state === 'local' || (source.state === 'mounted' && source.managed));
    scanFolderBtn.hidden = !supported || !!source.review;
    const hint = !id ? 'Select one library source to scan this folder.'
      : source?.review ? 'Review missing videos before scanning this folder.'
      : !supported ? 'Folder scans require an online local folder or an Archive-managed mount.'
      : `${locationNames.get(id)} · ${folder} and subfolders. Use Rescan for moves and deletions.`;
    if ($('folderScanHint').textContent !== hint) $('folderScanHint').textContent = hint;
    if (!scanFolderBtn.hidden) {
      scanFolderBtn.dataset.sourceId = id;
      scanFolderBtn.dataset.folder = folder;
    }
  }

  const facetResults = $('facetResults');
  function renderFacets(onlyKey) {
    const matches = mountState === 'unconfigured' ? 'No library sources'
      : curationViewBlocked || catalogFailure && libraryRevision < 0 ? 'Results unavailable'
      : libraryRevision < 0 || grid.hidden ? 'Loading results…'
        : visible.length.toLocaleString() + (visible.length === 1 ? ' match' : ' matches');
    if (facetResults.textContent !== matches) facetResults.textContent = matches;
    syncFilterCount();
    if (facets.hidden) return;
    syncFolderScan();
    const sidebarTop = facets.scrollTop;
    const focus = document.activeElement;
    let nextFocus;
    for (const [i, group] of GROUPS.entries()) {
      if (onlyKey && group.key !== onlyKey) continue;
      let details = facetList.children[i];
      if (!details) {
        details = document.createElement('details');
        details.className = 'facet';
        details.open = group.open;
        const body = document.createElement('div');
        body.className = 'facet-body';
        details.append(document.createElement('summary'), body);
        details.addEventListener('toggle', () => {
          if (details.open && !body.childElementCount) renderFacets(group.key);
        });
        facetList.append(details);
      }
      const summary = details.firstElementChild;
      const selectedCount = selected[group.key].size;
      const label = group.label + (selectedCount ? ' · ' + selectedCount : '');
      if (summary.textContent !== label) summary.textContent = label;
      const body = details.lastElementChild;
      if (!details.open) {
        body.replaceChildren();
        continue;
      }
      const restoreFocus = body.contains(focus);
      if (restoreFocus) nextFocus = summary;
      const scrollTop = body.scrollTop;
      const rows = document.createDocumentFragment();
      const unavailable = curationViewBlocked || !curationAvailable && group.key === 'tag';
      const counts = new Map();
      for (const video of unavailable ? [] : queryMatches) {
        if (!passesFacets(video, group.key)) continue;
        if (group.key === 'location' || group.key === 'folder') {
          S.countPaths(counts, video._matchingPaths, selected, group.key);
          continue;
        }
        if (group.key === 'tag') {
          for (const tag of items[video.id]?.tags || []) {
            const value = tag.toLowerCase();
            counts.set(value, (counts.get(value) || 0) + 1);
          }
          continue;
        }
        const value = valueOf(video, group.key);
        if (!value) continue;
        counts.set(value, (counts.get(value) || 0) + 1);
      }
      const choices = group.key === 'location' && libraryRevision >= 0 ? locationLabels.keys() : selected[group.key];
      for (const value of unavailable ? [] : choices) {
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

      if (!values.length) {
        const none = document.createElement('p');
        none.className = 'facet-none';
        none.textContent = unavailable ? 'Waiting for your saved data.' : group.key === 'tag' ? 'No tags' : 'No values';
        rows.append(none);
      } else {
        const limit = expanded[group.key] ? values.length : (group.limit || 30);
        const most = values.reduce((max, entry) => Math.max(max, entry[1]), 1);
        for (const [value, count] of values.slice(0, limit)) {
          const row = document.createElement('label');
          row.className = 'facet-row' + (count ? '' : ' zero');
          row.style.setProperty('--share', (count / most * 100) + '%');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = selected[group.key].has(value);
          cb.dataset.group = group.key;
          cb.dataset.value = value;
          if (restoreFocus && value === focus.dataset.value) nextFocus = cb;
          const name = document.createElement('span');
          name.className = 'facet-name';
          name.textContent = displayValue(group, value);
          row.title = group.key === 'location' ? locationLabels.get(value) || name.textContent : name.textContent;
          const num = document.createElement('span');
          num.className = 'facet-count';
          num.textContent = String(count);
          row.append(cb, name, num);
          rows.append(row);
        }
        if (values.length > limit) {
          const more = document.createElement('button');
          more.type = 'button';
          more.className = 'btn btn-small facet-more';
          more.textContent = 'Show all ' + values.length;
          more.addEventListener('click', () => {
            expanded[group.key] = true;
            renderFacets(group.key);
          });
          rows.append(more);
        }
      }

      body.replaceChildren(rows);
      if (scrollTop) body.scrollTop = scrollTop;
    }
    if (sidebarTop) facets.scrollTop = sidebarTop;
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
    const total = videos.length.toLocaleString();
    const text = visible.length === videos.length ? total + ' videos' : visible.length.toLocaleString() + ' of ' + total + ' videos';
    if (resultInfo.textContent !== text) resultInfo.textContent = text;
    resultInfo.title = ms.toFixed(1) + ' ms';
  }

  function applyDensity() {
    grid.dataset.density = density;
    skeleton.dataset.density = density;
  }

  function syncCollections() {
    const shelf = dupOnly || hiddenOnly || collection === 'favorite';
    allBtn.setAttribute('aria-pressed', String(!shelf && !collection));
    continueBtn.setAttribute('aria-pressed', String(collection === 'continue'));
    dupBtn.setAttribute('aria-pressed', String(dupOnly));
    hiddenBtn.setAttribute('aria-pressed', String(hiddenOnly));
    favoritesBtn.setAttribute('aria-pressed', String(collection === 'favorite'));
    shelvesBtn.classList.toggle('active', shelf);
    shelfLabel.textContent = hiddenOnly ? 'Hidden' : dupOnly ? 'Duplicates' :
      collection === 'favorite' ? 'Favorites' : 'Shelves';
    shelvesBtn.setAttribute('aria-label', shelf ? 'Shelves: ' + shelfLabel.textContent : 'Shelves');
  }

  function browseCollection(next) {
    if (next === 'continue') sort = 'recent';
    collection = COLLECTIONS.has(next) ? next : '';
    hiddenOnly = next === 'hidden';
    dupOnly = next === 'duplicates';
    sortEl.value = sort;
    if (shelves.matches(':popover-open')) shelves.hidePopover();
    apply({ push: true });
  }

  function updateShelfCounts() {
    if (!curationAvailable) return;
    let favorites = 0;
    let hidden = 0;
    for (const video of videos) {
      const item = items[video.id];
      if (item?.hidden) hidden++;
      else if (item?.fav) favorites++;
    }
    favoriteCount.textContent = String(favorites);
    hiddenCount.textContent = String(hidden);
  }

  function updateDupCount() {
    let n = 0;
    for (const video of videos) {
      if (Array.isArray(video.paths) && video.paths.length > 1) n++;
    }
    dupCount.textContent = String(n);
  }

  function syncViewControls() {
    skeleton.classList.toggle('list', view === 'list');
    viewGridBtn.classList.toggle('active', view === 'grid');
    viewGridBtn.setAttribute('aria-pressed', view === 'grid' ? 'true' : 'false');
    viewListBtn.classList.toggle('active', view === 'list');
    viewListBtn.setAttribute('aria-pressed', view === 'list' ? 'true' : 'false');
    viewBtn.disabled = view === 'list';
    for (const option of densityOptions) {
      option.setAttribute('aria-pressed', String(Number(option.dataset.density) === density));
    }
    blurEl.setAttribute('aria-pressed', String(blur));
    blurEl.classList.toggle('active', blur);
    document.body.classList.toggle('blur-thumbs', blur);
    applyDensity();
  }

  function applyPrefs() {
    const prefs = P.get();
    if (!viewFromHash) view = prefs.view === 'list' ? 'list' : 'grid';
    const d = Number(prefs.density ?? 40);
    density = d < 30 ? 20 : d > 52 ? 65 : 40;
    blur = prefs.blur === true;
    if (hoverScrub && prefs.hoverScrub !== true) resetScrub();
    hoverScrub = prefs.hoverScrub === true;
    syncViewControls();
  }

  async function loadStatus() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) return;
      const s = await res.json();
      P.apply(s.prefs);
      if (s.previews) previewsInfo = s.previews;
    } catch (_) { /* defaults are enough */ }
  }

  function renderPreviewState(p) {
    if (!previewState) return;
    if (p?.enabled && p.state === 'running') previewState.textContent = 'Preparing preview…';
    else if (p?.enabled && p.state === 'error') previewState.textContent = 'Could not load the preview. Try again in a minute.';
    else previewState.textContent = '';
    if (p?.enabled && p.detail) previewState.title = p.detail;
    else previewState.removeAttribute('title');
  }

  async function savePrefs(patch) {
    try {
      await P.save(patch);
      return true;
    } catch (e) {
      resultInfo.textContent = e.message;
      return false;
    }
  }

  function viewParams() {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (sort !== 'path') params.set('sort', sort);
    if (pathMode) params.set('path', '1');
    if (dupOnly) params.set('dup', '1');
    if (hiddenOnly) params.set('hidden', '1');
    if (collection) params.set('shelf', collection);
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
    const shelf = params.get('shelf');
    collection = sort === 'continue' ? 'continue' : COLLECTIONS.has(shelf) ? shelf : '';
    if (sort === 'continue') sort = 'recent';
    if (!SORTS.has(sort)) sort = 'path';
    pathMode = params.get('path') === '1';
    dupOnly = params.get('dup') === '1';
    hiddenOnly = params.get('hidden') === '1';
    const hashView = params.get('view');
    viewFromHash = hashView === 'grid' || hashView === 'list';
    view = viewFromHash ? hashView : (P.get().view === 'list' ? 'list' : 'grid');
    const parsedSeed = parseInt(params.get('seed'), 10);
    seed = Number.isInteger(parsedSeed) && parsedSeed >= 0 ? parsedSeed : randomSeed();
    selected = emptySelected();
    for (const group of GROUPS) {
      for (const value of params.getAll(group.key)) {
        if (group.key === 'location' && !/^[0-9a-f]+$/.test(value)) continue;
        if (value) selected[group.key].add(group.key === 'tag' ? value.toLowerCase() : value);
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
    const locationsChanged = libraryRevision >= 0 && (selected.location.size || options.removedSource) &&
      S.pruneLocations(selected, locationLabels, videos, options.removedSource);
    const titlesOnly = options.typing && !pathMode && !parsed.terms.some((term) => term.field === 'folder');
    parsed = S.parse(q);
    curationViewBlocked = !curationAvailable && (Boolean(collection) || hiddenOnly || sort === 'recent' || selected.tag.size > 0 ||
      parsed.terms.some((term) => term.field === 'tag' ||
        term.field === 'is' && term.values.some((value) => /^(fav|seen|unseen|hidden)$/.test(value))));
    syncCollections();
    renderAvailability();
    const search = { pathMode, items, showHidden: hiddenOnly };
    activeGroups = VIDEO_GROUPS.filter(({ key }) => selected[key].size);
    const filterCopy = S.copyFilter(parsed, pathMode);
    // A source, folder or positive path term can change the copy that sets the sort key.
    const primary = sort === 'path' && !filterCopy && !selected.location.size && !selected.folder.size;
    if (primary && !pathOrder) {
      pathOrder = videos.slice().sort((a, b) => collator.compare(a.paths[0].rel, b.paths[0].rel));
    }
    const candidates = primary ? pathOrder : videos;
    queryMatches = grid.hidden || curationViewBlocked ? [] : candidates.filter((video) =>
      (collection !== 'continue' || canResume(video)) &&
      (collection !== 'favorite' || items[video.id]?.fav) &&
      (!hiddenOnly || items[video.id]?.hidden) &&
      (!dupOnly || (Array.isArray(video.paths) && video.paths.length > 1)) &&
      S.matches(video, parsed, search));
    const list = queryMatches.filter((video) => {
      const paths = video.paths;
      video._matchingPaths = filterCopy && paths.length > 1 ? paths.filter(filterCopy) : paths;
      const entry = S.preferredPath(video._matchingPaths, selected);
      video._preferred = entry;
      if (!passesFacets(video, null)) return false;
      video._mtime = Number(entry.mtimeMs) || 0;
      video.preferredCopy = paths.length > 1 && (selected.location.size || selected.folder.size || filterCopy) ? entry.copy : '';
      return true;
    });
    if (!primary) sortList(list);
    const reused = titlesOnly && !filterCopy && refreshTitles(list);
    visible = list;
    if (!reused) renderGrid(options.keepDepth);
    renderFacets();
    if (!grid.hidden) {
      if (curationViewBlocked) {
        resultInfo.textContent = 'Results unavailable';
        resultInfo.removeAttribute('title');
      } else updateInfo(performance.now() - started);
    }
    renderCatalogNotice();
    if (options.write !== false || locationsChanged) writeHash(options.push ? 'push' : 'replace');
  }

  function restoreView(params, options) {
    readHash(params);
    clearTimeout(debounce);
    syncControls();
    syncViewControls();
    apply(options);
  }

  function applyFromHash() {
    restoreView(undefined, { write: false });
  }

  function renderCatalogNotice() {
    const initialFailure = Boolean(catalogFailure && libraryRevision < 0);
    const notice = !catalogFailure ? '' : catalogFailure === 'auth' ? 'Open Archive with Archive.exe to sign in again.'
      : initialFailure ? 'Could not load the library.' : 'Could not refresh the library. Showing last loaded results.';
    const focused = document.activeElement === retryLibrary;
    if (libraryNotice.textContent !== notice) libraryNotice.textContent = notice;
    retryLibrary.hidden = !catalogFailure || catalogFailure === 'auth';
    grid.toggleAttribute('data-load-failed', initialFailure);
    if (initialFailure) {
      if (resultInfo.textContent !== 'Library unavailable') resultInfo.textContent = 'Library unavailable';
      resultInfo.removeAttribute('title');
    }
    if (focused && retryLibrary.hidden) focusLibraryControl($('libraryTitle'));
  }

  async function loadLibrary() {
    let data;
    try {
      const res = await fetch('/api/library', { cache: 'no-store' });
      if (!res.ok) {
        catalogFailure = res.status === 401 ? 'auth' : 'load';
      } else {
        const next = await res.json();
        if (!Number.isInteger(next?.revision) || !Array.isArray(next.videos) || !Array.isArray(next.locations)) {
          throw new Error('Invalid library response');
        }
        data = next;
      }
    } catch (_) {
      catalogFailure = 'load';
    }
    if (!data) {
      renderCatalogNotice();
      if (libraryRevision < 0) renderFacets();
      return;
    }
    // A settings change can arrive while a request for the previous catalog is in flight.
    if (data.revision < wantedLibraryRevision) return;
    catalogFailure = '';

    libraryRevision = data.revision;
    const nextLabels = new Map(data.locations.map(({ id, label }) => [id, label]));
    const removedSource = [...locationLabels.keys()].some((id) => !nextLabels.has(id));
    locationLabels = nextLabels;
    locationNames = S.locationNames(nextLabels);
    setVideos(data.videos);
    if (selectedIds.size) {
      for (const id of selectedIds) if (!videosById.has(id)) selectedIds.delete(id);
      updateBulkBar();
    }
    if (tagDialog.open && !videosById.get(tagTarget)) tagDialog.close();
    if (copiesDialog.open) {
      const id = copiesDialog.dataset.id;
      if (videosById.get(id)?.paths.length > 1) openCopiesDialog(id);
      else copiesDialog.close();
    }
    updateDupCount();
    updateShelfCounts();
    const scanned = data.scannedAt ? new Date(data.scannedAt).toLocaleString() : 'never';
    libState.textContent = data.scan?.state === 'scanning'
      ? 'Preparing video details and thumbnails…' : 'Library scanned ' + scanned;
    apply({ write: false, keepDepth: true, removedSource });
  }

  async function refreshLibrary() {
    if (!libraryReady || libraryLoading || libraryRevision >= wantedLibraryRevision) return;
    libraryLoading = true;
    retryLibrary.setAttribute('aria-disabled', 'true');
    try {
      let requested;
      do {
        requested = wantedLibraryRevision;
        await loadLibrary();
      } while (wantedLibraryRevision > requested && wantedLibraryRevision > libraryRevision);
    } finally {
      libraryLoading = false;
      retryLibrary.removeAttribute('aria-disabled');
    }
  }

  retryLibrary.addEventListener('click', () => {
    if (libraryLoading) return;
    libraryNotice.textContent = 'Retrying the library…';
    refreshLibrary();
  });

  retryCuration.addEventListener('click', async () => {
    if (retryCuration.hasAttribute('aria-disabled')) return;
    const focused = document.activeElement === retryCuration;
    retryCuration.setAttribute('aria-disabled', 'true');
    curationNotice.textContent = 'Loading your saved data…';
    const loaded = await loadState();
    apply({ write: false, keepDepth: true });
    retryCuration.removeAttribute('aria-disabled');
    if (loaded && focused && (document.activeElement === retryCuration || document.activeElement === document.body)) {
      $('libraryTitle').focus({ preventScroll: true });
    }
  });

  qInput.addEventListener('input', () => {
    q = qInput.value;
    clearTimeout(debounce);
    debounce = setTimeout(() => apply({ typing: true }), 12);
  });

  function clearSearch() {
    q = qInput.value = '';
    clearTimeout(debounce);
    apply({ push: true });
    qInput.focus();
  }

  qInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') clearSearch(); });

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

  viewGridBtn.addEventListener('click', async () => {
    if (view === 'grid' || !(await savePrefs({ view: 'grid' }))) return;
    view = 'grid';
    syncViewControls();
    apply({ push: true, keepDepth: true });
  });

  viewListBtn.addEventListener('click', async () => {
    if (view === 'list' || !(await savePrefs({ view: 'list' }))) return;
    view = 'list';
    syncViewControls();
    apply({ push: true, keepDepth: true });
  });

  function animatePointerOpen(trigger, menu) {
    let opening;
    menu.addEventListener('beforetoggle', (event) => {
      if (event.newState === 'closed') {
        opening?.cancel();
        opening = null;
      }
    });
    trigger.addEventListener('click', (event) => {
      if (!event.detail || event.defaultPrevented || menu.matches(':popover-open')) return;
      event.preventDefault();
      menu.showPopover({ source: trigger });

      let frames = [{ opacity: .9 }, { opacity: 1 }];
      if (!reducedMotion.matches && CSS.supports('position-area', 'bottom span-right')) {
        const anchor = trigger.getBoundingClientRect();
        const panel = menu.getBoundingClientRect();
        const x = anchor.x + anchor.width / 2 < panel.x + panel.width / 2 ? 'left' : 'right';
        const y = anchor.y + anchor.height / 2 < panel.y + panel.height / 2 ? 'top' : 'bottom';
        const transformOrigin = x + ' ' + y;
        frames = [
          { opacity: .8, transform: 'scale(.97)', transformOrigin },
          { opacity: 1, transform: 'scale(1)', transformOrigin },
        ];
      }
      opening = menu.animate(frames, { duration: 160, easing: easeOut });
    });
  }

  animatePointerOpen(viewBtn, viewMenu);
  animatePointerOpen(bulkActionsBtn, bulkMenu);
  bulkMenu.addEventListener('beforetoggle', (event) => {
    if (event.newState === 'open') renderTagOptions(bulkTagChoice, bulkTags);
  });
  bulkTagChoice.addEventListener('change', () => { bulkTags.hidden = !!bulkTagChoice.value; });
  tagChoice.addEventListener('change', () => { tagInput.hidden = !!tagChoice.value; });

  viewMenu.addEventListener('click', (event) => {
    const option = event.target.closest('[data-density]');
    if (!option) return;
    const next = Number(option.dataset.density);
    viewMenu.hidePopover();
    viewBtn.focus({ preventScroll: true });
    savePrefs({ density: next });
  });

  blurEl.addEventListener('click', () => {
    savePrefs({ blur: !blur });
  });


  function openAllVideos() {
    q = qInput.value = '';
    selected = emptySelected();
    clearTimeout(debounce);
    if (collection === 'continue') sort = 'path';
    browseCollection('');
    focusLibraryControl(allBtn);
  }
  allBtn.addEventListener('click', openAllVideos);
  continueBtn.addEventListener('click', () => browseCollection('continue'));
  favoritesBtn.addEventListener('click', () => browseCollection('favorite'));
  hiddenBtn.addEventListener('click', () => browseCollection('hidden'));
  dupBtn.addEventListener('click', () => browseCollection('duplicates'));

  filtersBtn.addEventListener('click', () => {
    facets.hidden = !facets.hidden;
    filtersBtn.setAttribute('aria-expanded', String(!facets.hidden));
    renderFacets();
  });
  window.addEventListener('archive:prefs', () => {
    const prevView = view;
    const prevDensity = density;
    applyPrefs();
    if (libraryReady && view !== prevView) apply({ write: false, keepDepth: true });
    else if (viewport && view === 'grid' && density !== prevDensity) renderGrid(true);
  });

  window.addEventListener('archive:status', (e) => {
    const s = e.detail || {};
    if (s.sourceRevision < sourceRevision) return;
    const previousMount = mountState;
    const wasAvailable = sourceAvailable();
    const sourcesChanged = s.sourceRevision > sourceRevision && libraryRevision >= 0 && s.libraryRevision > libraryRevision;
    sourceRevision = s.sourceRevision;
    sourceStatus = s.sources;
    if (!facets.hidden) syncFolderScan();
    mountState = s.mount.state;
    catalogAvailable = !!s.catalogAvailable;
    const scan = s.scan?.state;
    emptyState = mountState === 'disabled' ? 'All library sources are disabled. Enable a source in Settings.'
      : scan === 'scanning' || scan === 'starting' ? 'Scanning for videos…'
      : scan === 'error' || scan === 'stalled' ? 'Could not finish the scan. Open Status for details.'
        : scan === 'done' ? 'No supported videos found in the scanned folders.'
          : 'No videos in the library yet. Use Rescan to check your sources.';
    if (sourcesChanged) {
      libraryRevision = -1;
      setVideos([]);
      libState.textContent = '';
      clearSelection();
      if (copiesDialog.open) copiesDialog.close();
      if (tagDialog.open) tagDialog.close();
      updateDupCount();
      updateShelfCounts();
    }
    if (sourcesChanged || wasAvailable !== sourceAvailable()) {
      catalogFailure = '';
      apply({ write: false, keepDepth: true });
    } else if (previousMount !== mountState) {
      renderAvailability();
    }
    const empty = !curationViewBlocked && !videos.length && grid.querySelector('.empty');
    if (empty && empty.textContent !== emptyState) empty.textContent = emptyState;
    if (s.previews) {
      previewsInfo = s.previews;
      renderPreviewState(s.previews);
    }
    wantedLibraryRevision = Math.max(wantedLibraryRevision, s.libraryRevision || 0);
    refreshLibrary();
  });

  function clearFilters() {
    selected = emptySelected();
    apply({ push: true });
    focusLibraryControl(filtersBtn);
  }
  $('btnClearFilters').addEventListener('click', clearFilters);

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

  function closeCardActions() {
    if (!openCardActions) return;
    openCardActions.setAttribute('aria-expanded', 'false');
    openCardActions.closest('.vcard').classList.remove('actions-open');
    openCardActions = null;
  }
  document.addEventListener('pointerdown', (event) => {
    if (openCardActions && !openCardActions.closest('.vcard').contains(event.target)) closeCardActions();
  });

  grid.addEventListener('click', (e) => {
    const more = e.target.closest('.vmore');
    if (more) {
      const show = more !== openCardActions;
      closeCardActions();
      if (show) {
        openCardActions = more;
        more.setAttribute('aria-expanded', 'true');
        more.closest('.vcard').classList.add('actions-open');
      }
      return;
    }
    const btn = e.target.closest('button[data-act]');
    if (btn) {
      if (btn.disabled || !curationAvailable && btn.dataset.act !== 'copies') return;
      const cardEl = btn.closest('.vcard, .vrow');
      if (!cardEl) return;
      const id = cardEl.dataset.id;
      const item = items[id] || {};
      switch (btn.dataset.act) {
        case 'fav': savePatches({ [id]: { fav: !item.fav } }); break;
        case 'seen': savePatches({ [id]: { seen: !item.seen } }); break;
        case 'hide':
          if (item.hidden) savePatches({ [id]: { hidden: false } });
          else changeBulkHidden([id], true, btn);
          break;
        case 'tags': openTagDialog(id); break;
        case 'copies': openCopiesDialog(id); break;
        default: break;
      }
      return;
    }
    if (e.target.closest('.vsel')) return;
    const cardEl = e.target.closest('.vcard, .vrow');
    if (cardEl) {
      cardEl.querySelector('.vplay-button').focus({ preventScroll: true });
      playFromLibrary(cardEl.dataset.id);
    }
  });

  grid.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !openCardActions) return;
    openCardActions.focus();
    closeCardActions();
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
    if (!btn || btn.disabled || !curationAvailable) return;
    const ids = Array.from(selectedIds);
    if (!ids.length) return;
    const kind = btn.dataset.bulk;
    if (kind === 'hide') {
      bulkMenu.hidePopover();
      const newlyHidden = ids.filter((id) => !items[id]?.hidden);
      if (newlyHidden.length) changeBulkHidden(newlyHidden, true, bulkActionsBtn, true);
      else clearSelection();
      return;
    }

    if (kind === 'tagAdd' || kind === 'tagRemove') {
      const tag = bulkTagChoice.value || bulkTags.value.trim();
      if (!tag) return;
      const key = tag.toLowerCase();
      const patches = {};
      for (const id of ids) {
        const cur = items[id]?.tags || [];
        const has = cur.some((t) => t.toLowerCase() === key);
        if (kind === 'tagAdd' && !has) patches[id] = { tags: cur.concat(tag) };
        if (kind === 'tagRemove' && has) patches[id] = { tags: cur.filter((t) => t.toLowerCase() !== key) };
      }
      if (Object.keys(patches).length) savePatches(patches);
      if (kind === 'tagAdd') {
        bulkTagChoice.selectedIndex = 0;
        bulkTags.value = '';
        bulkTags.hidden = false;
      }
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

  $('btnClearSel').addEventListener('click', () => {
    clearSelection();
    const bounds = filtersBtn.getBoundingClientRect();
    const visibleToolbar = bounds.top >= topBar.getBoundingClientRect().bottom && bounds.bottom <= innerHeight;
    (visibleToolbar ? filtersBtn : qInput).focus({ preventScroll: true });
  });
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
    const focused = document.activeElement === btn;
    savePatches({ [tagTarget]: { tags } });
    if (focused) (tagCurrent.querySelector('button') || tagChoice).focus();
  });

  tagDialog.addEventListener('close', () => {
    if (document.activeElement === document.body || tagDialog.contains(document.activeElement)) {
      const button = grid.querySelector(`[data-id="${CSS.escape(tagTarget || '')}"] [data-act="tags"]`);
      (button || qInput).focus({ preventScroll: true });
    }
    tagTarget = null;
  });

  savedUndoBtn.addEventListener('click', () => {
    if (!removedSavedView) return;
    const { entry, index } = removedSavedView;
    const next = savedSearches.slice();
    next.splice(index, 0, entry);
    saveSavedViews(next, savedUndoBtn);
  });

  saveViewBtn.addEventListener('click', () => {
    if (!curationAvailable || savedViewsBusy) return;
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
    const next = savedSearches.slice();
    const index = next.findIndex((saved) => saved.name.toLowerCase() === clean.toLowerCase());
    if (index >= 0) next[index] = entry;
    else if (next.length < 100) next.push(entry);
    else {
      window.alert('Remove a saved search before saving another view.');
      return;
    }
    saveSavedViews(next, saveViewBtn);
  });

  const curationResult = $('curationResult');
  const curationConfirm = $('curationConfirm');
  curationClear.addEventListener('click', () => {
    if (curationClear.hasAttribute('aria-disabled')) return;
    curationConfirm.returnValue = '';
    curationConfirm.showModal();
  });
  curationConfirm.addEventListener('close', async () => {
    if (curationConfirm.returnValue !== 'clear') return;
    curationClear.setAttribute('aria-disabled', 'true');
    curationResult.textContent = 'Saving a backup before clearing favorites, tags and history…';
    try {
      const res = await fetch('/api/state/items', { method: 'DELETE', headers: { 'X-Archive': '1' } });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || 'HTTP ' + res.status);
      }
      for (const id of Object.keys(items)) delete items[id];
      undoHiddenIds = [];
      showBulkNotice();
      if (document.activeElement === curationClear) $('btnExport').focus({ preventScroll: true });
      updateCurationInfo();
      refreshTags();
      window.ArchivePlayer.setState(items);
      apply({ write: false, keepDepth: true });
      showImportLimit(0);
      curationResult.textContent = 'Favorites, tags and history cleared. Backup saved.';
    } catch (e) {
      curationResult.textContent = 'Could not clear favorites, tags and history: ' + e.message;
    } finally {
      curationClear.removeAttribute('aria-disabled');
    }
  });

  importBtn.addEventListener('click', () => { if (!savedViewsBusy) importFile.click(); });

  importFile.addEventListener('change', async () => {
    const file = importFile.files && importFile.files[0];
    importFile.value = '';
    if (!file) return;
    if (importLimit && file.size > importLimit) {
      curationResult.textContent = `This file is too large to import. Choose a backup up to ${importLimit / (1024 * 1024)} MiB.`;
      return;
    }
    if (!window.confirm('Import this backup?\n\nThis replaces your favorites, tags, watch history, seen and hidden marks, saved views, and display and playback preferences.\n\nArchive saves a backup first. Your video files and sources won’t change.')) return;
    if (savedViewsBusy) {
      curationResult.textContent = 'Wait for the saved view to finish, then retry the import.';
      return;
    }
    savedViewsBusy = true;
    syncSavedViewActions();
    curationResult.textContent = 'Importing your backup…';
    try {
      const res = await fetch('/api/state/import', {
        method: 'POST',
        headers: { 'X-Archive': '1', 'Content-Type': 'application/json' },
        body: file,
      });
      if (!res.ok) {
        const failure = await res.json().catch(() => null);
        throw new Error(failure && failure.error ? failure.error : 'HTTP ' + res.status);
      }
      undoHiddenIds = [];
      removedSavedView = null;
      savedFeedback.textContent = '';
      showBulkNotice();
      const loaded = await loadState();
      apply({ write: false });
      curationResult.textContent = loaded ? 'Backup imported.' : 'Backup imported. Retry loading saved data in the library.';
    } catch (e) {
      curationResult.textContent = 'Import failed: ' + e.message;
    } finally {
      savedViewsBusy = false;
      syncSavedViewActions();
    }
  });

  window.addEventListener('popstate', applyFromHash);
  window.addEventListener('hashchange', applyFromHash);

  window.addEventListener('scroll', updateWindow, { passive: true });
  window.addEventListener('resize', updateWindow);
  new ResizeObserver(() => {
    // Opening Filters can change the column count without resizing the window.
    if (grid.clientWidth && grid.clientWidth !== viewport?.width && visible.length && !curationViewBlocked) {
      requestAnimationFrame(() => {
        if (grid.clientWidth && grid.clientWidth !== viewport?.width) renderGrid(true);
      });
    }
  }).observe(grid);

  const topBar = document.querySelector('.bar');
  const libraryBar = document.querySelector('.library-bar');
  const barSizes = new ResizeObserver((entries) => {
    for (const { target, borderBoxSize } of entries) {
      const property = target === topBar ? '--top-bar-height'
        : target === libraryBar ? '--library-bar-height' : '--bulk-bar-height';
      document.documentElement.style.setProperty(property, borderBoxSize[0].blockSize + 'px');
    }
  });
  barSizes.observe(topBar, { box: 'border-box' });
  barSizes.observe(libraryBar, { box: 'border-box' });
  barSizes.observe(bulkBar, { box: 'border-box' });

  readHash();
  syncControls();
  syncViewControls();
  syncCollections();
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
