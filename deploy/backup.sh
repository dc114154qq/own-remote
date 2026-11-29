#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ "$EUID" != 0 || "$#" != 2 || ! "$1" =~ ^age1[0-9a-z]+$ ]]; then
    printf 'Usage as root: %s AGE_X25519_RECIPIENT /path/to/signaling-backup.age\n' "$0" >&2
    exit 2
fi

command -v sqlite3 >/dev/null
command -v age >/dev/null
recipient=$1
output=$(realpath -m -- "$2")
[[ "${output##*.}" == age && ! -e "$output" ]]
database=/var/lib/uu-signal/signaling.sqlite3
[[ -f "$database" ]]

sealed=
scratch=$(mktemp -d /var/lib/uu-signal/.backup.XXXXXXXX)
cleanup() {
    rm -f -- "$scratch/database.sqlite3"
    rmdir -- "$scratch" || true
    if [[ -n "$sealed" ]]; then
        rm -f -- "$sealed"
    fi
}
trap cleanup EXIT
chown uu-signal:uu-signal "$scratch"
runuser -u uu-signal -- sqlite3 -batch -readonly -cmd '.timeout 5000' \
    "$database" ".backup '$scratch/database.sqlite3'"
[[ "$(sqlite3 -batch -readonly "$scratch/database.sqlite3" 'PRAGMA quick_check;')" == ok ]]

sealed=$(mktemp "$(dirname -- "$output")/.uu-signal.XXXXXXXX")
age -r "$recipient" "$scratch/database.sqlite3" >"$sealed"
ln -- "$sealed" "$output"
printf 'Encrypted backup created at %s\n' "$output"
