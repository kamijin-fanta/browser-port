import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {hdContinuousSpool,exportHdReplay} from './chrome/hd-continuous-spool.mjs';

test('continuous H.264 recorder preserves all payloads, including focus transitions',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'browserport-spool-'));
  const path=join(dir,'capture.h264'),spool=hdContinuousSpool(path);
  t.after(async()=>{await spool.dispose();await rm(dir,{recursive:true,force:true});});
  const packets=[Buffer.from([0]),Buffer.from([1,2]),Buffer.from([3]),Buffer.from([4,5,6]),Buffer.from([7])];
  for(const [i,payload] of packets.entries())spool.accept(payload,i===1||i===4,i===0||i===2||i===3);
  const stat=await spool.complete();
  assert.deepEqual(await readFile(path),Buffer.from([1,2,3,4,5,6,7]));
  assert.equal(stat.frames,4);assert.equal(stat.skipped,1);
  assert.equal(stat.transitionFrames,2);assert.equal(stat.bytes,7);
  assert.ok(stat.peakPending>0);
  assert.throws(()=>spool.accept(Buffer.from([8]),false,true),/open/);
});
test('continuous recorder explicitly rejects missing keyframes, limits and disk errors',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'browserport-spool-'));
  const spools=[
    hdContinuousSpool(join(dir,'no-key')),
    hdContinuousSpool(join(dir,'size'),{maxBytes:3}),
    hdContinuousSpool(join(dir,'pending'),{maxPending:2}),
    hdContinuousSpool(join(dir,'absent','bad'))
  ];
  t.after(async()=>{for(const spool of spools)await spool.dispose();await rm(dir,{recursive:true,force:true});});
  const [noKey,size,pending,bad]=spools,payload=Buffer.from([1,2,3]);
  noKey.accept(payload,false,true);
  await assert.rejects(noKey.complete(),/keyframe/);
  size.accept(payload,true,false);
  assert.throws(()=>size.accept(Buffer.from([4]),false,true),/byte bound/);
  assert.equal((await size.complete()).frames,1);
  assert.throws(()=>pending.accept(payload,true,false),/disk backlog/);
  await assert.rejects(pending.complete(),/keyframe/);
  await assert.rejects(bad.complete(),{code:'ENOENT'});
});

test('replay export preserves callback clock, exact byte slices, skipped prefix and both lanes',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'browserport-replay-'));
  const spools=[0,1].map(i=>hdContinuousSpool(join(dir,`source-${i}`),{trace:true}));
  t.after(async()=>{for(const spool of spools)await spool.dispose();await rm(dir,{recursive:true,force:true});});
  const lanes=[];
  for(const [i,spool] of spools.entries()){
    spool.accept(Buffer.from([9]),false,false,{arrivalUs:i+10,ptsUs:100});
    spool.accept(Buffer.from([1,2,i]),true,true,{arrivalUs:i+20,ptsUs:200});
    spool.accept(Buffer.from([3]),false,false,{arrivalUs:i+20,ptsUs:300});
    lanes.push({path:spool.path,stat:await spool.complete()});
  }
  const destination=join(dir,'export');
  await exportHdReplay(destination,{width:1280,height:720,rounds:1,lanes});
  const receipt=JSON.parse(await readFile(join(destination,'receipt.json'),'utf8'));
  assert.equal(receipt.version,1);
  assert.equal(receipt.arrivalClock,'watch-callback-monotonic-us-from-common-anchor');
  for(const [i,lane] of receipt.lanes.entries()){
    const bytes=await readFile(join(destination,lane.file));
    assert.deepEqual(bytes,Buffer.from([1,2,i,3]));
    assert.equal(lane.sha256,createHash('sha256').update(bytes).digest('hex'));
    assert.deepEqual(lane.packets.map(p=>[p.arrivalUs,p.ptsUs,p.offset,p.length,p.key,p.transition]),[
      [i+10,100,null,1,false,false],[i+20,200,0,3,true,true],[i+20,300,3,1,false,false]
    ]);
    assert.equal(lane.skipped,1);assert.equal(lane.frames,2);
  }
  await assert.rejects(exportHdReplay(destination,{width:1280,height:720,rounds:1,lanes}),{code:'EEXIST'});
  assert.equal(JSON.parse(await readFile(join(destination,'receipt.json'))).version,1);
  const invalid=join(dir,'invalid');
  await assert.rejects(exportHdReplay(invalid,{width:1280,height:720,rounds:1,lanes:[lanes[0],{...lanes[1],path:join(dir,'missing')}]}),{code:'ENOENT'});
  await assert.rejects(readFile(join(invalid,'receipt.json')),{code:'ENOENT'});
});
test('trace bounds and invalid callback clocks are explicit, never accepted as replay evidence',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'browserport-replay-'));
  const spool=hdContinuousSpool(join(dir,'capture'),{trace:true,maxPackets:2});
  t.after(async()=>{await spool.dispose();await rm(dir,{recursive:true,force:true});});
  const payload=Buffer.from([1]);
  assert.throws(()=>spool.accept(payload,true,false,{arrivalUs:-1,ptsUs:0}),/valid fixture packet clocks/);
  spool.accept(payload,true,false,{arrivalUs:100,ptsUs:250});
  assert.throws(()=>spool.accept(payload,false,false,{arrivalUs:99,ptsUs:251}),/monotonic/);
  assert.throws(()=>spool.accept(payload,false,false,{arrivalUs:101,ptsUs:250}),/monotonic/);
  spool.accept(payload,false,false,{arrivalUs:101,ptsUs:251});
  assert.throws(()=>spool.accept(payload,false,false,{arrivalUs:102,ptsUs:252}),/packet bound/);
  assert.equal((await spool.complete()).packets.length,2);
});
