#!/usr/bin/env bash
# Prepare the Windows cross-build tools for a CI job on the runner host.
#
# The host carries the distro packages (rustup, clang, llvm-18, lld-18, nsis). This script adds
# what a package cannot pin: the Rust in rust-toolchain.toml, and cargo-xwin and cargo-deny at
# fixed versions, built from crates.io with their own lockfiles. Everything lands in the runner
# user's caches, so the second job finds it ready. One lock serialises the jobs that share the
# host, because two first runs would unpack the same Windows SDK cache into each other.
set -euo pipefail
cd "$(dirname "$0")"
xwin=0.25.0
deny=0.22.3
tools="$HOME/.cache/battlelab-desktop-tools"
mkdir -p "$tools/bin"
exec 9>"$tools/lock"
flock 9
# The job's checkout sits on a small RAM disk that every job on the host shares, and a build here
# takes several gigabytes. Keep it on the real disk behind a link. A finished or cancelled job's
# checkout is gone, so its link is too, and the next job removes what it left.
builds="$tools/builds"
mkdir -p "$builds"
for old in "$builds"/*/; do
    old=${old%/}
    [[ -d $old ]] || continue
    [[ $(readlink "$(cat "$old/link" 2>/dev/null)" 2>/dev/null) == "$old" ]] || rm -rf -- "$old"
done
if [[ -n ${GITHUB_ACTIONS:-} && ! -e target && ! -L target ]]; then
    build=$(mktemp -d "$builds/XXXXXXXX")
    ln -s "$build" target
    printf '%s\n' "$PWD/target" >"$build/link"
fi
# The first cargo call in this folder installs the Rust that rust-toolchain.toml names.
cargo --version
have() { "$tools/bin/$1" "${@:3}" 2>/dev/null | grep -qF "$2"; }
have cargo-xwin "$xwin" xwin --version \
    || cargo install --quiet --locked --root "$tools" "cargo-xwin@$xwin"
have cargo-deny "$deny" --version \
    || cargo install --quiet --locked --root "$tools" "cargo-deny@$deny"
# cargo-xwin drives clang-cl, lld-link, llvm-lib and llvm-rc by those names.
ln -sfn /usr/lib/llvm-18/bin/clang "$tools/bin/clang-cl"
ln -sfn /usr/lib/llvm-18/bin/lld "$tools/bin/lld-link"
ln -sfn /usr/bin/llvm-lib-18 "$tools/bin/llvm-lib"
ln -sfn /usr/bin/llvm-rc-18 "$tools/bin/llvm-rc"
for tool in clang-cl lld-link llvm-lib llvm-rc; do
    [[ -x "$tools/bin/$tool" ]] || { echo "::error::$tool is missing on this runner."; exit 1; }
done
command -v makensis >/dev/null || { echo "::error::makensis is missing on this runner."; exit 1; }
PATH="$tools/bin:$PATH" cargo xwin cache xwin
if [[ -n ${GITHUB_PATH:-} ]]; then echo "$tools/bin" >>"$GITHUB_PATH"; fi
