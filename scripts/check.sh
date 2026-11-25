#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/doctor.sh
swift build
swift test
node --test scripts/*.test.cjs
python3 scripts/integration.py
