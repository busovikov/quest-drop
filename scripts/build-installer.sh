#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "${1:-}" == --release ]]; then
    : "${QUESTDROP_DEVELOPER_ID_APP:?Set QUESTDROP_DEVELOPER_ID_APP}"
    : "${QUESTDROP_DEVELOPER_ID_INSTALLER:?Set QUESTDROP_DEVELOPER_ID_INSTALLER}"
    : "${QUESTDROP_NOTARY_PROFILE:?Set QUESTDROP_NOTARY_PROFILE}"
    [[ "$QUESTDROP_DEVELOPER_ID_APP" == 'Developer ID Application: '* ]]
    [[ "$QUESTDROP_DEVELOPER_ID_INSTALLER" == 'Developer ID Installer: '* ]]
    name=QuestDrop
else
    unset QUESTDROP_DEVELOPER_ID_APP QUESTDROP_DEVELOPER_ID_INSTALLER QUESTDROP_NOTARY_PROFILE
    name=QuestDrop-local
fi

mkdir -p dist
stage="$(mktemp -d "$PWD/dist/.questdrop-pkg.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
app="$stage/QuestDrop.app"
pkg="$stage/$name.pkg"
unset QUESTDROP_BUNDLE_FFMPEG_DIR QUESTDROP_LEGO_BINARY QUESTDROP_LEGO_LICENSE
QUESTDROP_DISTRIBUTION=1 QUESTDROP_APP_DESTINATION="$app" bash scripts/build-app.sh

product_args=(--component "$app" /Applications)
if [[ -n "${QUESTDROP_DEVELOPER_ID_INSTALLER:-}" ]]; then
    product_args+=(--sign "$QUESTDROP_DEVELOPER_ID_INSTALLER")
fi
productbuild "${product_args[@]}" "$pkg"
if [[ -n "${QUESTDROP_NOTARY_PROFILE:-}" ]]; then
    pkgutil --check-signature "$pkg"
    xcrun notarytool submit "$pkg" --keychain-profile "$QUESTDROP_NOTARY_PROFILE" --wait
    xcrun stapler staple "$pkg"
    xcrun stapler validate "$pkg"
fi

(cd "$stage" && shasum -a 256 "$name.pkg") >"$stage/$name.pkg.sha256"
mv "$pkg" "$stage/$name.pkg.sha256" dist/
printf 'Installer: %s/dist/%s.pkg\n' "$PWD" "$name"
