![BrowserPort Logo](./icons/logo.png)

BrowserPort is a Chrome extension + desktop agent relay for sending browser video/audio to local creative/video apps.

[日本語版 README](./README_JP.md) | [Contributing](./contributing.md)

## Overview

- Chrome extension captures media from Chrome tabs.
- Desktop `agent` receives streams over local WebSocket (`ws://127.0.0.1:1844` by default).
- Agent outputs to:
  - `Spout2` on Windows
  - `Syphon` on macOS
  - `NDI` when NDI Runtime is available on the host
- Output can be consumed by OBS, VDMX6, and other VJ/video tools.

## Flow

BrowserPort captures video in Chrome, relays it to a local native process, and republishes it through low-latency media interop outputs (Spout2/Syphon/NDI).

```mermaid
flowchart LR
  A[Chrome Tab] --> B[BrowserPort Chrome Extension]
  B -->|WebSocket<br/>ws://127.0.0.1:1844| C[BrowserPort Agent]
  C --> D[Spout2 Output<br/>Windows]
  C --> E[Syphon Output<br/>macOS]
  C --> F[NDI Output<br/>NDI Runtime]
  D --> G[OBS / Resolume / VJ Apps]
  E --> G
  F --> G
```

## Install

Download the latest artifacts from GitHub Releases:

- https://github.com/kamijin-fanta/browser-port/releases

Use matching versions for the Chrome Extension and Agent. Do not mix different version numbers.

| Component | Example file |
| --- | --- |
| Agent (Windows MSI) | `browser-port-<version>-x86_64-pc-windows-msvc-unsigned.msi` |
| Agent (Windows standalone) | `browser-port-<version>-x86_64-pc-windows-msvc.exe` |
| Agent (macOS) | `browser-port-<version>-aarch64-apple-darwin-unsigned.dmg` |
| Agent (Linux) | `browser-port-<version>-x86_64-unknown-linux-gnu-linux-installer.tar.gz` |
| Chrome Extension | `browser-port-chrome-extension-<version>.zip` |

## Quick Start

1. Install or launch the Agent from the release package.
2. Open `chrome://extensions`, enable Developer mode, then load the unzipped extension package.
3. Start streaming from the extension.
4. Select BrowserPort output in your target app (Spout2/Syphon/NDI).

## Notes

- On macOS, use Syphon instead of Spout.
- On hosts without NDI Runtime, NDI output remains unavailable while BrowserPort itself still runs.

Leaving the page stops that tab’s capture. Returning with the browser’s Back button does not restart it: assign the tab again to continue. Merely switching tabs does not stop playback or capture. When browsing another tab, click **配信タブへ移動** (return to streaming tab) on the assigned player to bring its tab and window to the foreground without changing capture, playback or grants. Reassignment remains a separate action.

### Local, capture-scoped playback control (v1)

For compatible local apps, assign the active tab first, then click **この動画のローカル再生操作を許可** in the BrowserPort popup. This grants play, pause and seek for the **current video only** to native apps on the same computer. Click **許可を取り消す** to revoke it. Navigation, capture replacement, and reconnect do not carry the permission forward. Permission does not start playback or send the video to any app's output. To additionally permit rate changes, use the separate **速度変更も含めて許可** button. It requires an Agent advertising `videoControlRateV1` and creates a fresh exact-media token; older and ordinary playback grants do not permit speed changes. **速度・ループ変更も許可** additionally opts in to native end-of-video looping, requiring an Agent advertising `videoControlLoopV1`. It creates a new exact-media token; the ordinary and rate-only grants cannot change looping.

For a one-step alternative, **割当＋再生操作を許可** (assign and allow playback controls) explicitly assigns the current tab and permits only ordinary local play/pause/seek for that initial capture. It waits up to five seconds for the same reviewed media and Agent to become ready. If unavailable, assignment can still succeed without permission; the popup distinguishes an unconfirmed grant. Ads, changed media, navigation or tab changes do not inherit permission. Speed/loop are separate opt-ins; no playback or Program output starts automatically.

Protocol: open `ws://127.0.0.1:1844/video-control-v1` without an Origin header. The Agent sends `{"type":"video-controls-v1","instance":"…","sources":[...]}`; each entry has `playerId`, `generation`, `title`, and `token`. For apps also using `/video-watch-v1`, require the same top-level Agent instance, player and generation as the already selected capture. Pin the token at the operator's selection rather than replacing it automatically. The same socket accepts **one** `{"type":"video-control-v1","playerId":1,"generation":"…","token":"…","action":"pause"}`. Use `play`, `pause` or `seek`; only `seek` takes a `time` field, in seconds inside the video's current seekable range. A separately rate-authorized row advertises `"rateAllowed":true` and accepts `"action":"rate","rate":1.04` (finite 0.5–2.0, no `time`). Rate changes never start or seek video; a non-1x rate retires the fixed-rate audio watch, and returning to 1x creates a fresh audio generation. Check a fresh same-token playback observation after acceptance. A separate loop-authorized row advertises `"loopAllowed":true`; send `"action":"loop","loop":true` (or `false`, boolean only, no time/rate). This toggles the exact HTMLMediaElement loop attribute; it does not seek, play, capture or route output, and the fresh playback state reports optional `loop`. At EOF the browser itself loops the selected visual (not a DJ position synchronization). On revoke, replacement or disconnect the extension restores only its own still-unchanged attribute on that exact element, never a different element or an outside mutation. The Agent returns `{"type":"video-control-result-v1","status":"…"}` and closes. `accepted` means the exact media accepted the operation, not that a seek or presentation has finished. `not-seekable`, `rejected`, `unavailable`, `selection-ended`, and `unconfirmed` are not confirmations. Do not retry automatically. A native app should require a new operator action after a failure.

For an explicit paused Play that must not resume the wrong position (for example, preparing an independent audio comparison), require a fresh playback state with `guardedPlayV1: true`, `seekEpoch`, and a paused, non-seeking, non-ended 1× clock. Send `action:"play"`, `expectedSeekEpoch` and `expectedPausedPositionCs` (rounded centiseconds, both mandatory) on the exact reviewed grant. The Agent and extension recheck the epoch, paused position and rate before dispatch/execution. A stale report, unsupported extension, changed clock or replaced permission rejects the command; ordinary unguarded Play remains unchanged. Never fall back to unguarded Play when a guarded command fails. An accepted result still requires a fresh moving clock and media before an application starts a comparison.

The isolated Chrome pause/resume fixture also has an opt-in paired-PCM readiness diagnostic (BROWSER_PORT_CHROME_PAUSE_PROBE=1 BROWSER_PORT_CHROME_PAUSE_PAIR_PROBE=1). After the guarded Play it binds a fresh 31-second Audio Watch on each already selected synthetic source and measures 35 seconds of sample-clock continuity without rebinding. It reports the longest continuous run, discontinuities, source identity and closure for each deck, followed by the explicit pair-ready verdict. A negative verdict is diagnostic evidence, not authorization to relax sample-clock validation or a successful native-app audio alignment.

This is a loopback-only interface for trusted local apps, not an authentication boundary against other software on the computer. It does not change the older BrowserPort control protocol or the read-only video watch. Do not log the per-capture token.

### Capture-scoped video page hint (v1)

The local `/video-watch-v1` source list can optionally include a
`youtubePageVideoId` (11 ASCII characters) for an explicitly captured
canonical HTTPS YouTube watch page on the same machine. It is a page
context hint scoped to that capture generation, not proof of the content
currently decoded or heard. Never infer matching audio, playback
authorization, or Program routing from it. A replacement capture cannot
inherit the previous hint; older clients may ignore the field. No URL,
other query parameters, fragment or browsing history is sent by this field.

### Capture-scoped audio watch (v1)

Native clients can use `ws://127.0.0.1:1844/audio-watch-v1` with no Origin
header to listen to **one already assigned, playing** source. The extension
must support `audioWatchV1`; a paused source, a source with no audio and an
old extension may all produce an empty list. Normal BrowserPort assignment
and browser permission still apply. The watch cannot start capture or change
playback.

The first reply is an `audio-sources-v1` list with `protocolVersion:1` and up
to four `sources` containing `playerId`, `generation` and `title`. On the
same socket the client sends `{"type":"audio-bind-v1","playerId":1,"generation":"…"}`
and waits for an exact `audio-bound-v1` reply. The connection then carries
canonical audio PCM packets and scoped `playback` clock reports with
`currentTime`, `duration`, `playbackRate`, `paused`, `seeking` and
`playerId`, without other tab metadata. The stream is bounded to 22 seconds
per legacy bind. For correlated media only, an explicit request with
`captureSeconds:31` is supported when the list advertises
`pairedCaptureV1:true` (38 s hard watch limit). The new
`longCaptureV1:true` negotiates exactly `captureSeconds:63` (70 s hard
watch limit); the bound reply echoes the requested duration. The longer
scope is one selected socket and generation, never a renewal or a fallback.
It enables a continuous PCM comparison without joining separate watches.
For a single longer receipt, the optional list capability
`continuousCaptureV1:{"minSeconds":60,"maxSeconds":383}` uses a separate
`audio-bind-continuous-v1` message with the selected `playerId`,
`generation`, exact listed `mediaIdentity`, and integer `captureSeconds`
in that range. The response must be `audio-bound-continuous-v1` and echo
all four fields. Older Agents reject the new message type; clients must
not downgrade or renew the Watch. The fixed hard lifetime is the
requested duration plus seven seconds from bind, up to 390 seconds.
The scope stays read-only and closes on any further client message,
source retirement, missing PCM or reader lag; normal browser permission
and playback-clock restrictions continue to apply. The Agent does not
certify sample count, sample-clock continuity, matches or whole-song
coverage: the receiving client must validate the entire bounded receipt.
This is transport support, not automatic longer capture by the extension.

Client sample-clock continuity still has to be verified; a positive bind is
not proof of a complete capture. Every mode ends if PCM is missing or the
reader lags, and ends permanently
on interruption, replacement or disconnect. Select afresh after an end;
never reuse the previous capture. Audio timestamps are still estimates,
not calibrated sample clocks. If a captured audio track is removed or
replaced without changing the video element, the old audio watch ends
before any further PCM can be relayed from the removed track. A new live
track on the same still-assigned video can start a fresh audio watch;
it does not change the video watch, playback permission or another deck.
A missing previously selected track never falls back to the old audio
graph. This does not join audio across the change or relax sample-clock
continuity. The legacy protocol is unchanged.

The TrackProcessor clock keeps its original sample/media anchor and a bounded
cumulative timestamp envelope (at most 5 ms, also limited by the smallest
observed buffer). A single shorter return after an accepted positive timing
excursion may exceed the adjacent-step bound only if the cumulative residual
returns within the strict 2 ms envelope, the additional interval error is
at most 2 ms and below a third of the shortest buffer, and the same reviewed
scope has usable unchanged discard statistics. A larger positive gap is
not published provisionally; the separate one-buffer paired guard below is
required. Missing whole buffers, duplicate/backward clocks and WebAudio
exceptions remain rejected. It does not prove the absence of every possible partial sample
loss, and never reconnects or combines retired watches. In the independent
synthetic A/B candidate-browsing diagnostic (CI 52347522834), B was retired
on 26.3 ms followed by 16.2 ms for 1024-sample 48 kHz buffers; identifiable
waveforms proved zero sample gap for these frames, and the cumulative source
clock returned to within 0.7 ms. The strict candidate-watch assertions remain
unchanged. The revised guard has a deterministic regression for those
intervals; real-browser repeatability is separately measured.

The repeat run 52350310910 reached a different fault: opening the second
unassigned candidate caused hidden A to retire on a **27.3 ms** step
(expected 21.333 ms), with no reported discard and independently located
contiguous PCM (0 samples missing, clock +5.967 ms, cumulative +5.9 ms).
The next run 52353257396 measured an actual ordinary paired handoff with a
+5.766 ms adjacent step (cumulative +6.000 ms, identifiable PCM gap 0).
The next raw buffer arrived 15.4 ms later, with unchanged discard stats,
a -5.833 ms adjacent step, independently identified PCM gap 0, and
cumulative residual +0.167 ms against the original anchor. All public
CI acceptance steps passed; this is synthetic Chrome evidence, not
evidence about every Chrome or YouTube playback.

For this specific longer-buffer pattern, a reviewed TrackProcessor scope
with usable unchanged discard stats can now hold one suspect buffer
without publishing it. Only the immediate next actual buffer, within a
fixed deadline (two shortest periods plus 20 ms, capped at 100 ms),
may commit the pair. Each buffer period must be at least 20 ms; both
excursions are bounded by min(7 ms, one third of the smallest period),
the previous and final residuals must be within 2 ms of the original
anchor. The existing media position, source, reader, processor and
scope must remain current. Otherwise the old Watch is retired and the
suspect buffer discarded before subsequent PCM; timeout also retires it.
No re-anchoring, interpolation, or joining of retired watches occurs.
Deterministic regression replays the measured intervals and rejects
whole-buffer loss, unpaired/overshooting returns, duplicate/backward
clock, missing/changed discard stats, changed processor/media/rate,
shorter buffer, and timeout. As with the older guard, hidden partial loss
cannot be ruled out by timestamps alone. The copied synthetic fixture
can report the staged and accepted raw pair independently; hosted Chrome
repeatability for this new guard must be checked separately.

A later independent candidate-browsing run (CI 52669404116) retired B
while opening the second unassigned tab. The synthetic waveform identified
zero missing PCM samples in both the late buffer and its next actual buffer:
prior cumulative residual -3.100 ms, adjacent error +5.967 ms to +2.867 ms,
then -5.933 ms to -3.067 ms, with unchanged discard statistics. For this
exact 48 kHz/1024-frame geometry the crossing pair may remain within the
existing 5 ms cumulative envelope on either side of the original anchor;
the existing 7 ms pair interval, 500 us return to the previous residual,
fixed deadline and all media/reader/scope/discard conditions remain required.
Both real packets are held until proof; no larger clock envelope or
interpolation is introduced. The strict candidate test is unchanged, and
a deterministic regression reproduces and exercises rejection boundaries.

The synthetic Chrome clock probe accepts a 67-second stationary diagnostic (`BROWSER_PORT_CHROME_CLOCK_PROBE=1 BROWSER_PORT_CHROME_PROBE_SECONDS=67`) for the negotiated 63-second Watch on A/B. It reports continuity and generation without reconnecting; a negative readiness result is not a successful match.

The paced loopback Agent regression uses synthetic PCM only: replacement
ends A at 34 s, the legacy paired B watch ends at 38 s, and the continuous
B watch receives exact uninterrupted samples through its 70 s hard limit.
