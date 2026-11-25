# Contributing

Read `AGENTS.md` and the relevant `docs/` before changing the application. The same
contracts apply to human and AI contributors; there is no agent-only build mode.

## Set up

Use macOS 15+ for the full workflow, the macOS SDK with Swift 5.9+, Node 24 and
Python 3.11+. Run `make doctor`, then `make check`. The project has no external
runtime dependencies or npm install step. `make app` produces an ad-hoc signed
`dist/QuestDrop.app`; `make dev` runs from source with live web assets. Quit a
different QuestDrop instance before starting the default native ports.

## Make a change

Describe a concrete trigger and expected behavior. Keep the patch focused and add
a regression test when fixing behavior; reuse existing synthetic fixtures and
isolated test servers. Do not add tests that merely restate low-impact static
edits. Run checks appropriate to the code touched, with `make check` before
submitting source changes. Packaging changes also need `make app` and signature
verification. Documentation-only changes need accurate commands, links and paths.

Update `docs/protocol.md` with wire changes, `docs/architecture.md` with ownership
changes, and `docs/known-issues.md` only when evidence supports changing an issue's
status. Existing physical Quest observations are not a substitute for testing a
new implementation on the device.

Keep user videos, pairing secrets, generated keys, personal filenames, local
diagnostic dumps and build products out of commits. Use the ignored `work/`
directory for experiments. Send only synthetic fixtures to CI.

## Submit

Commit messages explain what changed and why, with no attribution/review trailers
or conversational summaries. PRs describe final behavior, checks actually run,
and material limits. Say explicitly when tests used a mock or Mac browser and no
physical Quest was available. The `CI` workflow checks the macOS build, automated
suite, application packaging and ad-hoc signature; it does not test physical VR.
