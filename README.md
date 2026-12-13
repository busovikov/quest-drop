# QuestDrop

Stream local video from your Mac to Meta Quest Browser. No headset app or cloud upload.

[Download for macOS](https://busovikov.github.io/quest-drop/) · macOS 13+ · Apple Silicon & Intel · v0.4.1

![QuestDrop browser player with a synthetic sample image](docs/images/player-preview.jpg)

## Use

1. Install and open QuestDrop on your Mac.
2. Open its QR link in Quest Browser and enter the pairing code. Both devices must be on the same LAN.
3. Select a video and send it to the Quest.

## Supports

- **MP4, M4V, WebM:** original file, using browser-supported codecs.
- **MKV:** on-demand H.264/AAC conversion; requires FFmpeg and FFprobe.
- **Subtitles:** external SRT and embedded MKV text tracks.
- **3D, VR180, VR360:** optional WebXR; requires trusted HTTPS.
- **Measured transfer:** ~130 Mbit/s with the player paused; 163 Mbit/s in a range-download test on Quest.

The current installer is not Developer ID signed or Apple-notarized. macOS may block it. HTTP is unencrypted; use a trusted LAN or configure HTTPS.

## Build

Requires macOS SDK, Swift 5.9+, Go 1.26, Node 24 and Python 3.11+.

```sh
make check      # build and tests
make app        # local app
make installer  # universal .pkg
make dev        # run with live web assets
```

Successful main builds automatically update the installer linked above.

[Usage & HTTPS](docs/usage.md) · [Distribution](docs/distribution.md) · [Architecture](docs/architecture.md) · [Testing](docs/testing.md) · [Known issues](docs/known-issues.md) · [Agent guide](AGENTS.md)
