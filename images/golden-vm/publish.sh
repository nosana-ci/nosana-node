#!/usr/bin/env bash
# Publish the golden VM image to Cloudflare R2 and point the repo's .env at it.
#
# Usage: R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... ./publish.sh <version>
# Env: SRC_IMAGE (default output/dev/nosana-golden-dev.qcow2), VERSION (when no
#      argument; default dev), R2_ENDPOINT, R2_BUCKET, R2_PREFIX, PUBLIC_BASE.
# Output: <prefix>/<version>/golden-vm-<version>.qcow2 (compressed) and its .sha256
# in R2, and GOLDEN_VM_IMAGE=<public url> in the repo's .env (commit it).
# Requires qemu-img, sha256sum and rclone.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$(cd "$SCRIPT_DIR/../.." && pwd)/.env"
R2_ENDPOINT="${R2_ENDPOINT:-https://d36838c9417fded43c1a22cf4065d818.r2.cloudflarestorage.com}"
R2_BUCKET="${R2_BUCKET:-nosana-ai-models}"
R2_PREFIX="${R2_PREFIX:-golden-vm}"
# The public base of the pull URL (the r2.dev domain or a custom one).
PUBLIC_BASE="${PUBLIC_BASE:-https://models.nosana.io}"
SRC_IMAGE="${SRC_IMAGE:-output/dev/nosana-golden-dev.qcow2}"

check_inputs() {
  [ -f "$SRC_IMAGE" ] || {
    echo "source image not found: $SRC_IMAGE (build it first, or set SRC_IMAGE)" >&2
    exit 1
  }
  [ -f "$ENV_FILE" ] || {
    echo ".env not found: $ENV_FILE" >&2
    exit 1
  }
  : "${R2_ACCESS_KEY_ID:?set R2_ACCESS_KEY_ID (R2 S3 access key)}"
  : "${R2_SECRET_ACCESS_KEY:?set R2_SECRET_ACCESS_KEY (R2 S3 secret)}"
}

compress_image() {
  local artifact="$1"
  echo "==> compressing ${SRC_IMAGE} -> ${artifact}"
  qemu-img convert -c -O qcow2 "$SRC_IMAGE" "$artifact"
}

# The .sha256 the node verifies its download against.
write_checksum() {
  local artifact="$1"
  echo "==> sha256"
  sha256sum "$artifact" | awk '{print $1}' >"${artifact}.sha256"
  cat "${artifact}.sha256"
}

# Uploads the image and its .sha256 under key. rclone reads the credentials from
# the env, so no secret lands in argv.
upload_to_r2() {
  local artifact="$1" key="$2"
  export RCLONE_S3_PROVIDER=Cloudflare
  export RCLONE_S3_ENV_AUTH=false
  export RCLONE_S3_ENDPOINT="$R2_ENDPOINT"
  export RCLONE_S3_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
  export RCLONE_S3_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
  export RCLONE_S3_NO_CHECK_BUCKET=true
  echo "==> uploading to r2://${R2_BUCKET}/${key}"
  rclone copyto "$artifact" ":s3:${R2_BUCKET}/${key}" --progress
  rclone copyto "${artifact}.sha256" ":s3:${R2_BUCKET}/${key}.sha256"
}

# Writes line (GOLDEN_VM_IMAGE=<url>) into .env: replacing the one there, else
# after JOB_RUNTIME_IMAGE, else at the end.
set_env_image() {
  local line="$1"
  if grep -q '^GOLDEN_VM_IMAGE=' "$ENV_FILE"; then
    awk -v line="$line" '/^GOLDEN_VM_IMAGE=/ { print line; next } { print }' \
      "$ENV_FILE" >"${ENV_FILE}.tmp"
  elif grep -q '^JOB_RUNTIME_IMAGE=' "$ENV_FILE"; then
    awk -v line="$line" '{ print } /^JOB_RUNTIME_IMAGE=/ { print line }' \
      "$ENV_FILE" >"${ENV_FILE}.tmp"
  else
    awk -v line="$line" '{ print } END { print line }' "$ENV_FILE" >"${ENV_FILE}.tmp"
  fi
  mv "${ENV_FILE}.tmp" "$ENV_FILE"
}

print_summary() {
  local artifact="$1" key="$2" url="$3"
  echo ""
  echo "==> published"
  echo "    key:    ${R2_BUCKET}/${key}"
  echo "    sha256: $(cat "${artifact}.sha256")"
  echo "    url:    ${url}"
  echo "    .env:   GOLDEN_VM_IMAGE=${url} (commit it)"
}

# Always a new version: nodes cache images by URL, so a key overwritten in place
# never reaches a node that already has it.
main() {
  local version="${1:-${VERSION:-dev}}"
  local artifact="golden-vm-${version}.qcow2"
  local key="${R2_PREFIX}/${version}/${artifact}"
  local url="${PUBLIC_BASE%/}/${key}"
  cd "$SCRIPT_DIR"
  check_inputs
  compress_image "$artifact"
  write_checksum "$artifact"
  upload_to_r2 "$artifact" "$key"
  set_env_image "GOLDEN_VM_IMAGE=${url}"
  print_summary "$artifact" "$key" "$url"
}

main "$@"
