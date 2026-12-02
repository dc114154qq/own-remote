'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32') throw new Error('This helper builds on Windows.');
const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const buildDir = path.join(__dirname, 'build');
fs.mkdirSync(buildDir, { recursive: true });

const output = path.join(buildDir, 'RemoteInput.exe');
const result = spawnSync(compiler, [
  '/nologo', '/optimize+', '/platform:x64', '/target:exe',
  '/define:REMOTE_APP_LAUNCH,REMOTE_DISPLAY_MODES,REMOTE_OUTPUT_MUTE,REMOTE_VIRTUAL_DISPLAY,REMOTE_GAMEPAD,REMOTE_DISK_MOUNT',
  '/out:' + output,
  path.join(__dirname, 'app', 'RemoteInput.cs'),
  path.join(__dirname, 'app', 'RemoteAppLaunch.cs'),
  path.join(__dirname, 'app', 'RemoteDisplayModes.cs'),
  path.join(__dirname, 'app', 'RemoteOutputMute.cs'),
  path.join(__dirname, 'app', 'RemoteVirtualDisplay.cs'),
  path.join(__dirname, 'app', 'RemotePrivacyDisplay.cs'),
  path.join(__dirname, 'app', 'RemoteGamepad.cs'),
  path.join(__dirname, 'app', 'RemoteDiskMount.cs')
], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) {
  process.exitCode = result.status ?? 1;
  return;
}

const serviceOutput = path.join(buildDir, 'uu-remote-service.exe');
const serviceResult = spawnSync(compiler, [
  '/nologo', '/optimize+', '/platform:x64', '/target:exe',
  '/r:System.ServiceProcess.dll',
  '/r:System.Security.dll',
  '/out:' + serviceOutput,
  path.join(__dirname, 'app', 'RemoteServiceHost.cs'),
  path.join(__dirname, 'app', 'WindowsSignIn.cs')
], { stdio: 'inherit' });
if (serviceResult.error) throw serviceResult.error;
process.exitCode = serviceResult.status ?? 1;
