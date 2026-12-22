# Contributing

## Prerequisites

- Rust stable toolchain
- Git submodules
- Platform dependencies:
  - Windows MSI build: WiX Toolset v3 (`candle.exe`, `light.exe`)
  - macOS installer build: `hdiutil`, `sips`, `iconutil`

## Clone

```bash
git clone --recurse-submodules <repo-url>
cd browser-port
```

If already cloned:

```bash
git submodule update --init --recursive
```

## Run locally

```bash
cd agent
cargo run --bin browser-port
```

Optional bind override:

```bash
BROWSER_PORT_AGENT_BIND=127.0.0.1:1844 cargo run --bin browser-port
```

PowerShell:

```powershell
$env:BROWSER_PORT_AGENT_BIND = "127.0.0.1:1844"
cargo run --bin browser-port
```

## Check the extension

From the repository root, with Node.js 24 (the version used by CI):

```bash
node --check extention/background.js
node --check extention/content.js
node --check extention/popup.js
node --test tests/*.test.mjs
```

These tests use mock Chrome APIs. They are not evidence of capture, permissions,
or playback working in a real browser.

### Experimental extension-owned local relay

The popup's **拡張機能からローカル中継（実験的）** setting is **off by default**.
When enabled, the content script sends the existing protocol through a
Chrome runtime Port and the extension service worker owns a separate WebSocket
per explicitly assigned capture. Only numeric loopback `ws://127.0.0.1:PORT/`
or `ws://[::1]:PORT/` root addresses are accepted. No host permissions are
added, no automatic page-origin fallback is attempted, and the Agent protocol
is unchanged. A normal capture still requires the toolbar assignment and
native playback still needs the explicit per-video grant.

Port identity must match the assigned top-frame document and capture ID.
A candidate can open its Port while preparing, but cannot register with the
Agent until its assignment is acknowledged. Revoking, navigating, replacing
or changing settings closes the associated connection; another deck is not
affected by a single-deck stop. Worker restart loses old assignments, so the
operator must explicitly assign again. Binary packets are base64-encoded for
Chrome's JSON Port transport; 8 MiB of outstanding data (and at most 256
unacknowledged packets) are allowed in the content script, with a separate
8 MiB WebSocket buffer limit in the worker. On overload, the relay closes
rather than skipping compressed frames. Normal reconnect starts a new
socket/keyframe sequence. Already queued socket data may finish sending during
WebSocket close. This experiment has not established CPU/GPU cost at 60 FPS.

The mock suite checks unauthorized senders, exact A/B identity, pending
assignment and navigation, no direct fallback, sequence/queue limits, and
binary packet equality. A separate optional test launches a locally built
real Agent on a temporary loopback port with NDI disabled; it runs the
production content and worker code under simulated Chrome APIs and real
WebSockets, selecting A/B PCM and video watches, exercising an explicit
B-only seek grant, and checking A retirement while B remains connected:

```bash
BROWSER_PORT_RELAY_AGENT="$PWD/agent/target/debug/browser-port" \
  node --test --test-name-pattern="extension-owned transport relays" \
  tests/background-assignment.test.mjs
```

On Linux a relay-only build avoids the proprietary NDI dependency:
```sh
cargo build --manifest-path agent/Cargo.toml --locked --no-default-features --bin browser-port
BROWSER_PORT_RELAY_AGENT="$PWD/agent/target/debug/browser-port" \
  BROWSER_PORT_RELAY_ONLY_AGENT="$PWD/agent/target/debug/browser-port" \
  node --test tests/background-assignment.test.mjs
```
The second variable specifically tests an NDI-disabled build, including
refusal to turn on NDI even if availability is overridden. For normal
builds ensure the runtime libraries are reachable. These tests check
synthetic packets, not browser capture or native video output.
For a paced two-deck synthetic load comparison (real Agent, simulated Chrome
Port; no encoder or decoder), opt in separately:

```bash
BROWSER_PORT_RELAY_AGENT="$PWD/agent/target/debug/browser-port" \
  BROWSER_PORT_RELAY_BENCH=1 \
  node --test --test-name-pattern="two-deck sustained packet benchmark" \
  tests/background-assignment.test.mjs
```

It sends 300 frames per deck at a target 60 frames/s, 62,500 payload bytes
per frame (30 Mbps per deck), verifies every packet's complete payload,
sequence, flags, and player number, and reports queued-to-received
latency plus Node CPU time (not Agent CPU or browser CPU). No timing
threshold is enforced. On a Linux test host with Node 24, alternating
three earlier and three optimized byte-decoding trials:

| Result | Iterator + mapping callback | Preallocated byte loop |
| --- | --- | --- |
| Frames per deck | 300 in each measured run | 300 in each measured run |
| Delivered packet rate per deck | 55.58–59.65/s | 59.86–59.91/s |
| Node CPU time, three-run median | 5385.7 ms | 2481.1 ms |
| Worse-deck p95 latency, three-run median | 376.37 ms | 56.93 ms |

One additional early baseline run timed out. A separate baseline run
delivered 53.95 packets/s with high queue latency. The optimized
implementation delivered every packet in all four completed candidate
runs; the worst-deck p95 varied 43.78–148.48 ms, so this is not a low-latency
guarantee. The test specifically removes the per-byte iterator callback;
limits, identities, and packet framing are unchanged.

Actual Chrome/YouTube local-device permission behavior, MV3 worker lifetime,
capture performance and 60 FPS are **not** established by that test.
Use the dedicated profile below; explicitly enable the experiment, decline
any unexpected site-origin permission, then verify A/B video, audio and native
control before considering default enablement.

### Independent A/B smoke check in Chrome

Use a dedicated test profile without sync, load this checkout's `extention/`
directory as an unpacked extension, and point it to a test Agent on loopback.
Use only media you intend to capture. Leave the usual browser profile and any
existing Agent alone.

1. Open two different short videos in separate tabs and assign each tab to a
   different player through the extension popup. Confirm both have their own
   picture and playhead in the receiver.
2. Pause and seek one tab from the popup. Verify only that tab changes, and the
   seek does not resume playback. If checking native playback, use the popup's
   explicit opt-in for just that video and verify revoking it stops native
   control without pausing either tab.
3. Keep A paused and reconnect to the test Agent. Confirm its current playhead
   is reported again without resuming the tab; native control requires a fresh
   grant. Never silently accept a denied browser or site permission.
4. If checking YouTube, navigate within A while B stays open. The old video
   watch must end at the transition, and a compatible receiver must not reuse
   its prior selection or permission for the new media. Close A and confirm B
   is still live.

Record the checkout commit, OS, Chrome and Agent versions, and outcomes for A
and B separately. Mark any route you did not test (e.g. video output, PCM, real
YouTube) as unverified. Remove the unpacked extension from the test profile when
the check is over.

## Build Artifacts Locally

Resolve versions from git state first:

```bash
./scripts/versioning/resolve-version
```

### Windows (MSI + standalone)

```powershell
cd agent
.\installer\windows\build-msi.ps1 `
  -Target x86_64-pc-windows-msvc `
  -OutputDir "$PWD\target\dist" `
  -Version "<full-version>" `
  -ManifestVersion "<release-version>"
```

### macOS (DMG + standalone)

```bash
cd agent
OUTPUT_DIR="$PWD/target/dist" \
TARGET_TRIPLE="$(rustc -vV | awk '/host:/ {print $2}')" \
VERSION="<full-version>" \
MANIFEST_VERSION="<release-version>" \
APP_VERSION="<release-version>" \
./installer/macos/build-dmg.sh
```

### Linux (installer tar + standalone)

```bash
cd agent
OUTPUT_DIR="$PWD/target/dist" \
TARGET_TRIPLE="$(rustc -vV | awk '/host:/ {print $2}')" \
VERSION="<full-version>" \
MANIFEST_VERSION="<release-version>" \
./installer/linux/build-tar.sh
```

### Chrome extension zip

```powershell
./extention/package-extension.ps1 `
  -OutputDir "$PWD/extention/target" `
  -Version "<full-version>" `
  -ManifestVersion "<release-version>" `
  -VersionName "<full-version for dev only>"
```

## Versioning and Releases

- Single source of truth is `git tag` in `vMAJOR.MINOR.PATCH` format.
- Release tag on `HEAD`:
  - `RELEASE_VERSION = X.Y.Z`
  - `FULL_VERSION = X.Y.Z`
- Non-tag commit:
  - nearest release tag is used as base
  - `FULL_VERSION = X.Y.Z-dev.<N>+g<sha>`
- If no release tag exists, baseline `v0.1.0` is used.

Resolver script:

```bash
./scripts/versioning/resolve-version
```

Outputs fixed keys:

- `RELEASE_VERSION`
- `FULL_VERSION`
- `IS_TAG_RELEASE`
- `TAG_NAME`
- `COMMITS_SINCE_TAG`
- `SHORT_SHA`

Chrome extension packaging policy:

- `manifest.json` in repository is not edited.
- Staged extension manifest always sets `version=<release-version>`.
- Dev build only: staged manifest adds `version_name=<full-version>`.

Release operation:

1. Create and push tag: `git tag vX.Y.Z && git push origin vX.Y.Z`
2. CI validates tag format (`^v[0-9]+\.[0-9]+\.[0-9]+$`)
3. CI uploads matrix artifacts and publishes GitHub Release for that tag

## CI Workflow

`build-artifacts.yml` runs on `push`, `pull_request`, and manual dispatch.
Routine pushes to `yt-deck-browserport-integration` run the Linux extension
test job only. They do not package installers or publish a release. Other refs
and events retain their existing behavior; a `v*` tag push additionally
triggers GitHub Release publishing.

Matrix targets:

- `windows-latest` (`x86_64-pc-windows-msvc`)
- `ubuntu-latest` (`x86_64-unknown-linux-gnu`)
- `macos-15` (`aarch64-apple-darwin`)

Per job outputs uploaded as an artifact:

- installer package
- standalone binary
- `browser-port-chrome-extension-<version>.zip`

## Repository Layout

- `agent/`: Rust relay/output helper
- `extention/`: Chrome extension sources (directory name kept as `extention`)
- `agent/installer/windows/`: Windows installer build script
- `agent/installer/macos/`: macOS installer build scripts
- `agent/installer/linux/`: Linux installer tarball build script
- `scripts/versioning/`: git tag driven version resolution scripts
- `.github/workflows/`: CI workflows

## Runtime Notes

- Windows launches as tray app by default.
- macOS launches as menu-bar app by default.
- macOS bundled app registers itself as a login item via `SMAppService` on launch.
- Set `BROWSER_PORT_HEADLESS=true` to disable tray/menu-bar startup mode.
- Set `BROWSER_PORT_TRAY=true` to force tray/menu-bar mode when supported.

## Troubleshooting

- Tray icon present but no process:
  - This is usually a stale shell icon cache entry.
  - Restart Explorer (Windows) or relaunch the app.
- Second launch does not open another tray icon on Windows:
  - Expected behavior (single-instance guard enabled).
- Extension shows disconnected:
  - Verify agent is running.
  - Verify WebSocket URL in extension settings (`ws://127.0.0.1:1844` by default).


### Correlating the two local watches

A recent extension may supply an optional, independent UUID `mediaKey`
on both `audio-source-v1` and `video-source-v1` start messages. It changes
with the concrete media revision, not just the tab title or player number;
audio restart on the same media does not rotate it. The local Agent binds
the UUID to the actual extension connection and adds an optional
`mediaIdentity` to the corresponding audio/video source offers. Both
watch lists carry the same Agent `instance`. Compare all three of
Agent instance, player number and **media identity** to associate
a historical audio capture with the currently reviewed video source.
Independent watch generations still gate each operation and must never
be equated or replaced by this label. Old publishers without a valid key
remain supported and cannot establish cross-watch correlation. The label
is not a playback grant; local playback control continues to require
an explicit separate, current video permission. Do not include it in
copied user summaries or telemetry. Only the local connection gets
correlation labels; no URL, title or media payload is encoded in the label.

### Live keyframe cadence

The content encoder keeps the configured keyframe interval as a frame-count
ceiling, but requests an independent keyframe after at most two seconds of
monotonic elapsed time on the next accepted frame. This prevents a 5 fps tab
from waiting 24 seconds with the default 120-frame interval. Backpressure,
a stalled frame source, or an encoder error can delay actual delivery; this
is not a promise of a new picture while the source is stalled. Seek and
source replacement still force their own keyframes.

### Scoped audio sample clock

The PCM wire timestamp for a continuous scope is anchored once to the
media position and then derived from the actual AudioData/AudioProcessing
sample clock and accepted frame count. Both adjacent and cumulative
source-clock continuity and the media-time anchor are checked. Missing
buffers, duplicates, format changes, media jumps and missing source clocks
retire the scope; legacy forwarding is still separate. Repeated bad
MediaStreamTrackProcessor clocks (observed as paired duplicate timestamps
on macOS) trigger the existing WebAudio graph fallback once per capture,
with a new scope and no old callback forwarded across the switch.

For macOS Chrome for Testing with a newly created **non-signed-in** test
profile and strictly synthetic local media, Chromium's documented
`--use-mock-keychain` avoids prompts accessing the real user's keychain.
Do not use this option with a normal profile, account or sensitive data.
See https://chromium.googlesource.com/chromium/src/+/main/docs/mac_build_instructions.md .

Native M1 Pro Chrome for Testing 159 rehearsal (local synthetic 15 fps
A/B, real Agent and yt-deck; no account or real keychain): the corrected
automatic fallback matched A +2.01 s (target +2.00) and B -2.96 s
(target -3.00) from independent 15-second windows, while both decoded
16 pictures and both had same-media audio/video/control correlation.
B matched -2.98 s through an A pause/play, A matched +2.05 s through
B seek. This validates the normal direct relay path, not YouTube ads,
external presentation FPS, or an experimental transport switch.

### Live settings changes and transport switching

On an unchanged, live media element, saving settings now retires the old
relay socket and scoped grants but preserves the captured tracks and
working audio graph. Encoder-related settings restart only the video
encoder; transport-only settings keep it and request a new keyframe.
An ended/replaced media still follows the existing guarded recapture.
Previous playback grants cannot be carried over the new connection.

Native M1 Pro / Chrome for Testing 159 actual synthetic dual-deck
acceptance at 15 fps: starting with extension-owned relay yielded A
+2.00 / B -2.97 s and 16 decoded frames each. Previously switching from
direct to extension relay recaptured both playing elements and supplied
silent PCM. The new path retained two audio/video same-media pairs,
revoked both old grants, and matched A +2.02 / B -2.98 after direct→relay;
then +2.02 / -2.97 after 30→5 Mbps encoder reconfiguration; and
+2.00 / -2.96 after relay→direct. Each step decoded 16 frames per deck.
No account, real keychain, ordinary extension or Agent was used.
This checks the local fixture, not 60 fps load or YouTube advertising.

### YouTube advertisement boundary (native Chrome, 2026-12-21)

In dedicated Chrome for Testing on Apple Silicon, a public YouTube MV
was decoded at 1920x1080 (16 fresh H.264 frames) and matched to a local
reference at -0.13 s (score 0.985); after a toolbar seek, -0.10 s
(score 0.834). The extension-owned loopback relay worked with page local
network access denied. A capture begun around preroll initially returned
silent PCM; a fresh Watch during content restored it. A subsequent
normal-content run of the ad-aware candidate matched after seek at
-0.09 s (score 0.976). The actual site's advertising schedule could not
be deterministically repeated.

For deterministic native Chrome acceptance, a loopback synthetic video
fixture simulated the YouTube player class transitions (test-only host
override). Assignment during a simulated advertisement reports
"広告終了待ち", creates no source/control grant, and waits without
publishing ad media. On end, it binds new scopes; during a midroll,
retire both sources and the control token but retain an unchanged live
MediaStream/audio graph. A fresh captureStream of the same still-playing
element reproduced silent PCM; keeping the graph resolved it. If the
element, source, stream or live track identity changed, use a fresh bind.
No ad data is sent while held; a different page or explicit stop cannot
resurrect an old capture or grant.

Native synthetic test: initial hold 0/0 source counts; after end, same
media video/audio pair, 16 decoded frames, +2.02 s vs +2.00 (score
0.918). Midroll 0/0 sources; after end, logged reuse of live graph,
new Video Watch generation 2 (16 decoded frames), +2.02 s (score 0.970).
No repeated selection or page-local network access required. This is a
controlled actual-Chrome class-boundary test, not proof that every real
YouTube ad variant has the same behavior. Mock tests cover initial and
transient ads, previous media/permission retirement, navigation to a new
ad, unrelated deck preservation and an explicit stop. 62 Node tests
passed, two optional load/live-agent cases skipped.

### Repeatable real Chrome acceptance (Linux)

The integration-branch Linux smoke also runs a headful Chrome for Testing
in Xvfb using a fresh, disposable profile, the actual unpacked extension,
and the SDK-free relay Agent. It generates two local H.264/AAC clips
with distinct tones. Puppeteer uses the browser extension toolbar action
([Chrome action API](https://developer.chrome.com/blog/debug-extensions-puppeteer-devtools-agents)),
rather than granting synthetic host permissions or opening popup HTML as
a normal tab. Assertions cover actual video and PCM on both decks,
same-media correlation, explicit B-only seek permission/revocation, and
continued B capture after A stops. The live settings scenario additionally
changes extension-owned → direct → extension-owned transport, including a
bitrate change while both videos are playing. CDP Network events confirm
actual page WebSocket handshakes and closure (no permission changes).
Each stage must yield separate non-silent audio and video for both decks,
fresh scoped generations, and refusal of the old playback permission.
No tab reassignment or media restart is required during settings changes.
The same-element resource scenario changes A's existing HTMLVideoElement
to the second generated clip without navigation. The assigned document
may recapture it, but the old audio/video watches and native playback
permission must retire. The new A media identity must match its own
audio/video, and the old B watches must deliver fresh PCM and keyframes
without changing their generations or media identity.
The document replacement scenario navigates A to a new loopback
document while B is still playing, then confirms that A does not
implicitly capture the new document and the old grant cannot pause it.
Only a new toolbar assignment starts A again; B retains its scope
generations and media identity even when both tabs now play the same
synthetic media bytes. No account or external media is needed.

Run locally with Node 24, FFmpeg, and a display (or Xvfb on Linux):

```sh
cargo build --manifest-path agent/Cargo.toml --locked --no-default-features --bin browser-port
cd tests/chrome
PUPPETEER_SKIP_CHROME_HEADLESS_SHELL_DOWNLOAD=true npm ci
BROWSER_PORT_REAL_CHROME_AGENT="$(pwd)/../../agent/target/debug/browser-port" xvfb-run -a npm test
```

On an existing display omit `xvfb-run -a`. The test uses an isolated
profile and leaves the Chrome sandbox enabled by default. The disposable
GitHub-hosted runner explicitly opts out of the Chrome sandbox for this
local synthetic fixture only; do not opt out on a normal workstation.
This is a functional test, not a benchmark, DRM test, or YouTube ad test.
CI repeats with `BROWSER_PORT_CHROME_CLOCK_PROBE=1` in a fresh profile,
separate from the control/navigation test so the extra observation
time cannot change its media positions. This mode records two bounded
17-second fixed PCM scopes, stationary and with four tab activations.
It reports adjacent sample-clock gaps over 2 ms, longest observed
runs, and scoped retirement reasons. For sample-clock retirements, it
also reports the capture path (TrackProcessor or WebAudio) and a fixed
fault category (duplicate, backward, short or long interval, cumulative
drift, or invalid source clock). If Chromium exposes
[TrackProcessor discarded-frame stats](https://chromium.googlesource.com/chromium/src/third_party/+/e3dcc3150517c2071383b0664f2835094c1efbde),
the diagnostic adds whether a discard was reported since this watch
began. This does not identify which frame caused the gap; an unavailable
counter is not evidence of zero discards. These diagnostics omit media identity,
PCM, URLs and raw times. The probe does not concatenate distinct
generations, guarantee a full Rust alignment result, or measure a
physical audio output.

To compare capture paths, CI repeats the clock probe in both orders with
fresh profiles. Each probe uses a temporary extension copy: one retains
the normal TrackProcessor-first policy; the other skips TrackProcessor
for audio only and uses the existing WebAudio graph. The production
extension and manifest are never changed. Both arms verify actual
non-silent PCM from the two independently assigned fixtures when a
watch is established and log the capture paths observed. In the
comparison, absence of both watches at startup is reported as a
separate outcome; at least one normal-path trial must still complete,
and the separate, unmodified extension control/relay test must pass.
WebAudio diagnostics also record graph state and callback evidence. Treat continuity as diagnostic, not a pass
threshold or a reason to concatenate two scopes.


In the initial Chrome 160 / Linux trials, the WebAudio graph ran and
delivered callbacks, but none of three WebAudio-only trials established a
pair of audio watches. The normal path had one startup timeout and one
stationary watch retirement after 7.765 seconds, despite later full
windows. See [the comparison run](https://github.com/kamijin-fanta/browser-port/actions/runs/50912401464).
The comparison did not test YouTube, macOS or physical audio, and does
not justify changing the default capture path.

If the audio TrackProcessor reader ends unexpectedly, the extension
retires its PCM watch before a single fresh reader attempt on the same
live assigned track. A replacement, navigation or withdrawn capture
must not trigger this retry. The old watch never receives replacement
PCM. Tests exercise EOF and read errors with a synthetic reader; this
is not a fix for a clock gap while the reader is still delivering data.

The separate real-Chrome reader test uses a copied extension and an
explicit test-only action to cancel a real A reader, leaving the track
live. It requires a fresh A PCM generation with the same media identity
and tone, and verifies that both old video watches and the original B
audio watch continue. The cancellation hook does not ship.

The same single retry also covers a TrackProcessor that previously
delivered audio but then leaves a read pending without EOF or an error.
For an already-active scoped capture, it requires two seconds without
a frame and at least one further second of observed ordinary playback
on the same source. Paused, seeking, buffering, replaced or revoked
sources, and a discontinuous timeline or heavily throttled reporter
do not qualify. Recovery restarts only that deck's reader on the same
track. It never joins two PCM watches or creates new permissions.
This does not relax timestamp or sample-continuity checks.

The isolated Chrome test also has a `stall` arm. It holds a pending
result from a real A reader in the copied fixture extension and releases
it after retirement. The same A media identity and tone return under a
new generation while the other three original watches continue. Use
`BROWSER_PORT_CHROME_READER_PROBE=stall` with the ordinary Chrome fixture
environment. The hold hook does not ship.
