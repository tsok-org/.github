#!/usr/bin/env bash
# Write an SPDX JSON SBOM for the release files in one directory.
#
#   sbom.sh <dir> <sbom file name> <allow empty: true|false> <file>...
#
# syft does not look into archives, so they are unpacked into a scratch
# directory first. It reads the dependencies of a binary only when the binary
# carries them: Go does, Rust needs cargo-auditable data (.dep-v0).
# An SBOM without one package is useless, so it fails the release.
set -euo pipefail

dir="$(cd "$1" && pwd)"; sbom="$2"; allow_empty="$3"; shift 3

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
tree="$work/release"
for f in "$@"; do
  mkdir -p "$tree/$f"
  case "$f" in
    *.tar|*.tar.gz|*.tgz|*.tar.xz|*.tar.zst|*.tar.bz2) tar -xf "$dir/$f" -C "$tree/$f" ;;
    *.zip) unzip -q "$dir/$f" -d "$tree/$f" ;;
    *) cp "$dir/$f" "$tree/$f/" ;;
  esac
done

# One scan per file: the check below then names the file with no packages.
empty=() total=0
for f in "$@"; do
  syft scan "dir:$tree/$f" --quiet -o "spdx-json=$work/one.json"
  n="$(jq '[.packages[] | select(any(.externalRefs[]?; .referenceType == "purl"))] | length' "$work/one.json")"
  echo "$f: $n packages"
  total=$((total + n))
  [ "$n" -gt 0 ] || empty+=("$f")
done

if [ "$total" -eq 0 ]; then
  msg="the SBOM lists no packages; do the binaries carry their dependencies (.dep-v0 for Rust)?"
  if [ "$allow_empty" != true ]; then echo "::error::$msg"; exit 1; fi
  echo "::warning::$msg"
fi
for f in "${empty[@]}"; do
  case "$f" in
    *.tar|*.tar.*|*.tgz|*.zip) echo "::warning::no packages found in $f" ;;
  esac
done

syft scan "dir:$tree" --source-name "${GITHUB_REPOSITORY:-release}" --quiet -o "spdx-json=$dir/$sbom"
