'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const appPackage = require('./package.json');
const { copyProductionDependencies } = require('./copy-production-dependencies');
const electronPackagePath = path.dirname(require.resolve('electron/package.json'));
const electronVersion = require(path.join(electronPackagePath, 'package.json')).version;

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Build this package with Windows x64 Node.js.');

function run(binary, args) {
  const result = spawnSync(binary, args, { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(binary + ' exited with status ' + result.status + '.');
}

const build = path.join(__dirname, 'build');
fs.mkdirSync(build, { recursive: true });
const binaryName = 'electron-v' + electronVersion + '-win32-x64.zip';
const archive = process.argv[2] ? path.resolve(process.argv[2]) : path.join(build, binaryName);
const checksums = require(path.join(electronPackagePath, 'checksums.json'));

if (!fs.existsSync(archive) && !process.argv[2]) {
  const stagedArchive = archive + '.part';
  const downloadPaths = [
    'https://github.com/electron/electron/releases/download/',
    'https://cdn.npmmirror.com/binaries/electron/'
  ];
  for (const url of downloadPaths) {
    try {
      run('curl.exe', ['--fail', '--silent', '--show-error', '--location', '--connect-timeout', '10', '--max-time', '180',
        '--output', stagedArchive, url + 'v' + electronVersion + '/' + binaryName]);
      fs.renameSync(stagedArchive, archive);
      break;
    } catch (error) {
      console.warn(error.message);
    }
  }
}
const expected = checksums[binaryName];
const received = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
if (!expected || received !== expected) throw Error('Electron archive checksum does not match the pinned package.');

run(process.execPath, [path.join(__dirname, 'build-input.js')]);
const staging = fs.mkdtempSync(path.join(build, 'portable-'));
const productName = 'Own Remote';
const portableName = 'Own-Remote-' + appPackage.version + '-win-x64';
const root = path.join(staging, portableName);
fs.mkdirSync(root);
run('tar.exe', ['-xf', archive, '-C', root]);
run(process.execPath, [path.join(__dirname, 'build-cli.js'), path.join(root, 'uu-remote-cli.exe')]);

const resources = path.join(root, 'resources');
const packageDirectory = path.join(resources, 'app');
fs.mkdirSync(packageDirectory);
fs.cpSync(path.join(__dirname, 'app'), path.join(packageDirectory, 'app'), { recursive: true });
fs.writeFileSync(path.join(packageDirectory, 'package.json'), JSON.stringify({
  name: appPackage.name, version: appPackage.version, main: appPackage.main, private: true
}));
copyProductionDependencies(packageDirectory);
fs.copyFileSync(path.join(build, 'RemoteInput.exe'), path.join(resources, 'RemoteInput.exe'));
const nativeBuild = path.join(build, 'native-capture');
const nativeCapture = path.join(nativeBuild, 'Release', 'uu-native-capture.exe');
run('cmake.exe', ['-S', path.join(__dirname, 'native-capture'), '-B', nativeBuild,
  '-G', 'Visual Studio 17 2022', '-A', 'x64']);
run('cmake.exe', ['--build', nativeBuild, '--config', 'Release']);
fs.copyFileSync(nativeCapture, path.join(resources, 'uu-native-capture.exe'));
const hdrMedia = path.join(nativeBuild, 'Release', 'uu-hdr-media.exe');
run('go.exe', ['-C', path.join(__dirname, 'boot-host'), 'build', '-trimpath', '-buildvcs=false',
  '-ldflags=-s -w', '-o', hdrMedia, './cmd/hdr-media']);
fs.copyFileSync(hdrMedia, path.join(resources, 'uu-hdr-media.exe'));
if (fs.existsSync(path.join(build, 'uu-remote-service.exe'))) {
  fs.copyFileSync(path.join(build, 'uu-remote-service.exe'), path.join(resources, 'uu-remote-service.exe'));
  const credentialBuild = path.join(build, 'credential-provider');
  run('cmake.exe', ['-S', path.join(__dirname, 'credential-provider'), '-B', credentialBuild,
    '-G', 'Visual Studio 17 2022', '-A', 'x64']);
  run('cmake.exe', ['--build', credentialBuild, '--config', 'Release']);
  fs.copyFileSync(path.join(credentialBuild, 'Release', 'OwnRemoteCredential.dll'), path.join(resources, 'OwnRemoteCredential.dll'));
  const bootHost = path.join(build, 'uu-remote-boot.exe');
  run('go.exe', ['-C', path.join(__dirname, 'boot-host'), 'build', '-trimpath', '-buildvcs=false', '-o', bootHost, '.']);
  fs.copyFileSync(bootHost, path.join(resources, 'uu-remote-boot.exe'));
}
if (fs.existsSync(path.join(__dirname, 'install-service.ps1'))) {
  fs.copyFileSync(path.join(__dirname, 'install-service.ps1'), path.join(root, 'install-service.ps1'));
}
for (const csFile of [
  'RemoteInput.cs', 'RemoteAdminMouse.cs', 'RemoteAppLaunch.cs', 'RemoteDisplayModes.cs', 'RemoteOutputMute.cs',
  'RemoteVirtualDisplay.cs', 'RemotePrivacyCurtain.cs',
  'RemoteGamepad.cs', 'RemoteDiskMount.cs', 'RemoteServiceHost.cs', 'WindowsSignIn.cs',
  'RemoteCli.cs', 'RemoteCliBridge.cs'
]) {
  const full = path.join(packageDirectory, 'app', csFile);
  if (fs.existsSync(full)) fs.unlinkSync(full);
}
const electronDefaultApplication = path.join(resources, 'default_app.asar');
if (fs.existsSync(electronDefaultApplication)) fs.unlinkSync(electronDefaultApplication);
async function finishPackaging() {
  const exeName = productName + '.exe';
  const executable = path.join(root, exeName);
  const electron = path.join(root, 'electron.exe');
  const { Data, NtExecutable, NtExecutableResource, Resource } = await import('resedit');
  const pe = NtExecutable.from(fs.readFileSync(electron), { ignoreCert: true });
  const resources = NtExecutableResource.from(pe);
  const icon = Data.IconFile.from(fs.readFileSync(path.join(__dirname, 'app', 'app-icon.ico')));
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
  if (!groups.length) throw Error('Electron executable has no icon resource group.');
  for (const { id, lang } of groups) {
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, id, lang, icon.icons.map(({ data }) => data));
  }
  const [major, minor, patch] = appPackage.version.split('.').map(Number);
  for (const version of Resource.VersionInfo.fromEntries(resources.entries)) {
    for (const language of version.getAllLanguagesForStringValues()) {
      version.setFileVersion(major, minor, patch, 0, language.lang);
      version.setProductVersion(major, minor, patch, 0, language.lang);
      version.setStringValues(language, { FileDescription: productName, ProductName: productName, OriginalFilename: exeName });
    }
    version.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(pe);
  fs.writeFileSync(executable, Buffer.from(pe.generate()));
  fs.unlinkSync(electron);
  fs.copyFileSync(path.join(__dirname, 'README.md'), path.join(root, 'README.md'));
  fs.copyFileSync(path.join(__dirname, '..', 'LICENSE'), path.join(root, 'OWN-REMOTE-LICENSE.txt'));

  const out = path.join(__dirname, 'out');
  fs.mkdirSync(out, { recursive: true });
  const output = path.join(out, portableName + '.zip');
  const stagedOutput = path.join(staging, portableName + '.zip');
  run('tar.exe', ['-a', '-cf', stagedOutput, '--options', 'zip:hdrcharset=UTF-8', '-C', staging, portableName]);
  fs.renameSync(stagedOutput, output);
  console.log(output);
}

finishPackaging().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
