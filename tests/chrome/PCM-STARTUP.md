# Isolated Chrome PCM startup diagnostics

Use a disposable Chrome for Testing profile, the SDK-free loopback Agent,
and the locally generated independent A/B audio fixtures:

```sh
cd tests/chrome
BROWSER_PORT_CHROME_CLOCK_PROBE=1 \
BROWSER_PORT_CHROME_FINGERPRINT_PROBE=1 \
BROWSER_PORT_CHROME_STARTUP_PCM_PROBE=1 \
BROWSER_PORT_CHROME_PROBE_SECONDS=35 npm test
```

Set `PUPPETEER_CACHE_DIR` and `BROWSER_PORT_REAL_CHROME_AGENT` for the test
installation. To exercise candidate handoff instead, use
`BROWSER_PORT_CHROME_CROSS_TAB_PROBE=1`,
`BROWSER_PORT_CHROME_HANDOFF_CLOCK_PROBE=1`,
`BROWSER_PORT_CHROME_HANDOFF_BROWSE_TABS=3` and
`BROWSER_PORT_CHROME_STARTUP_PCM_PROBE=1` (omit the clock-probe flags).

The first and settled windows sample at most eight actual buffers per capture
path, with no joining across identities. A partial initial window is reported
when capture changes from TrackProcessor to WebAudio. The raw PCM is compared
with separately decoded fixtures at its measured rate (48 or 44.1 kHz) and
rejected if an independent other-deck reference also matches. The clock and
waveform intervals are compared separately. For the clock probe, each fixed
Watch also checks all received PCM against one immutable reference anchor;
relocation is diagnostic only. A constant offset may be handled by alignment;
any offset drift, discontinuity, wrong source or uncertain waveform is not
ready. The existing TrackProcessor-specific calibration verdict remains
independent of the same-rate receipt verdict.

On macOS, 512-sample TrackProcessor reads at 48 kHz can arrive in pairs with
duplicate or nearly duplicate timestamps even while the waveform is contiguous.
The actual fallback may run at 44.1 kHz with 2048-sample buffers. Independent
matches must use the observed sample rate; checking only 48 kHz incorrectly
rejects otherwise valid fallback PCM. Settled fallback continuity does not
prove startup continuity: the first WebAudio buffers may be ambiguous or
contain a sample slip even with continuous timestamps. Never join retired
Watches, weaken clock/consent guards, or infer product audio-match acceptance
from this diagnostic.
