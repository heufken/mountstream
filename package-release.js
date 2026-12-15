'use strict';

const fs = require('node:fs');
const path = require('node:path');

const release = path.join(__dirname, 'release');
const dirs = ['lib', 'public', 'screenshots'];
const files = new Set([
  '.gitignore', 'Archive.cs', 'archive.ico', 'build-launcher.bat', 'LICENSE', 'README.md',
  'config.example.json', 'facets.example.json', 'server.js',
  ...['setup.png', 'settings.png'].map((name) => path.join('screenshots', name)),
  ...['auth', 'catalog', 'catalog-backups', 'config', 'doctor', 'facets', 'library', 'log', 'media', 'mount',
    'previews', 'scanner', 'sources', 'state', 'storage', 'util'].map((name) => path.join('lib', name + '.js')),
  ...['app.js', 'icons.svg', 'index.html', 'library.js', 'player.js', 'prefs.js', 'search.js', 'settings.js', 'style.css',
    'inter-latin.woff2', 'space-grotesk-latin.woff2', 'font-license.txt'].map((name) => path.join('public', name)),
]);

for (const name of files) {
  if (!fs.lstatSync(path.join(__dirname, name)).isFile()) {
    throw new Error('Not a regular source file: ' + name);
  }
}

fs.mkdirSync(release, { recursive: true });
if (!fs.lstatSync(release).isDirectory()) throw new Error('release/ must be a regular directory.');

for (const dir of ['', ...dirs]) {
  const folder = path.join(release, dir);
  if (!fs.existsSync(folder)) continue;
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const name = path.join(dir, entry.name);
    if (entry.isDirectory() && dirs.includes(name)) continue;
    if (entry.isFile() && files.has(name)) continue;
    throw new Error('Move ' + path.join('release', name) + ' outside release/ before packaging.');
  }
}

for (const dir of dirs) fs.mkdirSync(path.join(release, dir), { recursive: true });
for (const name of files) fs.copyFileSync(path.join(__dirname, name), path.join(release, name));
console.log('Refreshed release/ for distribution.');
