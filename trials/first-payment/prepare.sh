#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
exec node trials/first-payment/prepare.mjs
