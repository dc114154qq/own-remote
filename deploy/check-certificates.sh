#!/usr/bin/env bash
set -euo pipefail

for component in signal turn; do
    certificate="/etc/uu-remote/tls/$component/current/fullchain.pem"
    if ! openssl x509 -in "$certificate" -noout -checkend 1209600; then
        printf '%s certificate expires within 14 days or cannot be read.\n' "$component" >&2
        exit 1
    fi
done
