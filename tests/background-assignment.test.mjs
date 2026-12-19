import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extention/background.js', import.meta.url), 'utf8');
const popup = 'chrome-extension://fixture/popup.html';
const page = id => 'https://video.example/watch/' + id;
const activeTab = id => ({ id, url: page(id), status: 'complete' });
const tick = () => new Promise(setImmediate);

function fixture() {
  let listener, update, remove, selected = activeTab(11);
  const calls = [];
  const hook = {};
  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = Socket.CONNECTING;
  }
  const ctx = {
    console: { log() {}, warn() {} },
    crypto: { randomUUID },
    setInterval() {},
    setTimeout() {},
    clearTimeout() {},
    WebSocket: Socket,
    chrome: {
      storage: { local: { async get() { return {}; } } },
      runtime: {
        getURL: () => popup,
        onMessage: { addListener(fn) { listener = fn; } },
      },
      tabs: {
        query: async () => [selected],
        onRemoved: { addListener(fn) { remove = fn; } },
        onReplaced: { addListener() {} },
        onUpdated: { addListener(fn) { update = fn; } },
        async sendMessage(tabId, message, target) {
          calls.push([message.type, tabId, target?.documentId, message.captureId]);
          return hook.message?.(tabId, message, target) ?? { ok: true, mediaId: 'media-' + tabId };
        },
      },
      scripting: {
        async executeScript(request) {
          const { tabId } = request.target;
          assert.equal(request.target.frameIds.join(','), '0');
          calls.push(['inject', tabId]);
          return hook.inject?.(tabId) ?? [{ frameId: 0, documentId: 'doc-' + tabId }];
        },
      },
    },
  };
  runInNewContext(source, ctx);
  const request = (message, sender = { url: popup }) => new Promise(resolve => {
    if (!listener(message, sender, resolve)) resolve(undefined);
  });
  const assign = (id, player) => request({ type: 'ASSIGN_PLAYER', tabId: id, playerId: player, pageUrl: page(id) });
  const assignments = async () => (await request({ type: 'GET_STATUS' })).assignments;
  return { calls, hook, request, assign, assignments, update, remove, select: id => { selected = activeTab(id); } };
}

async function seeded() {
  const f = fixture();
  assert.equal((await f.assign(11, 1)).success, true);
  f.select(12);
  assert.equal((await f.assign(12, 2)).success, true);
  f.select(13);
  f.calls.length = 0;
  return f;
}

test('a permission or readiness failure preserves both old captures', async () => {
  for (const failure of ['script', 'ready', 'start']) {
    const f = await seeded();
    f.hook.inject = () => {
      if (failure === 'script') throw new Error('Cannot access contents');
    };
    f.hook.message = (_tab, m) => {
      if ((failure === 'ready' && m.type === 'PREPARE_CAPTURE')
          || (failure === 'start' && m.type === 'START_CAPTURE')) {
        return { ok: false };
      }
    };
    const r = await f.assign(13, 1);
    assert.equal(r.success, false);
    const state = await f.assignments();
    assert.equal(state[1].tabId, 11);
    assert.equal(state[2].tabId, 12);
    assert.deepEqual(f.calls.filter(([type, id]) => type === 'STOP_CAPTURE' && id !== 13), []);
  }
});

test('acknowledged handoff retires only the old targeted document', async () => {
  const f = await seeded();
  const old = (await f.assignments())[1];
  assert.equal((await f.assign(13, 1)).success, true);
  assert.deepEqual(f.calls.map(e => e.slice(0, 3)), [
    ['inject', 13], ['PREPARE_CAPTURE', 13, 'doc-13'],
    ['START_CAPTURE', 13, 'doc-13'], ['STOP_CAPTURE', 11, 'doc-11'],
  ]);
  assert.equal(f.calls[3][3], old.captureId);
  const state = await f.assignments();
  assert.equal(state[1].tabId, 13);
  assert.equal(state[2].tabId, 12);
  await f.request({ type: 'STREAM_STATUS', playerId: 1, captureId: old.captureId, status: 'error' },
    { tab: { id: 11 }, documentId: 'doc-11' });
  assert.equal((await f.assignments())[1].status, 'capturing');
  f.select(13);
  f.calls.length = 0;
  assert.equal((await f.assign(13, 3)).success, true);
  assert.deepEqual(f.calls.filter(([type]) => type === 'STOP_CAPTURE'), []);
  assert.equal((await f.assignments())[1].tabId, null);
  assert.equal((await f.assignments())[3].tabId, 13);
});

test('navigation during startup retires the attempted capture, not the old player', async () => {
  const f = await seeded();
  let release;
  f.hook.message = (_tab, m) => {
    if (m.type === 'START_CAPTURE') return new Promise(resolve => { release = resolve; });
  };
  const pending = f.assign(13, 1);
  await tick();
  assert.ok(release);
  f.update(13, { status: 'loading' });
  f.update(13, { status: 'complete' });
  release({ ok: true });
  assert.equal((await pending).success, false);
  assert.deepEqual(f.calls.filter(e => e[0] === 'STOP_CAPTURE').map(e => e.slice(0, 3)), [
    ['STOP_CAPTURE', 13, 'doc-13'],
  ]);
  const state = await f.assignments();
  assert.equal(state[1].tabId, 11);
  assert.equal(state[2].tabId, 12);
});

test('a changed active tab receives no startup and a page cannot request an assignment', async () => {
  const f = await seeded();
  f.hook.inject = () => { f.select(12); };
  assert.equal((await f.assign(13, 1)).success, false);
  assert.deepEqual(f.calls, [['inject', 13]]);
  assert.equal(await f.request({ type: 'ASSIGN_PLAYER', tabId: 12, playerId: 1 },
    { url: page(12), tab: { id: 12 } }), undefined);
  assert.equal((await f.assignments())[1].tabId, 11);
});

test('stopping an attempt while it waits cannot resurrect that player', async () => {
  const f = await seeded();
  let release;
  f.hook.message = (_tab, m) => {
    if (m.type === 'START_CAPTURE') return new Promise(resolve => { release = resolve; });
  };
  const pending = f.assign(13, 1);
  await tick();
  assert.ok(release);
  assert.equal((await f.request({ type: 'UNASSIGN_PLAYER', playerId: 1 })).success, true);
  release({ ok: true });
  assert.equal((await pending).success, false);
  const state = await f.assignments();
  assert.equal(state[1].tabId, null);
  assert.equal(state[2].tabId, 12);
});

test('toolbar controls are restricted to the reviewed tab, document and media', async () => {
  const f = await seeded();
  f.select(11);
  const rows = await f.assignments();
  const first = rows[1];
  const command = { type: 'CONTROL_PLAYER', playerId: 1, tabId: 11, pageUrl: page(11),
    captureId: first.captureId, mediaId: first.mediaId, action: 'seek', time: 62.5 };
  assert.equal((await f.request(command)).success, true);
  assert.deepEqual(f.calls[0], ['CONTROL_CAPTURE', 11, 'doc-11', first.captureId]);
  for (const wrong of [
    { mediaId: 'stale-media' }, { captureId: rows[2].captureId },
    { playerId: 2 }, { time: Infinity }, { action: 'toggle' },
  ]) assert.equal((await f.request({ ...command, ...wrong })).success, false);
  f.select(12);
  assert.equal((await f.request(command)).success, false);
  assert.equal(f.calls.length, 1);
  assert.equal(await f.request(command, { url: page(11), tab: { id: 11 } }), undefined);
});

test('native playback permission only comes from popup for the current exact assignment', async () => {
  const f = await seeded();
  const row = (await f.assignments())[1];
  const permit = { type: 'GRANT_NATIVE_PLAYER', allow: true, tabId: 11, pageUrl: page(11),
    playerId: 1, captureId: row.captureId, mediaId: row.mediaId };
  const grants = () => f.calls.filter(call => call[0] === 'GRANT_NATIVE_PLAYBACK');
  assert.equal(await f.request(permit, { url: page(11) }), undefined);
  assert.equal((await f.request(permit)).success, false, 'active tab is 13');
  f.select(11);
  assert.equal((await f.request({ ...permit, mediaId: 'retired' })).success, false);
  assert.equal((await f.request({ ...permit, allow: 'true' })).success, false);
  assert.equal(grants().length, 0);
  assert.equal((await f.request(permit)).success, true);
  assert.deepEqual(grants()[0], ['GRANT_NATIVE_PLAYBACK', 11, 'doc-11', row.captureId]);
});

test('only the matching pagehide retires a live assignment, leaving the other deck untouched', async () => {
  const f = await seeded();
  const a = (await f.assignments())[1];
  const b = (await f.assignments())[2];
  const report = { type: 'STREAM_STATUS', playerId: 1, captureId: a.captureId, status: 'document-hidden' };
  for (const sender of [{ tab: { id: 12 }, documentId: 'doc-11' }, { tab: { id: 11 }, documentId: 'old-doc' }]) {
    await f.request(report, sender);
    assert.equal((await f.assignments())[1].captureId, a.captureId);
  }
  await f.request(report, { tab: { id: 11 }, documentId: 'doc-11' });
  assert.equal((await f.assignments())[1].tabId, null);
  assert.equal((await f.assignments())[2].captureId, b.captureId);
  assert.deepEqual(f.calls, [], 'no stop is sent to a restored or unrelated document');

  f.select(11);
  assert.equal((await f.assign(11, 1)).success, true);
  const successor = (await f.assignments())[1];
  await f.request(report, { tab: { id: 11 }, documentId: 'doc-11' });
  assert.equal((await f.assignments())[1].captureId, successor.captureId);
  assert.equal((await f.assignments())[2].captureId, b.captureId);
});

test('a pagehide before the startup reply prevents a handoff to a retired document', async () => {
  const f = await seeded();
  let release;
  let captureId;
  f.hook.message = (_tab, m) => {
    if (m.type === 'START_CAPTURE') {
      captureId = m.captureId;
      return new Promise(resolve => { release = resolve; });
    }
  };
  const pending = f.assign(13, 1);
  await tick();
  assert.ok(captureId && release);
  await f.request({ type: 'STREAM_STATUS', playerId: 1, captureId, status: 'document-hidden' },
    { tab: { id: 13 }, documentId: 'doc-13' });
  release({ ok: true });
  assert.equal((await pending).success, false);
  assert.deepEqual(f.calls.filter(e => e[0] === 'STOP_CAPTURE'), [
    ['STOP_CAPTURE', 13, 'doc-13', captureId],
  ]);
  assert.equal((await f.assignments())[1].tabId, 11);
  assert.equal((await f.assignments())[2].tabId, 12);
});

test('a pending handoff blocks only its destination player and source tab', async () => {
  for (const sourceTab of [13, 12]) {
    const f = await seeded();
    const old = await f.assignments();
    let release;
    f.hook.message = (_tab, msg) => {
      if (msg.type === 'START_CAPTURE') return new Promise(resolve => { release = resolve; });
    };
    f.select(sourceTab);
    const pending = f.assign(sourceTab, 1);
    await tick();
    assert.ok(release);
    const control = async (id, tab) => {
      f.select(tab);
      return f.request({
        type: 'CONTROL_PLAYER', playerId: id, tabId: tab, pageUrl: page(tab),
        captureId: old[id].captureId, mediaId: old[id].mediaId, action: 'pause',
      });
    };
    try {
      assert.equal((await control(1, 11)).success, false, 'destination is pending');
      assert.equal((await control(2, 12)).success, sourceTab !== 12);
      assert.deepEqual(f.calls.filter(([type]) => type === 'CONTROL_CAPTURE').map(call => call.slice(0, 3)),
        sourceTab === 13 ? [['CONTROL_CAPTURE', 12, 'doc-12']] : []);
    } finally {
      release({ ok: true, mediaId: 'media-' + sourceTab });
      assert.equal((await pending).success, true);
    }
    const state = await f.assignments();
    assert.equal(state[1].tabId, sourceTab);
    assert.equal(state[2].tabId, sourceTab === 13 ? 12 : null);
  }
});

test('unassign cancels only a handoff involving the released player or source', async () => {
  for (const { source, unassign, completes } of [
    { source: 13, unassign: 2, completes: true },
    { source: 13, unassign: 1, completes: false },
    { source: 12, unassign: 2, completes: false },
  ]) {
    const f = await seeded();
    f.select(source);
    let release;
    f.hook.message = (_tab, m) => {
      if (m.type === 'START_CAPTURE') return new Promise(resolve => { release = resolve; });
    };
    const pending = f.assign(source, 1);
    await tick();
    assert.ok(release);
    const [, , , candidateId] = f.calls.find(([type]) => type === 'START_CAPTURE');
    let stopped;
    try {
      stopped = await f.request({ type: 'UNASSIGN_PLAYER', playerId: unassign });
    } finally {
      release({ ok: true, mediaId: 'media-' + source });
    }
    assert.equal(stopped.success, true);
    assert.equal((await pending).success, completes);
    const state = await f.assignments();
    assert.equal(state[1].tabId, completes ? source : unassign === 1 ? null : 11);
    assert.equal(state[2].tabId, unassign === 2 ? null : 12);
    const stops = f.calls.filter(([type]) => type === 'STOP_CAPTURE');
    assert.equal(stops.some(([, , , id]) => id === candidateId), !completes);
  }
});
