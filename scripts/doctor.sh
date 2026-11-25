#!/bin/bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  printf '%s\n' 'The native application and full test suite require macOS.' >&2
  exit 1
fi
for tool in swift xcrun node python3 codesign openssl; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    printf 'Missing development tool: %s\n' "$tool" >&2
    exit 1
  fi
done
macos_major="$(sw_vers -productVersion | cut -d. -f1)"
if (( macos_major < 15 )); then
  printf '%s\n' 'The full TLS suite needs macOS 15+. HTTP-only builds support macOS 13+.' >&2
  exit 1
fi
node -e 'if (+process.versions.node.split(".")[0] < 20) { console.error("Node 20+ required; Node 24 recommended."); process.exit(1); }'
python3 -c 'import sys; assert sys.version_info >= (3, 11), "Python 3.11+ required"'
xcrun --show-sdk-path
swift --version
node --version
python3 --version
