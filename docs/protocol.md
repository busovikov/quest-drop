# Receiver protocol

Implementation: `StreamServer.swift` and `Web/app.js`. This document describes the
current protocol, not a proposed public administration API.

## Routes

All routes accept loopback or peers on a directly attached private or link-local
IPv4 subnet of a supported Mac interface. This uses the actual TCP peer for both
HTTP and HTTPS. All routes validate the HTTP Host and expected listener port. A supplied Origin
must exactly match the request scheme/authority; cross-site Fetch requests are
rejected. JSON POST routes require Origin. Pairing requires JSON Content-Type.

With trusted TLS configured, the named HTTPS origin is the only receiver origin.
The HTTP address shows a link and its old pairing, sync and media routes return
410. A previously paired HTTPS browser keeps its existing device identity. Its
first sync associates that pairing with the configured hostname.

| Route | Access and behavior |
| --- | --- |
| `GET /` and five web assets | Pairing/receiver page and static resources; `?v=<hash>` requests an immutable generation |
| `GET /api/web-version` | Unauthenticated generation hash; missing retained asset generation returns 409 |
| `POST /api/pair` | `{code, name}`; code shown by native app; issues HttpOnly, SameSite=Strict `questdrop` cookie; bounded names and device count, up to 8 attempts per peer and 32 total per minute |
| `POST /api/sync` | Paired cookie, report current player state and receive current assignment/control intent |
| `GET/HEAD /video/<mediaID>` | Paired cookie and exactly that receiver's assigned file; ordinary single ranges receive 206, invalid/unsatisfiable ranges 416 |
| `GET /mkv/<mediaID>/<index>` | Assigned MKV only. Returns one independently decodable on-demand fMP4 segment. Busy conversion replies with 503 |
| `GET/HEAD /subtitles/<mediaID>/<trackID>.vtt` | Current receiver's assigned subtitle tracks. Embedded tracks are extracted on request |
| `GET /api/diagnostics` | Local TCP peer only, even if a LAN client forges localhost Host; bounded reports, command acknowledgements and report age |

Multi-range requests and requests with If-Range receive the full representation.
HEAD reports the full representation's headers without a body. Requests are
limited to 16 KiB headers, 4 KiB body and 32 KiB total buffered input. Transfer
encoding and duplicate headers are rejected. Responses use no-store and a
same-origin content policy.

## Current sync request (protocol 2)

```json
{
  "protocol": 2,
  "sessionID": "server-instance-id",
  "revision": 3,
  "mediaID": "assigned-file-id",
  "lastCommand": 14,
  "seekAppliedID": 13,
  "status": "paused",
  "position": 10,
  "duration": 120,
  "vrActive": false,
  "diagnostics": {"readyState": 4, "paused": true, "seeking": false, "bufferSec": 8}
}
```

On a fresh page identity is unknown (`sessionID`/`mediaID` null, `revision: -1`).
The server returns its state without accepting that report as current playback.
Protocol-2 reports update state only when session, revision and media ID all
match. Legacy pages without protocol 2 are accepted by revision alone during
upgrades; do not rely on that compatibility path for a new receiver.

`lastCommand` is the highest command accepted by the page, not proof that a seek
or decoder has completed. It cannot exceed the server's sent ID and stored
receipt never regresses. `seekAppliedID` clears a pending server target only on
an exact ID match after the page successfully assigns `video.currentTime`.
Actual `seeking`/`readyState`/error reports establish subsequent player behavior.

Statuses: `ready`, `loading`, `playing`, `paused`, `blocked`, `error`, `ended`,
`waiting`, `seeking`. The page computes them from current video properties both
on relevant media events and before reporting. Initial metadata loading precedes
a paused/playing status; autoplay denial reports `blocked` and prompts a gesture.

## Sync response

```json
{
  "device": {"id": "receiver-id", "name": "Quest"},
  "sessionID": "server-instance-id",
  "revision": 3,
  "diagnosticsSupported": true,
  "secureURL": null,
  "resumeAt": 10,
  "media": {
    "id": "assigned-file-id", "name": "sample.mp4", "url": "/video/assigned-file-id",
    "size": 123456, "duration": 120, "projection": "vr180", "stereo": "sbs"
  },
  "command": {"id": 14, "action": "pause", "position": 10},
  "playback": {
    "baseCommandID": 12,
    "paused": true,
    "transportID": 14,
    "seek": {"id": 13, "position": 10}
  }
}
```

`media` is null when idle/stopped. Projection is `flat|vr180|vr360`; stereo is
`mono|sbs|tb`. These describe source layout; native fullscreen projection remains
under the Quest browser's control. WebXR uses the advertised projection and
stereo layout. When a trusted TLS hostname is configured, `secureURL` advertises
that hostname. The named host is accepted on the TLS listener.

For MKV, `media.mkv` contains the segment URL prefix, duration in seconds,
MSE content type, `segmentSeconds` and `segmentCount`. The browser requests
zero-based segments, adds them at their absolute timestamps and discards
older buffered data. `/video/<mediaID>` is unavailable for an MKV assignment.
For MKV filenames that explicitly mark half-width SBS or half-height
top-bottom, `fullStereoPacking` indicates that the encoded segments use full
per-eye rasters. The encoded stream advertises the original display aspect
to the native player. `eyeAspectRatio` gives WebXR the aspect of one view for
the matching selected stereo layout.

When available, `media.subtitles` lists track `id`, `label`, `url` and optional
`language`. Replacing an external SRT and sending the same video updates its
track URL without a new video ID or revision. It revokes the old track URL
for that receiver.

The named HTTPS pairing page can load `GET /api/connection-qr.png`. The PNG
encodes the connection URL only. Pairing still uses its own code. For a PC Quest
hostname the QR uses the stable `/drop/<code>` URL. Other names use their direct
HTTPS URL.

`command` retains the latest command for legacy receivers. New pages use the
independent `playback` state so Pause after Seek cannot erase the seek, and Seek
after Play cannot erase playback intent. A new `transportID` applies Play/Pause
once; replaying an unchanged ID must not undo a local user gesture.

`baseCommandID` scopes an assignment's starting command baseline. The latest seek
target remains until separately acknowledged. A page keeps one deferred target,
supersedes it with a newer seek, and retries when metadata is ready. Source/session
changes discard the old target and invalidate pending Play promises. Same-file
format updates do not cause a `src` assignment or a new `load()`.

## Diagnostics

The receiver page has no diagnostics panel. Playback measurements are reported
to the Mac in the background; ordinary playback does not run range speed tests.
The explicit developer URL `/?mock=1` measures ranges without decoding.

Only allowlisted finite numbers, booleans and bounded strings are retained.
Important fields include buffer seconds, stalls/duration, range-test throughput,
TTFB, dropped/total frames, ready/network state, paused/seeking/ended, dimensions,
fullscreen and player error. Mock mode sends `mock: true`, does not set a video
source and measures ranges without decoding. Last successful mock measurements
are retained for comparison until another file is assigned.

During VR, the bounded `verdict` can include the measured XR animation-callback
rate, target headset refresh rate, longest callback interval, exposed refresh
rates, and estimated source frame rate. QuestDrop estimates the video rate from
the frame counter and media clock across steady playback windows. It requests
a headset refresh rate only if the browser advertises a multiple of the video
playback rate. When video frame callbacks are available, the report also shows
the video submission rate and largest submission and media-time gaps. Callback
measurements do not count frames presented to the eyes.

While the WebXR menu is visible, the latest pointer sample is included before
the playback text in `verdict` as an `XRAY` line. The bounded sample includes
up to two tracked inputs and the overlay texture viewport. It records the
intersection, rendered ray tip, button or resize-handle rectangle, highlight and
gap between submitted movie and menu geometry. It contains only UI geometry and
fixed input and panel identifiers. `scripts/xr-pointer-log.py` decodes snapshots
from the Mac's loopback endpoint and reports the coordinate differences.
The optional `?xrtrace=1` receiver URL includes the projected tip and matching
tap of tip-colored pixels from each submitted eye buffer. Readback is capped at
one sample per second and sends only pixel coordinates.

`/api/diagnostics` includes media ID, revision, position/duration, report age and
sent/received/seek-applied IDs. It intentionally excludes filesystem paths,
cookie tokens and certificate material. Inspect freshness before using a report;
an old paused/sleeping page is not evidence of the current headset state.
