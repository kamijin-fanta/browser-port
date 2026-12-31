import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extention/content.js', import.meta.url), 'utf8');
const entry = '  consumePendingSearchRequest();\n}';

function fixture(youtube = false) {
  const events = new Map();
  const messages = [];
  const frames = [];
  const delayed = [];
  const sockets = [];
  const videoTracks = [];
  const timers = new Map();
  const intervals = new Map();
  const observers = [];
  let classes = "html5-video-player";
  const moviePlayer = { getAttribute: () => classes };
  class RelaySocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    readyState = RelaySocket.CONNECTING;
    sent = [];
    constructor() { sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = RelaySocket.CLOSED; }
  }
  let listener, starts = 0, closes = 0, tracksStopped = 0;
  let wallOffset=0, monotonicOffset=0;
  const captureDeadlines=new Map();
  const video = {
    readyState: 4, currentSrc: 'a.mp4', srcObject: null,
    closest: () => youtube ? moviePlayer : null,
    addEventListener(type, handler) { if (type === 'loadeddata') delayed.push(handler); },
    removeEventListener() {},
    captureStream() {
      const track = { stop() { tracksStopped++; } };
      videoTracks.push(track);
      return { getVideoTracks: () => [track], getAudioTracks: () => [] };
    },
  };
  let selectedVideo = video;
  const socket = {
    readyState: 1,
    close() { closes++; this.readyState = 3; },
    send(data) { frames.push(JSON.parse(data)); },
  };
  const track = { stop() { tracksStopped++; } };
  const ctx = {
    video, socket, track, URL,
    Date: {now:()=>Date.now()+wallOffset},
    performance: {now:()=>performance.now()+monotonicOffset}, WebSocket: RelaySocket,
    console: { log() {}, warn() {}, error() {} },
    setTimeout(fn) { const id = Symbol(); timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn) { const id = Symbol(); intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
    fireInterval(id) { intervals.get(id)?.(); },
    location: { href: youtube ? 'https://www.youtube.com/watch?v=fixture' : 'https://example.test/video' },
    started() { starts++; },
    window: { addEventListener(name, handler) { events.set(name, handler); } },
    document: { body: {}, querySelector: () => selectedVideo, addEventListener(name, handler) { events.set(name, handler); } },
    MutationObserver: class { constructor(callback) { this.callback=callback; observers.push(this); } observe(target) {this.target=target;} disconnect() {this.disconnected=true;} },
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
      lastVideoStream = video.srcObject;
      webSocket = socket;
      videoTrack = track;
      audioTrack = track;
      announcedVideoEncoder = {};
      nativeGrant = { token: 'grant-a' };
    };
    let encoderCloses=0;
    globalThis.configuredCapture = () => {
      encoder = { state:'configured', close() { encoderCloses++; this.state='closed'; } };
      audioCaptureMode='webaudio';
      audioProcessorNode={ disconnect(){} };
      videoWatchSupported=true; audioWatchSupported=true;
      watchMediaKey='aabbccdd-1111-4444-8888-123456789abc';
    };
    globalThis.retained = () => ({media:controlMediaId, key:watchMediaKey, audio:!!audioProcessorNode,
      encoder:!!encoder, encoderCloses, grant:!!nativeGrant, scopes:!!announcedVideoEncoder});
    globalThis.openRelay = (id, player) => {
      captureActive = true;
      currentPlayerId = player;
      currentCaptureId = id;
      connectWebSocket();
    };
    globalThis.waitForData = () => {
      videoElement = null;
      video.readyState = 1;
      return startCapture();
    };
    globalThis.recapture = () => {
      cleanup(true, true);
      return startCapture();
    };
    globalThis.instrumentStart = () => {
      startCapture = () => { started(); return true; };
    };
    globalThis.pollPlayback = () => reportPlayback(false);
    globalThis.reconnect = () => connectWebSocket();
    globalThis.statusHeartbeat = () => fireInterval(statusTimer);
    globalThis.stubEncoder = () => { maybeStartEncoding = () => {}; };
    globalThis.bindAd = () => observeYouTubeAdCapture(videoElement, currentCaptureId);
    globalThis.mediaCurrent = () => capturedVideoIsCurrent(videoElement);
    globalThis.recapturePending = () => recaptureTimer;
    globalThis.videoEvent = () => onPlaybackEvent({type:'timeupdate',currentTarget:video});
    globalThis.adHeld = () => youtubeAdHold;
  }`, ctx);
  const request = (message) => {
    if (['PREPARE_CAPTURE','START_CAPTURE'].includes(message.type) && !Object.hasOwn(message,'captureDeadlineMs')) {
      if (message.type==='PREPARE_CAPTURE') captureDeadlines.set(message.captureId,ctx.Date.now()+8000);
      message={...message,captureDeadlineMs:captureDeadlines.get(message.captureId)};
    }
    let response;
    listener(message, {}, x => { response = x; });
    return response;
  };
  return { ctx, events, messages, frames, delayed, video, request, sockets, timers, intervals, videoTracks,
    observers, classes: value => { classes = value; },
    select: value => { selectedVideo = value; },
    starts: () => starts, closes: () => closes, tracksStopped: () => tracksStopped,
    advance: (ms,wallMs=ms)=>{monotonicOffset+=ms;wallOffset+=wallMs;} };
}

test('unrelated video insertions do not retire an assigned current media scope', () => {
  const f=fixture();f.ctx.attachCapture('A');f.ctx.configuredCapture();f.ctx.instrumentStart();
  const backgroundVideo={nodeName:'VIDEO'};
  f.observers[0].callback([{addedNodes:[backgroundVideo],removedNodes:[]}]);
  assert.equal(f.ctx.recapturePending(),null);
  assert.equal(f.ctx.retained().grant,true);
  assert.equal(f.frames.length,0);
  const next={...f.video,currentSrc:'b.mp4'};
  f.select(next);
  f.observers[0].callback([{addedNodes:[{nodeName:'DIV',querySelector:()=>next}],removedNodes:[]}]);
  const timer=f.ctx.recapturePending();
  assert.ok(timer,'a genuinely changed selected video still requests recapture');
  f.timers.get(timer)();
  assert.equal(f.starts(),1);
  assert.equal(f.ctx.retained().grant,false);
});

test('removing the selected video detects the replacement without an added node', () => {
  const f=fixture();f.ctx.attachCapture('A');f.ctx.configuredCapture();f.ctx.instrumentStart();
  f.select({...f.video,currentSrc:'b.mp4'});
  f.observers[0].callback([{addedNodes:[],removedNodes:[{nodeName:'VIDEO'}]}]);
  assert.ok(f.ctx.recapturePending());
  f.timers.get(f.ctx.recapturePending())();
  assert.equal(f.starts(),1);
  assert.equal(f.ctx.retained().grant,false);
});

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

test('transport-only settings close the old grant but preserve current capture and audio graph', () => {
  const f=fixture();f.ctx.attachCapture('old');f.ctx.configuredCapture();f.ctx.stubEncoder();f.ctx.instrumentStart();
  assert.equal(f.request({type:'UPDATE_SETTINGS',captureId:'not-current',settings:{wsUrl:'ws://127.0.0.1:1845'}}),undefined);
  assert.equal(f.closes(),0);
  assert.equal(f.request({type:'UPDATE_SETTINGS',captureId:'old',settings:{wsUrl:'ws://127.0.0.1:1845'}}).ok,true);
  assert.equal(f.closes(),1);assert.equal(f.tracksStopped(),0);assert.equal(f.starts(),0);
  assert.deepEqual(JSON.parse(JSON.stringify(f.ctx.retained())),{media:'media-a',key:'aabbccdd-1111-4444-8888-123456789abc',audio:true,encoder:true,encoderCloses:0,grant:false,scopes:false});
  assert.equal(f.sockets.length,1);
  assert.deepEqual(f.frames.map(m=>m.type),['video-control-grant-v1','video-source-v1']);
});

test('encoder settings retire only video encoder, not audio graph or media tracks', () => {
  const f=fixture();f.ctx.attachCapture('old');f.ctx.configuredCapture();f.ctx.stubEncoder();f.ctx.instrumentStart();
  assert.equal(f.request({type:'UPDATE_SETTINGS',captureId:'old',settings:{bitrate:5000000}}).ok,true);
  assert.equal(f.tracksStopped(),0);assert.equal(f.starts(),0);
  assert.deepEqual(JSON.parse(JSON.stringify(f.ctx.retained())),{media:'media-a',key:'aabbccdd-1111-4444-8888-123456789abc',audio:true,encoder:false,encoderCloses:1,grant:false,scopes:false});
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


test('capture start requires an exact, unexpired deadline even if wall time rolls back',()=>{
  for(const wallMs of [9000,-1000]){
    const f=fixture();
    f.ctx.attachCapture('old');f.ctx.instrumentStart();
    const deadline=f.ctx.Date.now()+8000;
    const prepare=(id,expires=deadline)=>f.request({type:'PREPARE_CAPTURE',captureId:id,captureDeadlineMs:expires});
    const start=(id,expires=deadline)=>f.request({type:'START_CAPTURE',captureId:id,playerId:1,captureDeadlineMs:expires});
    assert.equal(f.request({type:'PREPARE_CAPTURE',captureId:'legacy',captureDeadlineMs:undefined}).ok,false);
    assert.equal(prepare('too-far',deadline+9000).ok,false);
    assert.equal(prepare('candidate').captureDeadlineMs,deadline);
    assert.equal(start('candidate',deadline+1).ok,false,'changed deadline may not consume the valid token');
    f.advance(9000,wallMs);
    assert.equal(start('candidate').ok,false,'expired consent withheld');
    assert.equal(f.starts(),0);
    assert.equal(f.closes(),0);
    assert.equal(f.ctx.retained().media,'media-a');
    const fresh=f.ctx.Date.now()+8000;
    assert.equal(prepare('fresh',fresh).ok,true);
    assert.equal(start('fresh',fresh).ok,true);
    assert.equal(f.starts(),1);
  }
});

test('STOP cancels only the exact prepared token and a late START cannot replace the live source',()=>{
  const f=fixture();f.ctx.attachCapture('old');f.ctx.instrumentStart();
  const deadline=f.ctx.Date.now()+8000;
  const prepare=id=>f.request({type:'PREPARE_CAPTURE',captureId:id,captureDeadlineMs:deadline});
  const start=id=>f.request({type:'START_CAPTURE',captureId:id,playerId:1,captureDeadlineMs:deadline});
  assert.equal(prepare('candidate').ok,true);
  assert.equal(f.request({type:'STOP_CAPTURE',captureId:'candidate'}).ok,true);
  assert.equal(start('candidate').ok,false);
  assert.equal(f.starts(),0);
  assert.equal(f.closes(),0);
  assert.equal(prepare('fresh').ok,true);
  assert.equal(f.request({type:'STOP_CAPTURE',captureId:'candidate'}).ok,true);
  assert.equal(start('fresh').ok,true);
  assert.equal(f.starts(),1);
});

test('a retired socket cannot register, report an error or cancel the new handshake timer', () => {
  const f = fixture();
  f.ctx.openRelay('old', 1);
  const old = f.sockets[0];
  const delayedOpen = old.onopen;
  const delayedError = old.onerror;
  const delayedClose = old.onclose;
  f.events.get('pagehide')({ persisted: true });
  f.events.get('pageshow')({ persisted: true });
  f.ctx.openRelay('new', 2);
  const current = f.sockets[1];
  const [timer] = f.timers.keys();
  delayedOpen();
  delayedError(new Error('late old socket'));
  delayedClose();
  assert.ok(f.timers.has(timer), 'the new handshake is still pending');
  assert.deepEqual(current.sent, []);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].status, 'document-hidden');

  current.readyState = 1;
  current.onopen();
  assert.deepEqual(current.sent.map(m => m.type), ['hello', 'register']);
  assert.equal(current.sent[1].playerId, 2);
  assert.equal(f.timers.size, 0);
  current.onerror(new Error('current relay unavailable'));
  assert.equal(f.messages.at(-1).captureId, 'new');
  assert.equal(f.messages.at(-1).status, 'error');
});


test('preparing a tab never authorizes replacement media on the same page', () => {
  const f = fixture();
  f.ctx.attachCapture('old');
  f.ctx.instrumentStart();
  const prepare = id => f.request({ type: 'PREPARE_CAPTURE', captureId: id }).ok;
  const start = id => f.request({ type: 'START_CAPTURE', playerId: 1, captureId: id }).ok;
  assert.equal(prepare('first'), true);
  f.select({ ...f.video });
  assert.equal(start('first'), false, 'same URL, different video element');
  f.select(f.video);
  assert.equal(start('first'), false, 'a rejected review cannot be replayed');
  assert.equal(prepare('second'), true);
  f.video.currentSrc = 'b.mp4';
  assert.equal(start('second'), false, 'same video element, different URL');
  assert.equal(prepare('third'), true);
  f.video.srcObject = {};
  assert.equal(start('third'), false, 'same element and URL, different media stream');
  assert.equal(prepare('fourth'), true);
  f.ctx.location.href += '#different';
  assert.equal(start('fourth'), false, 'a same-document route replacement needs review');
  assert.equal(f.starts(), 0);
  assert.deepEqual(f.frames, [], 'no revoke or change to the already running capture');
  assert.equal(f.closes(), 0);
  assert.equal(prepare('fresh'), true);
  assert.equal(start('fresh'), true);
  assert.equal(f.starts(), 1);
});

test('a delayed end from the old track cannot restart a recaptured deck', () => {
  const f = fixture();
  const id = 'same-player-assignment';
  assert.equal(f.request({ type: 'PREPARE_CAPTURE', captureId: id }).ok, true);
  assert.equal(f.request({ type: 'START_CAPTURE', playerId: 1, captureId: id }).ok, true);
  const firstTrack = f.videoTracks[0];
  const oldEnded = firstTrack.onended;
  // A same-player, same-element recapture retains its assignment and socket.
  assert.equal(f.ctx.recapture(), true);
  assert.equal(f.videoTracks.length, 2);
  const currentTrack = f.videoTracks[1];
  const originalTimers = [...f.timers.keys()];
  const originalStatus = f.messages.length;
  oldEnded(); // callback already queued before cleanup
  assert.equal(f.messages.length, originalStatus, 'no ended status for the replacement');
  assert.deepEqual([...f.timers.keys()], originalTimers, 'no stale recapture scheduled');

  currentTrack.onended();
  assert.equal(f.messages.at(-1).captureId, id);
  assert.equal(f.messages.at(-1).status, 'ended');
  assert.equal(f.timers.size, originalTimers.length + 1);
  f.events.get('pagehide')({ persisted: true });
  const afterLeaving = f.messages.length;
  oldEnded();
  assert.equal(f.messages.length, afterLeaving, 'a stopped capture cannot report old track state');
  assert.equal(f.timers.size, 0);
});

test('a reconnect publishes a paused playhead after registering on the new socket', () => {
  const start = (f, playerId) => {
    Object.assign(f.video, { currentTime: 21.25 + playerId, duration: 90, paused: true, playbackRate: 1 });
    const captureId = `paused-${playerId}`;
    assert.equal(f.request({ type: 'PREPARE_CAPTURE', captureId }).ok, true);
    assert.equal(f.request({ type: 'START_CAPTURE', playerId, captureId }).ok, true);
    const socket = f.sockets[0];
    socket.readyState = 1;
    socket.onopen();
    f.ctx.pollPlayback();
    return socket;
  };
  const a = fixture(), b = fixture();
  const old = start(a, 1);
  const other = start(b, 2);
  assert.equal(old.sent.find(m => m.type === 'playback').currentTime, 22.25);
  const untouched = other.sent.slice();

  old.close();
  old.onclose();
  a.ctx.reconnect();
  const current = a.sockets[1];
  current.readyState = 1;
  current.onopen();
  assert.deepEqual(current.sent.map(m => m.type), ['hello', 'register', 'playback']);
  assert.deepEqual(current.sent[2], {
    type: 'playback', playerId: 1, currentTime: 22.25, duration: 90,
    paused: true, playbackRate: 1, seeking: false,
  });
  a.ctx.pollPlayback();
  b.ctx.pollPlayback();
  assert.equal(current.sent.length, 3, 'unchanged ticks are still deduplicated on the new connection');
  assert.deepEqual(other.sent, untouched, 'the other deck does not republish or change');
});

test('a stalled relay handshake is retired and retried without touching the other deck', () => {
  const a = fixture(), b = fixture();
  a.ctx.openRelay('deck-a', 1);
  b.ctx.openRelay('deck-b', 2);
  const old = a.sockets[0];
  const oldOpen = old.onopen;
  const oldClose = old.onclose;
  const other = b.sockets[0];
  other.readyState = 1;
  other.onopen();
  const otherMessages = other.sent.slice();
  const [id] = a.timers.keys();
  const timeout = a.timers.get(id);
  a.timers.delete(id);
  timeout();
  assert.equal(old.readyState, 3, 'stalled socket must be closed');
  assert.equal(a.messages.at(-1).captureId, 'deck-a');
  assert.equal(a.messages.at(-1).status, 'error');
  assert.equal(a.sockets.length, 1, 'do not open a second socket in the timeout callback');
  assert.equal(a.intervals.size, 1, 'schedule one bounded retry');
  const [retry] = a.intervals.values();
  retry();
  assert.equal(a.sockets.length, 2);
  retry();
  assert.equal(a.sockets.length, 2, 'one connecting socket at a time');
  oldOpen();
  oldClose();
  assert.deepEqual(a.sockets[1].sent, [], 'late events cannot register through the retry');
  assert.equal(a.timers.size, 1, 'late events cannot clear the new deadline');

  a.events.get('pagehide')({ persisted: true });
  retry(); // queued before cleanup
  assert.equal(a.sockets.length, 2, 'no retry after leaving the page');
  assert.equal(a.intervals.size, 0);
  assert.equal(a.timers.size, 0);
  assert.deepEqual(other.sent, otherMessages);
  assert.equal(other.readyState, 1);
});

test('recapturing the same media while connecting keeps the original handshake deadline', () => {
  const a = fixture();
  a.ctx.openRelay('deck-a', 1);
  const [timer] = a.timers.keys();
  assert.equal(a.ctx.recapture(), true);
  assert.equal(a.sockets.length, 1);
  assert.deepEqual([...a.timers.keys()], [timer], 'retaining the socket must retain its deadline');
  a.sockets[0].readyState = 1;
  a.sockets[0].onopen();
  assert.equal(a.timers.size, 0, 'successful open clears that deadline');
});

test('the status heartbeat cannot turn a disconnected relay back to capturing', () => {
  const f = fixture();
  f.ctx.stubEncoder();
  assert.equal(f.request({ type: 'PREPARE_CAPTURE', captureId: 'deck-a' }).ok, true);
  assert.equal(f.request({ type: 'START_CAPTURE', playerId: 1, captureId: 'deck-a' }).ok, true);
  const original = f.sockets[0];
  original.readyState = 1;
  original.onopen();
  f.ctx.statusHeartbeat();
  assert.equal(f.messages.at(-1).status, 'capturing');

  original.close();
  original.onclose();
  assert.equal(f.messages.at(-1).status, 'error');
  f.ctx.statusHeartbeat();
  assert.equal(f.messages.at(-1).status, 'error', 'do not hide the error without an open relay');
  f.ctx.reconnect();
  f.ctx.statusHeartbeat();
  assert.equal(f.messages.at(-1).status, 'error', 'connecting is not capturing');

  const replacement = f.sockets[1];
  replacement.readyState = 1;
  replacement.onopen();
  f.ctx.statusHeartbeat();
  assert.equal(f.messages.at(-1).status, 'capturing');
  assert.equal(replacement.sent.at(-1).type, 'status');
  assert.equal(replacement.sent.at(-1).playerId, 1);
});

test('YouTube assignment made during pre-roll waits without opening a media path, then binds the content', () => {
  const f=fixture(true);
  f.classes('html5-video-player ad-showing');
  f.ctx.stubEncoder();
  assert.equal(f.request({type:'PREPARE_CAPTURE',captureId:'ad'}).ok,true);
  const started=f.request({type:'START_CAPTURE',captureId:'ad',playerId:1});
  assert.equal(started.ok,true);
  assert.equal(started.waitingForAd,true);
  assert.equal(started.mediaId,null);
  assert.equal(f.videoTracks.length,0);
  assert.equal(f.sockets.length,0);
  assert.equal(f.ctx.mediaCurrent(),false);
  assert.equal(f.messages.at(-1).status,'waiting-ad');
  const obs=f.observers.at(-1);
  f.classes('html5-video-player');
  obs.callback([{oldValue:'html5-video-player ad-showing'}]);
  const timer=f.ctx.recapturePending();
  assert.ok(timer);
  f.ctx.videoEvent();
  obs.callback([{oldValue:'html5-video-player'}]);
  assert.equal(f.ctx.recapturePending(),timer,'video/class events do not indefinitely postpone the fresh binding');
  f.timers.get(timer)();
  assert.equal(obs.disconnected,true);
  assert.equal(f.videoTracks.length,1);
  assert.equal(f.sockets.length,1);
  assert.equal(f.ctx.adHeld(),false);
  assert.equal(f.ctx.mediaCurrent(),true);
  assert.equal(typeof f.ctx.retained().media,'string');
});

test('YouTube mid-roll retires all prior scopes, then recaptures once or never after stop', () => {
  for (const transient of [false,true]) {
    const f=fixture(true);
    f.ctx.attachCapture('old');
    f.ctx.configuredCapture();
    f.ctx.stubEncoder();
    f.ctx.bindAd();
    const obs=f.observers.at(-1);
    if (!transient) {
      f.classes('html5-video-player ad-interrupting');
      assert.equal(f.ctx.mediaCurrent(),false,'ad boundary checked before observer delivery');
      obs.callback([{oldValue:'html5-video-player'}]);
      assert.equal(f.ctx.recapturePending(),null);
      f.classes('html5-video-player');
    }
    obs.callback([{oldValue:'html5-video-player ad-interrupting'}]);
    assert.equal(f.ctx.adHeld(),true);
    assert.equal(f.ctx.mediaCurrent(),false);
    const old=f.ctx.retained();
    assert.equal(old.media,null);
    assert.equal(old.key,null);
    assert.equal(old.audio,true, "hold keeps the live graph, not its old scope");
    assert.equal(old.grant,false);
    assert.equal(old.scopes,false);
    assert.equal(old.encoderCloses,1);
    assert.ok(f.frames.some(m=>m.type==='video-source-v1'&&m.state==='stop'));
    const timer=f.ctx.recapturePending();
    assert.ok(timer);
    if (transient) {
      assert.equal(f.request({type:'STOP_CAPTURE',captureId:'old'}).ok,true);
      assert.equal(f.ctx.recapturePending(),null);
      obs.callback([{oldValue:'html5-video-player ad-showing'}]);
      assert.equal(f.ctx.recapturePending(),null,'stale observer cannot resurrect a stopped assignment');
    } else {
      f.ctx.instrumentStart();
      f.timers.get(timer)();
      assert.equal(f.starts(),1);
      assert.equal(obs.disconnected,true);
      obs.callback([{oldValue:'html5-video-player ad-showing'}]);
      assert.equal(f.ctx.recapturePending(),null,'stale observer cannot recapture a fresh assignment');
    }
  }
});

test('same live video and audio stream are retained across a mid-roll with new scopes', () => {
  const f=fixture(true);
  f.ctx.stubEncoder();
  assert.equal(f.request({type:'PREPARE_CAPTURE',captureId:'live'}).ok,true);
  assert.equal(f.request({type:'START_CAPTURE',captureId:'live',playerId:1}).ok,true);
  f.sockets[0].readyState=1;
  f.ctx.configuredCapture();
  const old=f.ctx.retained().media;
  const obs=f.observers.at(-1);
  f.classes('html5-video-player ad-showing');
  obs.callback([{oldValue:'html5-video-player'}]);
  assert.equal(f.ctx.retained().audio,true);
  assert.equal(f.ctx.retained().media,null);
  f.classes('html5-video-player');
  obs.callback([{oldValue:'html5-video-player ad-showing'}]);
  const timer=f.ctx.recapturePending();
  assert.ok(timer);
  f.timers.get(timer)();
  assert.equal(f.videoTracks.length,1,'no repeated captureStream call');
  assert.equal(f.tracksStopped(),0);
  assert.equal(f.ctx.retained().audio,true);
  assert.notEqual(f.ctx.retained().media,old);
  assert.equal(f.ctx.retained().grant,false);
  assert.equal(f.ctx.mediaCurrent(),true);
});

test('navigation to another ad replaces the retired hold observer and does not inherit media', () => {
  const f=fixture(true);
  f.classes('html5-video-player ad-showing');
  f.ctx.stubEncoder();
  assert.equal(f.request({type:'PREPARE_CAPTURE',captureId:'nav'}).ok,true);
  assert.equal(f.request({type:'START_CAPTURE',captureId:'nav',playerId:1}).waitingForAd,true);
  const old=f.observers.at(-1);
  f.events.get('yt-navigate-start')();
  assert.equal(old.disconnected,true);
  f.ctx.location.href='https://www.youtube.com/watch?v=newfixture';
  f.events.get('yt-navigate-finish')();
  const timer=f.ctx.recapturePending();
  assert.ok(timer,'new ad captures its own state instead of waiting on an old observer');
  f.timers.get(timer)();
  assert.equal(f.ctx.adHeld(),true);
  assert.equal(f.videoTracks.length,0);
  assert.equal(f.ctx.retained().media,null);
  const next=f.observers.at(-1);
  assert.notEqual(next,old);
  f.classes('html5-video-player');
  next.callback([{oldValue:'html5-video-player ad-showing'}]);
  const resume=f.ctx.recapturePending();
  assert.ok(resume);
  f.timers.get(resume)();
  assert.equal(f.ctx.adHeld(),false);
  assert.equal(f.videoTracks.length,1);
  assert.ok(f.ctx.retained().media);
});
