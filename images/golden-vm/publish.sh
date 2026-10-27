#!/usr/bin/env bash
# Publish the golden VM image to Cloudflare R2 and point the repo's .env at it.
#
#   R2_ACCESS_KEY_ID=...  R2_SECRET_ACCESS_KEY=...  ./publish.sh <version>
#
# Compresses the built qcow2, computes its sha256, and uploads both to R2 under a
# versioned key (`<prefix>/<version>/golden-vm-<version>.qcow2` + `.sha256`, which
# the node verifies the download against). Always publish a new version: nodes
# cache images by URL, so a key overwritten in place never reaches a node that
# already has it. On success, GOLDEN_VM_IMAGE in the repo's .env is set to the
# new URL (added after JOB_RUNTIME_IMAGE if absent); commit it with the release.
#
# Requires: qemu-img, sha256sum, rclone. Get R2 keys from the Cloudflare dashboard
# (R2 > Manage API Tokens > S3 credentials).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
cd "$here"

# --- R2 target (override via env) ---
R2_ENDPOINT="${R2_ENDPOINT:-https://d36838c9417fded43c1a22cf4065d818.r2.cloudflarestorage.com}"
R2_BUCKET="${R2_BUCKET:-nosana-ai-models}"
R2_PREFIX="${R2_PREFIX:-golden-vm}"
# Public base for the pull URL (r2.dev domain or your custom domain),
# e.g. PUBLIC_BASE=https://pub-xxxx.r2.dev.
PUBLIC_BASE="${PUBLIC_BASE:-https://models.nosana.io}"

version="${1:-${VERSION:-dev}}"
src="${SRC_IMAGE:-output/dev/nosana-golden-dev.qcow2}"
env_file="${repo_root}/.env"

[ -f "$src" ] || { echo "source image not found: $src (build it first, or set SRC_IMAGE)" >&2; exit 1; }
[ -f "$env_file" ] || { echo ".env not found: $env_file" >&2; exit 1; }
: "${R2_ACCESS_KEY_ID:?set R2_ACCESS_KEY_ID (R2 S3 access key)}"
: "${R2_SECRET_ACCESS_KEY:?set R2_SECRET_ACCESS_KEY (R2 S3 secret)}"

artifact="golden-vm-${version}.qcow2"
key="${R2_PREFIX}/${version}/${artifact}"

echo "==> compressing ${src} -> ${artifact}"
qemu-img convert -c -O qcow2 "$src" "$artifact"

echo "==> sha256"
sha256sum "$artifact" | awk '{print $1}' > "${artifact}.sha256"
cat "${artifact}.sha256"

# rclone reads these from the env, so no secrets land in argv / process list.
export RCLONE_S3_PROVIDER=Cloudflare
export RCLONE_S3_ENV_AUTH=false
export RCLONE_S3_ENDPOINT="$R2_ENDPOINT"
export RCLONE_S3_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
export RCLONE_S3_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
export RCLONE_S3_NO_CHECK_BUCKET=true

echo "==> uploading to r2://${R2_BUCKET}/${key}"
rclone copyto "$artifact" ":s3:${R2_BUCKET}/${key}" --progress
rclone copyto "${artifact}.sha256" ":s3:${R2_BUCKET}/${key}.sha256"

url="${PUBLIC_BASE%/}/${key}"

# GOLDEN_VM_IMAGE=<url> in .env: replaced where it is, else added after
# JOB_RUNTIME_IMAGE, else appended.
line="GOLDEN_VM_IMAGE=${url}"
if grep -q '^GOLDEN_VM_IMAGE=' "$env_file"; then
  awk -v line="$line" '/^GOLDEN_VM_IMAGE=/ { print line; next } { print }' \
    "$env_file" > "${env_file}.tmp"
elif grep -q '^JOB_RUNTIME_IMAGE=' "$env_file"; then
  awk -v line="$line" '{ print } /^JOB_RUNTIME_IMAGE=/ { print line }' \
    "$env_file" > "${env_file}.tmp"
else
  awk -v line="$line" '{ print } END { print line }' "$env_file" > "${env_file}.tmp"
fi
mv "${env_file}.tmp" "$env_file"

echo ""
echo "==> published"
echo "    key:    ${R2_BUCKET}/${key}"
echo "    sha256: $(cat "${artifact}.sha256")"
echo "    url:    ${url}"
echo "    .env:   ${line} (commit it)"
