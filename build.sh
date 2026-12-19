#!/usr/bin/env bash
# Build a zip installable via `gnome-extensions install` or Extension Manager.
set -euo pipefail
cd "$(dirname "$0")"

UUID=$(sed -n 's/.*"uuid": *"\([^"]*\)".*/\1/p' extension/metadata.json)
OUT="$PWD/$UUID.shell-extension.zip"
tmp=$(mktemp -d)
mkdir "$tmp/$UUID"
cp extension/extension.js extension/metadata.json "$tmp/$UUID/"
( cd "$tmp" && zip -qr "$OUT" "$UUID" )
rm -rf "$tmp"
echo "built $OUT"
