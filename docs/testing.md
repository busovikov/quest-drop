# Testing

Run `make doctor` on macOS with the macOS SDK, Swift 5.9+, Go 1.26, Node (24
standard, 20 minimum for these tests), Python 3.11+, codesign and system openssl.
The app bundles the TLS executable. Go, Node and Python are build and test tools.

## Automated checks

`make check` runs the same commands used by CI, in dependency order:

```sh
make build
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
| `player.test.cjs` | Source switches, stale events/promises, deferred seeks, remote commands, session changes and native fullscreen availability |
| `mkv-playback.test.cjs` | Buffered segments advance from zero, after restoring a seek and across a mocked WebXR session |
| `vr.test.cjs` | Media layers, startup and projection changes, controller and hand menu input, playback controls, screen placement and captions against an XR mock |
| `hot.test.cjs` | Deferred replacement, state transfer and storage/network failure handling |
| `diagnostics.test.cjs` | Stall classification, range byte accounting, truncated transfers and cancelled measurements |
| `integration.py` | Real sockets/TLS, range bodies, pairing/access, cross-origin rejection, diagnostics scope, control state, source switching and live generations |

The integration suite exercises SRT conversion and track updates without
resetting video. When FFmpeg and FFprobe are available, it also creates a
synthetic MKV with AC-3 and embedded SRT, requests two time segments out of
order, decodes a frame from each and verifies the WebVTT response. Use
`QUESTDROP_FFMPEG_DIR=/path/to/tools make check` to select a tool directory.

Integration creates a synthetic binary fixture, chooses isolated loopback ports,
uses temporary TLS material and launches `.build/debug/QuestDrop` with persistence
disabled. TLS verification trusts only the temporary test certificate and checks
the server name. The trusted hostname test also checks that the listener sends the
intermediate certificate needed to reach a test root. It also replaces the identity
and checks that a new handshake gets the new certificate while an existing TLS
connection still completes. The suite checks that a LAN connection stays
ineligible for local HTTPS diagnostics even with forged forwarding headers. No
real video, Quest, running native UI or account is required.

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

For pointer alignment, run `python3 scripts/xr-pointer-log.py` on the Mac while
the WebXR menu is open. Hold the pointer steady on a highlighted control and
then off its edge for at least two sync polls each. `targetBox` is `[x,y,w,h]`
in the coordinate space of `intersection` and `drawnTipInTargetSpace`.
`submittedGapMm` is the signed separation between the top of the first visible
panel and the bottom of the movie in the shared plane.
With the cinema menu open and `menuLayer` reporting `scene-video`, the picture,
controls and spatial ray share a stereoscopic render pass. Check that the
transport, expanded settings and all six grips sit outside the movie at several
screen sizes. Aim near all four corners of a button after changing screen width,
distance and rotation. On the receiver URL, `?xrtrace=1` also samples the ray tip
color from the render framebuffer of each eye, at most once per second. The Mac
logger reports the expected and measured pixels and their difference. Compare
this with a headset capture to check the result after the Quest compositor.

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
5. Play B, switch back to A and repeat. Open fullscreen using the video's native
   controls and select the file's projection and stereo layout if supported. On the
   HTTPS page, use the VR button at the left of the header with a spatial video,
   confirm it appears in the headset,
   and change the projection while immersive. Check that the Mac reports VR
   after the first XR frame. Exit once from the page and once with the headset
   controls. The inline video should pause at the same position and respond to Play.
6. Edit a web asset, pause and exit fullscreen or apply the update explicitly.
   Verify restoration and no replay of a previously acknowledged seek. Repeat a
   server restart with explicit resume state if restart behavior was changed.
7. For throughput compare `/?mock=1` with the normal player on the same
   physical Quest. Record resolution/codec/bitrate and whether a test ran during
   playback. Only mock mode runs automatic range tests. A range test consumes
   bandwidth itself; ignore its speed as a claim of continuous playback performance.
8. Play an MKV with external SRT and embedded text tracks. Choose each track in
   the player, verify it after a seek and in native fullscreen, then check the
   selected track in WebXR. Verify audio and continuous video across several
   segment boundaries. Repeat with a large stereoscopic file and record the Mac
   and Quest model. Let playback run into high-bitrate scenes and check for
   growing stall counters with an empty buffer.
9. In WebXR 3D, open and hide the controls by selecting the picture. Repeat
   with the controller trigger and a hand pinch while paused. Check that rays
   and cursor dots appear only while the menu is open. Check that the ray
   starts at the input and ends inside the highlighted target. Press on a
   control, move the ray slightly, then release to verify it activates the
   original target. Confirm the controls stay visible while idle.
10. Try Play/Pause and both ten-second buttons. Hover over the timeline to read
    the target time. Hold the trigger or pinch and drag the ray along the
    timeline. The preview should move during the drag and the video should seek
    on release. Repeat with a cancelled selection and confirm the video stays
    in place. Switch between Sound, Subtitles and Screen and confirm each
    section opens below the transport. Check that unmuting restores the previous level
    and that captions remain visible when the menu is hidden.
11. Change the screen's size and distance, then use the four controls under
    Screen Position. Aim at the edges and centers of the visible controls
    after rotating or repositioning the movie. Drag a corner and both side
    handles using the controller and hand tracking. Resizing should keep the
    aspect ratio and screen depth. The transport should follow the
    bottom edge with the same small gap. The left stick adjusts
    distance and yaw. The right stick adjusts size and roll. Verify centering
    from the menu and controller grip, and check that returning from the
    system menu preserves the placement offset relative to the new view.
12. In VR180 and VR360, look away from the starting direction and open the
    menu. The menu should appear in front and the movie should keep its
    orientation until the viewer selects Center. Exit through the menu and
    verify that the inline player stays paused at the same position.

The baseline control checks passed on physical Quest 3 with HEVC 6144×3072 and
8192×4096 files, including switches in both directions and immediate ±10 controls.
That does not establish every seek position, long-session reliability, or actual
stereo correctness of the optional WebXR path. See `known-issues.md`.
