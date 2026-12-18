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

### Local, capture-scoped playback control (v1)

For compatible local apps, assign the active tab first, then click **この動画のローカル再生操作を許可** in the BrowserPort popup. This grants play, pause and seek for the **current video only** to native apps on the same computer. Click **許可を取り消す** to revoke it. Navigation, capture replacement, and reconnect do not carry the permission forward. Permission does not start playback or send the video to any app's output.

Protocol: open `ws://127.0.0.1:1844/video-control-v1` without an Origin header. The Agent sends `{"type":"video-controls-v1","instance":"…","sources":[...]}`; each entry has `playerId`, `generation`, `title`, and `token`. For apps also using `/video-watch-v1`, require the same top-level Agent instance, player and generation as the already selected capture. Pin the token at the operator's selection rather than replacing it automatically. The same socket accepts **one** `{"type":"video-control-v1","playerId":1,"generation":"…","token":"…","action":"pause"}`. Use `play`, `pause` or `seek`; only `seek` takes a `time` field, in seconds inside the video's current seekable range. The Agent returns `{"type":"video-control-result-v1","status":"…"}` and closes. `accepted` means the exact media accepted the operation, not that a seek or presentation has finished. `not-seekable`, `rejected`, `unavailable`, `selection-ended`, and `unconfirmed` are not confirmations. Do not retry automatically. A native app should require a new operator action after a failure.

This is a loopback-only interface for trusted local apps, not an authentication boundary against other software on the computer. It does not change the older BrowserPort control protocol or the read-only video watch. Do not log the per-capture token.
