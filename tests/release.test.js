'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('release refresh replaces program files but keeps local settings and data', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (name, text) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  fs.copyFileSync(path.join(__dirname, '..', 'package-release.js'), path.join(root, 'package-release.js'));
  for (const name of ['server.js', 'Archive.cs', 'archive.ico', 'build-launcher.bat',
    'README.md', 'PRD.md', 'M8-TESTS.md', 'lib/state.js', 'public/app.js', 'tests/scanner.test.js',
    'config.json', 'facets.json', 'data/state.json', 'data/launch.key']) put(name, 'source ' + name);
  put('release/server.js', 'old server');
  put('release/config.json', 'local config');
  put('release/data/state.json', 'local state');

  execFileSync(process.execPath, [path.join(root, 'package-release.js')]);
  const read = (name) => fs.readFileSync(path.join(root, 'release', name), 'utf8');
  assert.equal(read('server.js'), 'source server.js');
  assert.equal(read('lib/state.js'), 'source lib/state.js');
  assert.equal(read('tests/scanner.test.js'), 'source tests/scanner.test.js');
  assert.equal(read('config.json'), 'local config');
  assert.equal(read('facets.json'), 'source facets.json');
  assert.equal(read('data/state.json'), 'local state');
  assert.equal(fs.existsSync(path.join(root, 'release', 'data', 'launch.key')), false);
});
