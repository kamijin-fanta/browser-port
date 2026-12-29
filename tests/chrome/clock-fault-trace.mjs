// Test-only numeric trace for ordinary generated media. Do not retain PCM,
// modify the product clock, or change the media fixture to collect evidence.
export function createClockFaultTrace() {
  let activeScope = null, rows = [], lastWall = null, reports = 0;
  const number = value => Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
  return {
    observe(scope, clock, pending, frames, rate, timestamp, mediaSec, now, discards, total) {
      if (!scope || !clock || scope.mode !== 'track' || clock.mode !== 'track') return;
      if (scope !== activeScope) {
        activeScope = scope;
        rows = [];
        lastWall = null;
      }
      // For a held pair, the next actual frame belongs after the held
      // packet, not after the last committed packet.
      const previousUs = pending?.timestamp ?? clock.previousUs;
      const previousFrames = pending?.samples.length ?? clock.previousFrames;
      const inputFrames = clock.inputFrames + (pending?.samples.length ?? 0);
      const elapsed = inputFrames * 1e6 / clock.rate;
      const timestampValid = Number.isSafeInteger(timestamp) && timestamp >= 0;
      rows.push({
        frames, rate, timestampValid,
        intervalUs: timestampValid ? number(timestamp - previousUs) : null,
        intervalErrorUs: timestampValid ? number(timestamp - previousUs - previousFrames * 1e6 / clock.rate) : null,
        residualUs: timestampValid ? number(timestamp - clock.sourceUs - elapsed) : null,
        mediaErrorUs: number(mediaSec * 1e6 - clock.mediaUs - elapsed),
        minStepUs: number(clock.minStepUs),
        previousIntervalErrorUs: number(clock.previousIntervalError),
        callbackGapMs: lastWall === null ? null : number(now - lastWall),
        discardDelta: Number.isSafeInteger(discards) && Number.isSafeInteger(scope.initialTrackDiscards)
          ? discards - scope.initialTrackDiscards : null,
        total: Number.isSafeInteger(total) ? total : null,
        pending: Boolean(pending),
        deadlineRemainingMs: pending ? number(pending.deadline - now) : null,
      });
      lastWall = now;
      if (rows.length > 8) rows.shift();
    },
    fault(scope, pending, cause, now) {
      if (!scope || scope !== activeScope || !rows.length || reports >= 8) return null;
      reports++;
      const result = {cause, rows, pendingAtFault: Boolean(pending),
        deadlineRemainingMs: pending ? number(pending.deadline - now) : null,
        sinceLastCallbackMs: number(now - lastWall)};
      activeScope = null;
      rows = [];
      lastWall = null;
      return result;
    },
  };
}

export function stageClockFaultTrace(code) {
  if (code.includes("fixtureClockFaultTrace")) throw Error("clock metadata fixture hook already staged");
  function replaceOnce(needle, replacement) {
    if (code.split(needle).length !== 2) throw Error('clock metadata fixture hook must occur exactly once');
    code = code.replace(needle, replacement);
  }
  replaceOnce('  function handleAudioClockFault(cause) {', `
  const fixtureClockFaultTrace = (${createClockFaultTrace.toString()})();
  function handleAudioClockFault(cause) {
    const fixtureFault = fixtureClockFaultTrace.fault(audioScope, pendingTrackClockPair, cause, performance.now());
    if (fixtureFault) console.debug('[BrowserPort fixture] Clock metadata fault '+JSON.stringify(fixtureFault));`);
  // Read processor stats only in the staged test extension. No frames or
  // source identities are logged. The observation precedes removal of the
  // pending pair, so timeout and actual candidate rejection stay distinct.
  replaceOnce('    const pending = clearPendingTrackClockPair();', `
    fixtureClockFaultTrace.observe(audioScope, audioMediaClock, pendingTrackClockPair,
      samples.length, sampleRate, sourceClockUs, currentTimeSec, performance.now(),
      readAudioTrackDiscardCount(), audioTrackProcessor?.totalFrames);
    const pending = clearPendingTrackClockPair();`);
  return code;
}
