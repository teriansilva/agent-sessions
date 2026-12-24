#!/usr/bin/env bash
# Build from a clean checkout after npm ci in web/. No signing credentials here.
set -euo pipefail
cd "$(dirname "$0")"
target=x86_64-pc-windows-msvc
profile=release
args=(--locked --target "$target" --release)
if [[ ${1:-} == --dev ]]; then profile=debug; args=(--locked --target "$target"); fi
mkdir -p build
# The BattleLab release this kit bundles: X.Y.Z for a clean checkout of a verified release tag,
# empty for a development build. Decided once, here, and never taken from the caller. The runtime
# image reports it as its version, the web UI is stamped with it and setup shows it.
BL_RELEASE=$(./release-version)
export BL_RELEASE
echo "Bundled BattleLab release: ${BL_RELEASE:-none (development build)}"
(cd ../web && AGENT_SESSIONS_VERSION="$BL_RELEASE" npm run build)
../web/node_modules/.bin/rolldown app/bridge.js --format iife --file build/bridge.js
../web/node_modules/.bin/vite build ui --outDir ../build/ui --emptyOutDir
(cd runtime && ./prepare.sh && python3 image.py && gzip -9nc build/rootfs.tar > build/BattleLab.tar.gz)
cargo xwin build "${args[@]}" -p battlelab
cp "target/$target/$profile/battlelab.exe" build/battlelab.exe
version=$(python3 -c 'import tomllib; print(tomllib.load(open("app/Cargo.toml","rb"))["package"]["version"])')
makensis -V2 "-DVERSION=$version" setup/app.nsi
app=build/BattleLabApp.exe
image=runtime/build/BattleLab.tar.gz
export BL_APP_SHA BL_IMAGE_SHA BL_SIZES
BL_APP_SHA=$(sha256sum "$app" | cut -d' ' -f1)
BL_IMAGE_SHA=$(sha256sum "$image" | cut -d' ' -f1)
BL_SIZES="$(stat -c%s "$app"),$(stat -c%s "$image")"
cargo xwin build "${args[@]}" -p battlelab-setup
cat "target/$target/$profile/battlelab-setup.exe" "$app" "$image" >build/BattleLabSetup.exe
sha256sum build/BattleLabSetup.exe "$app" "$image"
