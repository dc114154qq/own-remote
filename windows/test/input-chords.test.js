'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

test('Windows helper translates keyboard chords and deterministic trackpad movement', { skip: process.platform !== 'win32' }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uu-input-test-'));
  const executable = path.join(directory, 'RemoteInputTest.exe');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  try {
    const build = spawnSync(compiler, [
      '/nologo', '/platform:x64', '/target:exe', '/define:REMOTE_INPUT_TEST', '/out:' + executable,
      path.join(__dirname, '..', 'app', 'RemoteInput.cs')
    ], { encoding: 'utf8', windowsHide: true });
    assert.ifError(build.error);
    assert.equal(build.status, 0, build.stdout + build.stderr);

    function send(...commands) {
      const result = spawnSync(executable, [], {
        encoding: 'utf8', input: commands.join('\n') + '\n', windowsHide: true
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    }

    assert.equal(send('chord|ControlLeft|KeyC'), '0A2+,043+,043-,0A2-');
    assert.equal(send('chord|MetaLeft|KeyC'), '15B+,043+,043-,15B-');
    assert.equal(send('chord|AltRight|ShiftLeft|F12'), '1A5+,0A0+,07B+,07B-,0A0-,1A5-');
    assert.equal(send('chord|ContextMenu'), '15D+,15D-');

    const mappedKeys = {
      Tab:'009', Escape:'01B', Insert:'12D', Delete:'12E', Home:'124', End:'123',
      PageUp:'121', PageDown:'122', ArrowLeft:'125', ArrowUp:'126', ArrowRight:'127',
      ArrowDown:'128', Backspace:'008', Enter:'00D', F1:'070', F12:'07B'
    };
    for (const [key, value] of Object.entries(mappedKeys)) {
      assert.equal(send('chord|' + key), value + '+,' + value + '-');
    }

    assert.equal(send('key|ControlLeft|1', 'chord|ControlLeft|KeyC', 'key|ControlLeft|0'),
      '0A2+\r\n043+,043-\r\n0A2-');
    assert.equal(send('chord|ControlLeft|AltLeft|Delete'), '');
    assert.equal(send('key|ControlRight|1', 'key|AltLeft|1', 'key|Delete|1', 'key|AltLeft|0', 'key|ControlRight|0'),
      '1A3+\r\n0A4+\r\n0A4-\r\n1A3-');
    assert.equal(send('key|Delete|1', 'key|AltLeft|1', 'chord|ControlRight', 'key|AltLeft|0', 'key|Delete|0'),
      '12E+\r\n0A4+\r\n0A4-\r\n12E-');
    assert.equal(send('chord|ControlLeft|ControlRight|KeyV', 'chord|KeyA|KeyB', 'chord|Bogus'), '');

    assert.equal(send('relbutton|0|1', 'test-fail-next', 'button|0|0|100|100', 'relbutton|2|1', 'relbutton|2|0'),
      'MOUSE:2:0:0\r\nMOUSE:4:0:0\r\nMOUSE:8:0:0\r\nMOUSE:10:0:0');
    assert.equal(send('test-fail-next', 'button|0|1|100|100', 'relbutton|0|0'), '');

    function track(x, y) {
      return 'CURSOR:' + x + ':' + y;
    }

    assert.equal(send('test-cursor|-1500|300', 'trackmove|15|-20|-1920|100|1920|900'), track(-1485, 280));
    assert.equal(send('test-cursor|-1500|300', 'trackmove|1|0|-1920|100|1920|900',
      'trackmove|1|1|-1920|100|1920|900', 'trackmove|-1|-1|-1920|100|1920|900'),
      [track(-1499, 300), track(-1498, 301), track(-1499, 300)].join('\r\n'));
    assert.equal(send('test-cursor|-5|995', 'trackmove|150|90|-1920|100|1920|900'), track(-1, 999));
    assert.equal(send('test-cursor|480|0', 'trackmove|-25|300|-1920|100|1920|900'), track(-1, 300));
    assert.equal(send('test-cursor|-1|999', 'trackmove|100|90|-1920|100|1920|900'), '');
    assert.equal(send('trackmove|0|0|-1920|100|1920|900', 'trackmove|2001|14|-1920|100|1920|900'), '');
    assert.equal(send('relmove|15|-20'), 'MOUSE:1:15:-20');
    assert.equal(send('wheel-at|10|-20|-1920|-200'), 'MOUSE:C001:0:0\r\nMOUSE:1000:0:0\r\nMOUSE:800:0:0');
    assert.equal(send('wheel-at|0|-120|-5000|0', 'wheel-at|481|0|-1920|-200', 'wheel-at|0|0|-1920|-200'), '');
    assert.equal(send('wheel|0|-120'), 'MOUSE:800:0:0');
    assert.equal(
      send(
        'touch|0:d:100:200',
        'touch|1:d:300:400',
        'touch|0:m:120:220;1:u:300:400',
        'release'
      ),
      [
        'TOUCH:0:d:100:200',
        'TOUCH:1:d:300:400;0:m:100:200',
        'TOUCH:0:m:120:220;1:u:300:400',
        'TOUCH:0:c:120:220'
      ].join('\r\n')
    );
    assert.equal(send('touch|10:d:100:200', 'touch|0:x:100:200', 'touch|0:d:-9999:0'), '');
  } finally {
    fs.rmSync(executable, { force: true });
    fs.rmdirSync(directory);
  }
});
