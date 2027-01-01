import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { stageClockVariant } from './chrome/pcm-clock-variant.mjs';

const source = readFileSync(new URL('../extention/content.js', import.meta.url), 'utf8');
const entry = '  consumePendingSearchRequest();\n}';
assert.ok(source.endsWith(entry + '\n'));

function fixture() {
  const readers = [];
  const packets = [];
  const messages = [];
  let now = 1000;
  let playbackTick;
  const location = { href: "http://127.0.0.1/fixture" };
  const tab = { currentSrc: "fixture.mp4", duration: 120, readyState: 4, paused: false, playbackRate: 1, currentTime: 3,
    captureStream() {}, addEventListener() {}, removeEventListener() {} };
  const audioNode = { connect() {}, disconnect() {} };
  class AudioContext {
    state = 'running';
    createMediaStreamSource() { return audioNode; }
    createMediaElementSource() { return audioNode; }
    createGain() { return audioNode; }
    createScriptProcessor() { return { ...audioNode }; }
    createMediaStreamDestination() { return audioNode; }
  }
  class MediaStreamTrackProcessor {
    constructor() {
      let deliver, fail;
      const reader = {
        read: () => new Promise((resolve, reject) => { deliver = resolve; fail = reject; }),
        cancel: () => Promise.resolve(),
        releaseLock() { this.released = true; },
        end: () => deliver({ done: true }),
        error: () => fail(new Error("test reader failure")),
        deliver: value => deliver({ done: false, value }),
      };
      readers.push(reader);
      this.readable = { getReader: () => reader };
    }
  }
  const ctx = {
    console: { ...console, error() {} },
    window: { AudioContext, MediaStreamTrackProcessor, addEventListener() {} },
    document: { body: {}, addEventListener() {}, querySelector: () => tab },
    location, tab,
    MutationObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage() {} } },
    MediaStreamTrackProcessor,
    WebSocket: { OPEN: 1 },
    performance: { now: () => now },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: cb => { playbackTick = cb; return 1; },
    clearInterval: () => { playbackTick = null; },
    socket: { readyState: 1, send: packet => {
      if(typeof packet === 'string') { const value = JSON.parse(packet); if(value.type==='audio-source-v1') messages.push(value.state); }
      else { packets.push(new DataView(packet).getUint16(26, true)); messages.push('pcm'); }
    } },
  };
  const inject = `
  videoElement = tab;
  mediaStream = { getAudioTracks: () => audioTrack ? [audioTrack] : [{}] };
  lastVideoSrc = tab.currentSrc;
  lastVideoStream = tab.srcObject;
  scopedAudioCapturePage = location.href;
  currentCaptureId = 'capture-id';
  controlMediaId = 'media-id';
  captureActive = true;
  webSocket = socket;
  currentPlayerId = 1;
  globalThis.audio = {
    available: () => { audioTrack = { readyState: 'live' }; },
    start: startAudioCapture,
    startCapturedStream: () => {
      maybeStartEncoding = () => {};
      return startCapture();
    },
    startPlayback: startPlaybackReporter,
    enableScoped: () => audioWatchSupported = true,
    endTrack: () => { audioTrack.readyState = 'ended'; },
    withdraw: () => { captureActive = false; },
    changedTrack: () => { audioTrack = {readyState:'live'}; },
    muteTrack: () => { audioTrack.muted = true; },
    stop: stopAudioCapture,
    activeNode: () => audioProcessorNode,
    callback: onAudioProcess,
  };
}`;
  runInNewContext(source.slice(0, -entry.length - 1) + inject, ctx);
  return { ...ctx.audio, packets, readers, messages, tab, location, socket: ctx.socket,
    tick: ms => {now += ms;},
    observe(ms, advance = ms / 1000) {
      now += ms;
      tab.currentTime += advance;
      playbackTick();
    },
  };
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

const liveAudioFrame = (timestamp) => ({
  numberOfFrames: 512, numberOfChannels: 1, sampleRate: 48000, timestamp,
  copyTo: dest => dest.fill(0.25), close() {},
});

function mutableCapturedStream(f, initialTracks) {
  let tracks = initialTracks;
  const handlers = new Map();
  const videoTrack = { kind: 'video', readyState: 'live' };
  const stream = {
    getVideoTracks: () => [videoTrack],
    getAudioTracks: () => tracks.slice(),
    addEventListener: (type, cb) => handlers.set(type, cb),
  };
  f.tab.captureStream = () => stream;
  return { set: next => { tracks = next; }, event: (type, track) => handlers.get(type)({track}) };
}
const capturedTrack = () => ({ kind: 'audio', readyState: 'live' });
const flush = () => new Promise(setImmediate);

test('removed live capture track cannot send stale PCM, replacement starts a fresh audio-only scope', async () => {
  const f = fixture(), old = capturedTrack(), replacement = capturedTrack();
  const stream = mutableCapturedStream(f, [old]);
  f.enableScoped();
  assert.equal(f.startCapturedStream(), true);
  f.tick(201); f.readers[0].deliver(liveAudioFrame(1_000_000)); await flush();
  assert.deepEqual(f.messages, ['start','pcm']);
  // The actual list changes BEFORE its queued removetrack event. The removed
  // track still runs and its already-pending reader callback must be refused.
  stream.set([]);
  f.tab.currentTime += 512/48000;
  let closed = false;
  f.readers[0].deliver({...liveAudioFrame(1_010_667),close(){closed=true;}});
  await flush();
  assert.ok(closed);
  assert.equal(old.readyState,'live');
  assert.deepEqual(f.messages,['start','pcm','stop']);
  stream.event('removetrack',old);
  assert.equal(f.readers[0].released,true);
  f.tick(250); f.start();
  assert.equal(f.readers.length,1,'no fallback element graph or reader while the captured stream is silent');
  assert.equal(f.activeNode(),null);
  stream.set([replacement]); stream.event('addtrack',replacement);
  assert.equal(f.readers.length,2);
  f.tick(201);
  let staleClosed = false;
  f.readers[0].deliver({...liveAudioFrame(1_021_333), close(){staleClosed=true;}});
  f.readers[1].deliver(liveAudioFrame(2_000_000)); await flush();
  assert.ok(staleClosed);
  assert.deepEqual(f.messages,['start','pcm','stop','start','pcm']);
  // Video-only events do not affect audio. A queued audio event whose
  // list already returned to the same state still retires, but never
  // unnecessarily rebuilds the reader or joins the pre-event samples.
  stream.event('addtrack',{kind:'video'});
  assert.equal(f.messages.at(-1),'pcm');
  stream.event('addtrack',replacement);
  assert.equal(f.readers.length,2);
  assert.equal(f.messages.at(-1),'stop');
  f.tick(201); f.tab.currentTime += 512/48000;
  f.readers[1].deliver(liveAudioFrame(2_010_667)); await flush();
  assert.deepEqual(f.messages.slice(-3),['stop','start','pcm']);
});

test('late audio track starts within the same reviewed capture, not after withdrawal or navigation', async () => {
  for(const invalid of ['none','withdraw','navigate','resource']) {
    const f = fixture(), track = capturedTrack();
    const stream = mutableCapturedStream(f, []);
    f.enableScoped();
    assert.equal(f.startCapturedStream(),true);
    assert.equal(f.readers.length,0);
    const originalNode=f.activeNode();
    assert.ok(originalNode,'initial capture without audio tracks retains the existing DOM fallback');
    if(invalid==='withdraw') f.withdraw();
    if(invalid==='navigate') f.location.href+='/new';
    if(invalid==='resource') f.tab.currentSrc='replacement.mp4';
    stream.set([track]); stream.event('addtrack',track);
    assert.equal(f.readers.length,invalid==='none'?1:0,invalid);
    if (invalid==='none') {
      assert.equal(f.activeNode(),null,'late track must retire the old WebAudio graph');
      f.callback({currentTarget:originalNode,inputBuffer:{length:2,numberOfChannels:1,getChannelData:()=>[0.5,0.5],sampleRate:48000}});
      assert.deepEqual(f.messages,[],'late old graph callback cannot publish');
      f.tick(201); f.readers[0].deliver(liveAudioFrame(1_000_000)); await flush();
      assert.deepEqual(f.messages,['start','pcm']);
    } else assert.deepEqual(f.messages,[]);
  }
});

test('reader EOF or error retires scoped PCM before one same-track restart', async () => {
  for(const terminal of ['end','error']) {
    const f=fixture(); f.enableScoped(); f.available(); f.start(); f.tick(201);
    f.readers[0].deliver(liveAudioFrame(1_000_000));
    await new Promise(setImmediate);
    assert.deepEqual(f.messages,['start','pcm']);
    f.readers[0][terminal]();
    await new Promise(setImmediate);
    assert.equal(f.readers.length,2);
    assert.equal(f.readers[0].released,true);
    assert.deepEqual(f.messages,['start','pcm','stop']);
    f.tick(201);
    f.readers[1].deliver(liveAudioFrame(2_000_000));
    await new Promise(setImmediate);
    assert.deepEqual(f.messages,['start','pcm','stop','start','pcm']);
    f.readers[1].end();
    await new Promise(setImmediate);
    f.start();
    assert.equal(f.readers.length,2,'never loop or silently start another graph');
    assert.equal(f.activeNode(),null);
    assert.deepEqual(f.messages,['start','pcm','stop','start','pcm','stop']);
    f.stop(); f.available(); f.start();
    assert.equal(f.readers.length,3,'a new explicit capture resets the bounded retry');
  }
});

test('reader EOF cannot recapture a revoked, ended, changed or navigated source', async () => {
  for(const invalidate of [f=>f.withdraw(), f=>f.endTrack(), f=>f.changedTrack(),
    f=>{f.tab.currentSrc='replacement.mp4';}, f=>{f.location.href+='/new';}]) {
    const f=fixture(); f.enableScoped(); f.available(); f.start(); f.tick(201);
    f.readers[0].deliver(liveAudioFrame(1_000_000));
    await new Promise(setImmediate);
    invalidate(f);
    f.readers[0].end();
    await new Promise(setImmediate);
    assert.equal(f.readers.length,1);
    assert.deepEqual(f.messages,['start','pcm','stop']);
  }
});

test('a pending reader gets one same-source retry only after advancing playback without PCM', async () => {
  const f=fixture(); f.enableScoped(); f.available(); f.start(); f.startPlayback(); f.tick(201);
  f.readers[0].deliver(liveAudioFrame(1_000_000));
  await new Promise(setImmediate);
  for (let i=0;i<11;i++) f.observe(250);
  assert.equal(f.readers.length,1,'partial quiet window does not trigger recovery');
  f.observe(250);
  assert.equal(f.readers.length,2,'real progress with a quiet reader triggers recovery');
  assert.deepEqual(f.messages,['start','pcm','stop']);
  f.observe(250);
  let oldClosed=false;
  f.readers[0].deliver({...liveAudioFrame(1_010_666),close(){oldClosed=true;}});
  f.readers[1].deliver(liveAudioFrame(2_000_000));
  await new Promise(setImmediate);
  assert.ok(oldClosed);
  assert.deepEqual(f.messages,['start','pcm','stop','start','pcm']);
  for(let i=0;i<12;i++) f.observe(250);
  f.start();
  assert.equal(f.readers.length,2,'second quiet reader retires; no further retry');
  assert.equal(f.activeNode(),null,'no fallback graph starts');
  assert.deepEqual(f.messages,['start','pcm','stop','start','pcm','stop']);
});

test('pause, buffering, attempts to move time, and source changes do not trigger quiet-reader recovery', async () => {
  for(const [mode, modify, advance] of [
    ['pause',f=>{f.tab.paused=true;},0],
    ['buffering',f=>{f.tab.readyState=2;},0],
    ['frozen',()=>{},0],
    ['rate',f=>{f.tab.playbackRate=2;},0.5],
    ['mute',f=>f.muteTrack(),0.25],
    ['scrub',f=>{f.tab.seeking=true;},1],
    ['clock jumps',()=>{},2],
    ['poor timer cadence',()=>{},2],
    ['disconnected',f=>{f.socket.readyState=3;},0.25],
    ['revoked',f=>f.withdraw(),0.25],
    ['navigation',f=>{f.location.href+='/next';},0.25],
    ['source replaced',f=>{f.tab.currentSrc='next.mp4';},0.25],
    ['duration unknown',()=>{},0.25],
  ]) {
    const f=fixture(); f.enableScoped(); f.available(); f.start(); f.startPlayback(); f.tick(201);
    if(mode==='duration unknown') f.tab.duration=Infinity;
    f.readers[0].deliver(liveAudioFrame(1_000_000));
    await new Promise(setImmediate);
    modify(f);
    for(let i=0;i<24;i++) f.observe(mode==='poor timer cadence'?2000:250,advance);
    assert.equal(f.readers.length,1,mode);
  }
});

function scopedFixture(youtube = false, code = source) {
  let now = 1000;
  let classes = 'html5-video-player';
  const player = { getAttribute: () => classes };
  const tab = { currentSrc: 'blob:media', currentTime: 8, duration: 120, paused: false,
    seeking: false, playbackRate: 1, closest: () => player };
  const count = [];
  const diagnostics = [];
  const observers = [];
  const handlers = new Map();
  const timers = new Map();
  let nextTimer = 0;
  const location = { href: youtube ? 'https://www.youtube.com/watch?v=fixture' : 'http://127.0.0.1/test' };
  const socket = {
    readyState: 1,
    send: message => count.push(typeof message === 'string' ? JSON.parse(message) : {
      type: 'pcm', playerId: new DataView(message).getUint32(4, true),
      positionUs: Number(new DataView(message).getBigUint64(8, true)),
      firstSample: new DataView(message).getFloat32(28,true),
    }),
  };
  const ctx = {
    console: { debug: (...fields) => diagnostics.push(fields) },
    window: { addEventListener() {} },
    document: { body: {}, title: 'same', querySelector: () => tab, addEventListener: (key, fn) => handlers.set(key, fn) },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {}
      disconnect() { this.disconnected = true; }
    },
    chrome: { runtime: { onMessage: { addListener() {} } } },
    performance: { now: () => now },
    setTimeout(callback, ms) { const id = ++nextTimer; timers.set(id,{callback,at:now+ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    WebSocket: { OPEN: 1 },
    socket, tab, URL, location,
  };
  runInNewContext(code.slice(0, -entry.length - 1) + `
    videoElement = tab;
    captureActive = true;
    currentPlayerId = 1;
    currentCaptureId = 'cap';
    controlMediaId = 'media';
    watchMediaKey = 'aabbccdd-1111-4444-8888-123456789abc';
    audioCaptureMode = 'webaudio';
    lastVideoSrc = tab.currentSrc;
    scopedAudioCapturePage = location.href;
    webSocket = socket;
    let testClockUs = 10_000_000;
    let graphSwitches = 0;
    globalThis.sound = {
      trackClockFixture: () => {
        audioCaptureMode = 'track';
        audioTrackProcessorRunning = true;
        startAudioCaptureWebAudio = () => { graphSwitches++; audioCaptureMode = 'webaudio'; };
      },
      trackDiscards: count => { audioTrackProcessor = { discardedFrames: count }; },
      updateTrackDiscards: count => { audioTrackProcessor.discardedFrames = count; },
      replaceReader: () => { audioTrackReader = {}; },
      graphSwitches: () => graphSwitches,
      packet: (rate = 48000, frames = 2048, clockUs = testClockUs, value = 0) => {
        sendAudioChunk(new Float32Array(frames).fill(value), rate, tab.currentTime, clockUs);
        testClockUs = Math.round(testClockUs + frames * 1_000_000 / rate);
      },
      enable: () => audioWatchSupported = true,
      video: () => { videoWatchSupported = true; encoder = {state:'configured'}; announceVideoSource(); },
      replaceRevision: () => {
        retireVideoSource();
        retireAudioSource();
        controlMediaId = 'new-media';
        watchMediaKey = 'aabbccdd-2222-4444-8888-123456789abc';
      },
      event: type => onPlaybackEvent({type}),
      remoteLocation: url => location.href = url,
    };
  }`, ctx);
  return { ...ctx.sound, count, diagnostics, tab, observers, handlers,
    tick: ms => { now += ms; }, runTimers: () => { for (const [id,t] of timers) if(t.at<=now){timers.delete(id);t.callback();} }, classes: value => { classes = value; } };
}

const states = list => list.map(m => m.type === 'audio-source-v1' ? m.state : m.type);

test('both watchers receive only the same concrete media correlation key, not a control grant', () => {
  const f = scopedFixture();
  f.enable();
  f.video();
  f.packet();
  const starts = () => f.count.filter(m => m.state === 'start' &&
    ['audio-source-v1','video-source-v1'].includes(m.type));
  assert.deepEqual(starts().map(m => m.mediaKey), [
    'aabbccdd-1111-4444-8888-123456789abc',
    'aabbccdd-1111-4444-8888-123456789abc',
  ]);
  assert.ok(starts().every(m => !('token' in m) && !('captureId' in m)));
  f.replaceRevision();
  f.tick(201);
  f.video();
  f.packet();
  assert.deepEqual(starts().slice(-2).map(m => m.mediaKey), [
    'aabbccdd-2222-4444-8888-123456789abc',
    'aabbccdd-2222-4444-8888-123456789abc',
  ]);
});

test('scoped PCM starts only after negotiation and retires before old-source packets', () => {
  const f = scopedFixture();
  f.packet();
  assert.deepEqual(states(f.count), ['pcm'], 'legacy capture remains untouched before opt-in by Agent');
  f.enable();
  f.packet();
  assert.deepEqual(states(f.count).slice(-3), ['start', 'playback', 'pcm']);
  f.tab.seeking = true;
  f.event('seeking');
  f.packet();
  assert.deepEqual(states(f.count).slice(-3), ['stop', 'playback', 'pcm']);
  f.tab.seeking = false;
  f.event('seeked');
  f.packet();
  assert.notEqual(states(f.count).at(-3), 'start', 'do not announce stale graph samples immediately after seek');
  f.tick(201);
  f.packet();
  assert.deepEqual(states(f.count).slice(-3), ['start', 'playback', 'pcm']);
  f.packet(44100);
  assert.deepEqual(states(f.count).slice(-2), ['stop', 'pcm'], 'sample rate switches retire first');
  assert.equal(f.count.findLast(m=>m.state==='stop').sourceDetail,undefined,
    'ordinary source changes never claim a clock fault');
  f.tick(201);
  f.packet(44100);
  assert.deepEqual(states(f.count).slice(-3), ['start', 'playback', 'pcm']);
  f.remoteLocation('http://127.0.0.1/replaced');
  f.packet(44100);
  assert.deepEqual(states(f.count).slice(-2), ['stop', 'pcm'], 'same object and src on another URL is not this capture');
  f.tick(201);
  f.packet(44100);
  assert.deepEqual(states(f.count).slice(-2), ['pcm', 'pcm'], 'requires recapture, not automatic reuse on the new page');
});

test('bursty callbacks use actual audio sample clock, not quantized media callback time', () => {
  const f = scopedFixture(); f.enable();
  const rate=48000, frames=512;
  for (let i=0;i<12;i++) {
    // Two callbacks have virtually the same media currentTime, then jump
    // by two buffers. Source clock remains sample-exact.
    f.tab.currentTime=8+Math.floor(i/2)*2*frames/rate+(i%2)*0.00008;
    f.packet(rate, frames, Math.round(10_000_000+i*frames*1e6/rate));
  }
  assert.equal(f.count.filter(m=>m.type==='audio-source-v1'&&m.state==='start').length,1);
  const times=f.count.filter(m=>m.type==='pcm').map(m=>m.positionUs);
  assert.deepEqual(times,Array.from({length:12},(_,i)=>Math.round(8_000_000+i*frames*1e6/rate)));
});

test('missing source buffer, duplicate clock and unreported media jump retire scoped audio', () => {
  const f=scopedFixture();f.enable();f.packet(48000,512,1_000_000);
  f.tab.currentTime+=512/48000;f.packet(48000,512,1_021_333);
  assert.deepEqual(states(f.count).slice(-2),['stop','pcm']);
  f.tick(201);f.packet(48000,512,2_000_000);f.packet(48000,512,2_000_000);
  assert.deepEqual(states(f.count).slice(-2),['stop','pcm']);
  f.tick(201);f.packet(48000,512,3_000_000);f.tab.currentTime+=4;f.packet(48000,512,3_010_667);
  assert.deepEqual(states(f.count).slice(-2),['stop','pcm']);
  f.tick(201);f.packet(48000,512,4_000_000);f.packet(48000,512,null);
  assert.deepEqual(states(f.count).slice(-2),['stop','pcm']);
});

test('fixture bounded track clock tolerates a timestamp-only wobble but never renews the anchor', () => {
  const track=stageClockVariant(source,'bounded');
  for(const variant of ['default','bounded']){
    const f=scopedFixture(false,variant==='bounded'?track:source);f.enable();f.trackClockFixture();
    const rate=48000,frames=1024,step=frames*1e6/rate;
    f.packet(rate,frames,1_000_000);
    for(let i=1;i<5;i++){
      f.tab.currentTime=8+i*frames/rate;
      f.packet(rate,frames,Math.round(1_000_000+i*step+(i===2?4000:0)));
    }
    assert.equal(f.count.filter(m=>m.state==='stop').length,variant==='bounded'?0:1);
    if(variant==='bounded'){
      assert.deepEqual(f.count.filter(m=>m.type==='pcm').map(m=>m.positionUs),
        Array.from({length:5},(_,i)=>Math.round(8e6+i*step)));
    }
  }
  const f=scopedFixture(false,track);f.enable();f.trackClockFixture();
  f.packet(48000,1024,1_000_000);
  for(let i=1;i<=6;i++){
    f.tab.currentTime+=1024/48000;
    f.packet(48000,1024,Math.round(1_000_000+i*1024*1e6/48000+i*1000));
  }
  assert.deepEqual(f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state),['start','stop']);
  assert.equal(f.diagnostics.at(-1).at(2),'cumulative-drift');
});

test('fixture candidate rejects whole-buffer loss, backward, duplicate, short-frame gap and media changes', () => {
  const code=stageClockVariant(source,'bounded');
  for(const [frames,rate,delta,expected] of [
    [1024,48000,42667,'long-interval'],
    [512,48000,21333,'long-interval'],
    [256,48000,10667,'long-interval'],
    [1024,48000,0,'duplicate'],
    [1024,48000,-1,'backward'],
  ]){
    const f=scopedFixture(false,code);f.enable();f.trackClockFixture();
    f.packet(rate,frames,1_000_000);
    f.tab.currentTime+=frames/rate;
    f.packet(rate,frames,1_000_000+delta);
    assert.deepEqual(states(f.count).slice(-2),['stop','pcm']);
    assert.equal(f.diagnostics.at(-1).at(2),expected);
  }
  // A hidden 256-sample gap even between 1024-sample buffers is
  // still above the hard 5ms cap. A smaller gap with the same metadata
  // as clock jitter is fundamentally ambiguous, so this is fixture-only.
  const hidden=scopedFixture(false,code);hidden.enable();hidden.trackClockFixture();
  hidden.packet(48000,1024,1_000_000);
  hidden.tab.currentTime+=1024/48000;
  hidden.packet(48000,1024,1_026_667);
  assert.equal(hidden.diagnostics.at(-1).at(2),'long-interval');
  const f=scopedFixture(false,code);f.enable();f.trackClockFixture();
  f.packet(48000,256,1_000_000);
  f.tab.currentTime+=256/48000;
  f.packet(48000,1024,1_005_333);
  f.tab.currentTime+=1024/48000;
  f.packet(48000,1024,1_031_999);
  assert.equal(f.diagnostics.at(-1).at(2),'long-interval','an earlier small frame keeps the cumulative envelope narrow');
  const g=scopedFixture(false,code);g.enable();g.trackClockFixture();g.packet(48000,1024,1_000_000);
  g.tab.currentTime+=3;
  g.packet(48000,1024,1_021_333);
  assert.deepEqual(states(g.count).slice(-2),['stop','pcm']);
  const w=scopedFixture(false,code);w.enable();w.packet(48000,1024,1_000_000);
  w.tab.currentTime+=1024/48000;w.packet(48000,1024,1_025_333);
  assert.deepEqual(states(w.count).slice(-2),['stop','pcm'],'WebAudio remains unchanged');
});

test('reviewed TrackProcessor accepts bounded wobble only with unchanged usable discard evidence', () => {
  const setup=discards=>{
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(discards);
    f.packet(48000,1024,1_000_000);return f;
  };
  for(const [before,after,allowed] of [[7,7,true],[undefined,undefined,false],[7,8,false],[7,0,false],[7,undefined,false]]){
    const f=setup(before);f.trackDiscards(after);f.tab.currentTime+=1024/48000;
    f.packet(48000,1024,1_025_333);
    assert.equal(f.count.some(m=>m.state==='stop'),!allowed);
    if(allowed){
      f.tab.currentTime+=1024/48000;f.packet(48000,1024,1_042_667);
      assert.deepEqual(f.count.filter(m=>m.type==='pcm').map(m=>m.positionUs),[8000000,8021333,8042667]);
      assert.deepEqual(f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state),['start']);
    }
  }
  for(const [delta,cause] of [[42_667,'long-interval'],[30_000,'long-interval'],[0,'duplicate'],[-1,'backward']]){
    const f=setup(0);f.tab.currentTime+=1024/48000;f.packet(48000,1024,1_000_000+delta);
    assert.deepEqual(states(f.count).slice(-2),['stop','pcm']);
    assert.equal(f.diagnostics.at(-1).at(2),cause);
  }
  const f=setup(0);
  for(let i=1;i<=6;i++){f.tab.currentTime+=1024/48000;f.packet(48000,1024,Math.round(1e6+i*1024*1e6/48000+i*1000));}
  assert.equal(f.diagnostics.at(-1).at(2),'cumulative-drift');
  const legacy=scopedFixture();legacy.trackClockFixture();legacy.trackDiscards(0);
  legacy.packet(48000,1024,1_000_000);legacy.tab.currentTime+=1024/48000;
  legacy.packet(48000,1024,1_025_333);
  assert.equal(legacy.count.filter(m=>m.state==='start').length,0);
  // The old clock was retired: next scoped-ready packet starts its own
  // anchor, rather than borrowing the earlier legacy sample time.
  legacy.enable();legacy.tick(201);legacy.tab.currentTime=9;
  legacy.packet(48000,1024,1_042_667);
  assert.equal(legacy.count.at(-1).positionUs,9e6);
});

test('a short clock step may compensate one bounded late step without widening the sample anchor', () => {
  const rate=48000,frames=1024,step=frames*1e6/rate;
  const setup=(discards=7)=>{
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(discards);
    f.packet(rate,frames,1_000_000);
    return f;
  };
  const emit=(f,i,ts)=>{f.tab.currentTime=8+i*frames/rate;f.packet(rate,frames,ts);};
  // Reproduce the actual Chrome hidden-B 26.3ms then 16.2ms intervals:
  // 4.967ms late then 5.133ms short, with the original residual restored.
  const times=[1_020_633,1_046_933,1_063_133,1_085_333];
  const ok=setup();times.forEach((ts,i)=>emit(ok,i+1,ts));
  assert.deepEqual(ok.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state),['start']);
  assert.deepEqual(ok.count.filter(m=>m.type==='pcm').map(m=>m.positionUs),
    Array.from({length:5},(_,i)=>Math.round(8e6+i*step)));
  // Neither a missing buffer nor an unpaired short interval gets this path.
  for(const [ts,cause] of [[1_015_900,'short-interval'],[1_030_000,'long-interval'],[1_042_667,'long-interval']]){
    const f=setup();emit(f,1,ts);
    assert.equal(f.diagnostics.at(-1).at(2),cause);
  }
  for(const [ts,after,cause] of [
    [times[2],8,'short-interval'], // discarded frame reported
    [times[2],undefined,'short-interval'], // missing stats
    [1_060_800,7,'short-interval'], // overshoot > 2ms and interval > 7ms
    [1_061_900,7,'short-interval'], // interval within 7ms but residual > 2ms
    [1_089_600,7,'long-interval'], // one full buffer lost after late step
    [times[1],7,'duplicate'],
    [times[1]-1,7,'backward'],
  ]){
    const f=setup();emit(f,1,times[0]);emit(f,2,times[1]);
    assert.ok(!f.count.some(m=>m.state==='stop'));
    f.trackDiscards(after);emit(f,3,ts);
    assert.equal(f.diagnostics.at(-1).at(2),cause);
    assert.deepEqual(states(f.count).slice(-2),['stop','pcm']);
  }
  const w=scopedFixture();w.enable();w.packet(rate,frames,1_000_000);
  emit(w,1,times[0]);emit(w,2,times[1]);
  assert.equal(w.diagnostics.at(-1).at(2),'long-interval','WebAudio guard is unchanged');
});

test('one buffered TrackProcessor excursion must return to the original anchor before publication', () => {
  const rate=48000,frames=1024,step=frames*1e6/rate;
  const setup=(discards=7)=>{
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(discards);
    f.packet(rate,frames,1_000_000);
    // Establish the small pre-excursion residual (actual Chrome ~+0.234ms).
    f.tab.currentTime=8+frames/rate;f.packet(rate,frames,1_021_567);
    return f;
  };
  const late=1_048_666; // +5.766ms, cumulative +5.999ms
  const corrected=1_064_166; // -5.833ms, cumulative +0.166ms
  const emit=(f,i,ts,rateOverride=rate,framesOverride=frames)=>{
    f.tab.currentTime=8+i*frames/rate;f.packet(rateOverride,framesOverride,ts,i);
  };
  const pcm=f=>f.count.filter(m=>m.type==='pcm').map(m=>m.positionUs);
  const watch=f=>f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state);
  const ok=setup();emit(ok,2,late);
  assert.equal(pcm(ok).length,2,'no provisional PCM');
  assert.deepEqual(watch(ok),['start']);
  ok.tick(15.4);emit(ok,3,corrected);
  assert.deepEqual(pcm(ok),Array.from({length:4},(_,i)=>Math.round(8e6+i*step)));
  assert.deepEqual(watch(ok),['start']);
  assert.deepEqual(ok.count.filter(m=>m.type==='pcm').map(m=>m.firstSample),[0,0,2,3]);
  emit(ok,4,1_085_333);
  ok.tick(100);ok.runTimers();
  assert.deepEqual(pcm(ok),Array.from({length:5},(_,i)=>Math.round(8e6+i*step)));
  assert.deepEqual(watch(ok),['start'],'cancelled timer cannot retire accepted pair');

  for(const [name,alter,next] of [
    ['unpaired long interval',()=>{},1_070_000],
    ['full buffer missing',()=>{},1_091_500],
    ['duplicate',()=>{},late],
    ['backward',()=>{},late-1],
    ['too short',()=>{},1_061_500],
    ['discarded',f=>f.trackDiscards(8),corrected],
    ['stats lost',f=>f.trackDiscards(undefined),corrected],
    ['processor replaced',f=>f.trackDiscards(7),corrected],
    ['deadline elapsed',f=>f.tick(100),corrected],
    ['rate changed',()=>{},corrected],
    ['smaller buffer',()=>{},corrected],
  ]){
    const f=setup();emit(f,2,late);assert.equal(pcm(f).length,2,name);
    alter(f);emit(f,3,next,name==='rate changed'?44100:rate,name==='smaller buffer'?512:frames);
    assert.deepEqual(watch(f),['start','stop'],name);
    assert.equal(pcm(f).length,3,name);
    assert.deepEqual(states(f.count).slice(-2),['stop','pcm'],name);
  }
  const timeout=setup();emit(timeout,2,late);timeout.tick(100);timeout.runTimers();
  assert.deepEqual(watch(timeout),['start','stop']);
  assert.equal(pcm(timeout).length,2,'no PCM after isolated timeout');
  const changed=setup();emit(changed,2,late);changed.replaceRevision();
  changed.tick(201);changed.runTimers();emit(changed,3,corrected);
  assert.deepEqual(watch(changed),['start','stop','start']);
  assert.equal(pcm(changed).length,3,'old buffered data never crosses revision');
  const noStats=setup(undefined);
  // Passing undefined to the default parameter uses 7; explicitly remove it.
  noStats.trackDiscards(undefined);emit(noStats,2,late);
  assert.deepEqual(watch(noStats),['start','stop']);
  const discarded=setup();discarded.trackDiscards(8);emit(discarded,2,late);
  assert.deepEqual(watch(discarded),['start','stop']);
});

test('a cumulative excursion with a smaller positive interval must also prove the same anchor return', () => {
  // Real Chrome hidden B while opening unassigned candidate 3:
  // prior residual +1.934ms, interval +3.667ms, residual +5.601ms,
  // next interval -5.434ms and residual +0.167ms. Synthetic waveform
  // diagnostics independently found contiguous PCM in both packets.
  const rate=48000,frames=1024,step=frames*1e6/rate;
  const start=()=> {
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(7);
    f.packet(rate,frames,1_000_000);f.tab.currentTime=8+frames/rate;
    f.packet(rate,frames,1_023_267);return f;
  };
  const late=1_048_268,returned=1_064_167;
  const emit=(f,i,t)=>{f.tab.currentTime=8+i*frames/rate;f.packet(rate,frames,t,i);};
  const pcm=f=>f.count.filter(m=>m.type==='pcm');
  const watch=f=>f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state);
  const good=start();emit(good,2,late);
  assert.deepEqual(watch(good),['start']);
  assert.equal(pcm(good).length,2,'suspect buffer must not be published yet');
  good.tick(14.5);emit(good,3,returned);
  assert.deepEqual(watch(good),['start']);
  assert.deepEqual(pcm(good).map(m=>m.positionUs),Array.from({length:4},(_,i)=>Math.round(8e6+i*step)));
  assert.deepEqual(pcm(good).map(m=>m.firstSample),[0,0,2,3]);

  for(const [name,modify,next] of [
    ['missing full buffer',()=>{},1_091_500],
    ['no return',()=>{},1_069_601],
    ['discard increased',f=>f.trackDiscards(8),returned],
    ['discard unknown',f=>f.trackDiscards(undefined),returned],
    ['deadline expired',f=>f.tick(100),returned],
    ['duplicate',()=>{},late],
    ['backward',()=>{},late-1],
  ]){
    const f=start();emit(f,2,late);assert.equal(pcm(f).length,2,name);
    modify(f);emit(f,3,next);
    assert.deepEqual(watch(f),['start','stop'],name);
    assert.deepEqual(states(f.count).slice(-2),['stop','pcm'],name);
    assert.equal(pcm(f).length,3,name);
  }
  const timed=start();emit(timed,2,late);timed.tick(100);timed.runTimers();
  assert.deepEqual(watch(timed),['start','stop']);
  assert.equal(pcm(timed).length,2);
  const revised=start();emit(revised,2,late);revised.replaceRevision();
  revised.tick(201);revised.runTimers();emit(revised,3,returned);
  assert.deepEqual(watch(revised),['start','stop','start']);
  assert.equal(pcm(revised).length,3);
  const wide=start();emit(wide,2,1_050_000); // residual > existing pair limit
  assert.deepEqual(watch(wide),['start','stop']);
});

test('observed 8ms Chrome excursion holds actual PCM until a tightly compensated return', () => {
  // Real Chrome fourth unassigned candidate: previous residual +32us;
  // +8.068ms long interval, then -8.134ms short interval, cumulative -34us.
  const rate=48000,frames=1024,step=frames*1e6/rate;
  const start=(prior=32)=>{
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(7);
    f.packet(rate,frames,1_000_000);
    f.tab.currentTime=8+frames/rate;
    f.packet(rate,frames,Math.round(1e6+step+prior));
    return f;
  };
  const late=1_050_767,returned=1_063_966;
  const emit=(f,i,t,frameCount=frames,sampleRate=rate)=>{
    f.tab.currentTime=8+i*frames/rate;f.packet(sampleRate,frameCount,t,i);
  };
  const pcm=f=>f.count.filter(m=>m.type==='pcm');
  const watch=f=>f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state);
  const good=start();emit(good,2,late);
  assert.deepEqual(watch(good),['start']);
  assert.equal(pcm(good).length,2,'no speculative sample publication');
  good.tick(12.6);emit(good,3,returned);
  assert.deepEqual(watch(good),['start']);
  assert.deepEqual(pcm(good).map(m=>m.positionUs),Array.from({length:4},(_,i)=>Math.round(8e6+i*step)));
  assert.deepEqual(pcm(good).map(m=>m.firstSample),[0,0,2,3]);
  emit(good,4,1_085_333);good.tick(100);good.runTimers();
  assert.deepEqual(watch(good),['start']);
  assert.equal(pcm(good).length,5);

  for (const [name,alter,next,nextFrames,nextRate] of [
    ['no compensation',()=>{},1_072_100],
    ['whole missing frame',()=>{},1_093_433],
    ['duplicate',()=>{},late],
    ['backward',()=>{},late-1],
    ['not within 500us of anchor',()=>{},1_064_900],
    ['too early return',()=>{},1_063_200],
    ['discarded',f=>f.updateTrackDiscards(8),returned],
    ['discard stat unavailable',f=>f.updateTrackDiscards(undefined),returned],
    ['processor replaced',f=>f.trackDiscards(7),returned],
    ['reader replaced',f=>f.replaceReader(),returned],
    ['late callback',f=>f.tick(100),returned],
    ['geometry changed',()=>{},returned,1536],
    ['rate changed',()=>{},returned,1024,44100],
  ]){
    const f=start();emit(f,2,late);assert.equal(pcm(f).length,2,name);
    alter(f);emit(f,3,next,nextFrames,nextRate);
    assert.deepEqual(watch(f),['start','stop'],name);
    assert.equal(pcm(f).length,3,name);
    assert.deepEqual(states(f.count).slice(-2),['stop','pcm'],name);
  }
  const timed=start();emit(timed,2,late);timed.tick(100);timed.runTimers();
  assert.deepEqual(watch(timed),['start','stop']);
  assert.equal(pcm(timed).length,2);
  const oldBoundary=start(0);emit(oldBoundary,2,1_050_000);
  assert.equal(pcm(oldBoundary).length,2);
  oldBoundary.tick(100);oldBoundary.runTimers();
  assert.deepEqual(watch(oldBoundary),['start','stop']);
  const revised=start();emit(revised,2,late);revised.replaceRevision();
  revised.tick(201);revised.runTimers();emit(revised,3,returned);
  assert.deepEqual(watch(revised),['start','stop','start']);
  assert.equal(pcm(revised).length,3);
  for (const [name,f,t] of [
    ['above 8.5ms cap',start(),1_051_500],
    ['prior drift above 500us',start(900),1_051_635],
  ]){
    emit(f,2,t);assert.deepEqual(watch(f),['start','stop'],name);
  }
  // Other buffer geometries and WebAudio retain their prior bounds.
  for(const [mode,r,n] of [['track',44100,1024],['track',48000,1536],['track',48000,512],['webaudio',48000,1024]]){
    const f=scopedFixture();f.enable();
    if(mode==='track'){f.trackClockFixture();f.trackDiscards(7);}
    f.packet(r,n,1_000_000);f.tab.currentTime+=n/r;
    f.packet(r,n,Math.round(1e6+n*1e6/r+8068));
    assert.deepEqual(watch(f),['start','stop'],mode+'/'+r+'/'+n);
  }
  const smaller=scopedFixture();smaller.enable();smaller.trackClockFixture();smaller.trackDiscards(7);
  smaller.packet(rate,512,1_000_000);smaller.tab.currentTime+=512/rate;
  smaller.packet(rate,frames,1_010_667);smaller.tab.currentTime+=frames/rate;
  smaller.packet(rate,frames,1_040_068);
  assert.deepEqual(watch(smaller),['start','stop'],'previous smaller frame limits all subsequent holds');
});

test('small negative clock bias can return across the absolute 500us boundary without re-anchoring', () => {
  // Actual candidate browsing CI: residual -468us, then +7699us and
  // -534us. All three waveform landmarks were contiguous, with zero
  // reported discard delta; both adjacent errors are below 40%.
  const rate=48000,frames=1024,step=frames*1e6/rate;
  const start=(prior=-468)=>{
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(7);
    f.packet(rate,frames,1_000_000);f.tab.currentTime=8+frames/rate;
    f.packet(rate,frames,Math.round(1e6+step+prior));return f;
  };
  const late=1_050_366,returned=1_063_466;
  const emit=(f,i,t,n=frames,r=rate)=>{
    f.tab.currentTime=8+i*frames/rate;f.packet(r,n,t,i);
  };
  const pcm=f=>f.count.filter(m=>m.type==='pcm');
  const watch=f=>f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state);
  const good=start();emit(good,2,late);
  assert.equal(pcm(good).length,2,'hold suspect actual PCM');
  assert.deepEqual(watch(good),['start']);
  good.tick(13.1);emit(good,3,returned);
  assert.deepEqual(watch(good),['start']);
  assert.deepEqual(pcm(good).map(m=>m.positionUs),Array.from({length:4},(_,i)=>Math.round(8e6+i*step)));
  assert.deepEqual(pcm(good).map(m=>m.firstSample),[0,0,2,3]);
  emit(good,4,1_084_799);good.tick(100);good.runTimers();
  assert.equal(pcm(good).at(-1).positionUs,Math.round(8e6+4*step));
  assert.deepEqual(watch(good),['start']);

  // The original prior anchor remains binding. Over 500us return
  // displacement, source/reader/geometry changes or real loss retire.
  for(const [name,modify,next,n,r] of [
    ['return displacement >500us',()=>{},1_063_000],
    ['whole buffer missing',()=>{},1_084_799],
    ['no compensation',()=>{},1_071_699],
    ['duplicate',()=>{},late],
    ['backward',()=>{},late-1],
    ['discarded',f=>f.updateTrackDiscards(8),returned],
    ['discard stat lost',f=>f.updateTrackDiscards(undefined),returned],
    ['processor replaced',f=>f.trackDiscards(7),returned],
    ['reader replaced',f=>f.replaceReader(),returned],
    ['deadline elapsed',f=>f.tick(100),returned],
    ['changed geometry',()=>{},returned,1536],
    ['changed rate',()=>{},returned,frames,44100],
  ]){
    const f=start();emit(f,2,late);assert.equal(pcm(f).length,2,name);
    modify(f);emit(f,3,next,n,r);
    assert.deepEqual(watch(f),['start','stop'],name);
    assert.equal(pcm(f).length,3,name);
  }
  // Isolate the prior-displacement limit with both intervals inside
  // the 40% cap, rather than relying on an over-limit adjacent step.
  const drift=start();emit(drift,2,1_049_900);
  assert.equal(pcm(drift).length,2);
  emit(drift,3,1_063_000);
  assert.deepEqual(watch(drift),['start','stop']);
  // A successive extended excursion cannot use the new case to ratchet
  // the small prior bias toward the ordinary cumulative limit.
  const repeated=start();emit(repeated,2,late);emit(repeated,3,returned);
  assert.deepEqual(watch(repeated),['start']);
  emit(repeated,4,1_093_001);
  assert.deepEqual(watch(repeated),['start','stop']);
  // A zero or positive prior cannot use the negative-bias case and
  // cannot move the original sample anchor by more than 500us.
  for(const prior of [0,200]){
    const f=start(prior);emit(f,2,late);assert.equal(pcm(f).length,2);
    emit(f,3,returned);assert.deepEqual(watch(f),['start','stop']);
  }
  const revised=start();emit(revised,2,late);revised.replaceRevision();
  revised.tick(201);revised.runTimers();emit(revised,3,returned);
  assert.deepEqual(watch(revised),['start','stop','start']);
  assert.equal(pcm(revised).length,3);
});

test('Chrome crossing the fixed anchor only publishes a tightly returned pair', () => {
  // Chrome 160 candidate browsing: prior residual -4.699ms,
  // +5.366ms interval gives +0.667ms residual, then -5.432ms gives
  // -4.765ms residual. Independent PCM reference confirmed zero gap.
  const rate=48000,frames=1024,step=frames*1e6/rate;
  const start=(prior=-4699)=>{
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(7);
    f.packet(rate,frames,1_000_000);f.tab.currentTime=8+frames/rate;
    f.packet(rate,frames,Math.round(1e6+step+prior));return f;
  };
  const late=1_043_334,returned=1_059_235;
  const emit=(f,i,t,n=frames,r=rate)=>{
    f.tab.currentTime=8+i*frames/rate;f.packet(r,n,t,i);
  };
  const pcm=f=>f.count.filter(m=>m.type==='pcm');
  const watch=f=>f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state);
  const good=start();emit(good,2,late);
  assert.equal(pcm(good).length,2,'no early publication');
  assert.deepEqual(watch(good),['start']);
  good.tick(15.8);emit(good,3,returned);
  assert.deepEqual(watch(good),['start']);
  assert.deepEqual(pcm(good).map(m=>m.positionUs),Array.from({length:4},(_,i)=>Math.round(8e6+i*step)));
  assert.deepEqual(pcm(good).map(m=>m.firstSample),[0,0,2,3]);
  emit(good,4,1_080_568);
  assert.equal(pcm(good).at(-1).positionUs,Math.round(8e6+4*step));
  assert.deepEqual(watch(good),['start']);
  for(const [name,alter,next,n,r] of [
    ['no compensation',()=>{},1_064_667],
    ['return to zero instead of previous residual',()=>{},1_064_000],
    ['drift over 500us',()=>{},1_059_899],
    ['outside existing residual envelope',()=>{},1_058_000],
    ['whole missing buffer',()=>{},1_085_333],
    ['duplicate',()=>{},late],
    ['backward',()=>{},late-1],
    ['discarded',f=>f.updateTrackDiscards(8),returned],
    ['processor replaced',f=>f.trackDiscards(7),returned],
    ['reader replaced',f=>f.replaceReader(),returned],
    ['late callback',f=>f.tick(100),returned],
    ['changed geometry',()=>{},returned,1536],
    ['changed rate',()=>{},returned,frames,44100],
  ]){
    const f=start();emit(f,2,late);assert.equal(pcm(f).length,2,name);
    alter(f);emit(f,3,next,n,r);
    assert.deepEqual(watch(f),['start','stop'],name);
    assert.equal(pcm(f).length,3,name);
  }
  const timed=start();emit(timed,2,late);timed.tick(100);timed.runTimers();
  assert.deepEqual(watch(timed),['start','stop']);
  assert.equal(pcm(timed).length,2);
  const revised=start();emit(revised,2,late);revised.replaceRevision();
  revised.tick(201);revised.runTimers();emit(revised,3,returned);
  assert.deepEqual(watch(revised),['start','stop','start']);
  assert.equal(pcm(revised).length,3);

  // No wider envelope for a different geometry or after a smaller
  // period was observed earlier in this same scope.
  const other=scopedFixture();other.enable();other.trackClockFixture();other.trackDiscards(7);
  other.packet(rate,960,1_000_000);other.tab.currentTime+=960/rate;
  other.packet(rate,960,1_015_301);other.tab.currentTime+=960/rate;
  other.packet(rate,960,1_040_667);
  assert.deepEqual(watch(other),['start','stop']);
  const smaller=scopedFixture();smaller.enable();smaller.trackClockFixture();smaller.trackDiscards(7);
  smaller.packet(rate,960,1_000_000);smaller.tab.currentTime+=960/rate;
  smaller.packet(rate,frames,1_015_301);smaller.tab.currentTime+=frames/rate;
  smaller.packet(rate,frames,1_042_000);
  assert.deepEqual(watch(smaller),['start','stop']);
  // Independently measured A: prior +0.166ms, excursion +8.367ms,
  // residual +8.533ms, then -8.533ms exactly to the original anchor.
  const a=start(166);
  emit(a,2,1_051_200);assert.equal(pcm(a).length,2);
  a.tick(12.4);emit(a,3,1_064_000);
  assert.deepEqual(watch(a),['start']);
  assert.equal(pcm(a).length,4);
  // Strictly beyond 40% of a buffer is still rejected.
  const beyond=start(166);emit(beyond,2,1_051_201);
  assert.deepEqual(watch(beyond),['start','stop']);
});

test('candidate browsing clock crosses both sides of the existing bounded envelope', () => {
  // Chrome 160 run 52669404116, candidate 2, independent B:
  // -3.1ms prior, +5.967ms adjacent error to +2.867ms cumulative,
  // then -5.933ms to -3.067ms. The actual synthetic-reference PCM
  // had zero missing samples before and after the fault.
  const rate=48000,frames=1024,step=frames*1e6/rate;
  const start=()=>{
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(7);
    f.packet(rate,frames,1_000_000);f.tab.currentTime=8+frames/rate;
    f.packet(rate,frames,1_018_233);return f;
  };
  const late=1_045_533,returned=1_060_933;
  const emit=(f,i,t,n=frames,r=rate)=>{
    f.tab.currentTime=8+i*frames/rate;f.packet(r,n,t,i);
  };
  const pcm=f=>f.count.filter(m=>m.type==='pcm');
  const watch=f=>f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state);
  const good=start();emit(good,2,late);
  assert.equal(pcm(good).length,2,'hold actual late buffer before proof');
  assert.deepEqual(watch(good),['start']);
  good.tick(15.4);emit(good,3,returned);
  assert.deepEqual(watch(good),['start']);
  assert.deepEqual(pcm(good).map(m=>m.positionUs),Array.from({length:4},(_,i)=>Math.round(8e6+i*step)));
  assert.deepEqual(pcm(good).map(m=>m.firstSample),[0,0,2,3]);
  emit(good,4,1_082_266);good.tick(100);good.runTimers();
  assert.equal(pcm(good).length,5);assert.deepEqual(watch(good),['start']);
  for(const [name,alter,next,n,r] of [
    ['no return',()=>{},1_066_866],
    ['return to original zero, not prior residual',()=>{},1_064_000],
    ['drift exceeds 500us from prior residual',()=>{},1_061_402],
    ['whole missing buffer',()=>{},1_082_266],
    ['duplicate',()=>{},late],
    ['backward',()=>{},late-1],
    ['discarded',f=>f.updateTrackDiscards(8),returned],
    ['discard stat unavailable',f=>f.updateTrackDiscards(undefined),returned],
    ['processor replaced',f=>f.trackDiscards(7),returned],
    ['reader replaced',f=>f.replaceReader(),returned],
    ['late callback',f=>f.tick(100),returned],
    ['changed geometry',()=>{},returned,1536],
    ['changed rate',()=>{},returned,frames,44100],
  ]){
    const f=start();emit(f,2,late);assert.equal(pcm(f).length,2,name);
    alter(f);emit(f,3,next,n,r);
    assert.deepEqual(watch(f),['start','stop'],name);
    assert.equal(pcm(f).length,3,name);
    assert.deepEqual(states(f.count).slice(-2),['stop','pcm'],name);
  }
  const timeout=start();emit(timeout,2,late);timeout.tick(100);timeout.runTimers();
  assert.equal(pcm(timeout).length,2);assert.deepEqual(watch(timeout),['start','stop']);
  const wide=start();emit(wide,2,1_047_800); // positive residual >5ms and interval >7ms
  assert.deepEqual(watch(wide),['start','stop']);
  const revised=start();emit(revised,2,late);revised.replaceRevision();
  revised.tick(201);revised.runTimers();emit(revised,3,returned);
  assert.deepEqual(watch(revised),['start','stop','start']);
  assert.equal(pcm(revised).length,3);
});

test('clock retirement logs only the capture path and fault category, once per watch', () => {
  const cases = [
    ['track', 'duplicate', [1_000_000]],
    ['webaudio', 'backward', [999_999]],
    ['webaudio', 'long-interval', [1_021_333]],
    ['webaudio', 'short-interval', [1_008_000]],
    // Adjacent deviations under 2ms each can still fail the cumulative check.
    ['track', 'cumulative-drift', [1_011_767, 1_023_534]],
    ['track', 'invalid-source-clock', [null]],
  ];
  for (const [mode, cause, times] of cases) {
    const f = scopedFixture();
    f.enable();
    if (mode === 'track') f.trackClockFixture();
    f.packet(48000, 512, 1_000_000);
    for (const time of times) f.packet(48000, 512, time);
    // This has no active scoped watch left to retire.
    f.packet(48000, 512, null);
    assert.deepEqual(f.diagnostics, [
      ['[BrowserPort] Audio watch retired:', 'sample-clock-discontinuity'],
      ['[BrowserPort] Audio clock fault:', mode, cause, 'unavailable'],
    ], cause);
    assert.deepEqual(states(f.count).filter(s => s === 'start' || s === 'stop'), ['start', 'stop']);
  }
});

test('clock retirement reports coarse discarded-frame evidence for this watch only', () => {
  for (const [before, after, evidence] of [
    [15, 16, 'discarded'],
    [16, 16, 'no-discard-reported'],
    [16, 0, 'unavailable'],
    [undefined, 1, 'unavailable'],
  ]) {
    const f = scopedFixture();
    f.enable();
    f.trackClockFixture();
    f.trackDiscards(before);
    f.packet(48000, 512, 1_000_000);
    f.trackDiscards(after);
    f.packet(48000, 512, 1_021_333);
    assert.deepEqual(f.diagnostics.at(-1),
      ['[BrowserPort] Audio clock fault:', 'track', 'long-interval', evidence]);
    assert.deepEqual(f.count.filter(m=>m.state==='stop'),[
      {type:'audio-source-v1',state:'stop',playerId:1,sourceDetail:'sample-clock-discontinuity'}
    ]);
  }
});

test('repeated faulty track clocks retire old scope and switch once to WebAudio', () => {
  const f=scopedFixture();f.enable();f.trackClockFixture();
  f.packet(48000,512,1_000_000);
  f.packet(48000,512,1_000_000); // duplicated track timestamp
  f.tick(20);f.packet(48000,512,1_021_333);
  f.packet(48000,512,1_021_333);
  f.tick(20);f.packet(48000,512,1_042_667);
  const before=f.count.length;
  f.packet(48000,512,1_042_667);
  assert.equal(f.graphSwitches(),1);
  assert.equal(f.count.length,before,'no PCM from the callback that switched graphs');
  assert.equal(f.count.filter(m=>m.type==='audio-source-v1'&&m.state==='stop').length,1);
  f.tick(201);f.packet(44100,2048,2_000_000);
  assert.deepEqual(states(f.count).slice(-3),['start','playback','pcm']);
  f.tab.currentTime+=2048/44100;f.packet(44100,2048,2_046_440);
  assert.equal(f.graphSwitches(),1);
});

test('a transient YouTube ad closes scoped PCM and an active ad sends no legacy PCM', () => {
  const f = scopedFixture(true);
  f.enable();
  f.packet();
  const obs = f.observers.at(-1);
  assert.deepEqual(states(f.count).slice(-3), ['start', 'playback', 'pcm']);
  obs.callback([{ oldValue: 'html5-video-player ad-showing' }]);
  assert.equal(obs.disconnected, true);
  assert.equal(states(f.count).at(-1), 'stop');
  f.packet();
  assert.equal(states(f.count).at(-1), 'pcm');
  f.tick(201);
  f.classes('html5-video-player ad-interrupting');
  const before = f.count.length;
  f.packet();
  assert.equal(f.count.length, before, 'even legacy audio must not publish the ad');
});


test('same-element media replacement retires scoped PCM until a new capture is bound', () => {
  const f = scopedFixture();
  f.enable();
  f.packet();
  assert.deepEqual(states(f.count).slice(-3), ['start', 'playback', 'pcm']);
  f.tab.srcObject = {};
  f.packet();
  assert.deepEqual(states(f.count).slice(-2), ['stop', 'pcm']);
  f.tab.currentSrc = 'blob:replacement';
  f.event('loadedmetadata');
  f.tick(500);
  f.packet();
  assert.equal(f.count.filter(m => m.type === 'audio-source-v1' && m.state === 'start').length, 1);
});

test('a late interval just outside the bound while residual remains inside needs a real confirming packet', () => {
  // Chrome candidate 3 A: prior -0.201ms residual, +5.167ms
  // interval, +4.966ms residual, then -5.033ms interval and
  // -0.068ms residual. Independent fixture PCM had zero gap.
  const rate=48000,frames=1024,step=frames*1e6/rate;
  const start=()=>{
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(7);
    f.packet(rate,frames,1_000_000);
    f.tab.currentTime=8+frames/rate;f.packet(rate,frames,1_021_133);
    return f;
  };
  const emit=(f,i,t)=>{f.tab.currentTime=8+i*frames/rate;f.packet(rate,frames,t,i);};
  const late=1_047_633,returned=1_063_933;
  const pcm=f=>f.count.filter(m=>m.type==='pcm');
  const watch=f=>f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state);
  const good=start();emit(good,2,late);
  assert.deepEqual(watch(good),['start']);
  assert.equal(pcm(good).length,2,'no provisional PCM');
  good.tick(16.3);emit(good,3,returned);
  assert.deepEqual(watch(good),['start']);
  assert.deepEqual(pcm(good).map(m=>m.positionUs),Array.from({length:4},(_,i)=>Math.round(8e6+i*step)));
  assert.deepEqual(pcm(good).map(m=>m.firstSample),[0,0,2,3]);
  emit(good,4,1_085_333);
  good.tick(100);good.runTimers();
  assert.equal(pcm(good).length,5);
  assert.deepEqual(watch(good),['start']);
  for(const [name,alter,next] of [
    ['no compensating return',()=>{},1_068_966],
    ['whole buffer gap',()=>{},1_090_299],
    ['duplicate',()=>{},late],
    ['discard increase',f=>f.updateTrackDiscards(8),returned],
    ['unknown discards',f=>f.updateTrackDiscards(undefined),returned],
    ['reader replacement',f=>f.replaceReader(),returned],
    ['expired pair',f=>f.tick(100),returned],
  ]){
    const f=start();emit(f,2,late);
    assert.equal(pcm(f).length,2,name);
    alter(f);emit(f,3,next);
    assert.deepEqual(watch(f),['start','stop'],name);
    assert.deepEqual(states(f.count).slice(-2),['stop','pcm'],name);
  }
  const timed=start();emit(timed,2,late);timed.tick(100);timed.runTimers();
  assert.deepEqual(watch(timed),['start','stop']);
  assert.equal(pcm(timed).length,2);
});

test('fixed cumulative cap can retain a larger adjacent excursion only from ordinary negative clock bias', () => {
  // Actual Chrome 160 CI 52984754267, A while opening an unassigned candidate:
  // residual -0.935ms, late interval +9.167ms -> residual +8.232ms,
  // next interval -9.033ms -> residual -0.801ms. Independent fixture
  // waveform matched both packets with zero missing PCM and no discards.
  const rate=48000,frames=1024,step=frames*1e6/rate;
  const start=(prior=-935,initialFrames=frames)=>{
    const f=scopedFixture();f.enable();f.trackClockFixture();f.trackDiscards(7);
    f.packet(rate,initialFrames,1_000_000);
    f.tab.currentTime=8+initialFrames/rate;
    f.packet(rate,frames,Math.round(1e6+initialFrames*1e6/rate+prior));
    return f;
  };
  const emit=(f,i,t,n=frames,r=rate)=>{f.tab.currentTime=8+i*frames/rate;f.packet(r,n,t,i);};
  const late=1_050_899,returned=1_063_199;
  const pcm=f=>f.count.filter(m=>m.type==='pcm');
  const watch=f=>f.count.filter(m=>m.state==='start'||m.state==='stop').map(m=>m.state);
  const f=start();emit(f,2,late);
  assert.deepEqual(watch(f),['start']);
  assert.equal(pcm(f).length,2,'never publish the held packet before proof');
  f.tick(12.7);emit(f,3,returned);
  assert.deepEqual(watch(f),['start']);
  assert.deepEqual(pcm(f).map(m=>m.positionUs),Array.from({length:4},(_,i)=>Math.round(8e6+i*step)));
  assert.deepEqual(pcm(f).map(m=>m.firstSample),[0,0,2,3]);
  emit(f,4,1_084_532);f.tick(100);f.runTimers();
  assert.equal(pcm(f).length,5);assert.deepEqual(watch(f),['start']);

  for(const [name,alter,next,n,r] of [
    ['no compensating return',()=>{},1_072_232],
    ['zero instead of the original negative residual',()=>{},1_064_000],
    ['fixed-anchor drift beyond 500us',()=>{},1_063_700],
    ['whole buffer lost',()=>{},1_084_532],
    ['duplicate',()=>{},late],
    ['backward',()=>{},late-1],
    ['discard increase',f=>f.updateTrackDiscards(8),returned],
    ['discard unknown',f=>f.updateTrackDiscards(undefined),returned],
    ['reader replacement',f=>f.replaceReader(),returned],
    ['processor replacement',f=>f.trackDiscards(7),returned],
    ['too late',f=>f.tick(100),returned],
    ['geometry change',()=>{},returned,1536],
    ['rate change',()=>{},returned,frames,44100],
  ]){
    const f=start();emit(f,2,late);
    assert.equal(pcm(f).length,2,name);assert.deepEqual(watch(f),['start'],name);
    alter(f);emit(f,3,next,n,r);
    assert.deepEqual(watch(f),['start','stop'],name);
    assert.equal(pcm(f).length,3,name);
    assert.deepEqual(states(f.count).slice(-2),['stop','pcm'],name);
  }
  const timed=start();emit(timed,2,late);timed.tick(100);timed.runTimers();
  assert.deepEqual(watch(timed),['start','stop']);assert.equal(pcm(timed).length,2);
  for(const [name,prior,t] of [
    ['existing cumulative cap exceeded',-935,1_051_201],
    ['near half-buffer ambiguity',-1800,1_050_900],
    ['positive previous residual cannot widen adjacent cap',166,1_051_201],
    ['previous residual outside ordinary +-2ms',-2500,1_050_000],
  ]){
    const f=start(prior);emit(f,2,t);
    assert.deepEqual(watch(f),['start','stop'],name);
  }
  const smaller=start(-935,512);
  smaller.tab.currentTime=8+1536/rate;
  smaller.packet(rate,frames,Math.round(1e6+1536*1e6/rate+8232));
  assert.deepEqual(watch(smaller),['start','stop'],'a previous shorter buffer keeps its stricter cap');
});
