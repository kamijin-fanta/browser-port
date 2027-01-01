// Fixture diagnostics only: examine startup and settled actual PCM for each
// capture path, including WebAudio after TrackProcessor retirement. No samples
// are forwarded, synthesized, retimestamped, or used to authorize a Watch.
import {locateFixtureFrame} from './pcm-fingerprint.mjs';

export function createStartupPcmProbe(log) {
  const paths=new Map();
  let activeMode=null;
  const limit=8;
  function same(a,b){return a.length===b.length&&a.every((part,i)=>part===b[i]);}
  function pack(samples){
    const bytes=new Uint8Array(Math.ceil(samples.length/4)*2);
    const view=new DataView(bytes.buffer);
    for(let i=0;i<samples.length;i+=4)
      view.setInt16(i/2,Math.round(Math.max(-1,Math.min(0.999969,samples[i]))*32768),true);
    return btoa(String.fromCharCode(...bytes));
  }
  return {
    observe(mode,identity,samples,rate,position,timestamp,wall,scoped,discarded){
      if(!['track','webaudio'].includes(mode)||!identity.every(Boolean)
        ||!Number.isFinite(wall)||!Number.isFinite(position)||position<0
        ||!Number.isSafeInteger(timestamp)||timestamp<0||!Number.isInteger(rate)
        ||rate<16000||rate>96000||samples.length<512||samples.length>8192)return;
      if(activeMode&&activeMode!==mode){
        const previous=paths.get(activeMode);
        for(const window of ['start','settled']){
          const rows=previous[window];
          if(!previous.finished&&rows.length>=2&&rows.length<limit)log({mode:activeMode,window,rows});
        }
        previous.finished=true;
      }
      activeMode=mode;
      if(!paths.has(mode))paths.set(mode,{identity,first:wall,start:[],settled:[],finished:false});
      const path=paths.get(mode);
      if(path.finished||!same(path.identity,identity))return; // never span a source/mode generation
      const name=path.start.length<limit?'start':wall-path.first>=1000?'settled':null;
      if(!name||path[name].length>=limit)return;
      const rows=path[name];
      rows.push({rate,position,timestamp,frames:samples.length,samples:pack(samples),
        wallMs:+(wall-path.first).toFixed(3),scoped:!!scoped,
        discarded:Number.isSafeInteger(discarded)?discarded:null});
      if(rows.length===limit)log({mode,window:name,rows});
    }
  };
}

export function stageStartupPcmProbe(code) {
  const needle='  function sendAudioChunk(samples, sampleRate, currentTimeSec, sourceClockUs) {';
  if(code.split(needle).length!==2)throw new Error('startup PCM probe hook must occur exactly once');
  return code.replace(needle,`
    const fixtureStartupPcm=(${createStartupPcmProbe.toString()})(row=>
      console.debug('[BrowserPort fixture] Startup PCM '+JSON.stringify(row)));
${needle}
    fixtureStartupPcm.observe(audioCaptureMode,[videoElement,audioTrack,mediaStream,webSocket,
      currentCaptureId,controlMediaId,lastVideoSrc,location.href,
      audioCaptureMode==='track'?audioTrackReader:audioProcessorNode],
      samples,sampleRate,currentTimeSec,sourceClockUs,performance.now(),audioScope,
      readAudioTrackDiscardCount());`);
}

export function analyzeStartupWindow(reference,other,receipt) {
  const {mode,window,rows}=receipt??{};
  if(!['track','webaudio'].includes(mode)||!['start','settled'].includes(window)
    ||!Array.isArray(rows)||rows.length<2||rows.length>8)return null;
  function locate(ref,row){
    const waveform=ref instanceof Float32Array?(row.rate===48000?ref:null):ref?.[row.rate];
    return locateFixtureFrame(waveform,row,row.rate);
  }
  const located=rows.map(row=>locate(reference,row));
  const ambiguous=rows.map((row,i)=>!!located[i]&&!!locate(other,row));
  const matches=located.map((match,i)=>ambiguous[i]?null:match);
  const round=value=>+value.toFixed(3);
  const intervals=rows.slice(1).map((row,i)=>{
    const before=rows[i];
    const pcm=matches[i]&&matches[i+1]&&before.rate===row.rate
      ?round((matches[i+1].index-matches[i].index-before.frames)*1000/row.rate):null;
    const clock=before.rate===row.rate
      ?round((row.timestamp-before.timestamp)/1000-before.frames*1000/before.rate):null;
    return {clockGapMs:clock,pcmGapMs:pcm,wallDeltaMs:round(row.wallMs-before.wallMs)};
  });
  return {mode,window,rates:[...new Set(rows.map(row=>row.rate))],
    frameCounts:[...new Set(rows.map(row=>row.frames))],scopedFrames:rows.filter(row=>row.scoped).length,
    matchedFrames:matches.filter(Boolean).length,ambiguousFrames:ambiguous.filter(Boolean).length,
    mediaOffsetMs:matches.map((match,i)=>match?round(rows[i].position*1000-match.index*1000/rows[i].rate):null),
    discardDelta:rows.every(row=>Number.isSafeInteger(row.discarded))?rows.at(-1).discarded-rows[0].discarded:null,
    intervals};
}
