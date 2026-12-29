import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {createClockFaultTrace,stageClockFaultTrace} from './chrome/clock-fault-trace.mjs';

const scope = () => ({mode:'track',initialTrackDiscards:10});
const clock = {mode:'track',rate:48000,sourceUs:1000000,previousUs:1000000,
  previousFrames:1024,inputFrames:1024,mediaUs:0,minStepUs:1024e6/48000,previousIntervalError:0};

test('metadata trace distinguishes actual pair candidate from timer expiry',()=>{
  const trace=createClockFaultTrace(), s=scope();
  const held={timestamp:1030000,samples:{length:1024},deadline:70};
  trace.observe(s,clock,null,1024,48000,1030000,0.02,20,10,1);
  trace.observe(s,clock,held,1024,48000,1042667,0.04,40,10,2);
  const rejected=trace.fault(s,null,'long-interval',40);
  assert.equal(rejected.rows[0].intervalErrorUs,8666.667);
  assert.equal(rejected.rows[1].intervalErrorUs,-8666.333);
  assert.equal(rejected.rows[1].residualUs,0.333);
  assert.equal(rejected.rows[1].pending,true);
  assert.equal(rejected.pendingAtFault,false);
  assert.equal(rejected.rows[1].deadlineRemainingMs,30);
  trace.observe(s,clock,null,1024,48000,1030000,0.02,20,10,1);
  const expired=trace.fault(s,held,'long-interval',71);
  assert.equal(expired.pendingAtFault,true);
  assert.equal(expired.deadlineRemainingMs,-1);
  assert.equal(expired.sinceLastCallbackMs,51);
});

test('metadata keeps only eight recent rows per exact scope and eight reports',()=>{
  const trace=createClockFaultTrace(), a=scope(), b=scope();
  for(let i=0;i<20;i++)trace.observe(a,clock,null,1024,48000,1021333,.02,i,10,i);
  assert.equal(trace.fault(b,null,'long-interval',20),null);
  const first=trace.fault(a,null,'long-interval',20);
  assert.equal(first.rows.length,8);
  assert.equal(first.rows[0].total,12);
  assert.equal(trace.fault(a,null,'long-interval',21),null);
  for(let i=0;i<7;i++){
    trace.observe(a,clock,null,1024,48000,1021333,.02,i,10,i);
    trace.observe(b,clock,null,1024,48000,1021333,.02,i,11,i);
    const r=trace.fault(b,null,'long-interval',i);
    assert.equal(r.rows.length,1);
    assert.equal(r.rows[0].discardDelta,1);
    assert.equal(r.rows[0].callbackGapMs,null);
  }
  trace.observe(a,clock,null,1024,48000,1021333,.02,0,10,0);
  assert.equal(trace.fault(a,null,'long-interval',1),null);
});

test('clock metadata stages in a copy and preserves the production clock guards',async()=>{
  const source=await readFile(new URL('../extention/content.js',import.meta.url),'utf8');
  const staged=stageClockFaultTrace(source);
  assert.ok(!source.includes('fixtureClockFaultTrace'));
  assert.ok(staged.includes('fixtureClockFaultTrace.observe'));
  assert.ok(staged.includes('Math.abs(residualUs) > 2000'));
  assert.ok(staged.includes('Math.abs(observedUs - predicted) > 200000'));
  assert.doesNotThrow(()=>new Function(staged));
  assert.throws(()=>stageClockFaultTrace(staged),/hook/);
});
