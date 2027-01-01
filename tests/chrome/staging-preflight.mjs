// Run every source-injection arm before spending runner time on real Chrome.
// The browser-dependent test stays excluded and no Puppeteer install is needed.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const testFile=fileURLToPath(new URL('./real-chrome.test.mjs',import.meta.url));
const base=Object.fromEntries(Object.entries(process.env)
  .filter(([key])=>!key.startsWith('BROWSER_PORT_CHROME_')&&key!=='BROWSER_PORT_REAL_CHROME_AGENT'));
const variants=[
  ['callback', {CALLBACK_CADENCE_PROBE:'1'}],
  ['audio track replacement', {AUDIO_TRACK_PROBE:'1'}],
  ['reader end', {READER_PROBE:'1'}],
  ['video reader end', {VIDEO_READER_PROBE:'1'}],
  ['video encoder close', {VIDEO_ENCODER_PROBE:'1'}],
  ['reader stall', {READER_PROBE:'stall'}],
  ['track', {CLOCK_PROBE:'1'}],
  ['web audio', {CLOCK_PROBE:'1',PROBE_AUDIO_PATH:'webaudio'}],
  ['buffer32', {CLOCK_PROBE:'1',PROBE_AUDIO_PATH:'track-buffer32'}],
  ['worklet', {CLOCK_PROBE:'1',PROBE_AUDIO_PATH:'worklet'}],
  ['track waveform', {CLOCK_PROBE:'1',PROBE_AUDIO_PATH:'track-waveform'}],
  ['fingerprint', {CLOCK_PROBE:'1',FINGERPRINT_PROBE:'1'}],
  ['fingerprint bounded', {CLOCK_PROBE:'1',FINGERPRINT_PROBE:'1',CLOCK_VARIANT:'bounded'}],
  ['fingerprint strict', {CLOCK_PROBE:'1',FINGERPRINT_PROBE:'1',CLOCK_VARIANT:'strict'}],
  ['deliberate drop', {CLOCK_PROBE:'1',FINGERPRINT_PROBE:'1',DROP_PROBE:'1'}],
  ['canonical waveform', {PAGE_IDENTITY_PROBE:'1',CANONICAL_WAVEFORM_PROBE:'1'}],
  ['handoff waveform', {CROSS_TAB_PROBE:'1',HANDOFF_CLOCK_PROBE:'1'}],
  ['startup PCM clock', {CLOCK_PROBE:'1',FINGERPRINT_PROBE:'1',STARTUP_PCM_PROBE:'1'}],
  ['startup PCM handoff', {CROSS_TAB_PROBE:'1',HANDOFF_CLOCK_PROBE:'1',STARTUP_PCM_PROBE:'1'}],
  ...['PAGE_IDENTITY','CROSS_TAB','PAUSE'].map(arm=>[
    'numeric metadata '+arm, {CLOCK_METADATA_PROBE:'1',[arm+'_PROBE']:'1'}
  ])
];
for(const [label,settings] of variants){
  const env={...base,...Object.fromEntries(Object.entries(settings)
    .map(([key,value])=>['BROWSER_PORT_CHROME_'+key,value]))};
  const result=spawnSync(process.execPath,[
    '--test','--test-reporter=tap','--test-name-pattern=^fixture-only capture variant',
    testFile
  ], {env,encoding:'utf8',timeout:20000});
  const output=(result.stdout||'')+(result.stderr||'');
  assert.equal(result.status,0,label+' staging failed:\n'+output);
  assert.match(output,/^# pass 1$/m,label+' did not execute staging');
  console.log('Staging passed: '+label);
}
