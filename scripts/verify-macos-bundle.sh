#!/usr/bin/env bash
# Run from the repository root after naming the Apple Silicon updater archive.
set -euo pipefail
shopt -s nullglob

fail() { echo "Bundle verification failed: $*" >&2; exit 1; }

bundle=${1:-src-tauri/target/release/bundle}
version=$(jq -er '.version' package.json)
identifier=$(jq -er '.identifier' src-tauri/tauri.conf.json)
apps=("$bundle"/macos/*.app)
dmgs=("$bundle"/dmg/*.dmg)
archives=("$bundle"/macos/*.app.tar.gz)
signatures=("$bundle"/macos/*.app.tar.gz.sig)

[[ ${#apps[@]} == 1 && ${#dmgs[@]} == 1 && ${#archives[@]} == 1 && ${#signatures[@]} == 1 ]] ||
  fail "expected one .app, .dmg, .app.tar.gz and .app.tar.gz.sig under $bundle"
app=${apps[0]}
dmg=${dmgs[0]}
archive=${archives[0]}
[[ -d "$app" && "$dmg" == *_aarch64.dmg && "$archive" == *_aarch64.app.tar.gz ]] ||
  fail "expected an app directory and aarch64 release artifacts"
for file in "$dmg" "$archive" "$archive.sig"; do
  [[ -f "$file" && -s "$file" ]] || fail "missing or empty $file"
done

plist="$app/Contents/Info.plist"
[[ $(plutil -extract CFBundleIdentifier raw "$plist") == "$identifier" ]] ||
  fail "expected bundle identifier $identifier"
[[ $(plutil -extract CFBundleShortVersionString raw "$plist") == "$version" ]] ||
  fail "expected version $version"
executable=$(plutil -extract CFBundleExecutable raw "$plist")
binary="$app/Contents/MacOS/$executable"
[[ -x "$binary" && $(lipo -archs "$binary") == arm64 ]] || fail "expected an arm64 executable"

codesign --verify --deep --strict "$app"
codesign --display --verbose=2 "$app" 2>&1 | grep '^Authority=' ||
  fail "missing signing authority"
hdiutil verify "$dmg"
gzip -t "$archive"
for file in "Contents/Info.plist" "Contents/MacOS/$executable"; do
  tar -xzOf "$archive" "${app##*/}/$file" | cmp -s "$app/$file" - ||
    fail "updater archive does not match $file"
done
echo "Verified macOS $identifier $version (arm64)"
