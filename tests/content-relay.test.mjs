import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extention/content.js', import.meta.url), 'utf8');
const entry = '  consumePendingSearchRequest();\n}\n';

function fixture({ failConnect = false, forceLegacyBase64 = false } = {}) {
  const sent = [], seen = [], diagnostics = [];
  let onMessage, onDisconnect, disconnected = false, name, legacyEncodes = 0;
  const port = {
    postMessage(value) { sent.push(value); },
    disconnect() { disconnected = true; onDisconnect?.(); },
    onMessage: { addListener(fn) { onMessage = fn; } },
    onDisconnect: { addListener(fn) { onDisconnect = fn; } },
  };
  const ctx = {
    WebSocket: class {
      static CONNECTING = 0; static OPEN = 1; static CLOSED = 3;
      constructor() { seen.push('direct socket'); }
    },
    window: { addEventListener() {} }, document: { body: {}, addEventListener() {} },
    MutationObserver: class { observe() {} }, performance,
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
    chrome: { runtime: {
      connect(value) { name = value.name; if (failConnect) throw Error('blocked'); return port; },
      sendMessage() { return Promise.resolve(); },
      onMessage: { addListener() {} },
    } }, btoa: value => { legacyEncodes++; return btoa(value); }, URL, console: {...console,debug:(...args)=>diagnostics.push(args)}, seen,
  };
  assert.ok(source.endsWith(entry));
  runInNewContext((forceLegacyBase64 ? 'delete Uint8Array.prototype.toBase64;\n' : '') + source.slice(0, -entry.length) + `
    globalThis.nativeEncodeAvailable = typeof Uint8Array.prototype.toBase64 === 'function';
    globalThis.attempt = () => {
      captureActive = true; currentPlayerId = 1; currentCaptureId = 'capture-a';
      CONFIG.EXTENSION_RELAY = true;
      connectWebSocket();
    };
    if (!${failConnect}) {
    globalThis.relay = openExtensionRelay('capture-a');
    relay.onopen = () => seen.push('open');
    relay.onclose = () => seen.push('close');
    relay.onmessage = event => seen.push(event.data);
    globalThis.sendBinary = () => relay.send(new Uint8Array([0, 255, 128, 3]));
    globalThis.sendRawAudio = () => relay.send(new Uint8Array([2, 50, 0, 127]).buffer);
    globalThis.sendSlice = (length, dataView) => {
      const backing = new Uint8Array(length + 3);
      for (let i=0; i<backing.length; i++) backing[i]=(i*31+17)&255;
      relay.send(dataView ? new DataView(backing.buffer, 1, length) : backing.subarray(1,1+length));
    };
    globalThis.sendMany = n => { for (let i = 0; i < n; i++) relay.send('x'); };
    globalThis.sendHuge = () => relay.send(new Uint8Array(7 * 1024 * 1024));
    globalThis.sendSized = n => relay.send(new Uint8Array(n));
    }
  }`, ctx);
  if (!failConnect) assert.equal(name, 'browserport-local-relay-v1:capture-a');
  return { ctx, sent, seen, diagnostics, message: m => onMessage(m), disconnected: () => disconnected,
    remoteClose: () => onDisconnect(), legacyEncodes: () => legacyEncodes };
}
const open = f => f.message({ kind: 'open' });
const flush = () => Promise.resolve();

test('content port sends exact text and binary in ordered sequence, accepts ACKs and commands', async () => {
  const f = fixture();
  assert.equal(f.ctx.relay.readyState, 0);
  f.ctx.relay.send('no');
  assert.equal(f.sent.length, 0);
  open(f);
  f.ctx.relay.send('{"type":"hello"}');
  f.ctx.sendBinary(); f.ctx.sendRawAudio();
  assert.equal(f.sent[0].data, '{"type":"hello"}');
  assert.equal(f.sent[0].kind, 'text');
  assert.deepEqual(Buffer.from(f.sent[1].data, 'base64'), Buffer.from([0, 255, 128, 3]));
  assert.deepEqual(Buffer.from(f.sent[2].data, 'base64'), Buffer.from([2, 50, 0, 127]));
  assert.deepEqual(f.sent.map(x => x.seq), [1, 2, 3]);
  for (const seq of [1, 2, 3]) f.message({ kind: 'ack', seq });
  f.message({ kind: 'message', data: 'command' });
  assert.deepEqual(f.seen, ['open', 'command']);
  f.remoteClose(); await flush();
  assert.deepEqual(f.seen, ['open', 'command', 'close']);
  f.message({ kind: 'message', data: 'old' });
  f.ctx.relay.send('old');
  assert.equal(f.sent.length, 3);
  assert.deepEqual(f.seen, ['open', 'command', 'close']);
});

test('relay encodes exact typed-array slices and padding in native and legacy modes', () => {
  for (const forceLegacyBase64 of [true,false]) {
    const f=fixture({forceLegacyBase64});open(f);
    for(const length of [1,2,3,8193,62520]){
      for(const dataView of [false,true]){
        f.ctx.sendSlice(length,dataView);
        const expected=Buffer.from(Uint8Array.from({length},(_,i)=>((i+1)*31+17)&255));
        assert.equal(f.sent.at(-1).data,expected.toString('base64'));
        f.message({kind:'ack',seq:f.sent.at(-1).seq});
      }
    }
    assert.equal(f.legacyEncodes(),f.ctx.nativeEncodeAvailable?0:10);
    assert.equal(f.disconnected(),false);
  }
});

test('bounded pending messages fail closed, ordered ACKs release capacity, large frames do not queue', async () => {
  const f = fixture(); open(f);
  f.ctx.sendMany(256);
  assert.equal(f.sent.length, 256);
  for (let seq = 1; seq <= 256; seq++) f.message({ kind: 'ack', seq });
  f.ctx.sendMany(257);
  assert.equal(f.sent.length, 512);
  await flush();
  assert.equal(f.disconnected(), true);
  assert.deepEqual(f.seen, ['open', 'close']);
  const g = fixture(); open(g);
  g.ctx.sendHuge();
  assert.equal(g.sent.length, 0);
  assert.equal(g.disconnected(), true);
  await flush();
  assert.deepEqual(g.seen, ['open', 'close']);
});

test('out-of-order ACK cannot return credits and closed ports never re-open', async () => {
  const f = fixture(); open(f);
  f.ctx.sendMany(2);
  f.message({ kind: 'ack', seq: 2 });
  await flush();
  assert.equal(f.disconnected(), true);
  open(f);
  assert.deepEqual(f.seen, ['open', 'close']);
});


test('a failed opt-in extension port never falls back to a page-origin socket', () => {
  const f = fixture({ failConnect: true });
  f.ctx.attempt();
  assert.deepEqual(f.seen, []);
  assert.equal(f.sent.length, 0);
});

test('content relay reports closed categories once and preflights binary credits before allocating base64', async () => {
  const f=fixture({forceLegacyBase64:true});open(f);
  f.ctx.sendMany(256);
  f.ctx.sendBinary();
  assert.equal(f.legacyEncodes(),0,'message cap rejects before conversion');
  assert.equal(f.sent.length,256);
  assert.equal(f.disconnected(),true);
  f.remoteClose();
  await flush();
  assert.deepEqual(f.diagnostics,[['[BrowserPort] Content relay closed:','content-queue-limit']]);
  const g=fixture({forceLegacyBase64:true});open(g);
  g.ctx.sendSized(3*1024*1024); // 4 MiB base64 + header accounting
  g.ctx.sendSized(3*1024*1024); // exact prior cap would reject
  assert.equal(g.legacyEncodes(),1,'byte cap rejects before conversion');
  assert.equal(g.sent.length,1);
  assert.equal(g.disconnected(),true);
  assert.deepEqual(g.diagnostics,[['[BrowserPort] Content relay closed:','content-queue-limit']]);
  const h=fixture();open(h);
  h.ctx.sendHuge();
  assert.deepEqual(h.diagnostics,[['[BrowserPort] Content relay closed:','packet-too-large']]);
  const i=fixture();open(i);
  i.message({kind:'ack',seq:7});
  assert.deepEqual(i.diagnostics,[['[BrowserPort] Content relay closed:','unexpected-port-message']]);
  const j=fixture();open(j);j.remoteClose();
  assert.deepEqual(j.diagnostics,[['[BrowserPort] Content relay closed:','port-disconnected']]);
});
