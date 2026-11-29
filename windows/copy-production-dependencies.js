'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { packages } = require('./package-lock.json');

function copyProductionDependencies(destination) {
  const packagePath = /^node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*$/;
  for (const [relative, entry] of Object.entries(packages)) {
    if (!relative || entry.dev) continue;
    if (!packagePath.test(relative) || relative.split('/').some((part) => part === '.' || part === '..') || entry.link)
      throw Error('Unsupported production package path: ' + relative);
    const source = path.join(__dirname, relative);
    if (entry.optional && !fs.existsSync(source)) continue;
    const installed = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    if (installed.version !== entry.version) throw Error('Run npm ci to install pinned dependencies before packaging.');
    const nested = path.join(source, 'node_modules');
    fs.cpSync(source, path.join(destination, relative), { recursive: true, filter: (file) => file !== nested });
  }
}

module.exports = { copyProductionDependencies };
