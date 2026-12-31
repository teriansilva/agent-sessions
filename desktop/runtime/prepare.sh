#!/usr/bin/env bash
# Run from desktop/runtime on an x86-64 Linux builder. Never copy a developer's venv.
set -euo pipefail
mkdir -p build
if [[ ! -f build/debian.wsl ]]; then
    curl -fsSL --retry 3 'https://salsa.debian.org/debian/WSL/-/jobs/9606244/artifacts/raw/Debian_WSL_AMD64_v1.26.0.0.wsl' -o build/debian.wsl
fi
echo '5ec7dc68216e75d1d4d4761474e99d8461a98d316537110314b137122a879e0f  build/debian.wsl' | sha256sum -c -
uv python install 3.11.15 --install-dir "$PWD/build/runtime" --no-bin
# Keyword search only for this dev build. No vector database or models in the image.
uv export --locked --no-dev --no-emit-project --prune lancedb-compat --prune lancedb \
    --prune pyarrow -o build/requirements.txt >/dev/null
# Wheels only. atomicwrites (matrix-nio needs it) is published as source alone, so it is the one
# package built here, from its locked hash and with the build tool pinned by hash too.
uv pip install --python 3.11.15 --target build/deps --only-binary=:all: \
    --no-binary=atomicwrites --build-constraints build-constraints.txt \
    --require-hashes -r build/requirements.txt
# Debian 13 stable, digest from the signed trixie amd64 package index.
mkdir -p build/packages
while read -r sha deb; do
    file="build/packages/${deb##*/}"
    if ! echo "$sha  $file" | sha256sum --status -c -; then
        curl --fail --location --retry 3 "https://deb.debian.org/debian/$deb" -o "$file"
    fi
    echo "$sha  $file" | sha256sum -c -
done <packages.sha256
