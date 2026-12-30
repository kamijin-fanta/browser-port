# Native-loopback relay cadence (opt-in)

Use this test to isolate the Agent/WebSocket transport from the extension's
JSON/base64 IPC, WebCodecs, H.264 decoding, and final compositor. It is
complementary to the existing `extension relay two-deck sustained packet
benchmark` in `background-assignment.test.mjs` and the real Chrome tests.
It does not reproduce Chrome capture or prove VJ output/presentation FPS.

Build the SDK-free Agent on Linux, install the optional Python test dependency
in a separate environment, then run the native benchmark:

```sh
cargo build --manifest-path agent/Cargo.toml --locked --no-default-features --bin browser-port
python3 -m venv /tmp/browserport-native-bench
/tmp/browserport-native-bench/bin/pip install 'websockets==16.0'
/tmp/browserport-native-bench/bin/python tests/native-relay-cadence.py \
  agent/target/debug/browser-port --fps 60 --bitrate 30000000 --seconds 5
```

A new Agent listens on an ephemeral numeric loopback address. Two producer
processes and two Watch receiver processes subscribe to distinct explicit
generations. Synthetic deterministic packet bytes are prebuilt before
measurement. The harness validates every complete payload, header, sequence,
and keyframe flag; a missing, duplicate or altered packet, a premature Watch retirement
or an invalid delivery fails the run. No ordinary profile, URL, media, device,
grant, output helper, or application process is used. The isolated Agent and
all workers are stopped on exit. There is no CI scheduling change.

The JSON receipt separates:

- Producer wall-clock cadence, send time, and deadline lateness, rather than
  assuming that a nominal 60 Hz schedule actually produced 60 FPS.
- Watch arrival cadence and producer-to-arrival latency from the same host's
  monotonic clock. A late producer may generate a burst; a burst may still
  retire a Watch under the unchanged bounded-queue policy.
- Agent enqueue timing, queue residence, socket-send duration and end reason
  (generation-local opt-in existing diagnostics).

`passedDelivery` means complete, exactly ordered packet transfer in this
run, not sustained render FPS or a latency bound. Compare multiple alternating
runs of the two binaries under the same configuration, and retain failed
receipts rather than reporting only successful repetitions. Run a lower-rate
control, e.g. `--fps 20 --bitrate 8000000 --seconds 2`, if the host is
scheduler-limited. Do not interpret a single noisy maximum as a general
throughput limit. The queue size, freshness/permission checks, and Watch
retirement behavior remain unchanged.

## Initial comparison (Linux, 2026-12-30)

SDK-free debug builds (Rust 1.101) from the same source tree, with only
loopback `TCP_NODELAY` changed in the Agent. Alternating three 4-second
runs per build and bitrate, nominal 60 FPS, A+B simultaneously, exact full
payload validation:

| Per-deck bitrate | Build | Complete A+B runs | Received / sent packets | Median of lane p95 latency |
|---|---|---:|---:|---:|
| 8 Mbps | previous | 1/3 | 574 / 1440 | 6.97 ms |
| 8 Mbps | low-latency loopback | 1/3 | 1108 / 1440 | 6.99 ms |
| 30 Mbps | previous | 2/3 | 1298 / 1440 | 15.06 ms |
| 30 Mbps | low-latency loopback | 3/3 | 1440 / 1440 | 8.22 ms |

Latency includes the publisher, Agent, and Watch, and is measured on
received packets only (including the partial runs). The median of the
maximum producer gaps was 73.44 / 56.48 ms at 8 Mbps and 31.00 / 28.22 ms
at 30 Mbps (previous / changed), so scheduling varied substantially.
These observations favor keeping the low-latency socket option for the
local transport, but do **not** establish a guaranteed speedup or reliable
60 FPS. A separate 20 FPS, 8 Mbps, two-second control delivered all 40
packets per deck. No real Chrome, decoding or displayed frame rate was
measured in this comparison.

## Scoped relay scheduler fairness (Linux, 2026-12-30)

Further comparison used optimized release binaries with the previous
loopback TCP_NODELAY change present in both. The candidate yields to the
async scheduler **only after a successful scoped video enqueue** and after
releasing registry guards and finishing legacy fan-out. This gives ready
Watch tasks an opportunity to drain existing bounded queues when a
publisher has several complete messages buffered after a scheduling
stall. It does not enlarge the four-frame queue, drop a compressed frame,
change the media timestamp, delay source retirement, or relax permission,
freshness, and lag handling.

Four alternating 4-second trials per binary and bitrate, using the same
two independent producers and two Watch receivers at nominal 60 FPS:

| Per-deck bitrate | Build | Complete A+B runs | Received / sent packets | Median of lane p95 latency |
|---|---|---:|---:|---:|
| 8 Mbps | TCP_NODELAY only | 0/4 | 972 / 1920 | 7.74 ms |
| 8 Mbps | scoped scheduler yield | 4/4 | 1920 / 1920 | 12.12 ms |
| 30 Mbps | TCP_NODELAY only | 4/4 | 1920 / 1920 | 6.17 ms |
| 30 Mbps | scoped scheduler yield | 4/4 | 1920 / 1920 | 6.47 ms |

The 8 Mbps previous runs ended early on subscriber lag; latency measured
only on received frames cannot be interpreted as a lower latency for an
equally long successful stream. The median maximum producer gaps were
77.05 / 35.15 ms at 8 Mbps and 29.12 / 42.99 ms at 30 Mbps; thus timing
varies even between alternating runs. The measurements support the
scoped yield's delivery robustness under this observed workload, not a
universal speedup or actual capture/decoder/Program FPS guarantee. The
benchmark's initial publisher handshake also handles a concurrently
broadcast read-only stats message before its expected hello acknowledgement;
errors, unexpected messages, and post-bind loss still fail the run.
