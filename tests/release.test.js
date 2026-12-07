'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('release refresh ships repository files without tests or local data', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (name, text) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  for (const name of ['.gitignore', 'package-release.js', 'Archive.cs', 'archive.ico',
    'build-launcher.bat', 'README.md', 'config.example.json', 'facets.example.json', 'lib', 'public']) {
    fs.cpSync(path.join(__dirname, '..', name), path.join(root, name), { recursive: true });
  }
  for (const name of ['server.js', 'docs/qa/M8-TESTS.md', 'tests/scanner.test.js',
    'lib/scanner.test.js', 'config.json', 'facets.json', 'data/launch.key']) put(name, 'source ' + name);
  put('release/server.js', 'old server');

  const run = () => spawnSync(process.execPath, [path.join(root, 'package-release.js')], { encoding: 'utf8' });
  const refresh = run();
  assert.equal(refresh.status, 0, refresh.stderr);
  const output = (name) => path.join(root, 'release', name);
  const read = (name) => fs.readFileSync(output(name), 'utf8');
  assert.equal(read('server.js'), 'source server.js');
  for (const name of ['lib/state.js', 'public/app.js', 'public/icons.svg', 'public/prefs.js', 'public/settings.js',
    '.gitignore', 'config.example.json', 'facets.example.json']) {
    assert.equal(read(name), fs.readFileSync(path.join(root, name), 'utf8'));
  }
  for (const name of ['inter-latin.woff2', 'space-grotesk-latin.woff2', 'font-license.txt']) {
    const asset = path.join('public', name);
    assert.deepEqual(fs.readFileSync(output(asset)), fs.readFileSync(path.join(root, asset)));
  }
  for (const name of ['tests', 'lib/scanner.test.js', 'docs', 'package-release.js',
    'config.json', 'facets.json', 'data']) assert.equal(fs.existsSync(output(name)), false, name);

  for (const name of ['release.zip', 'config.json', 'data/state.json', 'public/scratch.html', 'facets.json']) {
    put('release/' + name, 'local ' + name);
    const refused = run();
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /outside release\/ before packaging/);
    assert.equal(read(name), 'local ' + name);
    fs.unlinkSync(output(name));
    if (name === 'data/state.json') fs.rmdirSync(output('data'));
  }
});
