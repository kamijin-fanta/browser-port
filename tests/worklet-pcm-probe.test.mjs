import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {fixedWaveformMeter,workletSource,waveformFocusSchedule,waveformReceiptReady,waveformWatchOptions} from './chrome/worklet-pcm-probe.mjs';

test('worklet preserves actual render positions, channels and empty-input gaps',()=>{
  const emitted=[];
  let Processor;
  const globals={Float32Array,currentFrame:0,sampleRate:48000,
    AudioWorkletProcessor:class {constructor(){this.port={postMessage:data=>emitted.push(data)}}},
    registerProcessor:(name,p)=>{assert.equal(name,'fixture-pcm');Processor=p}};
  vm.createContext(globals);
  vm.runInContext(workletSource,globals);
  const worklet=new Processor();
  const send=(at,value,empty=false)=>{
    globals.currentFrame=at;
    assert.equal(worklet.process(empty?[]:[[new Float32Array(128).fill(value),new Float32Array(128).fill(value*3)]]),true);
  };
  for(let i=0;i<8;i++)send(i*128,0.125);
  assert.equal(emitted.length,1);
  assert.equal(emitted[0].frame,0);
  assert.ok(emitted[0].samples.every(v=>v===0.25));
  send(1024,0.25);send(1152,0,true);
  for(let i=0;i<8;i++)send(1280+i*128,0.375);
  assert.equal(emitted.length,2);
  assert.equal(emitted[1].frame,1280);
  assert.ok(emitted[1].samples.every(v=>v===0.75));
  send(2304,0.125);
  for(let i=0;i<8;i++)send(2560+i*128,0.25);
  assert.equal(emitted[2].frame,2560);
  assert.ok(emitted[2].samples.every(v=>v===0.5));
});
test('a continuous render clock alone cannot conceal missing or wrong PCM',()=>{
  let seed=123;
  const reference=Float32Array.from({length:96000},()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;return (seed/2**32-0.5)*0.25;
  });
  function sample(meter,start,position=start/48000){
    meter.accept({samples:reference.slice(start,start+1024),rate:48000,position});
  }
  const valid=fixedWaveformMeter(reference);
  for(let i=0;i<8;i++)sample(valid,24000+i*1024);
  assert.equal(valid.stats().verified,true);
  assert.equal(valid.stats().checked,8);
  const lost=fixedWaveformMeter(reference);
  sample(lost,24000);sample(lost,26048,25024/48000);sample(lost,27072,26048/48000);
  assert.equal(lost.stats().verified,false);assert.equal(lost.stats().failed,2);
  const silent=fixedWaveformMeter(reference);
  sample(silent,24000);
  silent.accept({samples:new Float32Array(1024),rate:48000,position:25024/48000});
  assert.equal(silent.stats().verified,false);
  const duplicate=fixedWaveformMeter(reference);
  sample(duplicate,24000);sample(duplicate,24000,25024/48000);
  assert.equal(duplicate.stats().verified,false);
});

test('long focus comparison spreads four switches past the midpoint',()=>{
  assert.deepEqual(waveformFocusSchedule(17,false),[3000,6000,9000,12000]);
  assert.deepEqual(waveformFocusSchedule(67,true),[13400,26800,40200,53600]);
  assert.throws(()=>waveformFocusSchedule(35,true));
  assert.deepEqual(waveformFocusSchedule(184,true),[36800,73600,110400,147200]);
  assert.throws(()=>waveformFocusSchedule(184,false));
  assert.deepEqual(waveformFocusSchedule(387,true),[77400,154800,232200,309600]);
  assert.throws(()=>waveformFocusSchedule(387,false));
  assert.throws(()=>waveformFocusSchedule(388,true));
});
test('three-minute and maximum duration use a separately negotiated continuous Watch',()=>{
  assert.deepEqual(waveformWatchOptions(17),{allowRebind:true,pair:false,long:false,continuous:0});
  assert.deepEqual(waveformWatchOptions(35),{allowRebind:true,pair:true,long:false,continuous:0});
  assert.deepEqual(waveformWatchOptions(67),{allowRebind:true,pair:false,long:true,continuous:0});
  assert.deepEqual(waveformWatchOptions(184),{allowRebind:true,pair:false,long:false,continuous:180});
  assert.throws(()=>waveformWatchOptions(185));
  assert.deepEqual(waveformWatchOptions(387),{allowRebind:true,pair:false,long:false,continuous:383});
  assert.throws(()=>waveformWatchOptions(388));
});
test('long waveform readiness requires both fixed generations, full waveform and observed focus',()=>{
  const deck={sameGeneration:true,closed:false,gaps:0,queueDrops:0,longestSec:67};
  const waveform={verified:true,checkedSeconds:67,offsets:{stable:true}};
  const focus=Array.from({length:4},()=>({targetVisible:true,otherHidden:true}));
  const ready=(rows=[deck,deck],waves=[waveform,waveform],vis=focus)=>
    waveformReceiptReady(rows,waves,67,vis);
  assert.equal(ready(),true);
  assert.equal(ready([deck,{...deck,sameGeneration:false}]),false);
  assert.equal(ready([deck,{...deck,gaps:1}]),false);
  assert.equal(ready([deck,{...deck,queueDrops:1}]),false);
  assert.equal(ready([deck,{...deck,queueDrops:undefined}]),false);
  assert.equal(ready([deck,{...deck,closed:true}]),false);
  assert.equal(ready([deck,{...deck,longestSec:65}]),false);
  assert.equal(ready(undefined,[waveform,{...waveform,verified:false}]),false);
  assert.equal(ready(undefined,[waveform,{...waveform,checkedSeconds:65}]),false);
  assert.equal(ready(undefined,[waveform,{...waveform,offsets:{stable:false}}]),false);
  assert.equal(ready(undefined,[waveform,{...waveform,offsets:null}]),false);
  assert.equal(ready(undefined,undefined,[...focus.slice(0,3),{targetVisible:true,otherHidden:false}]),false);
  const longDeck={...deck,longestSec:184},longWave={...waveform,checkedSeconds:184};
  assert.equal(waveformReceiptReady([longDeck,longDeck],[longWave,longWave],184,focus),true);
  assert.equal(waveformReceiptReady([longDeck,deck],[longWave,longWave],184,focus),false);
  assert.equal(waveformReceiptReady([longDeck,longDeck],[longWave,waveform],184,focus),false);
  const maxDeck={...deck,longestSec:387},maxWave={...waveform,checkedSeconds:387};
  assert.equal(waveformReceiptReady([maxDeck,maxDeck],[maxWave,maxWave],387,focus),true);
  assert.equal(waveformReceiptReady([maxDeck,maxDeck],[maxWave,maxWave],387,focus.slice(1)),false);
  assert.equal(waveformReceiptReady([maxDeck,{...maxDeck,longestSec:383}],[maxWave,maxWave],387,focus),false);
  assert.equal(waveformReceiptReady([maxDeck,maxDeck],[maxWave,{...maxWave,checkedSeconds:383}],387,focus),false);
  assert.equal(waveformReceiptReady([maxDeck,{...maxDeck,queueDrops:1}],[maxWave,maxWave],387,focus),false);
});

test('fixed waveform diagnostics distinguish sample slips from clock offsets without reanchoring',()=>{
  let seed=851;
  const reference=Float32Array.from({length:120000},()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return (seed/2**32-0.5)*0.25;
  });
  const packet=(m,source,clock)=>m.accept({
    samples:reference.slice(source,source+1024),rate:48000,position:clock/48000});
  const shiftedClock=fixedWaveformMeter(reference);
  packet(shiftedClock,24000,24000);
  packet(shiftedClock,25024,25028);
  assert.equal(shiftedClock.stats().verified,true);
  assert.deepEqual(shiftedClock.stats().offsets,{
    firstSamples:0,lastSamples:-4,minSamples:-4,maxSamples:0,minDisplacement:0,maxDisplacement:0,
    spanSamples:4,stable:true,absoluteAligned:true});
  packet(shiftedClock,26048,26304);
  assert.equal(shiftedClock.stats().verified,true);
  assert.equal(shiftedClock.stats().offsets.stable,false);
  assert.equal(shiftedClock.stats().offsets.absoluteAligned,false);
  // Stable timestamp but one missing sample, followed by a true return.
  const slip=fixedWaveformMeter(reference);
  packet(slip,24000,24000);
  packet(slip,25025,25024);
  packet(slip,26048,26048);
  const s=slip.stats();
  assert.equal(s.verified,false);
  assert.equal(s.failed,1);
  assert.equal(s.faults.relocationMatches,1);
  assert.equal(s.faults.first.relocated.sourceDisplacementSamples,1);
  assert.equal(s.faults.first.relocated.clockOffsetSamples,1);
  assert.equal(s.faults.recoveredRuns,1);
  assert.equal(s.offsets.maxDisplacement,1);
  // A 1024-sample drop can be located independently but cannot be accepted.
  const lost=fixedWaveformMeter(reference);
  packet(lost,24000,24000);
  packet(lost,26048,25024);
  packet(lost,27072,26048);
  assert.equal(lost.stats().verified,false);
  assert.equal(lost.stats().faults.first.relocated.sourceDisplacementSamples,1024);
  assert.equal(lost.stats().faults.relocationAttempts,1);
  const unknown=fixedWaveformMeter(reference);
  packet(unknown,24000,24000);
  unknown.accept({samples:new Float32Array(1024),rate:48000,position:25024/48000});
  assert.equal(unknown.stats().faults.first.relocated,null);
  assert.equal(unknown.stats().faults.unlocatedFaults,1);
  assert.equal(unknown.stats().verified,false);
});
