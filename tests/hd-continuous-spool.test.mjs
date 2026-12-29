import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {hdContinuousSpool} from './chrome/hd-continuous-spool.mjs';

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
