import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROOM_MODES,
  SIGNAL_METHODS,
  buildShareUrls,
  formatRoomHash,
  parseRoomHash,
} from '../room-links.js';

test('empty legacy room values remain empty for the caller to handle', () => {
  assert.deepEqual(parseRoomHash(''), { mode: 'home', roomId: '', clean: false, signal: '' });
  assert.deepEqual(parseRoomHash('#'), { mode: 'home', roomId: '', clean: false, signal: '' });
  assert.deepEqual(parseRoomHash('#push='), { mode: 'push', roomId: '', clean: false, signal: '' });
  assert.deepEqual(parseRoomHash('#file=&signal=tracker'), { mode: 'file', roomId: '', clean: false, signal: 'tracker' });
  assert.deepEqual(parseRoomHash('#view=&clean=1'), { mode: 'view', roomId: '', clean: true, signal: '' });
});

test('unknown routes and signals do not become room routes', () => {
  assert.deepEqual(parseRoomHash('#other=room&signal=bogus'), {
    mode: 'home', roomId: '', clean: false, signal: '',
  });
  assert.deepEqual(parseRoomHash('#view=room&signal=bogus'), {
    mode: 'view', roomId: 'room', clean: false, signal: '',
  });
});

test('legacy route precedence is push, then view, then file', () => {
  assert.equal(parseRoomHash('#file=old&view=middle&push=first').mode, 'push');
  assert.equal(parseRoomHash('#file=old&view=middle').mode, 'view');
  assert.equal(parseRoomHash('#file=only').mode, 'file');
});

test('unicode and reserved room tokens use legacy decode/encode semantics', () => {
  const roomId = '会议 / A&B?x=1#尾';
  const hash = formatRoomHash({ mode: 'view', roomId, clean: true, signal: 'mqtt' });
  assert.equal(hash, '#view=%E4%BC%9A%E8%AE%AE-%2F-a%26b%3Fx%3D1%23%E5%B0%BE&clean=1&signal=mqtt');
  assert.deepEqual(parseRoomHash(hash), {
    mode: 'view',
    roomId: '会议-/-a&b?x=1#尾',
    clean: true,
    signal: 'mqtt',
  });
  // URLSearchParams has always decoded '+' as a space in old hand-written URLs.
  assert.equal(parseRoomHash('#file=hello+world').roomId, 'hello-world');
});

test('format and parse round trip canonical room routes', () => {
  for (const mode of ROOM_MODES) {
    const clean = mode === 'view';
    for (const signal of ['', ...SIGNAL_METHODS]) {
      const hash = formatRoomHash({ mode, roomId: ' Room_Name ', clean, signal });
      assert.deepEqual(parseRoomHash(hash), {
        mode,
        roomId: 'room-name',
        clean,
        signal,
      });
    }
  }
  assert.equal(formatRoomHash({ mode: 'not-a-route', roomId: 'x' }), '#');
  assert.equal(formatRoomHash({ mode: 'view', roomId: 'x' }), '#view=x');
  assert.equal(formatRoomHash({ mode: 'view', roomId: 'x', signal: 'tracker' }), '#view=x&signal=tracker');
});

test('share links strip shell embed state and keep tracker legacy omission', () => {
  const urls = buildShareUrls('https://v.donz.si/index.html?embed=1&lang=zh#view=old', {
    roomId: ' Room_Name ',
    signal: 'tracker',
  });
  assert.deepEqual(urls, {
    chat: 'https://v.donz.si/index.html?lang=zh#file=room-name',
    push: 'https://v.donz.si/index.html?lang=zh#push=room-name',
    view: 'https://v.donz.si/index.html?lang=zh#view=room-name',
    obs: 'https://v.donz.si/index.html?lang=zh#view=room-name&clean=1',
  });
  for (const value of Object.values(urls)) {
    assert.equal(value.includes('embed'), false);
    assert.equal(value.includes('old'), false);
  }
});

test('share links explicitly carry non-tracker methods', () => {
  const urls = buildShareUrls('https://v.donz.si/', { roomId: 'room', signal: 'auto' });
  assert.equal(urls.chat, 'https://v.donz.si/#file=room&signal=auto');
  assert.equal(urls.push, 'https://v.donz.si/#push=room&signal=auto');
  assert.equal(urls.view, 'https://v.donz.si/#view=room&signal=auto');
  assert.equal(urls.obs, 'https://v.donz.si/#view=room&clean=1&signal=auto');
});
