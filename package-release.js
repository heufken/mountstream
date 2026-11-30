'use strict';

const fs = require('node:fs');
const path = require('node:path');

const release = path.join(__dirname, 'release');
fs.mkdirSync(release, { recursive: true });

for (const name of ['server.js', 'Archive.cs', 'archive.ico', 'build-launcher.bat',
  'README.md', 'PRD.md', 'M8-TESTS.md', 'package-release.js', 'lib', 'public', 'tests']) {
  fs.cpSync(path.join(__dirname, name), path.join(release, name), { recursive: true });
}

for (const name of ['config.json', 'facets.json']) {
  try {
    fs.copyFileSync(path.join(__dirname, name), path.join(release, name), fs.constants.COPYFILE_EXCL);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
}
console.log('Refreshed release/. Build Archive.exe there before distributing.');
