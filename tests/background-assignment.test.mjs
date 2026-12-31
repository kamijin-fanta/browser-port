import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';

const source = readFileSync(new URL('../extention/background.js', import.meta.url), 'utf8');
const popup = 'chrome-extension://fixture/popup.html';
const page = id => 'https://video.example/watch/' + id;
const activeTab = id => ({ id, url: page(id), status: 'complete', windowId: id + 100 });
const tick = () => new Promise(setImmediate);

function fixture({ nativeAddress = null, grantTimers = false, assignmentTimeouts = false, forceLegacyBase64 = false } = {}) {
  let listener, update, remove, connect, selected = activeTab(11), legacyDecodes=0;
  const calls = [], diagnostics = [];
  const sockets = [];
  const hook = {};
  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = Socket.CONNECTING;
    sent = [];
    bufferedAmount = 0;
    constructor(url) { this.url = url; sockets.push(this); }
    open() { this.readyState = Socket.OPEN; this.onopen?.(); }
    close() { this.readyState = Socket.CLOSED; this.onclose?.(); }
    send(data) { this.sent.push(data); }
  }
  class NativeSocket extends WebSocket {
    constructor(url) { super(url); sockets.push(this); }
  }
  const ctx = {
    console: { log() {}, warn() {}, debug:(...args)=>diagnostics.push(args) },
    crypto: { randomUUID }, URL, performance, atob: value => { legacyDecodes++; return atob(value); },
    setInterval() {},
    setTimeout(fn, ms) {
      if (assignmentTimeouts && ms >= 1000) return setTimeout(fn, 25);
      if (grantTimers && ms <= 150) return setTimeout(fn, ms);
    },
    clearTimeout(timer) { if (grantTimers || assignmentTimeouts) clearTimeout(timer); },
    WebSocket: nativeAddress ? NativeSocket : Socket,
    chrome: {
      storage: { local: { async get() { return nativeAddress ? { browserPortSettings: { wsUrl: nativeAddress, extensionRelay: true } } : {}; }, async set() {} } },
      runtime: {
        id: 'fixture', getURL: () => popup,
        onConnect: { addListener(fn) { connect = fn; } },
        onMessage: { addListener(fn) { listener = fn; } },
      },
      tabs: {
        query: async () => hook.query?.() ?? [selected],
        async get(tabId) {
          calls.push(['get-tab', tabId]);
          return hook.getTab?.(tabId) ?? activeTab(tabId);
        },
        async update(tabId, changes) {
          assert.deepEqual(JSON.parse(JSON.stringify(changes)), { active: true });
          calls.push(['activate-tab', tabId]);
          selected = activeTab(tabId);
          return hook.updateTab?.(tabId) ?? { ...selected, active: true };
        },
        onRemoved: { addListener(fn) { remove = fn; } },
        onReplaced: { addListener() {} },
        onUpdated: { addListener(fn) { update = fn; } },
        async sendMessage(tabId, message, target) {
          calls.push([message.type, tabId, target?.documentId, message.captureId]);
          return hook.message?.(tabId, message, target) ?? { ok: true, mediaId: 'media-' + tabId,
            ...(message.type === 'PREPARE_CAPTURE' ? {captureDeadlineMs: message.captureDeadlineMs} : {}) };
        },
      },
      windows: {
        async update(windowId, changes) {
          assert.deepEqual(JSON.parse(JSON.stringify(changes)), { focused: true });
          calls.push(['focus-window', windowId]);
          return { id: windowId, focused: true };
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
  runInNewContext((forceLegacyBase64 ? 'delete Uint8Array.fromBase64;\n' : '') + source
    + '\nglobalThis.nativeDecodeAvailable = typeof Uint8Array.fromBase64 === "function";', ctx);
  const request = (message, sender = { url: popup }) => new Promise(resolve => {
    if (!listener(message, sender, resolve)) resolve(undefined);
  });
  const assign = (id, player) => request({ type: 'ASSIGN_PLAYER', tabId: id, playerId: player, pageUrl: page(id) });
  const assignments = async () => (await request({ type: 'GET_STATUS' })).assignments;
  const openPort = (row, sender = {}, name = 'browserport-local-relay-v1:' + row.captureId) => {
    let message, disconnect;
    const port = {
      name,
      sender: { id: 'fixture', tab: { id: row.tabId }, documentId: row.documentId, frameId: 0, ...sender },
      posted: [], disconnected: false,
      onMessage: { addListener(fn) { message = fn; } },
      onDisconnect: { addListener(fn) { disconnect = fn; } },
      postMessage(data) { this.posted.push(data); this.toContent?.(JSON.parse(JSON.stringify(data))); },
      disconnect() { if (this.disconnected) return; this.disconnected = true; disconnect?.(); this.contentClosed?.(); },
      receive(data) { message?.(data); },
    };
    connect(port);
    return port;
  };
  return { calls, diagnostics, hook, request, assign, assignments, update, remove, sockets, openPort,
    nativeDecodeAvailable: ctx.nativeDecodeAvailable, legacyDecodes: () => legacyDecodes,
    select: id => { selected = activeTab(id); } };
}

async function seeded(options) {
  const f = fixture(options);
  assert.equal((await f.assign(11, 1)).success, true);
  f.select(12);
  assert.equal((await f.assign(12, 2)).success, true);
  f.select(13);
  f.calls.length = 0;
  return f;
}

const focusMessage = (playerId, row) => ({
  type: 'FOCUS_ASSIGNED_PLAYER', playerId, tabId: row.tabId,
  captureId: row.captureId, documentId: row.documentId,
});

test('toolbar returns to exact assigned capture without capture or playback actions', async () => {
  const f = await seeded();
  const rows = await f.assignments();
  const snapshot = JSON.stringify(rows);
  assert.equal((await f.request(focusMessage(1, rows[1]))).success, true);
  assert.deepEqual(f.calls, [['get-tab', 11], ['activate-tab', 11], ['focus-window', 111]]);
  assert.equal(JSON.stringify(await f.assignments()), snapshot);
  f.calls.length = 0;
  // An already selected capture can move to another browser window.
  f.hook.updateTab = id => ({ ...activeTab(id), active: true, windowId: 200 });
  assert.equal((await f.request(focusMessage(2, rows[2]))).success, true);
  assert.deepEqual(f.calls, [['get-tab', 12], ['activate-tab', 12], ['focus-window', 200]]);
  assert.equal(JSON.stringify(await f.assignments()), snapshot);
});

test('return to assigned tab rejects wrong sender, player, tab or capture identity', async () => {
  const f = await seeded();
  const rows = await f.assignments();
  const message = focusMessage(1, rows[1]);
  assert.equal(await f.request(message, { url: page(13) }), undefined);
  for (const wrong of [
    { playerId: 99 }, { playerId: '1' }, { tabId: 12 }, { captureId: rows[2].captureId },
    { documentId: rows[2].documentId }, { captureId: undefined }, { documentId: '' },
  ]) {
    assert.equal((await f.request({ ...message, ...wrong })).success, false);
  }
  assert.equal((await f.request(focusMessage(3, rows[3]))).success, false);
  assert.deepEqual(f.calls, []);
});

test('return to assigned tab fails closed on navigation, pending handoff, or missing tab', async () => {
  for (const mode of ['navigate', 'pending', 'missing', 'loading', 'update-fails', 'replaced-during-update']) {
    const f = await seeded();
    const rows = await f.assignments();
    const message = focusMessage(1, rows[1]);
    let release;
    if (mode === 'navigate') {
      f.hook.getTab = async id => { f.update(id, { status: 'loading' }); return activeTab(id); };
    } else if (mode === 'pending') {
      f.hook.inject = () => new Promise(resolve => { release = resolve; });
      const assign = f.assign(13, 1);
      await tick();
      assert.equal((await f.request(message)).success, false);
      release([{ frameId: 0, documentId: 'doc-13' }]);
      await assign;
      assert.ok(!f.calls.some(([type]) => ['get-tab', 'activate-tab', 'focus-window'].includes(type)));
      continue;
    } else if (mode === 'missing') {
      f.hook.getTab = () => { throw new Error('No tab'); };
    } else if (mode === 'loading') {
      f.hook.getTab = id => ({ ...activeTab(id), status: 'loading' });
    } else if (mode === 'update-fails') {
      f.hook.updateTab = () => { throw new Error('Tab closed'); };
    } else {
      f.hook.updateTab = async id => { f.remove(id); return { ...activeTab(id), active: true }; };
    }
    assert.equal((await f.request(message)).success, false, mode);
    assert.ok(!f.calls.some(([type]) => type === 'focus-window'), mode);
    if (!['update-fails', 'replaced-during-update'].includes(mode)) {
      assert.ok(!f.calls.some(([type]) => type === 'activate-tab'), mode);
    }
    assert.equal((await f.assignments())[2].captureId, rows[2].captureId);
  }
});

test('explicit combined assign grants only the initial ordinary local controls once after readiness',async()=>{
  const f=fixture({grantTimers:true});
  assert.equal((await f.assign(11,1)).success,true);
  assert.ok(!f.calls.some(([t])=>t==='NATIVE_PLAYBACK_READY'||t==='GRANT_NATIVE_PLAYBACK'));
  f.select(12);
  let polls=0; const grants=[];
  f.hook.message=(id,m,target)=>{
    if(m.type==='NATIVE_PLAYBACK_READY'){
      assert.equal(id,12);assert.equal(target.documentId,'doc-12');
      assert.equal(m.mediaId,'media-12');
      assert.ok(m.initialAssignmentDeadlineMs>Date.now());
      return {current:true,ready:++polls>=2};
    }
    if(m.type==='GRANT_NATIVE_PLAYBACK') {grants.push(m);return {ok:true};}
  };
  const result=await f.request({type:'ASSIGN_PLAYER',tabId:12,playerId:2,pageUrl:page(12),allowLocalPlayback:true});
  assert.equal(result.success,true);assert.equal(result.localPlayback,'allowed');assert.equal(polls,2);
  const rows=await f.assignments();
  assert.equal(rows[1].tabId,11);assert.equal(rows[2].tabId,12);
  assert.equal(grants.length,1);assert.equal(grants[0].captureId,rows[2].captureId);
  assert.equal(grants[0].mediaId,rows[2].mediaId);assert.equal(grants[0].allow,true);
  assert.equal(grants[0].allowRate,false);assert.equal(grants[0].allowLoop,false);
  assert.ok(grants[0].assignmentGrantRequest);
  assert.ok(!f.calls.some(([t])=>t==='CONTROL_CAPTURE'));
});

test('a combined assignment never transfers permission to an ad or changed media/active tab',async()=>{
  for(const kind of ['ad','resource','focus','invalid']){
    const f=fixture();
    f.hook.message=(id,m,target)=>{
      if(m.type==='START_CAPTURE'&&kind==='ad') return {ok:true,mediaId:null,waitingForAd:true};
      if(m.type==='NATIVE_PLAYBACK_READY'){
        if(kind==='resource'){
          void f.request({type:'STREAM_STATUS',playerId:1,captureId:m.captureId,mediaId:'different-media',status:'capturing'},
            {tab:{id},documentId:target.documentId});
        }
        if(kind==='focus') f.select(12);
        return {current:true,ready:true};
      }
      if(m.type==='GRANT_NATIVE_PLAYBACK') assert.fail('changed selection granted');
    };
    const result=await f.request({type:'ASSIGN_PLAYER',tabId:11,playerId:1,pageUrl:page(11),
      allowLocalPlayback:kind==='invalid'?'yes':true});
    if(kind==='invalid'){assert.equal(result.success,false);continue;}
    assert.equal(result.success,true);assert.equal(result.localPlayback,'not-granted');
    assert.ok(!f.calls.some(([t])=>t==='GRANT_NATIVE_PLAYBACK'));
  }
});

test('ambiguous combined grant is not retried and cleanup targets the exact attempt',async()=>{
  for(const mode of ['reply-lost','focus-changed']){
    const f=fixture();
    const grant=[];
    f.hook.message=(id,m)=>{
      if(m.type==='NATIVE_PLAYBACK_READY')return {current:true,ready:true};
      if(m.type==='GRANT_NATIVE_PLAYBACK'){
        grant.push(m);
        if(m.allow){
          if(mode==='focus-changed'){f.select(12);return {ok:true};}
          throw new Error('reply lost');
        }
        return {ok:true};
      }
    };
    const r=await f.request({type:'ASSIGN_PLAYER',tabId:11,playerId:1,pageUrl:page(11),allowLocalPlayback:true});
    assert.equal(r.success,true);assert.equal(r.localPlayback,'not-granted');
    assert.equal(grant.length,2);assert.equal(grant[0].allow,true);assert.equal(grant[1].allow,false);
    assert.equal(grant[0].assignmentGrantRequest,grant[1].assignmentGrantRequest);
    assert.equal(grant[0].captureId,grant[1].captureId);assert.equal(grant[0].mediaId,grant[1].mediaId);
  }
});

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

test('a stalled handoff API settles without replacing another deck or accepting a late reply', { timeout: 2000 }, async () => {
  for (const stage of ['query', 'inject', 'PREPARE_CAPTURE', 'START_CAPTURE']) {
    const f = await seeded({assignmentTimeouts: true});
    const old = JSON.parse(JSON.stringify(await f.assignments()));
    let release;
    const delayed = () => new Promise(resolve => {release = resolve;});
    if (stage === 'query') f.hook.query = delayed;
    else if (stage === 'inject') f.hook.inject = delayed;
    else f.hook.message = (_id,m) => m.type === stage ? delayed() : undefined;
    const attempt = await f.assign(13, 1);
    assert.equal(attempt.success, false, stage);
    assert.ok(release, stage);
    assert.deepEqual(JSON.parse(JSON.stringify(await f.assignments())), old, stage);
    assert.equal(f.calls.filter(([type])=>type === 'START_CAPTURE').length, stage === 'START_CAPTURE' ? 1 : 0, stage);
    assert.equal(f.calls.filter(([type,id])=>type==='STOP_CAPTURE' && id!==13).length,0, stage);
    delete f.hook.query;delete f.hook.inject;delete f.hook.message;
    f.select(14);
    assert.equal((await f.assign(14,3)).success,true,stage);
    release({ok:true,mediaId:'late'});
    await tick();
    const rows=await f.assignments();
    assert.equal(rows[1].captureId,old[1].captureId,stage);
    assert.equal(rows[2].captureId,old[2].captureId,stage);
    assert.equal(rows[3].tabId,14,stage);
  }
});

test('an old content script cannot acknowledge deadline support or start an assignment', async () => {
  const f=await seeded();
  f.hook.message=(_id,m)=>m.type==='PREPARE_CAPTURE'?{ok:true}:undefined;
  assert.equal((await f.assign(13,1)).success,false);
  assert.ok(!f.calls.some(([type])=>type==='START_CAPTURE'));
  assert.equal((await f.assignments())[1].tabId,11);
});

test('ambiguous same-document replacement retires only the affected old assignment', {timeout:2000},async()=>{
  const f=await relaySeeded({assignmentTimeouts:true});
  const old=await f.assignments();
  const a=f.openPort(old[1]), b=f.openPort(old[2]);
  let candidate,release;
  f.select(11);
  f.hook.message=(id,m,dst)=>{
    if(m.type==='START_CAPTURE'){
      candidate=f.openPort({tabId:id,documentId:dst.documentId,captureId:m.captureId});
      return new Promise(resolve=>{release=resolve;});
    }
  };
  const count=f.sockets.length;
  assert.equal((await f.assign(11,3)).success,false);
  assert.equal(candidate.disconnected,true);
  assert.equal(a.disconnected,true);
  assert.equal(b.disconnected,false);
  assert.equal(f.sockets.length,count,'candidate must not activate');
  const rows=await f.assignments();
  assert.equal(rows[1].tabId,null);
  assert.equal(rows[3].tabId,null);
  assert.equal(rows[2].captureId,old[2].captureId);
  const stops=f.calls.filter(([type])=>type==='STOP_CAPTURE');
  assert.equal(stops.length,2);
  assert.ok(stops.every(([,id,doc])=>id===11&&doc==='doc-11'));
  release({ok:true,mediaId:'late'});
  await tick();
  assert.equal((await f.assignments())[3].tabId,null);
  assert.equal(f.sockets.length,count);
});

test('an explicit failure after replacing a capture retires only the named old capture',async()=>{
  const f=await seeded();
  const a=(await f.assignments())[1];
  f.select(11);
  f.hook.message=(_id,m)=>m.type==='START_CAPTURE'?{ok:false,replacedCaptureId:a.captureId}:undefined;
  assert.equal((await f.assign(11,3)).success,false);
  assert.equal((await f.assignments())[1].tabId,null);
  assert.equal((await f.assignments())[2].tabId,12);
});

test('a stalled old-document STOP does not hold the new assignment, and reports an unconfirmed stop', {timeout:2000},async()=>{
  const f=await seeded({assignmentTimeouts:true});
  let release;
  f.hook.message=(id,m)=>m.type==='STOP_CAPTURE'&&id===11?new Promise(resolve=>{release=resolve;}):undefined;
  const r=await f.assign(13,1);
  assert.equal(r.success,true);
  assert.equal(typeof r.warning,'string');
  assert.ok(release);
  assert.equal((await f.assignments())[1].tabId,13);
  f.select(14);
  assert.equal((await f.assign(14,3)).success,true);
  release({ok:true});await tick();
  assert.equal((await f.assignments())[3].tabId,14);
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
  assert.equal((await f.request({...permit, allowRate:'true'})).success,false);
  assert.equal((await f.request({...permit, allow:false, allowRate:true})).success,false);
  let forwarded;
  f.hook.message=(_tab,m)=>{if(m.type==='GRANT_NATIVE_PLAYBACK') forwarded=m;return {ok:true};};
  assert.equal((await f.request({...permit,allowRate:true})).success,true);
  assert.equal(forwarded.allowRate,true);
  assert.equal(forwarded.mediaId,row.mediaId);
  assert.equal((await f.request({...permit,allowRate:false})).success,true);
  assert.equal(forwarded.allowRate,false);
  assert.equal((await f.request({...permit,allowLoop:'true'})).success,false);
  assert.equal((await f.request({...permit,allow:false,allowLoop:true})).success,false);
  assert.equal((await f.request({...permit,allowRate:true,allowLoop:true})).success,true);
  assert.equal(forwarded.allowLoop,true);
  assert.equal(forwarded.allowRate,true);
  assert.equal(forwarded.mediaId,row.mediaId);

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


const relayText = (seq, type, playerId) => ({
  seq, kind: 'text', data: JSON.stringify({ type, playerId }),
});
const relayBinary = (seq, player, kind = 1) => {
  const bytes = Buffer.alloc(24);
  bytes[0] = kind; bytes[1] = 1;
  bytes.writeUInt32LE(player, 4);
  bytes.writeUInt32LE(4, 16);
  bytes.writeUInt32LE(0x12345678, 20);
  return { seq, kind: 'binary', data: bytes.toString('base64') };
};

async function relaySeeded(options) {
  const f = await seeded(options);
  assert.equal((await f.request({ type: 'SAVE_SETTINGS', settings: { extensionRelay: true } })).success, true);
  return f;
}

test('extension relay is opt-in and rejects remote or unauthenticated settings', async () => {
  const f = await seeded();
  const row = (await f.assignments())[1];
  assert.equal(f.openPort(row).disconnected, true);
  for (const wsUrl of ['ws://example.test:1844', 'wss://127.0.0.1:1844',
    'ws://127.0.0.1.example.test:1844', 'ws://a:b@127.0.0.1:1844', 'ws://127.0.0.1:1844?target=x', 'ws://127.0.0.1:1844/audio-watch-v1']) {
    assert.equal((await f.request({ type: 'SAVE_SETTINGS', settings: { extensionRelay: true, wsUrl } })).success, false);
  }
  assert.equal(await f.request({ type: 'SAVE_SETTINGS', settings: { extensionRelay: true } },
    { url: page(11), tab: { id: 11 } }), undefined);
  assert.equal(f.openPort(row).disconnected, true);
  assert.equal((await f.request({ type: 'SAVE_SETTINGS', settings: { extensionRelay: true, wsUrl: 'ws://[::1]:1845' } })).success, true);
  const p = f.openPort(row);
  assert.equal(p.disconnected, false);
  assert.equal(f.sockets.at(-1).url, 'ws://[::1]:1845');
});

test('extension relay preserves binary packets and separate A/B lifetimes', async () => {
  const f = await relaySeeded();
  const rows = await f.assignments();
  for (const sender of [{ id: 'other-extension' }, { frameId: 1 }, { documentId: 'old' }, { tab: { id: 12 } }]) {
    assert.equal(f.openPort(rows[1], sender).disconnected, true);
  }
  assert.equal(f.openPort(rows[1], {}, 'browserport-local-relay-v1:retired').disconnected, true);
  const a = f.openPort(rows[1]); const sa = f.sockets.at(-1);
  const b = f.openPort(rows[2]); const sb = f.sockets.at(-1);
  assert.equal(f.openPort(rows[1]).disconnected, true, 'duplicate port cannot replace the active one');
  sa.open(); sb.open();
  assert.equal(a.posted[0].kind, 'open');
  a.receive({ seq: 1, kind: 'text', data: JSON.stringify({ type: 'hello', role: 'browser-port-extension', protocolVersion: 1 }) });
  a.receive(relayText(2, 'register', 1));
  b.receive(relayText(1, 'register', 2));
  const frame = relayBinary(3, 1);
  a.receive(frame);
  const audio = relayBinary(2, 2, 2);
  b.receive(audio);
  assert.deepEqual(Buffer.from(sa.sent[2]), Buffer.from(frame.data, 'base64'));
  assert.deepEqual(Buffer.from(sb.sent[1]), Buffer.from(audio.data, 'base64'));
  assert.equal(a.posted.at(-1).seq, 3);
  const command = JSON.stringify({ type: 'video-control-command-v1', playerId: 2, token: 'fresh' });
  sb.onmessage({ data: command });
  assert.equal(b.posted.at(-1).data, command);
  const oldMessage = sa.onmessage;
  assert.equal((await f.request({ type: 'UNASSIGN_PLAYER', playerId: 1 })).success, true);
  assert.equal(a.disconnected, true);
  assert.equal(sa.readyState, 3);
  assert.equal(b.disconnected, false);
  const count = a.posted.length;
  oldMessage({ data: 'stale' });
  assert.equal(a.posted.length, count);
  b.receive(relayText(3, 'playback', 2));
  assert.equal(sb.sent.length, 3);
  assert.equal(f.openPort(rows[1]).disconnected, true, 'retired capture cannot reconnect');
});

test('relay decodes padded packets exactly in native and legacy modes without bypassing identity checks', async () => {
  for (const forceLegacyBase64 of [true,false]) {
    const f=await relaySeeded({forceLegacyBase64});
    const row=(await f.assignments())[1], port=f.openPort(row), socket=f.sockets.at(-1);
    socket.open();
    for(const [i,length] of [1,2,3,62500].entries()){
      const bytes=Buffer.alloc(20+length);
      bytes[0]=1;bytes[1]=1;bytes.writeUInt32LE(1,4);bytes.writeUInt32LE(length,16);
      for(let j=20;j<bytes.length;j++) bytes[j]=(j*13)&255;
      port.receive({seq:i+1,kind:'binary',data:bytes.toString('base64')});
      assert.deepEqual(Buffer.from(socket.sent.at(-1)),bytes);
    }
    assert.equal(f.legacyDecodes(),f.nativeDecodeAvailable?0:4);
    assert.equal(port.disconnected,false);
    const invalid=relayBinary(5,2);
    port.receive(invalid);
    assert.equal(port.disconnected,true);
    assert.equal(socket.sent.length,4,'a valid binary encoding cannot bypass the pinned player');
  }
});

test('native relay decoder never falls back to lenient decoding of an incomplete final chunk', async () => {
  const f=await relaySeeded();
  if (!f.nativeDecodeAvailable) return;
  const row=(await f.assignments())[1], port=f.openPort(row), socket=f.sockets.at(-1);
  socket.open();
  const bytes=Buffer.alloc(22);
  bytes[0]=1;bytes[1]=1;bytes.writeUInt32LE(1,4);bytes.writeUInt32LE(2,16);
  port.receive({seq:1,kind:'binary',data:bytes.toString('base64').replace(/=+$/,'')});
  assert.equal(port.disconnected,true);
  assert.equal(socket.sent.length,0);
  assert.equal(f.legacyDecodes(),0);
});

test('relay rejects wrong-player, invalid, out-of-order and buffered packets instead of dropping a frame', async () => {
  for (const [fault, prepare] of [
    [relayText(1, 'register', 2)],
    [relayText(1, 'other-command', 1)],
    [relayBinary(1, 2)],
    [{ seq: 1, kind: 'binary', data: 'garbage' }],
    [relayText(2, 'register', 1)],
    [relayBinary(1, 1), socket => { socket.bufferedAmount = 8 * 1024 * 1024; }],
  ]) {
    const f = await relaySeeded();
    const p = f.openPort((await f.assignments())[1]);
    const sock = f.sockets.at(-1); sock.open();
    prepare?.(sock);
    p.receive(fault);
    assert.equal(p.disconnected, true);
    assert.equal(sock.sent.length, 0);
  }
});

test('worker queue overload, protocol error and remote socket loss have distinct closed reasons', async () => {
  for(const fault of ['worker-queue-limit','unexpected-sequence','invalid-packet','socket-closed','socket-error','assignment-retired','port-disconnected']){
    const f=await relaySeeded();
    const rows=await f.assignments();
    const a=f.openPort(rows[1]), sa=f.sockets.at(-1);
    const b=f.openPort(rows[2]), sb=f.sockets.at(-1);
    sa.open();sb.open();
    if(fault==='worker-queue-limit'){sa.bufferedAmount=8*1024*1024;a.receive(relayBinary(1,1));}
    if(fault==='unexpected-sequence')a.receive(relayBinary(2,1));
    if(fault==='invalid-packet')a.receive(relayBinary(1,2));
    if(fault==='socket-closed')sa.close();
    if(fault==='socket-error')sa.onerror();
    if(fault==='assignment-retired')await f.request({type:'UNASSIGN_PLAYER',playerId:1});
    if(fault==='port-disconnected')a.disconnect();
    assert.equal(a.disconnected,true);
    assert.equal(sa.readyState,3);
    assert.equal(sa.sent.length,0);
    a.disconnect();
    assert.deepEqual(f.diagnostics,[['[BrowserPort] Worker relay closed:',fault]]);
    assert.equal(b.disconnected,false);
    b.receive(relayBinary(1,2));
    assert.equal(sb.sent.length,1);
  }
});

test('failed pending handoff closes its own relay, settings and navigation revoke existing ports', async () => {
  const f = await relaySeeded();
  const rows = await f.assignments();
  const a = f.openPort(rows[1]); const b = f.openPort(rows[2]);
  let candidate, release;
  f.hook.message = (tabId, m, dst) => {
    if (m.type === 'START_CAPTURE') {
      candidate = f.openPort({ tabId, documentId: dst.documentId, captureId: m.captureId });
      return new Promise(resolve => { release = resolve; });
    }
  };
  const before = f.sockets.length;
  const attempt = f.assign(13, 1);
  await tick();
  assert.equal(candidate.disconnected, false);
  assert.equal(f.sockets.length, before, 'no Agent registration before acknowledged handoff');
  assert.equal((await f.request({ type: 'SAVE_SETTINGS', settings: { extensionRelay: false } })).success, false);
  f.update(13, { status: 'loading' });
  assert.equal(candidate.disconnected, true);
  release({ ok: true });
  assert.equal((await attempt).success, false);
  assert.equal(a.disconnected, false);
  assert.equal(b.disconnected, false);
  f.update(11, { status: 'loading' });
  assert.equal(a.disconnected, true);
  assert.equal(b.disconnected, false);
  assert.equal((await f.request({ type: 'SAVE_SETTINGS', settings: { extensionRelay: false } })).success, true);
  assert.equal(b.disconnected, true);
  assert.equal(f.openPort(rows[2]).disconnected, true);
});


test('committed pending relay starts only after handoff acknowledgment and cannot be started twice', async () => {
  const f = await relaySeeded();
  const rows = await f.assignments();
  const a = f.openPort(rows[1]); const b = f.openPort(rows[2]);
  let candidate, release;
  f.hook.message = (tabId, m, dst) => {
    if (m.type === 'START_CAPTURE') {
      candidate = f.openPort({ tabId, documentId: dst.documentId, captureId: m.captureId });
      return new Promise(resolve => { release = resolve; });
    }
  };
  const count = f.sockets.length;
  const attempt = f.assign(13, 1);
  await tick();
  assert.equal(f.sockets.length, count);
  assert.equal(a.disconnected, false);
  assert.equal(b.disconnected, false);
  release({ ok: true, mediaId: 'new' });
  assert.equal((await attempt).success, true);
  assert.equal(f.sockets.length, count + 1);
  assert.equal(a.disconnected, true);
  assert.equal(b.disconnected, false);
  assert.equal(candidate.disconnected, false);
  f.sockets.at(-1).open();
  candidate.receive(relayText(1, 'register', 1));
  assert.equal(f.sockets.at(-1).sent.length, 1);
  assert.equal(f.openPort((await f.assignments())[1]).disconnected, true);
});

// Optional real-Agent loopback test. Browser APIs are still simulated, but
// extension production source and workers use actual WebSocket transport.
// No web pages, ordinary browser profile, hardware or output helper involved.
const contentSource = readFileSync(new URL('../extention/content.js', import.meta.url), 'utf8');
const sourceEntry = '  consumePendingSearchRequest();\n}\n';
function publisher(f, row, player, address) {
  const seen = [];
  const tab = { currentTime: 8, currentSrc: 'fixture.mp4', duration: 60,
    paused: false, playbackRate: 1, seeking: false, readyState: 4,
    seekable: { length: 1, start: () => 0, end: () => 60 },
    pause() { this.paused = true; }, async play() { this.paused = false; } };
  let contentMessage, contentClosed;
  const ctx = {
    WebSocket, URL, btoa, performance, crypto: { randomUUID }, tab, address, location: { href: page(row.tabId) }, console: { log() {}, warn() {}, error() {} },
    chrome: { runtime: {
      onMessage: { addListener() {} }, sendMessage: () => Promise.resolve(),
      connect({ name }) {
        const port = f.openPort(row, {}, name);
        port.toContent = data => queueMicrotask(() => contentMessage?.(data));
        port.contentClosed = () => queueMicrotask(() => contentClosed?.());
        return {
          onMessage: { addListener(fn) { contentMessage = fn; } },
          onDisconnect: { addListener(fn) { contentClosed = fn; } },
          disconnect: () => port.disconnect(),
          postMessage: data => queueMicrotask(() => port.receive(JSON.parse(JSON.stringify(data)))),
        };
      },
    } },
    window: { addEventListener() {} }, document: { body: {}, addEventListener() {}, querySelector: () => tab, title: 'Synthetic' },
    MutationObserver: class { observe() {} }, seen, player, captureId: row.captureId,
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 2; }, clearInterval() {},
  };
  assert.ok(contentSource.endsWith(sourceEntry));
  runInNewContext(contentSource.slice(0, -sourceEntry.length) + `
    captureActive = true;
    currentPlayerId = player;
    currentCaptureId = captureId;
    CONFIG.EXTENSION_RELAY = true;
    CONFIG.WS_URL = address;
    maybeStartEncoding = () => {};
    connectWebSocket();
    globalThis.ready = () => audioWatchSupported && videoWatchSupported && nativePlaybackSupported;
    globalThis.closed = () => webSocket.readyState === WebSocket.CLOSED;
    globalThis.text = value => webSocket.send(JSON.stringify(value));
    globalThis.binary = values => webSocket.send(Uint8Array.from(values));
    let testFrame, testHeader;
    globalThis.makeFrame = bytes => {
      testFrame = new Uint8Array(bytes + 20);
      testHeader = new DataView(testFrame.buffer);
      testHeader.setUint8(0, 1); testHeader.setUint8(1, 1);
      testHeader.setUint32(4, player, true); testHeader.setUint32(16, bytes, true);
      for (let i = 0; i < bytes; i++) testFrame[20+i] = (i*17 + player*31) & 255;
    };
    globalThis.sendFrame = sequence => {
      testHeader.setUint8(2, sequence % 120 === 0 ? 1 : 0);
      testHeader.setBigUint64(8, BigInt(sequence), true);
      webSocket.send(testFrame);
    };
    globalThis.attachTab = () => {
      videoElement = tab;
      lastVideoSrc = tab.currentSrc;
      controlMediaId = 'test-media';
      announcedVideoEncoder = {};
    };
    globalThis.grant = allow => setNativeGrant({ captureId, mediaId: 'test-media', pageUrl: location.href, allow });
    globalThis.end = () => { captureActive = false; webSocket.close(); };
  }`, ctx);
  return ctx;
}

async function until(predicate, label, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error('timeout: ' + label);
}

function realSocket(address) {
  const ws = new WebSocket(address);
  ws.binaryType = 'arraybuffer';
  const inbox = [];
  let closed = false, consumer;
  ws.onmessage = event => { if (consumer) consumer(event.data); else inbox.push(event.data); };
  ws.onclose = () => { closed = true; };
  ws.onerror = () => { closed = true; };
  return {
    ws, closed: () => closed,
    consume(fn) { consumer = fn; for (const data of inbox.splice(0)) fn(data); },
    next: () => until(() => inbox.length ? { data: inbox.shift() } : closed ? { closed: true } : null, address),
  };
}

async function nativeWatch(endpoint, kind, player, captureSeconds) {
  const untilBoth = async () => {
    const socket = realSocket(endpoint);
    const offer = await socket.next();
    if (!offer.data) throw Error('Native watch rejected by actual Agent');
    const list = JSON.parse(offer.data);
    assert.equal(list.type, kind + '-sources-v1');
    if (list.sources.length !== 2) { socket.ws.close(); return null; }
    const source = list.sources.find(x => x.playerId === player);
    assert.ok(source);
    if (captureSeconds===63) assert.equal(list.longCaptureV1,true);
    if (captureSeconds===31) assert.equal(list.pairedCaptureV1,true);
    socket.ws.send(JSON.stringify({ type: kind + '-bind-v1', playerId: player, generation: source.generation,
      ...(captureSeconds===undefined?{}:{captureSeconds}) }));
    const bound = JSON.parse((await socket.next()).data);
    assert.equal(bound.type, kind + '-bound-v1');
    if (captureSeconds!==undefined) assert.equal(bound.captureSeconds,captureSeconds);
    return Object.assign(socket, { source, instance: list.instance });
  };
  return until(untilBoth, 'two native watch sources');
}

function pcm(player, sample) {
  const bytes = Buffer.alloc(32);
  bytes[0] = 2; bytes[1] = 1;
  bytes.writeUInt32LE(player, 4);
  bytes.writeBigUInt64LE(8000000n, 8);
  bytes.writeUInt32LE(12, 16);
  bytes.writeUInt32LE(48000, 20);
  bytes.writeUInt16LE(1, 24);
  bytes.writeUInt16LE(1, 26);
  bytes.writeFloatLE(sample, 28);
  return bytes;
}

async function startRealAgent(t, { binary = process.env.BROWSER_PORT_RELAY_AGENT, ndiAvailable = "false" } = {}) {
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const address = 'ws://127.0.0.1:' + port;
  const child = spawn(binary, [], {
    env: { ...process.env, BROWSER_PORT_AGENT_BIND: '127.0.0.1:' + port,
      BROWSER_PORT_HEADLESS: '1', BROWSER_PORT_NDI_AVAILABLE: ndiAvailable },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (process.env.BROWSER_PORT_RELAY_BENCH === '1') t.diagnostic(log.slice(-3500));
    if (child.exitCode === null) child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await exited; } finally { clearTimeout(force); }
  });
  await until(() => log.includes('BrowserPort listening on ' + address), 'Agent start');
  return address;
}

async function realPublishers(t, address) {
  const f = fixture({ nativeAddress: address });
  t.after(() => { for (const socket of f.sockets) socket.close(); });
  assert.equal((await f.assign(11, 1)).success, true);
  f.select(12);
  assert.equal((await f.assign(12, 2)).success, true);
  const rows = await f.assignments();
  const a = publisher(f, rows[1], 1, address), b = publisher(f, rows[2], 2, address);
  t.after(() => { a.end(); b.end(); });
  await until(() => a.ready() && b.ready(), 'actual Agent hello-ack');
  for (const [ctx, player] of [[a, 1], [b, 2]]) {
    // Intentionally use the same key for A/B: the Agent must bind it
    // to the actual connection rather than trusting a value on its own.
    const mediaKey = 'aabbccdd-1111-4444-8888-123456789abc';
    ctx.text({ type: 'audio-source-v1', state: 'start', playerId: player, title: 'Synthetic ' + player, mediaKey });
    ctx.text({ type: 'video-source-v1', state: 'start', playerId: player, title: 'Synthetic ' + player, mediaKey });
    ctx.attachTab();
  }
  return { f, a, b };
}

test('relay-only actual Agent refuses NDI even with contradictory runtime override', {
  skip: !process.env.BROWSER_PORT_RELAY_ONLY_AGENT, timeout: 10000,
}, async t => {
  const address = await startRealAgent(t, {
    binary: process.env.BROWSER_PORT_RELAY_ONLY_AGENT, ndiAvailable: 'true',
  });
  const client = realSocket(address);
  t.after(() => client.ws.close());
  await until(() => client.ws.readyState === WebSocket.OPEN, 'relay-only client open');
  client.ws.send(JSON.stringify({ type: 'hello', role: 'client', protocolVersion: 1 }));
  assert.equal(JSON.parse((await client.next()).data).type, 'hello-ack');
  const readType = async (predicate, label) => until(async () => {
    const message = await client.next();
    if (!message.data) throw new Error('relay-only client disconnected');
    const parsed = JSON.parse(message.data);
    return predicate(parsed) ? parsed : null;
  }, label);
  client.ws.send(JSON.stringify({ type: 'browser-port-control', command: 'get-status' }));
  const stats = await readType(x => x.event === 'browser-port-stats', 'relay-only status');
  assert.deepEqual(stats.outputs.ndi, { available: false, enabled: false });
  client.ws.send(JSON.stringify({ type: 'browser-port-control', command: 'set-output', output: 'ndi', enabled: true }));
  const denied = await readType(x => x.type === 'error', 'NDI rejection');
  assert.equal(denied.code, 'E_UNSUPPORTED_MESSAGE');
  client.ws.send(JSON.stringify({ type: 'browser-port-control', command: 'get-status' }));
  const after = await readType(x => x.event === 'browser-port-stats', 'status after NDI rejection');
  assert.deepEqual(after.outputs.ndi, { available: false, enabled: false });
});

test('extension-owned transport relays independent PCM, video and control through actual loopback Agent', {
  skip: !process.env.BROWSER_PORT_RELAY_AGENT, timeout: 20000,
}, async t => {
  const address = await startRealAgent(t);
  const { f, a, b } = await realPublishers(t, address);
  // Before an explicit grant, neither source is controllable.
  let c = realSocket(address + '/video-control-v1');
  assert.equal(JSON.parse((await c.next()).data).sources.length, 0);
  c.ws.close();
  assert.equal(b.grant(true).ok, true);
  const choice = await until(async () => {
    const socket = realSocket(address + '/video-control-v1');
    const list = JSON.parse((await socket.next()).data);
    if (!list.sources.length) { socket.ws.close(); return null; }
    assert.deepEqual(list.sources.map(x => x.playerId), [2]);
    return { socket, source: list.sources[0] };
  }, 'B-only native grant');
  choice.socket.ws.send(JSON.stringify({
    type: 'video-control-v1', playerId: 2, generation: choice.source.generation,
    token: choice.source.token, action: 'seek', time: 22.5,
  }));
  assert.equal(JSON.parse((await choice.socket.next()).data).status, 'accepted');
  choice.socket.ws.close();
  assert.equal(b.tab.currentTime, 22.5);
  assert.equal(a.tab.currentTime, 8);
  assert.equal(b.grant(false).ok, true);
  await until(async () => {
    const socket = realSocket(address + '/video-control-v1');
    const list = JSON.parse((await socket.next()).data);
    socket.ws.close();
    return list.sources.length === 0;
  }, 'B grant withdrawal');

  const av = await nativeWatch(address + '/video-watch-v1', 'video', 1);
  const bv = await nativeWatch(address + '/video-watch-v1', 'video', 2);
  t.after(() => { av.ws.close(); bv.ws.close(); });
  const videoPacket = (player, byte) => {
    const p = Buffer.alloc(24); p[0] = 1; p[1] = 1; p[2] = 1;
    p.writeUInt32LE(player, 4); p.writeUInt32LE(4, 16); p.fill(byte, 20);
    return p;
  };
  const avPacket = videoPacket(1, 0x81), bvPacket = videoPacket(2, 0x55);
  a.binary(Array.from(avPacket)); b.binary(Array.from(bvPacket));
  assert.deepEqual(Buffer.from((await av.next()).data), avPacket);
  assert.deepEqual(Buffer.from((await bv.next()).data), bvPacket);

  const aw = await nativeWatch(address + '/audio-watch-v1', 'audio', 1);
  const bw = await nativeWatch(address + '/audio-watch-v1', 'audio', 2);
  t.after(() => { aw.ws.close(); bw.ws.close(); });
  assert.ok(aw.source.mediaIdentity);
  assert.equal(aw.instance, av.instance);
  assert.equal(bw.instance, bv.instance);
  assert.equal(aw.source.mediaIdentity, av.source.mediaIdentity);
  assert.equal(bw.source.mediaIdentity, bv.source.mediaIdentity);
  assert.notEqual(aw.source.mediaIdentity, bw.source.mediaIdentity);

  const aPacket = pcm(1, 0.25), bPacket = pcm(2, -0.5);
  a.binary(Array.from(aPacket)); b.binary(Array.from(bPacket));
  assert.deepEqual(Buffer.from((await aw.next()).data), aPacket);
  assert.deepEqual(Buffer.from((await bw.next()).data), bPacket);
  // Replace video within A's same connection. The earlier audio match can
  // no longer be associated with the new video; B retains its identity.
  a.text({ type:'video-source-v1', state:'start', playerId:1, title:'Synthetic 1',
    mediaKey:'aabbccdd-2222-4444-8888-123456789abc' });
  await until(() => av.closed(), 'old A video watch retired');
  const nextA = await nativeWatch(address + '/video-watch-v1', 'video', 1);
  t.after(() => nextA.ws.close());
  assert.notEqual(nextA.source.mediaIdentity, aw.source.mediaIdentity);
  assert.equal(nextA.instance, aw.instance);
  assert.equal(bv.closed(), false);
  assert.equal((await f.request({ type: 'UNASSIGN_PLAYER', playerId: 1 })).success, true);
  await until(() => a.closed() && aw.closed() && av.closed() && nextA.closed(), 'A source retirement');
  assert.equal(b.closed(), false);
  assert.equal(bw.closed(), false);
  assert.equal(bv.closed(), false);
  const later = pcm(2, 0.75);
  b.binary(Array.from(later));
  assert.deepEqual(Buffer.from((await bw.next()).data), later);
  b.binary(Array.from(bvPacket));
  assert.deepEqual(Buffer.from((await bv.next()).data), bvPacket);
});


// Opt-in paced synthetic transport benchmark: no WebCodecs, no rendering,
// no native browser CPU claim. The two source packets are created once,
// just as an encoder supplies a typed buffer; only timestamps and flags vary.
// Crucially, report producer cadence and Watch arrivals even on failure.
// Queue loss must still fail; diagnostics are not a weaker acceptance gate.
function distribution(values) {
  if (!values.length) return null;
  const ordered = [...values].sort((a,b) => a-b);
  const get = frac => Number(ordered[Math.ceil(frac*ordered.length)-1].toFixed(3));
  return { p50: get(.50), p95: get(.95), max: get(1) };
}

function cadence(timestamps, period) {
  const gaps = timestamps.slice(1).map((time,i) => time-timestamps[i]);
  const span = timestamps.length > 1 ? timestamps.at(-1)-timestamps[0] : 0;
  return {
    count: timestamps.length,
    spanMs: Number(span.toFixed(3)),
    wallFps: span > 0 ? Number(((timestamps.length-1)*1000/span).toFixed(2)) : null,
    gapMs: distribution(gaps),
    gapsOverTwoPeriods: gaps.filter(gap => gap > 2*period).length,
  };
}

test('relay benchmark separately reports sparse producer cadence and bursty Watch arrivals', () => {
  assert.deepEqual(cadence([], 10), {count:0,spanMs:0,wallFps:null,gapMs:null,gapsOverTwoPeriods:0});
  assert.deepEqual(cadence([0], 10), {count:1,spanMs:0,wallFps:null,gapMs:null,gapsOverTwoPeriods:0});
  assert.deepEqual(cadence([0,10,20,60], 10),
    {count:4,spanMs:60,wallFps:50,gapMs:{p50:10,p95:40,max:40},gapsOverTwoPeriods:1});
  assert.deepEqual(cadence([0,40,41,42], 10),
    {count:4,spanMs:42,wallFps:71.43,gapMs:{p50:1,p95:40,max:40},gapsOverTwoPeriods:1});
  assert.equal(distribution([]), null);
});

test('extension relay two-deck sustained packet benchmark', {
  skip: !process.env.BROWSER_PORT_RELAY_AGENT || process.env.BROWSER_PORT_RELAY_BENCH !== '1',
  timeout: 30000,
}, async t => {
  const fps = Number(process.env.BROWSER_PORT_RELAY_BENCH_FPS || 60);
  const bitrate = Number(process.env.BROWSER_PORT_RELAY_BENCH_BITRATE || 30_000_000);
  const seconds = 5;
  assert.ok([20,30,60].includes(fps), 'benchmark target must be 20, 30 or 60 fps');
  assert.ok([8_000_000,12_000_000,30_000_000].includes(bitrate), 'benchmark bitrate must be 8, 12 or 30 Mbps');
  const frameCount = fps * seconds;
  const bytes = Math.ceil(bitrate / (8 * fps));
  const period = 1000 / fps;
  const address = await startRealAgent(t);
  const { a, b } = await realPublishers(t, address);
  const watchers = [
    await nativeWatch(address + '/video-watch-v1', 'video', 1),
    await nativeWatch(address + '/video-watch-v1', 'video', 2),
  ];
  t.after(() => { for (const watcher of watchers) watcher.ws.close(); });
  const sources = [a, b];
  const sentAt = [[], []], arrivedAt = [[], []], latency = [[], []], received = [0, 0];
  const sendCost = [], perDeckSendCost = [[], []], firstError = [null, null];
  const expected = [1, 2].map(player => Buffer.from(
    Uint8Array.from({ length: bytes }, (_, i) => (i*17 + player*31) & 255)));
  let failure = null;
  for (let i = 0; i < 2; i++) {
    sources[i].makeFrame(bytes);
    watchers[i].consume(data => {
      const now = performance.now();
      // Keep the observed packet cadence even when validation fails on a
      // later frame, but never count an invalid one as delivery.
      if (data instanceof ArrayBuffer) arrivedAt[i].push(now);
      if (firstError[i]) return;
      try {
        assert.equal(typeof data, 'object');
        const chunk = Buffer.from(data), seq = Number(chunk.readBigUInt64LE(8));
        assert.equal(chunk[0], 1);
        assert.equal(chunk[1], 1);
        assert.equal(chunk[2], seq % 120 === 0 ? 1 : 0);
        assert.equal(chunk[3], 0);
        assert.equal(chunk.readUInt32LE(4), i + 1);
        assert.equal(chunk.readUInt32LE(16), bytes);
        assert.equal(chunk.length, 20 + bytes);
        assert.equal(seq, received[i], 'sequence gap or duplicate');
        assert.ok(chunk.subarray(20).equals(expected[i]), 'packet bytes changed');
        assert.ok(Number.isFinite(sentAt[i][seq]), 'packet was actually sent');
        latency[i].push(now - sentAt[i][seq]);
        received[i]++;
      } catch (error) {
        firstError[i] = error.message;
        failure ??= error;
      }
    });
  }
  const cpu = process.cpuUsage();
  const start = performance.now();
  try {
    for (let seq = 0; seq < frameCount; seq++) {
      const wait = start + seq * period - performance.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      if (failure) throw failure;
      for (let i = 0; i < 2; i++) {
        assert.equal(sources[i].closed(), false, 'relay closed while sending');
        const sent = performance.now();
        sentAt[i][seq] = sent;
        sources[i].sendFrame(seq);
        const cost = performance.now() - sent;
        sendCost.push(cost);
        perDeckSendCost[i].push(cost);
      }
    }
    try {
      await until(() => failure || received.every(n => n === frameCount), 'all frames delivered', 5000);
    } catch (error) {
      throw Error('received=' + received.join('/') + ' sourcesClosed=' + sources.map(x => x.closed())
        + ' watchesClosed=' + watchers.map(x => x.closed()) + ': ' + error.message);
    }
    if (failure) throw failure;
    assert.deepEqual(received, [frameCount, frameCount]);
    assert.ok(sources.every(source => !source.closed()));
    assert.ok(watchers.every(watch => !watch.closed()));
  } finally {
    // Separate the actual producer spacing, arrival spacing, and full-run
    // throughput. A late sender can otherwise appear to be Agent loss.
    const elapsed = performance.now() - start;
    const used = process.cpuUsage(cpu);
    const delivered = received.every(n => n === frameCount) && !failure
      && sources.every(source => !source.closed()) && watchers.every(watch => !watch.closed());
    console.log('RELAY_BENCH ' + JSON.stringify({
      targetFps: fps, bitratePerDeck: bitrate, targetFramesPerDeck: frameCount,
      frames: received, bytesPerFrame: bytes, passedDelivery: delivered,
      elapsedMs: Number(elapsed.toFixed(1)),
      deliveredFpsPerDeck: delivered ? Number((1000*frameCount/elapsed).toFixed(2)) : null,
      nodeCpuMs: Number(((used.user + used.system)/1000).toFixed(1)),
      sendMs: distribution(sendCost), latencyMs: latency.map(distribution),
      producer: sentAt.map((times,i) => ({ ...cadence(times, period),
        sendMs: distribution(perDeckSendCost[i]),
        latenessMs: distribution(times.map((time,seq) => Math.max(0,time-(start+seq*period)))) })),
      watchArrival: arrivedAt.map(times=>cadence(times, period)),
      firstError, sourcesClosed: sources.map(source=>source.closed()), watchesClosed: watchers.map(w=>w.closed()),
    }));
    for (const watcher of watchers) watcher.ws.close();
    // Agent opt-in timing is printed on Watch retirement. Give the close
    // handshake time to finish before the test's Agent cleanup logs it.
    await until(()=>watchers.every(w=>w.closed()), 'benchmark Watch close', 500).catch(()=>{});
  }
});

test('advertisement hold reserves only its assignment and refuses old playback until a new media is bound', async () => {
  const f = await seeded();
  const b = (await f.assignments())[2];
  f.hook.message = (_tab, m) => m.type === 'START_CAPTURE'
    ? { ok: true, mediaId: null, waitingForAd: true } : undefined;
  assert.equal((await f.assign(13, 1)).success, true);
  const held = (await f.assignments())[1];
  assert.equal(held.status, 'waiting-ad');
  assert.equal(held.mediaId, null);
  assert.equal((await f.assignments())[2].captureId, b.captureId);
  const cmd = {type:'CONTROL_PLAYER', playerId:1, tabId:13, pageUrl:page(13),
    captureId:held.captureId, mediaId:'old', action:'pause'};
  assert.equal((await f.request(cmd)).success,false);
  const sender = {tab:{id:13}, documentId:'doc-13'};
  await f.request({type:'STREAM_STATUS',playerId:1,captureId:held.captureId,
    status:'capturing',mediaId:'new'},sender);
  assert.equal((await f.request({...cmd,mediaId:'new'})).success,true);
  await f.request({type:'STREAM_STATUS',playerId:1,captureId:held.captureId,
    status:'waiting-ad',mediaId:null},sender);
  assert.equal((await f.request({...cmd,mediaId:'new'})).success,false);
  assert.equal((await f.assignments())[1].status,'waiting-ad');
  assert.equal((await f.assignments())[2].captureId,b.captureId);
});

test('unknown sender metrics stay null, measured zero stays zero, and assignments stay independent', async()=>{
  const f=await seeded();
  const rows=await f.assignments();
  const report=(player,stats)=>f.request({type:'STREAM_STATUS',playerId:player,captureId:rows[player].captureId,
    mediaId:rows[player].mediaId,status:'capturing',stats},
    {tab:{id:rows[player].tabId},documentId:rows[player].documentId});
  await report(1,{fps:null,bitrate:null,targetFps:60,targetBitrate:8000000});
  await report(2,{fps:30,bitrate:4000000,targetFps:30,targetBitrate:4000000});
  let current=await f.assignments();
  assert.equal(current[1].stats.fps,null);
  assert.equal(current[1].stats.bitrate,null);
  assert.equal(current[1].stats.targetFps,60);
  assert.equal(current[2].stats.fps,30);
  await report(1,{fps:0,bitrate:0,targetFps:60,targetBitrate:8000000});
  current=await f.assignments();
  assert.equal(current[1].stats.fps,0);
  assert.equal(current[1].stats.bitrate,0);
  assert.equal(current[2].stats.fps,30);
});

// Actual local Agent, real wall clock, synthetic publishers. No browser
// permissions, real music, video, or hardware are involved in this test.
test('63-second Audio Watch survives the legacy limit and retires exactly one generation', {
  skip: !process.env.BROWSER_PORT_RELAY_AGENT || process.env.BROWSER_PORT_LONG_WATCH !== '1',
  timeout: 85000,
}, async t => {
  const address=await startRealAgent(t);
  const {a,b}=await realPublishers(t,address);
  const endpoint=address+'/audio-watch-v1';
  const longA=await nativeWatch(endpoint,'audio',1,63);
  const longB=await nativeWatch(endpoint,'audio',2,63);
  const pairB=await nativeWatch(endpoint,'audio',2,31);
  t.after(()=>[longA,longB,pairB].forEach(w=>w.ws.close()));
  const meters=[longA,longB,pairB].map((w,i)=>{
    const state={count:0,wrong:false};
    w.consume(raw=>{
      if(!(raw instanceof ArrayBuffer)) return;
      const data=Buffer.from(raw), player=i===0?1:2;
      const expected=8_000_000n+BigInt(state.count)*250_000n;
      if(data.readUInt32LE(4)!==player || data.readBigUInt64LE(8)!==expected ||
        data.readUInt32LE(20)!==16000 || data.readUInt16LE(26)!==4000 ||
        data.readFloatLE(28)!==(i===0?0.25:-0.25)) state.wrong=true;
      state.count++;
    });
    return state;
  });
  const packet=(player,stamp,level)=>{
    const data=Buffer.alloc(28+4000*4);
    data[0]=2;data[1]=1;data.writeUInt32LE(player,4);data.writeBigUInt64LE(stamp,8);
    data.writeUInt32LE(data.length-20,16);data.writeUInt32LE(16000,20);
    data.writeUInt16LE(1,24);data.writeUInt16LE(4000,26);
    for(let n=0;n<4000;n++) data.writeFloatLE(level,28+n*4);
    return Array.from(data);
  };
  const play=(ctx,player,stamp)=>ctx.text({type:'playback',playerId:player,
    currentTime:Number(stamp)/1e6,duration:120,playbackRate:1,paused:false,seeking:false});
  const origin=performance.now();
  // Keep sending B past both limits. The long A scope is replaced after
  // 34s; the B scope must neither close with A nor follow the paired limit.
  for(let n=0;n<286;n++){
    const remaining=origin+n*250-performance.now();
    if(remaining>0) await new Promise(r=>setTimeout(r,remaining));
    const stamp=8_000_000n+BigInt(n)*250_000n;
    if(n===136){
      a.text({type:'audio-source-v1',state:'start',playerId:1,title:'Replacement',
        mediaKey:'aabbccdd-1111-4444-8888-123456789abd'});
    }
    play(a,1,stamp);play(b,2,stamp);
    a.binary(packet(1,stamp,n<136?0.25:0.75));b.binary(packet(2,stamp,-0.25));
    if(n===160){
      assert.ok(longA.closed() && pairB.closed(),'A generation and paired B must retire');
      assert.ok(!longB.closed(),'the 63s Watch must survive both independent ends');
    }
    if(n===251){
      await until(()=>meters[1].count>=252,'63 seconds of exact B PCM');
      assert.ok(!longB.closed(),'no early close at the requested sample count');
    }
  }
  await until(()=>longB.closed(),'70-second hard limit',2500);
  assert.ok(meters.every(m=>!m.wrong),'no cross-player, duplicate, skipped or stale PCM');
  assert.equal(meters[0].count,136,'A never follows its replacement');
  assert.ok(meters[2].count>=124 && meters[2].count<=152,'31s remains bounded by 38s');
  assert.ok(meters[1].count>=252 && meters[1].count<=280,'63s remains bounded by 70s');
  t.diagnostic('Exact synthetic PCM accepted (A, B, paired B) in seconds: '+JSON.stringify(meters.map(m=>m.count/4)));
});

// Explicit new protocol, not a legacy duration override. The bounded
// real-wall-clock run checks that PCM delivered after the old 70s limit
// stays exact, while a replacement, an extra command, and the existing
// shorter Watch all end independently. Optional 383s run is the max.
test('continuous Audio Watch negotiated duration and independent scope', {
  skip: !process.env.BROWSER_PORT_RELAY_AGENT || process.env.BROWSER_PORT_CONTINUOUS_WATCH !== '1',
  timeout: 410000,
}, async t => {
  const seconds = Number(process.env.BROWSER_PORT_CONTINUOUS_WATCH_SECONDS || 75);
  assert.ok(Number.isInteger(seconds) && seconds >= 75 && seconds <= 383);
  const address = await startRealAgent(t);
  const {a,b} = await realPublishers(t,address);
  const endpoint = address+'/audio-watch-v1';
  const continuous = async player => {
    return until(async () => {
      const socket = realSocket(endpoint);
      const offer = JSON.parse((await socket.next()).data);
      assert.deepEqual(offer.continuousCaptureV1,{minSeconds:60,maxSeconds:383});
      if (offer.sources.length !== 2) { socket.ws.close(); return null; }
      const source = offer.sources.find(row => row.playerId === player);
      assert.ok(source.mediaIdentity);
      socket.ws.send(JSON.stringify({type:'audio-bind-continuous-v1',playerId:player,
        generation:source.generation,mediaIdentity:source.mediaIdentity,captureSeconds:seconds}));
      const bound = JSON.parse((await socket.next()).data);
      assert.deepEqual(bound,{type:'audio-bound-continuous-v1',playerId:player,
        generation:source.generation,mediaIdentity:source.mediaIdentity,captureSeconds:seconds});
      return Object.assign(socket,{source});
    },'two reviewed continuous sources');
  };
  const readA = await continuous(1), readB = await continuous(2);
  const short = await nativeWatch(endpoint,'audio',2,63);
  const videoB = await nativeWatch(address+'/video-watch-v1','video',2);
  const command = await continuous(1);
  t.after(()=>[readA,readB,short,videoB,command].forEach(w=>w.ws.close()));
  command.ws.send(JSON.stringify({type:'playback',playerId:1,currentTime:123}));
  await until(()=>command.closed(),'continuous Watch refuses additional commands');
  assert.equal(a.tab.currentTime,8);
  const meters = [readA,readB,short].map((watch,i)=>{
    const state={count:0,wrong:false};
    watch.consume(raw=>{
      if(!(raw instanceof ArrayBuffer)) return;
      const data=Buffer.from(raw), player=i===0?1:2;
      const expected=8_000_000n+BigInt(state.count)*250_000n;
      if(data.readUInt32LE(4)!==player || data.readBigUInt64LE(8)!==expected ||
          data.readUInt32LE(20)!==16000 || data.readUInt16LE(26)!==4000 ||
          data.readFloatLE(28)!==(i===0?0.25:-0.25)) state.wrong=true;
      state.count++;
    });
    return state;
  });
  let videoCount=0;
  videoB.consume(raw=>{
    if(raw instanceof ArrayBuffer){
      const packet=Buffer.from(raw);
      assert.equal(packet.readUInt32LE(4),2);
      assert.equal(packet[20],0x55);
      videoCount++;
    }
  });
  const packet=(player,stamp,level)=>{
    const data=Buffer.alloc(28+4000*4);
    data[0]=2;data[1]=1;data.writeUInt32LE(player,4);data.writeBigUInt64LE(stamp,8);
    data.writeUInt32LE(data.length-20,16);data.writeUInt32LE(16000,20);
    data.writeUInt16LE(1,24);data.writeUInt16LE(4000,26);
    for(let n=0;n<4000;n++) data.writeFloatLE(level,28+n*4);
    return Array.from(data);
  };
  const videoPacket=Buffer.alloc(24);
  videoPacket[0]=1;videoPacket[1]=1;videoPacket[2]=1;
  videoPacket.writeUInt32LE(2,4);videoPacket.writeUInt32LE(4,16);videoPacket.fill(0x55,20);
  const play=(ctx,player,stamp)=>ctx.text({type:'playback',playerId:player,currentTime:Number(stamp)/1e6,
    duration:seconds+40,playbackRate:1,paused:false,seeking:false});
  const origin=performance.now();
  // Send past the exact hard deadline. The 7s margin begins at bind,
  // not at first PCM; all required samples must arrive before it.
  for(let n=0;n<(seconds+9)*4;n++){
    const remaining=origin+n*250-performance.now();
    if(remaining>0) await new Promise(r=>setTimeout(r,remaining));
    const stamp=8_000_000n+BigInt(n)*250_000n;
    if(n===136) a.text({type:'audio-source-v1',state:'start',playerId:1,title:'Replacement',
      mediaKey:'aabbccdd-1111-4444-8888-123456789abd'});
    play(a,1,stamp);play(b,2,stamp);
    a.binary(packet(1,stamp,n<136?0.25:0.75));b.binary(packet(2,stamp,-0.25));
    if(n%16===0){
      videoPacket.writeBigUInt64LE(stamp,8);
      b.binary(Array.from(videoPacket));
    }
    if(n===288) {
      assert.ok(readA.closed() && short.closed(),'A replaced and legacy B expired independently');
      assert.ok(!readB.closed(),'new B survives legacy 70s limit');
    }
    if(n===seconds*4-1){
      await until(()=>meters[1].count>=seconds*4,'complete requested B PCM');
      assert.ok(!readB.closed(),'no early end at requested sample count');
    }
  }
  await until(()=>readB.closed(),'continuous hard limit',2500);
  assert.ok(meters.every(m=>!m.wrong),'no stale, wrong, duplicated, or missing PCM');
  assert.equal(meters[0].count,136,'A never follows replacement');
  assert.ok(meters[1].count>=seconds*4 && meters[1].count<=(seconds+7)*4,'B exact bounded receipt');
  assert.ok(meters[2].count>=252 && meters[2].count<=280,'legacy 63s unchanged');
  assert.ok(!videoB.closed() && videoCount>seconds/4,'B video Watch remains independent');
  t.diagnostic('Continuous watch seconds (A, B, legacy B): '+JSON.stringify(meters.map(m=>m.count/4))+
    '; B video packets '+videoCount);
});
