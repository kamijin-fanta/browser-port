// This replaces clock expressions ONLY in a copied fixture extension.
// The shipped content.js is not changed by this experiment.
import assert from 'node:assert/strict';

export function stageClockVariant(source,variant){
  assert.ok(['default','bounded'].includes(variant));
  if(variant==='default') return source;
  let code=source;
  function replaceOnce(needle,replacement){
    assert.equal(code.split(needle).length,2,'one exact clock probe hook');
    code=code.replace(needle,replacement);
  }
  // Keep the tightest observed frame period in the current source clock.
  // The candidate never renews the original source anchor. Whole-buffer
  // gaps remain much larger than this quarter-period, capped at 5 ms (below a 256-sample loss at 48 kHz).
  // This is a comparison hypothesis, not a guarantee against partial loss.
  replaceOnce('previousFrames: frames, inputFrames: frames };',
    'previousFrames: frames, inputFrames: frames, minStepUs: frames * 1e6 / sampleRate };');
  replaceOnce('const tolerance = Math.min(2000, Math.max(20, step * 0.2));',`
    const minStepUs = Math.min(c.minStepUs, step, frames * 1e6 / sampleRate);
    const boundedClockUs = Math.min(5000, Math.max(20, minStepUs * 0.25));
    const tolerance = c.mode === 'track' ? boundedClockUs : Math.min(2000, Math.max(20, step * 0.2));
    const cumulativeTolerance = c.mode === 'track' ? boundedClockUs : 2000;`);
  replaceOnce('Math.abs(sourceClockUs - c.sourceUs - elapsed) > 2000',
    'Math.abs(sourceClockUs - c.sourceUs - elapsed) > cumulativeTolerance');
  replaceOnce('c.previousUs = sourceClockUs;','c.minStepUs = minStepUs;\n    c.previousUs = sourceClockUs;');
  return code;
}
