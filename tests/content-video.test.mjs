import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extention/content.js', import.meta.url), 'utf8');
const entry = '  consumePendingSearchRequest();\n}\n';
assert.ok(source.endsWith(entry));

function fixture() {
  const accepted = [];
  const created = [], closed = [];
  const callbacks = [], cancelled = [], timeouts = [], clearedTimers = [];
  let failEncode = false, failRegister = false;
  let clockMs = 0;
  class Frame {
    constructor(_video, { timestamp }) { this.timestamp = timestamp; created.push(this); }
    close() { closed.push(this); }
  }
  const ctx = {
    console,
    window: { addEventListener() {} },
    document: { body: {}, addEventListener() {} },
    MutationObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: () => Promise.resolve() } },
    VideoFrame: Frame,
    WebSocket: { OPEN: 1 },
    performance: { now: () => clockMs },
    setTimeout: fn => { timeouts.push(fn); return timeouts.length; },
    clearTimeout: id => { clearedTimers.push(id); },
    requestFrame: fn => {
      if (failRegister) throw new Error("callback registration failed");
      callbacks.push(fn); return callbacks.length;
    },
    cancelFrame: id => { cancelled.push(id); },
    accepted: (pts, key) => {
      if (failEncode) throw new Error("encoder failed");
      accepted.push([pts, key]);
    },
  };
  const inject = `
  ENCODE.targetFps = 30;
  videoElement = { paused: false, playbackRate: 1, currentTime: 0, seeking: false,
    requestVideoFrameCallback: requestFrame, cancelVideoFrameCallback: cancelFrame };
  encoder = { state: 'configured', encodeQueueSize: 0,
    encode: (frame, flags) => accepted(frame.timestamp, flags.keyFrame) };
  globalThis.video = {
    callback: (mediaTime, now = Number.isFinite(mediaTime) ? mediaTime * 1000 : 1500) => onVideoFrame(now, { mediaTime }),
    track: timestamp => encodeVideoFrame(new VideoFrame(null, { timestamp })),
    seeking: value => { videoElement.seeking = value; onPlaybackEvent({ type: value ? 'seeking' : 'seeked' }); },
    queue: size => { encoder.encodeQueueSize = size; },
    interval: frames => { ENCODE.keyframeInterval = frames; },
    target: fps => { ENCODE.targetFps = fps; },
    markSent: bytes => markVideoChunkEncoded(bytes),
    stats: capturing => buildStreamStats(capturing),
    resetMetrics: () => resetMetricsWindow(),
    schedule: () => scheduleVideoFrame(),
    cancel: () => cancelScheduledVideoFrame(),
    pending: () => frameCallbackHandle !== null,
    useTimer: () => { delete videoElement.requestVideoFrameCallback; },
    replace: kind => {
      if (kind === 'video') videoElement = {...videoElement};
      if (kind === 'encoder') encoder = {...encoder};
      if (kind === 'capture') currentCaptureId = 'capture-new';
      if (kind === 'media') controlMediaId = 'media-new';
    },
  };
}`;
  runInNewContext(source.slice(0, -entry.length) + inject, ctx);
  return { ...ctx.video, accepted, created, closed, callbacks, cancelled, timeouts, clearedTimers,
    failEncode: value => { failEncode = value; }, failRegister: value => { failRegister = value; },
    clock: ms => { clockMs = ms; } };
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

test('5 fps source gets independent keyframes within two seconds despite a 120-frame setting', () => {
  const a = fixture(), b = fixture();
  for (let i = 0; i <= 22; i++) {
    a.clock(i * 200);
    a.callback(i / 5);
  }
  b.clock(4000);
  b.callback(0);
  assert.deepEqual(a.accepted.filter(([, key]) => key), [[0, true], [2_000_000, true], [4_000_000, true]]);
  assert.deepEqual(b.accepted, [[0, true]]);
});

test('short frame interval remains honored and resets after a forced keyframe', () => {
  const a = fixture();
  a.interval(3);
  a.callback(0);
  a.callback(0.04);
  a.callback(0.08);
  a.callback(0.12);
  a.seeking(true);
  a.seeking(false);
  a.callback(5);
  a.callback(5.04);
  a.callback(5.08);
  a.callback(5.12);
  assert.deepEqual(a.accepted.filter(([, key]) => key), [[0,true],[120_000,true],[5_000_000,true],[5_120_000,true]]);
});

test('overdue time survives queue pressure and slow playback uses wall time', () => {
  const a = fixture();
  a.callback(0);
  a.clock(2000);
  a.queue(3);
  a.callback(0.2);
  a.clock(2200);
  a.queue(0);
  a.callback(0.24);
  assert.deepEqual(a.accepted, [[0,true],[240_000,true]]);
});

test('changing the callback clock does not throttle against the previous clock', () => {
  const a = fixture();
  a.callback(10);
  a.callback(undefined, 2000);
  a.callback(undefined, 2040);
  a.callback(10.12);
  assert.deepEqual(a.accepted, [[10_000_000, true], [2_000_000, true], [2_040_000, false], [10_120_000, true]]);
});

test('rounded 30/60 fps timestamps meet the requested cadence on both frame paths', () => {
  for (const [input, target] of [[30,30],[60,60],[60,30],[50,30]]) {
    for (const path of ['track','callback']) {
      const f = fixture();
      f.target(target);
      for (let n=0; n<input*10; n++) {
        const pts=Math.round(n*1_000_000/input);
        f.clock(pts/1000);
        f[path](path==='track' ? pts : pts/1_000_000);
      }
      assert.equal(f.accepted.length, target*10, `${path}: ${input} -> ${target} fps`);
      assert.ok(f.accepted.every(([pts],i,rows)=>!i || pts>rows[i-1][0]));
    }
  }
});

test('callback capture limits actual frame cadence independently of playback speed', () => {
  // A decoded 30 fps media stream produces 60 callback frames per wall
  // second at 2x and 15 per second at 0.5x. Keep the media timestamps in
  // each packet but cap the encoder by the actual callback clock.
  for(const [speed,target] of [[2,30],[0.5,15]]) {
    const f=fixture();f.target(target);
    const input=30*speed;
    for(let n=0;n<input*10;n++) {
      const wallMs=n*1000/input;
      f.clock(wallMs);
      f.callback(n/30,wallMs);
    }
    assert.equal(f.accepted.length,target*10,`${speed}x at ${target} fps`);
    assert.equal(f.accepted.at(-1)[0],Math.round((input*10-input/target)*1e6/30));
  }
});

test('slow callback playback retains eligible frames through display-time jitter', () => {
  const f=fixture();f.target(15);
  // Half-speed 30fps content produces one real picture per 66.67ms.
  // Alternate realistic display/callback phase offsets without altering
  // the original media timestamps. The budget is still 15 per wall second.
  for(let n=0;n<150;n++){
    const wallMs=n*1000/15 + (n%3===1?-15: n%3===2? 8:0);
    f.clock(wallMs);
    f.callback(n/30,wallMs);
  }
  assert.equal(f.accepted.length,150,'no early callback is systematically discarded');
  assert.ok(f.accepted.every(([pts],i,rows)=>!i || pts>rows[i-1][0]));
  const before=f.accepted.length;
  f.callback(149/30,10_010);
  f.callback(148/30,10_020);
  assert.equal(f.accepted.length,before,'old or duplicate media pictures remain ineligible');
});

test('late slow callback recovers a single short real picture without scheduling debt', () => {
  const f=fixture();f.target(15);
  const walls=[];
  for(let n=0;n<150;n++){
    const wall=n*1000/15+(n%3===1?34:0);
    f.clock(wall);f.callback(n/30,wall);walls.push(Math.round(wall*1000));
  }
  assert.equal(f.accepted.length,150,'late then short callback should retain all distinct pictures');
  assert.ok(f.accepted.every(([pts],i)=>pts===Math.round(i*1e6/30)));
  assert.ok(walls.slice(1).every((wall,i)=>wall-walls[i]>=16666));
  for(let i=0;i<walls.length;i++){
    assert.ok(walls.filter(w=>w>=walls[i]&&w<walls[i]+1e6).length<=16,'fixed phase budget');
  }
  const before=f.accepted.length;
  // An accepted delayed frame after a long pause does not authorize a
  // 1us burst, stale media frame, or a picture that is ahead of phase.
  f.callback(5,20000);f.callback(5+1/30,20000.001);
  f.callback(5,20016.666);f.callback(5+1/30,20016.667);
  assert.equal(f.accepted.length,before+1);
  f.callback(5+2/30,20066.667);
  assert.equal(f.accepted.length,before+2);
  // Track timestamps keep the existing half-interval guard.
  const track=fixture();track.target(15);
  for(let n=0;n<150;n++)track.track(walls[n]);
  assert.ok(track.accepted.length<150,'callback-only recovery');
});

test('callback early allowance cannot grow the long-run target budget', () => {
  const f=fixture();f.target(15);
  for(let n=0;n<600;n++){
    const wallMs=n*1000/60+3*Math.sin(n*1.19);
    f.clock(wallMs);
    f.callback(n/30,wallMs);
  }
  assert.ok(f.accepted.length>=149&&f.accepted.length<=151,
    `bounded 15fps over ten wall seconds: ${f.accepted.length}`);
});

test('phase pacing withstands bounded timestamp jitter without accumulating missed frames', () => {
  const f=fixture(); f.target(60);
  for(let n=0;n<600;n++) {
    const pts=Math.round(n*1_000_000/60+500*Math.sin(n*1.57));
    f.clock(pts/1000); f.track(pts);
  }
  assert.ok(f.accepted.length>=595 && f.accepted.length<=600, `${f.accepted.length} frames`);
  const before=f.accepted.length;
  // A late frame after a long suspension is eligible right away, but old
  // schedule debt cannot cause a burst; repeated/older PTS stay rejected.
  f.clock(20000);f.track(20_000_000);
  f.track(20_000_000); f.track(19_999_999); f.track(20_000_001);
  assert.equal(f.accepted.length,before+1);
  f.track(20_016_667);
  assert.equal(f.accepted.length,before+2);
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

function encoderFixture(page = 'https://www.youtube.com/watch?v=fixture', withTrack = false, processorFault = null) {
  const checks = [];
  const configured = [];
  const readers = [], callbacks = [], encodedFrames = [], closedFrames = [];
  let selectedVideo;
  const encoders = [];
  const sent = [];
  const events = new Map();
  const timers = new Map();
  const ctx = {
    console,
    MediaStreamTrackProcessor: class {
      constructor() {
        if(processorFault==='constructor')throw new Error('fixture processor constructor failed');
        let resolve, reject;
        const reader = {
          read: () => new Promise((r,j)=>{resolve=r;reject=j;}),
          cancel: () => Promise.resolve(),
          releaseLock: () => {reader.released=true;},
          emit: timestamp => resolve({done:false,value:{timestamp,close:()=>closedFrames.push(timestamp)}}),
          end: () => resolve({done:true}),
          fail: () => reject(new Error('fixture reader ended')),
        };
        readers.push(reader);
        this.readable={getReader:()=>{
          if(processorFault==='reader')throw new Error('fixture getReader failed');
          return reader;
        }};
      }
    },
    VideoFrame: class {
      constructor(_video,{timestamp}){this.timestamp=timestamp;}
      close(){closedFrames.push(this.timestamp);}
    },
    requestFrame: fn=>{callbacks.push(fn);return callbacks.length;},
    cancelFrame: ()=>{},
    URL, location: { href: page },
    document: { body: {}, addEventListener: (type, fn) => events.set(type, fn), querySelector: () => selectedVideo },
    MutationObserver: class { observe() {} },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: () => Promise.resolve() } },
    performance: { now: () => 1 },
    setTimeout(fn) { const id = Symbol(); timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
    WebSocket: { OPEN: 1 },
    VideoEncoder: class {
      state = 'unconfigured';
      constructor({ output, error }) { this.output = output; this.error = error; encoders.push(this); }
      fail() { this.state='closed'; this.error(new Error('fixture codec error')); }
      configure(config) { configured.push([encoders.indexOf(this), config.width]); this.state = 'configured'; }
      close() { this.state = 'closed'; }
      encodeQueueSize=0;
      encode(frame,flags){encodedFrames.push([encoders.indexOf(this),frame.timestamp,flags.keyFrame]);}
    },
    selectVideo: video => { selectedVideo = video; },
    check: video => new Promise(resolve => checks.push(() => resolve({
      codec: 'avc1.42002A', width: video.videoWidth, height: 180,
    }))),
    socket: { readyState: 1, send: packet => sent.push(packet) },
  };
  ctx.window = { addEventListener() {}, VideoEncoder: ctx.VideoEncoder };
  if(withTrack)ctx.window.MediaStreamTrackProcessor=ctx.MediaStreamTrackProcessor;
  const inject = `
  selectEncoderConfig = check;
  webSocket = socket;
  captureActive = true;
  globalThis.videoEncoding = {
    begin: (player, width) => {
      videoElement = { videoWidth: width, currentSrc: 'fixture-' + player, readyState: 4,
        requestVideoFrameCallback: requestFrame, cancelVideoFrameCallback: cancelFrame, paused:false };
      if (${withTrack}) {
        videoTrack = {readyState:'live'};
        mediaStream = {getVideoTracks:()=>[videoTrack]};
      }
      selectVideo(videoElement);
      lastVideoSrc = videoElement.currentSrc;
      scopedAudioCapturePage = location.href;
      currentCaptureId = 'capture-' + player;
      controlMediaId = 'media-' + player;
      currentPlayerId = player;
      return startEncoding();
    },
    replaceSource: (src = 'replacement-before-recapture') => { videoElement.currentSrc = src; },
    endTrack: () => { videoTrack.readyState='ended'; },
    stopReader: () => stopTrackProcessor(),
    startReader: () => startTrackProcessor(),
    running: () => processorRunning,
    media: () => controlMediaId,
    setAudio: () => { audioScope={fixture:true}; },
    setGrant: () => { nativeGrant={token:'fixture-grant',video:videoElement}; },
    hasGrant: () => nativeGrant !== null,
    audio: () => audioScope?.fixture === true,
    retire: () => { retireVideoSource(); encoder.close(); },
    optIn: () => { videoWatchSupported = true; announceVideoSource(); },
    report: () => reportPlayback(true),
    recapture: () => scheduleRecapture(),
  };
}`;
  runInNewContext(source.slice(0, -entry.length) + inject, ctx);
  return { ...ctx.videoEncoding, checks, configured, encoders, sent, events, timers, readers, callbacks, encodedFrames, closedFrames, navigate: href => { ctx.location.href = href; } };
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

test('encoded chunks copy directly into the exact wire payload without altering header or other deck', async () => {
  const a=encoderFixture(), b=encoderFixture();
  for(const [f,player] of [[a,1],[b,2]]){
    const ready=f.begin(player,320); f.checks[0](); await ready;
  }
  const inputs=[
    {f:a,id:1,type:'key',timestamp:0,length:62500},
    {f:b,id:2,type:'delta',timestamp:281474976710651,length:8193},
    {f:a,id:1,type:'delta',timestamp:16667,length:251},
  ];
  const packets=[];
  for(const {f,id,type,timestamp,length} of inputs){
    const payload=Uint8Array.from({length},(_,i)=>(i*31+id*7)&255);
    let destination;
    f.encoders[0].output({byteLength:length,type,timestamp,copyTo:out=>{
      destination=out;
      out.set(payload);
    }});
    const packet=f.sent.filter(p=>typeof p!=='string').at(-1);
    assert.equal(packet.byteLength,length+20);
    assert.equal(destination.buffer,packet.buffer,'no separate payload copy');
    assert.equal(destination.byteOffset,20);
    assert.equal(destination.byteLength,length);
    const header=new DataView(packet.buffer);
    assert.deepEqual([...packet.subarray(0,4)],[1,1,type==='key'?1:0,0]);
    assert.equal(header.getUint32(4,true),id);
    assert.equal(header.getBigUint64(8,true),BigInt(timestamp));
    assert.equal(header.getUint32(16,true),length);
    assert.deepEqual(Buffer.from(packet.subarray(20)),Buffer.from(payload));
    packets.push({packet,expected:Buffer.from(packet)});
  }
  // Later frames and the other player must not mutate already-sent bytes.
  for(const {packet,expected} of packets)assert.deepEqual(Buffer.from(packet),expected);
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
    performance: { now: () => 1 },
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

test('YouTube navigation ends the old watch even when URL and media identity have not changed', async () => {
  const a = encoderFixture(), b = encoderFixture();
  const start = async (f, player) => {
    const ready = f.begin(player, 320);
    f.checks.at(-1)();
    await ready;
    f.optIn();
  };
  await start(a, 1);
  await start(b, 2);
  const chunk = { byteLength: 1, copyTo: dest => dest.set([1]), type: 'key', timestamp: 42 };
  const events = f => f.sent.filter(packet => typeof packet === 'string').map(packet => JSON.parse(packet))
    .filter(m => m.type === 'video-source-v1').map(m => [m.playerId, m.state]);
  const playback = f => f.sent.filter(packet => typeof packet === 'string').map(packet => JSON.parse(packet))
    .filter(m => m.type === 'playback').length;
  const pictures = f => f.sent.filter(packet => typeof packet !== 'string').length;

  a.recapture(); // already queued before the navigation event
  const [retiredTimer] = a.timers.values();
  a.encoders[0].output(chunk);
  a.report();
  const reportCount = playback(a);
  assert.equal(reportCount, 1);
  a.events.get('yt-navigate-start')();
  assert.deepEqual(events(a), [[1, 'start'], [1, 'stop']], 'end before any queued frame');
  a.encoders[0].output(chunk);
  a.report();
  a.optIn();
  a.recapture(); // intermediate DOM mutations must not start capture
  assert.equal(a.timers.size, 0);
  assert.equal(pictures(a), 1);
  assert.equal(playback(a), reportCount);

  a.events.get('yt-navigate-finish')();
  assert.equal(a.timers.size, 1, 'only the post-navigation recapture remains');
  retiredTimer();
  assert.equal(a.timers.size, 1, 'a canceled timer cannot interfere');
  a.optIn();
  a.encoders[0].output(chunk);
  a.report();
  assert.deepEqual(events(a), [[1, 'start'], [1, 'stop']], 'old encoder never reannounces');
  assert.equal(pictures(a), 1);
  assert.equal(playback(a), reportCount);

  b.encoders[0].output(chunk);
  b.report();
  assert.deepEqual(events(b), [[2, 'start']]);
  assert.equal(pictures(b), 1);
  assert.equal(playback(b), 1, 'the other tab remains live');

  // The normal successful rebind creates the only encoder allowed to publish.
  a.retire();
  await start(a, 1);
  a.encoders[0].output(chunk);
  a.encoders[1].output(chunk);
  a.report();
  assert.deepEqual(events(a), [[1, 'start'], [1, 'stop'], [1, 'start']]);
  assert.equal(pictures(a), 2);
  assert.equal(playback(a), reportCount + 1);
});

test('reported sender metrics are unmeasured at start, exact over a second and zero after silence', () => {
  const a=fixture(), b=fixture();
  a.target(60);
  assert.equal(a.stats().fps,null);
  assert.equal(a.stats().bitrate,null);
  assert.equal(a.stats().targetFps,60);
  a.clock(0);
  a.markSent(1000);
  for(let i=1;i<=60;i++){
    a.clock(i*1000/60);
    a.markSent(1000);
  }
  assert.equal(a.stats().fps,60);
  assert.equal(a.stats().bitrate,480000);
  assert.equal(b.stats().fps,null,'other source has no measurements');
  a.clock(2000);
  assert.equal(a.stats().fps,0);
  assert.equal(a.stats().bitrate,0);
  assert.equal(a.stats(false).fps,null,'inactive report is not a measurement');
  a.resetMetrics();
  assert.equal(a.stats().fps,null,'replaced encoder does not inherit measurements');
  assert.equal(a.stats().bitrate,null);
});


test('only the captured canonical YouTube watch page contributes an exact ID, never the URL', async () => {
  const id = 'Abc123DEF_-';
  const other = 'XYZ012abc_-';
  const valid = [
    'https://www.youtube.com/watch?v=' + id + '&list=private-query#private-fragment',
    'https://youtube.com/watch?v=' + id,
    'https://m.youtube.com/watch?v=' + id,
  ];
  const invalid = [
    'https://www.youtube.com/watch?v=' + id + '&v=' + other,
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/watch?v=Abc123DEF_!',
    'https://www.youtube.com/watch?v=' + id + '%0A',
    'https://www.youtube.com/watch?V=' + id,
    'https://www.youtube.com/shorts/' + id,
    'https://www.youtube.com.evil.invalid/watch?v=' + id,
    'http://www.youtube.com/watch?v=' + id,
    'https://www.youtube.com:8443/watch?v=' + id,
    'https://www.youtube.com@evil.invalid/watch?v=' + id,
    'https://user:secret@www.youtube.com/watch?v=' + id,
    'https://example.invalid/?v=' + id,
  ];
  const start = async (f, player = 1) => {
    const capture = f.begin(player, 320);
    f.checks.at(-1)();
    await capture;
    f.optIn();
    return f.sent.filter(s => typeof s === 'string')
      .map(JSON.parse).filter(m => m.type === 'video-source-v1' && m.state === 'start').at(-1);
  };
  for (const page of valid) {
    const msg = await start(encoderFixture(page));
    assert.equal(msg.youtubePageVideoId, id);
    assert.ok(!JSON.stringify(msg).includes('private-query'));
    assert.ok(!JSON.stringify(msg).includes('private-fragment'));
    assert.ok(!JSON.stringify(msg).includes('https://'));
  }
  for (const page of invalid) {
    const msg = await start(encoderFixture(page));
    assert.ok(!Object.hasOwn(msg, 'youtubePageVideoId'), page);
  }
  const delayed = encoderFixture(valid[0]);
  const pending = delayed.begin(1, 320);
  delayed.navigate('https://www.youtube.com/watch?v=' + other);
  delayed.checks[0]();
  await pending;
  delayed.optIn();
  const msg = delayed.sent.filter(s => typeof s === 'string')
    .map(JSON.parse).find(m => m.type === 'video-source-v1' && m.state === 'start');
  assert.equal(msg, undefined, 'a delayed old encoder must not announce after the page changes');
  assert.equal(delayed.timers.size, 1);
  delayed.retire();
  assert.equal((await start(delayed)).youtubePageVideoId, other);
});

test('a silent change to another YouTube page retires the exact old Watch on frame or heartbeat', async () => {
  const oldId = 'Abc123DEF_-', newId = 'XYZ012abc_-';
  const page = id => 'https://www.youtube.com/watch?v=' + id;
  const chunk = { byteLength: 1, copyTo: dest => dest.set([1]), type: 'key', timestamp: 42 };
  const events = f => f.sent.filter(p => typeof p === 'string').map(JSON.parse)
    .filter(m => m.type === 'video-source-v1').map(m => [m.playerId,m.state,m.youtubePageVideoId]);
  const pictures = f => f.sent.filter(p => typeof p !== 'string').length;
  const start = async (f, player) => {
    const ready = f.begin(player, 320);
    f.checks.at(-1)();
    await ready;
    f.optIn();
  };
  for (const [trigger, changedPage] of [
    ['frame', page(newId)], ['heartbeat', page(newId)], ['announcement', page(newId)],
    ['heartbeat', 'https://www.youtube.com/'], ['frame', page(oldId) + '&v=' + newId],
  ]) {
    const a = encoderFixture(page(oldId)), b = encoderFixture(page(newId));
    await start(a, 1);
    await start(b, 2);
    a.encoders[0].output(chunk);
    // Changing only a query parameter on the same video ID must not
    // cause the on-air picture to stop.
    a.navigate(page(oldId) + '&t=12');
    a.report();
    a.encoders[0].output(chunk);
    assert.deepEqual(events(a), [[1,'start',oldId]]);
    assert.equal(pictures(a),2);
    a.navigate(changedPage); // no yt-navigate-* event, no DOM replacement
    if (trigger === 'frame') a.encoders[0].output(chunk);
    else if (trigger === 'heartbeat') a.report();
    else a.optIn();
    assert.deepEqual(events(a), [[1,'start',oldId],[1,'stop',undefined]],trigger);
    assert.equal(pictures(a),2);
    assert.equal(a.timers.size,1);
    // Returning to the same URL cannot revive an already retired encoder.
    a.navigate(page(oldId));
    a.optIn();
    a.encoders[0].output(chunk);
    a.report();
    assert.equal(pictures(a),2);
    assert.equal(events(a).length,2);
    assert.equal(a.timers.size,1);
    b.encoders[0].output(chunk);
    b.report();
    assert.deepEqual(events(b),[[2,'start',newId]]);
    assert.equal(pictures(b),1);
  }
});

test('callback creates and closes only pictures accepted at reduced output cadence', () => {
  for (const target of [30, 15]) {
    const f=fixture(); f.target(target);
    for (let n=0; n<600; n++) {
      const wallMs=n*1000/60;
      f.clock(wallMs); f.callback(n/60,wallMs);
    }
    assert.ok(Math.abs(f.accepted.length-target*10)<=1);
    assert.equal(f.created.length,f.accepted.length);
    assert.deepEqual(f.closed,f.created);
  }
});

test('callback does not allocate rejected pictures and closes owned frames on encode failure', () => {
  const f=fixture();
  f.callback(0);
  f.callback(0); f.callback(0.001);
  f.queue(3); f.callback(0.04);
  f.seeking(true); f.callback(2);
  f.seeking(false); f.queue(0);
  assert.equal(f.created.length,1);
  f.failEncode(true);
  assert.throws(()=>f.callback(2.04),/encoder failed/);
  assert.equal(f.created.length,2);
  assert.deepEqual(f.closed,f.created);
  f.failEncode(false);
  f.callback(2.08);
  assert.deepEqual(f.accepted,[[0,true],[2_080_000,true]]);
  assert.deepEqual(f.closed,f.created);
});

test('track frames remain owned by the reader on both accepted and rejected paths', () => {
  const f=fixture();
  f.track(0); f.track(1);
  f.queue(3); f.track(40_000);
  f.queue(0); f.failEncode(true);
  assert.throws(()=>f.track(80_000),/encoder failed/);
  assert.equal(f.created.length,4);
  assert.equal(f.closed.length,0);
  assert.deepEqual(f.accepted,[[0,true]]);
});

function configFixture(player=1) {
  const sent=[];
  const element={currentSrc:'fixture.mp4',srcObject:null};
  const ctx={
    console, location:{href:'https://example.test/fixture'}, btoa,
    window:{addEventListener(){}},
    document:{body:{},querySelector:()=>element,addEventListener(){}},
    MutationObserver:class{observe(){}},
    chrome:{runtime:{onMessage:{addListener(){}},sendMessage:()=>Promise.resolve()}},
    WebSocket:{OPEN:1}, performance,
    setTimeout:()=>1,clearTimeout(){},
    element, player, send:value=>sent.push(typeof value==='string'?JSON.parse(value):'picture'),
  };
  runInNewContext(source.slice(0,-entry.length)+`
    captureActive=true; currentPlayerId=player; controlMediaId='fixture';
    videoElement=element; lastVideoSrc=element.currentSrc; lastVideoStream=null;
    webSocket={readyState:1,send};
    globalThis.emit=(description, width=1920, height=1080)=>{
      handleEncodedChunk({type:'key',byteLength:1,timestamp:0,copyTo:buffer=>{buffer[0]=0x65;}},
        {decoderConfig:{codec:'avc1.640028',codedWidth:width,codedHeight:height,description}});
    };
    globalThis.emitView=(bytes, offset, length)=>{
      const backing=Uint8Array.from(bytes);
      emit(new DataView(backing.buffer,offset,length));
      return backing;
    };
    globalThis.resend=()=>sendDecoderConfig();
  }`,ctx);
  return {ctx,sent};
}

test('equal-size changed decoder parameter sets are sent before their picture',()=>{
  const a=configFixture(), b=configFixture(2);
  a.ctx.emit(Uint8Array.of(1,2,3).buffer);
  b.ctx.emit(Uint8Array.of(9,8,7).buffer);
  a.ctx.emit(Uint8Array.of(1,2,3).buffer);
  a.ctx.emit(Uint8Array.of(1,9,3).buffer);
  assert.deepEqual(a.sent.map(x=>typeof x==='string'?x:x.description),
    ['AQID','picture','picture','AQkD','picture']);
  assert.deepEqual(b.sent.map(x=>typeof x==='string'?x:x.description),['CQgH','picture']);
  assert.equal(a.sent[3].playerId,1);
  assert.equal(b.sent[0].playerId,2);
});

test('decoder config preserves the exact BufferSource slice and reconnect snapshot',()=>{
  const a=configFixture();
  const backing=a.ctx.emitView([0,1,2,3,255],1,3);
  backing[2]=99;
  a.ctx.resend();
  a.ctx.emit(Uint8Array.of(1,2,3).buffer,1280,720);
  assert.deepEqual(a.sent.map(x=>typeof x==='string'?x:x.description),
    ['AQID','picture','AQID','AQID','picture']);
  assert.equal(a.sent[3].codedWidth,1280);
  assert.equal(a.sent[3].codedHeight,720);
});

test('only the current scheduled DOM callback can encode or schedule another picture',()=>{
  for(const kind of ['video','encoder','capture','media']){
    const a=fixture(), b=fixture();
    a.schedule(); a.schedule(); b.schedule();
    assert.equal(a.callbacks.length,1,'one pending callback per deck');
    a.replace(kind); a.schedule();
    assert.deepEqual(a.cancelled,[1]);
    assert.equal(a.callbacks.length,2);
    a.callbacks[0](99000,{mediaTime:99});
    assert.equal(a.callbacks.length,2,'late old callback cannot create another pending callback');
    assert.equal(a.created.length,0,'old metadata must not reach the new encoder');
    b.callbacks[0](1000,{mediaTime:1});
    a.callbacks[1](2000,{mediaTime:2});
    assert.deepEqual(a.accepted,[[2_000_000,true]]);
    assert.deepEqual(b.accepted,[[1_000_000,true]]);
    assert.equal(a.callbacks.length,3);
    a.callbacks[1](100000,{mediaTime:100});
    assert.equal(a.callbacks.length,3,'consumed callback is also fenced');
    assert.equal(a.accepted.length,1);
    a.cancel();
    a.callbacks[2](2040,{mediaTime:2.04});
    assert.equal(a.pending(),false);
    assert.equal(a.accepted.length,1);
  }
});

test('a callback that throws releases its pending slot for later recovery',()=>{
  const a=fixture();
  a.schedule();
  a.failEncode(true);
  assert.throws(()=>a.callbacks[0](0,{mediaTime:0}),/encoder failed/);
  assert.equal(a.pending(),false);
  assert.deepEqual(a.closed,a.created);
  a.failEncode(false);
  a.schedule();
  a.callbacks[1](40,{mediaTime:.04});
  assert.deepEqual(a.accepted,[[40_000,true]]);
  assert.equal(a.pending(),true);
});

test('timer fallback queues one picture and ignores a cancelled timer from a previous media scope',()=>{
  const a=fixture(); a.useTimer();
  a.schedule(); a.schedule();
  assert.equal(a.timeouts.length,1);
  a.replace('media'); a.schedule();
  assert.deepEqual(a.clearedTimers,[1]);
  a.clock(500); a.timeouts[0]();
  assert.equal(a.created.length,0);
  a.clock(1000); a.timeouts[1]();
  assert.deepEqual(a.accepted,[[1_000_000,true]]);
  assert.equal(a.timeouts.length,3);
  a.cancel(); a.timeouts[2]();
  assert.equal(a.accepted.length,1);
  assert.equal(a.pending(),false);
});

test('failed DOM callback registration does not block a subsequent schedule',()=>{
  const a=fixture(); a.failRegister(true);
  assert.throws(()=>a.schedule(),/callback registration failed/);
  assert.equal(a.pending(),false);
  a.failRegister(false);
  a.schedule(); a.callbacks[0](0,{mediaTime:0});
  assert.deepEqual(a.accepted,[[0,true]]);
});

test('unexpected live video reader end rebinds only video to one fresh DOM encoder', async()=>{
  for(const fault of ['end','fail']){
    const a=encoderFixture(undefined,true),b=encoderFixture(undefined,true);
    const start=a.begin(1,320);a.checks[0]();await start;a.optIn();a.setAudio();
    const other=b.begin(2,320);b.checks[0]();await other;b.optIn();b.setAudio();
    a.readers[0].emit(10_000_000);await new Promise(setImmediate);
    a.readers[0][fault]();await new Promise(setImmediate);
    assert.equal(a.running(),false);
    assert.equal(a.readers[0].released,true);
    assert.equal(a.encoders[0].state,'closed');
    assert.equal(a.checks.length,2,'fresh video encoder only');
    assert.equal(a.audio(),true,'audio scope unchanged');
    assert.equal(a.media(),'media-1');
    a.checks[1]();await new Promise(setImmediate);
    assert.equal(a.readers.length,1,'the failed reader is not recreated');
    assert.equal(a.callbacks.length,1);
    a.callbacks[0](1000,{mediaTime:1});
    assert.deepEqual(a.encodedFrames,[[0,10_000_000,true],[1,1_000_000,true]]);
    assert.deepEqual(a.closedFrames,[10_000_000,1_000_000]);
    const watches=a.sent.filter(p=>typeof p==='string').map(JSON.parse).filter(s=>s.type==='video-source-v1');
    assert.deepEqual(watches.map(w=>w.state),['start','stop','start']);
    const chunk={byteLength:1,copyTo:d=>d.set([1]),type:'key',timestamp:10_000_000};
    a.encoders[0].output(chunk);
    assert.equal(a.sent.filter(p=>typeof p!=='string').length,0,'old encoder output fenced');
    b.readers[0].emit(20_000_000);await new Promise(setImmediate);
    assert.deepEqual(b.encodedFrames,[[0,20_000_000,true]]);
    assert.equal(b.encoders[0].state,'configured');
    assert.equal(b.running(),true);assert.equal(b.audio(),true);
  }
});

test('intentional stop, truly ended track and changed source cannot trigger a DOM fallback',async()=>{
  for(const kind of ['stop','ended','source']){
    const f=encoderFixture(undefined,true);
    const start=f.begin(1,320);f.checks[0]();await start;f.optIn();
    if(kind==='stop')f.stopReader();
    if(kind==='ended')f.endTrack();
    if(kind==='source')f.replaceSource();
    f.readers[0].end();await new Promise(setImmediate);
    assert.equal(f.running(),false,kind);
    assert.equal(f.checks.length,1,kind);
    assert.equal(f.callbacks.length,0,kind);
    assert.equal(f.readers[0].released,true,kind);
  }
});


test('an asynchronous encoder failure retires video and retries once on the same media', async()=>{
  for(const track of [false,true]){
    const a=encoderFixture(undefined,track),b=encoderFixture(undefined,track);
    const first=a.begin(1,320);a.checks[0]();await first;a.optIn();a.setAudio();a.setGrant();
    const other=b.begin(2,320);b.checks[0]();await other;b.optIn();b.setAudio();b.setGrant();
    const packet={byteLength:1,copyTo:d=>d.set([1]),type:'key',timestamp:10_000_000};
    const states=f=>f.sent.filter(p=>typeof p==='string').map(JSON.parse).filter(s=>s.type==='video-source-v1').map(s=>s.state);
    a.encoders[0].fail();
    assert.equal(a.hasGrant(),false,'retire exact old grant');
    assert.deepEqual(states(a),['start','stop']);
    assert.equal(a.running(),false);
    assert.equal(a.checks.length,2,'one recovery');
    if(track) {
      assert.equal(a.readers[0].released,true);
      a.readers[0].emit(10_000_000);await new Promise(setImmediate);
      assert.deepEqual(a.closedFrames,[10_000_000],'close retired native frame');
    } else {
      a.callbacks[0](1000,{mediaTime:10});
    }
    a.encoders[0].output(packet);
    assert.equal(a.sent.filter(p=>typeof p!=='string').length,0);
    a.checks[1]();await new Promise(setImmediate);
    assert.deepEqual(states(a),['start','stop','start']);
    assert.equal(a.hasGrant(),false,'do not restore revoked grant');
    if(track) {
      a.readers[1].emit(1_000_000);await new Promise(setImmediate);
    } else {
      a.callbacks[1](2000,{mediaTime:1});
    }
    assert.deepEqual(a.encodedFrames,[[1,1_000_000,true]]);
    // A delayed callback from the old encoder may not retire the new one.
    a.encoders[0].fail();assert.deepEqual(states(a),['start','stop','start']);
    a.encoders[1].fail();await new Promise(setImmediate);
    assert.deepEqual(states(a),['start','stop','start','stop']);
    assert.equal(a.checks.length,2,'no indefinite recovery loop');
    assert.equal(a.running(),false);assert.equal(a.audio(),true);
    assert.equal(b.encoders[0].state,'configured');assert.equal(b.audio(),true);
    assert.equal(b.hasGrant(),true);assert.deepEqual(states(b),['start']);
  }
});

test('encoder failure after media replacement or a truly ended track must not retry',async()=>{
  for(const kind of ['source','track']){
    const f=encoderFixture(undefined,true);
    const first=f.begin(1,320);f.checks[0]();await first;f.optIn();f.setAudio();f.setGrant();
    if(kind==='source')f.replaceSource();
    else f.endTrack();
    f.encoders[0].fail();await new Promise(setImmediate);
    assert.equal(f.hasGrant(),false);assert.equal(f.running(),false);
    assert.equal(f.checks.length,1);
    assert.equal(f.audio(),true);
    const states=f.sent.filter(p=>typeof p==='string').map(JSON.parse).filter(s=>s.type==='video-source-v1').map(s=>s.state);
    assert.deepEqual(states,['start','stop']);
  }
});


test('media change while video recovery configuration is pending cannot announce a fresh Watch',async()=>{
  for(const fault of ['encoder','reader']){
  const a=encoderFixture(undefined,true);
  const first=a.begin(1,320);a.checks[0]();await first;a.optIn();a.setAudio();
  if(fault==='encoder')a.encoders[0].fail();else a.readers[0].end();
  await new Promise(setImmediate);assert.equal(a.checks.length,2);
  a.replaceSource();a.checks[1]();await new Promise(setImmediate);
  assert.deepEqual(a.configured,[[0,320]]);
  assert.equal(a.encoders[1].state,'closed');
  assert.equal(a.readers.length,1);assert.equal(a.running(),false);assert.equal(a.audio(),true);
  const states=a.sent.filter(p=>typeof p==='string').map(JSON.parse).filter(s=>s.type==='video-source-v1').map(s=>s.state);
  assert.deepEqual(states,['start','stop']);
  }
});


test('unsupported video track construction or getReader falls back to a new video-only scope',async()=>{
  for(const fault of ['constructor','reader']){
    const a=encoderFixture(undefined,true,fault);
    const start=a.begin(1,320);a.optIn();a.setAudio();
    a.checks[0]();await start;
    assert.equal(a.running(),false);
    assert.equal(a.checks.length,2);
    assert.equal(a.encoders[0].state,'closed');
    a.checks[1]();await new Promise(setImmediate);
    assert.equal(a.callbacks.length,1,'DOM fallback');
    assert.equal(a.running(),false);
    a.callbacks[0](1000,{mediaTime:1});
    assert.deepEqual(a.encodedFrames,[[1,1_000_000,true]]);
    assert.equal(a.audio(),true);
    const states=a.sent.filter(p=>typeof p==='string').map(JSON.parse).filter(s=>s.type==='video-source-v1').map(s=>s.state);
    assert.deepEqual(states,['start','stop','start']);
  }
});

test('play event cannot start a TrackProcessor before asynchronous codec configuration',async()=>{
  const f=encoderFixture(undefined,true);
  const ready=f.begin(1,320);f.optIn();
  f.startReader();
  assert.equal(f.readers.length,0);
  assert.equal(f.running(),false);
  f.checks[0]();await ready;
  assert.equal(f.readers.length,1);
  assert.equal(f.running(),true);
  f.readers[0].emit(1_000_000);await new Promise(setImmediate);
  assert.deepEqual(f.encodedFrames,[[0,1_000_000,true]]);
});
