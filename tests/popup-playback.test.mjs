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
    location, setTimeout() {}, clearTimeout() {},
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
    currentPlayerId = 1;
    lastVideoSrc = tab.currentSrc;
    globalThis.control = toolbarPlayback;
    globalThis.metadata = () => onPlaybackEvent({type:'loadedmetadata', currentTarget:tab});
  }`;
  runInNewContext(source.slice(0, -entry.length - 1) + inject, ctx);
  const command = { captureId: 'cap-a', mediaId: 'media-a', pageUrl: location.href, action: 'seek', time: 62.5 };
  assert.equal((await ctx.control(command)).ok, true);
  assert.equal(tab.currentTime, 62.5);
  assert.equal(plays, 0);
  assert.equal((await ctx.control({ ...command, time: 89 })).notSeekable, true);
  assert.equal((await ctx.control({ ...command, action: 'pause' })).ok, true);
  assert.equal(pauses, 1);
  tab.srcObject = {};
  assert.equal((await ctx.control({ ...command, action: 'pause' })).ok, false);
  assert.equal(pauses, 1, 'same element and URL is not the same media stream');
  tab.srcObject = undefined;
  tab.currentSrc = 'new.mp4';
  ctx.metadata();
  assert.equal((await ctx.control({ ...command, action: 'play' })).ok, false);
  assert.equal(plays, 0);
});

test('native transport requires opt-in, exact tab media and fresh commands', async () => {
  const source = read('../extention/content.js');
  const entry = '  consumePendingSearchRequest();\n}';
  const location = { href: 'https://video.example/a' };
  const frames = [];
  let plays = 0, pauses = 0, finishPlay, clock = 0;
  const tab = {
    currentTime: 5, currentSrc: 'x.mp4', duration: 90, playbackRate: 1, paused: true, seeking: false, ended: false,
    seekable: { length: 1, start: () => 1, end: () => 85 },
    play: () => { plays++; return new Promise(resolve => { finishPlay = resolve; }); },
    pause: () => { pauses++; },
  };
  const socket = { readyState: 1, send: data => frames.push(JSON.parse(data)) };
  const ctx = {
    tab, socket, location, URL, WebSocket: { OPEN: 1 }, performance: { now: () => clock },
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
    nativePlaybackStateSupported = true;
    globalThis.grant = setNativeGrant;
    globalThis.command = receiveNativePlayback;
    globalThis.pollPlayback = () => reportPlayback(false);
    globalThis.observeTransportEvent = type => onPlaybackEvent({ type, currentTarget: tab });
    globalThis.useRelay = url => CONFIG.WS_URL = url;
    globalThis.stateCapability = enabled => nativePlaybackStateSupported = enabled;
  }`, ctx);
  const target = { captureId: 'cap-a', mediaId: 'media-a', pageUrl: location.href };
  const command = { playerId: 1, token: ctx.crypto.randomUUID(), requestId: '1',
    expiresMs: Date.now() + 2000, action: 'pause' };
  await ctx.command(command, socket);
  assert.equal(pauses, 0, 'no implicit grant');
  ctx.useRelay('ws://192.168.1.1:1844');
  assert.equal(ctx.grant({ ...target, allow: true }).ok, false, 'remote relay is ineligible');
  ctx.useRelay('ws://127.0.0.1:1844');
  ctx.stateCapability(false);
  assert.equal(ctx.grant({ ...target, allow: true }).ok, true);
  assert.ok(!frames.some(frame=>frame.type==='video-control-state-v1'),'older Agent still supports commands, no unadvertised state messages');
  assert.equal(ctx.grant({ ...target, allow: false }).ok,true);
  frames.length=0;
  ctx.stateCapability(true);
  assert.equal(ctx.grant({ ...target, allow: true }).ok, true);
  assert.equal(frames[0].type, 'video-control-grant-v1');
  const states = () => frames.filter(m => m.type === 'video-control-state-v1');
  const results = () => frames.filter(m => m.type === 'video-control-result-v1');
  assert.deepEqual(states(), [{ type: 'video-control-state-v1', playerId: 1,
    token: command.token, currentTime: 5, duration: 90, playbackRate: 1,
    paused: true, seeking: false, ended: false, seekEpoch: 0, guardedPlayV1: true }]);
  ctx.pollPlayback();
  assert.equal(states().length, 1, 'bounded reporting');
  clock += 250;
  ctx.pollPlayback();
  assert.equal(states().length, 2, 'stationary pause heartbeats even when basic playback is unchanged');
  assert.equal(states().at(-1).currentTime, 5);
  // Two completed seeks between two consumer polls can end at the same media
  // time; the next regular heartbeat must still expose the event history.
  ctx.observeTransportEvent('seeking');
  ctx.observeTransportEvent('seeked');
  ctx.observeTransportEvent('seeking');
  ctx.observeTransportEvent('seeked');
  clock += 250;
  ctx.pollPlayback();
  assert.equal(states().at(-1).seekEpoch, 4);
  assert.equal(states().at(-1).currentTime, 5);
  assert.equal(states().at(-1).seeking, false);
  await ctx.command({ ...command, action: 'seek', time: 62.5, expectedSeekEpoch: 0 }, socket);
  assert.equal(results().at(-1).status, 'rejected');
  assert.equal(tab.currentTime, 5, 'a completed hidden seek invalidates the dispatch snapshot');
  await ctx.command({ ...command, playerId: 2 }, socket);
  await ctx.command({ ...command, expiresMs: Date.now() - 1 }, socket);
  await ctx.command(command, { ...socket });
  assert.equal(pauses, 0);
  await ctx.command(command, socket);
  assert.equal(pauses, 1);
  assert.equal(results().at(-1).status, 'accepted');
  await ctx.command({ ...command, action: 'seek', time: 89 }, socket);
  assert.equal(results().at(-1).status, 'not-seekable');
  await ctx.command({ ...command, action: 'seek', time: 62.5, expectedSeekEpoch: 4 }, socket);
  assert.equal(tab.currentTime, 62.5);
  assert.equal(states().at(-1).currentTime, 62.5);
  assert.equal(plays, 0);
  const guarded = { ...command, action: 'play', expectedPausedPositionCs: 6250, expectedSeekEpoch: 4 };
  for (const invalid of [
    { ...guarded, expectedSeekEpoch: 0 },
    { ...guarded, expectedSeekEpoch: undefined },
    { ...guarded, expectedPausedPositionCs: undefined },
    { ...guarded, expectedPausedPositionCs: 6251 },
    { ...guarded, expectedPausedPositionCs: -1 },
    { ...guarded, action: 'pause' },
  ]) {
    await ctx.command(invalid, socket);
    assert.equal(results().at(-1).status, 'rejected');
  }
  for (const [field, value] of [['paused', false], ['seeking', true], ['ended', true],
    ['playbackRate', 1.04], ['currentTime', 62.52]]) {
    const previous = tab[field];
    tab[field] = value;
    await ctx.command(guarded, socket);
    assert.equal(results().at(-1).status, 'rejected');
    tab[field] = previous;
  }
  assert.equal(plays, 0, 'guard rejection never touches playback');
  const accepted = ctx.command(guarded, socket);
  assert.equal(plays, 1);
  finishPlay();
  await accepted;
  assert.equal(results().at(-1).status, 'accepted');
  const pending = ctx.command({ ...command, action: 'play' }, socket);
  assert.equal(plays, 2);
  const inFlight = states().length;
  clock += 500; ctx.pollPlayback();
  assert.equal(states().length, inFlight, 'do not sample a pending native command');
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
  location.href = target.pageUrl;
  assert.equal(ctx.grant({ ...target, allow: true }).ok, true);
  tab.srcObject = {};
  await ctx.command(command, socket);
  assert.equal(pauses, 1, 'an old native grant cannot pause the replacement stream');
  assert.equal(ctx.grant({ ...target, allow: true }).ok, false, 'cannot extend before recapture');
  const revoked = states().length;
  clock += 500; ctx.pollPlayback();
  assert.equal(states().length, revoked, 'resource replacement cannot report old permission');
  assert.ok(frames.some(m => m.type === 'video-control-grant-v1' && m.token === null));
  assert.equal(frames.filter(m => m.type === 'video-control-grant-v1').at(-1).token, null);
});

test('native rate is a separately advertised explicit grant and never starts or seeks video', async () => {
  const source = read('../extention/content.js');
  const entry = '  consumePendingSearchRequest();\n}';
  const location = { href: 'https://video.example/a' };
  const frames = [];
  let plays=0, pauses=0, token=0;
  const tab={currentTime:5,currentSrc:'x.mp4',duration:90,playbackRate:1,paused:true,seeking:false,ended:false,
    seekable:{length:1,start:()=>0,end:()=>90},
    play:async()=>{plays++;},pause:()=>{pauses++;}};
  const socket={readyState:1,send:data=>frames.push(JSON.parse(data))};
  const ctx={tab,socket,location,URL,WebSocket:{OPEN:1},performance:{now:()=>0},
    crypto:{randomUUID:()=>`10000000-0000-4000-8000-${String(++token).padStart(12,'0')}`},
    window:{addEventListener(){}}, document:{body:{},addEventListener(){},querySelector:()=>tab},
    MutationObserver:class{observe(){}},chrome:{runtime:{onMessage:{addListener(){}}}}};
  runInNewContext(source.slice(0,-entry.length-1)+`
    captureActive=true; currentCaptureId='cap-a'; controlMediaId='media-a';
    videoElement=tab; currentPlayerId=1; lastVideoSrc=tab.currentSrc; webSocket=socket;
    announcedVideoEncoder={}; nativePlaybackSupported=true; nativePlaybackStateSupported=true;
    globalThis.grant=setNativeGrant; globalThis.command=receiveNativePlayback;
    globalThis.rateCapability=enabled=>nativePlaybackRateSupported=enabled;
  }`,ctx);
  const target={captureId:'cap-a',mediaId:'media-a',pageUrl:location.href,allow:true};
  assert.equal(ctx.grant({...target,allowRate:true}).ok,false,'old Agent cannot grant rate');
  assert.equal(ctx.grant(target).ok,true);
  const old=frames.findLast(m=>m.type==='video-control-grant-v1');
  assert.equal(old.rateAllowed,undefined);
  const cmd={playerId:1,token:old.token,requestId:'1',expiresMs:Date.now()+2000,action:'rate',rate:1.04};
  await ctx.command(cmd,socket);
  assert.equal(tab.playbackRate,1);
  ctx.rateCapability(true);
  assert.equal(ctx.grant({...target,allowRate:true}).ok,true);
  const grant=frames.findLast(m=>m.type==='video-control-grant-v1');
  assert.equal(grant.rateAllowed,true);
  assert.notEqual(grant.token,old.token);
  await ctx.command(cmd,socket); // retired grant
  const exact={...cmd,token:grant.token};
  for (const wrong of [{playerId:2},{expiresMs:Date.now()-1},{rate:'1.04'},{rate:0.49},{rate:2.01},{time:6}]) {
    await ctx.command({...exact,...wrong},socket);
  }
  assert.equal(tab.playbackRate,1);
  await ctx.command(exact,{...socket}); // wrong connection
  assert.equal(tab.playbackRate,1);
  await ctx.command(exact,socket);
  assert.equal(tab.playbackRate,1.04);
  assert.equal(tab.currentTime,5);
  assert.equal(plays,0); assert.equal(pauses,0);
  assert.equal(frames.findLast(m=>m.type==='video-control-result-v1').status,'accepted');
  assert.equal(frames.findLast(m=>m.type==='video-control-state-v1').playbackRate,1.04);
  tab.seeking=true;
  await ctx.command({...exact,rate:1.08},socket);
  assert.equal(tab.playbackRate,1.04);
  tab.seeking=false;
  tab.srcObject={};
  await ctx.command({...exact,rate:1.08},socket);
  assert.equal(tab.playbackRate,1.04,'replacement stream must not inherit rate authority');
  assert.equal(ctx.grant({...target,allow:false}).ok,true);
  assert.equal(frames.findLast(m=>m.type==='video-control-grant-v1').token,null);
});

test('native loop permission owns only its unchanged element attribute and restores on revoke', async () => {
  const source=read('../extention/content.js');
  const entry='  consumePendingSearchRequest();\n}';
  const location={href:'https://video.example/a'},frames=[],observers=[];
  let token=0,plays=0,pauses=0;
  const tab={currentTime:5,currentSrc:'a.mp4',duration:90,playbackRate:1,paused:true,seeking:false,ended:false,loop:false,
    play:async()=>{plays++;},pause:()=>{pauses++;}};
  let selected=tab;
  const socket={readyState:1,send:data=>frames.push(JSON.parse(data))};
  const ctx={tab,socket,location,URL,WebSocket:{OPEN:1},performance:{now:()=>0},
    crypto:{randomUUID:()=>`10000000-0000-4000-8000-${String(++token).padStart(12,'0')}`},
    window:{addEventListener(){}},document:{body:{},addEventListener(){},querySelector:()=>selected},
    MutationObserver:class{constructor(callback){this.callback=callback;this.records=[];observers.push(this);}observe(target){this.target=target;}disconnect(){this.disconnected=true;}takeRecords(){return this.records.splice(0);}},
    chrome:{runtime:{onMessage:{addListener(){}}}}};
  runInNewContext(source.slice(0,-entry.length-1)+`
    captureActive=true;currentCaptureId='cap';controlMediaId='media';videoElement=tab;currentPlayerId=1;
    lastVideoSrc=tab.currentSrc;webSocket=socket;announcedVideoEncoder={};nativePlaybackSupported=true;nativePlaybackStateSupported=true;
    globalThis.grant=setNativeGrant;globalThis.command=receiveNativePlayback;globalThis.cap=v=>nativePlaybackLoopSupported=v;
    globalThis.clear=clearNativeGrant;
  }`,ctx);
  const target={captureId:'cap',mediaId:'media',pageUrl:location.href,allow:true};
  const latest=()=>frames.findLast(m=>m.type==='video-control-grant-v1');
  const command=(grant,on)=>({playerId:1,token:grant.token,requestId:'1',expiresMs:Date.now()+2000,action:'loop',loop:on});
  assert.equal(ctx.grant({...target,allowLoop:true}).ok,false);
  assert.equal(ctx.grant(target).ok,true);
  const old=latest(); assert.equal(old.loopAllowed,undefined);
  await ctx.command(command(old,true),socket);assert.equal(tab.loop,false);
  ctx.cap(true);assert.equal(ctx.grant({...target,allowLoop:true}).ok,true);
  const g=latest();assert.equal(g.loopAllowed,true);assert.notEqual(g.token,old.token);
  for(const bad of [{playerId:2},{expiresMs:Date.now()-1},{loop:1},{loop:'true'},{time:0},{rate:1}])await ctx.command({...command(g,true),...bad},socket);
  await ctx.command(command(old,true),socket);await ctx.command(command(g,true),{...socket});assert.equal(tab.loop,false);
  await ctx.command(command(g,true),socket);assert.equal(tab.loop,true);
  assert.equal(frames.findLast(m=>m.type==='video-control-result-v1').status,'accepted');
  assert.equal(frames.findLast(m=>m.type==='video-control-state-v1').loop,true);
  assert.equal(tab.currentTime,5);assert.equal(plays+pauses,0);
  assert.equal(ctx.grant({...target,allow:false}).ok,true);assert.equal(tab.loop,false);
  assert.equal(ctx.grant({...target,allowLoop:true}).ok,true);
  await ctx.command(command(latest(),true),socket);assert.equal(tab.loop,true);
  // An external mutation queued before cleanup wins, even if it set true again.
  observers.at(-1).records.push({attributeName:'loop'});
  ctx.clear();assert.equal(tab.loop,true);
  // Only our own exact-element effect is undone when a different element appears.
  assert.equal(ctx.grant({...target,allowLoop:true}).ok,true);
  await ctx.command(command(latest(),false),socket);assert.equal(tab.loop,false);
  const replacement={loop:false};selected=replacement;
  ctx.clear();assert.equal(tab.loop,true);assert.equal(replacement.loop,false);
  assert.equal(plays+pauses,0);
});

test('YouTube native grants are revoked even for a transient ad on the same media and URL', async () => {
  const source = read('../extention/content.js');
  const entry = '  consumePendingSearchRequest();\n}';
  const transcript = [];
  const observers = [];
  const events = new Map();
  const location = { href: 'https://www.youtube.com/watch?v=fixture' };
  let classes = 'html5-video-player';
  let pauses = 0;
  const player = { getAttribute: name => name === 'class' ? classes : null };
  const tab = {
    currentSrc: 'blob:https://www.youtube.com/fixture',
    closest: selector => selector === '#movie_player' ? player : null,
    pause: () => { pauses++; },
  };
  const socket = { readyState: 1, send: raw => transcript.push(JSON.parse(raw)) };
  const ctx = {
    tab, socket, URL, location,
    WebSocket: { OPEN: 1 }, performance: { now: () => 0 },
    crypto: { randomUUID: () => '10000000-0000-4000-8000-' + String(transcript.length).padStart(12, '0') },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe(target, opts) { this.target = target; this.opts = opts; }
      disconnect() { this.disconnected = true; }
    },
    window: { addEventListener() {} },
    document: {
      body: {}, querySelector: () => tab,
      addEventListener: (name, fn) => events.set(name, fn),
    },
    chrome: { runtime: { onMessage: { addListener() {} } } },
  };
  runInNewContext(source.slice(0, -entry.length - 1) + `
    captureActive = true;
    currentPlayerId = 1;
    currentCaptureId = 'cap';
    controlMediaId = 'media';
    videoElement = tab;
    lastVideoSrc = tab.currentSrc;
    webSocket = socket;
    announcedVideoEncoder = {};
    nativePlaybackSupported = true;
    nativePlaybackStateSupported = true;
    globalThis.grant = setNativeGrant;
    globalThis.command = receiveNativePlayback;
  }`, ctx);
  const request = { captureId: 'cap', mediaId: 'media', pageUrl: location.href, allow: true };
  const cmd = token => ({
    playerId: 1, token, requestId: '1', expiresMs: Date.now() + 1500, action: 'pause',
  });
  classes += ' ad-interrupting';
  assert.equal(ctx.grant(request).ok, false, 'opt-in during an ad is refused');
  assert.equal(transcript.length, 0);
  classes = 'html5-video-player';
  assert.equal(ctx.grant(request).ok, true);
  const token = transcript.at(-1).token;
  assert.equal(observers.at(-1).target, player);
  assert.equal(observers.at(-1).opts.attributeOldValue, true);
  await ctx.command(cmd(token), socket);
  assert.equal(pauses, 1);
  classes += ' ad-showing';
  await ctx.command(cmd(token), socket);
  assert.equal(pauses, 1, 'command itself checks current ad state before observer delivery');
  classes = 'html5-video-player';
  observers.at(-1).callback([{ oldValue: 'html5-video-player' }, { oldValue: 'html5-video-player ad-showing' }]);
  assert.equal(transcript.at(-1).token, null);
  assert.equal(observers.at(-1).disconnected, true);
  await ctx.command(cmd(token), socket);
  assert.equal(pauses, 1, 'ad end does not restore permission');
  assert.equal(ctx.grant(request).ok, true);
  const next = transcript.at(-1).token;
  await ctx.command(cmd(token), socket);
  await ctx.command(cmd(next), socket);
  assert.equal(pauses, 2, 'only explicit new approval works');
  events.get('yt-navigate-start')();
  assert.equal(ctx.grant(request).ok, false, 'pending navigation can reuse the same URL');
  assert.equal(transcript.at(-2).type, 'video-control-grant-v1');
  assert.equal(transcript.at(-2).token, null);
  assert.equal(transcript.at(-1).type, 'video-source-v1');
  assert.equal(transcript.at(-1).state, 'stop');
  await ctx.command(cmd(next), socket);
  assert.equal(pauses, 2);
});


test('initial assignment readiness is exact and a late cleanup cannot revoke a later manually reviewed grant',async()=>{
  const source=read('../extention/content.js');
  const entry='  consumePendingSearchRequest();\n}';
  const location={href:'https://video.example/a'},frames=[];
  let serial=0,pauses=0;
  const uuid=()=>`aabbccdd-2222-4444-8888-${String(++serial).padStart(12,'0')}`;
  const tab={currentTime:5,currentSrc:'a.mp4',duration:90,paused:false,playbackRate:1,seeking:false,ended:false,
    pause(){pauses++;this.paused=true;}, play:async()=>{},seekable:{length:1,start:()=>0,end:()=>90}};
  const socket={readyState:1,send:data=>frames.push(JSON.parse(data))};
  const ctx={tab,socket,location,URL,WebSocket:{OPEN:1},performance:{now:()=>0},crypto:{randomUUID:uuid},
    window:{addEventListener(){}},document:{body:{},addEventListener(){},querySelector:()=>tab},
    MutationObserver:class{observe(){}},chrome:{runtime:{onMessage:{addListener(){}}}}};
  runInNewContext(source.slice(0,-entry.length-1)+`
    captureActive=true;currentCaptureId='cap-a';controlMediaId='media-a';
    currentPlayerId=1;videoElement=tab;lastVideoSrc=tab.currentSrc;webSocket=socket;
    nativePlaybackSupported=true;nativePlaybackRateSupported=true;
    nativePlaybackStateSupported=true;
    globalThis.probe=nativeGrantReadiness;globalThis.grant=setNativeGrant;
    globalThis.ready=()=>announcedVideoEncoder={};globalThis.command=receiveNativePlayback;
  }`,ctx);
  const scope={captureId:'cap-a',mediaId:'media-a',pageUrl:location.href};
  const id='aabbccdd-3333-4444-8888-123456789abc';
  const combined={...scope,assignmentGrantRequest:id,initialAssignmentDeadlineMs:Date.now()+4000,allow:true,allowRate:false,allowLoop:false};
  assert.equal(ctx.probe(scope).current,true);assert.equal(ctx.probe(scope).ready,false);
  ctx.ready();
  assert.equal(ctx.probe(scope).ready,true);
  assert.equal(ctx.probe({...scope,mediaId:'other'}).current,false);
  assert.equal(ctx.grant({...combined,initialAssignmentDeadlineMs:Date.now()-1}).ok,false);
  assert.equal(ctx.grant({...combined,allowRate:true}).ok,false);
  assert.equal(ctx.grant(combined).ok,true);
  const first=frames.filter(m=>m.type==='video-control-grant-v1'&&m.token).at(-1);
  assert.ok(first.token);assert.equal(first.rateAllowed,undefined);assert.equal(first.loopAllowed,undefined);
  assert.equal(ctx.grant({...scope,allow:true}).ok,true);
  const later=frames.filter(m=>m.type==='video-control-grant-v1'&&m.token).at(-1);
  assert.notEqual(first.token,later.token);
  const n=frames.length;
  assert.equal(ctx.grant({...scope,allow:false,assignmentGrantRequest:id}).ok,true);
  assert.equal(frames.length,n,'old combined cleanup does not revoke the manual token');
  await ctx.command({playerId:1,token:later.token,requestId:'1',action:'pause',expiresMs:Date.now()+2000},socket);
  assert.equal(pauses,1);
});

test('deck stats distinguish configured rate from measured zero and measured output', () => {
  const ctx={
    document:{getElementById(){},querySelectorAll:()=>[]},
    chrome:{tabs:{query:()=>new Promise(()=>{})}},
  };
  runInNewContext(read('../extention/popup.js'),ctx);
  assert.equal(ctx.formatFps(null,60),'目標 60 fps');
  assert.equal(ctx.formatFps(undefined,60),'目標 60 fps');
  assert.equal(ctx.formatFps(0,60),'0.0 fps');
  assert.equal(ctx.formatFps(59.8,60),'59.8 fps');
  assert.equal(ctx.formatBitrate(null,8000000),'目標 8.00 Mbps');
  assert.equal(ctx.formatBitrate(0,8000000),'0 bps');
  assert.equal(ctx.formatBitrate(480000,8000000),'480.0 kbps');
});

test('toolbar focus button sends only the current other-tab assignment identity', async () => {
  const messages = [];
  const input = () => ({ classList: { toggle() {} }, appendChild() {}, addEventListener() {} });
  const ctx = {
    document: { getElementById: input, querySelectorAll: () => [], createElement: input },
    chrome: { tabs: { query: () => new Promise(() => {}) },
      runtime: { async sendMessage(message) { messages.push(JSON.parse(JSON.stringify(message))); return { success: true }; } } },
  };
  runInNewContext(read('../extention/popup.js') + `
    globalThis.seed = () => {
      currentTab = {id: 11, url:'https://video.example/a'};
      assignments = {
        1: {tabId: 11, captureId:'a', documentId:'da', status:'capturing'},
        2: {tabId: 12, captureId:'b', documentId:'db', status:'capturing'},
        3: {tabId: 13, captureId:'c', documentId:'dc', status:'error'},
        4: {tabId: 14, captureId:'d', documentId:'dd', status:'waiting-ad'},
      };
      renderPlayers();
    };
    globalThis.card = n => deckCards.get(n);
    globalThis.setBusy = v => { playbackBusy = v; renderPlayers(); };
    globalThis.retire = n => { assignments[n] = {}; renderPlayers(); };
  `, ctx);
  ctx.seed();
  assert.equal(ctx.card(1).focusTab.hidden, true);
  assert.equal(ctx.card(2).focusTab.hidden, false);
  assert.equal(ctx.card(3).focusTab.hidden, true);
  assert.equal(ctx.card(4).focusTab.hidden, false);
  ctx.setBusy(true);
  assert.equal(ctx.card(2).focusTab.disabled, true);
  await ctx.focusAssignedTab(2);
  ctx.setBusy(false);
  assert.equal(ctx.card(2).focusTab.disabled, false);
  await ctx.focusAssignedTab(1);
  await ctx.focusAssignedTab(3);
  assert.deepEqual(messages, []);
  await ctx.focusAssignedTab(2);
  assert.deepEqual(messages, [{ type:'FOCUS_ASSIGNED_PLAYER', playerId:2, tabId:12, captureId:'b', documentId:'db' }]);
  ctx.retire(2);
  await ctx.focusAssignedTab(2);
  assert.equal(messages.length, 1);
});
