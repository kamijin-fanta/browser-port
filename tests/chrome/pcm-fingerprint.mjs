// Diagnostic-only waveform location against the known, decoded fixture.
// Not product code. Never used to accept/rejoin discontinuous audio watches.
const RATE=48000;
const STRIDE=4;
const SEARCH_SECONDS=0.6;
const MIN_CORRELATION=0.68;
const MIN_MARGIN=0.08;

function decodeFrame(frame,rate){
  if(!frame||frame.rate!==rate||!Number.isFinite(frame.position)
    ||frame.position<0||!Number.isSafeInteger(frame.timestamp)
    ||!Number.isInteger(frame.frames)||frame.frames<512||frame.frames>8192
    ||typeof frame.samples!=='string') return null;
  const raw=Buffer.from(frame.samples,'base64');
  const n=Math.ceil(frame.frames/STRIDE);
  if(raw.length!==n*2) return null;
  const samples=Array.from({length:n},(_,i)=>raw.readInt16LE(i*2)/32768);
  const avg=samples.reduce((s,v)=>s+v,0)/n;
  const centered=samples.map(v=>v-avg);
  const energy=centered.reduce((s,v)=>s+v*v,0);
  if(energy/n<1e-6) return null;
  return {centered,energy,n};
}

// Search the currentTime neighborhood without assuming timestamp correctness.
// Correlation is normalized and mean-subtracted. Reject weak or ambiguous
// peaks and refine the best coarse sample rather than treating a bin as exact.
export function locateFixtureFrame(reference,frame,referenceRate=RATE){
  if(![44100,RATE].includes(referenceRate))return null;
  const data=decodeFrame(frame,referenceRate);
  const separate=Math.ceil(referenceRate*0.002); // two milliseconds

  if(!data||!(reference instanceof Float32Array)) return null;
  const {centered,energy,n}=data;
  const lo=Math.max(0,Math.floor((frame.position-SEARCH_SECONDS)*referenceRate));
  const hi=Math.min(reference.length-(n-1)*STRIDE-1,Math.ceil((frame.position+SEARCH_SECONDS)*referenceRate));
  if(hi<lo) return null;
  function score(start){
    let sum=0,squares=0,dot=0;
    for(let j=0;j<n;j++){
      const x=reference[start+j*STRIDE];
      sum+=x;squares+=x*x;dot+=x*centered[j];
    }
    const power=squares-sum*sum/n;
    return power/n>1e-6?dot/Math.sqrt(power*energy):0;
  }
  const coarse=[];
  let best={index:lo,correlation:-1};
  for(let i=lo;i<=hi;i+=STRIDE){
    const v=score(i);
    coarse.push({index:i,correlation:v});
    if(v>best.correlation) best={index:i,correlation:v};
  }
  const center=best.index;
  for(let i=Math.max(lo,center-STRIDE+1);i<=Math.min(hi,center+STRIDE-1);i++){
    const v=score(i);
    if(v>best.correlation) best={index:i,correlation:v};
  }
  let alternative=0;
  for(const point of coarse){
    if(Math.abs(point.index-best.index)<separate) continue;
    // Verify separation using the same sub-bin refinement around each
    // plausible competitor, so one coarse alignment doesn't hide ambiguity.
    alternative=Math.max(alternative,point.correlation);
    if(point.correlation<MIN_CORRELATION-0.25) continue;
    for(let i=Math.max(lo,point.index-STRIDE+1);i<=Math.min(hi,point.index+STRIDE-1);i++){
      if(Math.abs(i-best.index)>=separate) alternative=Math.max(alternative,score(i));
    }
  }
  const margin=best.correlation-alternative;
  return best.correlation>=MIN_CORRELATION&&margin>=MIN_MARGIN
    ? {...best,margin}:null;
}

export function analyzeFixturePair(reference,pair){
  const before=locateFixtureFrame(reference,pair?.before);
  const after=locateFixtureFrame(reference,pair?.after);
  if(!before||!after) return {category:'inconclusive'};
  const clockGapMs=(pair.after.timestamp-pair.before.timestamp)/1000-pair.before.frames/RATE*1000;
  const pcmGapMs=(after.index-before.index-pair.before.frames)/RATE*1000;
  let category='inconclusive';
  if(Math.abs(pcmGapMs)<=2){
    category=Math.abs(clockGapMs)<=2?'contiguous':'pcm-contiguous-clock-gap';
  } else if(Math.abs(pcmGapMs-clockGapMs)<=2&&Math.abs(clockGapMs)>2){
    category='pcm-clock-gap-agree';
  }
  const anchor=pair.anchor&&Number.isSafeInteger(pair.inputFrames)&&pair.inputFrames>=pair.before.frames
    ? locateFixtureFrame(reference,pair.anchor):null;
  const cumulative=anchor?(()=>{
    const clock=(pair.after.timestamp-pair.anchor.timestamp)/1000-pair.inputFrames/RATE*1000;
    const pcm=(after.index-anchor.index-pair.inputFrames)/RATE*1000;
    let category='inconclusive';
    if(Math.abs(pcm)<=2) category=Math.abs(clock)<=2?'contiguous':'pcm-contiguous-clock-gap';
    else if(Math.abs(pcm-clock)<=2&&Math.abs(clock)>2) category='pcm-clock-gap-agree';
    return {category,clockGapMs:+clock.toFixed(3),pcmGapMs:+pcm.toFixed(3),
      correlation:+anchor.correlation.toFixed(3),margin:+anchor.margin.toFixed(3)};
  })():null;
  return {category,clockGapMs:+clockGapMs.toFixed(3),pcmGapMs:+pcmGapMs.toFixed(3),
    minCorrelation:+Math.min(before.correlation,after.correlation).toFixed(3),
    minMargin:+Math.min(before.margin,after.margin).toFixed(3),cumulative};
}
