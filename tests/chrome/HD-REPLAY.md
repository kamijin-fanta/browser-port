# Synthetic HD replay receipt

Real Chrome HD acceptance still checks both bound Watches, media PTS continuity,
and full offline H.264 decode. This is **not** proof of live decoder or display
FPS in a consuming application.

For an isolated local fixture, set `BROWSER_PORT_CHROME_HD_REPLAY_DIR` to a new
absolute directory and `BROWSER_PORT_CHROME_HD_CADENCE_PROBE=720` or `1080`,
then run the existing Chrome test (see the Linux relay CI command). The
integration branch's explicit `[hd-replay]` commit marker retains the
successful synthetic receipts as a short-lived test artifact. No ordinary
Chrome profile, external media, PCM, URLs, or runtime settings are exported.
The normal test has no export.

`receipt.json` version 1 contains two lanes with exact concatenated H.264
access-unit files, SHA-256, byte lengths and per-packet records:

- `arrivalUs`: WebSocket message callback time relative to one **common**
  monotonic anchor for both watches, not the later drain time or media clock.
- `ptsUs`: original encoded timestamp; `key`: original keyframe flag.
- `offset` / `length`: byte positions in that lane's file. Prefix packets
  before the first keyframe have null offsets and no file bytes; their
  arrival and PTS still describe startup. The first retained packet is a key.
- `transition`: packet observed outside a focus measurement window. All
  retained packets, including transitions, are stored in order.

Replay the retained bytes at their original relative arrival times (do not
independently zero the two lanes), using the original PTS and keyframe flags.
Validate hashes, exact slices and the first-key boundary before replay. Count
pre-keyframe waiting separately from live decode and Program selection. Never
interpret an omitted prefix as a dropped/undecodable retained frame.
The manifest is written last, after both continuous streams and the measured
windows pass offline decode; no completed receipt is written on an assertion
or export failure. The trace is bounded to 6000 packets and 128 MiB payload per
lane. It does not change product transport, queue, keyframe or capture policy.
