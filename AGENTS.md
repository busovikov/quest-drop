# Working on QuestDrop

Read this file first. It is the canonical project guide for coding agents.
Read `RTK.md` for optional output filtering, then follow the relevant documents:

- `README.md`: product behavior and local setup.
- `docs/architecture.md`: source map and ownership of state.
- `docs/protocol.md`: receiver identity, commands, acknowledgements and HTTP access.
- `docs/testing.md`: automated checks and physical Quest acceptance tests.
- `docs/known-issues.md`: limits that automated tests do not establish as fixed.

## Environment and commands

- Swift Package Manager; macOS SDK and Swift 5.9+. Runtime HTTP supports macOS
  13+, but optional TLS and the complete integration suite require macOS 15+.
- Node 24 is the standard development version. Python 3.11+ runs integration
  checks. Node/Python are development tools, not application dependencies.
- No npm dependencies, web bundler, external Swift packages or cloud service.
- `make doctor`: check the full development environment.
- `make check`: build, Swift tests, JavaScript tests and TCP/TLS integration.
- `make test-js`: browser state-machine and WebXR mock tests only.
- `make app`: build and ad-hoc sign `dist/QuestDrop.app`.
- `make dev`: run the native app with this checkout's live web assets. Quit any
  other QuestDrop instance first; production uses HTTP 43210 / optional TLS 43212.

## Non-negotiable behavior

1. Keep video local to the Mac and Quest browser. No upload, tunnel, telemetry
   service, transcoding or native Quest application without a user-requested change.
2. Plain HTTP plus the browser's native video controls is the primary path.
   WebXR is optional and requires a secure context. Never silently redirect to
   HTTPS or imply that native fullscreen guarantees the chosen stereo projection.
3. Selecting a file does not interrupt an assigned receiver. Sending a different
   file starts that file; sending the same unchanged file preserves position,
   pause and load state, including after selecting it again.
4. Scope new receiver reports to server `sessionID`, media `revision` and
   `mediaID`. A previous file's events, pending seeks or play promises must not
   change the new file's state.
5. Play/Pause intent and seek targets travel independently. Preserve both when
   commands arrive in one poll. Repeated relative seeks accumulate on the server.
   A deferred seek waits for metadata and is acknowledged separately after the
   time assignment succeeds. Command receipt is not proof of completed decoding.
6. Derive playback status from current media-element properties, not an event's
   name alone. Media events and play promises can complete after source changes.
7. Preserve bounded file streaming/backpressure and HTTP Range behavior. Do not
   replace BSD HTTP transport with another implementation on an unmeasured speed
   assumption. Loopback throughput is not evidence of Quest Wi-Fi throughput.
8. Diagnostics are bounded, local-only and must not expose paths, cookies,
   certificate material or arbitrary client payloads. Keep Host/Origin checks,
   cookie authorization and per-receiver media access checks intact.
9. Web assets publish as complete hashed generations. An incomplete save must
   not replace a working page. Hot replacement preserves playback state and
   defers during playback/fullscreen/VR unless the viewer chooses to apply it.
10. A passing mocked XR test does not prove stereo rendering on physical Quest.
    Report exactly what was checked and any remaining device limitation.

## Change workflow

- Inspect the owning implementation and existing regression tests before editing.
  Keep changes focused; update the matching document when a contract changes.
- Use synthetic fixtures and isolated headless-server ports for automated tests.
  Do not drive the user's running Quest session unless the task asks for it.
- For source changes run `make check`. For packaging changes also run `make app`
  and `codesign --verify --deep --strict dist/QuestDrop.app`. For documentation
  alone check links, paths and command accuracy; do not invent meaningless tests.
- Do not commit videos, local reports, screenshots with personal filenames,
  certificates, keys, paired-device defaults, build output or absolute user paths.
  Scratch work belongs under ignored `work/`.
- Follow the existing Swift/JavaScript style. Keep product copy in Russian.
  Documentation and source identifiers may use English.
- Commit messages contain only what changed and why. No `Co-Authored-By`,
  `Reviewed-by`, other trailers, decorative text or end-of-turn summaries.
- Finish with a short account of changes, validation and material limitations.

Do not add repository-specific approval gates or tool dependencies merely because
an agent is reading this file. The user's task and instructions take precedence.
