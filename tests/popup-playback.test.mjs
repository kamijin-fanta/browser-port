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
