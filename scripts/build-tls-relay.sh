#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -o "$1" Tools/TLSRelay/main.go
