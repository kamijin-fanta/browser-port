import assert from 'node:assert/strict';
import test from 'node:test';
import {loopPairReceipt} from './chrome/loop-pair-receipt.mjs';

function packet(start,n=1024,delta=0,player=2,rate=48000,channels=1){
  const b=Buffer.alloc(28+n*channels*4);
  b[0]=2;b[1]=1;b.writeUInt32LE(player,4);
  b.writeBigUInt64LE(BigInt(Math.round(2000000+start*1e6/rate+delta)),8);
  b.writeUInt32LE(b.length-20,16);b.writeUInt32LE(rate,20);
  b.writeUInt16LE(channels,24);b.writeUInt16LE(n,26);
  for(let j=0;j<n*channels;j++)b.writeFloatLE(((start+j)%97-48)/100,28+j*4);
  return b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength);
}
function feed(receipt,from,to,drift=()=>0){
  for(let start=from;start<to;start+=1024)receipt.accept(packet(start,1024,drift(start)));
}
test('31-second first prefix has two disjoint evidence anchors, no rounded duration or extra samples',()=>{
  const receipt=loopPairReceipt(2);
  feed(receipt,0,31*48000-1024);
  assert.equal(receipt.result().complete,false);
  const prev=receipt.result().sampleSeconds*48000;
  receipt.accept(packet(prev));
  assert.equal(receipt.result().complete,true);
  const result=receipt.result();
  assert.equal(result.sampleSeconds,31);
  assert.equal(result.firstSec,2);
  assert.equal(result.anchors.length,2);
  assert.equal(result.anchors[0].position,3);
  assert.equal(result.anchors[1].position,19);
  assert.ok(result.anchors.every(a=>a.frames===2048&&Buffer.from(a.samples,'base64').length===1024));
  receipt.accept(packet(9999999));
  assert.deepEqual(receipt.result(),result,'an already complete prefix is not enlarged');
});
test('clock loss, player change and capture retirement never recover using later samples',()=>{
  const receipt=loopPairReceipt(2);
  receipt.accept(packet(0));receipt.accept(packet(1024,1024,2001));
  feed(receipt,2048,31*48000+8192);
  assert.equal(receipt.result().fault,'sample clock');
  assert.equal(receipt.result().complete,false);
  const other=loopPairReceipt(2);
  other.accept(packet(0,1024,0,1));
  assert.equal(other.result().fault,'packet');
  const retired=loopPairReceipt(2);
  retired.accept(packet(0));retired.reject('scope retired');feed(retired,1024,31*48000);
  assert.equal(retired.result().complete,false);
  assert.equal(retired.result().fault,'scope retired');
});
test('slow timestamp drift and format change are not accepted as complete',()=>{
  const drift=loopPairReceipt(2);
  feed(drift,0,31*48000,start=>Math.floor(start/200));
  assert.equal(drift.result().fault,'sample clock');
  const format=loopPairReceipt(2);
  format.accept(packet(0));format.accept(packet(1024,1024,0,2,48000,2));
  assert.equal(format.result().fault,'format changed');
});

test('independent waveform anchors, current scope, and bounded post-wrap bind are all mandatory',async()=>{
  const {assessLoopPair}=await import('./chrome/loop-pair-receipt.mjs');
  // Correlation against seeded, nonperiodic generated samples at both times.
  const reference=new Float32Array(21*48000);
  let rng=0x813812;
  for(let i=0;i<reference.length;i++){
    rng=(Math.imul(rng,1664525)+1013904223)>>>0;
    reference[i]=(i?reference[i-1]:0)*0.9+(rng/4294967296-0.5)*0.14;
  }
  const anchor=(position,decodedPosition=position)=>{
    const samples=Buffer.alloc(1024);
    for(let i=0;i<512;i++)samples.writeInt16LE(Math.round(reference[decodedPosition*48000+i*4]*32768),i*2);
    return {rate:48000,position,timestamp:position*1e6,frames:2048,samples:samples.toString('base64')};
  };
  const result={complete:true,fault:null,sampleSeconds:31,firstSec:2,anchors:[anchor(3),anchor(19)]};
  const ctx={scopeValid:true,independentA:true,boundAfterWrapMs:1000};
  const success=assessLoopPair(result,reference,ctx);
  assert.equal(success.strictPairReady,true);
  assert.ok(success.waveform.every(x=>Math.abs(x.errorMs)<1&&x.correlation>0.99));
  for(const override of [{scopeValid:false},{independentA:false},{boundAfterWrapMs:3001}]){
    assert.equal(assessLoopPair(result,reference,{...ctx,...override}).strictPairReady,false);
  }
  assert.equal(assessLoopPair({...result,complete:false},reference,ctx).strictPairReady,false);
  assert.equal(assessLoopPair({...result,anchors:[anchor(3),null]},reference,ctx).strictPairReady,false);
  // Correct waveform from the wrong part of the clip cannot prove the
  // expected second independent window.
  assert.equal(assessLoopPair({...result,anchors:[anchor(3),anchor(19,18)]},reference,ctx).strictPairReady,false);
});
