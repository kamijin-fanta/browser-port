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
    chrome: { runtime: { onMessage: { addListener() {} } } },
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
