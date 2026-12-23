import assert from 'node:assert/strict';
import test from 'node:test';
import {analyzeFixturePair,locateFixtureFrame} from './chrome/pcm-fingerprint.mjs';

function fixture(seed){
  let x=seed,filtered=0;
  const data=new Float32Array(96000);
  for(let i=0;i<data.length;i++){
    x=(Math.imul(x,1664525)+1013904223)>>>0;
    filtered=0.65*filtered+0.35*(x/2**32-0.5);
    data[i]=filtered;
  }
  return data;
}
function frame(data,index,timestamp,frames=1024){
  const raw=Buffer.alloc(Math.ceil(frames/4)*2);
  for(let i=0;i<frames;i+=4)raw.writeInt16LE(Math.round(data[index+i]*32768),i/4*2);
  return {rate:48000,frames,timestamp,position:index/48000+0.07,samples:raw.toString('base64')};
}

test('fixture waveform locates exact adjacent and skipped buffers separately from clock',()=>{
  const ref=fixture(123);
  const before=frame(ref,40003,1000000);
  const after=frame(ref,41027,1021333);
  assert.equal(locateFixtureFrame(ref,before).index,40003);
  assert.equal(analyzeFixturePair(ref,{before,after}).category,'contiguous');
  assert.equal(analyzeFixturePair(ref,{before,after:{...after,timestamp:1032000}}).category,
    'pcm-contiguous-clock-gap');
  const skipped=frame(ref,41539,1032000);
  const measured=analyzeFixturePair(ref,{before,after:skipped});
  assert.equal(measured.category,'pcm-clock-gap-agree');
  assert.ok(Math.abs(measured.pcmGapMs-10.667)<0.05);
  const anchor=frame(ref,38000,900000);
  const cumulative=analyzeFixturePair(ref,{before,after,anchor,inputFrames:3027});
  assert.equal(cumulative.cumulative.category,'pcm-contiguous-clock-gap');
  assert.equal(cumulative.cumulative.pcmGapMs,0);
  // Neighboring blocks can be contiguous despite an earlier loss.
  const priorLoss=analyzeFixturePair(ref,{before,after,anchor,inputFrames:2515});
  assert.equal(priorLoss.category,'contiguous');
  assert.ok(Math.abs(priorLoss.cumulative.pcmGapMs-10.667)<0.05);
  assert.ok(locateFixtureFrame(ref,before).margin<=1);

});
test('fixture diagnostic declines the wrong reference, repeated pattern or malformed PCM',()=>{
  const ref=fixture(123),wrong=fixture(999);
  const before=frame(ref,40003,1000000);
  assert.equal(locateFixtureFrame(wrong,before),null);
  const periodic=new Float32Array(96000).map((_,i)=>Math.sin(i*Math.PI/60)*0.1);
  assert.equal(locateFixtureFrame(periodic,frame(periodic,40000,1000000)),null);
  assert.equal(locateFixtureFrame(ref,{...before,samples:'AA=='}),null);
  assert.equal(locateFixtureFrame(ref,{...before,rate:44100}),null);
});
