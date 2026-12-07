#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

rm -rf dist
mkdir -p dist

for entry in hook worker mcp cli; do
  bun build --target=node --format=esm --outfile="dist/${entry}.mjs" "src/${entry}.ts"
done
