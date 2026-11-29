'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { version } = require('./package.json');

if (process.platform !== 'win32') throw Error('The CLI builds on Windows.');
if (!/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) throw Error('Invalid CLI version.');

const framework = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const build = path.join(__dirname, 'build');
const target = process.argv[2] ? path.resolve(process.argv[2]) : path.join(build, 'uu-remote-cli.exe');
const destination = path.dirname(target);
fs.mkdirSync(destination, { recursive: true });
const staging = fs.mkdtempSync(path.join(destination, 'cli-'));
const versionSource = path.join(staging, 'CliBuildVersion.cs');
const output = path.join(staging, 'uu-remote-cli.exe');
try {
  fs.writeFileSync(versionSource, `internal static class CliBuildVersion { internal const string Value = ${JSON.stringify(version)}; }\n`);
  const compilation = spawnSync(path.join(framework, 'csc.exe'), [
    '/nologo', '/optimize+', '/platform:x64', '/target:exe', '/codepage:65001', '/out:' + output,
    '/reference:' + path.join(framework, 'System.Web.Extensions.dll'),
    path.join(__dirname, 'app', 'RemoteCli.cs'), path.join(__dirname, 'app', 'RemoteCliBridge.cs'), versionSource
  ], { stdio: 'inherit', windowsHide: true });
  if (compilation.error) throw compilation.error;
  if (compilation.status !== 0) throw Error('CLI compilation failed.');
  fs.renameSync(output, target);
} finally {
  fs.rmSync(versionSource, { force: true });
  fs.rmSync(output, { force: true });
  fs.rmdirSync(staging);
}
