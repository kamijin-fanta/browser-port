import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extention/content.js', import.meta.url), 'utf8');
const entry = '  consumePendingSearchRequest();\n}';

function fixture() {
  const events = new Map();
  const messages = [];
  const frames = [];
  const delayed = [];
  let listener, starts = 0, closes = 0, tracksStopped = 0;
  const video = {
    readyState: 4, currentSrc: 'a.mp4',
    addEventListener(type, handler) { if (type === 'loadeddata') delayed.push(handler); },
  };
  const socket = {
    readyState: 1,
    close() { closes++; this.readyState = 3; },
    send(data) { frames.push(JSON.parse(data)); },
  };
  const track = { stop() { tracksStopped++; } };
  const ctx = {
    video, socket, track, URL, performance, WebSocket: { OPEN: 1, CLOSED: 3 },
    location: { href: 'https://example.test/video' },
    started() { starts++; },
    window: { addEventListener(name, handler) { events.set(name, handler); } },
    document: { body: {}, querySelector: () => video, addEventListener() {} },
    MutationObserver: class { observe() {} },
    chrome: { runtime: {
      onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(msg) { messages.push(msg); },
    } },
  };
  assert.ok(source.endsWith(entry + '\n'));
  runInNewContext(source.slice(0, -entry.length - 1) + `
    globalThis.attachCapture = (id) => {
      captureActive = true;
      currentPlayerId = 1;
      currentCaptureId = id;
      controlMediaId = 'media-a';
      videoElement = video;
      lastVideoSrc = video.currentSrc;
      webSocket = socket;
      videoTrack = track;
      audioTrack = track;
      announcedVideoEncoder = {};
      nativeGrant = { token: 'grant-a' };
    };
    globalThis.waitForData = () => {
      videoElement = null;
      video.readyState = 1;
      return startCapture();
    };
    globalThis.instrumentStart = () => {
      startCapture = () => { started(); return true; };
    };
  }`, ctx);
  const request = (message) => {
    let response;
    listener(message, {}, x => { response = x; });
    return response;
  };
  return { ctx, events, messages, frames, delayed, video, request,
    starts: () => starts, closes: () => closes, tracksStopped: () => tracksStopped };
}

test('pagehide closes live transport and revokes its grant; pageshow never restarts it', () => {
  const f = fixture();
  f.ctx.attachCapture('old');
  f.events.get('pagehide')({ persisted: true });
  assert.deepEqual(f.frames, [
    { type: 'video-control-grant-v1', playerId: 1, token: null },
    { type: 'video-source-v1', playerId: 1, state: 'stop' },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.messages)), [
    { type: 'STREAM_STATUS', playerId: 1, captureId: 'old', status: 'document-hidden' },
  ]);
  assert.equal(f.closes(), 1);
  assert.equal(f.tracksStopped(), 2);
  f.events.get('pageshow')({ persisted: true });
  f.events.get('pagehide')({ persisted: true });
  assert.equal(f.messages.length, 1, 'no second capture was restored');
});

test('restoring a document invalidates its old prepare token and its delayed loadeddata', () => {
  const f = fixture();
  f.ctx.attachCapture('old');
  assert.equal(f.ctx.waitForData(), false);
  assert.equal(f.delayed.length, 1);
  f.video.readyState = 4;
  const prepare = id => f.request({ type: 'PREPARE_CAPTURE', captureId: id }).ok;
  const start = id => f.request({ type: 'START_CAPTURE', playerId: 1, captureId: id }).ok;
  assert.equal(prepare('before-cache'), true);
  f.events.get('pagehide')({ persisted: true });
  assert.equal(prepare('while-cached'), false);
  f.events.get('pageshow')({ persisted: true });
  f.ctx.instrumentStart();
  assert.equal(start('before-cache'), false, 'a new explicit prepare is needed');
  assert.equal(prepare('manual'), true);
  assert.equal(start('manual'), true);
  f.delayed[0]();
  assert.equal(f.starts(), 1, 'the previous capture cannot restart the new one');
  assert.equal(start('manual'), false, 'the prepare token is single-use');
});
