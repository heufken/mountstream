// Archive · tests/m4.test.js · added in M4
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const S = require('../public/search.js');
const F = require('../lib/facets.js');

function video(over) {
  const name = over.name;
  const ext = over.ext || 'mp4';
  const folder = over.folder || 'clips';
  const paths = over.paths || [{ rel: folder + '\\' + name + '.' + ext, ext, mtimeMs: over.mtimeMs || 0 }];
  return Object.assign({
    id: name,
    name,
    size: 0,
    durationSec: 0,
    width: 0,
    height: 0,
    hasThumb: true,
    addedAt: 0,
    paths,
    ext,
    folders: F.derive({ name, paths }, F.compile({})).folders,
    source: 'Other',
    series: '',
    year: '',
  }, over);
}

const a = video({ name: '0708 (1)', series: '0708', size: 2 * 1024 ** 3, durationSec: 1500, year: '2025' });
const b = video({
  name: 'Workshop - Coastal Seabird', folder: 'clips2', source: 'Workshop',
  series: 'coastal seabird', size: 100 * 1024 ** 2, durationSec: 599, year: '2024',
});
const c = video({
  name: 'field trip (12)', folder: 'clips3', series: 'field trip',
  ext: 'ts', size: 500 * 1024 ** 2, durationSec: 300,
});
const d = video({
  name: 'dup copy', folder: 'clips4', size: 10, durationSec: 10,
  paths: [
    { rel: 'clips4\\dup copy.mp4', ext: 'mp4', mtimeMs: 0 },
    { rel: 'clips5\\dup copy.mp4', ext: 'mp4', mtimeMs: 0 },
  ],
});
const videos = [a, b, c, d];

function matches(v, query, opts) {
  return S.matches(v, S.parse(query), opts);
}

test('parse handles words, phrases, exclusions and fields', () => {
  const parsed = S.parse('ext:mp4 "foo bar" -tag:x size:>1gb');
  assert.equal(parsed.terms.length, 4);
  assert.equal(parsed.terms[0].field, 'ext');
  assert.deepEqual(parsed.terms[0].values, ['mp4']);
  assert.equal(parsed.terms[1].kind, 'phrase');
  assert.equal(parsed.terms[1].value, 'foo bar');
  assert.equal(parsed.terms[2].field, 'tag');
  assert.equal(parsed.terms[2].neg, true);
  assert.equal(parsed.terms[3].field, 'size');
  assert.equal(parsed.terms[3].op, '>');
});

test('words are AND; phrases are contiguous', () => {
  assert.equal(matches(b, 'coastal seabird'), true);
  assert.equal(matches(a, 'coastal seabird'), false);
  assert.equal(matches(b, '"coastal seabird"'), true);
  assert.equal(matches(b, '"bird coastal"'), false);
});

test('exclusion negates words and fields', () => {
  assert.equal(matches(a, '-workshop'), true);
  assert.equal(matches(b, '-workshop'), false);
  assert.equal(matches(a, '-ext:ts'), true);
  assert.equal(matches(c, '-ext:ts'), false);
});

test('ext, folder, series operators', () => {
  assert.equal(matches(c, 'ext:ts'), true);
  assert.equal(matches(c, 'ext:.ts'), true);
  assert.equal(matches(a, 'ext:ts'), false);
  assert.equal(matches(b, 'folder:clips2'), true);
  assert.equal(matches(a, 'folder:clips2'), false);
  assert.equal(matches(d, 'folder:CLIPS5'), true);
  assert.equal(matches(d, '-folder:clips5'), false);
  assert.equal(matches(a, 'series:0708'), true);
  assert.equal(matches(b, 'series:coastal'), false);
  assert.equal(matches(b, 'series:coastal*'), true);
});

test('size and duration comparators', () => {
  assert.equal(matches(a, 'size:>1gb'), true);
  assert.equal(matches(a, 'size:<1gb'), false);
  assert.equal(matches(a, 'size:>=2gb'), true);
  assert.equal(matches(b, 'size:<1gb'), true);
  assert.equal(matches(a, 'dur:>20m'), true);
  assert.equal(matches(b, 'dur:<10m'), true);
  assert.equal(matches(a, 'dur:<10m'), false);
});

test('is: operators use state and duplicate paths', () => {
  assert.equal(matches(d, 'is:dup'), true);
  assert.equal(matches(a, 'is:dup'), false);
  assert.equal(matches(a, 'is:unseen'), true);
  assert.equal(matches(a, 'is:seen'), false);
  assert.equal(matches(a, 'is:seen', { items: { [a.id]: { seen: true } } }), true);
  assert.equal(matches(b, 'is:fav', { items: { [b.id]: { fav: true } } }), true);
});

test('hidden is excluded unless is:hidden is requested', () => {
  const items = { [c.id]: { hidden: true } };
  assert.equal(matches(c, '', { items }), false);
  assert.equal(matches(c, '', { items, showHidden: true }), true);
  assert.equal(matches(c, 'is:hidden', { items }), true);
  assert.equal(matches(a, 'is:hidden', { items }), false);
});

test('tag operator and unknown fields', () => {
  assert.equal(matches(b, 'tag:foo', { items: { [b.id]: { tags: ['Foo'] } } }), true);
  assert.equal(matches(b, 'tag:bar', { items: { [b.id]: { tags: ['Foo'] } } }), false);
  assert.equal(matches(b, 'foo:bar'), false);
  const e = video({ name: 'foo:bar' });
  assert.equal(matches(e, 'foo:bar'), true);
});

test('path mode searches relative paths', () => {
  assert.equal(matches(b, 'clips2'), false);
  assert.equal(matches(b, 'clips2', { pathMode: true }), true);
  assert.equal(matches(a, 'clips2', { pathMode: true }), false);
});

test('a path query and both filters must match one copy; exclusions still apply across copies', () => {
  const paths = [
    { sourceId: 'main', rel: 'Trips\\river.mp4' },
    { sourceId: 'side', rel: 'Trips\\mountain.mp4' },
    { sourceId: 'main', rel: 'Other\\mountain.mp4' },
  ];
  const clip = video({ name: 'river', paths });
  const selected = { location: new Set(['main']), folder: new Set(['Trips']) };
  const query = S.parse('mountain folder:trips');
  const matching = paths.filter(S.copyFilter(query, true));
  assert.equal(S.preferredPath(matching, selected), undefined);
  const counts = new Map();
  S.countPaths(counts, matching, selected, 'location');
  assert.deepEqual([...counts], [['side', 1]]);
  selected.location.clear();
  assert.equal(S.preferredPath(matching, selected), paths[1]);
  assert.equal(matches(clip, 'mountain -river', { pathMode: true }), false);
});

test('tag searches see additions and removals without reloading the catalog', () => {
  const parsed = S.parse('tag:road -tag:skip');
  const items = { [a.id]: { tags: ['Road'] } };
  assert.equal(S.matches(a, parsed, { items }), true);
  items[a.id].tags.push('SKIP');
  assert.equal(S.matches(a, parsed, { items }), false);
  delete items[a.id];
  assert.equal(S.matches(a, parsed, { items }), false);
});

test('highlight ranges and segments', () => {
  const parsed = S.parse('COASTAL -other');
  assert.equal(S.matches(b, parsed), true);
  const ranges = S.highlightRanges(b, parsed);
  assert.deepEqual(ranges, [[11, 18]]);
  assert.deepEqual(S.segments(b.name, ranges), [
    { text: 'Workshop - ', mark: false },
    { text: 'Coastal', mark: true },
    { text: ' Seabird', mark: false },
  ]);
});

test('facet rules derive source, series, folder, ext and year', () => {
  const rules = F.compile({
    sources: [{ name: 'Workshop', pattern: '^workshop\\s*-\\s*' }],
    series: [{ pattern: '^(\\d{4}|\\d{6})(?:\\s*\\(\\d+\\))?$', name: '$1' }],
    stripPrefixes: ['^workshop\\s*-\\s*'],
    stripSuffixes: ['\\s*\\(\\d+\\)$'],
  });

  const bound = F.derive({
    name: 'Workshop - Coastal Seabird (2)',
    paths: [
      { rel: 'clips2\\x.mp4', ext: 'mp4', mtimeMs: Date.UTC(2025, 4, 2) },
      { rel: 'clips2/y.mp4', ext: 'mp4' },
      { rel: 'nested\\other\\x.mp4', ext: 'mp4' },
      { rel: 'root.mp4', ext: 'mp4' },
    ],
  }, rules);
  assert.deepEqual(bound, {
    source: 'Workshop',
    series: 'coastal seabird',
    folders: ['clips2', 'nested/other', '(root)'],
    ext: 'mp4',
    year: 2025,
  });

  const dateCode = F.derive({
    name: '260925 (7)',
    paths: [{ rel: 'clips\\260925 (7).mp4', ext: 'mp4', mtimeMs: 0 }],
  }, rules);
  assert.equal(dateCode.series, '260925');
  assert.equal(dateCode.source, 'Other');
  assert.equal(dateCode.year, null);
});

test('decorate uses local facet rules only while the file exists', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-m4-'));
  try {
    const file = path.join(dir, 'facets.json');
    const cfg = { root: dir };
    const original = {
      name: 'Workshop - Thing',
      paths: [{ rel: 'clips\\thing.mp4', ext: 'mp4', mtimeMs: 0 }],
    };
    const defaults = F.decorate(cfg, [original])[0];
    assert.equal(defaults.source, 'Other');
    assert.equal(defaults.series, 'workshop - thing');
    assert.deepEqual(defaults.folders, ['clips']);
    assert.equal(defaults.ext, 'mp4');
    fs.copyFileSync(path.join(__dirname, '..', 'facets.example.json'), file);
    const [out] = F.decorate(cfg, [original]);
    assert.notEqual(out, original);
    assert.equal(out.source, 'Workshop');
    assert.equal(out.series, 'thing');
    assert.equal(original.source, undefined);
    fs.unlinkSync(file);
    assert.deepEqual(F.decorate(cfg, [original])[0], defaults);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
