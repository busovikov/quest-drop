# Architecture

QuestDrop is one macOS executable with a resource-bearing Swift library. It sends
the original selected media file to a paired browser over the local network.
There is no database, cloud backend, decoder on the Mac, or JavaScript build step.

```text
SwiftUI AppModel → StreamServer (serial state queue)
                       ├─ HTTP: SocketListener → SocketTransport
                       ├─ TLS: NWListener → NetworkTransport
                       └─ HTTPConnection → bounded file reads / HTTP Range
                                      ↓
                      Quest Browser: <video> + app.js
                           ├─ native browser fullscreen (primary)
                           ├─ optional XRMediaBinding via vr.js
                           └─ diagnostics and 1-second /api/sync loop
```

## Source map

| File | Responsibility |
| --- | --- |
| `Sources/QuestDrop/App.swift` | SwiftUI UI, file selection, device selection, transport buttons, filename format hints, optional one-time session restoration |
| `Sources/QuestDrop/Headless.swift` | Isolated test-server entry point; local administrative commands via stdin |
| `Sources/QuestDropCore/StreamServer.swift` | Device pairing, assigned-media access, session/revision identity, control intent, reports, routing and snapshots |
| `Sources/QuestDropCore/HTTP.swift` | Request parsing, response headers, byte-range parsing and bounded file streaming |
| `Sources/QuestDropCore/SocketTransport.swift` | Transport interface, BSD socket HTTP implementation, NWConnection TLS adapter |
| `Sources/QuestDropCore/LocalTLS.swift` | App-owned optional TLS identity, imported into process memory on macOS 15+ |
| `Sources/QuestDropCore/WebAssets.swift` | Complete immutable web generations, hash-versioned asset delivery and settled live edits |
| `Sources/QuestDropCore/Web/app.js` | Pairing/sync, native video controls, deferred seek, current-state reports and performance analyzer |
| `Sources/QuestDropCore/Web/vr.js` | Optional WebXR media layers, per-eye layouts and projection geometry |
| `Sources/QuestDropCore/Web/hot.js` | Page generation checks, deferred replacement and short-lived sessionStorage restoration |

## State ownership

`StreamServer` mutates media/devices/connections on its serial queue and publishes
UI snapshots on the main queue. Each socket has an I/O queue; do not move blocking
socket work onto the shared server or UI queue. The listener caps connections at
96. HTTPConnection closes each connection after one request.

The server owns selected media, each receiver's assignment, desired remote
Play/Pause state and unacknowledged seek target. The browser owns actual playback,
buffer ranges, decoding errors and local gestures. A snapshot of receiver position
can be stale: native ±10 buttons therefore send relative operations to the server,
which accumulates them against a pending target when one exists.

The selected local file and assigned receiver file are distinct. Choosing a file
alone does not switch playback. `select` reuses an unchanged file identity by URL,
size and modification date if it is retained in the media store. `send` changes
assignment only for a different identity. Resending the current identity can
update projection/stereo metadata without reloading its source.

`sessionID` changes with the server instance; `revision` changes on an assignment
change/stop; `mediaID` identifies the retained file. See `protocol.md` before
altering any identity or acknowledgement behavior.

## Streaming and hot assets

Video reads are at most 256 KiB with at most eight queued chunks (2 MiB) per
connection. A send completion opens capacity for the next chunk. A blocked media
send can wait up to ten minutes; incoming requests retain a 15-second deadline.
Range requests support seeking without buffering an entire movie on the Mac.

The app starts with bundled web assets. On the server queue it checks the compiled
source directory, or `QUESTDROP_WEB_ROOT`/an explicit root. Missing development
files retain the bundled/last valid version. A candidate must remain stable for
0.75 seconds and include all five non-empty files. The server retains eight
generations; HTML pins scripts/styles to its own hash.

`hot.js` checks about every 1.5 seconds. Playback/fullscreen/VR and pairing defer
replacement. A user can apply it explicitly; position, pause, volume and rate are
saved for up to 120 seconds. A replaced page still needs a new user gesture for
fullscreen/VR and may need one for audio autoplay.

## Persistence and boundaries

Pairing tokens and device names persist in UserDefaults for the native app.
Assignments, diagnostics and command state are in memory. Generated TLS material
lives in the app's Application Support directory, not in the repository. The
headless server disables device persistence and exposes no network administration
API for arbitrary file selection.

The plain HTTP path does not encrypt LAN traffic. Optional TLS does not install
system trust or remove a headset browser's certificate warning. Keep diagnostics
restricted to local TCP peers and authenticated media restricted to its assigned
receiver. Test clients must not weaken these checks to make setup easier.
