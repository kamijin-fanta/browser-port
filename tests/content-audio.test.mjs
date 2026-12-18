import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extention/content.js', import.meta.url), 'utf8');
const entry = '  consumePendingSearchRequest();\n}';
assert.ok(source.endsWith(entry + '\n'));

function fixture() {
  const readers = [];
  const packets = [];
  const audioNode = { connect() {}, disconnect() {} };
  class AudioContext {
    state = 'running';
    createMediaStreamSource() { return audioNode; }
    createScriptProcessor() { return { ...audioNode }; }
    createMediaStreamDestination() { return audioNode; }
  }
  class MediaStreamTrackProcessor {
    constructor() {
      let deliver;
      const reader = {
        read: () => new Promise(resolve => { deliver = resolve; }),
        cancel: () => Promise.resolve(),
        releaseLock() {},
        deliver: value => deliver({ done: false, value }),
      };
      readers.push(reader);
      this.readable = { getReader: () => reader };
    }
  }
  const ctx = {
    console,
    window: { AudioContext, MediaStreamTrackProcessor, addEventListener() {} },
    document: { body: {}, addEventListener() {} },
    MutationObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} } } },
    MediaStreamTrackProcessor,
    WebSocket: { OPEN: 1 },
    performance: { now: () => 1 },
    setTimeout: () => 1,
    clearTimeout() {},
    socket: { readyState: 1, send: packet => packets.push(new DataView(packet).getUint16(26, true)) },
  };
  const inject = `
  videoElement = { paused: false, playbackRate: 1, currentTime: 3, captureStream() {} };
  mediaStream = { getAudioTracks: () => [{}] };
  webSocket = socket;
  currentPlayerId = 1;
  globalThis.audio = {
    available: () => { audioTrack = { readyState: 'live' }; },
    start: startAudioCapture,
    stop: stopAudioCapture,
    activeNode: () => audioProcessorNode,
    callback: onAudioProcess,
  };
}`;
  runInNewContext(source.slice(0, -entry.length - 1) + inject, ctx);
  return { ...ctx.audio, packets, readers };
}

test('a late track cannot start alongside the active Web Audio graph', () => {
  const f = fixture();
  f.start();
  const node = f.activeNode();
  assert.ok(node);
  f.available();
  f.start();
  assert.equal(f.activeNode(), node);
  assert.equal(f.readers.length, 0);
  const inputBuffer = { length: 2, numberOfChannels: 1, getChannelData: () => [0.1, -0.1], sampleRate: 44100 };
  f.callback({ currentTarget: {}, inputBuffer });
  f.callback({ currentTarget: node, inputBuffer });
  assert.deepEqual(f.packets, [2]);
});

test('a replaced track closes its late audio without sending it', async () => {
  const f = fixture();
  f.available();
  f.start();
  f.stop();
  f.start();
  assert.equal(f.readers.length, 2);
  const accepted = [];
  const frame = label => ({
    numberOfFrames: 2,
    numberOfChannels: 1,
    sampleRate: 44100,
    copyTo: dest => dest.set([0.1, 0.2]),
    close: () => accepted.push(label),
  });
  f.readers[0].deliver(frame('old closed'));
  await new Promise(setImmediate);
  assert.deepEqual(f.packets, []);
  f.readers[1].deliver(frame('new closed'));
  await new Promise(setImmediate);
  assert.deepEqual(accepted, ['old closed', 'new closed']);
  assert.deepEqual(f.packets, [2]);
});
