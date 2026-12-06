#!/bin/bash
set -euo pipefail

if [[ $# -ne 1 || "$1" != *.app ]]; then
  echo 'Usage: bash scripts/build-eventkit-calendar.sh /absolute/path/CalendarReader.app' >&2
  exit 2
fi
if [[ -e "$1" ]]; then
  echo 'Calendar reader already exists. Keep the authorized bundle or give the new build a separate path.' >&2
  exit 2
fi

umask 077
script_dir="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/augents-eventkit-build.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
bundle="$work/$(basename "$1")"
mkdir -p "$bundle/Contents/MacOS"
cp "$script_dir/eventkit-calendar/Info.plist" "$bundle/Contents/Info.plist"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
xcrun swiftc -O -sdk "$sdk" -module-cache-path "$work/cache" -target "$(uname -m)-apple-macos14.0" \
  -framework AppKit -framework EventKit "$script_dir/eventkit-calendar/main.swift" \
  -o "$bundle/Contents/MacOS/CalendarReader"
codesign --sign - "$bundle"
mkdir -p "$(dirname "$1")"
mv -- "$bundle" "$1"
