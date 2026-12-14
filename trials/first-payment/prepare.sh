#!/bin/sh
# Package the exact dev.3 wallet trial. Never rebuild the SDK or copy the evidence directory.
set -eu
umask 077
export LC_ALL=C TZ=UTC COPYFILE_DISABLE=1
cd "$(dirname "$0")/../.."

archive=gotty-miden-0.24.0-dev.3.tgz
digest=5ebf322f6f3122ea766523c7911b5987b03b4914ed78be961f7fd7a8342c9647
source=artifacts/0.24.0-dev.3/$archive
test -f "$source" || { echo "Missing wallet-tested archive at $source" >&2; exit 1; }

mkdir -p artifacts/trials
out=$(mktemp -d artifacts/trials/first-payment.XXXXXXXX)
kit=$out/gotty-trial
mkdir "$kit"
cp "$source" "$kit/$archive"
printf '%s  %s\n' "$digest" "$archive" > "$kit/SHA256SUMS"
sed 's|](../../sdk/|](quickstart/|g' trials/first-payment/START.md > "$kit/START.md"

(
  cd "$kit"
  shasum -a 256 -c SHA256SUMS
  tar -xzf "$archive" package/README.md package/guides
  mv package quickstart
  touch -t 202612150000 START.md SHA256SUMS "$archive" quickstart/README.md quickstart/guides/*
)
(
  cd "$out"
  zip -q -X gotty-trial.zip gotty-trial/START.md gotty-trial/SHA256SUMS "gotty-trial/$archive" \
    gotty-trial/quickstart/README.md gotty-trial/quickstart/guides/*.md gotty-trial/quickstart/guides/*.ts
  shasum -a 256 gotty-trial.zip
)
echo "$out/gotty-trial.zip"
