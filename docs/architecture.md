# Architecture

QuestDrop is a macOS app with a Swift server and a bundled Go TLS listener. It
sends assigned media to a paired browser over the local network. MP4, M4V and
WebM use the original file. For MKV, FFmpeg on the Mac converts requested time
segments, which the browser appends through Media Source Extensions. The
optional PC Quest portal resolves the device code and manages DNS for trusted
HTTPS.

```text
SwiftUI AppModel → StreamServer (serial state queue)
                       ├─ HTTP: SocketListener → SocketTransport
                       ├─ HTTPS: Go TLS listener → private Unix socket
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
| `Sources/QuestDrop/App.swift` | SwiftUI UI, file and device selection, transport controls, connection QR and one-time session restoration |
| `Sources/QuestDropCore/VideoFormat.swift` | Spatial and stereo format detection from container metadata, filenames and frame dimensions |
| `Sources/QuestDrop/PCQuestSetup.swift`, `Sources/QuestDrop/PCQuestAddressPublisher.swift` | Invitation, per-Mac HTTPS, renewal installation and address publication |
| `Sources/QuestDrop/Headless.swift` | Isolated test-server entry point; local administrative commands via stdin |
| `Sources/QuestDropCore/StreamServer.swift` | Device pairing, assigned-media access, session/revision identity, control intent, reports, routing and snapshots |
| `Sources/QuestDropCore/HTTP.swift` | Request parsing, response headers, byte-range parsing and bounded file streaming |
| `Sources/QuestDropCore/MKVStream.swift` | MKV metadata probing, on-demand H.264/AAC fragments and text subtitle extraction through FFmpeg |
| `Sources/QuestDropCore/MediaFile.swift`, `SubtitleTrack.swift` | Source validation, optional SRT discovery and conversion to WebVTT |
| `Sources/QuestDropCore/SocketTransport.swift` | TCP and Unix listeners, per-connection socket I/O |
| `Sources/QuestDropCore/LocalTLS.swift`, `TLSRelay.swift` | Certificate discovery, self-signed setup and lifecycle of the bundled HTTPS listener |
| `Tools/TLSRelay/main.go` | TLS termination over TCP and bounded forwarding to the Swift server |
| `Sources/QuestDropCore/WebAssets.swift` | Complete immutable web generations, hash-versioned asset delivery and settled live edits |
| `Sources/QuestDropCore/Web/app.js` | Pairing/sync, native video controls, deferred seek, current-state reports and local playback measurements |
| `Sources/QuestDropCore/Web/vr.js` | Optional WebXR media layers, per-eye geometry, caption and control overlay, and controller/hand ray input |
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

Video reads are at most 256 KiB, with at most eight chunks (2 MiB) in the read
and send queues per connection. When four or fewer sends remain, a separate
file queue reads the next batch while the transport drains. For HTTPS, a private
Unix socket connects the Swift server to the TLS listener. That listener forwards
the original request and the TCP peer address without trusting forwarding
headers. Both players use the same response. A reusable deadline timer allows a
blocked media send to wait up to ten minutes. Incoming requests retain a
15-second deadline.

Range requests support seeking without buffering an entire movie on the Mac.

MKV selection probes the container in the background. A paired receiver requests
four-second fragments near its current playback position. Video and subtitle
conversion use separate bounded work queues and deliver their output from
memory. A new seek can supersede the previous video request. No transcoded movie
is cached on disk. During playback, the receiver fetches up to six fragments from
its current fragment, but only appends the three nearest ones to the media buffer.
The additional compressed reserve can continue feeding that buffer during a slow
request. The native video element handles time, playback and text
tracks for both source types. WebXR composites cues, resize handles and controls
on a shared alpha-blended quad and caches its canvas on the GPU between UI
changes. The tracked input ray uses a thin quad in the same base space as the
controls during playback. It faces the viewer and runs from the input pose to the
intersection. With the menu open, the cached controls texture is mapped to a 3D
rectangle and the ray remains in 3D. Both are rendered in the same projection
layer using the session camera for each eye. For a flat cinema screen with the
controls open, the scene also samples the decoded video frame and draws the
appropriate region for each eye. The native movie layer stays visible until the
first scene frame is drawn and resumes when the controls close. If capture is
unavailable, the native video layer remains active. If projection is unavailable,
the native overlay layers and ray quads remain available within the layer budget.
Quad poses are composed in the session's base space before submission. The cinema
transport follows the movie's bottom edge with a small gap. Settings open below
it without moving the transport.
Panoramic video opens its controls in the viewer's current direction.

Menu drawing, cursor diagnostics and ray selection share the same rectangles.
Ray selection intersects the submitted quad, then inverts the canvas placement
and scale to locate the target in menu pixels.
A button retains its target from the start of a trigger or pinch gesture. A
timeline drag previews the latest ray position and writes to the media element
on completed selection. Cancelling the gesture or replacing the media discards
the preview. Edge and corner handles resize the cinema screen while preserving
the aspect ratio for each eye.

The app starts with bundled web assets. On the server queue it checks the compiled
source directory, or `QUESTDROP_WEB_ROOT`/an explicit root. Missing development
files retain the bundled/last valid version. A candidate must remain stable for
0.75 seconds and include all five non-empty files. The server retains eight
generations. HTML pins scripts and styles to its own hash, which also includes
the response's content security policy. Restarting with a changed policy lets
an open receiver page reload even when all five assets have identical bytes.

`hot.js` checks about every 1.5 seconds. Playback/fullscreen/VR and pairing defer
replacement. A user can apply it explicitly; position, pause, volume and rate are
saved for up to 120 seconds. A replaced page still needs a new user gesture for
fullscreen/VR and may need one for audio autoplay.

## Persistence and boundaries

Pairing tokens and device names persist in UserDefaults for the native app.
Assignments, diagnostics and command state are in memory. Generated TLS material
lives in the app's Application Support directory. The TLS listener loads the
existing PKCS#12 chain into memory and swaps it for new handshakes on renewal. The
headless server disables device persistence and exposes no network administration
API for arbitrary file selection.

The plain HTTP path does not encrypt LAN traffic. Optional TLS does not install
system trust or remove a headset browser's certificate warning. Keep diagnostics
restricted to local TCP peers and authenticated media restricted to its assigned
receiver. Test clients must not weaken these checks to make setup easier.
