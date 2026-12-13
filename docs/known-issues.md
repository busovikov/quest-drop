# Known issues and evidence limits

## Browser projection and secure context

Native browser video/fullscreen is the supported primary flow. The source format
metadata is visible to the page but does not guarantee automatic projection or
stereo selection in the Quest browser's native UI. Do not present WebXR as a
silent fix: it requires a secure context. A locally generated self-signed TLS
certificate is not automatically trusted by the headset. HTTP use must remain
available without a certificate warning.

XR layer geometry, per-eye layout, lifecycle and controller behavior have mocked
API coverage. The optional WebXR path still needs a physical-headset check for
eye order, orientation, comfort and performance. Native 3D/video viewing and
mocked XR API passes are different evidence.

A Quest session reported a dark native fullscreen image after choosing
top-bottom for a streamed MKV. The video element's fullscreen button opens
the native browser player for flat stereo as well as mono video. QuestDrop's
`3D` button opens a separate WebXR cinema screen.

## Decoder errors after a seek

A physical Quest session once reported `PIPELINE_ERROR_DECODE: Failed to send
audio packet for decoding` while restoring near 18:10 in a high-bitrate HEVC/AAC
file. Starting that file from zero played successfully. Improving HTTP transport
does not establish this decoder issue as fixed. Capture actual player error,
target, readyState and the matching command/seek acknowledgement before blaming
the network or claiming all seek positions work.

## Playback and measurement

Buffer size is chosen by the browser; `preload="auto"` is a hint, not a fixed
buffer guarantee. A throughput test downloads additional ranges and competes
with playback. A mock receiver excludes decoding but is not continuous-video
proof. Sleeping/headset-background browser throttling can delay synchronization.

The primary HTTP path uses BSD sockets after the original application's
NWConnection HTTP path measured much lower throughput on a physical Quest. This
is an application-level observation, not proof that Network.framework is always
slow. Do not substitute Mac loopback measurements for headset measurements.

## Product and packaging

- The connection QR opens the HTTPS URL. The receiver still needs the separate pairing code.
- Network discovery and Meta Web Launch are not implemented.
- A closed browser/sleeping headset cannot be opened by the app today.
- MP4, M4V and WebM stream as-is. MKV uses on-demand conversion to H.264 and
  stereo AAC at up to 3840×2160 and 60 fps. Playback speed depends on the Mac and
  source codec. The receiver has one output audio track.
- PGS and VobSub are unsupported. ASS/SSA appear as text with basic formatting.
  Embedded tracks can take time to appear after selection. The WebXR caption and
  controls quad still needs a display and hand-input check in a physical headset.
- The application targets macOS 13+. Full CI currently runs on macOS 15.
- The app is ad-hoc signed, without Developer ID or notarization.
- The Mac must stay awake and the source file must remain accessible. The app
  discourages idle sleep while connected but cannot prevent lid-close/manual sleep.
- Assignments are not permanent across an ordinary native app restart. An
  explicit local `--resume-state` file is a one-time development upgrade helper,
  not a persisted media library.

Priorities for follow-up: reproduce decoder failures at exact seek positions,
exercise fullscreen and WebXR on physical Quest, then design a trustworthy local
launch/pairing path. Do not mark these complete from unit tests alone.
