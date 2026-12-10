#!/usr/bin/env bash
# Download and verify an official ClickHouse static binary.
#
#   scripts/fetch-clickhouse.sh <tag> [dest-dir]
#   e.g. scripts/fetch-clickhouse.sh v24.8.14.39-lts
#
# Prints the path of the clickhouse binary. The tarball is cached in dest-dir
# (default: ${XDG_CACHE_HOME:-$HOME/.cache}/fakehouse/clickhouse) and its
# sha512 is checked on every run.
set -euo pipefail

tag="${1:?usage: fetch-clickhouse.sh <tag> [dest-dir]}"
dest="${2:-${XDG_CACHE_HOME:-$HOME/.cache}/fakehouse/clickhouse}"
version="${tag#v}"
version="${version%-*}"
file="clickhouse-common-static-$version-amd64.tgz"
base="https://github.com/ClickHouse/ClickHouse/releases/download/$tag"

mkdir -p "$dest"
cd "$dest"
[ -f "$file" ] || curl -fsSLO "$base/$file" >&2
curl -fsSLO "$base/$file.sha512" >&2
sha512sum -c "$file.sha512" >&2
bin="$dest/clickhouse-common-static-$version/usr/bin/clickhouse"
[ -x "$bin" ] || tar xzf "$file" >&2
echo "$bin"
