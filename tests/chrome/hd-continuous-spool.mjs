// Fixture-only stream recorder. Accept the complete sequence from its first
// keyframe, including focus transitions; never collect a user's media.
import assert from 'node:assert/strict';
import {createWriteStream} from 'node:fs';
import {finished} from 'node:stream/promises';

export function hdContinuousSpool(path,{maxBytes=128*1024*1024,maxPending=8*1024*1024}={}){
  const output=createWriteStream(path,{highWaterMark:Math.min(maxPending,4*1024*1024)});
  const done=finished(output);
  // Observe any asynchronous disk error immediately; complete() rethrows it.
  let failure=null;
  done.catch(error=>{failure=error;});
  let started=false,closed=false,frames=0,skipped=0,transitionFrames=0,bytes=0,peakPending=0;
  return {
    path,
    accept(payload,key,transition){
      if(failure)throw failure;
      assert.ok(!closed,'continuous fixture is still open');
      assert.ok(Buffer.isBuffer(payload)&&payload.length>0,'nonempty H.264 payload');
      if(!started&&!key){skipped++;return;}
      started=true;
      assert.ok(bytes+payload.length<=maxBytes,'continuous HD fixture byte bound');
      // Never silently drop packets or block the test callback on disk.
      // A slow storage sink is an explicit inconclusive trial, not a video loss.
      const pending=output.writableLength+payload.length;
      assert.ok(pending<=maxPending,'continuous HD fixture disk backlog');
      output.write(payload);
      peakPending=Math.max(peakPending,pending);
      frames++;bytes+=payload.length;
      if(transition)transitionFrames++;
    },
    async complete(){
      if(!closed){closed=true;output.end();}
      await done;
      assert.ok(started&&frames>0,'continuous fixture received a keyframe');
      return {frames,skipped,transitionFrames,bytes,peakPending};
    },
    async dispose(){
      if(!closed){closed=true;output.destroy();}
      await done.catch(()=>{});
    }
  };
}
