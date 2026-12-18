import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extention/content.js', import.meta.url), 'utf8');
const entry = '  consumePendingSearchRequest();\n}\n';
assert.ok(source.endsWith(entry));

function fixture() {
  const accepted = [];
  class Frame {
    constructor(_video, { timestamp }) { this.timestamp = timestamp; }
    close() {}
  }
  const ctx = {
    console,
    window: { addEventListener() {} },
    document: { body: {}, addEventListener() {} },
    MutationObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: () => Promise.resolve() } },
    VideoFrame: Frame,
    WebSocket: { OPEN: 1 },
    performance: { now: () => 1 },
    setTimeout: () => 1,
    clearTimeout() {},
    accepted: (pts, key) => accepted.push([pts, key]),
  };
  const inject = `
  ENCODE.targetFps = 30;
  videoElement = { paused: false, playbackRate: 1, currentTime: 0, seeking: false,
    requestVideoFrameCallback: () => 1 };
  encoder = { state: 'configured', encodeQueueSize: 0,
    encode: (frame, flags) => accepted(frame.timestamp, flags.keyFrame) };
  globalThis.video = {
    callback: (mediaTime, now = 1500) => onVideoFrame(now, { mediaTime }),
    track: timestamp => encodeVideoFrame(new VideoFrame(null, { timestamp })),
    seeking: value => { videoElement.seeking = value; onPlaybackEvent({ type: value ? 'seeking' : 'seeked' }); },
    queue: size => { encoder.encodeQueueSize = size; },
  };
}`;
  runInNewContext(source.slice(0, -entry.length) + inject, ctx);
  return { ...ctx.video, accepted };
}

test('callback clock restarts on a natural wrap without changing the other player', () => {
  const a = fixture(), b = fixture();
  a.callback(20);
  b.callback(5);
  a.callback(20.04);
  a.callback(0.12);
  b.callback(5.04);
  a.callback(0.16);
  assert.deepEqual(a.accepted, [[20_000_000, true], [20_040_000, false], [120_000, true], [160_000, false]]);
  assert.deepEqual(b.accepted, [[5_000_000, true], [5_040_000, false]]);
});

test('explicit seek skips intermediate frames and keeps the new key frame through backpressure', () => {
  const a = fixture();
  a.callback(3);
  a.seeking(true);
  a.callback(4);
  a.seeking(false);
  a.queue(3);
  a.callback(4.04);
  a.queue(2);
  a.callback(4.08);
  a.callback(4.09);
  assert.deepEqual(a.accepted, [[3_000_000, true], [4_080_000, true]]);
});

test('changing the callback clock does not throttle against the previous clock', () => {
  const a = fixture();
  a.callback(10);
  a.callback(undefined, 2000);
  a.callback(undefined, 2040);
  a.callback(10.12);
  assert.deepEqual(a.accepted, [[10_000_000, true], [2_000_000, true], [2_040_000, false], [10_120_000, true]]);
});

test('track timestamp pacing is not reset by callback-only seek state', () => {
  const a = fixture();
  a.track(10_000_000);
  a.seeking(true);
  a.seeking(false);
  a.track(10_001_000);
  a.track(10_040_000);
  assert.deepEqual(a.accepted, [[10_000_000, true], [10_040_000, false]]);
});

function encoderFixture() {
  const checks = [];
  const configured = [];
  let selectedVideo;
  const encoders = [];
  const sent = [];
  const ctx = {
    console,
    document: { body: {}, addEventListener() {}, querySelector: () => selectedVideo },
    MutationObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: () => Promise.resolve() } },
    performance: { now: () => 1 },
    setTimeout: () => 1,
    clearTimeout() {},
    WebSocket: { OPEN: 1 },
    VideoEncoder: class {
      state = 'unconfigured';
      constructor({ output }) { this.output = output; encoders.push(this); }
      configure(config) { configured.push([encoders.indexOf(this), config.width]); this.state = 'configured'; }
      close() { this.state = 'closed'; }
    },
    selectVideo: video => { selectedVideo = video; },
    check: video => new Promise(resolve => checks.push(() => resolve({
      codec: 'avc1.42002A', width: video.videoWidth, height: 180,
    }))),
    socket: { readyState: 1, send: packet => sent.push(packet) },
  };
  ctx.window = { addEventListener() {}, VideoEncoder: ctx.VideoEncoder };
  const inject = `
  selectEncoderConfig = check;
  webSocket = socket;
  captureActive = true;
  globalThis.videoEncoding = {
    begin: (player, width) => {
      videoElement = { videoWidth: width, currentSrc: 'fixture-' + player, requestVideoFrameCallback: () => 1 };
      selectVideo(videoElement);
      lastVideoSrc = videoElement.currentSrc;
      currentCaptureId = 'capture-' + player;
      controlMediaId = 'media-' + player;
      currentPlayerId = player;
      return startEncoding();
    },
    replaceSource: (src = 'replacement-before-recapture') => { videoElement.currentSrc = src; },
    retire: () => { retireVideoSource(); encoder.close(); },
    optIn: () => { videoWatchSupported = true; announceVideoSource(); },
  };
}`;
  runInNewContext(source.slice(0, -entry.length) + inject, ctx);
  return { ...ctx.videoEncoding, checks, configured, encoders, sent };
}

test('slow support detection cannot configure the replacement encoder', async () => {
  const f = encoderFixture();
  const old = f.begin(1, 320);
  f.retire();
  const replacement = f.begin(2, 640);
  f.checks[1]();
  await replacement;
  f.checks[0]();
  await old;
  assert.deepEqual(f.configured, [[1, 640]]);
});

test('a late video chunk from a retired encoder cannot be labeled as the replacement player', async () => {
  const f = encoderFixture();
  const old = f.begin(1, 320);
  f.checks[0]();
  await old;
  f.retire();
  const replacement = f.begin(2, 640);
  f.checks[1]();
  await replacement;
  const chunk = { byteLength: 1, copyTo: dest => dest.set([1]), type: 'key', timestamp: 42 };
  f.encoders[0].output(chunk);
  f.encoders[1].output(chunk);
  const binary = f.sent.filter(packet => typeof packet !== 'string');
  assert.equal(binary.length, 1);
  assert.equal(new DataView(binary[0].buffer).getUint32(4, true), 2);
});

test('a late track frame is closed but never fed to a replacement encoder', async () => {
  const readers = [];
  const encoded = [];
  const closed = [];
  class MediaStreamTrackProcessor {
    constructor() {
      let deliver;
      const reader = {
        read: () => new Promise(resolve => { deliver = resolve; }),
        cancel: () => Promise.resolve(),
        releaseLock() {},
        emit: (timestamp) => deliver({
          done: false, value: { timestamp, close: () => closed.push(timestamp) },
        }),
      };
      readers.push(reader);
      this.readable = { getReader: () => reader };
    }
  }
  const ctx = {
    console, MediaStreamTrackProcessor,
    window: { MediaStreamTrackProcessor, addEventListener() {} },
    document: { body: {}, addEventListener() {} },
    MutationObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} } } },
    encoded: (label, timestamp) => encoded.push([label, timestamp]),
  };
  const inject = `
  globalThis.startTrack = label => {
    videoTrack = {};
    encoder = { state: 'configured', encodeQueueSize: 0,
      encode: frame => encoded(label, frame.timestamp) };
    startTrackProcessor();
  };
}`;
  runInNewContext(source.slice(0, -entry.length) + inject, ctx);
  ctx.startTrack('old');
  ctx.startTrack('new');
  readers[0].emit(10_000_000);
  await new Promise(setImmediate);
  readers[1].emit(20_000_000);
  await new Promise(setImmediate);
  assert.deepEqual(encoded, [['new', 20_000_000]]);
  assert.deepEqual(closed, [10_000_000, 20_000_000]);
});

test('scoped announcements begin only after Agent opt-in and end before retiring the encoder', async () => {
  const f = encoderFixture();
  const capture = f.begin(1, 320);
  f.checks[0]();
  await capture;
  const notices = () => f.sent.filter(entry => typeof entry === 'string')
    .map(entry => JSON.parse(entry)).filter(entry => entry.type === 'video-source-v1');
  assert.equal(notices().length, 0);
  f.optIn();
  f.optIn();
  assert.deepEqual(notices().map(entry => [entry.playerId, entry.state]), [[1, 'start']]);
  f.retire();
  const second = f.begin(2, 640);
  f.checks[1]();
  await second;
  assert.deepEqual(notices().map(entry => [entry.playerId, entry.state]),
    [[1, 'start'], [1, 'stop'], [2, 'start']]);
});


test('a replacement source retires its old video watch before another encoded packet', async () => {
  const f = encoderFixture();
  const old = f.begin(1, 320);
  f.checks[0]();
  await old;
  f.optIn();
  const frame = { byteLength: 1, copyTo: dest => dest.set([1]), type: 'key', timestamp: 42 };
  const notices = () => f.sent.filter(packet => typeof packet === 'string').map(packet => JSON.parse(packet))
    .filter(m => m.type === 'video-source-v1').map(m => [m.playerId, m.state]);
  const pixels = () => f.sent.filter(packet => typeof packet !== 'string');
  f.encoders[0].output(frame);
  assert.equal(pixels().length, 1);
  f.replaceSource();
  f.encoders[0].output(frame);
  f.optIn();
  f.encoders[0].output(frame);
  f.replaceSource('fixture-1');
  f.optIn();
  f.encoders[0].output(frame);
  assert.deepEqual(notices(), [[1, 'start'], [1, 'stop']]);
  assert.equal(pixels().length, 1, 'replacement packets cannot use the old watch');

  f.retire();
  const fresh = f.begin(1, 640);
  f.checks[1]();
  await fresh;
  f.encoders[1].output(frame);
  assert.deepEqual(notices(), [[1, 'start'], [1, 'stop'], [1, 'start']]);
  assert.equal(pixels().length, 2);
});
