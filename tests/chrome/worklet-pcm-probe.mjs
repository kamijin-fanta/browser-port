// Diagnostic only. The graph's render-frame clock is not proof that the
// MediaStream source supplied continuous decoded audio. The fixture compares
// each received PCM packet against one independent decoded waveform anchor.
import assert from 'node:assert/strict';
import {locateFixtureFrame} from './pcm-fingerprint.mjs';

export const workletRoute='/browserport-fixture-worklet.js';
export const workletSource=`
class FixturePCM extends AudioWorkletProcessor {
  constructor(){
    super();
    this.previousEnd=null;
    this.samples=new Float32Array(1024);
    this.used=0;
  }
  process(inputs){
    const channels=inputs[0];
    const frames=channels?.[0]?.length??0;
    if(!frames||channels.some(c=>c.length!==frames)){
      this.used=0;
      this.previousEnd=null;
      return true;
    }
    if(this.previousEnd!==currentFrame)this.used=0;
    this.previousEnd=currentFrame+frames;
    for(let i=0;i<frames;i++){
      if(!this.used)this.start=currentFrame+i;
      let sample=0;
      for(const channel of channels)sample+=channel[i];
      this.samples[this.used++]=sample/channels.length;
      if(this.used===this.samples.length){
        const samples=this.samples;
        this.port.postMessage({frame:this.start,rate:sampleRate,samples},[samples.buffer]);
        this.samples=new Float32Array(1024);
        this.used=0;
      }
    }
    // The output is zero; the original media element remains audible.
    return true;
  }
}
registerProcessor('fixture-pcm',FixturePCM);
`;

// Replace only the copied fixture. Keep all shipped scope, source,
// discontinuity, expiry and grant checks, including onAudioProcess.
export function stageWorkletProbe(source){
  let code=source;
  function once(needle,replacement){
    assert.equal(code.split(needle).length,2,'exact fixture audio hook');
    code=code.replace(needle,replacement);
  }
  once('audioContext = new AudioContextCtor();','audioContext = new AudioContextCtor({sampleRate:48000});');
  const choose="if (audioTrack && 'MediaStreamTrackProcessor' in window) {";
  once(choose,"if (audioTrack && 'MediaStreamTrackProcessor' in window && false) {");
  // No fallback that could reroute the HTML element's audible output.
  once(`    if (!sourceNode) {
      sourceNode = attachElementAudioOutput(videoElement);
      if (!sourceNode) return;
      audioSourceStream = null;
    }`, '    if (!sourceNode) return;');
  once(`    audioCaptureSourceNode = sourceNode;
    audioProcessorNode = ctx.createScriptProcessor(AUDIO_BUFFER_SIZE, 2, 1);
    audioCaptureSinkNode = ctx.createMediaStreamDestination();

    audioCaptureMode = 'webaudio'; console.debug('[BrowserPort fixture] Audio path: webaudio');
    audioProcessorNode.onaudioprocess = onAudioProcess;
    audioCaptureSourceNode.connect(audioProcessorNode);
    audioProcessorNode.connect(audioCaptureSinkNode);`,`
    // Test graph only: no element-source fallback, no remote module.
    if (location.hostname !== '127.0.0.1' || audioSourceStream !== mediaStream
      || !mediaStream?.getAudioTracks().length) return;
    const identity={video:videoElement,stream:mediaStream,capture:currentCaptureId};
    audioCaptureSourceNode=sourceNode;
    audioCaptureMode = 'webaudio'; console.debug('[BrowserPort fixture] Audio path: webaudio');
    const current=()=>audioCaptureSourceNode===sourceNode && audioCaptureMode==='webaudio'
      && videoElement===identity.video&&mediaStream===identity.stream&&currentCaptureId===identity.capture
      && capturedAudioTracksCurrent()&&captureActive;
    ctx.addEventListener('statechange',()=>console.debug('[BrowserPort fixture] Audio graph: '+ctx.state));
    console.debug('[BrowserPort fixture] Audio graph: '+ctx.state);
    const url=new URL(${JSON.stringify(workletRoute)},location.href);
    if(!ctx.audioWorklet){
      console.debug('[BrowserPort fixture] Worklet unavailable: missing API');
      return;
    }
    ctx.audioWorklet.addModule(url.href).then(()=>{
      if(!current())return;
      const node=new AudioWorkletNode(ctx,'fixture-pcm',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1]});
      audioProcessorNode=node;
      // An unconsumed MediaStreamDestination can leave the graph idle.
      // Pull through the real destination with a separate zero-gain node.
      audioCaptureSinkNode=ctx.createGain();
      audioCaptureSinkNode.gain.value=0;
      audioCaptureSinkNode.connect(ctx.destination);
      let sawCallback=false;
      node.port.onmessage=({data})=>{
        if(!current()||audioProcessorNode!==node)return;
        if(!sawCallback){
          sawCallback=true;
          console.debug('[BrowserPort fixture] Audio graph: callback');
        }
        if(!Number.isSafeInteger(data?.frame)||data.frame<0
          ||data.rate!==ctx.sampleRate||!(data.samples instanceof Float32Array))return;
        onAudioProcess({currentTarget:node,playbackTime:data.frame/data.rate,
          inputBuffer:{length:data.samples.length,numberOfChannels:1,sampleRate:data.rate,
            getChannelData:()=>data.samples}});
      };
      audioCaptureSourceNode.connect(node);
      node.connect(audioCaptureSinkNode);
    }).catch(error=>{
      if(current())console.debug('[BrowserPort fixture] Worklet unavailable: '+error.name);
    });`);
  once('audioProcessorNode.onaudioprocess = null;',`audioProcessorNode.onaudioprocess = null;
      if(audioProcessorNode.port){
        audioProcessorNode.port.onmessage=null;
        audioProcessorNode.port.close();
      }`);
  return code;
}

export function fixedWaveformMeter(reference,samplesPerSecond=48000){
  assert.ok([44100,48000].includes(samplesPerSecond));
  const twoMs=Math.ceil(samplesPerSecond*0.002);
  let anchor=null,framesSeen=0,packets=0,checked=0,failed=0,minimum=1;
  let firstFault=null,lastFault=null,lastRelocationPacket=-Infinity,relocationAttempts=0,
    relocationMatches=0,unlocatedFaults=0,recoveredRuns=0,wasFault=false;
  let firstOffset=null,lastOffset=null,minOffset=Infinity,maxOffset=-Infinity;
  let minDisplacement=Infinity,maxDisplacement=-Infinity;
  // At most 1 bounded relocalization per ~second within a fault run,
  // plus the first faulty packet of a new run. Hard cap protects the
  // test's browser/event-loop cadence even with alternating good/bad PCM.
  const relocationLimit=96;
  function correlation(samples,index){
    if(index<0||index+samples.length>reference.length)return 0;
    let s=0,r=0,ss=0,rr=0,sr=0,n=0;
    for(let i=0;i<samples.length;i+=4){
      const a=samples[i],b=reference[index+i];
      if(!Number.isFinite(a)||!Number.isFinite(b))return 0;
      s+=a;r+=b;ss+=a*a;rr+=b*b;sr+=a*b;n++;
    }
    const x=ss-s*s/n,y=rr-r*r/n;
    return x/n>1e-6&&y/n>1e-6?(sr-s*r/n)/Math.sqrt(x*y):0;
  }
  function locate(samples,position,expected=null){
    // Search all nearby sample phases first, not just a stride-four grid:
    // a one-sample insertion or deletion may destroy a noise correlation.
    // Require a unique peak separated from other plausible candidates.
    if(expected!==null){
      const peaks=[];
      for(let delta=-256;delta<=256;delta++){
        const index=expected+delta;
        if(index>=0&&index+samples.length<=reference.length)
          peaks.push({index,correlation:correlation(samples,index)});
      }
      peaks.sort((a,b)=>b.correlation-a.correlation);
      const best=peaks[0];
      if(best&&best.correlation>=0.68){
        const alternative=peaks.find(p=>Math.abs(p.index-best.index)>=twoMs);
        const margin=best.correlation-Math.max(0,alternative?.correlation??0);
        if(margin>=0.08)return {...best,margin};
      }
    }
    const raw=Buffer.alloc(Math.ceil(samples.length/4)*2);
    for(let i=0;i<samples.length;i+=4){
      if(!Number.isFinite(samples[i]))return null;
      raw.writeInt16LE(Math.round(Math.max(-1,Math.min(32767/32768,samples[i]))*32768),i/2);
    }
    return locateFixtureFrame(reference,{rate:samplesPerSecond,frames:samples.length,
      position,timestamp:Math.round(position*1e6),samples:raw.toString('base64')},samplesPerSecond);
  }
  function recordOffset(index,expected,position){
    const offset=index-Math.round(position*samplesPerSecond);
    const displacement=index-expected;
    if(firstOffset===null)firstOffset=offset;
    lastOffset=offset; minOffset=Math.min(minOffset,offset); maxOffset=Math.max(maxOffset,offset);
    minDisplacement=Math.min(minDisplacement,displacement);
    maxDisplacement=Math.max(maxDisplacement,displacement);
    return {clockOffsetSamples:offset,sourceDisplacementSamples:displacement};
  }
  return {
    accept({samples,rate,position}){
      packets++;
      if(rate!==samplesPerSecond||!(samples instanceof Float32Array)||samples.length<512||samples.length>8192
        ||!Number.isFinite(position)||position<0) {failed++;return;}
      if(anchor===null){
        const located=locate(samples,position);
        if(!located){failed++;return;}
        anchor=located.index;
      }
      // Fixed position from the first uniquely located packet. Relocation
      // below is evidence only: never amend the anchor or the verdict.
      const expected=anchor+framesSeen;
      const c=correlation(samples,expected);
      minimum=Math.min(minimum,c);
      checked++;framesSeen+=samples.length;
      if(c>=0.68){
        recordOffset(expected,expected,position);
        if(wasFault)recoveredRuns++;
        wasFault=false;
        return;
      }
      failed++;
      if(relocationAttempts<relocationLimit&&(!wasFault||packets-lastRelocationPacket>=48)){
        relocationAttempts++;
        lastRelocationPacket=packets;
        const located=locate(samples,position,expected);
        const fault={packet:packets,position,expectedSample:expected,correlation:+c.toFixed(4),
          relocated:located?{sample:located.index,correlation:+located.correlation.toFixed(4),
            ...recordOffset(located.index,expected,position)}:null};
        if(located)relocationMatches++;else unlocatedFaults++;
        if(firstFault===null)firstFault=fault;
        lastFault=fault;
      }
      wasFault=true;
    },
    stats:()=>({packets,checked,failed,anchored:anchor!==null,
      checkedSeconds:framesSeen/samplesPerSecond,minimumCorrelation:checked?+minimum.toFixed(4):null,
      verified:anchor!==null&&failed===0&&checked===packets,
      offsets:firstOffset===null?null:{firstSamples:firstOffset,lastSamples:lastOffset,
        minSamples:minOffset,maxSamples:maxOffset,minDisplacement,maxDisplacement,
        spanSamples:maxOffset-minOffset,stable:maxOffset-minOffset<=twoMs,
        absoluteAligned:Math.max(Math.abs(minOffset),Math.abs(maxOffset))<=twoMs},
      faults:{relocationAttempts,relocationMatches,unlocatedFaults,recoveredRuns,
        first:firstFault,last:lastFault}})
  };
}

// Keep long trials focused throughout the receipt, rather than placing all
// switches in the first twelve seconds. Short baseline timing stays unchanged.
export function waveformFocusSchedule(seconds,longFocus){
  assert.ok([17,35,67,184,387].includes(seconds));
  assert.ok(!longFocus||seconds===67||seconds===184||seconds===387,'long focus trial requires an extended Watch');
  assert.ok(![184,387].includes(seconds)||longFocus,'negotiated diagnostic must exercise tab focus');
  return Array.from({length:4},(_,i)=>(i+1)*(longFocus?seconds*1000/5:3000));
}

// Keep 180s/383s continuous protocol captures separate from legacy 63s mode.
export function waveformWatchOptions(seconds){
  assert.ok([17,35,67,184,387].includes(seconds),'bounded diagnostic duration');
  return {allowRebind:true,pair:seconds===35,long:seconds===67,continuous:seconds===387?383:seconds===184?180:0};
}

// The fixed source-to-clock offset may be corrected by audio matching.
// A changing offset over 2ms is never advertised as ready in this diagnostic,
// independently of the relay clock continuity or a static absolute offset.
export function waveformReceiptReady(rows,waveforms,seconds,focusEvidence=[]){
  return rows.length===2&&waveforms.length===2
    &&(![184,387].includes(seconds)||focusEvidence.length===4)
    &&focusEvidence.every(row=>row.targetVisible && row.otherHidden)
    &&rows.every((row,i)=>row.sameGeneration&&!row.closed&&row.gaps===0&&row.queueDrops===0
      &&row.longestSec>=seconds-0.5&&waveforms[i].verified
      &&waveforms[i].checkedSeconds>=seconds-0.5&&waveforms[i].offsets?.stable===true);
}
