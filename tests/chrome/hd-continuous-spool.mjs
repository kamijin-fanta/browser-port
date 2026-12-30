// Fixture-only stream recorder. Accept the complete sequence from its first
// keyframe, including focus transitions; never collect a user's media.
import assert from 'node:assert/strict';
import {createReadStream,createWriteStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {finished} from 'node:stream/promises';
import {copyFile,mkdir,rename,rm,stat as fileStat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export function hdContinuousSpool(path,{maxBytes=128*1024*1024,maxPending=8*1024*1024,trace=false,maxPackets=6000}={}){
  const output=createWriteStream(path,{highWaterMark:Math.min(maxPending,4*1024*1024)});
  const done=finished(output);
  // Observe any asynchronous disk error immediately; complete() rethrows it.
  let failure=null;
  done.catch(error=>{failure=error;});
  let started=false,closed=false,frames=0,skipped=0,transitionFrames=0,bytes=0,peakPending=0;
  const packets=trace?[]:null;
  return {
    path,
    accept(payload,key,transition,timing){
      if(failure)throw failure;
      assert.ok(!closed,'continuous fixture is still open');
      assert.ok(Buffer.isBuffer(payload)&&payload.length>0,'nonempty H.264 payload');
      const keep=started||key;
      if(packets){
        assert.ok(packets.length<maxPackets,'continuous HD fixture packet bound');
        assert.ok(Number.isSafeInteger(timing?.arrivalUs)&&timing.arrivalUs>=0&&
          Number.isSafeInteger(timing?.ptsUs)&&timing.ptsUs>=0,'valid fixture packet clocks');
        const previous=packets.at(-1);
        assert.ok(!previous||(timing.arrivalUs>=previous.arrivalUs&&timing.ptsUs>previous.ptsUs),
          'monotonic fixture packet clocks');
      }
      if(!keep){
        if(packets)packets.push({arrivalUs:timing.arrivalUs,ptsUs:timing.ptsUs,key:false,transition:Boolean(transition),offset:null,length:payload.length});
        skipped++;return;
      }
      assert.ok(bytes+payload.length<=maxBytes,'continuous HD fixture byte bound');
      // Never silently drop packets or block the test callback on disk.
      // A slow storage sink is an explicit inconclusive trial, not a video loss.
      const pending=output.writableLength+payload.length;
      assert.ok(pending<=maxPending,'continuous HD fixture disk backlog');
      output.write(payload);
      started=true;
      if(packets)packets.push({arrivalUs:timing.arrivalUs,ptsUs:timing.ptsUs,key:Boolean(key),transition:Boolean(transition),offset:bytes,length:payload.length});
      peakPending=Math.max(peakPending,pending);
      frames++;bytes+=payload.length;
      if(transition)transitionFrames++;
    },
    async complete(){
      if(!closed){closed=true;output.end();}
      await done;
      assert.ok(started&&frames>0,'continuous fixture received a keyframe');
      return {frames,skipped,transitionFrames,bytes,peakPending,...(packets?{packets:[...packets]}:{})};
    },
    async dispose(){
      if(!closed){closed=true;output.destroy();}
      await done.catch(()=>{});
    }
  };
}


// Export only after both synthetic sources have passed the existing decode
// checks. New directory only; an interrupted/failed export has no receipt.
export async function exportHdReplay(directory,{width,height,rounds,lanes}){
  assert.ok([720,1080].includes(height)&&width===height*16/9&&[1,2,3].includes(rounds));
  assert.equal(lanes.length,2);
  await mkdir(directory);
  try{
    const receipt={version:1,fixture:'browserport-synthetic-hd',width,height,fps:60,rounds,
      arrivalClock:'watch-callback-monotonic-us-from-common-anchor',lanes:[]};
    for(const [i,{path,stat}] of lanes.entries()){
      assert.ok(stat.packets?.length===stat.frames+stat.skipped&&stat.frames>0);
      const file=`lane-${i+1}.h264`;
      const destination=join(directory,file);
      await copyFile(path,destination);
      assert.equal((await fileStat(destination)).size,stat.bytes);
      const digest=createHash('sha256');
      for await(const chunk of createReadStream(destination))digest.update(chunk);
      const {frames,skipped,transitionFrames,bytes,peakPending,packets}=stat;
      receipt.lanes.push({player:i+1,file,sha256:digest.digest('hex'),frames,skipped,transitionFrames,bytes,peakPending,packets});
    }
    await writeFile(join(directory,'receipt.tmp'),JSON.stringify(receipt)+'\n',{flag:'wx'});
    await rename(join(directory,'receipt.tmp'),join(directory,'receipt.json'));
  }catch(error){
    await rm(directory,{recursive:true,force:true});
    throw error;
  }
}
