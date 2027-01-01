// Real BrowserPort acceptance only on an isolated Chrome for Testing profile.
// All media are generated locally; no user profile, remote site, host-permission
// override, private repository or credential is used.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {analyzeFixturePair,locateFixtureFrame} from './pcm-fingerprint.mjs';
import {stageClockVariant} from './pcm-clock-variant.mjs';
import {stageClockFaultTrace} from './clock-fault-trace.mjs';
import {createStartupPcmProbe,stageStartupPcmProbe,analyzeStartupWindow} from './startup-pcm-probe.mjs';
import {hdContinuousSpool,exportHdReplay} from './hd-continuous-spool.mjs';
import {assessLoopPair,loopPairReceipt} from './loop-pair-receipt.mjs';
import {stageWorkletProbe,workletRoute,workletSource,fixedWaveformMeter,waveformFocusSchedule,waveformReceiptReady,waveformWatchOptions} from './worklet-pcm-probe.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const extensionDir = join(root, 'extention');
const binary = process.env.BROWSER_PORT_REAL_CHROME_AGENT;
const clockProbe = process.env.BROWSER_PORT_CHROME_CLOCK_PROBE === '1';
const readerArm = process.env.BROWSER_PORT_CHROME_READER_PROBE || '';
assert.ok(['','1','stall'].includes(readerArm));
const readerProbe = readerArm !== '';
const readerStall = readerArm === 'stall';
const pauseProbe = process.env.BROWSER_PORT_CHROME_PAUSE_PROBE === '1';
const pausePairProbe = process.env.BROWSER_PORT_CHROME_PAUSE_PAIR_PROBE === '1';
assert.ok(!pausePairProbe || pauseProbe, 'paired readiness is measured only after the guarded pause/resume fixture');
const loopProbe = process.env.BROWSER_PORT_CHROME_LOOP_PROBE === '1';
const loopPairProbe = process.env.BROWSER_PORT_CHROME_LOOP_PAIR_PROBE === '1';
assert.ok(!loopPairProbe || loopProbe, 'fresh pair diagnostic requires actual natural EOF');
const terminalProbe = process.env.BROWSER_PORT_CHROME_TERMINAL_PROBE || '';
assert.ok(['','eof','tail','cancel'].includes(terminalProbe),'bounded terminal receipt fixture');
const assignmentGrantProbe=process.env.BROWSER_PORT_CHROME_ASSIGN_GRANT_PROBE==='1';
const pageIdentityProbe=process.env.BROWSER_PORT_CHROME_PAGE_IDENTITY_PROBE==='1';
const crossTabProbe=process.env.BROWSER_PORT_CHROME_CROSS_TAB_PROBE==='1';
const handoffClockProbe=process.env.BROWSER_PORT_CHROME_HANDOFF_CLOCK_PROBE==='1';
assert.ok(!handoffClockProbe||crossTabProbe,'handoff clock trace uses a separate synthetic candidate tab');
const canonicalWaveformProbe=process.env.BROWSER_PORT_CHROME_CANONICAL_WAVEFORM_PROBE==='1';
assert.ok(!canonicalWaveformProbe||pageIdentityProbe,'canonical waveform trace requires synthetic canonical page fixture');
const independentWaveformProbe=handoffClockProbe||canonicalWaveformProbe;
const handoffBrowseTabs=Number(process.env.BROWSER_PORT_CHROME_HANDOFF_BROWSE_TABS||'0');
assert.ok([0,3].includes(handoffBrowseTabs)&&(!handoffBrowseTabs||handoffClockProbe),
  'extra unassigned candidates are confined to the A/B waveform diagnostic');
const canonicalProbe=pageIdentityProbe||crossTabProbe;
const audioTrackProbe=process.env.BROWSER_PORT_CHROME_AUDIO_TRACK_PROBE==='1';
const videoReaderProbe=process.env.BROWSER_PORT_CHROME_VIDEO_READER_PROBE==='1';
const videoEncoderProbe=process.env.BROWSER_PORT_CHROME_VIDEO_ENCODER_PROBE==='1';
const callbackCadenceProbe=process.env.BROWSER_PORT_CHROME_CALLBACK_CADENCE_PROBE==='1';
const hdCadenceProfile=process.env.BROWSER_PORT_CHROME_HD_CADENCE_PROBE||'';
assert.ok(['','720','1080'].includes(hdCadenceProfile),'bounded HD fixture resolution');
const hdCadenceProbe=hdCadenceProfile!=='';
const hdReplayDir=process.env.BROWSER_PORT_CHROME_HD_REPLAY_DIR||'';
assert.ok(!hdReplayDir||(hdCadenceProbe&&isAbsolute(hdReplayDir)),
  'replay export requires the isolated synthetic HD fixture and a new absolute directory');
const hdFocusRounds=Number(process.env.BROWSER_PORT_CHROME_HD_FOCUS_ROUNDS||'1');
assert.ok([1,2,3].includes(hdFocusRounds)&&(hdCadenceProbe||hdFocusRounds===1),'bounded HD focus rounds');
const hdStress=hdFocusRounds>1;
assert.ok(!hdCadenceProbe||!callbackCadenceProbe,'HD fixture uses the unmodified product path');
const videoCadenceProbe=process.env.BROWSER_PORT_CHROME_VIDEO_CADENCE_PROBE==='1'||callbackCadenceProbe||hdCadenceProbe;
const cadenceTarget=hdCadenceProbe?60:callbackCadenceProbe?15:30;
const fixtureSize=hdCadenceProbe?(hdCadenceProfile==='720'?[1280,720]:[1920,1080]):[320,180];
assert.ok([clockProbe,readerProbe,pauseProbe,loopProbe,Boolean(terminalProbe),assignmentGrantProbe,audioTrackProbe,videoReaderProbe,videoEncoderProbe,videoCadenceProbe,pageIdentityProbe,crossTabProbe].filter(Boolean).length <= 1,'test arms use independent profiles');
const rateIndependenceTrace=process.env.BROWSER_PORT_CHROME_RATE_INDEPENDENCE_TRACE==='1';
const canonicalIndependenceTrace=process.env.BROWSER_PORT_CHROME_CANONICAL_INDEPENDENCE_TRACE==='1';
assert.ok(!canonicalIndependenceTrace||pageIdentityProbe,'canonical trace requires the canonical page fixture');
assert.ok(!canonicalIndependenceTrace||!rateIndependenceTrace,'one independence trace at a time');
const clockMetadataProbe=process.env.BROWSER_PORT_CHROME_CLOCK_METADATA_PROBE==='1';
assert.ok(!clockMetadataProbe||((pageIdentityProbe||crossTabProbe||pauseProbe)&&!independentWaveformProbe),
  'metadata diagnostics use only the ordinary generated audio fixtures');
const independenceTrace=rateIndependenceTrace||canonicalIndependenceTrace||canonicalWaveformProbe||clockMetadataProbe;
assert.ok(!rateIndependenceTrace||![clockProbe,readerProbe,pauseProbe,loopProbe,terminalProbe,assignmentGrantProbe,audioTrackProbe,videoReaderProbe,videoEncoderProbe,videoCadenceProbe,pageIdentityProbe,crossTabProbe].some(Boolean),
  'rate independence diagnostics observe the regular unmodified dual-deck acceptance');

const audioProbePath = process.env.BROWSER_PORT_CHROME_PROBE_AUDIO_PATH || 'default';
assert.ok(['default','webaudio','track-buffer32','worklet','track-waveform'].includes(audioProbePath));
assert.ok(clockProbe || audioProbePath==='default','alternate capture path is fixture-only');
const waveformClockProbe=audioProbePath==='worklet'||audioProbePath==='track-waveform';
assert.ok(!waveformClockProbe||clockProbe,'fixed waveform comparisons are fixture-only');
const audioProbeSeconds=Number(process.env.BROWSER_PORT_CHROME_PROBE_SECONDS || '17');
assert.ok([17,35,67,184,387].includes(audioProbeSeconds),'bounded continuity probe length');
assert.ok(clockProbe || audioProbeSeconds===17,'long capture is fixture-only');
const longWaveformFocus=process.env.BROWSER_PORT_CHROME_LONG_WAVEFORM_FOCUS==='1';
assert.ok(!longWaveformFocus||(waveformClockProbe&&[67,184,387].includes(audioProbeSeconds)),
  'long focus is isolated to fixed-reference extended comparisons');
const maxWaveformProbe=audioProbeSeconds===387;
const negotiatedWaveformProbe=audioProbeSeconds===184||maxWaveformProbe;
assert.ok(!negotiatedWaveformProbe||(clockProbe&&audioProbePath==='track-waveform'&&longWaveformFocus),
  'negotiated 180/383-second Watch uses only the production track path with focus evidence');
const fingerprintProbe=process.env.BROWSER_PORT_CHROME_FINGERPRINT_PROBE==='1';
const startupPcmProbe=process.env.BROWSER_PORT_CHROME_STARTUP_PCM_PROBE==='1';
assert.ok(!startupPcmProbe||fingerprintProbe||independentWaveformProbe,'startup diagnostics require independent generated references');
assert.ok(!fingerprintProbe||(clockProbe&&audioProbePath==='default'),'waveform diagnostics use the isolated normal track path');
const clockVariant=process.env.BROWSER_PORT_CHROME_CLOCK_VARIANT || 'default';
assert.ok(['default','bounded','strict'].includes(clockVariant));
assert.ok(clockVariant==='default'||fingerprintProbe,'clock alternative is isolated fixture-only');
const dropProbe=process.env.BROWSER_PORT_CHROME_DROP_PROBE==='1';
assert.ok(!dropProbe||(fingerprintProbe&&clockVariant==='default'&&audioProbeSeconds===17),'deliberate loss uses the product path in a separate short fixture');
// Diagnostic only: inspect the *next* actually delivered AudioData after
// the product has already retired a suspect long-interval Watch. No
// restoration or acceptance of the old Watch. One-shot and same-reader,
// same-media only. Its original sample anchor is retained for analysis.
function createPostRetirementProbe(){
  let pending=null, remaining=8;
  function same(a,b){
    return !!a&&!!b&&a.valid&&b.valid&&a.rate===48000&&b.rate===48000
      &&a.identity.length===b.identity.length
      &&a.identity.every((part,i)=>part===b.identity[i]);
  }
  function eligible(f){
    return !!f&&f.valid&&f.mono.length>=512&&f.mono.length<=8192
      &&Number.isSafeInteger(f.timestamp)&&Number.isFinite(f.wall)
      &&Number.isSafeInteger(f.discards)&&f.discards>=0;
  }
  return {
    arm(frame,anchor,inputFrames){
      pending=null;
      if(!remaining||!eligible(frame)||!eligible(anchor)||!same(frame,anchor)
        ||!Number.isSafeInteger(inputFrames)||inputFrames<anchor.mono.length)return false;
      pending={frame,anchor,inputFrames:inputFrames+frame.mono.length};
      remaining--;
      return true;
    },
    observe(frame){
      const old=pending;pending=null;
      if(!old||!eligible(frame)||!same(old.frame,frame))return null;
      const wall=frame.wall-old.frame.wall;
      if(wall<0||wall>150||frame.discards<old.frame.discards)return null;
      return {before:old.frame,after:frame,anchor:old.anchor,inputFrames:old.inputFrames,
        wallDeltaMs:+wall.toFixed(3),discardDelta:frame.discards-old.frame.discards};
    }
  };
}
// The normal fault hook cannot describe a rejected staged pair: the
// previous PCM is the held frame, not the last committed clock sample.
// Only diagnose the exact same live reader/scope and actual held frame.
function fixtureRejectedPairFrames(pending,before,after,scope,clock,reader,processor){
  if(!pending||!scope||!clock||!reader||!processor||!before||!after
    ||pending.scope!==scope||pending.c!==clock
    ||pending.reader!==reader||pending.processor!==processor
    ||pending.samples!==before.mono||pending.timestamp!==before.timestamp
    ||pending.rate!==before.rate||before.rate!==after.rate
    ||before.rate!==clock.rate||before.track!==after.track
    ||before.capture!==after.capture||before.media!==after.media
    ||before.video!==after.video||!Number.isSafeInteger(after.timestamp)||after.timestamp<0
    ||!Number.isSafeInteger(clock.inputFrames)||clock.inputFrames<1)return 0;
  return before.mono.length;
}
async function stageProbeExtension(dir) {
  const staged=join(dir,'extension');
  await cp(extensionDir,staged,{recursive:true});
  const path=join(staged,'content.js');
  let code=stageClockVariant(await readFile(path,'utf8'),clockVariant);
  function replaceOnce(needle,replacement){
    assert.equal(code.split(needle).length,2,'probe hook must occur exactly once');
    code=code.replace(needle,replacement);
  }
  for(const mode of ['track','webaudio']){
    const setting=`audioCaptureMode = '${mode}';`;
    replaceOnce(setting,setting+` console.debug('[BrowserPort fixture] Audio path: ${mode}');`);
  }
  // The Chromium audio processor defaults to ten queued frames.
  // Compare a bounded larger queue only inside the disposable fixture.
  // Neither the 2ms continuity tolerance nor the media-clock anchor changes.
  if(audioProbePath==='track-buffer32'){
    const create='new MediaStreamTrackProcessor({ track: audioTrack })';
    replaceOnce(create,'new MediaStreamTrackProcessor({ track: audioTrack, maxBufferSize: 32 })');
  }
  if(audioProbePath==='webaudio'){
    const choose="if (audioTrack && 'MediaStreamTrackProcessor' in window) {";
    replaceOnce(choose,"if (audioTrack && 'MediaStreamTrackProcessor' in window && false) {");
    replaceOnce('audioProcessorNode.onaudioprocess = onAudioProcess;', `
      ctx.addEventListener('statechange', () => console.debug('[BrowserPort fixture] Audio graph: '+ctx.state));
      console.debug('[BrowserPort fixture] Audio graph: '+ctx.state);
      let sawCallback = false;
      audioProcessorNode.onaudioprocess = event => {
        if(!sawCallback){
          sawCallback = true;
          console.debug('[BrowserPort fixture] Audio graph: callback');
        }
        onAudioProcess(event);
      };`);
  }
  if(audioProbePath==='worklet')code=stageWorkletProbe(code);
  if(fingerprintProbe||independentWaveformProbe){
    // Keep two already-extracted PCM frames only in the disposable
    // extension. Quantize/log only a bounded calibration or clock fault.
    // No reference samples, user media, grants or product logic are changed.
    const hook='  function handleAudioData(audioData) {';
    replaceOnce(hook,`
      let fixturePreviousPcm=null, fixtureCurrentPcm=null, fixtureAnchorPcm=null;
      let fixtureCalibration=false, fixtureFaults=0, fixtureAccepted=0, fixtureReturns=0, fixturePairChecks=0, fixturePairStages=0, fixturePairRejected=0;
      const fixtureRejectedPairFrames=(${fixtureRejectedPairFrames.toString()});
      let fixtureDropNext=false;
      const fixturePostRetirement=${independentWaveformProbe?'('+createPostRetirementProbe.toString()+')()':'null'};
      ${dropProbe?"document.addEventListener('browserport-fixture-drop-pcm',()=>{fixtureDropNext=true;},{once:true});":""}
      function fixtureDropPcm(mono,rate){
        if(!fixtureDropNext||!audioScope||audioCaptureMode!=='track') return false;
        fixtureDropNext=false;
        console.debug('[BrowserPort fixture] dropped PCM '+JSON.stringify({frames:mono.length,rate}));
        return true;
      }
      function fixtureSamePcm(a,b){
        return !!a&&!!b&&a.track===b.track&&a.video===b.video&&a.capture===b.capture
          &&a.media===b.media&&a.rate===b.rate;
      }
      function fixtureObservePcm(mono,rate,position,timestamp){
        const frame={mono,rate,position,timestamp,track:audioTrack,
          video:videoElement,capture:currentCaptureId,media:controlMediaId};
        if(fixturePostRetirement){
          Object.assign(frame,{
            identity:[audioTrackReader,audioTrackProcessor,audioTrack,mediaStream,
              videoElement,currentCaptureId,controlMediaId,webSocket,watchMediaKey,
              location.href,lastVideoSrc,lastVideoStream,nativeGrant?.seekEpoch??0],
            valid:audioCaptureMode==='track'&&!!audioTrackReader&&captureActive
              &&!!controlMediaId&&capturedAudioTracksCurrent()
              &&capturedVideoIsCurrent(videoElement)&&!videoElement.paused
              &&!videoElement.seeking&&!videoElement.ended&&Math.abs(videoElement.playbackRate-1)<=0.001,
            wall:performance.now(),discards:readAudioTrackDiscardCount()
          });
          const follow=fixturePostRetirement.observe(frame);
          if(follow)console.debug('[BrowserPort fixture] post-retirement PCM pair '+JSON.stringify({
            kind:'post-long-interval',before:fixturePackPcm(follow.before),
            after:fixturePackPcm(follow.after),anchor:fixturePackPcm(follow.anchor),
            inputFrames:follow.inputFrames,wallDeltaMs:follow.wallDeltaMs,discardDelta:follow.discardDelta
          }));
        }
        const old=fixtureCurrentPcm;
        fixturePreviousPcm=fixtureSamePcm(old,frame)?old:null;
        fixtureCurrentPcm=frame;
        // An anchor is set only at actual source-clock initialization.
        // Never advance it over a fault, a media change, or another watch.
        if(!audioMediaClock) fixtureAnchorPcm=frame;
        else if(!fixtureSamePcm(fixtureAnchorPcm,frame)) fixtureAnchorPcm=null;
        if(!fixtureCalibration&&fixturePreviousPcm&&audioScope
          &&audioMediaClock?.previousUs===fixturePreviousPcm.timestamp
          &&Math.abs(timestamp-fixturePreviousPcm.timestamp
             -fixturePreviousPcm.mono.length*1e6/rate)<=2000){
          fixtureCalibration=fixtureLogPcmPair('calibration');
        }
      }
      function fixturePackPcm(frame){
          const bytes=new Uint8Array(Math.ceil(frame.mono.length/4)*2);
          const view=new DataView(bytes.buffer);
          for(let i=0;i<frame.mono.length;i+=4){
            view.setInt16(i/2,Math.round(Math.max(-1,Math.min(0.999969,frame.mono[i]))*32768),true);
          }
          return {rate:frame.rate,position:frame.position,timestamp:frame.timestamp,
            frames:frame.mono.length,samples:btoa(String.fromCharCode(...bytes))};
        }
      function fixtureLogPcmPair(kind, stagedFrames=0){
        const before=fixturePreviousPcm, after=fixtureCurrentPcm;
        if(!audioScope||!before||!after||(!stagedFrames&&audioMediaClock?.previousUs!==before.timestamp)
          ||before.rate!==48000||after.rate!==48000
          ||before.mono.length<512||before.mono.length>8192
          ||after.mono.length<512||after.mono.length>8192) return false;
        const anchor=fixtureAnchorPcm;
        const anchored=fixtureSamePcm(anchor,after)&&anchor.timestamp===audioMediaClock?.sourceUs
          &&anchor.mono.length>=512&&anchor.mono.length<=8192;
        console.debug('[BrowserPort fixture] PCM pair '+JSON.stringify({
          kind,before:fixturePackPcm(before),after:fixturePackPcm(after),
          ...(anchored?{anchor:fixturePackPcm(anchor),inputFrames:audioMediaClock.inputFrames+stagedFrames}:{})}));
        return true;
      }
    `+hook);
    replaceOnce('sendAudioChunk(mono, audioData.sampleRate, currentTime, audioData.timestamp);',
      'if(fixtureDropPcm(mono, audioData.sampleRate)) return;\n    fixtureObservePcm(mono, audioData.sampleRate, currentTime, audioData.timestamp);\n    sendAudioChunk(mono, audioData.sampleRate, currentTime, audioData.timestamp);');
    replaceOnce("  function handleAudioClockFault(cause) {",
      "  function handleAudioClockFault(cause) {\n    if(fixtureFaults<8&&fixtureLogPcmPair(cause)){fixtureFaults++;\n      if(cause==='long-interval'&&fixturePostRetirement&&fixtureAnchorPcm?.timestamp===audioMediaClock?.sourceUs)\n        fixturePostRetirement.arm(fixtureCurrentPcm,fixtureAnchorPcm,audioMediaClock.inputFrames);\n    }");
    if(code.includes('function stageTrackClockPair(')){
      replaceOnce('pendingTrackClockPair = pending;',`if(fixturePairStages<8&&fixtureLogPcmPair('product-pair-staged')) fixturePairStages++;
        pendingTrackClockPair = pending;`);
      replaceOnce('c.minStepUs = second.minStepUs;',`if(fixturePairChecks<8&&fixtureLogPcmPair('product-pair-accepted',pending.samples.length)) fixturePairChecks++;
        c.minStepUs = second.minStepUs;`);
      replaceOnce("      // An unproved late step is a discontinuity, even if the next packet",`
      if(fixturePairRejected<8){
        const held=fixtureRejectedPairFrames(pending,fixturePreviousPcm,fixtureCurrentPcm,
          audioScope,audioMediaClock,audioTrackReader,audioTrackProcessor);
        if(held&&fixtureLogPcmPair('product-pair-rejected',held))fixturePairRejected++;
      }
      // An unproved late step is a discontinuity, even if the next packet`);
    }
    if(code.includes('function allowBoundedTrackClockJitter(')){
      replaceOnce('c.minStepUs = minStepUs;',`
        if(c.mode==='track'&&strictCause!==null){
          const fixtureBoundUs=Math.min(5000,Math.max(20,minStepUs*0.25));
          if(intervalError<-fixtureBoundUs){
            if(fixtureReturns<8&&fixtureLogPcmPair('product-return-accepted'))fixtureReturns++;
          }else if(fixtureAccepted<8&&fixtureLogPcmPair('product-jitter-accepted'))fixtureAccepted++;
        }
        c.minStepUs = minStepUs;`);
    }
  }
  if(independentWaveformProbe){
    // Measure delivery independently of source timestamps. The last few
    // actual AudioData reads are retained only in this synthetic profile.
    // A long read can include either upstream inactivity or callback delay;
    // the independent PCM fingerprint determines whether samples were lost.
    replaceOnce('  async function processAudioFrames(reader, identity) {', `
      let fixtureReadTrace=[], fixtureReadFaults=0, fixturePreviousRead=null;
      function fixtureObserveRead(reader,frame,requested,received){
        if(!frame) return;
        const previous=fixturePreviousRead?.reader===reader?fixturePreviousRead:null;
        const count=key=>Number.isSafeInteger(audioTrackProcessor?.[key])
          ? audioTrackProcessor[key] : null;
        const row={reader,received,timestamp:frame.timestamp,
          total:count('totalFrames'),discarded:count('discardedFrames')};
        if(!previous)fixtureReadTrace=[];
        const delta=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)?a-b:null;
        fixtureReadTrace.push({
          frames:frame.numberOfFrames,rate:frame.sampleRate,
          sourceDeltaUs:previous?delta(row.timestamp,previous.timestamp):null,
          callbackDeltaMs:previous?+(received-previous.received).toFixed(2):null,
          readWaitMs:+(received-requested).toFixed(2),
          betweenReadsMs:previous?+(requested-previous.received).toFixed(2):null,
          totalDelta:previous?delta(row.total,previous.total):null,
          discardDelta:previous?delta(row.discarded,previous.discarded):null,
          visibility:document.visibilityState
        });
        if(fixtureReadTrace.length>8)fixtureReadTrace.shift();
        fixturePreviousRead=row;
      }
  async function processAudioFrames(reader, identity) {`);
    replaceOnce('const result = await reader.read();', `
        const fixtureReadRequested=performance.now();
        const result = await reader.read();
        const fixtureReadReceived=performance.now();`);
    replaceOnce('            handleAudioData(audioData);', `
            fixtureObserveRead(reader,audioData,fixtureReadRequested,fixtureReadReceived);
            handleAudioData(audioData);`);
    replaceOnce('  function handleAudioClockFault(cause) {', `
  function handleAudioClockFault(cause) {
    if(audioScope&&audioCaptureMode==='track'&&fixtureReadFaults<8){
      fixtureReadFaults++;
      console.debug('[BrowserPort fixture] Handoff read fault '+JSON.stringify({cause,reads:fixtureReadTrace}));
    }`);
  }
  if(callbackCadenceProbe){
    // Only the disposable fixture selects the existing real video callback
    // fallback. Audio remains on its standard path; no permission, clock,
    // captured frame or product code is patched in the installed source.
    const choose="if (videoTrack && 'MediaStreamTrackProcessor' in window) {";
    assert.equal(code.split(choose).length,3);
    code=code.replaceAll(choose,'if (false) { // fixture: use real video callback');
    // Measure the entire callback-to-relay path in the isolated fixture.
    // No pacing, encoding, clock, permission or test threshold is changed.
    replaceOnce('  function scheduleVideoFrame() {', `
      const newFixtureCadence=()=>({callbacks:0, unavailable:0, seeking:0, attempts:0,
        ad:0, encoderUnavailable:0, queue:0, stale:0, burst:0, early:0,
        encoded:0, compensated:0, framesCreated:0, framesClosed:0, chunks:0, sent:0, presentedGaps:0, lastPresented:null,
        maxCallbackGapUs:0, lastCallbackUs:null, observations:[]});
      let fixtureCadence=newFixtureCadence();
      document.addEventListener('browserport-fixture-cadence-reset',()=>{
        fixtureCadence=newFixtureCadence();
      });
      document.addEventListener('browserport-fixture-cadence-snapshot',()=>{
        console.debug('[BrowserPort fixture] Video callback counters '+JSON.stringify(fixtureCadence));
      });
  function scheduleVideoFrame() {`);
    replaceOnce('  function onVideoFrame(now, metadata) {\n    if (!videoElement || !encoder || encoder.state === \'closed\') return;', `
  function onVideoFrame(now, metadata) {
    const stats=fixtureCadence;
    stats.callbacks++;
    const callbackUs=Math.round(now*1000);
    if(stats.lastCallbackUs!==null)
      stats.maxCallbackGapUs=Math.max(stats.maxCallbackGapUs, callbackUs-stats.lastCallbackUs);
    stats.lastCallbackUs=callbackUs;
    if(stats.observations.length<512 && Number.isFinite(metadata.mediaTime)) {
      stats.observations.push([callbackUs,
        Number.isFinite(metadata.expectedDisplayTime)?Math.round(metadata.expectedDisplayTime*1000):null,
        Number.isFinite(metadata.presentationTime)?Math.round(metadata.presentationTime*1000):null,
        Math.round(metadata.mediaTime*1e6)]);
    }
    if(Number.isFinite(metadata.presentedFrames)){
      if(stats.lastPresented!==null)
        stats.presentedGaps+=Math.max(0, metadata.presentedFrames-stats.lastPresented-1);
      stats.lastPresented=metadata.presentedFrames;
    }
    if (!videoElement || !encoder || encoder.state === 'closed') { stats.unavailable++; return; }`);
    replaceOnce('    if (videoElement.seeking) {\n      scheduleVideoFrame();', 
      '    if (videoElement.seeking) {\n      fixtureCadence.seeking++;\n      scheduleVideoFrame();');
    replaceOnce(`  function encodeVideoFrame(frame, forcedTimestampUs, forcedCadenceUs) {
    if (youtubeAdHold || youtubeAdShowing(videoElement)) return;
    if (!encoder || encoder.state !== 'configured') return;
    if (encoder.encodeQueueSize > 2) return;`, `  function encodeVideoFrame(frame, forcedTimestampUs, forcedCadenceUs) {
    fixtureCadence.attempts++;
    if (youtubeAdHold || youtubeAdShowing(videoElement)) { fixtureCadence.ad++; return; }
    if (!encoder || encoder.state !== 'configured') { fixtureCadence.encoderUnavailable++; return; }
    if (encoder.encodeQueueSize > 2) { fixtureCadence.queue++; return; }`);
    replaceOnce('    if (lastEncodedTimestampUs !== null && (timestampUs <= lastEncodedTimestampUs', `
    if(lastEncodedTimestampUs!==null){
      if(timestampUs<=lastEncodedTimestampUs||cadenceUs<=lastEncodeCadenceUs)fixtureCadence.stale++;
      else if(burstGap)fixtureCadence.burst++;
      else if(cadenceUs+earlyUs<nextEncodeTimestampUs)fixtureCadence.early++;
    }
    if (lastEncodedTimestampUs !== null && (timestampUs <= lastEncodedTimestampUs`);
    replaceOnce('    const inputFrame = frame ?? new VideoFrame(videoElement, { timestamp: timestampUs });',
      '    const inputFrame = frame ?? new VideoFrame(videoElement, { timestamp: timestampUs });\n    if(ownsFrame)fixtureCadence.framesCreated++;');
    replaceOnce('      encoder.encode(inputFrame, { keyFrame });',
      '      encoder.encode(inputFrame, { keyFrame });\n      fixtureCadence.encoded++;\n      if(compensated)fixtureCadence.compensated++;');
    replaceOnce('      if (ownsFrame) inputFrame.close();',
      '      if (ownsFrame) { inputFrame.close(); fixtureCadence.framesClosed++; }');
    replaceOnce('  function handleEncodedChunk(chunk, metadata) {',
      '  function handleEncodedChunk(chunk, metadata) {\n    fixtureCadence.chunks++;');
    replaceOnce('    markVideoChunkEncoded(payloadSize);',
      '    markVideoChunkEncoded(payloadSize);\n    fixtureCadence.sent++;');
  }
  if(audioTrackProbe){
    // A captured MediaStream can change tracks without changing its video
    // element or resource URL. Exercise the real, still-live removed track,
    // with an independent cloned replacement from the local fixture only.
    // Programmatic MediaStream.add/removeTrack do not dispatch the UA event,
    // so dispatch that event explicitly in this disposable extension.
    const entry='  consumePendingSearchRequest();\n}';
    assert.ok(code.endsWith(entry+'\n'));
    const hook=`
      let fixtureOldAudio=null, fixtureNextAudio=null, fixtureAudioStream=null;
      document.addEventListener('browserport-fixture-remove-audio', () => {
        if(!audioScope || audioCaptureMode!=='track' || audioTrack?.readyState!=='live') return;
        fixtureOldAudio=audioTrack;
        fixtureNextAudio=audioTrack.clone();
        fixtureAudioStream=mediaStream;
        fixtureAudioStream.removeTrack(fixtureOldAudio);
        fixtureAudioStream.dispatchEvent(new MediaStreamTrackEvent('removetrack',{track:fixtureOldAudio}));
        console.debug('[BrowserPort fixture] Removed audio still '+fixtureOldAudio.readyState);
      },{once:true});
      document.addEventListener('browserport-fixture-restore-audio', () => {
        if(!fixtureNextAudio || mediaStream!==fixtureAudioStream) return;
        fixtureAudioStream.addTrack(fixtureNextAudio);
        fixtureAudioStream.dispatchEvent(new MediaStreamTrackEvent('addtrack',{track:fixtureNextAudio}));
        fixtureOldAudio.stop();
        console.debug('[BrowserPort fixture] Added cloned audio track');
      },{once:true});
    `;
    code=code.slice(0,-entry.length-1)+hook+entry+'\n';
  }
  if(videoReaderProbe){
    const entry='  consumePendingSearchRequest();\n}';
    assert.ok(code.endsWith(entry+'\n'));
    const hook=`
      document.addEventListener('browserport-fixture-end-video-reader',()=>{
        if(trackReader && processorRunning && videoTrack?.readyState==='live'){
          console.debug('[BrowserPort fixture] Canceling live video reader');
          trackReader.cancel().catch(()=>{});
        }
      },{once:true});
    `;
    code=code.slice(0,-entry.length-1)+hook+entry+'\n';
  }
  if(videoEncoderProbe){
    // Exercise real WebCodecs close + the product error-recovery entry point
    // in the isolated fixture. This is injected, not a driver fault.
    const entry='    encoder = instance;\n\n    let config;';
    assert.ok(code.includes(entry));
    code=code.replace(entry,`    encoder = instance;
    document.addEventListener('browserport-fixture-close-video-encoder',()=>{
      if(!current() || instance.state!=='configured')return;
      console.debug('[BrowserPort fixture] Closing configured video encoder');
      instance.close();
      recoverFailedVideoEncoder(instance,video,track,capture,media,configured);
    },{once:true});

    let config;`);
  }
  if(readerProbe){
    // Mutate only the copied fixture extension, never the real package.
    // Cancel a real reader while retaining its live source track.
    const entry='  consumePendingSearchRequest();\n}';
    assert.ok(code.endsWith(entry+'\n'));
    const hold=readerStall ? `
      let fixtureHeldReader = null;
      let fixtureReleaseAudio = null;
      document.addEventListener('browserport-fixture-end-reader', () => {
        if(audioCaptureMode==='track' && audioTrack?.readyState==='live' && audioTrackReader){
          fixtureHeldReader = audioTrackReader;
        }
      }, {once:true});
      document.addEventListener('browserport-fixture-release-reader', () => {
        fixtureReleaseAudio?.();
      }, {once:true});
    ` : `
      document.addEventListener('browserport-fixture-end-reader', () => {
        if(audioCaptureMode==='track' && audioTrack?.readyState==='live' && audioTrackReader){
          console.debug('[BrowserPort fixture] Canceling live PCM reader');
          void audioTrackReader.cancel();
        }
      }, {once:true});
    `;
    code=code.slice(0,-entry.length-1)+hold+entry+'\n';
    if(readerStall){
      replaceOnce('const result = await reader.read();', `
        const result = await reader.read();
        if(reader === fixtureHeldReader){
          console.debug('[BrowserPort fixture] Real PCM read held');
          await new Promise(resolve => fixtureReleaseAudio = resolve);
        }
      `);
    }
  }
  if(clockMetadataProbe)code=stageClockFaultTrace(code);
  if(startupPcmProbe)code=stageStartupPcmProbe(code);
  await writeFile(path,code);
  return staged;
}

test('startup waveform receipt distinguishes continuous PCM from an invalid clock and isolates paths',()=>{
  function noise(seed){
    return Float32Array.from({length:8192},()=>{
      seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
      return (seed>>>0)/0xffffffff*0.5-0.25;
    });
  }
  const reference=noise(17),other=noise(29),receipts=[];
  const probe=createStartupPcmProbe(row=>receipts.push(row));
  const track=[{},{}],web=[{},{}];
  function read(mode,id,i,clock,wall,scoped,ref=reference){
    probe.observe(mode,id,ref.slice(i*512,(i+1)*512),48000,i*512/48000,clock,wall,scoped,0);
  }
  for(let i=0;i<4;i++)read('track',track,i,Math.floor(i/2)*21333,10+i,true);
  // A different identity cannot be spliced into the same path receipt.
  read('track',[{},{}],4,42666,14,true,other);
  for(let i=0;i<8;i++)read('webaudio',web,i,Math.round(i*512*1e6/48000),20+i*11,i>=2);
  for(let i=0;i<8;i++)read('webaudio',web,i,Math.round(i*512*1e6/48000),1020+i*11,true);
  read('track',track,5,53333,1200,true);
  read('webaudio',web,5,53333,1210,true);
  assert.equal(receipts.length,3);
  const [start,fallback,settled]=receipts.map(row=>analyzeStartupWindow(reference,other,row));
  assert.equal(start.matchedFrames,4);
  assert.equal(start.intervals[0].pcmGapMs,0);
  assert.ok(start.intervals[0].clockGapMs<-10);
  assert.equal(fallback.mode,'webaudio');
  assert.equal(fallback.matchedFrames,8);
  assert.ok(fallback.intervals.every(row=>row.pcmGapMs===0&&Math.abs(row.clockGapMs)<=0.001));
  assert.equal(settled.scopedFrames,8);
  assert.equal(analyzeStartupWindow(other,reference,receipts[0]).matchedFrames,0);
  const resampled=[];
  const fallbackProbe=createStartupPcmProbe(row=>resampled.push(row));
  const id=[{},{}];
  for(let i=0;i<8;i++)fallbackProbe.observe('webaudio',id,reference.slice(i*512,(i+1)*512),44100,
    i*512/44100,Math.round(i*512*1e6/44100),i*12,true,null);
  const result=analyzeStartupWindow({44100:reference},{44100:other},resampled[0]);
  assert.equal(result.matchedFrames,8);
  assert.ok(result.intervals.every(row=>row.pcmGapMs===0&&Math.abs(row.clockGapMs)<=0.001));
  assert.equal(analyzeStartupWindow(reference,other,resampled[0]).matchedFrames,0);
});

// Exercise the actual staging hook even without a locally available Chrome.
test('fixture-only capture variant preserves product source and clock guard', {
  skip: !clockProbe && !readerProbe && !audioTrackProbe && !videoReaderProbe && !videoEncoderProbe && !callbackCadenceProbe && !independentWaveformProbe && !clockMetadataProbe,
}, async t => {
  const dir=await mkdtemp(join(tmpdir(),'browserport-probe-stage-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=await readFile(join(extensionDir,'content.js'),'utf8');
  const staged=await stageProbeExtension(dir);
  const code=await readFile(join(staged,'content.js'),'utf8');
  assert.equal(await readFile(join(extensionDir,'content.js'),'utf8'),source);
  assert.equal(code.includes('maxBufferSize: 32'), audioProbePath==='track-buffer32');
  assert.equal(code.includes('fixtureObservePcm'),fingerprintProbe||independentWaveformProbe);
  assert.ok(!source.includes('fixtureObservePcm'));
  assert.equal(code.includes("new AudioWorkletNode(ctx,'fixture-pcm'"),audioProbePath==='worklet');
  assert.ok(code.includes('Math.abs(residualUs) > 2000'));
  assert.ok(code.includes('Math.abs(observedUs - predicted) > 200000'));
  assert.ok(!source.includes('fixtureLogPcmPair'));
  assert.equal(code.includes("fixtureLogPcmPair('product-pair-rejected',held)"),fingerprintProbe||independentWaveformProbe);
  assert.ok(!source.includes('fixtureRejectedPairFrames'));
  assert.doesNotThrow(()=>new Function(code));
  assert.ok(!source.includes('createPostRetirementProbe'));
  if(independentWaveformProbe)assert.ok(code.includes('function createPostRetirementProbe'));
  assert.equal(code.includes('fixtureNextAudio=audioTrack.clone()'),audioTrackProbe);
  assert.ok(!source.includes('browserport-fixture-remove-audio'));
  assert.equal(code.includes('fixture: use real video callback'),callbackCadenceProbe);
  assert.equal(code.includes('Video callback counters'),callbackCadenceProbe);
  assert.ok(!source.includes('Video callback counters'));
  assert.ok(!source.includes('fixture: use real video callback'));
  assert.equal(code.includes('fixtureCadence.sent++'),callbackCadenceProbe);
  assert.equal(code.includes('browserport-fixture-end-reader'),readerProbe);
  assert.ok(!source.includes('browserport-fixture-end-reader'));
  assert.equal(code.includes('browserport-fixture-end-video-reader'),videoReaderProbe);
  assert.equal(code.includes('browserport-fixture-close-video-encoder'),videoEncoderProbe);
  assert.ok(!source.includes('browserport-fixture-end-video-reader'));
  assert.ok(source.includes('audioScope.initialTrackDiscards'));
  assert.equal(code.includes('fixtureObserveRead'),independentWaveformProbe);
  assert.ok(!source.includes('fixtureObserveRead'));
  assert.equal(code.includes('fixtureClockFaultTrace.observe'),clockMetadataProbe);
  assert.ok(!source.includes('fixtureClockFaultTrace'));
  assert.equal(code.includes('fixtureStartupPcm.observe'),startupPcmProbe);
  assert.ok(!source.includes('fixtureStartupPcm'));
  execFileSync(process.execPath,['--check',join(staged,'content.js')]);
});

// Replay only reported real-picture times, never manufacture new frames.
// This counterfactual does not change the installed extension or its limits.
// "compensated" retains the phase guard and one display-tick minimum,
// and permits a single shorter interval only after an overlong accepted gap.
function replayCallbackCadence(observations,target,mode){
  const interval=1e6/target,early=Math.min(interval/4,16667)+1;
  let last=null,due=null,lastGap=null,previousPts=null;
  const sent=[];
  for(const [wall,expected,presented,pts] of observations){
    const clock=mode==='expected'?expected:mode==='presentation'?presented:wall;
    if(!Number.isFinite(clock))continue;
    if(last!==null){
      const gap=clock-last;
      const compensates=mode==='compensated'&&lastGap>interval+early&&gap>=16666;
      if(pts<=previousPts||gap<=0||(!compensates&&gap<interval/2-1)||clock+early<due)continue;
      lastGap=gap;
    }
    due=(due===null||clock-due>=interval?clock:due)+interval;
    last=clock;previousPts=pts;sent.push([wall,pts]);
  }
  const minGapUs=sent.length>1?Math.min(...sent.slice(1).map((v,i)=>v[0]-sent[i][0])):null;
  const span=sent.length>1?(sent.at(-1)[0]-sent[0][0])/1e6:0;
  let at=0,maxPerSecond=0;
  for(let end=0;end<sent.length;end++){
    while(sent[end][0]-sent[at][0]>=1e6)at++;
    maxPerSecond=Math.max(maxPerSecond,end-at+1);
  }
  return {frames:sent.length,wallFps:span>0?(sent.length-1)/span:null,minGapUs,maxPerSecond};
}

test('callback diagnostic replays a delayed actual picture without inventing or bursting frames',()=>{
  const observations=[];
  // Three real 0.5x pictures: two callbacks arrive 100ms then 33ms apart;
  // the source still supplies each distinct 30fps media picture.
  for(let n=0;n<150;n++){
    const nominal=Math.round(n*1e6/15);
    const wall=nominal+(n%3===1?34000:0);
    observations.push([wall,nominal,nominal,Math.round(n*1e6/30)]);
  }
  const baseline=replayCallbackCadence(observations,15,'wall');
  const expected=replayCallbackCadence(observations,15,'expected');
  const compensated=replayCallbackCadence(observations,15,'compensated');
  assert.ok(baseline.frames<150);
  assert.equal(expected.frames,150);
  assert.equal(compensated.frames,150);
  assert.ok(compensated.minGapUs>=16666&&compensated.maxPerSecond<=16);
  // A duplicate or 1us callback after a long suspension remains ineligible.
  const burst=replayCallbackCadence([[0,0,0,0],[1e6,1e6,1e6,33333],[1000001,1000001,1000001,66667],[1000002,1000002,1000002,66667]],15,'compensated');
  assert.equal(burst.frames,2);
});

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(read, label, ms = 12_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await wait(50);
  }
  throw new Error('Timed out: ' + label);
}

// No external HTTP traffic, credentials, or directory exposure. Only two
// generated files and their fixed HTML pages, with single-byte ranges for seek.
function responseFor(request, response, media) {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  if(audioProbePath==='worklet'&&path===workletRoute&&request.method==='GET'){
    response.writeHead(200,{'Content-Type':'application/javascript','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'});
    response.end(workletSource);return;
  }
  const match = /^\/([AB])(\.mp4)?$/.exec(path);
  if (!match || !['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(404).end(); return;
  }
  const [, deck, movie] = match;
  if (!movie) {
    const text = '<!doctype html><meta charset=utf-8><title>Synthetic ' + deck +
      '</title><button id="start" onclick="document.querySelector(\'video\').play()">Play fixture</button>' +
      (request.canonicalWatch ? '<div id="movie_player">' : '') +
      '<video id="fixture" controls playsinline loop width=320 height=180 src="/' + deck + '.mp4"></video>' +
      (request.canonicalWatch ? '</div>' : '');
    response.writeHead(200, {'Content-Type':'text/html','Cache-Control':'no-store'});
    response.end(request.method === 'HEAD' ? undefined : text);
    return;
  }
  const body = media[deck];
  const range = request.headers.range;
  let start = 0, end = body.length - 1;
  if (range) {
    const parsed = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (parsed) {
      start = Number(parsed[1]);
      if (parsed[2]) end = Math.min(end, Number(parsed[2]));
    }
    if (!parsed || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start < 0) {
      response.writeHead(416, {'Content-Range':'bytes */' + body.length}).end(); return;
    }
  }
  const headers = {'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':end-start+1};
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
  response.writeHead(range ? 206 : 200, headers);
  response.end(request.method === 'HEAD' ? undefined : body.subarray(start,end+1));
}

// The canonical watch origin is synthetic: request interception serves only
// the generated fixture, never sends a request to YouTube, and the Chrome
// resolver is separately blocked for this origin in the dedicated profile.
const fixtureYoutubeOrigin='https://www.youtube.com';
const fixtureVideoIds=['Abc123DEF_-','XYZ012abc_-','New456DEF_3'];
async function interceptCanonicalFixture(page,media){
  const errors=[];
  await page.setRequestInterception(true);
  page.on('request',request=>{
    const url=new URL(request.url());
    const isPage=url.pathname==='/watch'&&fixtureVideoIds.includes(url.searchParams.get('v'));
    if(url.origin!==fixtureYoutubeOrigin||(!isPage&&url.pathname!=='/A.mp4')){
      void request.abort().catch(error=>errors.push(String(error)));
      return;
    }
    // Preserve the same range handling as the normal loopback fixture.
    let status=200,headers={};
    const response={
      writeHead(code,fields={}){status=code;headers=Object.fromEntries(Object.entries(fields).map(([key,value])=>[key,String(value)]));return this;},
      end(body){void request.respond({status,headers,body}).catch(error=>errors.push(String(error)));},
    };
    responseFor({url:isPage?'/A':'/A.mp4',method:request.method(),headers:request.headers(),canonicalWatch:isPage},response,media);
  });
  return errors;
}

async function startAgent(t) {
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(r => reserve.close(r));
  const child = spawn(resolve(binary), [], {
    env: {...process.env, BROWSER_PORT_AGENT_BIND:'127.0.0.1:' + port,
      BROWSER_PORT_HEADLESS:'1', BROWSER_PORT_NDI_AVAILABLE:'false',
      ...(hdCadenceProbe?{BROWSER_PORT_VIDEO_WATCH_DIAGNOSTICS:'1'}:{})},
    stdio:['ignore','pipe','pipe'],
  });
  let log = '';
  const record = b => { log = (log + b.toString()).slice(-6000); };
  child.stdout.on('data', record); child.stderr.on('data', record);
  const exited = once(child, 'exit');
  t.after(async () => {
    if(hdCadenceProbe){
      const ends=log.match(/^BrowserPort video-watch ended player=[1-4] reason=[a-z-]+$/gm)||[];
      t.diagnostic('Agent video Watch end reasons before Agent shutdown: '+JSON.stringify(ends.slice(-16)));
    }
    if (child.exitCode === null) child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await exited; } finally { clearTimeout(force); }
  });
  const address = 'ws://127.0.0.1:' + port;
  await until(() => {
    if (child.exitCode !== null) throw new Error('Agent exited: ' + child.exitCode);
    return log.includes('BrowserPort listening on ' + address);
  }, 'Agent loopback start');
  return address;
}

function nativeSocket(address,recordArrival=false) {
  const ws = new WebSocket(address);
  ws.binaryType = 'arraybuffer';
  let closed = false, queueDrops=0, endNotice=null;
  const queue = [];
  const arrivals=recordArrival?new WeakMap():null;
  ws.onmessage = e => {
    if(arrivals&&e.data instanceof ArrayBuffer)arrivals.set(e.data,performance.now());
    if(independenceTrace&&address.endsWith('/audio-watch-v1')&&typeof e.data==='string'){
      try{
        const row=JSON.parse(e.data);
        if(row.type==='audio-ended-v1')endNotice={playerId:row.playerId??null,generation:row.generation??null,reason:row.reason??null,sourceDetail:row.sourceDetail==='sample-clock-discontinuity'?row.sourceDetail:null};
      }catch{}
    }
    queue.push(e.data);
    if (queue.length>512){queue.shift();queueDrops++;}
  };
  ws.onclose = () => { closed=true; };
  ws.onerror = () => { closed=true; };
  return { ws, closed:()=>closed, dropped:()=>queueDrops, endNotice:()=>endNotice,
    next: () => until(() => queue.length ? { data:queue.shift() } : closed ? {closed:true}:null, 'watch message'),
    drain() { return queue.splice(0); },
    arrival: raw=>arrivals?.get(raw),
  };
}
async function sourceList(address, kind) {
  const socket = nativeSocket(address + '/' + kind + '-watch-v1');
  try {
    const reply = await socket.next();
    assert.ok(reply.data, kind + ' listing unavailable');
    const list = JSON.parse(reply.data);
    assert.equal(list.type, kind + '-sources-v1');
    return list;
  } finally { socket.ws.close(); }
}
async function watch(address, kind, player, {allowRebind=false,pair=false,long=false,continuous=0,recordArrival=false}={}) {
  const socket = nativeSocket(address + '/' + kind + '-watch-v1',recordArrival);
  let keep=false;
  try {
    const reply = await socket.next();
    const list = JSON.parse(reply.data);
    const source = list.sources.find(x=>x.playerId===player);
    if(!source && allowRebind) return null;
    assert.ok(source, kind + ' source missing for ' + player);
    assert.ok([pair,long,Boolean(continuous)].filter(Boolean).length<=1,'only one explicit capture duration');
    const seconds=continuous|| (long?63:pair?31:undefined);
    if(seconds!==undefined){
      assert.equal(kind,'audio');
      if(continuous){
        assert.ok(Number.isInteger(seconds)&&seconds>=60&&seconds<=383);
        assert.ok(list.continuousCaptureV1?.minSeconds<=seconds&&list.continuousCaptureV1?.maxSeconds>=seconds);
      }else assert.equal(long?list.longCaptureV1:list.pairedCaptureV1,true,'Agent must explicitly support the requested capture');
      assert.ok(source.mediaIdentity,'extended capture requires correlated media');
    }
    const endReason=independenceTrace&&kind==='audio'&&list.endReasonV1===true;
    socket.ws.send(JSON.stringify({type:continuous?'audio-bind-continuous-v1':kind+'-bind-v1',playerId:player,generation:source.generation,
      ...(continuous?{mediaIdentity:source.mediaIdentity}:{}),...(seconds!==undefined?{captureSeconds:seconds}:{}),
      ...(endReason?{endReasonV1:true}:{})}));
    const bound = JSON.parse((await socket.next()).data);
    if(allowRebind && bound.type===kind+'-ended-v1' && bound.reason==='selection no longer available') return null;
    assert.equal(bound.type, continuous?'audio-bound-continuous-v1':kind+'-bound-v1');
    if(continuous)assert.equal(bound.mediaIdentity,source.mediaIdentity);
    assert.equal(bound.generation,source.generation);
    assert.equal(bound.captureSeconds,seconds,'Agent must confirm the requested bounded watch');
    if(endReason)assert.equal(bound.endReasonV1,true,'Agent must confirm the requested end reason diagnostic');
    keep=true;
    return {...socket, source, instance:list.instance};
  } finally {
    if(!keep) socket.ws.close();
  }
}
async function controls(address) {
  const socket = nativeSocket(address + '/video-control-v1');
  const list = JSON.parse((await socket.next()).data);
  assert.equal(list.type,'video-controls-v1');
  return {...socket,list};
}

function pcmEvidence(raw, player) {
  if (!(raw instanceof ArrayBuffer)) return null;
  const b = Buffer.from(raw);
  assert.equal(b[0],2); assert.equal(b[1],1); assert.equal(b.readUInt32LE(4),player);
  assert.equal(b.readUInt32LE(16),b.length-20);
  const rate=b.readUInt32LE(20),channels=b.readUInt16LE(24),n=b.readUInt16LE(26);
  assert.ok(rate>0 && channels>0 && n>0);
  assert.equal(b.length,28+n*channels*4);
  let energy=0,crossings=0,old=0;
  for(let i=0;i<n;i++){
    const value=b.readFloatLE(28+i*channels*4);
    assert.ok(Number.isFinite(value)); energy+=value*value;
    if(i && ((old<0&&value>=0)||(old>=0&&value<0))) crossings++;
    old=value;
  }
  const rms=Math.sqrt(energy/n);
  return rms>0.003 && n>=128 ? {rms,hz:crossings*rate/(2*n)} : null;
}
// The diagnostic requires actual samples from the correct independent
// fixture, not merely a non-silent packet or matching source identity.
function fixturePacketMatches(raw,player,reference){
  if(!pcmEvidence(raw,player))return false;
  const packet=Buffer.from(raw), rate=packet.readUInt32LE(20),
    channels=packet.readUInt16LE(24), frames=packet.readUInt16LE(26);
  if(![44100,48000].includes(rate)||channels!==1||frames<512||frames>8192)return false;
  const decoded=reference instanceof Float32Array?(rate===48000?reference:null):reference?.[rate];
  if(!(decoded instanceof Float32Array))return false;
  const bytes=Buffer.alloc(Math.ceil(frames/4)*2);
  for(let i=0;i<frames;i+=4)
    bytes.writeInt16LE(Math.round(Math.max(-1,Math.min(0.999969,packet.readFloatLE(28+i*4)))*32768),i/2);
  const timestamp=Number(packet.readBigUInt64LE(8));
  return !!locateFixtureFrame(decoded,{rate,frames,timestamp,
    position:timestamp/1e6,samples:bytes.toString('base64')},rate);
}
test('handoff waveform packet evidence rejects a different deck and a silent packet',()=>{
  const makeReference=seed=>Float32Array.from({length:64000},()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return (seed/4294967296-0.5)*0.3;
  });
  const refs=[makeReference(440),makeReference(880)];
  const frames=1024;
  const makePacket=(reference,player,rate=48000)=>{
    const start=Math.floor(rate/8)*4;
    const raw=new ArrayBuffer(28+frames*4), b=Buffer.from(raw);
    b[0]=2;b[1]=1;b.writeUInt32LE(player,4);b.writeBigUInt64LE(500000n,8);
    b.writeUInt32LE(b.length-20,16);b.writeUInt32LE(rate,20);
    b.writeUInt16LE(1,24);b.writeUInt16LE(frames,26);
    for(let i=0;i<frames;i++)b.writeFloatLE(reference[start+i],28+i*4);
    return raw;
  };
  for(const [i,reference] of refs.entries()){
    const packet=makePacket(reference,i+1);
    assert.ok(fixturePacketMatches(packet,i+1,reference));
    assert.equal(fixturePacketMatches(packet,i+1,refs[1-i]),false);
  }
  assert.equal(fixturePacketMatches(makePacket(new Float32Array(64000),1),1,refs[0]),false);
  for(const [i,reference] of refs.entries()){
    const packet=makePacket(reference,i+1,44100);
    assert.ok(fixturePacketMatches(packet,i+1,{44100:reference}));
    assert.equal(fixturePacketMatches(packet,i+1,{44100:refs[1-i]}),false);
    assert.equal(fixturePacketMatches(packet,i+1,{48000:reference}),false);
  }
});
test('44.1 kHz fixed-reference receipt never reanchors after a repeated buffer',()=>{
  let seed=11;
  const reference=Float32Array.from({length:64000},()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return (seed/4294967296-0.5)*0.3;
  });
  const meter=fixedWaveformMeter(reference,44100);
  const start=22048,frames=2048;
  const packet=(i,source=i)=>({rate:44100,position:(start+i*frames)/44100,
    samples:reference.slice(start+source*frames,start+(source+1)*frames)});
  meter.accept(packet(0));meter.accept(packet(1));
  assert.equal(meter.stats().verified,true);
  meter.accept(packet(2,1));
  meter.accept(packet(3));
  assert.equal(meter.stats().verified,false);
  assert.equal(meter.stats().failed,1);
  assert.equal(meter.stats().faults.recoveredRuns,1);
});
test('post-retirement observation retains the original anchor only for the immediate same reader frame',()=>{
  const identity=[{}, {}, 'a', 'capture-1',0], mono=new Float32Array(1024);
  const frame=(timestamp,wall,parts=identity,discards=0)=>({
    timestamp,wall,identity:parts,discards,valid:true,rate:48000,mono
  });
  const anchor=frame(0,0), fault=frame(27300,27.3), recovery=frame(42667,42.667);
  const probe=createPostRetirementProbe();
  assert.equal(probe.arm(fault,anchor,1024),true);
  const pair=probe.observe(recovery);
  assert.equal(pair.before,fault);assert.equal(pair.after,recovery);
  assert.equal(pair.anchor,anchor);assert.equal(pair.inputFrames,2048);
  assert.equal(pair.discardDelta,0);assert.equal(pair.wallDeltaMs,15.367);
  assert.equal(probe.observe(recovery),null);
  for(const changed of [
    frame(42667,42.667,[{},...identity.slice(1)]),
    frame(42667,42.667,[...identity.slice(0,3),'capture-2',0]),
    frame(42667,42.667,[...identity.slice(0,4),1]),
    frame(42667,200),frame(42667,42.667,identity,null),
    {...recovery,valid:false}
  ]){
    const guarded=createPostRetirementProbe();
    assert.ok(guarded.arm(fault,anchor,1024));
    assert.equal(guarded.observe(changed),null);
    assert.equal(guarded.observe(recovery),null);
  }
  const discarded=createPostRetirementProbe();
  assert.ok(discarded.arm(fault,anchor,1024));
  assert.equal(discarded.observe(frame(42667,42.667,identity,1)).discardDelta,1);
});
test('rejected held PCM pair keeps the committed anchor and rejects stale or different input',()=>{
  const scope={},clock={rate:48000,inputFrames:3072},reader={},processor={},track={},video={};
  const before={mono:new Float32Array(1024),timestamp:69131,rate:48000,track,video,capture:'A',media:'a'};
  const after={...before,mono:new Float32Array(1024),timestamp:87931};
  const pending={scope,c:clock,reader,processor,samples:before.mono,timestamp:before.timestamp,rate:48000};
  const check=(p=pending,b=before,a=after,s=scope,c=clock,r=reader,pr=processor)=>
    fixtureRejectedPairFrames(p,b,a,s,c,r,pr);
  assert.equal(check(),1024);
  assert.equal(clock.inputFrames+check(),4096,'include the held frame only once in cumulative analysis');
  assert.equal(clock.inputFrames,3072,'never advance the product clock');
  for(const a of [{...after,track:{}},{...after,capture:'B'},{...after,media:'b'},
    {...after,video:{}},{...after,rate:44100},{...after,timestamp:NaN}]){
    assert.equal(check(pending,before,a),0);
  }
  assert.equal(check({...pending,samples:after.mono}),0);
  assert.equal(check({...pending,timestamp:before.timestamp-1}),0);
  assert.equal(check(pending,before,after,{}),0);
  assert.equal(check(pending,before,after,scope,{...clock}),0);
  assert.equal(check(pending,before,after,scope,clock,{}),0);
  assert.equal(check(pending,before,after,scope,clock,reader,{}),0);
});
test('partial pair return can be diagnosed against the original sample anchor without admitting it',()=>{
  let seed=421;
  const reference=Float32Array.from({length:64000},()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return (seed/4294967296-0.5)*0.3;
  });
  const frame=(index,timestamp)=>{
    const frames=1024,samples=Buffer.alloc(frames/2);
    for(let i=0;i<frames;i+=4)samples.writeInt16LE(Math.round(reference[index+i]*32768),i/2);
    return {rate:48000,frames,timestamp,position:index/48000,samples:samples.toString('base64')};
  };
  // Real metadata shape: held +5.101ms, incomplete return to +2.568ms.
  const anchor=frame(24000,500000), before=frame(27072,569101);
  const actual=analyzeFixturePair(reference,{before,after:frame(28096,587901),anchor,inputFrames:4096});
  assert.equal(actual.pcmGapMs,0);
  assert.equal(actual.cumulative.category,'pcm-contiguous-clock-gap');
  assert.equal(actual.cumulative.pcmGapMs,0);
  assert.ok(Math.abs(actual.cumulative.clockGapMs-2.568)<0.002);
  const lost=analyzeFixturePair(reference,{before,after:frame(28224,587901),anchor,inputFrames:4096});
  assert.ok(lost.cumulative.pcmGapMs>2.6);
  assert.equal(lost.cumulative.category,'pcm-clock-gap-agree');
});
test('post-retirement waveform can distinguish fixed-anchor return from a whole-buffer loss',()=>{
  let seed=883;
  const reference=Float32Array.from({length:64000},()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return (seed/4294967296-0.5)*0.3;
  });
  const frame=(index,timestamp)=>{
    const frames=1024, samples=Buffer.alloc(frames/2);
    for(let i=0;i<frames;i+=4)samples.writeInt16LE(Math.round(reference[index+i]*32768),i/2);
    return {rate:48000,frames,timestamp,position:index/48000,samples:samples.toString('base64')};
  };
  const anchor=frame(24000,500000),fault=frame(25024,527300);
  const next=frame(26048,542667);
  const returned=analyzeFixturePair(reference,{before:fault,after:next,anchor,inputFrames:2048});
  assert.equal(returned.category,'pcm-contiguous-clock-gap');
  assert.equal(returned.pcmGapMs,0);assert.equal(returned.cumulative.category,'contiguous');
  assert.equal(returned.cumulative.pcmGapMs,0);
  const lost=analyzeFixturePair(reference,{before:fault,after:frame(27072,564000),anchor,inputFrames:2048});
  assert.notEqual(lost.category,'contiguous');
  assert.ok(lost.cumulative.pcmGapMs>20);
});
// Diagnostic only. Measure sample-clock runs inside one bound generation,
// not the cadence of JS callbacks or network arrivals. A discontinuity
// starts a new run and is never counted toward the old one.
function pcmContinuity(player) {
  let run=0,longest=0,packets=0,gaps=0,maxGapUs=0,format,expected;
  return {
    accept(raw){
      if (!(raw instanceof ArrayBuffer)) return;
      const b=Buffer.from(raw);
      assert.ok(b.length>=28 && b[0]===2 && b[1]===1);
      assert.equal(b.readUInt32LE(4),player);
      assert.equal(b.readUInt32LE(16),b.length-20);
      const time=Number(b.readBigUInt64LE(8));
      const rate=b.readUInt32LE(20),ch=b.readUInt16LE(24),n=b.readUInt16LE(26);
      assert.ok(Number.isSafeInteger(time) && rate>0 && ch>0 && n>0);
      assert.equal(b.length,28+n*ch*4);
      const signature=rate+':'+ch;
      if(expected!==undefined){
        const delta=Math.abs(time-expected);
        maxGapUs=Math.max(maxGapUs,delta);
        if(delta>2000 || format!==signature){gaps++;run=0;}
      }
      const us=n*1_000_000/rate;
      expected=time+us;format=signature;run+=us;packets++;
      longest=Math.max(longest,run);
    },
    stats:()=>({packets,gaps,maxGapUs:Math.round(maxGapUs),longestSec:+(longest/1e6).toFixed(3)}),
  };
}

async function measureFixedAudio(t,address,label,changeFocus,references,rateReferences){
  const taps=[];
  try {
    for(const player of [1,2]){
      const tap=await until(()=>watch(address,'audio',player,waveformWatchOptions(audioProbeSeconds)),
        label+' initial PCM bind for deck '+player);
      taps.push(tap);
    }
  } catch(err) {
    taps.forEach(tap=>tap.ws.close());
    throw err;
  }
  const meters=[pcmContinuity(1),pcmContinuity(2)];
  const waveformMeters=waveformClockProbe?references.map(ref=>fixedWaveformMeter(ref)):null;
  const startupMeters=startupPcmProbe?[null,null]:null;
  const startupRates=[null,null];
  const toneSeen=[false,false];
  const drain=()=>taps.forEach((tap,i)=>tap.drain().forEach(raw=>{
    meters[i].accept(raw);
    if((waveformMeters||startupMeters)&&raw instanceof ArrayBuffer){
      const b=Buffer.from(raw),rate=b.readUInt32LE(20),channels=b.readUInt16LE(24),n=b.readUInt16LE(26);
      const samples=channels===1?Float32Array.from({length:n},(_,k)=>b.readFloatLE(28+4*k)):null;
      const frame={samples,rate,position:Number(b.readBigUInt64LE(8))/1e6};
      if(waveformMeters)waveformMeters[i].accept(frame);
      if(startupMeters){
        if(startupRates[i]===null){
          startupRates[i]=rate;
          if(rateReferences[i]?.[rate])startupMeters[i]=fixedWaveformMeter(rateReferences[i][rate],rate);
        }
        startupMeters[i]?.accept(frame);
      }
    }
    if(!toneSeen[i]){
      const pcm=pcmEvidence(raw,i+1);
      toneSeen[i]=!!pcm && (fingerprintProbe || waveformClockProbe || (i===0 ? pcm.hz>200&&pcm.hz<650 : pcm.hz>650&&pcm.hz<1150));
    }
  }));
  const started=performance.now();
  let nextFocus=0;
  const focusSchedule=waveformFocusSchedule(audioProbeSeconds,longWaveformFocus);
  const focusEvidence=[];
  try {
    while(performance.now()-started<audioProbeSeconds*1000){
      drain();
      if(changeFocus && nextFocus<focusSchedule.length && performance.now()-started>focusSchedule[nextFocus]){
        const observed=await changeFocus(nextFocus++);
        if(longWaveformFocus)focusEvidence.push({elapsedMs:Math.round(performance.now()-started),...observed});
      }
      await wait(70);
    }
    drain();
    const list=await sourceList(address,'audio');
    const result=taps.map((tap,i)=>({
      player:i+1,...meters[i].stats(),closed:tap.closed(),queueDrops:tap.dropped(),
      sameGeneration:list.instance===tap.instance&&list.sources.some(x=>x.playerId===i+1
        &&x.generation===tap.source.generation&&x.mediaIdentity===tap.source.mediaIdentity),
    }));
    if(waveformMeters){
      const waveform=waveformMeters.map(m=>m.stats());
      t.diagnostic(label+' fixed-reference waveform '+JSON.stringify(waveform));
      if(longWaveformFocus)t.diagnostic(label+' actual visibility evidence: '+JSON.stringify(focusEvidence));
      const focusVerified=!longWaveformFocus||focusEvidence.length===focusSchedule.length;
      t.diagnostic(label+' clock + waveform readiness: '+(focusVerified
        &&waveformReceiptReady(result,waveform,audioProbeSeconds,focusEvidence)));
    }else{
      assert.ok(toneSeen.every(Boolean),label+' must contain the expected non-silent PCM on both decks');
    }
    if(startupMeters){
      const evidence=startupMeters.map((m,i)=>({rate:startupRates[i],...m?.stats()}));
      t.diagnostic(label+' same-rate fixed-reference waveform (diagnostic only): '+JSON.stringify(evidence));
      t.diagnostic(label+' same-rate waveform ready: '+waveformReceiptReady(result,evidence,audioProbeSeconds,focusEvidence));
    }
    t.diagnostic(label+' '+audioProbeSeconds+'s, fixed generations: '+JSON.stringify(result));
    if([35,67,184,387].includes(audioProbeSeconds)){
      const requested=audioProbeSeconds===387?383:audioProbeSeconds===184?180:audioProbeSeconds===67?63:31;
      const ready=result.every(row=>row.sameGeneration&&!row.closed&&row.longestSec>=requested&&row.gaps===0&&row.queueDrops===0);
      t.diagnostic(label+' '+requested+'s '+(requested===31?'pair-ready':'continuous-ready')+' A/B'+(waveformClockProbe?' (clock only)':'')+': '+ready);
    }
    if(changeFocus) assert.equal(nextFocus,4);
  } finally { taps.forEach(tap=>tap.ws.close()); }
}

function videoEvidence(raw, player) {
  if (!(raw instanceof ArrayBuffer)) return false;
  const b=Buffer.from(raw);
  assert.equal(b[0],1); assert.equal(b[1],1); assert.equal(b.readUInt32LE(4),player);
  assert.equal(b.readUInt32LE(16),b.length-20);
  return b.length>20 && (b[2]&1)!==0;
}

function probeHdStream(path,size,expectedFrames){
  const probe=spawnSync('ffprobe',['-v','error','-f','h264','-count_frames','-show_entries',
    'stream=codec_name,width,height,nb_read_frames','-of','json',path],{timeout:60000,encoding:'utf8'});
  assert.equal(probe.error,undefined);
  assert.equal(probe.status,0,probe.stderr);
  assert.equal(probe.stderr,'','no H.264 decoder errors');
  const parsed=JSON.parse(probe.stdout);
  assert.equal(parsed.streams.length,1);
  const stream=parsed.streams[0];
  assert.equal(stream.codec_name,'h264');
  assert.deepEqual([stream.width,stream.height],size);
  assert.equal(Number(stream.nb_read_frames),expectedFrames,'all captured access units decode');
  return stream;
}

function makeHdContinuity(){
  return {packets:0,lastPts:null,lastTransition:false,maxPtsGapMs:0,transitionMaxPtsGapMs:0,transitionPackets:0};
}
function recordHdPts(state,pts,transition){
  assert.ok(Number.isSafeInteger(pts)&&pts>=0,'valid encoded PTS');
  if(state.lastPts!==null){
    const gap=(pts-state.lastPts)/1000;
    assert.ok(gap>0,'monotonic encoded PTS across focus changes');
    state.maxPtsGapMs=Math.max(state.maxPtsGapMs,gap);
    if(transition||state.lastTransition)state.transitionMaxPtsGapMs=Math.max(state.transitionMaxPtsGapMs,gap);
  }
  state.packets++;
  if(transition)state.transitionPackets++;
  state.lastPts=pts;
  state.lastTransition=transition;
}
test('HD continuity includes focus transitions and rejects repeated or reversed PTS',()=>{
  const state=makeHdContinuity();
  for(const [pts,transition] of [[0,false],[16000,false],[50000,true],[66000,true],[116000,false],[132000,false]])
    recordHdPts(state,pts,transition);
  assert.equal(state.packets,6);
  assert.equal(state.transitionPackets,2);
  assert.equal(state.maxPtsGapMs,50);
  assert.equal(state.transitionMaxPtsGapMs,50);
  assert.throws(()=>recordHdPts(state,132000,true),/monotonic/);
  assert.throws(()=>recordHdPts(state,131000,false),/monotonic/);
  assert.throws(()=>recordHdPts(state,NaN,false),/valid encoded PTS/);
  assert.equal(state.packets,6);
});

async function popupFor(browser, extension, page) {
  await page.bringToFront();
  // The official browser extension action, not a popup HTML tab or a
  // hidden permissions override: Chrome grants activeTab on this target.
  await extension.triggerAction(page);
  const target=await browser.waitForTarget(t=>t.url()===`chrome-extension://${extension.id}/popup.html`,{timeout:10000});
  const popup=await target.asPage();
  await popup.waitForSelector('.bp-deck-card__header');
  return popup;
}

async function closePopup(popup) {
  await popup.close();
}
async function configure(popup,address,{relay=true,bitrate=1_000_000,targetFps=15,maxWidth=320,maxHeight=180,keyframeInterval=15}={}) {
  await popup.click('#open-settings');
  await popup.locator('#ws-url').fill(address);
  if((await popup.$eval('#extension-relay',x=>x.checked))!==relay) await popup.click('#extension-relay');
  await popup.locator('#bitrate').fill(String(bitrate));
  await popup.locator('#target-fps').fill(String(targetFps));
  await popup.locator('#max-width').fill(String(maxWidth));
  await popup.locator('#max-height').fill(String(maxHeight));
  await popup.select('#hardware-acceleration','prefer-software');
  await popup.locator('#keyframe-interval').fill(String(keyframeInterval));
  await popup.click('#save-settings');
  await popup.waitForFunction(()=>document.querySelector('#settings-status').classList.contains('is-success') ||
    document.querySelector('#settings-status').textContent.includes('設定を保存しました'));
  await popup.click('#close-settings');
}
async function assign(popup,player) {
  const buttons=await popup.$$('.bp-deck-card__header');
  assert.equal(buttons.length,4);
  await buttons[player-1].click();
  await popup.waitForFunction(i=>document.querySelectorAll('.bp-deck-card')[i].classList.contains('is-active'),{},player-1);
}

// Observe actual page connections through CDP. We do not intercept requests,
// modify permissions, or inspect the extension's service worker. The fixture
// only ever navigates to local generated media.
async function pageRelaySockets(page,address) {
  const cdp=await page.createCDPSession();
  await cdp.send('Network.enable');
  const created=new Set(), open=new Set(), closed=new Set();
  cdp.on('Network.webSocketCreated', ({requestId,url})=>{
    if(new URL(url).href===new URL(address).href) created.add(requestId);
  });
  cdp.on('Network.webSocketHandshakeResponseReceived',({requestId,response})=>{
    if(created.has(requestId)&&response.status===101) open.add(requestId);
  });
  cdp.on('Network.webSocketClosed',({requestId})=>{
    if(created.has(requestId)) {open.delete(requestId);closed.add(requestId);}
  });
  return {created,open,closed};
}

async function dualEvidence(t,address,previous,label,references=null) {
  const wanted=[['video',1],['video',2],['audio',1],['audio',2]];
  await until(async()=>{
    const lists=await Promise.all(['video','audio'].map(kind=>sourceList(address,kind)));
    return wanted.every(([kind,player],i)=>{
      const source=lists[kind==='video'?0:1].sources.find(x=>x.playerId===player);
      return source && (!previous || source.generation!==previous[i].source.generation);
    });
  },label+' four fresh scopes',20000);
  const w=await Promise.all(wanted.map(([kind,player])=>watch(address,kind,player,
    {long:loopPairProbe&&kind==='audio'&&player===1})));
  t.after(()=>w.forEach(s=>s.ws.close()));
  if(previous) {
    await until(()=>previous.every(s=>s.closed()),label+' old watches retire');
    w.forEach((s,i)=>assert.notEqual(s.source.generation,previous[i].source.generation));
  }
  const [av,bv,aw,bw]=w;
  assert.ok(aw.source.mediaIdentity&&bw.source.mediaIdentity);
  assert.equal(aw.instance,av.instance); assert.equal(bw.instance,bv.instance);
  assert.equal(aw.source.mediaIdentity,av.source.mediaIdentity);
  assert.equal(bw.source.mediaIdentity,bv.source.mediaIdentity);
  assert.notEqual(aw.source.mediaIdentity,bw.source.mediaIdentity);
  const samples=await Promise.all([
    until(()=>av.drain().some(raw=>videoEvidence(raw,1)),label+' A keyframe'),
    until(()=>bv.drain().some(raw=>videoEvidence(raw,2)),label+' B keyframe'),
    until(()=>aw.drain().map(raw=>references&&!fixturePacketMatches(raw,1,references[0])?null:pcmEvidence(raw,1)).find(Boolean),label+' A actual PCM'),
    until(()=>bw.drain().map(raw=>references&&!fixturePacketMatches(raw,2,references[1])?null:pcmEvidence(raw,2)).find(Boolean),label+' B actual PCM'),
  ]);
  const [,,toneA,toneB]=samples;
  if(references){
    assert.ok(toneA.rms>0.003&&toneB.rms>0.003,'both independent fixture waveforms located');
    t.diagnostic(label+': two actual video keyframes and independently located A/B PCM');
  }else{
    assert.ok(toneA.hz>200&&toneA.hz<650,`A tone ${toneA.hz}`);
    if(loopPairProbe)assert.ok(toneB.rms>0.003,'B nonperiodic fixture PCM');
    else assert.ok(toneB.hz>650&&toneB.hz<1150,`B tone ${toneB.hz}`);
    t.diagnostic(loopPairProbe ? `${label}: two actual video keyframes, A tone ${Math.round(toneA.hz)} Hz and B nonperiodic PCM` :
      `${label}: two actual video keyframes and distinct PCM tones ${Math.round(toneA.hz)}/${Math.round(toneB.hz)} Hz`);
  }
  return w;
}
async function grantPlayer(browser,extension,page,address,player) {
  const popup=await popupFor(browser,extension,page);
  await popup.waitForSelector('#allow-native-playback',{visible:true});
  await popup.click('#allow-native-playback');
  await popup.waitForFunction(()=>document.querySelector('#playback-result').textContent.trim().length>0,{timeout:10000});
  const result=await popup.$eval('#playback-result',node=>node.textContent);
  assert.ok(result.includes('許可しました'),`native grant for player ${player}: ${result}`);
  await closePopup(popup);
  const c=await until(async()=>{
    const candidate=await controls(address);
    if(!candidate.list.sources.length || !candidate.list.sources[0].playback){candidate.ws.close();return null;}
    return candidate;
  },'native permission and fresh playback clock for '+player);
  const clock=c.list.sources[0].playback;
  assert.ok(clock.ageMs>=0&&clock.ageMs<750);
  assert.ok(clock.currentTime>=0&&clock.currentTime<=clock.duration);
  assert.equal(clock.playbackRate,1);
  assert.equal(typeof clock.paused,'boolean');
  assert.deepEqual(c.list.sources.map(x=>x.playerId),[player]);
  return c;
}
async function staleGrantRejected(address,grant) {
  const c=await controls(address);
  try {
    assert.equal(c.list.sources.length,0);
    c.ws.send(JSON.stringify({type:'video-control-v1',playerId:grant.playerId,generation:grant.generation,
      token:grant.token,action:'pause'}));
    assert.equal(JSON.parse((await c.next()).data).status,'unavailable');
  } finally {c.ws.close();}
}

test(assignmentGrantProbe ? 'real Chrome one-click assignment and ordinary local playback grant'
  : handoffClockProbe ? 'real Chrome candidate handoff with independent A/B waveforms and read diagnostics'
  : crossTabProbe ? 'real Chrome explicit candidate handoff to a separate canonical tab'
  : pageIdentityProbe ? 'real Chrome synthetic canonical watch page identity rollover without SPA events'
  : terminalProbe ? 'real Chrome terminal continuous receipt: '+terminalProbe
  : loopPairProbe ? 'real Chrome natural EOF fresh 31-second paired receipt and waveform diagnostic'
  : loopProbe ? 'real Chrome natural EOF wrap retires only the looping deck PCM'
  : pauseProbe ? 'real Chrome pause and resume preserve video, fresh clock and independent fixed PCM'
  : videoReaderProbe ? 'real Chrome live video reader cancellation falls back to fresh scoped video only'
  : videoEncoderProbe ? 'real Chrome injected encoder close recovers video once without rebinding audio'
  : audioTrackProbe ? 'real Chrome capture audio track removal and replacement preserves video and other deck'
  : callbackCadenceProbe ? 'real Chrome video callback fallback at 2x and 0.5x with independent video watches'
  : hdCadenceProbe ? 'real Chrome '+hdCadenceProfile+'p60 dual-source cadence and H.264 decode'
  : videoCadenceProbe ? 'real Chrome 30 fps capture cadence with independent A/B video watches'
  : readerProbe ? 'real Chrome audio reader replacement keeps the other deck live'
  : clockProbe ? 'real Chrome fixed A/B audio continuity and tab focus'
  : 'real Chrome toolbar assignment, live settings, A/B WebCodecs PCM, native controls and resource/document replacement', {
  skip: !binary, timeout: hdStress?330000:maxWaveformProbe?540000:negotiatedWaveformProbe?300000:terminalProbe?170000:150000,
}, async t => {
  const dir=await mkdtemp(join(tmpdir(),'browserport-chrome-fixture-'));
  let browser, server, relayTraceSession;
  const relayCloseTrace={workerObserved:false,stage:'startup',content:[],worker:[]};
  const relayTraceStart=performance.now();
  const recordRelayClose=(side,reason,player)=>{
    const rows=relayCloseTrace[side];
    if(rows.length>=32||typeof reason!=='string'||!/^[a-z-]{1,40}$/.test(reason))return;
    rows.push({ms:Math.round(performance.now()-relayTraceStart),stage:relayCloseTrace.stage,
      ...(player?{player}:{}),reason});
  };
  t.after(async()=>{
    // Report before closing the browser, so teardown cannot look like a
    // failure during a measured high-rate focus transition.
    if(hdCadenceProbe)t.diagnostic('HD relay close categories: '+JSON.stringify(relayCloseTrace));
    if(relayTraceSession)await relayTraceSession.detach().catch(()=>{});
    try { if (browser) await browser.close(); }
    finally {
      if (server) {
        server.closeAllConnections();
        await new Promise(r=>server.close(r));
      }
      await rm(dir,{recursive:true,force:true});
    }
  });
  const manifest=JSON.parse(await readFile(join(extensionDir,'manifest.json'),'utf8'));
  assert.ok(manifest.permissions.includes('activeTab'));
  assert.equal(manifest.host_permissions,undefined);
  assert.equal(manifest.content_scripts,undefined);
  const media={}, fingerprintReference=[], rateReference=[];
  const mediaSeconds=maxWaveformProbe?430:negotiatedWaveformProbe?220:hdCadenceProbe?(hdStress?75:40):(terminalProbe||loopPairProbe||clockProbe&&audioProbeSeconds>17)?120:90;
  for(const [deck,hz] of [['A',440],['B',880],...(crossTabProbe?[['C',660]]:[])]){
    const path=join(dir,deck+'.mp4');
    const useFingerprint=waveformClockProbe||fingerprintProbe||(loopPairProbe&&deck==='B')||(independentWaveformProbe&&deck!=='C');
    const audio=useFingerprint
      ? `anoisesrc=color=white:amplitude=0.25:sample_rate=48000:duration=${mediaSeconds}:seed=${hz},lowpass=f=3500`
      : `sine=f=${hz}:r=48000:d=${mediaSeconds}`;
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i',`testsrc2=s=${fixtureSize.join("x")}:r=${hdCadenceProbe?60:30}:d=${mediaSeconds}`,'-f','lavfi','-i',audio,'-c:v','libx264','-preset','ultrafast','-g',hdCadenceProbe?'60':'15','-threads:v',hdCadenceProbe?'2':'1','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',path],{stdio:'pipe',timeout:hdStress?120000:maxWaveformProbe?90000:hdCadenceProbe||negotiatedWaveformProbe?60000:30000});
    media[deck]=await readFile(path);
    if(useFingerprint){
      // Decode the exact AAC fixture, including its container priming.
      // Chrome capture is independently compared to this waveform.
      const raw=execFileSync('ffmpeg',['-nostdin','-v','error','-i',path,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','pipe:1'],{maxBuffer:(maxWaveformProbe?96:negotiatedWaveformProbe?64:32)*1024*1024,timeout:maxWaveformProbe?45000:30000});
      assert.equal(raw.length%4,0);
      const pcm=new Float32Array(raw.length/4);
      for(let i=0;i<pcm.length;i++)pcm[i]=raw.readFloatLE(i*4);
      fingerprintReference[deck==='A'?0:1]=pcm;
      if(startupPcmProbe||independentWaveformProbe){
        const resampled=execFileSync('ffmpeg',['-nostdin','-v','error','-i',path,'-map','0:a:0','-ac','1','-ar','44100','-f','f32le','pipe:1'],{maxBuffer:32*1024*1024,timeout:30000});
        assert.equal(resampled.length%4,0);
        const pcm441=new Float32Array(resampled.length/4);
        for(let i=0;i<pcm441.length;i++)pcm441[i]=resampled.readFloatLE(i*4);
        rateReference[deck==='A'?0:1]={48000:pcm,44100:pcm441};
      }
    }
  }
  server=createServer((req,res)=>responseFor(req,res,media));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');

  const web='http://127.0.0.1:'+server.address().port;
  const address=await startAgent(t);
  // Headful inside Xvfb in CI: the toolbar action is an actual popup.
  // Chrome's sandbox stays enabled by default; only ephemeral CI opts out.
  const args=['--no-first-run','--disable-background-networking','--disable-sync','--no-proxy-server','--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows'];
  if(canonicalProbe) args.push('--host-resolver-rules=MAP www.youtube.com ~NOTFOUND');
  if(process.env.BROWSER_PORT_CHROME_NO_SANDBOX==='1') args.push('--no-sandbox','--disable-setuid-sandbox');
  const {default:puppeteer}=await import('puppeteer');
  browser=await puppeteer.launch({
    executablePath:process.env.BROWSER_PORT_CHROME_BINARY || undefined,
    headless:false,enableExtensions:true,userDataDir:join(dir,'profile'),args,
  });

  t.diagnostic(await browser.version());
  const extension=await browser.installExtension(clockProbe||readerProbe||audioTrackProbe||videoReaderProbe||videoEncoderProbe||callbackCadenceProbe||independentWaveformProbe||clockMetadataProbe ? await stageProbeExtension(dir) : extensionDir);
  assert.ok(extension.id);
  if(hdCadenceProbe){
    // Capture only numeric timing and closed reason categories from the
    // temporary fixture's service worker. No diagnostic is a success
    // condition or a substitute for the original Watch/frame assertions.
    try{
      const target=await browser.waitForTarget(t=>t.type()==='service_worker'&&t.url()===`chrome-extension://${extension.id}/background.js`,{timeout:10000});
      relayTraceSession=await target.createCDPSession();
      relayTraceSession.on('Runtime.consoleAPICalled',event=>{
        if(event.args?.[0]?.value==='[BrowserPort] Worker relay closed:')recordRelayClose('worker',event.args[1]?.value);
      });
      await relayTraceSession.send('Runtime.enable');
      relayCloseTrace.workerObserved=true;
    }catch{
      // The original HD assertions still run if this separate observer
      // cannot attach. Distinguish no events from no observation.
    }
  }
  // Observe Chrome's actual loading boundary, without altering assignment
  // state or permissions. A loading notification is conservatively treated
  // as a new document by the product; same-document events without one may
  // rebind under the existing selection.
  let pageUpdateWorker;
  if(pageIdentityProbe){
    const target=await browser.waitForTarget(t=>t.type()==='service_worker'&&t.url()===`chrome-extension://${extension.id}/background.js`,{timeout:10000});
    pageUpdateWorker=await target.worker();
    await pageUpdateWorker.evaluate(()=>{
      globalThis.__canonicalFixtureUpdates=[];
      chrome.tabs.onUpdated.addListener((id,change,tab)=>{
        if((globalThis.__canonicalFixtureTab===id||tab.url?.startsWith('https://www.youtube.com/watch?'))&&globalThis.__canonicalFixtureUpdates.length<100){
          globalThis.__canonicalFixtureUpdates.push({id,status:change.status??null,url:tab.url??null});
        }
      });
    });
  }
  const [initial]=await browser.pages();
  const a=initial || await browser.newPage();
  // Test-only trace of the ordinary product path. Never rebind a failed
  // independent Watch or weaken its assertions to make a diagnostic pass.
  const independenceEvents=[];
  const clockMetadataFaults={A:[],B:[],C:[]};
  const independenceStart=performance.now();
  function independenceMark(deck,event,details={}){
    if(!independenceTrace)return;
    independenceEvents.push({ms:Math.round(performance.now()-independenceStart),deck,event,...details});
    if(independenceEvents.length>160)independenceEvents.shift();
  }
  async function observeIndependence(page,deck){
    if(!independenceTrace)return;
    page.on('console',message=>{
      const value=message.text();
      const prefix='[BrowserPort fixture] Clock metadata fault ';
      if(clockMetadataProbe&&value.startsWith(prefix)&&clockMetadataFaults[deck]?.length<8){
        try{clockMetadataFaults[deck].push(JSON.parse(value.slice(prefix.length)));}
        catch{clockMetadataFaults[deck].push({unreadable:true});}
      }
      if(value.startsWith('[BrowserPort] Audio watch retired:')||
        value.startsWith('[BrowserPort] Audio clock fault:')||
        value.startsWith('[BrowserPort] Audio track reader')||
        value.startsWith('[Independence fixture] '))
        independenceMark(deck,'browser',{message:value.slice(0,350)});
    });
    await page.evaluateOnNewDocument(()=>{
      function log(event){
        const video=document.querySelector('video');
        console.debug('[Independence fixture] '+JSON.stringify({
          event,visibility:document.visibilityState,
          paused:video?.paused,seeking:video?.seeking,
          rate:video?.playbackRate,readyState:video?.readyState,
          timeMs:video?Math.round(video.currentTime*1000):null,
        }));
      }
      document.addEventListener('visibilitychange',()=>log('visibilitychange'));
      for(const event of ['play','playing','pause','seeking','seeked','ratechange','ended','waiting','emptied'])
        document.addEventListener(event,()=>log(event),true);
    });
  }
  if(independenceTrace)t.after(()=>t.diagnostic(
    (clockMetadataProbe?'Ordinary fixture independence trace: ':(canonicalIndependenceTrace||canonicalWaveformProbe)?'Canonical independence bounded trace: ':'Rate independence bounded trace: ')+JSON.stringify(independenceEvents)));
  if(clockMetadataProbe)t.after(()=>t.diagnostic('Ordinary fixture clock metadata faults: '+JSON.stringify(clockMetadataFaults)));
  await observeIndependence(a,'A');

  const audioPaths=[[],[]], audioGraph=[[],[]], fingerprintPairs=[[],[]], rejectedPairs=[[],[]], postRetirementPairs=[[],[]], droppedPcm=[[],[]];
  const startupReceipts=[[],[]];
  if(startupPcmProbe)t.after(()=>{
    for(const [i,deck] of ['A','B'].entries()){
      const summaries=startupReceipts[i].map(row=>analyzeStartupWindow(rateReference[i],rateReference[1-i],row));
      t.diagnostic('Startup PCM '+deck+' (diagnostic only): '+JSON.stringify(summaries));
    }
  });
  function observeAudioPath(page,i){
    if(!clockProbe&&!independentWaveformProbe) return;
    page.on('console',m=>{
      const match=/^\[BrowserPort fixture\] Audio path: (track|webaudio)$/.exec(m.text());
      if(match && audioPaths[i].length<32) audioPaths[i].push(match[1]);
      const graph=/^\[BrowserPort fixture\] Audio graph: (running|suspended|closed|interrupted|callback)$/.exec(m.text());
      if(graph && audioGraph[i].length<16) audioGraph[i].push(graph[1]);
      const prefix='[BrowserPort fixture] PCM pair ';
      if((fingerprintProbe||independentWaveformProbe)&&m.text().startsWith(prefix)
        &&(fingerprintPairs[i].length<25||rejectedPairs[i].length<8)){
        try{
          const pair=JSON.parse(m.text().slice(prefix.length));
          if(pair.kind==='product-pair-rejected'){
            if(rejectedPairs[i].length<8)rejectedPairs[i].push(pair);
          }else if(fingerprintPairs[i].length<25)fingerprintPairs[i].push(pair);
        }catch{if(fingerprintPairs[i].length<25)fingerprintPairs[i].push({kind:'unreadable'});}
      }
      const postPrefix='[BrowserPort fixture] post-retirement PCM pair ';
      if(independentWaveformProbe&&m.text().startsWith(postPrefix)&&postRetirementPairs[i].length<8){
        try{postRetirementPairs[i].push(JSON.parse(m.text().slice(postPrefix.length)));}
        catch{postRetirementPairs[i].push({kind:'unreadable'});}
      }
      const startupPrefix='[BrowserPort fixture] Startup PCM ';
      if(startupPcmProbe&&m.text().startsWith(startupPrefix)&&startupReceipts[i].length<4){
        try{startupReceipts[i].push(JSON.parse(m.text().slice(startupPrefix.length)));}
        catch{startupReceipts[i].push(null);}
      }
      const dropPrefix='[BrowserPort fixture] dropped PCM ';
      if(dropProbe&&m.text().startsWith(dropPrefix)&&droppedPcm[i].length<1)
        droppedPcm[i].push(JSON.parse(m.text().slice(dropPrefix.length)));
    });
  }
  const cadenceMessages=[];
  const cadenceCounters=new Map();
  function observeCadence(page, player){
    if(!videoCadenceProbe)return;
    page.on('console',m=>{
      const closePrefix='[BrowserPort] Content relay closed: ';
      const message=m.text();
      if(hdCadenceProbe&&message.startsWith(closePrefix))
        recordRelayClose('content',message.slice(closePrefix.length),player);
      const prefix='[BrowserPort fixture] Video callback counters ';
      if(callbackCadenceProbe&&m.text().startsWith(prefix)){
        try{cadenceCounters.set(player,JSON.parse(m.text().slice(prefix.length)));}
        catch{cadenceCounters.set(player,null);}
      }
      if(cadenceMessages.length<40&&m.text().includes('[BrowserPort]')&&
        (m.type()==='error'||m.type()==='warn'||m.text().includes('Encoder config selected')))
        cadenceMessages.push({player,type:m.type(),text:m.text().slice(0,1000)});
    });
  }
  const handoffTrace=[];
  const handoffStart=Date.now();
  function handoffEvent(player,event){
    if(!crossTabProbe&&!canonicalWaveformProbe)return;
    handoffTrace.push({ms:Date.now()-handoffStart,player,event});
    if(handoffTrace.length>160)handoffTrace.shift();
  }
  async function observeHandoff(page,player){
    if(!crossTabProbe&&!canonicalWaveformProbe)return;
    page.on('console',message=>{
      const value=message.text();
      if(value.startsWith('[BrowserPort]')||value.startsWith('[Handoff fixture]')||value.startsWith('[BrowserPort fixture] Handoff read fault '))
        handoffEvent(player,value.slice(0,value.startsWith('[BrowserPort fixture] Handoff read fault ')?4000:500));
    });
    await page.evaluateOnNewDocument(()=>{
      const record=(event,v)=>console.log('[Handoff fixture] '+JSON.stringify({
        event,visibility:document.visibilityState,paused:v?.paused,readyState:v?.readyState
      }));
      document.addEventListener('visibilitychange',()=>record('visibility',document.querySelector('video')));
      for(const event of ['play','playing','pause','ended','loadedmetadata','emptied','seeking','seeked','ratechange']){
        document.addEventListener(event,e=>{
          if(e.target instanceof HTMLVideoElement)record(event,e.target);
        },true);
      }
    });
  }
  if(crossTabProbe||canonicalWaveformProbe)t.after(()=>t.diagnostic(
    (canonicalWaveformProbe?'Canonical waveform lifecycle trace: ':'Candidate handoff lifecycle trace: ')+JSON.stringify(handoffTrace)));
  if(independentWaveformProbe)t.after(()=>{
    const label=canonicalWaveformProbe?'Canonical waveform':'Candidate handoff';
    for(const [i,deck] of ['A','B'].entries()){
      const summary=[...fingerprintPairs[i],...rejectedPairs[i]].map(pair=>({kind:pair.kind,...analyzeFixturePair(fingerprintReference[i],pair)}));
      t.diagnostic(label+' '+deck+' waveform evidence (synthetic reference): '+JSON.stringify(summary));
      // No calibration means even a matching timestamp is not evidence of
      // sample continuity. Never override strict Watch identity assertions.
      t.diagnostic(label+' '+deck+' waveform calibrated: '+summary.some(row=>row.kind==='calibration'&&row.category==='contiguous'));
      const follow=postRetirementPairs[i].map(pair=>({kind:pair.kind,
        wallDeltaMs:pair.wallDeltaMs,discardDelta:pair.discardDelta,
        ...analyzeFixturePair(fingerprintReference[i],pair)}));
      t.diagnostic(label+' '+deck+' post-retirement next-frame evidence: '+JSON.stringify(follow));
    }
  });
  await observeHandoff(a,'A');
  observeCadence(a,1);
  observeAudioPath(a,0);
  const netA=await pageRelaySockets(a,address);
  const canonicalErrors=canonicalProbe?await interceptCanonicalFixture(a,media):[];
  const canonicalTrace=[];
  if(pageIdentityProbe) a.on('console',message=>{
    const value=message.text();
    if(canonicalTrace.length<80&&value.startsWith('[BrowserPort]')) canonicalTrace.push({level:message.type(),message:value.slice(0,500)});
  });
  await a.goto(canonicalProbe?fixtureYoutubeOrigin+'/watch?v='+fixtureVideoIds[0]:web+'/A');
  await a.click('#start');
  await a.waitForFunction(()=>{const v=document.querySelector('video');return !v.paused&&v.readyState>=2});
  let popup=await popupFor(browser,extension,a);
  await configure(popup,address,{targetFps:videoCadenceProbe?cadenceTarget:15,
    ...(hdCadenceProbe?{maxWidth:fixtureSize[0],maxHeight:fixtureSize[1],keyframeInterval:60,bitrate:hdCadenceProfile==='720'?8_000_000:12_000_000}:{})});
  await assign(popup,1);
  await closePopup(popup);
  await until(async()=> (await sourceList(address,'video')).sources.some(x=>x.playerId===1), 'A video source',20000);
  const b=await browser.newPage();
  await observeIndependence(b,'B');
  await observeHandoff(b,'B');
  observeCadence(b,2);
  observeAudioPath(b,1);
  const bAudioRetirements=[];
  b.on('console',message=>{
    const value=message.text();
    if(value.startsWith('[BrowserPort] Audio watch retired:')) {
      bAudioRetirements.push(value);
      if(bAudioRetirements.length>32) bAudioRetirements.shift();
    }
  });
  const netB=await pageRelaySockets(b,address);
  await b.goto(web+'/B');
  await b.click('#start');
  await b.waitForFunction(()=>{const v=document.querySelector('video');return !v.paused&&v.readyState>=2});
  popup=await popupFor(browser,extension,b);
  if(assignmentGrantProbe){
    const before=await controls(address);
    try{assert.equal(before.list.sources.length,0,'ordinary A assignment grants no playback permission');}
    finally{before.ws.close();}
    const buttons=await popup.$$('.bp-deck-card__assign-controls');
    assert.equal(buttons.length,4);
    await buttons[1].click();
    await popup.waitForFunction(()=>document.querySelector('#assignment-result').textContent.includes('許可が完了'),{timeout:10000});
  }else await assign(popup,2);
  await closePopup(popup);
  if(terminalProbe){
    // Probe genuine media EOF, not a manufactured terminal packet. Only
    // the fixture DOM is operated; no Agent playback command is issued.
    // A completed PCM prefix is evidence, not a live transport grant.
    const granted=await grantPlayer(browser,extension,a,address,1);
    const grant=granted.list.sources[0];granted.ws.close();
    const oldAudio=await until(async()=>(await sourceList(address,'audio')).sources.find(x=>x.playerId===1),
      'initial A audio source',5000);
    const remaining=terminalProbe==='eof'?61.2:65;
    await a.$eval('video',(v,seconds)=>{v.loop=false;v.currentTime=v.duration-seconds;},remaining);
    await a.waitForFunction(()=>{const v=document.querySelector('video');return !v.seeking&&!v.paused&&v.readyState>=3;},{timeout:6000});
    const aw=await until(async()=>{
      const row=(await sourceList(address,'audio')).sources.find(x=>x.playerId===1);
      if(!row||row.generation===oldAudio.generation)return null;
      const tap=await watch(address,'audio',1,{allowRebind:true,continuous:60});
      if(tap?.source.generation===oldAudio.generation){tap.ws.close();return null;}
      return tap;
    },'A exact new long Watch after terminal preparation',5000);
    t.after(()=>aw.ws.close());
    const av=(await sourceList(address,'video')).sources.find(x=>x.playerId===1);
    assert.equal(aw.source.mediaIdentity,av?.mediaIdentity);
    const duration=await a.$eval('video',v=>v.duration);
    let first,rate,channels,expectedUs,frames=0,packets=0,gaps=0,lastEnd,complete=false;
    const drain=()=>{
      for(const raw of aw.drain()){
        if(!(raw instanceof ArrayBuffer))continue;
        const b=Buffer.from(raw);
        assert.ok(b.length>=28&&b[0]===2&&b[1]===1);
        assert.equal(b.readUInt32LE(4),1);
        assert.equal(b.readUInt32LE(16),b.length-20);
        const stamp=Number(b.readBigUInt64LE(8)),r=b.readUInt32LE(20),ch=b.readUInt16LE(24),n=b.readUInt16LE(26);
        assert.ok(Number.isSafeInteger(stamp)&&r>=16000&&r<=96000&&(ch===1||ch===2)&&n>0);
        assert.equal(b.length,28+n*ch*4);
        for(let i=28;i<b.length;i+=4)assert.ok(Number.isFinite(b.readFloatLE(i)));
        if(first===undefined){first=stamp;rate=r;channels=ch;}
        if(expectedUs!==undefined&&(r!==rate||ch!==channels||Math.abs(stamp-expectedUs)>2000))gaps++;
        expectedUs=stamp+n*1e6/r;lastEnd=expectedUs;frames+=n;packets++;
        // Exact unrounded sample count and no gaps within the original
        // prefix. An already completed receipt cannot be enlarged by EOF.
        if(!complete&&gaps===0&&frames>=60*rate&&first/1e6+60<=duration)complete=true;
      }
    };
    await until(()=>{drain();return first!==undefined;},'actual A PCM in bound long Watch',4000);
    assert.ok(first/1e6>=duration-remaining-0.2,'first PCM belongs to post-seek media clock');
    const terminalPosition=terminalProbe==='cancel'?Math.min(duration-0.1,first/1e6+59.5):duration;
    let beforeB,bw,bv,position;
    const started=performance.now();
    while(performance.now()-started<75_000){
      drain();
      position=await a.$eval('video',v=>({time:v.currentTime,paused:v.paused,ended:v.ended}));
      if(!beforeB&&position.time>=terminalPosition-4){
        beforeB=(await sourceList(address,'video')).sources.find(x=>x.playerId===2);
        assert.ok(beforeB);
        bw=await until(()=>watch(address,'audio',2,{allowRebind:true}),'B audio before A terminal event',2500);
        bv=await watch(address,'video',2);
        t.after(()=>{bw.ws.close();bv.ws.close();});
        assert.equal(bv.source.generation,beforeB.generation);
        assert.equal(bw.source.mediaIdentity,bv.source.mediaIdentity);
        await until(()=>bw.drain().some(raw=>pcmEvidence(raw,2)),'B fresh PCM before terminal',1500);
      }
      if(terminalProbe==='cancel'&&position.time>=terminalPosition){
        assert.ok(!complete,'fixture cancellation must precede completion');
        await a.$eval('video',v=>v.pause());
        break;
      }
      if(position.ended)break;
      await wait(60);
    }
    assert.ok(beforeB&&bw&&bv,'observed independent B before terminal');
    const end=await a.$eval('video',v=>({time:v.currentTime,ended:v.ended,paused:v.paused,duration:v.duration}));
    if(terminalProbe==='cancel'){
      assert.equal(end.ended,false);assert.equal(end.paused,true);
    }else{assert.equal(end.ended,true);assert.ok(Math.abs(end.time-end.duration)<0.04);}
    await until(()=>aw.closed(),'old A audio Watch retired at terminal or earlier',3000);
    drain();
    if(terminalProbe==='cancel')assert.equal(complete,false,'short/cancelled receipt cannot complete');
    await until(async()=>!(await sourceList(address,'audio')).sources.some(x=>x.playerId===1),'A source retired',3000);
    const stale=nativeSocket(address+'/audio-watch-v1');
    try{
      await stale.next();
      stale.ws.send(JSON.stringify({type:'audio-bind-continuous-v1',playerId:1,generation:aw.source.generation,
        mediaIdentity:aw.source.mediaIdentity,captureSeconds:60}));
      const rejected=JSON.parse((await stale.next()).data);
      assert.equal(rejected.type,'audio-ended-v1');
    }finally{stale.ws.close();}
    await until(async()=>{
      const c=await controls(address);
      try{const row=c.list.sources.find(x=>x.playerId===1&&x.generation===grant.generation&&x.token===grant.token);
        return !row?.playback||row.playback.paused||row.playback.ended;}
      finally{c.ws.close();}
    },'retired A receipt has no current running clock',3000);
    const vlist=await sourceList(address,'video'),alist=await sourceList(address,'audio');
    assert.equal(vlist.sources.find(x=>x.playerId===2)?.generation,bv.source.generation);
    assert.equal(alist.sources.find(x=>x.playerId===2)?.generation,bw.source.generation);
    assert.equal(bv.closed(),false);assert.equal(bw.closed(),false);
    bw.drain();bv.drain();
    await Promise.all([until(()=>bw.drain().some(raw=>pcmEvidence(raw,2)),'B PCM after A terminal',2000),
      until(()=>bv.drain().some(raw=>videoEvidence(raw,2)),'B video after A terminal',2000)]);
    t.diagnostic('Terminal receipt '+JSON.stringify({mode:terminalProbe,duration,firstSec:first/1e6,
      lastPcmEndSec:lastEnd/1e6,sampleSeconds:frames/rate,packets,gaps,complete60:complete,
      end,retired:true,staleBindRejected:true,eligibleRunning:false,commands:0,independentB:true}));
    return;
  }
  if(videoCadenceProbe){
    try{
      // Assignment can complete before software WebCodecs configuration.
      // Do not bind until both exact product sources exist; a bounded
      // startup timeout still fails with diagnostics, never a new grant.
      await until(async()=>{
        const list=await sourceList(address,'video');
        return [1,2].every(player=>list.sources.some(s=>s.playerId===player));
      },'both video cadence sources ready',20000);
    }catch(err){
      t.diagnostic('Video cadence startup diagnostics: '+JSON.stringify(cadenceMessages));
      throw err;
    }
  }
  if(hdCadenceProbe){
    // Both unmodified capture paths remain live in each foreground trial.
    // Record the other watch too; a background tab is not guaranteed to
    // present at 60fps. Verify the received H.264 stream, not just the
    // settings or the HTML video's intrinsic dimensions.
    const watches=await Promise.all([1,2].map(player=>watch(address,'video',player,{recordArrival:Boolean(hdReplayDir)})));
    t.after(()=>watches.forEach(w=>w.ws.close()));
    const pages=[a,b];
    const snapshot=page=>page.$eval('video',v=>{
      const q=v.getVideoPlaybackQuality();
      return {shown:q.totalVideoFrames-q.droppedVideoFrames,dropped:q.droppedVideoFrames,
        time:v.currentTime,width:v.videoWidth,height:v.videoHeight,paused:v.paused};
    });
    const continuity=pages.map(makeHdContinuity);
    const continuous=pages.map((_,i)=>hdContinuousSpool(join(dir,'continuous-'+i+'.h264'),{trace:Boolean(hdReplayDir)}));
    t.after(()=>Promise.all(continuous.map(spool=>spool.dispose())));
    const measurements=[];
    // Anchor once after binding. After this point even packets received
    // between measurement windows are checked; no hidden warm-up gaps.
    watches.forEach(w=>w.drain());
    const arrivalAnchor=performance.now();
    const initialDrops=watches.map(w=>w.dropped());
    const drain=(tracks=null)=>{
      for(const [i,w] of watches.entries()){
        const r=tracks?.[i];
        for(const raw of w.drain()){
          if(!(raw instanceof ArrayBuffer))continue;
          const key=videoEvidence(raw,i+1);
          const b=Buffer.from(raw);
          const pts=Number(b.readBigUInt64LE(8));
          recordHdPts(continuity[i],pts,!r);
          const timing=hdReplayDir?{arrivalUs:Math.round((w.arrival(raw)-arrivalAnchor)*1000),ptsUs:pts}:undefined;
          continuous[i].accept(b.subarray(20),key,!r,timing);
          if(!r)continue;
          if(r.pts.length)r.gaps.push((pts-r.pts.at(-1))/1000);
          r.pts.push(pts);
          if(key){r.keyframe=true;r.keyframes++;}
          if(r.keyframe){r.size+=b.length-20;assert.ok(r.size<=32*1024*1024,'bounded encoded fixture');
            r.bytes.push(b.subarray(20));}
        }
      }
    };
    for(let round=1;round<=hdFocusRounds;round++)for(const focus of [0,1]){
      relayCloseTrace.stage='round-'+round+'-focus-'+(focus+1);
      await pages[focus].bringToFront();
      for(let i=0;i<20;i++){await wait(50);drain();}
      const before=await Promise.all(pages.map(snapshot));
      before.forEach(q=>{
        assert.deepEqual([q.width,q.height],fixtureSize);
        assert.equal(q.paused,false);
      });
      const tracks=pages.map(()=>({pts:[],gaps:[],bytes:[],size:0,keyframe:false,keyframes:0}));
      drain();
      const start=performance.now();
      while(performance.now()-start<5000){
        await wait(20);
        drain(tracks);
      }
      const elapsed=(performance.now()-start)/1000;
      const after=await Promise.all(pages.map(snapshot));
      drain();
      for(const [i,r] of tracks.entries()){
        assert.ok(r.pts.length>1,'both video Watches received real packets');
        assert.ok(r.gaps.every(x=>x>0),'monotonic encoded PTS');
        const shown=after[i].shown-before[i].shown;
        const dropped=after[i].dropped-before[i].dropped;
        const gapOrder=[...r.gaps].sort((x,y)=>x-y);
        const span=(r.pts.at(-1)-r.pts[0])/1e6;
        const encodedFps=(r.pts.length-1)/span;
        assert.ok(Number.isFinite(encodedFps)&&encodedFps<=60.5,'bounded sender cadence');
        assert.ok(r.keyframe&&r.bytes.length>1,'independently decodable keyframe received');
        const path=join(dir,'relay-'+round+'-'+focus+'-'+i+'.h264');
        await writeFile(path,Buffer.concat(r.bytes));
        measurements.push({path,expectedFrames:r.bytes.length,metrics:{
          height:fixtureSize[1],round,foreground:focus+1,player:i+1,configuredFps:60,
          packets:r.pts.length,elapsedSec:elapsed,sourceShown:shown,sourceDropped:dropped,
          sourceMediaSec:after[i].time-before[i].time,encodedFps,wallRelayFps:r.pts.length/elapsed,
          ptsGapP95Ms:gapOrder[Math.floor((gapOrder.length-1)*.95)],maxPtsGapMs:gapOrder.at(-1),
          keyframes:r.keyframes,receivedBytes:r.size}});
        // No physical 60fps guarantee on a CPU-only hosted runner. Both
        // streams must cover real media time across repeated focus switches.
        assert.ok(!hdStress||span>=2,'HD stress encoded coverage on both decks');
        if(i===focus){
          assert.ok(shown>=30,'enough presented source frames for an HD measurement');
          assert.ok(span>=2,'foreground encoded coverage');
        }
      }
      assert.ok(watches.every(w=>!w.closed()),'original A/B video Watches stayed live');
      const list=await sourceList(address,'video');
      for(const [j,w] of watches.entries())assert.equal(list.sources.find(x=>x.playerId===j+1)?.generation,w.source.generation);
      drain();
    }
    drain();
    for(const [i,w] of watches.entries()){
      assert.ok(!w.closed(),'original Watch remains live through final transition');
      assert.equal(w.dropped(),initialDrops[i],'fixture did not silently discard observed packets');
      const {packets,maxPtsGapMs,transitionMaxPtsGapMs,transitionPackets}=continuity[i];
      assert.ok(transitionPackets>0,'transition packets actually observed');
      t.diagnostic('Real Chrome HD continuity: '+JSON.stringify({height:fixtureSize[1],rounds:hdFocusRounds,
        player:i+1,packets,maxPtsGapMs,transitionMaxPtsGapMs,transitionPackets,queueDrops:w.dropped()-initialDrops[i]}));
    }
    relayCloseTrace.stage='decode-after-capture';
    // Decode only after the continuous capture. Blocking the event loop
    // with FFprobe during the trial would distort socket reception.
    watches.forEach(w=>w.ws.close());
    // A fresh keyframe in each window can hide a focus-transition decode
    // failure. Separately verify the single, unbroken bitstream from the
    // first usable keyframe, with every subsequent actual payload.
    const replayLanes=[];
    for(const [i,spool] of continuous.entries()){
      const stat=await spool.complete();
      assert.equal(stat.frames+stat.skipped,continuity[i].packets);
      assert.ok(stat.transitionFrames>0,'transition access units included in full decode');
      const stream=probeHdStream(spool.path,fixtureSize,stat.frames);
      const {frames,skipped,transitionFrames,bytes,peakPending}=stat;
      const summary={frames,skipped,transitionFrames,bytes,peakPending};
      if(hdReplayDir)replayLanes.push({path:spool.path,stat});
      t.diagnostic('Real Chrome HD continuous decode: '+JSON.stringify({
        height:fixtureSize[1],rounds:hdFocusRounds,player:i+1,...summary,decodedFrames:Number(stream.nb_read_frames)
      }));
    }
    for(const {path,expectedFrames,metrics} of measurements){
      const stream=probeHdStream(path,fixtureSize,expectedFrames);
      t.diagnostic('Real Chrome HD cadence: '+JSON.stringify({...metrics,decodedFrames:Number(stream.nb_read_frames)}));
    }
    assert.equal(netA.created.size,0);assert.equal(netB.created.size,0);
    if(hdReplayDir)await exportHdReplay(hdReplayDir,{width:fixtureSize[0],height:fixtureSize[1],rounds:hdFocusRounds,lanes:replayLanes});
    return;
  }
  if(videoCadenceProbe){
    // Measure the actual product extension and actual Agent, not the
    // fixture's requestVideoFrameCallback alone. Only synthetic local
    // media are used. Each foreground measurement keeps the other Watch
    // alive; the strict exact-rate regression is in content-video.test.mjs.
    const watches=await Promise.all([watch(address,'video',1),watch(address,'video',2)]);
    t.after(()=>watches.forEach(w=>w.ws.close()));
    for(const [i,page] of [a,b].entries()){
      const speed=callbackCadenceProbe?[2,0.5][i]:1;
      await page.bringToFront();
      // Change only the generated fixture element, not the extension's
      // permission or clock logic. Native control is tested separately.
      if(callbackCadenceProbe)await page.$eval('video',(v,s)=>{v.playbackRate=s},speed);
      await until(()=>watches[i].drain().some(raw=>videoEvidence(raw,i+1)),'foreground keyframe');
      const samples=[];
      const quality=event=>page.$eval('video',(v,event)=>{
        if(event)document.dispatchEvent(new Event(event));
        const q=v.getVideoPlaybackQuality();
        return {shown:q.totalVideoFrames-q.droppedVideoFrames, time:v.currentTime};
      },event);
      const before=await quality(callbackCadenceProbe?'browserport-fixture-cadence-reset':null);
      const start=performance.now();
      watches[i].drain();
      while(performance.now()-start<4500){
        await wait(25);
        for(const raw of watches[i].drain()){
          if(!(raw instanceof ArrayBuffer))continue;
          videoEvidence(raw,i+1); // validate packet/player even for delta frames
          samples.push(Number(Buffer.from(raw).readBigUInt64LE(8)));
        }
        // Bound the other deck queue and keep its generation pinned.
        watches[1-i].drain();
      }
      const after=await quality(callbackCadenceProbe?'browserport-fixture-cadence-snapshot':null);
      const elapsed=(performance.now()-start)/1000;
      if(callbackCadenceProbe){
        await until(()=>cadenceCounters.has(i+1),'actual callback counter snapshot',2000);
        const counters=cadenceCounters.get(i+1);
        assert.ok(counters&&counters.callbacks>0,'actual callback probe active');
        const {observations,...counts}=counters;
        t.diagnostic('Real Chrome callback accounting: '+JSON.stringify({player:i+1,speed,...counts}));
        assert.ok(observations.length>0&&observations.length<=512);
        const replays=Object.fromEntries(['wall','expected','presentation','compensated']
          .map(mode=>[mode,replayCallbackCadence(observations,cadenceTarget,mode)]));
        t.diagnostic('Real Chrome callback counterfactual: '+JSON.stringify({player:i+1,speed,
          observations:observations.length,actualEncoded:counters.encoded,replays}));
        assert.equal(counters.attempts+counters.unavailable+counters.seeking,counters.callbacks);
        assert.equal(counters.framesCreated,counters.encoded,"only accepted callbacks allocate pictures");
        assert.equal(counters.framesClosed,counters.framesCreated,"all owned pictures closed");
        assert.equal(counters.encoded+counters.ad+counters.encoderUnavailable+counters.queue+
          counters.stale+counters.burst+counters.early,counters.attempts);
      }
      assert.ok(samples.length>1,'actual encoded foreground video was received');
      assert.ok(samples.every((pts,j)=>j===0||pts>samples[j-1]),'monotonic encoded PTS');
      const span=(samples.at(-1)-samples[0])/1e6;
      const encodedFps=(samples.length-1)/(span/speed);
      const shown=after.shown-before.shown;
      t.diagnostic('Real Chrome cadence: '+JSON.stringify({player:i+1,configuredFps:cadenceTarget,speed,callback:callbackCadenceProbe,
        packets:samples.length,spanSec:span,encodedFps,elapsedSec:elapsed,sourceShown:shown,
        sourceMediaSec:after.time-before.time}));
      assert.ok(span/speed>=3,'extended encoded timestamp coverage');
      assert.ok(encodedFps<=cadenceTarget+0.5,'long-run sender cadence remains bounded');
      // An overloaded runner can present fewer source frames. Compare
      // against what actually presented rather than promising hardware FPS.
      assert.ok(shown>=(callbackCadenceProbe?40:60),'fixture presented enough video for a useful measurement');
      assert.ok(samples.length>=Math.min(shown,cadenceTarget*elapsed)*0.80,'sender should not systematically discard eligible source frames');
      assert.ok(watches.every(w=>!w.closed()),'original A/B video Watches stayed live');
      const list=await sourceList(address,'video');
      for(const [j,w] of watches.entries())assert.equal(list.sources.find(x=>x.playerId===j+1)?.generation,w.source.generation);
    }
    assert.equal(netA.created.size,0);assert.equal(netB.created.size,0);
    return;
  }
  if(crossTabProbe){
    // A separate candidate tab is the browser-side handoff boundary. Opening
    // the URL is not consent to capture it or a grant to control playback.
    // Keep the prior candidate open and playing during the handoff.
    t.diagnostic('Candidate handoff: explicit original A playback grant');
    const previousControl=await grantPlayer(browser,extension,a,address,1);
    const previousGrant=previousControl.list.sources[0];previousControl.ws.close();
    await a.bringToFront();
    const [oldVideo,bv,oldAudio,bw]=await dualEvidence(t,address,null,'original candidate A and independent B',
      handoffClockProbe?rateReference:null);
    t.diagnostic('Candidate handoff: original A/B Watches bound');
    assert.equal(oldVideo.source.generation,previousGrant.generation);
    assert.equal(oldVideo.source.youtubePageVideoId,fixtureVideoIds[0]);
    assert.equal(oldAudio.source.mediaIdentity,oldVideo.source.mediaIdentity);
    const bTime=await b.$eval('video',v=>v.currentTime);
    function correctB(raw){
      if(handoffClockProbe)return fixturePacketMatches(raw,2,rateReference[1]);
      const evidence=pcmEvidence(raw,2);
      return !!evidence&&Math.abs(evidence.hz-880)<100;
    }
    const verifyB=async(label)=>{
      for(const [kind,w] of [['video',bv],['audio',bw]]){
        const row=(await sourceList(address,kind)).sources.find(x=>x.playerId===2);
        assert.equal(row?.generation,w.source.generation,label+' B '+kind+' generation');
        assert.equal(row?.mediaIdentity,w.source.mediaIdentity,label+' B '+kind+' media');
        assert.equal(w.closed(),false,label+' B original watch');
      }
      bv.drain();bw.drain();
      await Promise.all([
        until(()=>bv.drain().some(raw=>videoEvidence(raw,2)),label+' fresh B keyframe'),
        until(()=>bw.drain().some(correctB),label+' fresh B PCM'),
      ]);
    };
    // A recommendation/thumbnail video inside the same page is not a
    // replacement of the exact assigned media, even after the debounce.
    await a.evaluate(()=>{
      const preview=document.createElement('video');
      preview.id='unrelated-preview';
      preview.hidden=true;
      document.body.append(preview);
    });
    await wait(750);
    await a.$eval('#unrelated-preview',v=>v.remove());
    await wait(750);
    for(const [kind,w] of [['video',oldVideo],['audio',oldAudio]]){
      const row=(await sourceList(address,kind)).sources.find(x=>x.playerId===1);
      assert.equal(row?.generation,w.source.generation,'unrelated preview preserves A '+kind);
      assert.equal(w.closed(),false,'unrelated preview preserves original A '+kind+' Watch');
    }
    const afterPreview=await controls(address);
    try{assert.equal(afterPreview.list.sources[0]?.token,previousGrant.token,'unrelated preview preserves A grant');}
    finally{afterPreview.ws.close();}
    t.diagnostic('Candidate handoff: unrelated same-page video inserted and removed without scope changes');
    // Reproduce searching/browsing several candidates before the one
    // explicit reassignment. Each extra candidate only plays its synthetic
    // local fixture: no action, assignment, capture or playback grant.
    // The original A/B Watches and A grant must remain exact throughout.
    for(let i=0;i<handoffBrowseTabs;i++){
      const label='unassigned browsing candidate '+(i+1);
      handoffEvent('test',label+' opening');
      const browse=await browser.newPage();
      try{
        await observeHandoff(browse,'browse-'+(i+1));
        const browseNet=await pageRelaySockets(browse,address);
        const errors=await interceptCanonicalFixture(browse,{...media,A:media.C});
        await browse.goto(fixtureYoutubeOrigin+'/watch?v='+fixtureVideoIds[2]);
        await browse.click('#start');
        await browse.waitForFunction(()=>{const v=document.querySelector('video');return !v.paused&&v.readyState>=2;});
        handoffEvent('test',label+' playing');
        assert.equal(browseNet.created.size,0,label+' no page relay');
        assert.deepEqual(errors,[]);
        await verifyB(label);
        for(const [kind,w] of [['video',oldVideo],['audio',oldAudio]]){
          const rows=(await sourceList(address,kind)).sources;
          assert.equal(rows.length,2,label+' only two explicitly assigned sources');
          const row=rows.find(x=>x.playerId===1);
          assert.equal(row?.generation,w.source.generation,label+' A '+kind+' generation');
          assert.equal(row?.mediaIdentity,w.source.mediaIdentity,label+' A '+kind+' media');
          assert.equal(w.closed(),false,label+' A original Watch');
        }
        // Exact independent A PCM must still be progressing, not just an
        // unchanged generation with a silent or stalled stream.
        oldVideo.drain();oldAudio.drain();
        await Promise.all([
          until(()=>oldVideo.drain().some(raw=>videoEvidence(raw,1)),label+' fresh A keyframe'),
          until(()=>oldAudio.drain().some(raw=>fixturePacketMatches(raw,1,rateReference[0])),label+' fresh A PCM')
        ]);
        const c=await controls(address);
        try{
          assert.equal(c.list.sources.length,1,label+' no new control grant');
          assert.equal(c.list.sources[0].token,previousGrant.token);
          assert.equal(c.list.sources[0].generation,previousGrant.generation);
        }finally{c.ws.close();}
      }finally{
        await browse.close();
        handoffEvent('test',label+' closed');
      }
      // Force the original tab to regain visibility between candidates.
      // Nothing grants it new authority or renews its PCM Watch.
      await a.bringToFront();
      await wait(350);
      t.diagnostic(label+': original exact A/B video and PCM continued; no assignment or new permission');
    }
    t.diagnostic('Candidate handoff: opening isolated candidate tab');
    handoffEvent('test','opening candidate');
    const next=await browser.newPage();
    await observeHandoff(next,'candidate');
    const nextNet=await pageRelaySockets(next,address);
    const nextErrors=await interceptCanonicalFixture(next,{...media,A:media.C});
    await next.goto(fixtureYoutubeOrigin+'/watch?v='+fixtureVideoIds[2]);
    await next.click('#start');
    await next.waitForFunction(()=>{const v=document.querySelector('video');return !v.paused&&v.readyState>=2;});
    t.diagnostic('Candidate handoff: next tab playing without assignment');
    handoffEvent('test','candidate playing, not assigned');
    await verifyB('candidate opened but unassigned');
    const aBefore=(await sourceList(address,'video')).sources.find(x=>x.playerId===1);
    assert.equal(aBefore?.generation,oldVideo.source.generation);
    assert.equal(aBefore?.youtubePageVideoId,fixtureVideoIds[0]);
    assert.equal((await sourceList(address,'audio')).sources.find(x=>x.playerId===1)?.generation,oldAudio.source.generation);
    assert.equal(oldVideo.closed(),false);assert.equal(oldAudio.closed(),false);
    const beforeAssign=await controls(address);
    try{
      assert.equal(beforeAssign.list.sources.length,1);
      assert.equal(beforeAssign.list.sources[0].token,previousGrant.token);
      assert.equal(beforeAssign.list.sources[0].generation,previousGrant.generation);
    }finally{beforeAssign.ws.close();}
    // Only the actual Chrome toolbar gesture and explicit A assignment can
    // retire the old media. This is not an implicit playback-control grant.
    t.diagnostic('Candidate handoff: explicit next-tab assignment');
    handoffEvent('test','explicit assignment starts');
    const toolbar=await popupFor(browser,extension,next);
    const selectedTab=await toolbar.evaluate(async()=>{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      const status=(await chrome.runtime.sendMessage({type:'GET_STATUS'})).assignments;
      return {tabId:tab.id,tabUrl:tab.url,previousId:status[1].tabId,bId:status[2].tabId};
    });
    assert.equal(selectedTab.tabUrl,fixtureYoutubeOrigin+'/watch?v='+fixtureVideoIds[2]);
    assert.notEqual(selectedTab.tabId,selectedTab.previousId);
    // Replacement of an already active deck has a real native confirm()
    // dialog. The old assign helper only waits for is-active, which is
    // already true for the previous assignment. Explicitly model both the
    // operator declining and accepting the actual replacement dialog.
    const confirmReplacement=async(accept)=>{
      let timer;
      const dialog=new Promise((resolve,reject)=>{
        timer=setTimeout(()=>reject(Error('replacement confirmation dialog not shown')),10000);
        toolbar.once('dialog',async d=>{
          try{
            assert.equal(d.type(),'confirm');
            assert.ok(d.message().includes('プレイヤー 1')&&d.message().includes('切り替えますか'));
            if(accept) await d.accept(); else await d.dismiss();
            resolve();
          }catch(error){await d.dismiss().catch(()=>{});reject(error);}
        });
      });
      try{await Promise.all([dialog,toolbar.click('.bp-deck-card__header')]);}
      finally{clearTimeout(timer);}
    };
    await confirmReplacement(false);
    t.diagnostic('Candidate handoff: declined replacement confirmation');
    assert.equal((await sourceList(address,'video')).sources.find(x=>x.playerId===1)?.generation,oldVideo.source.generation);
    assert.equal(oldVideo.closed(),false);assert.equal(oldAudio.closed(),false);
    const afterDecline=await controls(address);
    try{assert.equal(afterDecline.list.sources[0].token,previousGrant.token);}
    finally{afterDecline.ws.close();}
    handoffEvent('test','accept replacement');
    await confirmReplacement(true);
    t.diagnostic('Candidate handoff: accepted replacement confirmation');
    await toolbar.waitForFunction(async({tabId,bId})=>{
      const rows=(await chrome.runtime.sendMessage({type:'GET_STATUS'})).assignments;
      return rows[1].tabId===tabId&&rows[2].tabId===bId&&!document.querySelector('.bp-deck-card__header').disabled;
    },{timeout:15000},selectedTab);
    await closePopup(toolbar);
    await until(()=>oldVideo.closed()&&oldAudio.closed(),'previous candidate A watches retired');
    await staleGrantRejected(address,previousGrant);
    t.diagnostic('Candidate handoff: previous Watch ended and grant retired');
    const nextV=await until(()=>watch(address,'video',1,{allowRebind:true}),'new candidate A video');
    const nextA=await until(()=>watch(address,'audio',1,{allowRebind:true}),'new candidate A PCM');
    t.after(()=>[nextV,nextA].forEach(w=>w.ws.close()));
    assert.equal(nextV.source.youtubePageVideoId,fixtureVideoIds[2]);
    assert.equal(nextA.source.mediaIdentity,nextV.source.mediaIdentity);
    assert.notEqual(nextV.source.mediaIdentity,oldVideo.source.mediaIdentity);
    assert.notEqual(nextV.source.generation,oldVideo.source.generation);
    assert.notEqual(nextA.source.generation,oldAudio.source.generation);
    const [,nextTone]=await Promise.all([
      until(()=>nextV.drain().some(raw=>videoEvidence(raw,1)),'new candidate keyframe'),
      until(()=>nextA.drain().map(raw=>pcmEvidence(raw,1)).find(Boolean),'new candidate PCM'),
    ]);
    assert.ok(Math.abs(nextTone.hz-660)<80,'fresh A audio is the newly selected 660 Hz fixture');
    assert.equal(await a.$eval('video',v=>v.paused),false,'prior candidate not paused by reassignment');
    assert.equal(await next.$eval('video',v=>v.paused),false,'stale control cannot pause new candidate');
    t.diagnostic('Candidate handoff: new video and PCM received, explicitly review playback control');
    const freshControl=await grantPlayer(browser,extension,next,address,1);
    try{
      assert.notEqual(freshControl.list.sources[0].token,previousGrant.token);
      assert.equal(freshControl.list.sources[0].generation,nextV.source.generation);
    }finally{freshControl.ws.close();}
    await verifyB('new candidate explicitly assigned and granted');
    assert.ok((await b.$eval('video',v=>v.currentTime))>bTime,'B playhead advanced across handoff');
    assert.equal(nextNet.created.size,0);
    assert.deepEqual(nextErrors,[]);
    assert.deepEqual(canonicalErrors,[]);
    assert.equal(netA.created.size,0);assert.equal(netB.created.size,0);
    t.diagnostic(`Separate canonical candidate tab: no automatic capture/control, old A scope retired only on explicit assignment, new A tone ${Math.round(nextTone.hz)} Hz, fresh grant only after permission, original B video/PCM continued.`);
    return;
  }
  if(pageIdentityProbe){
    // YouTube grants and scoped PCM deliberately require an actual player
    // ancestor; reproduce that DOM boundary without weakening product guards.
    assert.equal(await a.$eval('video',v=>v.closest('#movie_player')?.id),'movie_player');
    const c=await grantPlayer(browser,extension,a,address,1);
    const grant=c.list.sources[0];c.ws.close();
    await a.bringToFront();
    await wait(800);
    const [av,bv,aw,bw]=await dualEvidence(t,address,null,'canonical synthetic A and loopback B',
      canonicalWaveformProbe?rateReference:null);
    const correctPcm=(raw,player)=>canonicalWaveformProbe
      ? fixturePacketMatches(raw,player,rateReference[player-1])
      : Boolean(pcmEvidence(raw,player));
    assert.equal(av.source.youtubePageVideoId,fixtureVideoIds[0]);
    assert.equal(bv.source.youtubePageVideoId,undefined);
    assert.equal(av.source.generation,grant.generation);
    function markCanonicalB(stage,details={}){
      independenceMark('B',stage,{generation:bw.source.generation,closed:bw.closed(),
        end:bw.endNotice(),videoClosed:bv.closed(),...details});
    }
    markCanonicalB('before A page identity change');
    const originalElement=await a.$eval('video',v=>{
      v.dataset.canonicalFixture='original';
      return {src:v.currentSrc,time:v.currentTime};
    });
    // Change only history. Do not dispatch a YouTube navigate event,
    // change the video element/resource or issue a playback command.
    await pageUpdateWorker.evaluate(async()=>{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      if(!tab.url?.startsWith('https://www.youtube.com/watch?')) throw Error('Fixture A is not active');
      globalThis.__canonicalFixtureTab=tab.id;
      globalThis.__canonicalFixtureUpdates.length=0;
    });
    await a.evaluate(id=>history.replaceState(null,'','/watch?v='+id),fixtureVideoIds[1]);
    await until(()=>av.closed()&&aw.closed(),'old canonical A video and PCM watches retired');
    markCanonicalB('after A old Watches retired');
    await staleGrantRejected(address,grant);
    // The only canonical test tab is A. A loading notification can carry
    // either the old or new tab URL; keep the observed event itself.
    const loadingFor=async()=> (await pageUpdateWorker.evaluate(()=>globalThis.__canonicalFixtureUpdates)).some(event=>event.status==='loading');
    let observedLoading=false;
    // Old scopes must end in either case. If Chrome reports loading, the
    // selection is retired as a document boundary; require the actual
    // toolbar gesture again before any new Watch can appear.
    const updates=await pageUpdateWorker.evaluate(()=>globalThis.__canonicalFixtureUpdates);
    t.diagnostic('Chrome A page update events: '+JSON.stringify(updates));
    if(await loadingFor()){
      observedLoading=true;
      assert.equal((await sourceList(address,'video')).sources.some(row=>row.playerId===1),false);
      const toolbar=await popupFor(browser,extension,a);
      const assignments=await toolbar.evaluate(async()=>(await chrome.runtime.sendMessage({type:'GET_STATUS'})).assignments);
      assert.equal(assignments[1].tabId,null,'loading must retire the selected capture');
      await assign(toolbar,1); await closePopup(toolbar);
      const grants=await controls(address);
      assert.equal(grants.list.sources.length,0,'reassignment never reissues the old grant'); grants.ws.close();
    }
    let fresh;
    try {
      fresh=await until(async()=>{
        const rows=(await sourceList(address,'video')).sources;
        return rows.find(row=>row.playerId===1&&row.youtubePageVideoId===fixtureVideoIds[1]
          &&row.generation!==av.source.generation);
      },'new canonical A page identity',20000);
    }catch(error){
      t.diagnostic('Canonical fixture trace: '+JSON.stringify(canonicalTrace));
      t.diagnostic('Canonical video: '+JSON.stringify(await a.$eval('video',v=>({page:location.href,src:v.currentSrc,paused:v.paused,time:v.currentTime,ready:v.readyState}))));
      t.diagnostic('Relay video rows: '+JSON.stringify((await sourceList(address,'video')).sources.map(({playerId,generation,youtubePageVideoId})=>({playerId,generation,youtubePageVideoId}))));
      t.diagnostic('Relay audio players: '+JSON.stringify((await sourceList(address,'audio')).sources.map(({playerId,generation})=>({playerId,generation}))));
      throw error;
    }
    markCanonicalB('after A new video ready',{loading:observedLoading});
    const newAV=await watch(address,'video',1);
    t.after(()=>newAV.ws.close());
    assert.equal(newAV.source.generation,fresh.generation);
    assert.notEqual(newAV.source.mediaIdentity,av.source.mediaIdentity);
    const actual=await a.$eval('video',v=>({marker:v.dataset.canonicalFixture,src:v.currentSrc,paused:v.paused,time:v.currentTime}));
    assert.equal(actual.marker,'original');
    assert.equal(actual.src,originalElement.src);
    assert.equal(actual.paused,false,'stale grant cannot pause the same element');
    assert.ok(actual.time>=originalElement.time,'no implicit seek on page rollover');
    const newAW=await until(()=>watch(address,'audio',1,{allowRebind:true}),'new canonical A PCM');
    t.after(()=>newAW.ws.close());
    assert.notEqual(newAW.source.generation,aw.source.generation);
    assert.equal(newAW.source.mediaIdentity,newAV.source.mediaIdentity);
    await Promise.all([
      until(()=>newAV.drain().some(raw=>videoEvidence(raw,1)),'new canonical A keyframe'),
      until(()=>newAW.drain().some(raw=>correctPcm(raw,1)),'new canonical A PCM frames'),
    ]);
    markCanonicalB('after A new PCM ready');
    // A query/fragment change preserving the exact page keeps the video
    // Watch alive; this is not a claim of continuous audio permission.
    await pageUpdateWorker.evaluate(()=>{globalThis.__canonicalFixtureUpdates.length=0});
    await a.evaluate(id=>history.replaceState(null,'','/watch?v='+id+'&t=2#fixture'),fixtureVideoIds[1]);
    newAV.drain();bv.drain();bw.drain();
    await wait(1000);
    const videoRows=(await sourceList(address,'video')).sources;
    const sameIdLoading=await loadingFor();
    if(sameIdLoading){
      await until(()=>newAV.closed(),'same-ID Chrome loading retires A explicitly');
      assert.equal((await sourceList(address,'video')).sources.some(row=>row.playerId===1),false);
      const toolbar=await popupFor(browser,extension,a);
      const assignments=await toolbar.evaluate(async()=>(await chrome.runtime.sendMessage({type:'GET_STATUS'})).assignments);
      assert.equal(assignments[1].tabId,null);
      await assign(toolbar,1);await closePopup(toolbar);
      const replacement=await until(()=>watch(address,'video',1,{allowRebind:true}),'same-ID explicitly reassigned video');t.after(()=>replacement.ws.close());
      assert.notEqual(replacement.source.generation,newAV.source.generation);
      assert.equal(replacement.source.youtubePageVideoId,fixtureVideoIds[1]);
      await until(()=>replacement.drain().some(raw=>videoEvidence(raw,1)),'same-ID explicit reassignment keyframe');
    } else {
      assert.equal(videoRows.find(row=>row.playerId===1)?.generation,newAV.source.generation);
      assert.equal(newAV.closed(),false);
      await until(()=>newAV.drain().some(raw=>videoEvidence(raw,1)),'same-ID A continuing keyframe');
    }
    assert.equal(videoRows.find(row=>row.playerId===2)?.generation,bv.source.generation);
    assert.equal(bv.closed(),false);
    const bAudio=(await sourceList(address,'audio')).sources.find(row=>row.playerId===2);
    markCanonicalB('after A same-ID query change',{loading:sameIdLoading,listedGeneration:bAudio?.generation??null});
    assert.equal(bAudio?.generation,bw.source.generation,'independent B audio generation');
    assert.equal(bw.closed(),false);
    await Promise.all([
      until(()=>bv.drain().some(raw=>videoEvidence(raw,2)),'unchanged B keyframe'),
      until(()=>bw.drain().some(raw=>correctPcm(raw,2)),'unchanged B PCM'),
    ]);
    assert.equal(netA.created.size,0);assert.equal(netB.created.size,0);
    assert.deepEqual(canonicalErrors,[]);
    t.diagnostic(`Synthetic canonical origin (no external network): old A video/audio/grant retired, new ID and same element; Chrome loading boundary new-ID=${observedLoading} same-ID=${sameIdLoading}; explicit reassignment only after loading. B video/PCM stayed independent.`);

    return;
  }
  if(assignmentGrantProbe){
    const [av,bv]=await dualEvidence(t,address,null,'combined B assignment');
    const c=await until(async()=>{
      const candidate=await controls(address);
      if(candidate.list.sources.length!==1||!candidate.list.sources[0].playback){
        candidate.ws.close();return null;
      }
      return candidate;
    },'ordinary combined B playback grant');
    const row=c.list.sources[0]; c.ws.close();
    assert.equal(row.playerId,2);
    assert.equal(row.generation,bv.source.generation);
    assert.equal(row.rateAllowed,undefined);assert.equal(row.loopAllowed,undefined);
    assert.equal(await a.$eval('video',v=>v.paused),false);
    assert.equal(await b.$eval('video',v=>v.paused),false);
    // Browsing from A must offer a direct way to return to B's existing
    // assignment. Use the real toolbar action, not a background test call.
    const toolbar = await popupFor(browser, extension, a);
    const focus = await toolbar.evaluate(async () => {
      const rows = (await chrome.runtime.sendMessage({type:'GET_STATUS'})).assignments;
      const buttons = [...document.querySelectorAll('.bp-deck-card__focus-tab')];
      return { visible: buttons.map(button => !button.hidden),
        captures: [rows[1].captureId, rows[2].captureId], bId: rows[2].tabId };
    });
    assert.deepEqual(focus.visible, [false,true,false,false]);
    const workerTarget = await browser.waitForTarget(t=>t.type()==='service_worker'
      && t.url()===`chrome-extension://${extension.id}/background.js`,{timeout:10000});
    const worker = await workerTarget.worker();
    const buttons = await toolbar.$$('.bp-deck-card__focus-tab');
    try { await buttons[1].click(); }
    catch(error) { if (!toolbar.isClosed()) throw error; }
    await until(async () => await worker.evaluate(async id => {
      const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
      return tab?.id === id;
    }, focus.bId), 'assigned B tab became active',10000);
    if (!toolbar.isClosed()) await closePopup(toolbar);
    const after = await worker.evaluate(() => [state.assignments[1].captureId, state.assignments[2].captureId]);
    assert.deepEqual(after, focus.captures);
    const unchanged = await controls(address);
    try {
      assert.equal(unchanged.list.sources.length, 1);
      assert.equal(unchanged.list.sources[0].token, row.token);
      assert.equal(unchanged.list.sources[0].generation, row.generation);
    } finally { unchanged.ws.close(); }
    assert.equal(av.closed(), false);assert.equal(bv.closed(), false);
    assert.equal(await a.$eval('video',v=>v.paused),false);
    assert.equal(await b.$eval('video',v=>v.paused),false);
    const command=async action=>{
      const socket=await controls(address);
      try{
        socket.ws.send(JSON.stringify({type:'video-control-v1',playerId:2,generation:row.generation,token:row.token,action}));
        assert.equal(JSON.parse((await socket.next()).data).status,'accepted');
      }finally{socket.ws.close();}
    };
    await command('pause');
    await until(()=>b.$eval('video',v=>v.paused),'B explicit pause');
    assert.equal(await a.$eval('video',v=>v.paused),false);
    await command('play');
    await until(()=>b.$eval('video',v=>!v.paused),'B explicit resume');
    assert.equal(await a.$eval('video',v=>v.paused),false);
    assert.equal(av.closed(),false);assert.equal(bv.closed(),false);
    assert.equal(netA.created.size,0);assert.equal(netB.created.size,0);
    t.diagnostic('Combined B assignment granted only ordinary controls; toolbar return to B preserved both capture identities and the grant; A ungranted, both played before explicit B pause/resume.');
    return;
  }
  if(loopProbe){
    // Give B explicit loop permission before binding the old audio scope.
    // Only the synthetic page seeks; the extension must not seek or play
    // at the wrap. Both fixture videos remain independently assigned.
    await b.bringToFront();
    await b.$eval('video',v=>{v.loop=false;v.currentTime=v.duration-16;});
    await b.waitForFunction(()=>{
      const v=document.querySelector('video');
      return !v.seeking&&!v.paused&&v.currentTime>v.duration-17;
    });
    popup=await popupFor(browser,extension,b);
    await popup.waitForSelector('#allow-native-loop',{visible:true});
    await popup.click('#allow-native-loop');
    await popup.waitForFunction(()=>document.querySelector('#playback-result').textContent.includes('許可しました'),{timeout:6000});
    await closePopup(popup);
    const readClock=async()=>{
      const c=await controls(address);
      try{return c.list.sources.find(x=>x.playerId===2&&x.loopAllowed===true&&x.playback);}
      finally{c.ws.close();}
    };
    const grant=await until(readClock,'B explicit loop grant and fresh clock');
    assert.equal(grant.playback.loop,false);
    const c=await controls(address);
    try{
      c.ws.send(JSON.stringify({type:'video-control-v1',playerId:2,
        generation:grant.generation,token:grant.token,action:'loop',loop:true}));
      assert.equal(JSON.parse((await c.next()).data).status,'accepted');
    }finally{c.ws.close();}
    const before=await until(async()=>{
      const row=await readClock();
      return row?.playback.loop===true&&row.playback.currentTime>row.playback.duration-17?row:null;
    },'fresh B loop clock before natural wrap');
    assert.equal(before.token,grant.token);
    assert.ok(Number.isSafeInteger(before.playback.seekEpoch));
    const [av,bv,aw,bw]=await dualEvidence(t,address,null,'before B natural EOF wrap');
    assert.equal(bv.source.generation,grant.generation);
    // Prove this is PCM near EOF, not queued audio from before the seek.
    await until(()=>bw.drain().some(raw=>pcmEvidence(raw,2)&&
      Number(Buffer.from(raw).readBigUInt64LE(8))/1e6>before.playback.duration-17),
      'B PCM near EOF',6000);
    const near=await b.$eval('video',v=>v.currentTime);
    assert.ok(near>before.playback.duration-17,'pre-wrap playhead was near EOF');
    await b.waitForFunction(()=>{
      const v=document.querySelector('video');
      return v.loop&&!v.paused&&!v.ended&&!v.seeking&&v.currentTime<4;
    },{timeout:20000});
    const observedWrap=performance.now();
    await until(()=>bw.closed(),'B old PCM Watch retires on natural wrap');
    const after=await until(async()=>{
      const row=await readClock();
      return row?.token===grant.token&&row.generation===grant.generation&&
        row.playback.loop===true&&!row.playback.seeking&&row.playback.currentTime<10?row:null;
    },'new playhead on same B video grant');
    assert.ok(after.playback.seekEpoch>before.playback.seekEpoch,'EOF wrap changes the exact grant seek epoch');
    const staleCommand=await controls(address);
    try{
      staleCommand.ws.send(JSON.stringify({type:'video-control-v1',playerId:2,
        generation:grant.generation,token:grant.token,action:'seek',time:45,
        expectedSeekEpoch:before.playback.seekEpoch}));
      assert.equal(JSON.parse((await staleCommand.next()).data).status,'unavailable');
      assert.ok(await b.$eval('video',v=>v.currentTime)<12,'pre-wrap command cannot jump the new playback');
    }finally{staleCommand.ws.close();}
    // A stale generation may not be rebound after looping.
    const stale=nativeSocket(address+'/audio-watch-v1');
    try{
      await stale.next();
      stale.ws.send(JSON.stringify({type:'audio-bind-v1',playerId:2,generation:bw.source.generation}));
      const reply=JSON.parse((await stale.next()).data);
      assert.equal(reply.type,'audio-ended-v1');
      assert.equal(reply.reason,'selection no longer available');
    }finally{stale.ws.close();}
    const fresh=await until(async()=>{
      const list=await sourceList(address,'audio');
      if(!list.sources.some(x=>x.playerId===2&&BigInt(x.generation)>BigInt(bw.source.generation)))return null;
      const tap=await watch(address,'audio',2,{allowRebind:true,pair:loopPairProbe});
      if(tap&&BigInt(tap.source.generation)<=BigInt(bw.source.generation)){
        tap.ws.close();return null;
      }
      return tap;
    },'B new PCM generation after wrap');
    t.after(()=>fresh.ws.close());
    const boundAfterWrapMs=performance.now()-observedWrap;
    assert.ok(BigInt(fresh.source.generation)>BigInt(bw.source.generation));
    assert.equal(fresh.source.mediaIdentity,bw.source.mediaIdentity);
    assert.equal(fresh.instance,bw.instance);
    const receipt=loopPairProbe?loopPairReceipt(2):null;
    const first=await until(()=>fresh.drain().map(raw=>{
      receipt?.accept(raw);
      const pcm=pcmEvidence(raw,2);
      return pcm?{...pcm,time:Number(Buffer.from(raw).readBigUInt64LE(8))/1e6}:null;
    }).find(x=>x&&x.time<15),'B fresh beginning PCM');
    if(loopPairProbe)assert.ok(first.rms>0.003,'nonperiodic B PCM after wrap');
    else assert.ok(first.hz>650&&first.hz<1150,'B tone after wrap');
    const videos=await sourceList(address,'video');
    for(const [i,tap] of [av,bv].entries()){
      assert.equal(videos.sources.find(x=>x.playerId===i+1)?.generation,tap.source.generation);
      assert.equal(tap.closed(),false);
    }
    const audios=await sourceList(address,'audio');
    assert.equal(audios.sources.find(x=>x.playerId===1)?.generation,aw.source.generation);
    assert.equal(aw.closed(),false);
    av.drain();bv.drain();aw.drain();
    await Promise.all([
      until(()=>av.drain().some(raw=>videoEvidence(raw,1)),'A continuing keyframe'),
      until(()=>bv.drain().some(raw=>videoEvidence(raw,2)),'B continuing keyframe'),
      until(()=>aw.drain().map(raw=>pcmEvidence(raw,1)).find(x=>x&&x.hz>200&&x.hz<650),'A continuing PCM'),
    ]);
    t.diagnostic('Natural B loop: '+JSON.stringify({before:near,after:after.playback.currentTime,
      firstPcm:first.time,seekEpochBefore:before.playback.seekEpoch,seekEpochAfter:after.playback.seekEpoch,staleCommandRejected:true,oldPcmRetired:true,staleBindRejected:true,sameVideoGrant:true,unaffectedA:true}));
    if(loopPairProbe){
      // The timed prefix begins at the first packet from the new bound
      // generation, not a convenient later segment or a restarted Watch.
      // This is read-only evidence; no native command is issued here.
      let independentA=true,aPcm=0,aVideo=0,bVideo=0,scopeValid=true;
      const drain=()=>{
        for(const raw of fresh.drain())receipt.accept(raw);
        aPcm+=aw.drain().filter(raw=>pcmEvidence(raw,1)).length;
        aVideo+=av.drain().filter(raw=>videoEvidence(raw,1)).length;
        bVideo+=bv.drain().filter(raw=>videoEvidence(raw,2)).length;
      };
      const start=performance.now();
      let nextClockCheck=start;
      while(performance.now()-start<35000){
        drain();
        if(aw.closed()||av.closed()||bv.closed())independentA=false;
        if(fresh.closed()){scopeValid=false;receipt.reject('scope retired');break;}
        // Identity/clock reads do not rebind the Watch.
        if(performance.now()>=nextClockCheck){
          const clock=await readClock();
          nextClockCheck=performance.now()+400;
          if(!clock||clock.token!==grant.token||clock.generation!==grant.generation||
            clock.playback.seekEpoch!==after.playback.seekEpoch||!clock.playback.loop||
            clock.playback.paused||clock.playback.seeking||clock.playback.ended){
            scopeValid=false;receipt.reject('clock changed');break;
          }
        }
        if(receipt.result().complete||receipt.result().fault)break;
        await wait(50);
      }
      drain();
      const endAudio=await sourceList(address,'audio'),endVideo=await sourceList(address,'video');
      const still=(list,player,tap)=>list.instance===tap.instance&&list.sources.some(row=>
        row.playerId===player&&row.generation===tap.source.generation&&row.mediaIdentity===tap.source.mediaIdentity);
      independentA&&=still(endAudio,1,aw)&&still(endVideo,1,av)&&!aw.closed()&&!av.closed()&&aPcm>0&&aVideo>0;
      scopeValid&&=still(endAudio,2,fresh)&&still(endVideo,2,bv)&&!fresh.closed()&&!bv.closed()&&bVideo>0;
      const endClock=await readClock();
      scopeValid&&=!!endClock&&endClock.token===grant.token&&endClock.generation===grant.generation&&
        endClock.playback.seekEpoch===after.playback.seekEpoch&&endClock.playback.loop&&
        !endClock.playback.paused&&!endClock.playback.seeking&&!endClock.playback.ended;
      const result=receipt.result();
      const {waveform,strictPairReady}=assessLoopPair(result,fingerprintReference[1],{
        boundAfterWrapMs,scopeValid,independentA
      });
      t.diagnostic('Natural loop post-seam pair '+JSON.stringify({
        boundAfterObservedWrapMs:Math.round(boundAfterWrapMs),firstSec:result.firstSec,
        sampleSeconds:result.sampleSeconds,packets:result.packets,fault:result.fault,
        complete:result.complete,scopeValid,independentA,aPcm,aVideo,bVideo,waveform,
        strictPairReady,acceptedCommandsAfterWrap:0
      }));
      // An incomplete Chrome receipt remains an explicit negative readiness
      // measurement rather than a manufactured pass.
    }
    return;
  }
  if(pauseProbe){
    // Grant only A. Finish toolbar/focus activity before binding the
    // watches, so the pause is the single deliberate playback change.
    const granted=await grantPlayer(browser,extension,a,address,1);
    const grant=granted.list.sources[0];
    granted.ws.close();
    await wait(800);
    const [av,bv,aw,bw]=await dualEvidence(t,address,null,'before A pause');
    assert.equal(av.source.generation,grant.generation);
    // Query the actual Agent's status for the synthetic, already-selected
    // streams. This is sender telemetry, not a decoded/presentation FPS.
    const monitor=nativeSocket(address);
    t.after(()=>monitor.ws.close());
    await until(()=>monitor.ws.readyState===WebSocket.OPEN,'status client open');
    monitor.ws.send(JSON.stringify({type:'hello',role:'client',protocolVersion:1}));
    assert.equal(JSON.parse((await monitor.next()).data).type,'hello-ack');
    const rateSnapshot=async()=>{
      monitor.drain();
      monitor.ws.send(JSON.stringify({type:'browser-port-control',command:'get-status'}));
      await wait(200);
      const messages=monitor.drain().filter(x=>typeof x==='string').map(x=>JSON.parse(x));
      const latest=messages.filter(x=>x.event==='browser-port-stats').at(-1);
      const A=latest?.players?.find(x=>x.playerId===1),B=latest?.players?.find(x=>x.playerId===2);
      return A&&B?{at:performance.now(),a:A.fps,b:B.fps,aBitrate:A.bitrate,bBitrate:B.bitrate,
        aChunks:A.videoChunks,bChunks:B.videoChunks}:null;
    };
    const rates=async(label,check)=>until(async()=>{
      const x=await rateSnapshot();
      return x&&check(x)?x:null;
    },label,6000);
    const activeRates=await rates('both actual sender rates measured',x=>x.a>0&&x.b>0);
    t.diagnostic('Actual Agent sender FPS before pause: '+JSON.stringify(activeRates));
    const fixedClock=async()=>{
      const c=await controls(address);
      try {
        assert.deepEqual(c.list.sources.map(x=>x.playerId),[1]);
        const row=c.list.sources[0];
        assert.equal(row.token,grant.token);
        assert.equal(row.generation,grant.generation);
        return row.playback;
      } finally {c.ws.close();}
    };
    const command=async action=>{
      const c=await controls(address);
      try {
        c.ws.send(JSON.stringify({type:'video-control-v1',playerId:1,
          generation:grant.generation,token:grant.token,action}));
        assert.equal(JSON.parse((await c.next()).data).status,'accepted',action);
      } finally {c.ws.close();}
    };
    const staleAudioBind=async()=>{
      const socket=nativeSocket(address+'/audio-watch-v1');
      try {
        const list=JSON.parse((await socket.next()).data);
        assert.equal(list.type,'audio-sources-v1');
        socket.ws.send(JSON.stringify({type:'audio-bind-v1',playerId:1,generation:aw.source.generation}));
        const end=JSON.parse((await socket.next()).data);
        assert.equal(end.type,'audio-ended-v1');
        assert.equal(end.reason,'selection no longer available');
      } finally {socket.ws.close();}
    };
    const assertVideoIdentity=async()=>{
      const list=await sourceList(address,'video');
      assert.equal(list.instance,av.instance);
      for(const [player,tap] of [[1,av],[2,bv]]){
        const row=list.sources.find(x=>x.playerId===player);
        assert.equal(row?.generation,tap.source.generation,'video generation '+player);
        assert.equal(row?.mediaIdentity,tap.source.mediaIdentity,'video media '+player);
        assert.equal(tap.closed(),false,'bound video '+player);
      }
    };
    const assertB=async()=>{
      const list=await sourceList(address,'audio');
      const row=list.sources.find(x=>x.playerId===2);
      assert.equal(row?.generation,bw.source.generation,'B independent audio generation');
      assert.equal(row?.mediaIdentity,bw.source.mediaIdentity);
      assert.equal(bw.closed(),false);
      await until(()=>bw.drain().some(raw=>pcmEvidence(raw,2)),'B continuing actual PCM',2000);
      assert.equal(await b.$eval('video',v=>v.paused),false);
    };
    assert.equal((await fixedClock())?.paused,false);
    await command('pause');
    await until(()=>a.$eval('video',v=>v.paused),'actual A paused');
    let position=await a.$eval('video',v=>v.currentTime);
    await until(()=>aw.closed(),'old A fixed PCM Watch ended');
    await staleAudioBind();
    // Sample over >2s, longer than the Agent's 750ms clock freshness
    // cutoff. Each report must be stationary at the actual DOM position
    // and fresh. A stale remembered playing status would fail.
    for(let i=0;i<4;i++){
      await wait(600);
      const clock=await until(async()=>{const x=await fixedClock();return x?.paused&&!x.seeking&&x;},'fresh paused A clock '+i,1500);
      assert.ok(clock.ageMs>=0&&clock.ageMs<750);
      assert.ok(Math.abs(clock.currentTime-position)<0.08,'stationary pause clock');
      assert.ok(Math.abs(await a.$eval('video',v=>v.currentTime)-position)<0.08);
      const list=await sourceList(address,'audio');
      assert.equal(list.sources.some(x=>x.playerId===1),false,'no fixed PCM while paused');
      await assertVideoIdentity();
      await assertB();
    }
    t.diagnostic('A stationary fresh playback clock for >2.4s; old audio rejected, both video and B PCM generations unchanged.');
    // Paused media need not imply zero *captured* frames: real Chromium
    // may still send repeated still pictures. Check the actual Agent's
    // received frame counter over three independent status intervals.
    const pausedRates=[];
    for(let i=0;i<4;i++){
      if(i>0)await wait(1000);
      pausedRates.push(await until(rateSnapshot,'paused sender stats '+i,3000));
    }
    const firstRate=pausedRates[0],lastRate=pausedRates.at(-1);
    const deltaA=lastRate.aChunks-firstRate.aChunks,deltaB=lastRate.bChunks-firstRate.bChunks;
    const elapsed=(lastRate.at-firstRate.at)/1000;
    const aggregate={actualA:deltaA/elapsed,actualB:deltaB/elapsed,snapshots:pausedRates};
    t.diagnostic('Actual Agent sender FPS during pause: '+JSON.stringify(aggregate));
    assert.ok(deltaA>=0&&deltaB>0,'actual B packets continue while A media is paused');
    assert.ok(pausedRates.every(x=>Number.isFinite(x.a)&&x.a>=0&&Number.isFinite(x.b)&&x.b>=0),
      'real sender reports measured values, not undefined/target fallback');
    if(deltaA===0){
      assert.equal(lastRate.a,0,'a genuinely idle sender must report zero');
      assert.equal(lastRate.aBitrate,0);
    }else{
      const meanA=pausedRates.slice(1).reduce((sum,x)=>sum+x.a,0)/3;
      assert.ok(Math.abs(meanA-aggregate.actualA)<=3,'reported rate tracks actual repeated still frames');
    }
    assert.ok(Math.abs(await a.$eval('video',v=>v.currentTime)-position)<0.08,'A media remains paused');
    await assertVideoIdentity();
    await assertB();
    // While the exact A grant is paused, simulate an independent user
    // seek away and back. The visible centisecond alone is unchanged.
    const prior=await until(async()=>{
      const x=await fixedClock();
      return x?.paused&&!x.seeking&&Number.isSafeInteger(x.seekEpoch)?x:null;
    },'paused cue baseline');
    const original=prior.currentTime;
    const away=Math.min(prior.duration-1,original+5);
    assert.ok(away>original+1);
    const pageSeek=async target=>{
      await a.$eval('video',(v,time)=>{v.currentTime=time;},target);
      await a.waitForFunction(time=>{
        const v=document.querySelector('video');
        return v.paused&&!v.seeking&&Math.abs(v.currentTime-time)<0.005;
      },{},target);
    };
    await pageSeek(away);
    await pageSeek(original);
    const returned=await until(async()=>{
      const x=await fixedClock();
      return x?.paused&&!x.seeking&&x.seekEpoch>prior.seekEpoch&&
        Math.abs(x.currentTime-original)<0.005?x:null;
    },'paused cue returned with newer seek epoch');
    const guardedCue=async(epoch,target,expected)=>{
      const c=await controls(address);
      try{
        c.ws.send(JSON.stringify({type:'video-control-v1',playerId:1,
          generation:grant.generation,token:grant.token,action:'seek',
          time:target,expectedSeekEpoch:epoch}));
        assert.equal(JSON.parse((await c.next()).data).status,expected);
      }finally{c.ws.close();}
    };
    const target=original+0.5;
    await guardedCue(prior.seekEpoch,target,'unavailable');
    assert.ok(Math.abs(await a.$eval('video',v=>v.currentTime)-original)<0.005);
    await guardedCue(returned.seekEpoch,target,'accepted');
    await a.waitForFunction(time=>{
      const v=document.querySelector('video');
      return v.paused&&!v.seeking&&Math.abs(v.currentTime-time)<0.005;
    },{},target);
    position=target;
    const corrected=await until(async()=>{
      const x=await fixedClock();
      return x?.paused&&!x.seeking&&x.seekEpoch>returned.seekEpoch&&
        Math.abs(x.currentTime-target)<0.005?x:null;
    },'fresh accepted guarded paused cue');
    t.diagnostic('Paused cue seek history: '+JSON.stringify({original,returned:returned.currentTime,
      target:corrected.currentTime,priorEpoch:prior.seekEpoch,returnedEpoch:returned.seekEpoch,
      correctedEpoch:corrected.seekEpoch,staleRejected:true,remainedPaused:true}));
    await assertVideoIdentity();
    await assertB();
    av.drain();
    assert.equal(corrected.guardedPlayV1,true,'both the extension and Agent advertise guarded Play');
    const guardedPlay=async(epoch,positionCs,expected)=>{
      const c=await controls(address);
      try{
        c.ws.send(JSON.stringify({type:'video-control-v1',playerId:1,
          generation:grant.generation,token:grant.token,action:'play',
          expectedSeekEpoch:epoch,expectedPausedPositionCs:positionCs}));
        assert.equal(JSON.parse((await c.next()).data).status,expected);
      }finally{c.ws.close();}
    };
    const positionCs=Math.round(corrected.currentTime*100);
    await guardedPlay(returned.seekEpoch,positionCs,'unavailable');
    await guardedPlay(corrected.seekEpoch,positionCs+1,'unavailable');
    assert.ok(await a.$eval('video',v=>v.paused),'stale epoch or position cannot resume media');
    await assertB();
    await guardedPlay(corrected.seekEpoch,positionCs,'accepted');
    await until(()=>a.$eval('video',v=>!v.paused),'actual A resumed');
    const moving=await until(async()=>{const x=await fixedClock();return x&&!x.paused&&!x.seeking&&x.currentTime>position+0.12&&x;},
      'fresh advancing A clock',5000);
    assert.ok(moving.currentTime>=position&&moving.ageMs<750);
    await until(async()=> (await sourceList(address,'audio')).sources.some(x=>x.playerId===1&&x.generation!==aw.source.generation),
      'new A fixed PCM scope',6000);
    const resumed=await watch(address,'audio',1);
    t.after(()=>resumed.ws.close());
    assert.notEqual(resumed.source.generation,aw.source.generation);
    assert.equal(resumed.source.mediaIdentity,aw.source.mediaIdentity);
    assert.equal(resumed.instance,aw.instance);
    await staleAudioBind();
    const pcm=await until(()=>resumed.drain().find(raw=>{
      const evidence=pcmEvidence(raw,1);
      if(!evidence) return false;
      const at=Number(Buffer.from(raw).readBigUInt64LE(8))/1e6;
      return evidence.hz>200&&evidence.hz<650&&at>=position-0.1&&at<position+8;
    }),'actual A PCM near resumed position',6000);
    assert.ok(pcm);
    await until(()=>av.drain().some(raw=>videoEvidence(raw,1)),'A original video Watch receives resumed keyframe',6000);
    await assertVideoIdentity();
    await assertB();
    assert.equal(netA.created.size,0);
    assert.equal(netB.created.size,0);
    const resumedRates=await rates('A sender rate returns after resume',x=>x.a>0&&x.b>0);
    t.diagnostic('Actual Agent sender FPS after resume: '+JSON.stringify(resumedRates));
    await assertVideoIdentity();
    await assertB();
    t.diagnostic('Actual A pause/resume passed: same grant/video/media, new scoped PCM at resumed time; B untouched.');
    if(pausePairProbe){
      // Legacy fixed Watch expires at 22s. Bind fresh, explicit 31s watches
      // after the guarded Play, and measure contiguous samples (not merely
      // wall time or packet counts). Never rebind during this measurement.
      resumed.ws.close();
      const taps=[];
      try {
        for(const [player,expected] of [[1,resumed.source],[2,bw.source]]){
          const tap=await watch(address,'audio',player,{pair:true});
          taps.push(tap);
          assert.equal(tap.source.generation,expected.generation);
          assert.equal(tap.source.mediaIdentity,expected.mediaIdentity);
        }
        const meters=[pcmContinuity(1),pcmContinuity(2)];
        const heard=[false,false];
        const drain=()=>taps.forEach((tap,i)=>tap.drain().forEach(raw=>{
          meters[i].accept(raw);
          if(!heard[i]){
            const pcm=pcmEvidence(raw,i+1);
            heard[i]=!!pcm&&(i===0?pcm.hz>200&&pcm.hz<650:pcm.hz>650&&pcm.hz<1150);
          }
        }));
        const started=performance.now();
        while(performance.now()-started<35000){
          drain();
          if(taps.every(tap=>tap.closed()))break;
          await wait(60);
        }
        drain();
        const list=await sourceList(address,'audio');
        const evidence=taps.map((tap,i)=>({player:i+1,...meters[i].stats(),closed:tap.closed(),
          sameGeneration:list.sources.find(x=>x.playerId===i+1)?.generation===tap.source.generation,
          heard:heard[i]}));
        const ready=evidence.every(row=>row.sameGeneration&&!row.closed&&row.longestSec>=31&&row.gaps===0&&row.heard);
        t.diagnostic('Guarded Play 35s paired PCM after resume: '+JSON.stringify(evidence));
        // This is a reproducible readiness diagnostic, not permission to
        // weaken the consumer's sample-clock guard when Chrome drops PCM.
        t.diagnostic('Guarded Play 31s pair-ready A/B: '+ready);
        assert.ok(evidence.every(row=>row.sameGeneration&&row.heard),'independent sources and expected PCM');
        const video=await sourceList(address,'video');
        for(const [player,tap] of [[1,av],[2,bv]]){
          assert.equal(video.sources.find(x=>x.playerId===player)?.generation,tap.source.generation);
        }
        assert.equal(await a.$eval('video',v=>v.paused),false);
        assert.equal(await b.$eval('video',v=>v.paused),false);
      }finally{taps.forEach(tap=>tap.ws.close());}
    }
    return;
  }
  if(videoReaderProbe||videoEncoderProbe){
    const event=videoEncoderProbe?'browserport-fixture-close-video-encoder':'browserport-fixture-end-video-reader';
    const requestLog=videoEncoderProbe?'[BrowserPort fixture] Closing configured video encoder':'[BrowserPort fixture] Canceling live video reader';
    const recoveryLog=videoEncoderProbe?'[BrowserPort] Video encoder failed; retrying current media once':'[BrowserPort] Video track reader ended; using DOM video capture';
    const [av,bv,aw,bw]=await dualEvidence(t,address,null,'before A video fault');
    let requested=0,recovered=0;
    a.on('console',m=>{
      if(m.text()===requestLog)requested++;
      if(m.text()===recoveryLog)recovered++;
    });
    await a.bringToFront();
    await a.evaluate(event=>document.dispatchEvent(new Event(event)),event);
    await until(()=>requested===1&&recovered===1&&av.closed(),'A video fault retired old Watch');
    await until(async()=> (await sourceList(address,'video')).sources.some(
      x=>x.playerId===1&&x.generation!==av.source.generation),'A fresh video generation');
    const again=await watch(address,'video',1);
    t.after(()=>again.ws.close());
    assert.notEqual(again.source.generation,av.source.generation);
    assert.equal(again.source.mediaIdentity,av.source.mediaIdentity);
    await until(()=>again.drain().some(raw=>videoEvidence(raw,1)),'A new independent video keyframe');
    assert.equal(bv.closed(),false);
    bv.drain();await until(()=>bv.drain().some(raw=>videoEvidence(raw,2)),'original B keyframe');
    for(const [tap,player] of [[aw,1],[bw,2]]){
      assert.equal(tap.closed(),false,'original PCM scope '+player);
      tap.drain();
      const pcm=await until(()=>tap.drain().map(raw=>pcmEvidence(raw,player)).find(Boolean),'original PCM '+player);
      assert.ok(player===1?pcm.hz>200&&pcm.hz<650:pcm.hz>650&&pcm.hz<1150);
      assert.equal((await sourceList(address,'audio')).sources.find(x=>x.playerId===player)?.generation,tap.source.generation);
    }
    if(videoEncoderProbe){
      // The second fault in the same media terminates only A video, not
      // the audio or the other deck, and does not start another retry.
      await a.evaluate(event=>document.dispatchEvent(new Event(event)),event);
      await until(()=>requested===2&&again.closed(),'A second encoder fault retires retry');
      for(let i=0;i<5;i++){
        assert.ok(!(await sourceList(address,'video')).sources.some(x=>x.playerId===1));
        assert.equal(bv.closed(),false);assert.equal(aw.closed(),false);assert.equal(bw.closed(),false);
        await new Promise(r=>setTimeout(r,200));
      }
      assert.equal(recovered,1,'bounded recovery');
    }
    assert.equal(netA.created.size,0);assert.equal(netB.created.size,0);
    t.diagnostic('A video fault: new video Watch/keyframe on same media, original A/B PCM and B video retained.');
    return;
  }
  if(audioTrackProbe){
    const [av,bv,aw,bw]=await dualEvidence(t,address,null,'before A capture audio replacement');
    let removed=false, added=false;
    a.on('console',m=>{
      if(m.text()==='[BrowserPort fixture] Removed audio still live') removed=true;
      if(m.text()==='[BrowserPort fixture] Added cloned audio track') added=true;
    });
    await a.evaluate(()=>document.dispatchEvent(new Event('browserport-fixture-remove-audio')));
    await until(()=>removed&&aw.closed(),'A retired the still-live removed track');
    const noA=async()=>!(await sourceList(address,'audio')).sources.some(x=>x.playerId===1);
    // Longer than the scope settle delay: the old live source may not
    // reappear, even though the same video keeps playing.
    for(let i=0;i<8;i++){
      assert.ok(await noA(),'old audio must not republish while track absent');
      assert.equal(av.closed(),false); assert.equal(bv.closed(),false);
      assert.equal(bw.closed(),false);
      await wait(100);
    }
    await a.evaluate(()=>document.dispatchEvent(new Event('browserport-fixture-restore-audio')));
    await until(async()=>added&&(await sourceList(address,'audio')).sources
      .some(x=>x.playerId===1&&x.generation!==aw.source.generation),'A new fixed audio generation');
    const again=await watch(address,'audio',1);
    t.after(()=>again.ws.close());
    assert.notEqual(again.source.generation,aw.source.generation);
    assert.equal(again.source.mediaIdentity,aw.source.mediaIdentity);
    const pcm=await until(()=>again.drain().map(raw=>pcmEvidence(raw,1)).find(Boolean),'replacement A PCM');
    assert.ok(pcm.hz>200&&pcm.hz<650);
    for(const [tap,player] of [[av,1],[bv,2]]){
      assert.equal(tap.closed(),false);
      tap.drain();
      await until(()=>tap.drain().some(raw=>videoEvidence(raw,player)),'original video deck '+player);
    }
    assert.equal(bw.closed(),false);
    bw.drain();
    const other=await until(()=>bw.drain().map(raw=>pcmEvidence(raw,2)).find(Boolean),'original B PCM');
    assert.ok(other.hz>650&&other.hz<1150);
    assert.equal(netA.created.size,0);assert.equal(netB.created.size,0);
    t.diagnostic('Removed live A audio track never republished; new exact A PCM scope after replacement, original A/B video and B PCM retained.');
    return;
  }
  if(readerProbe){
    const label=readerStall?'stall':'cancellation';
    const before=await dualEvidence(t,address,null,'before reader '+label);
    const [av,bv,aw,bw]=before;
    let requested=false, retired=false;
    a.on('console',m=>{
      const marker=readerStall?'Real PCM read held':'Canceling live PCM reader';
      const reason=readerStall?'track-reader-stalled':'track-reader-ended';
      if(m.text()==='[BrowserPort fixture] '+marker) requested=true;
      if(m.text()==='[BrowserPort] Audio watch retired: '+reason) retired=true;
    });
    await a.evaluate(()=>document.dispatchEvent(new Event('browserport-fixture-end-reader')));
    await until(()=>requested&&retired&&aw.closed(),'A reader '+label+' retired its previous watch');
    if(readerStall) await a.evaluate(()=>document.dispatchEvent(new Event('browserport-fixture-release-reader')));
    await until(async()=>{
      const list=await sourceList(address,'audio');
      return list.sources.some(x=>x.playerId===1 && x.generation!==aw.source.generation);
    },'replacement A PCM generation');
    const again=await watch(address,'audio',1);
    t.after(()=>again.ws.close());
    assert.notEqual(again.source.generation,aw.source.generation);
    assert.equal(again.source.mediaIdentity,aw.source.mediaIdentity);
    const newPcm=await until(()=>again.drain().map(raw=>pcmEvidence(raw,1)).find(Boolean),'replacement A PCM');
    assert.ok(newPcm.hz>200&&newPcm.hz<650,'same A tone after restart');
    for(const [tap,player] of [[av,1],[bv,2]]){
      assert.equal(tap.closed(),false,'video watch survives for deck '+player);
      tap.drain();
      await until(()=>tap.drain().some(raw=>videoEvidence(raw,player)),'continuing video for deck '+player);
    }
    // B audio is independently clock-checked, so retain its strict scope
    // for this trial rather than accepting another B watch.
    assert.equal(bw.closed(),false,'B original PCM scope remains');
    bw.drain();
    const bPcm=await until(()=>bw.drain().map(raw=>pcmEvidence(raw,2)).find(Boolean),'continuing original B PCM');
    assert.ok(bPcm.hz>650&&bPcm.hz<1150);
    t.diagnostic('Real reader '+label+': A fresh PCM watch on the same media, A/B original video and B original PCM continued.');
    return;
  }
  if(clockProbe){
    // Measure the original two playing documents before any settings,
    // seek, replacement or navigation. The only action in phase two is
    // activation, and no new browser document is required for the probe.
    const retirements=[[],[]], clockFaults=[[],[]];
    for(const [i,page] of [a,b].entries()){
      page.on('console',m=>{
        const match=/^\[BrowserPort\] Audio watch retired: ([a-z-]+)$/.exec(m.text());
        if(match && retirements[i].length<32) retirements[i].push(match[1]);
        const fault=/^\[BrowserPort\] Audio clock fault: (track|webaudio|unknown) (duplicate|backward|long-interval|short-interval|cumulative-drift|invalid-source-clock) (discarded|no-discard-reported|unavailable)$/.exec(m.text());
        if(fault && clockFaults[i].length<32) clockFaults[i].push(fault.slice(1));
      });
    }
    function reportFingerprints(requireCalibration){
      if(!fingerprintProbe) return;
      const summary=fingerprintPairs.map((pairs,i)=>[...pairs,...rejectedPairs[i]].map(pair=>{
        const analyzed=analyzeFixturePair(fingerprintReference[i],pair);
        // Different seeded audio on A/B: refuse an ambiguous cross-deck
        // match even if its timestamp might appear plausible.
        if(analyzed.category!=='inconclusive'&&
           (locateFixtureFrame(fingerprintReference[1-i],pair.before)
            ||locateFixtureFrame(fingerprintReference[1-i],pair.after)
            ||(pair.anchor&&locateFixtureFrame(fingerprintReference[1-i],pair.anchor)))){
          return {kind:pair.kind,category:'inconclusive'};
        }
        return {kind:pair.kind,...analyzed};
      }));
      t.diagnostic('Fixture waveform evidence A/B: '+JSON.stringify(summary));
      if(requireCalibration){
        assert.ok(summary.every(deck=>deck.some(row=>row.kind==='calibration'&&row.category==='contiguous')),
          'both raw PCM paths must match their own known decoded fixture before classifying faults');
      }
      return summary;
    }
    if(dropProbe){
      // Drop exactly one actual already-extracted AudioData buffer on A
      // after explicit fixed watches have observed both independent sources.
      const aw=await until(()=>watch(address,'audio',1,{allowRebind:true}),'drop A audio');
      const bw=await until(()=>watch(address,'audio',2,{allowRebind:true}),'drop B audio');
      try {
        for(const [i,tap] of [aw,bw].entries()){
          await until(()=>tap.drain().some(raw=>pcmEvidence(raw,i+1)), 'drop non-silent PCM '+(i+1));
        }
        const initial=await sourceList(address,'audio');
        assert.equal(aw.closed(),false,'A exact fixed watch live before the deliberate drop');
        assert.equal(bw.closed(),false,'B exact fixed watch live before the deliberate drop');
        assert.equal(initial.sources.find(row=>row.playerId===1)?.generation,aw.source.generation);
        assert.equal(initial.sources.find(row=>row.playerId===2)?.generation,bw.source.generation);
        await a.evaluate(()=>document.dispatchEvent(new Event('browserport-fixture-drop-pcm')));
        await until(()=>droppedPcm[0].length===1&&aw.closed(),'dropped whole A buffer retired initial watch');
        const summary=reportFingerprints(true);
        const missing=droppedPcm[0][0];
        assert.ok(missing.frames>=512&&missing.rate===48000);
        assert.ok(summary[0].some(row=>row.kind==='long-interval'
          &&row.category==='pcm-clock-gap-agree'
          &&Math.abs(row.pcmGapMs-missing.frames*1000/missing.rate)<=2),
          'actual decoded waveform and clock must confirm the discarded buffer');
        assert.equal(bw.closed(),false,'B original fixed generation remains');
        const list=await sourceList(address,'audio');
        assert.equal(list.sources.find(row=>row.playerId===2)?.generation,bw.source.generation);
        t.diagnostic('Deliberate whole PCM buffer drop retired only A: '+JSON.stringify(missing));
      }finally{aw.ws.close();bw.ws.close();}
      return;
    }
    const boundedFocus=async i=>{
      let timeout;
      try {
        await Promise.race([(i%2===0?a:b).bringToFront(),
          new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('Tab activation timed out')),4000);})]);
      } finally {clearTimeout(timeout);}
      if(longWaveformFocus){
        const [target,other]=i%2===0?[a,b]:[b,a];
        const [targetState,otherState]=await Promise.all(
          [target,other].map(page=>page.evaluate(()=>document.visibilityState)));
        return {target:i%2===0?'A':'B',targetVisible:targetState==='visible',
          otherHidden:otherState==='hidden'};
      }
    };
    // Extended runs use one fixed Watch per deck, never rebind on loss.
    // The comparative focus arm alternates active tabs throughout that Watch.
    const trials=longWaveformFocus
      ? [['Four A/B tab focus changes across '+audioProbeSeconds+'s',boundedFocus]]
      : audioProbeSeconds===67
      ? [['Stationary foreground B',null]]
      : [['Stationary foreground B',null],['Four A/B tab focus changes',boundedFocus]];
    for(const [label,focus] of trials){
      if(focus===null||longWaveformFocus){
        // Startup is itself an experimental outcome. Keep the default
        // transport acceptance strict and record a bounded no-start result.
        const deadline=Date.now()+12_000;
        let players=[];
        do {
          players=(await sourceList(address,'audio')).sources.map(source=>source.playerId);
          if(players.includes(1)&&players.includes(2)) break;
          await wait(50);
        } while(Date.now()<deadline);
        if(!(players.includes(1)&&players.includes(2))){
          const expected=['webaudio','worklet'].includes(audioProbePath)?'webaudio':'track';
          assert.ok(audioPaths.every(p=>p[0]===expected),'both trial paths must have started');
          t.diagnostic('Audio probe startup unavailable: '+JSON.stringify({profile:audioProbePath,players,paths:audioPaths,graph:audioGraph,clockFaults}));
          if(waveformClockProbe)t.diagnostic(label+' clock + waveform readiness: false (startup unavailable)');
          reportFingerprints(false);
          return;
        }
      }
      if(waveformClockProbe){
        try{
          await until(async()=> (await sourceList(address,'audio')).sources.length===2,label+' A/B audio sources');
        }catch(error){
          t.diagnostic(label+' experimental source unavailable: '+JSON.stringify({paths:audioPaths,graph:audioGraph,clockFaults}));
          t.diagnostic(label+' clock + waveform readiness: false (source unavailable)');
          return;
        }
      }else await until(async()=> (await sourceList(address,'audio')).sources.length===2,label+' A/B audio sources');
      [...retirements,...clockFaults].forEach(x=>x.length=0);
      await measureFixedAudio(t,address,label,focus,fingerprintReference,rateReference);
      t.diagnostic(label+' retirements (A/B): '+JSON.stringify(retirements));
      t.diagnostic(label+' clock fault path/category/discard evidence (A/B): '+JSON.stringify(clockFaults));
    }
    const expectedPath=['webaudio','worklet'].includes(audioProbePath) ? 'webaudio' : 'track';
    assert.ok(audioPaths.every(p=>p[0]===expectedPath),'both decks used the expected initial path: '+JSON.stringify(audioPaths));
    if(expectedPath==='webaudio') assert.ok(audioPaths.every(p=>p.every(mode=>mode==='webaudio')));
    t.diagnostic('Observed capture paths: '+JSON.stringify({profile:audioProbePath,decks:audioPaths}));
    reportFingerprints(true);
    t.diagnostic('Audio probe completed: '+audioProbePath+' clock='+clockVariant);
    return;
  }

  let w=await dualEvidence(t,address,null,'extension-owned');
  assert.equal(netA.created.size,0,'A has no page relay socket');
  assert.equal(netB.created.size,0,'B has no page relay socket');
  let c=await grantPlayer(browser,extension,b,address,2);
  let grant=c.list.sources[0]; c.ws.close();

  // Live capture must survive switching transports without a fresh toolbar
  // assignment or recapturing the still-playing audio element. Each socket
  // change invalidates all previous watches and control grants.
  popup=await popupFor(browser,extension,b);
  await configure(popup,address,{relay:false});
  await closePopup(popup);
  w=await dualEvidence(t,address,w,'extension-owned -> direct');
  await until(()=>netA.open.size===1&&netB.open.size===1,'actual direct page handshakes');
  await staleGrantRejected(address,grant);
  assert.equal(await b.$eval('video',v=>v.paused),false);
  assert.equal(await a.$eval('video',v=>v.paused),false);

  c=await grantPlayer(browser,extension,b,address,2);
  grant=c.list.sources[0]; c.ws.close();
  const directA=[...netA.open][0], directB=[...netB.open][0];
  popup=await popupFor(browser,extension,b);
  await configure(popup,address,{relay:false,bitrate:500_000});
  await closePopup(popup);
  w=await dualEvidence(t,address,w,'bitrate 1M -> 500k');
  await until(()=>netA.closed.has(directA)&&netB.closed.has(directB)
    &&netA.open.size===1&&netB.open.size===1,'direct sockets replaced after encoder change');
  await staleGrantRejected(address,grant);

  c=await grantPlayer(browser,extension,b,address,2);
  grant=c.list.sources[0]; c.ws.close();
  const secondA=[...netA.open][0], secondB=[...netB.open][0];
  popup=await popupFor(browser,extension,b);
  await configure(popup,address,{relay:true,bitrate:500_000});
  await closePopup(popup);
  w=await dualEvidence(t,address,w,'direct -> extension-owned');
  await until(()=>netA.closed.has(secondA)&&netB.closed.has(secondB)
    &&netA.open.size===0&&netB.open.size===0,'direct page sockets retired');
  await staleGrantRejected(address,grant);
  assert.equal(await b.$eval('video',v=>v.paused),false);
  assert.equal(await a.$eval('video',v=>v.paused),false);
  t.diagnostic('Real direct page handshakes and both transport transitions confirmed; all old grants rejected.');

  // Replacing only the resource of the existing HTMLVideoElement is
  // distinct from a navigation. Capture remains assigned to this document,
  // but old video/audio watches and control consent must not transfer.
  c=await grantPlayer(browser,extension,a,address,1);
  const oldResourceGrant=c.list.sources[0]; c.ws.close();
  await a.bringToFront();
  // Establish the observation after the toolbar/focus and previous relay
  // change, not while the background tab's audio clock is settling.
  // Preserve exact B media identity across that earlier transition.
  await wait(800);
  const before=await Promise.all([watch(address,'video',1),watch(address,'video',2),
    watch(address,'audio',1),watch(address,'audio',2)]);
  t.after(()=>before.forEach(x=>x.ws.close()));
  const [beforeAV,beforeBV,beforeAW,beforeBW]=before;
  assert.equal(beforeAV.source.generation,oldResourceGrant.generation);
  assert.equal(beforeBV.source.mediaIdentity,w[1].source.mediaIdentity);
  assert.equal(beforeBW.source.mediaIdentity,w[3].source.mediaIdentity);
  await Promise.all([
    until(()=>beforeBV.drain().some(raw=>videoEvidence(raw,2)),'B baseline keyframe'),
    until(()=>beforeBW.drain().map(raw=>pcmEvidence(raw,2)).find(Boolean),'B baseline PCM'),
  ]);
  t.diagnostic('B before resource change: audio generation '+w[3].source.generation+' -> '+beforeBW.source.generation
    +'; clock retirements '+JSON.stringify(bAudioRetirements));
  bAudioRetirements.length=0;
  await a.$eval('video',(v,src)=>{
    v.dataset.originalFixture='same-element';
    v.src=src;
  },web+'/B.mp4');
  await a.click('#start');
  await a.waitForFunction(src=>{
    const v=document.querySelector('video');
    return v.dataset.originalFixture==='same-element' && v.currentSrc===src
      && !v.paused && v.readyState>=2;
  },{},web+'/B.mp4');
  await until(()=>beforeAV.closed()&&beforeAW.closed(),'A old resource watches retired');
  await until(async()=>{
    const lists=await Promise.all(['video','audio'].map(kind=>sourceList(address,kind)));
    return lists.every((list,i)=>{
      const source=list.sources.find(x=>x.playerId===1);
      return source && source.generation!==[beforeAV,beforeAW][i].source.generation
        && source.mediaIdentity!==[beforeAV,beforeAW][i].source.mediaIdentity;
    });
  },'recaptured A replacement resource',20000);
  const resourceA=await Promise.all([watch(address,'video',1),watch(address,'audio',1)]);
  t.after(()=>resourceA.forEach(x=>x.ws.close()));
  assert.ok(resourceA[0].source.mediaIdentity);
  assert.equal(resourceA[0].source.mediaIdentity,resourceA[1].source.mediaIdentity);
  assert.notEqual(resourceA[0].source.mediaIdentity,beforeBV.source.mediaIdentity);
  const replacementEvidence=await Promise.all([
    until(()=>resourceA[0].drain().some(raw=>videoEvidence(raw,1)),'A replacement keyframe'),
    until(()=>resourceA[1].drain().map(raw=>pcmEvidence(raw,1)).find(Boolean),'A replacement PCM'),
  ]);
  assert.ok(replacementEvidence[1].hz>650&&replacementEvidence[1].hz<1150,
    'A now carries the replacement 880Hz resource');
  await staleGrantRejected(address,oldResourceGrant);
  assert.equal(await a.$eval('video',v=>v.paused),false,'old resource grant cannot pause replacement');
  for(const [i,kind] of ['video','audio'].entries()){
    const before=[beforeBV,beforeBW][i].source;
    const list=await sourceList(address,kind);
    const sameB=list.sources.find(x=>x.playerId===2);
    assert.equal(sameB.generation,before.generation,'B '+kind+' generation after A resource replacement; diagnostics '+JSON.stringify(bAudioRetirements));
    assert.equal(sameB.mediaIdentity,before.mediaIdentity,'B '+kind+' identity after A resource replacement');
  }
  assert.equal(beforeBV.closed(),false);
  assert.equal(beforeBW.closed(),false);
  beforeBV.drain(); beforeBW.drain();
  await Promise.all([
    until(()=>beforeBV.drain().some(raw=>videoEvidence(raw,2)),'B continuing keyframe'),
    until(()=>beforeBW.drain().map(raw=>pcmEvidence(raw,2)).find(Boolean),'B continuing PCM'),
  ]);
  t.diagnostic('Real same-element A resource replacement: new A video/PCM identity, old native permission rejected, B original watches continued.');
  w=[resourceA[0],beforeBV,resourceA[1],beforeBW];

  // Isolate this from B's intentional seek below, which can itself retire
  // and republish an audio scope while the playback clock settles.
  const [originalAV,originalBV,originalAW,originalBW]=w;
  bAudioRetirements.length=0;
  let navigationAudioRebound=false;
  c=await grantPlayer(browser,extension,a,address,1);
  const oldA=c.list.sources[0]; c.ws.close();
  await a.bringToFront();
  await a.goto(web+'/B?new-document');
  await a.click('#start');
  await a.waitForFunction(()=>{const v=document.querySelector('video');return !v.paused&&v.readyState>=2});
  await until(()=>originalAV.closed()&&originalAW.closed(),'A old document watches retired');
  await until(async()=>{
    const lists=await Promise.all(['video','audio'].map(kind=>sourceList(address,kind)));
    return lists.every(x=>x.sources.length===1&&x.sources[0].playerId===2);
  },'new document has no implicit A capture');
  await staleGrantRejected(address,oldA);
  assert.equal(await a.$eval('video',v=>v.paused),false,'old A pause cannot affect new document');

  // Even with identical media bytes, two explicit toolbar assignments
  // have independent media identities and fresh A generations.
  popup=await popupFor(browser,extension,a);
  await assign(popup,1);
  await closePopup(popup);
  await until(async()=>{
    const lists=await Promise.all(['video','audio'].map(kind=>sourceList(address,kind)));
    return lists.every(x=>x.sources.length===2);
  },'new document captured only after explicit toolbar action',20000);
  const newAV=await watch(address,'video',1);
  t.after(()=>newAV.ws.close());
  // Listing and binding are separate: a newly assigned document can
  // briefly retire PCM while its clock settles. Wait only at this explicit
  // reassignment boundary. Do not retry or stitch an established watch.
  let audioBindRetries=0;
  const newAW=await until(async()=>{
    const tap=await watch(address,'audio',1,{allowRebind:true});
    if(!tap) audioBindRetries++;
    return tap;
  },'new document A PCM scope bind');
  const newA=[newAV,newAW];
  t.after(()=>newAW.ws.close());
  t.diagnostic('New document A audio bind retries while scope unavailable: '+audioBindRetries);
  assert.notEqual(newA[0].source.generation,originalAV.source.generation);
  assert.notEqual(newA[1].source.generation,originalAW.source.generation);
  assert.equal(newA[0].source.mediaIdentity,newA[1].source.mediaIdentity);
  assert.notEqual(newA[0].source.mediaIdentity,originalBV.source.mediaIdentity);
  const results=await Promise.all([
    until(()=>newA[0].drain().some(raw=>videoEvidence(raw,1)),'new document A keyframe'),
    until(()=>newA[1].drain().map(raw=>pcmEvidence(raw,1)).find(Boolean),'new document A PCM'),
  ]);
  assert.ok(results[1].hz>650&&results[1].hz<1150,'A now contains the newly selected 880Hz clip');
  for(const [i,kind] of ['video','audio'].entries()){
    const before=[originalBV,originalBW][i].source;
    const list=await sourceList(address,kind);
    const sameB=list.sources.find(x=>x.playerId===2);
    t.diagnostic(`B ${kind}: generation ${before.generation} -> ${sameB.generation}, same media identity ${sameB.mediaIdentity===before.mediaIdentity}`);
    assert.equal(sameB.mediaIdentity,before.mediaIdentity,'B '+kind+' media identity after A navigation');
    if(kind==='audio' && sameB.generation!==before.generation){
      // A continuous capture is not promised across a measured clock
      // fault. Prove explicit retirement and the same B media; never
      // accept a reconnect, source change, or unknown retirement here.
      await until(()=>originalBW.closed(),'B invalid-clock watch retired');
      const clockFaults=['[BrowserPort] Audio watch retired: sample-clock-discontinuity',
        '[BrowserPort] Audio watch retired: media-clock-anchor'];
      assert.ok(bAudioRetirements.length && bAudioRetirements.every(reason=>clockFaults.includes(reason)),
        'B audio generation changed without a clock-only explanation: '+JSON.stringify(bAudioRetirements));
      navigationAudioRebound=true;
      t.diagnostic('B audio re-bound after clock retirement, not continuous: '+JSON.stringify(bAudioRetirements));
    } else {
      assert.equal(sameB.generation,before.generation,'B '+kind+' generation after A navigation');
    }
  }
  const afterB=await Promise.all([watch(address,'video',2),watch(address,'audio',2)]);
  t.after(()=>afterB.forEach(x=>x.ws.close()));
  await Promise.all([
    until(()=>afterB[0].drain().some(raw=>videoEvidence(raw,2)),'unchanged B keyframe after A navigation'),
    until(()=>afterB[1].drain().map(raw=>pcmEvidence(raw,2)).find(Boolean),'unchanged B audio after A navigation'),
  ]);
  await staleGrantRejected(address,oldA);
  t.diagnostic('Real A navigation: stale permissions rejected before/after explicit reassignment; B video unchanged, B audio '+(navigationAudioRebound?'retired and rebound':'unchanged')+'; A/B PCM and keyframes delivered.');

  const [av,aw]=newA;
  independenceMark('A','baseline before B grant',{generation:aw.source.generation,closed:aw.closed(),end:aw.endNotice()});
  c=await grantPlayer(browser,extension,b,address,2);
  independenceMark('A','after B ordinary grant',{closed:aw.closed(),end:aw.endNotice()});
  grant=c.list.sources[0];
  const aBefore=await a.$eval('video',v=>v.currentTime);
  c.ws.send(JSON.stringify({type:'video-control-v1',playerId:2,generation:grant.generation,token:grant.token,action:'seek',time:60}));
  assert.equal(JSON.parse((await c.next()).data).status,'accepted'); c.ws.close();
  await b.waitForFunction(()=>document.querySelector('video').currentTime>=59.5,{timeout:6000});
  await until(async()=>{
    const read=await controls(address);
    try {
      const row=read.list.sources.find(x=>x.playerId===2&&x.generation===grant.generation&&x.token===grant.token);
      return row?.playback && !row.playback.seeking && row.playback.currentTime>=59.5;
    } finally { read.ws.close(); }
  },'fresh exact B playback clock after seek');
  const aAfter=await a.$eval('video',v=>v.currentTime);
  const drift=Math.abs(aAfter-aBefore);
  assert.ok(Math.min(drift,90-drift)<6,'A must not follow B seek');

  // Verify the audio discontinuity/restart before revoking or stopping
  // anything. Otherwise a B audio failure after stopping A is ambiguous.
  const originalSeekAudio=afterB[1];
  await until(()=>originalSeekAudio.closed(),'pre-seek B audio watch closed');
  const postSeek=await until(async()=>{
    const list=await sourceList(address,'audio');
    return list.sources.find(x=>x.playerId===2 && x.generation!==originalSeekAudio.source.generation);
  },'fresh B audio source after seek');
  assert.equal(postSeek.mediaIdentity,originalSeekAudio.source.mediaIdentity,'B seek retains the media identity');
  const seekAudio=await watch(address,'audio',2);
  t.after(()=>seekAudio.ws.close());
  assert.notEqual(seekAudio.source.generation,originalSeekAudio.source.generation);
  assert.equal(seekAudio.source.mediaIdentity,originalSeekAudio.source.mediaIdentity);
  await until(()=>seekAudio.drain().some(raw=>{
    const pcm=pcmEvidence(raw,2);
    if(!pcm) return false;
    const position=Buffer.from(raw).readBigUInt64LE(8);
    return position>=59_500_000n && position<72_000_000n && pcm.hz>650 && pcm.hz<1150;
  }),'B audio from the new playhead before A retirement');
  t.diagnostic('B seek retired its previous PCM watch and delivered the same clip near the new playhead before stopping A.');
  independenceMark('A','after B seek and PCM recovery',{closed:aw.closed(),end:aw.endNotice()});

  // Exercise rate consent while the same two actual assigned tabs and
  // their independently observed PCM/video generations are still live.
  // This deliberately reuses the already-established fixture instead of
  // starting a second Chrome process after the long acceptance run.
  t.diagnostic('Rate fixture: old B playback permission must deny rate.');
  const sendRate = async (row, rate) => {
    const socket = await controls(address);
    try {
      socket.ws.send(JSON.stringify({type:'video-control-v1',playerId:row.playerId,
        generation:row.generation,token:row.token,action:'rate',rate}));
      return JSON.parse((await socket.next()).data).status;
    } finally { socket.ws.close(); }
  };
  assert.equal(grant.rateAllowed,undefined);
  assert.notEqual(await sendRate(grant,1.04),'accepted');
  independenceMark('A','after unauthorized B rate rejected',{closed:aw.closed(),end:aw.endNotice()});
  popup=await popupFor(browser,extension,b);
  await popup.waitForSelector('#allow-native-rate',{visible:true});
  await popup.click('#allow-native-rate');
  await popup.waitForFunction(()=>document.querySelector('#playback-result').textContent.includes('許可しました'),{timeout:6000});
  await closePopup(popup);
  const rateGrant=await until(async()=>{
    const socket=await controls(address);
    try {
      return socket.list.sources.find(r=>r.playerId===2&&r.rateAllowed===true&&r.playback);
    } finally {socket.ws.close();}
  },'new explicit B rate permission');
  assert.notEqual(rateGrant.token,grant.token);
  assert.equal(rateGrant.generation,grant.generation);
  assert.notEqual(await sendRate(grant,1.04),'accepted','retired ordinary token');
  const videoBefore=(await sourceList(address,'video')).sources;
  const aAudioBefore=(await sourceList(address,'audio')).sources.find(x=>x.playerId===1);
  independenceMark('A','before authorized B rate command',{
    listedGeneration:aAudioBefore?.generation??null,closed:aw.closed(),end:aw.endNotice(),
    sameMedia:aAudioBefore?.mediaIdentity===aw.source.mediaIdentity,
    bSeekWatchClosed:seekAudio.closed(),
  });
  assert.ok(aAudioBefore,'A independent 1x PCM remains available');
  assert.equal(seekAudio.closed(),false,'B old 1x PCM watch is still live before speed command');
  const bTimeBefore=await b.$eval('video',v=>v.currentTime);
  t.diagnostic('Rate fixture: exact new B grant acquired; request 1.04x.');
  assert.equal(await sendRate(rateGrant,1.04),'accepted');
  await until(async()=>{
    const socket=await controls(address);
    try {
      const row=socket.list.sources.find(r=>r.playerId===2&&r.token===rateGrant.token);
      return row?.playback && Math.abs(row.playback.playbackRate-1.04)<0.001;
    } finally {socket.ws.close();}
  },'fresh B clock after accepted rate',6000);
  assert.ok(Math.abs(await b.$eval('video',v=>v.playbackRate)-1.04)<0.001);
  assert.equal(await a.$eval('video',v=>v.playbackRate),1);
  assert.equal(await b.$eval('video',v=>v.paused),false);
  assert.ok(Math.abs(await b.$eval('video',v=>v.currentTime)-bTimeBefore)<5,'rate never seeks');
  await until(()=>seekAudio.closed(),'B fixed-rate PCM retired');
  const whileRate=(await sourceList(address,'audio')).sources;
  assert.equal(whileRate.some(x=>x.playerId===2),false);
  independenceMark('A','while B rate changed',{
    listedGeneration:whileRate.find(x=>x.playerId===1)?.generation??null,
    closed:aw.closed(),end:aw.endNotice(),
  });
  assert.equal(whileRate.find(x=>x.playerId===1)?.generation,aAudioBefore.generation);
  const videoAfter=(await sourceList(address,'video')).sources;
  assert.deepEqual(videoAfter.map(x=>x.generation),videoBefore.map(x=>x.generation));
  t.diagnostic('Rate fixture: B actual speed 1.04x and original PCM retired; A and both video generations unchanged.');
  assert.equal(await sendRate(rateGrant,1),'accepted');
  await until(async()=>{
    const list=await sourceList(address,'audio');
    return list.sources.some(x=>x.playerId===2 && x.generation!==seekAudio.source.generation);
  },'B new 1x audio generation',6000);
  const speedRestored=await watch(address,'audio',2);
  t.after(()=>speedRestored.ws.close());
  await until(()=>speedRestored.drain().some(raw=>pcmEvidence(raw,2)),'B new PCM after rate returns to 1x');
  t.diagnostic('Actual B 1→1.04→1, ordinary/retired grant denied, A rate/video/PCM unchanged, B PCM rebound at 1x.');

  // Use the same actual assigned tab. The test page originally loops;
  // switch its local attribute off to exercise our explicit opt-in and
  // verify that revocation restores that original setting.
  await b.$eval('video', v=>{v.loop=false;});
  const sendLoop=async(row,loop)=>{
    const socket=await controls(address);
    try {
      socket.ws.send(JSON.stringify({type:'video-control-v1',playerId:row.playerId,
        generation:row.generation,token:row.token,action:'loop',loop}));
      return JSON.parse((await socket.next()).data).status;
    } finally {socket.ws.close();}
  };
  assert.notEqual(await sendLoop(rateGrant,true),'accepted','rate-only grant cannot enable loop');
  // Place the synthetic fixture near EOF before reviewing the new grant.
  // A test seek can cause encoder replacement; do not transfer its token.
  await b.bringToFront();
  await b.$eval('video',v=>{v.currentTime=v.duration-12;});
  await b.click('#start');
  await b.waitForFunction(()=>{const v=document.querySelector('video');return !v.seeking&&!v.paused&&v.currentTime>v.duration-13;},{timeout:6000});
  popup=await popupFor(browser,extension,b);
  await popup.waitForSelector('#allow-native-loop',{visible:true});
  await popup.click('#allow-native-loop');
  await popup.waitForFunction(()=>document.querySelector('#playback-result').textContent.includes('許可しました'),{timeout:6000});
  await closePopup(popup);
  const loopGrant=await until(async()=>{
    const socket=await controls(address);
    try {return socket.list.sources.find(r=>r.playerId===2&&r.loopAllowed===true&&r.playback?.loop===false);}
    finally {socket.ws.close();}
  },'exact B loop permission and initial setting');
  assert.notEqual(loopGrant.token,rateGrant.token);
  assert.notEqual(await sendLoop(rateGrant,true),'accepted','retired rate-only grant');
  const aLoop=await a.$eval('video',v=>v.loop);
  assert.equal(await sendLoop(loopGrant,true),'accepted');
  await until(async()=>{
    const socket=await controls(address);
    try{return socket.list.sources.find(r=>r.token===loopGrant.token)?.playback?.loop===true;}
    finally{socket.ws.close();}
  },'fresh B loop setting');
  assert.equal(await a.$eval('video',v=>v.loop),aLoop);
  assert.equal(await b.$eval('video',v=>v.loop),true);
  assert.equal(await b.$eval('video',v=>v.paused),false);
  // Actual HTMLMediaElement looping must cross EOF without a second command.
  await b.bringToFront();
  await b.waitForFunction(()=>{const v=document.querySelector('video');return v.loop&&!v.paused&&!v.ended&&v.currentTime<3;},{timeout:16000});
  await until(async()=>{const socket=await controls(address);try{return socket.list.sources.find(r=>r.token===loopGrant.token&&r.generation===loopGrant.generation)?.playback?.loop===true;}finally{socket.ws.close();}},'same B grant survives loop wrap');
  assert.equal(await a.$eval('video',v=>v.loop),aLoop);
  t.diagnostic('Actual B native loop crossed EOF; A loop setting unchanged; no browser play/seek command for enabling loop.');

  // Revocation is explicit. If seek changed the encoder and retired it
  // earlier, the grant is already empty; this still exercises the button.
  popup=await popupFor(browser,extension,b);
  await popup.waitForSelector('#revoke-native-playback',{visible:true});
  await popup.click('#revoke-native-playback');
  await closePopup(popup);
  await until(async()=>{const x=await controls(address);x.ws.close();return x.list.sources.length===0;},'native grant revoked');
  assert.notEqual(await sendRate(rateGrant,1.08),'accepted','revoked rate permission');
  assert.notEqual(await sendLoop(loopGrant,true),'accepted','revoked loop permission');
  assert.equal(await b.$eval('video',v=>v.loop),false,'revocation restores original exact-element loop setting');
  popup=await popupFor(browser,extension,a);
  const headers=await popup.$$('.bp-deck-card__header');
  await headers[0].click();
  await popup.waitForFunction(()=>!document.querySelectorAll('.bp-deck-card')[0].classList.contains('is-active'));
  await closePopup(popup);
  await until(()=>av.closed()&&aw.closed(),'A watches retired');
  await until(async()=>{const v=await sourceList(address,'video');return v.sources.length===1&&v.sources[0].playerId===2;},'B survives A retirement');
  await until(async()=>{const v=await sourceList(address,'audio');return v.sources.length===1&&v.sources[0].playerId===2;},'B audio survives A retirement');
  const freshB=await Promise.all([watch(address,'video',2),watch(address,'audio',2)]);
  t.after(()=>freshB.forEach(x=>x.ws.close()));
  await Promise.all([
    until(()=>freshB[0].drain().some(raw=>videoEvidence(raw,2)),'continuing B keyframe'),
    until(()=>freshB[1].drain().map(raw=>pcmEvidence(raw,2)).find(Boolean),'continuing B PCM'),
  ]);
  t.diagnostic('B-only explicit native seek accepted; permissions revoked and A retired; B video and PCM continued.');


});

