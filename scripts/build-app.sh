#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
swift_args=(-c release)
if [[ "${QUESTDROP_DISTRIBUTION:-0}" == 1 ]]; then
    swift_args+=(--arch arm64 --arch x86_64)
fi
swift build "${swift_args[@]}"
binary_dir="$(swift build "${swift_args[@]}" --show-bin-path)"
output="${QUESTDROP_APP_DESTINATION:-$PWD/dist/QuestDrop.app}"
mkdir -p "$(dirname "$output")"
stage="$(mktemp -d "$(dirname "$output")/.questdrop-build.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
destination="$stage/QuestDrop.app"
mkdir -p "$destination/Contents/MacOS" "$destination/Contents/Resources"
cp "$binary_dir/QuestDrop" "$destination/Contents/MacOS/QuestDrop"
ditto "$binary_dir/QuestDrop_QuestDropCore.bundle" "$destination/Contents/Resources/QuestDrop_QuestDropCore.bundle"
cp scripts/Info.plist "$destination/Contents/Info.plist"
if [[ "${QUESTDROP_DISTRIBUTION:-0}" == 1 ]]; then
    /usr/libexec/PlistBuddy -c 'Add :QuestDropDistribution bool true' "$destination/Contents/Info.plist"
else
    cp cloudflare/pc-quest-certificate.sh "$destination/Contents/Resources/pc-quest-certificate.sh"
fi
if [[ -n "${QUESTDROP_LEGO_BINARY:-}" ]]; then
    : "${QUESTDROP_LEGO_LICENSE:?Set QUESTDROP_LEGO_LICENSE to the license of the bundled lego version}"
    install -m 755 "$QUESTDROP_LEGO_BINARY" "$destination/Contents/Resources/lego"
    install -m 644 "$QUESTDROP_LEGO_LICENSE" "$destination/Contents/Resources/lego-LICENSE"
else
    rm -f "$destination/Contents/Resources/lego" "$destination/Contents/Resources/lego-LICENSE"
fi
helpers="$destination/Contents/Helpers"
mkdir -p "$helpers"
if [[ "${QUESTDROP_DISTRIBUTION:-0}" == 1 ]]; then
    GOARCH=arm64 bash scripts/build-tls-relay.sh "$stage/questdrop-tls-arm64"
    GOARCH=amd64 bash scripts/build-tls-relay.sh "$stage/questdrop-tls-x86_64"
    lipo -create "$stage/questdrop-tls-arm64" "$stage/questdrop-tls-x86_64" -output "$helpers/questdrop-tls"
    lipo "$destination/Contents/MacOS/QuestDrop" -verify_arch arm64 x86_64
    lipo "$helpers/questdrop-tls" -verify_arch arm64 x86_64
else
    bash scripts/build-tls-relay.sh "$helpers/questdrop-tls"
fi
go_root="$(go env GOROOT)"
go_license="$go_root/LICENSE"
if [[ ! -f "$go_license" ]]; then go_license="$go_root/../LICENSE"; fi
install -m 644 "$go_license" "$destination/Contents/Resources/Go-LICENSE"
if [[ -n "${QUESTDROP_BUNDLE_FFMPEG_DIR:-}" ]]; then
    for tool in ffmpeg ffprobe; do
        install -m 755 "$QUESTDROP_BUNDLE_FFMPEG_DIR/$tool" "$helpers/$tool"
        "$helpers/$tool" -version >/dev/null
    done
else
    rm -f "$helpers/ffmpeg" "$helpers/ffprobe"
fi
if [[ -n "${QUESTDROP_DEVELOPER_ID_APP:-}" ]]; then
    codesign --force --timestamp --options runtime --sign "$QUESTDROP_DEVELOPER_ID_APP" "$helpers/questdrop-tls"
    codesign --force --timestamp --options runtime --sign "$QUESTDROP_DEVELOPER_ID_APP" "$destination"
else
    codesign --force --deep --sign - "$destination"
fi
codesign --verify --deep --strict "$destination"
if [[ -d "$output" ]]; then mv "$output" "$stage/previous.app"; fi
mv "$destination" "$output"
printf 'Built: %s\n' "$output"
