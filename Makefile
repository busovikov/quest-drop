.PHONY: help doctor build check test-swift test-js test-integration app installer release dev

help:
	@printf '%s\n' 'make doctor            Check local development tools' 'make build             Build the debug executable' 'make check             Build and run the full test suite' 'make test-swift        Run Swift unit tests' 'make test-js           Run browser state-machine tests' 'make test-integration  Build and run TCP/TLS integration tests' 'make app               Build and ad-hoc sign dist/QuestDrop.app' 'make dev               Run with this checkout’s live web assets'
	@printf '%s\n' 'make installer         Build a local universal macOS installer' 'make release           Sign and notarize the public universal installer'

doctor:
	bash scripts/doctor.sh

build:
	swift build
	bash scripts/build-tls-relay.sh "$$(swift build --show-bin-path)/questdrop-tls"

check:
	bash scripts/check.sh

test-swift:
	swift test

test-js:
	node --test scripts/*.test.cjs

test-integration: build
	python3 scripts/integration.py

app:
	bash scripts/build-app.sh

installer:
	bash scripts/build-installer.sh

release:
	bash scripts/build-installer.sh --release

dev: build
	QUESTDROP_WEB_ROOT="$(CURDIR)/Sources/QuestDropCore/Web" "$$(swift build --show-bin-path)/QuestDrop"
