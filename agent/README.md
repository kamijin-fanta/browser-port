# BrowserPort

Rust WebSocket relay for BrowserPort v1.

## Features

- Single-port WebSocket relay for `role=browser-port-extension` and `role=client`
- Handshake and protocol version validation (`protocolVersion=1`)
- Player-aware routing for control/search commands
- Binary chunk relay (`video-chunk`, `audio-chunk`)
- Output helper manager for `spout`, `syphon`, `ndi` (start/stop via `browser-port-control`)
- Output helper is built into the same Rust binary (`output-helper` subcommand)

## Run

```powershell
cd agent
cargo run
```

On macOS, launching the bundled `.app` opens BrowserPort as a menu bar app.
On Windows, `cargo run` starts BrowserPort as a task tray app by default.
The tray menu shows player count, Syphon client count, WS address, and a quit action.

Optional bind override:

```powershell
$env:BROWSER_PORT_AGENT_BIND = "127.0.0.1:1844"
cargo run
```

### Linux Agent without the NDI SDK/runtime

The default build retains existing NDI support. For a Linux relay and
Audio/Video Watch test client that does not need NDI output:

```sh
cargo build --locked --no-default-features --bin browser-port
BROWSER_PORT_HEADLESS=1 BROWSER_PORT_AGENT_BIND=127.0.0.1:1844 target/debug/browser-port
```

This omits the linked NDI dependency; NDI is unavailable and cannot be
enabled even via the runtime availability override. WebSocket relay,
video/audio watch and transport controls remain available. It is not a
native video output test. Default Windows/Linux packages and macOS
dynamic loading remain unchanged.

### Explicit video rate permission

The local Agent advertises `videoControlRateV1` to the extension. Only an
explicit, freshly pinned rate grant includes `rateAllowed:true` on its
control-list row. One native request may set `action:"rate",rate:1.04`
(0.5–2.0 finite; no time). Ordinary/older grants, wrong generations,
retired tokens, overlapping requests or non-loopback clients cannot
change rate. A rate request invalidates telemetry until a fresh
post-result observation; the extension retires fixed-rate PCM before
changing speed and only announces audio again at 1x.

### Read-only video control playback observation

For a currently granted local video-control permission, the Agent may
include a `playback` object on the exact source row of the existing
`/video-control-v1` list: currentTime/duration (seconds), playbackRate,
paused/seeking/ended, and ageMs (Agent monotonic receipt age). Samples
are sent only by an extension with `videoControlStateV1` capability
advertised by this Agent, and only for the current grant token and
captured media owner. Observations expire at 750 ms; unknown duration,
invalid time, source replacement, revoke or disconnect cannot supply a
usable sample. Sending a command invalidates the previous observation;
nothing is reported during a pending operation. This is telemetry only,
not proof a seek has completed, not a new grant, and not a new way to
start playback. Older extension/Agent combinations keep existing controls
without this optional state. Do not use video capture timestamps as media
playhead time.

## Output helper control

`browser-port-control` messages can toggle helper processes:

- `set-output` (`output=spout|syphon|ndi`, `enabled=true|false`)
- `toggle-output`

On macOS, `spout` is not supported. Use `output=syphon`.

BrowserPort launches the same executable as:

```powershell
browser-port output-helper --mode <spout|syphon|ndi> --ws ws://127.0.0.1:1844 [--parent-pid <pid>]
```

Override command per output:

- `BROWSER_PORT_SPOUT_HELPER_CMD`
- `BROWSER_PORT_SYPHON_HELPER_CMD`
- `BROWSER_PORT_NDI_HELPER_CMD`

Runtime dependency notes:

- `spout` (Windows): built from the `leadedge/Spout2` submodule in `agent/native/spout/SPOUTSDK`
  (SDK sources are under `SPOUTSDK/SpoutGL` inside the submodule)
- `syphon` (macOS): uses dynamic Syphon runtime classes via `agent/native/syphon/syphon_bridge.mm`
  (runtime still requires Syphon framework to be installed)
- `ndi`: uses Rust `ndi` crate and requires NDI Runtime installed on host
  - On macOS, BrowserPort dynamically loads `libndi` at runtime.
  - If runtime is missing, NDI output is reported as unavailable and cannot be enabled.
  - Optional override: `BROWSER_PORT_NDI_LIBRARY_PATH=/absolute/path/to/libndi.dylib`

### Embed Syphon.framework (macOS)

Build and embed the framework from submodule:

```bash
cd agent
./scripts/embed_syphon_framework.sh
```

The script copies `Syphon.framework` to:

- `agent/target/debug/Frameworks/Syphon.framework`
- `agent/target/release/Frameworks/Syphon.framework`

Runtime load override:

- `BROWSER_PORT_SYPHON_FRAMEWORK_PATH=/absolute/path/to/Syphon.framework`

## Output self-check helpers

Platform helper binaries are available for autonomous validation:

- Windows:
  - `cargo run --bin spout_selftest`
  - `cargo run --bin spout_probe -- <sender_name> <timeout_sec> <output_path>`
- macOS:
  - `cargo run --bin syphon_selftest`
  - `cargo run --bin syphon_probe -- <server_name> <timeout_sec> <output_path>`

Unified entrypoint:

- `cargo run --bin output_selfcheck`

`output_selfcheck` exits non-zero on failure, so it is suitable for coding-agent or CI smoke checks.

## Installer scaffolding

- Windows MSI script: `installer/windows/build-msi.ps1`
- macOS DMG script: `installer/macos/build-dmg.sh`

These scripts are unsigned defaults for local/internal distribution.

### Read-only local video watch (v1)

A native client on loopback can open `/video-watch-v1` on the existing Agent
WebSocket port. Connections with an HTTP Origin are not allowed on this path.
The Agent sends `video-sources-v1` with `protocolVersion: 1` and a list of
`{playerId, generation, title}` for video started in a compatible BrowserPort
extension. The opaque decimal generation is connection-list scoped: choose a
listed row on this **same socket** within 30 seconds with
`{type:"video-bind-v1",playerId,generation}`. A successful
`video-bound-v1` echoes both fields; a rejected selection ends the watch.
Only that capture's v1 video messages follow, not audio or transport controls.
The viewer should wait for an independently decodable key frame and enforce
its own freshness limit.

Stopping or replacing the capture, losing the source connection, or falling
behind the bounded relay queue ends this watch. The receiver must discard
cached frames on close and request a new explicit selection to follow a
replacement. The endpoint does not change the existing legacy relay or switch
outputs. A replacement gets a new generation even when the extension reused
its WebSocket or the player has the same title.

### Scoped video Watch diagnostics

Set `BROWSER_PORT_VIDEO_WATCH_DIAGNOSTICS=1` only for an explicit
troubleshooting run. A selected Watch emits one bounded stderr line at
termination with its player number and static cause: source retirement,
closed source channel, subscriber lag/close/message/read failure, send
timeout or send failure. No title, endpoint, token or media bytes are
logged in these diagnostics. Additional bounded timing lines report
Watch dequeue gaps and socket send time, plus the source-generation
enqueue count, minimum/maximum enqueue gap and age of the most recent
enqueue (including packets a lagged Watch did not receive). Queue age
is measured from the local Agent enqueue to that Watch's dequeue.
These are local monotonic durations only; source enqueue gaps include
any upstream starvation or scheduling before the Agent's queue and are
not browser presentation timing. No per-frame logging, timestamp
collection or source timing lock when diagnostics are off.
This does not enlarge the queue, bypass
source invalidation, skip compressed frames, or reconnect a Watch.
The real Chrome HD fixture enables this for each isolated Agent and
reports the bounded reason lines before Agent shutdown.

### Reproduce synthetic two-deck extension relay cadence

After building the SDK-free Agent, run this from the repository root
(Node 24+, no browser or hardware):

```sh
BROWSER_PORT_RELAY_AGENT="$PWD/agent/target/debug/browser-port" \
BROWSER_PORT_VIDEO_WATCH_DIAGNOSTICS=1 \
BROWSER_PORT_RELAY_BENCH=1 BROWSER_PORT_RELAY_BENCH_FPS=60 \
BROWSER_PORT_RELAY_BENCH_BITRATE=30000000 \
node --test --test-name-pattern='two-deck sustained packet benchmark' tests/background-assignment.test.mjs
```

Repeat at 20/30/60 fps with 8/12/30 Mbps per deck (5 seconds each).
`RELAY_BENCH` is printed even after a delivery failure. It distinguishes
producer wall cadence/lateness and time spent submitting packets, receiver
arrival cadence, exact in-order byte-validated deliveries, and closures.
The separate Agent lines report ingress spacing, queue residence and socket
send duration. Incomplete delivery is still a failing benchmark; a late
producer, arrival burst, or short socket send alone does not establish an
Agent bottleneck. This fixture exercises the JSON/Port relay path using
simulated browser APIs, not H.264 encoding, Chrome presentation or VJ output.

The extension detects native `Uint8Array.toBase64`/`fromBase64` when
available and otherwise uses the bounded legacy conversion. The same
packet validation, Port credit limits and Watch retirement rules apply.
Use `node --js-base-64 --test ...` instead of `node --test ...` in the
above fixture **only** on Node/V8 builds exposing that experimental flag
to compare the native typed-array path. The real Chrome fixture uses the
browser's available methods without forcing any flags.

### Optional bound Audio Watch end reason

The Audio Watch v1 list now advertises `endReasonV1: true`. A client may
include exactly `"endReasonV1": true` in the existing reviewed bind;
the bound acknowledgement echoes it. Without that opt-in, the legacy
close-only behavior is unchanged. The opt-in changes neither capture
authority, allowed length, timing, nor queue limits.

A bound Watch that terminates normally on a local scope/freshness condition
can send one `audio-ended-v1` control before closing, carrying only its
`playerId`, `generation`, and a fixed `reason`:

- `source-retired`: the selected source ended, changed, or was invalidated.
- `subscriber-lagged`: the receiver missed packets in its bounded queue.
- `pcm-timeout`: no new PCM arrived within the existing gap deadline.
- `watch-deadline`: the existing fixed Watch lifetime expired.

For `source-retired` only, the owning extension can report the closed
`sourceDetail: "sample-clock-discontinuity"` category when its fixed PCM
sample-clock check rejected the source. The Agent attaches it to that
retired generation's negotiated notice, without forwarding arbitrary
publisher strings or a clock value. Unknown/missing details, an ordinary
source change, and a disconnected or replaced publisher retain the generic
reason. A different publisher cannot mark that generation. Older clients
may ignore the optional field. No continuity check is relaxed.

A disconnected or blocked socket can still close without a notice. No
reason authorizes reconnect, a replacement generation, or partial receipt
acceptance, and no source metadata or sample content is included.
