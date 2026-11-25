#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
swift build -c release
binary_dir="$(swift build -c release --show-bin-path)"
destination="$PWD/dist/QuestDrop.app"
mkdir -p "$destination/Contents/MacOS" "$destination/Contents/Resources"
cp "$binary_dir/QuestDrop" "$destination/Contents/MacOS/QuestDrop"
ditto "$binary_dir/QuestDrop_QuestDropCore.bundle" "$destination/Contents/Resources/QuestDrop_QuestDropCore.bundle"
cp scripts/Info.plist "$destination/Contents/Info.plist"
codesign --force --deep --sign - "$destination"
printf 'Built: %s\n' "$destination"
