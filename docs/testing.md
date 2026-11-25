# Testing

Run `make doctor` on macOS 15+ with the macOS SDK, Swift 5.9+, Node (24 standard,
20 minimum for these tests), Python 3.11+, codesign and system openssl. No package
install is needed. The native app itself does not depend on Node/Python.

## Automated checks

`make check` runs the same commands used by CI, in dependency order:

```sh
swift build
swift test
node --test scripts/*.test.cjs
python3 scripts/integration.py
```

At the repository baseline there are 10 Swift, 39 JavaScript and 17 TCP/TLS
integration checks (66 total). Treat command results as authoritative if the
suite grows. `make app` separately builds/signs a release application; verify it
with `codesign --verify --deep --strict dist/QuestDrop.app`.

| Suite | What it establishes |
| --- | --- |
| `ByteRangeTests.swift` | Closed/open/suffix/clamped/large ranges and invalid input |
| `WebAssetsTests.swift` | Bundled startup, settled edits, complete generations and pinned assets |
| `player.test.cjs` | Source switches, stale events/promises, deferred seeks, independent pause/seek, repeat send/format behavior and session changes |
| `vr.test.cjs` | Media-layer parameters, projection/layout, controller and lifecycle behavior against an XR mock |
| `hot.test.cjs` | Deferred replacement, state transfer and storage/network failure handling |
| `diagnostics.test.cjs` | Stall classification, range byte accounting, truncated transfers and cancelled measurements |
| `integration.py` | Real sockets/TLS, range bodies, pairing/access, cross-origin rejection, diagnostics scope, control state, source switching and live generations |

Integration creates a synthetic binary fixture, chooses isolated loopback ports,
uses temporary TLS material and launches `.build/debug/QuestDrop` with persistence
disabled. TLS verification trusts only the temporary test certificate and checks
the server name. No real video, Quest, running native UI or account is required.

For an actual decodable synthetic MP4, optionally use ffmpeg (not required by
the suite or CI):

```sh
mkdir -p work
ffmpeg -f lavfi -i testsrc2=size=1280x720:rate=30 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 120 -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart work/sample.mp4
```

## Headless receiver harness

```sh
.build/debug/QuestDrop --test-server /absolute/path/sample.mp4 43213
# Optional TLS with test-only keys in an ignored directory:
.build/debug/QuestDrop --test-server /absolute/path/sample.mp4 43213 --tls 43214 /absolute/path/test-tls
# Optional live web directory:
.build/debug/QuestDrop --test-server /absolute/path/sample.mp4 43213 --web-root /absolute/path/Web
```

Stdout begins with JSON containing the selected ports and pairing code. Open the
corresponding browser URL and pair. Stdin accepts one JSON object per line:

```json
{"action":"select","path":"/absolute/path/second.mp4"}
{"action":"send","device":"receiver-id","projection":"vr180","stereo":"sbs"}
{"action":"play","device":"receiver-id"}
{"action":"seek","device":"receiver-id","position":10,"relative":true}
{"action":"pause","device":"receiver-id"}
{"action":"stop","device":"receiver-id"}
{"action":"forget","device":"receiver-id"}
```

An absolute seek omits `relative`. Administrative operations are stdin-only, not
LAN routes. When using a PTY runner keep stdin open, or use subprocess.PIPE as the
integration harness does. Shut down test servers when finished.

## Physical Quest acceptance

Use user-authorized test files; do not commit or upload them. Keep the browser
active and compare the page with `GET http://127.0.0.1:43210/api/diagnostics` on the
Mac. Check report age and user agent to distinguish the headset from a Mac test.

1. Pair over HTTP. Send file A, start playback and confirm current position,
   duration, playing status and an empty player error in the Mac report.
2. Send A again while playing, and while paused. Confirm unchanged media ID,
   revision, position continuity and pause state. Reselect unchanged A and repeat.
3. Press +10 twice quickly. Confirm approximately +20, a matching seek-applied ID,
   no pending target and eventual `seeking: false`. Combine Seek then Pause and
   Pause then Seek in the same poll window; both intents must survive.
4. While A plays, send B and immediately seek/pause before its metadata arrives.
   Confirm B's duration/dimensions/revision, the requested target and pause state.
   Old A events must not label B paused/ended or send it to A's position.
5. Play B, switch back to A and repeat. Exercise native fullscreen separately;
   an inline pass is not proof of the headset fullscreen/WebXR UI.
6. Edit a web asset, pause and exit fullscreen or apply the update explicitly.
   Verify restoration and no replay of a previously acknowledged seek. Repeat a
   server restart with explicit resume state if restart behavior was changed.
7. For throughput compare `/?mock=1` with the normal paused player on the same
   physical Quest. Record resolution/codec/bitrate and whether a test ran during
   playback. A range test consumes bandwidth itself; ignore its speed as a claim
   of continuous playback performance.

The baseline control checks passed on physical Quest 3 with HEVC 6144×3072 and
8192×4096 files, including switches in both directions and immediate ±10 controls.
That does not establish every seek position, long-session reliability, or actual
stereo correctness of the optional WebXR path. See `known-issues.md`.
