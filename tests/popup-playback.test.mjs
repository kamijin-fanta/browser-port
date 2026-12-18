import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('toolbar seek accepts clock time without accepting ambiguous or unbounded input', () => {
  const ctx = {
    document: { getElementById() {}, querySelectorAll: () => [] },
    chrome: { tabs: { query: () => new Promise(() => {}) } },
  };
  runInNewContext(read('../extention/popup.js'), ctx);
  for (const [text, expected] of [['0', 0], ['1:02.50', 62.5], ['1:02:03.250', 3723.25], ['604800', 604800]]) {
    assert.equal(ctx.parseSeekPosition(text), expected);
  }
  for (const text of ['', '1:62', '1:2:3', '0x20', '1e2', '-1', '604800.001', '2.0001']) {
    assert.equal(ctx.parseSeekPosition(text), null, text);
  }
});

test('toolbar seek changes only the pinned media and never starts playback', async () => {
  const source = read('../extention/content.js');
  const entry = '  consumePendingSearchRequest();\n}';
  assert.ok(source.endsWith(entry + '\n'));
  let plays = 0, pauses = 0;
  const location = { href: 'https://video.example/a' };
  const tab = {
    currentTime: 5, currentSrc: 'a.mp4', duration: 90,
    seekable: { length: 1, start: () => 1, end: () => 85 },
    play: async () => { plays++; },
    pause: () => { pauses++; },
  };
  const ctx = {
    tab,
    location,
    window: { addEventListener() {} },
    document: { body: {}, addEventListener() {}, querySelector: () => tab },
    MutationObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} } } },
  };
  const inject = `
    captureActive = true;
    currentCaptureId = 'cap-a';
    controlMediaId = 'media-a';
    videoElement = tab;
    lastVideoSrc = tab.currentSrc;
    globalThis.control = toolbarPlayback;
  }`;
  runInNewContext(source.slice(0, -entry.length - 1) + inject, ctx);
  const command = { captureId: 'cap-a', mediaId: 'media-a', pageUrl: location.href, action: 'seek', time: 62.5 };
  assert.equal((await ctx.control(command)).ok, true);
  assert.equal(tab.currentTime, 62.5);
  assert.equal(plays, 0);
  assert.equal((await ctx.control({ ...command, time: 89 })).notSeekable, true);
  assert.equal((await ctx.control({ ...command, action: 'pause' })).ok, true);
  assert.equal(pauses, 1);
  tab.currentSrc = 'new.mp4';
  assert.equal((await ctx.control({ ...command, action: 'play' })).ok, false);
  assert.equal(plays, 0);
});

test('native transport requires opt-in, exact tab media and fresh commands', async () => {
  const source = read('../extention/content.js');
  const entry = '  consumePendingSearchRequest();\n}';
  const location = { href: 'https://video.example/a' };
  const frames = [];
  let plays = 0, pauses = 0, finishPlay;
  const tab = {
    currentTime: 5, currentSrc: 'x.mp4', duration: 90,
    seekable: { length: 1, start: () => 1, end: () => 85 },
    play: () => { plays++; return new Promise(resolve => { finishPlay = resolve; }); },
    pause: () => { pauses++; },
  };
  const socket = { readyState: 1, send: data => frames.push(JSON.parse(data)) };
  const ctx = {
    tab, socket, location, URL, WebSocket: { OPEN: 1 },
    crypto: { randomUUID: () => '10000000-0000-4000-8000-000000000001' },
    window: { addEventListener() {} },
    document: { body: {}, addEventListener() {}, querySelector: () => tab },
    MutationObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} } } },
  };
  runInNewContext(source.slice(0, -entry.length - 1) + `
    captureActive = true;
    currentPlayerId = 1;
    currentCaptureId = 'cap-a';
    controlMediaId = 'media-a';
    videoElement = tab;
    lastVideoSrc = tab.currentSrc;
    webSocket = socket;
    announcedVideoEncoder = {};
    nativePlaybackSupported = true;
    globalThis.grant = setNativeGrant;
    globalThis.command = receiveNativePlayback;
    globalThis.useRelay = url => CONFIG.WS_URL = url;
  }`, ctx);
  const target = { captureId: 'cap-a', mediaId: 'media-a', pageUrl: location.href };
  const command = { playerId: 1, token: ctx.crypto.randomUUID(), requestId: '1',
    expiresMs: Date.now() + 2000, action: 'pause' };
  await ctx.command(command, socket);
  assert.equal(pauses, 0, 'no implicit grant');
  ctx.useRelay('ws://192.168.1.1:1844');
  assert.equal(ctx.grant({ ...target, allow: true }).ok, false, 'remote relay is ineligible');
  ctx.useRelay('ws://127.0.0.1:1844');
  assert.equal(ctx.grant({ ...target, allow: true }).ok, true);
  assert.equal(frames[0].type, 'video-control-grant-v1');
  await ctx.command({ ...command, playerId: 2 }, socket);
  await ctx.command({ ...command, expiresMs: Date.now() - 1 }, socket);
  await ctx.command(command, { ...socket });
  assert.equal(pauses, 0);
  await ctx.command(command, socket);
  assert.equal(pauses, 1);
  assert.equal(frames.at(-1).status, 'accepted');
  await ctx.command({ ...command, action: 'seek', time: 89 }, socket);
  assert.equal(frames.at(-1).status, 'not-seekable');
  await ctx.command({ ...command, action: 'seek', time: 62.5 }, socket);
  assert.equal(tab.currentTime, 62.5);
  assert.equal(plays, 0);
  const pending = ctx.command({ ...command, action: 'play' }, socket);
  assert.equal(plays, 1);
  await ctx.command(command, socket);
  assert.equal(pauses, 1, 'second command cannot overlap a pending play');
  const count = frames.length;
  location.href += '?new=1';
  finishPlay();
  await pending;
  assert.equal(frames.length, count, 'late play resolution cannot confirm a different media');
  await ctx.command(command, socket);
  assert.equal(pauses, 1);
  assert.equal(ctx.grant({ ...target, pageUrl: location.href, allow: false }).ok, true);
  assert.equal(frames.at(-1).token, null);
});
