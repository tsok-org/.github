#!/usr/bin/env bash
# Install pinned, checksummed cosign and syft on a Linux runner and put them on PATH.
# Run by the setup-release-tools action and, by path, by sign-attest and publish-oci.
# Versions and sha256 values come from the upstream checksum files and match the
# GitHub release digests.
set -euo pipefail

COSIGN_VERSION="v3.1.6"
COSIGN_SHA_AMD64="318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6"
COSIGN_SHA_ARM64="bbb2ebc765f483cf9fac42da8763dddc2b55b350ee12ea0c44a520a6d6d52334"
SYFT_VERSION="1.57.2"
SYFT_SHA_AMD64="ad92bd3ec1b94a3df01d4d0aec199afa9c42b72e86da436ff5f837914d32706b"
SYFT_SHA_ARM64="8efe605309c98798e1ee0cffdcf8c05ca26819b4cd44c0b03650f1e963e9bdb6"

[ "$(uname -s)" = Linux ] || { echo "::error::release tools: Linux runners only"; exit 1; }
case "$(uname -m)" in
  x86_64)        arch=amd64; csha="$COSIGN_SHA_AMD64"; ssha="$SYFT_SHA_AMD64" ;;
  aarch64|arm64) arch=arm64; csha="$COSIGN_SHA_ARM64"; ssha="$SYFT_SHA_ARM64" ;;
  *) echo "::error::unsupported arch $(uname -m)"; exit 1 ;;
esac

dest="${RUNNER_TOOL_CACHE:-$HOME/.local}/release-tools/bin"
if [ -x "$dest/cosign" ] && [ -x "$dest/syft" ]; then
  echo "release tools already installed in $dest"
else
  mkdir -p "$dest"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/cosign" \
    "https://github.com/sigstore/cosign/releases/download/${COSIGN_VERSION}/cosign-linux-${arch}"
  echo "${csha}  $tmp/cosign" | sha256sum -c -
  install -m 755 "$tmp/cosign" "$dest/cosign"
  curl -fsSL --retry 3 -o "$tmp/syft.tgz" \
    "https://github.com/anchore/syft/releases/download/v${SYFT_VERSION}/syft_${SYFT_VERSION}_linux_${arch}.tar.gz"
  echo "${ssha}  $tmp/syft.tgz" | sha256sum -c -
  tar -xzf "$tmp/syft.tgz" -C "$tmp" syft
  install -m 755 "$tmp/syft" "$dest/syft"
fi
[ -n "${GITHUB_PATH:-}" ] && echo "$dest" >> "$GITHUB_PATH"
export PATH="$dest:$PATH"
echo "cosign ${COSIGN_VERSION}, syft v${SYFT_VERSION} in $dest"
