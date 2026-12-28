// Test-only receipt for the first bounded 31-second post-loop audio Watch.
// This is deliberately not a recovery algorithm: one clock/format fault
// retires the receipt, and samples from a later contiguous run cannot fill it.
import {locateFixtureFrame} from './pcm-fingerprint.mjs';

const CAPTURE_SECONDS = 31;
const ANCHOR_SECONDS = [1, 17];
const ANCHOR_FRAMES = 2048;

export function loopPairReceipt(player) {
  let firstUs, previousUs, previousFrames, rate, channels, frames = 0, packets = 0, fault = null;
  const anchors = ANCHOR_SECONDS.map(seconds => ({seconds, samples:[], timestamp:null}));
  function reject(reason) { fault ??= reason; }
  function accept(raw) {
    if (fault || frames >= CAPTURE_SECONDS * rate) return;
    if (!(raw instanceof ArrayBuffer)) return;
    const b = Buffer.from(raw);
    if (b.length < 28 || b[0] !== 2 || b[1] !== 1 || b[2] !== 0 || b[3] !== 0 || b.readUInt32LE(4) !== player ||
        b.readUInt32LE(16) !== b.length - 20) return reject('packet');
    const time = Number(b.readBigUInt64LE(8));
    const r = b.readUInt32LE(20), ch = b.readUInt16LE(24), n = b.readUInt16LE(26);
    if (!Number.isSafeInteger(time) || time > 604800000000 || !Number.isInteger(r) || r < 16000 || r > 96000 ||
        (ch !== 1 && ch !== 2) || !n || n > 8192 || b.length !== 28 + n * ch * 4) return reject('format');
    if (firstUs === undefined) { firstUs = time; rate = r; channels = ch; }
    if (r !== rate || ch !== channels) return reject('format changed');
    // Bound the error against the original sample clock as well as the
    // previous packet. Drift cannot accumulate into a synthetic receipt.
    if (Math.abs(time - (firstUs + frames * 1e6 / rate)) > 2000 ||
        (previousUs !== undefined && (time <= previousUs ||
          Math.abs(time - (previousUs + previousFrames*1e6/rate)) > 2000))) return reject('sample clock');
    const take = Math.min(n, CAPTURE_SECONDS * rate - frames);
    for (let i = 0; i < n; i++) {
      let mono = 0;
      for (let c = 0; c < ch; c++) {
        const value = b.readFloatLE(28 + (i * ch + c) * 4);
        if (!Number.isFinite(value)) return reject('nonfinite');
        mono += value / ch;
      }
      for (const anchor of anchors) {
        const start = anchor.seconds * rate;
        if (i < take && frames+i >= start && frames+i < start+ANCHOR_FRAMES) {
          if (anchor.timestamp === null) anchor.timestamp = Math.round(time+i*1e6/rate);
          anchor.samples.push(mono);
        }
      }
    }
    previousUs = time; previousFrames = n;
    frames += take;
    packets++;
  }
  function result() {
    const complete = !fault && rate !== undefined && frames === CAPTURE_SECONDS*rate;
    const packed = rate === 48000 ? anchors.map(anchor => {
      if (anchor.samples.length !== ANCHOR_FRAMES) return null;
      const samples = Buffer.alloc(ANCHOR_FRAMES / 4 * 2);
      for (let i=0;i<ANCHOR_FRAMES;i+=4) {
        samples.writeInt16LE(Math.round(Math.max(-1,Math.min(0.999969,anchor.samples[i]))*32768),i/2);
      }
      return {rate,position:anchor.timestamp/1e6,timestamp:anchor.timestamp,
        frames:ANCHOR_FRAMES,samples:samples.toString('base64')};
    }) : [null,null];
    return {complete, fault, firstSec: firstUs === undefined ? null : firstUs/1e6,
      sampleSeconds: rate === undefined ? 0 : frames/rate, packets, anchors:packed};
  }
  return {accept,reject,result};
}

// Readiness is diagnostic only. The two short independent waveform witnesses
// are not a substitute for the Rust application's two full 15-second matches.
export function assessLoopPair(result, reference, {scopeValid, independentA, boundAfterWrapMs}) {
  const waveform=result.anchors.map(anchor=>{
    const match=anchor&&locateFixtureFrame(reference,anchor);
    return match?{
      clockPosition:anchor.position,decodedPosition:match.index/48000,
      errorMs:+((match.index/48000-anchor.position)*1000).toFixed(3),
      correlation:+match.correlation.toFixed(3),margin:+match.margin.toFixed(3)
    }:null;
  });
  const waveformReady=waveform.length===2&&waveform.every(x=>x&&Math.abs(x.errorMs)<=50)&&
    Math.abs(waveform[1].decodedPosition-waveform[0].decodedPosition-16)<=0.02;
  const strictPairReady=result.complete===true&&result.fault===null&&
    result.sampleSeconds===CAPTURE_SECONDS&&scopeValid===true&&independentA===true&&waveformReady&&
    Number.isFinite(boundAfterWrapMs)&&boundAfterWrapMs>=0&&boundAfterWrapMs<=3000&&
    Number.isFinite(result.firstSec)&&result.firstSec>=0&&result.firstSec<5;
  return {strictPairReady,waveform};
}
