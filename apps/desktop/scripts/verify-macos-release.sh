#!/bin/bash
set -euo pipefail

arch=$(node -p 'process.arch === "arm64" ? "arm64" : "x86_64"')
case "$arch" in
  arm64) suffix=aarch64 ;;
  x86_64) suffix=x64 ;;
esac
image="${CARGO_TARGET_DIR:-apps/desktop/src-tauri/target}/release/bundle/dmg/Praxis_1.0.0_${suffix}.dmg"
out=${1:-macos-candidate}
mkdir -p "$out"
mount=$(cd "$(mktemp -d)" && pwd -P)
hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$image" >/dev/null
trap 'hdiutil detach "$mount" >/dev/null; rmdir "$mount"' EXIT
contents="$mount/Praxis.app/Contents"
host="$contents/Resources/host"
plist="$contents/Info.plist"
binary="$contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$plist")"
python="$host/setup/import/python/bin/python3.14"
node="$host/bin/node"
{
  git rev-parse HEAD 'HEAD^{tree}'
  sw_vers
  (cd apps/desktop/src-tauri && rustc -vV)
  xcrun clang --version
  xcrun --show-sdk-version
  for key in CFBundleShortVersionString CFBundleVersion LSMinimumSystemVersion; do
    value=$(/usr/libexec/PlistBuddy -c "Print $key" "$plist")
    echo "$key=$value"
    case "$key" in
      LSMinimumSystemVersion) test "$value" = "15.0" ;;
      *) test "$value" = "1.0.0" ;;
    esac
  done
  for exe in "$binary" "$node" "$python"; do
    file "$exe"
    test "$(lipo -archs "$exe")" = "$arch"
    shasum -a 256 "$exe"
  done
  test "$("$node" -p process.versions.node)" = "$(cat .node-version)"
  "$node" --version
  "$python" --version
  test -s "$host/app/dist/cli.js"
  for name in importer.py sync.py LICENSE PIN; do
    cmp "scripts/vendor/hermes-agent-importers/$name" "$host/setup/vendor/hermes-agent-importers/$name"
  done
  cat "$host/setup/vendor/hermes-agent-importers/PIN"
  (cd "$host/setup" && shasum -a 256 axiom/axiom-bundle.json vendor/hermes-agent-importers/{PIN,importer.py,sync.py})
  "$node" --input-type=module - "$host/setup/desktop-setup-policy.mjs" <<'JS'
import { pathToFileURL } from "node:url";
const { bundledPolicy, policyInstalled } = await import(pathToFileURL(process.argv[2]));
if (!await policyInstalled(bundledPolicy)) throw new Error("Bundled Axiom verification failed");
JS
} >"$out/receipt.txt"
cp "$image" "$out/"
# Archive the exact host inputs with their executable modes and resource layout.
tar -czf "$out/host-$arch.tar.gz" -C "$contents/Resources" host
(cd "$out" && shasum -a 256 *.dmg *.tar.gz receipt.txt >SHA256SUMS)
