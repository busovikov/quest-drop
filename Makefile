.PHONY: help doctor build check test-swift test-js test-integration app dev

help:
	@printf '%s\n' 'make doctor            Check local development tools' 'make build             Build the debug executable' 'make check             Build and run the full test suite' 'make test-swift        Run Swift unit tests' 'make test-js           Run browser state-machine tests' 'make test-integration  Build and run TCP/TLS integration tests' 'make app               Build and ad-hoc sign dist/QuestDrop.app' 'make dev               Run with this checkout’s live web assets'

doctor:
	bash scripts/doctor.sh

build:
	swift build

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

dev:
	QUESTDROP_WEB_ROOT="$(CURDIR)/Sources/QuestDropCore/Web" swift run QuestDrop
