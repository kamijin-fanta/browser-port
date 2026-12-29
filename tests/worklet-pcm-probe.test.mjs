import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {fixedWaveformMeter,workletSource} from './chrome/worklet-pcm-probe.mjs';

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
