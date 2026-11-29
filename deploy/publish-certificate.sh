#!/usr/bin/env bash
set -euo pipefail
umask 077

case "${RENEWED_LINEAGE:-}" in
    /etc/uu-remote/acme/live/uu-remote-signal)
        component=signal
        service=uu-signal
        endpoint=127.0.0.1:9443
        ;;
    /etc/uu-remote/acme/live/uu-remote-turn)
        component=turn
        service=uu-coturn
        ;;
    *)
        exit 0
        ;;
esac

# The installer generates this root-owned file from validated deployment inputs.
. /etc/uu-remote/deployment.env
if [[ "$component" == signal ]]; then
    hostname=${SIGNAL_HOST:?}
else
    hostname=${TURN_HOST:?}
    endpoint=${PUBLIC_IPV4:?}:5349
fi

lineage="$RENEWED_LINEAGE"
target="/etc/uu-remote/tls/$component"
openssl x509 -in "$lineage/cert.pem" -noout -checkend 86400 >/dev/null
openssl verify -verify_hostname "$hostname" -CApath /etc/ssl/certs \
    -untrusted "$lineage/chain.pem" "$lineage/cert.pem" >/dev/null
certificate_key=$(openssl x509 -in "$lineage/cert.pem" -noout -pubkey)
private_key=$(openssl pkey -in "$lineage/privkey.pem" -pubout)
[[ "$certificate_key" == "$private_key" ]]

install -d -o root -g "$service" -m 0750 "$target"
exec 9>"$target/.publish.lock"
flock -x 9
if cmp -s "$lineage/fullchain.pem" "$target/current/fullchain.pem"; then
    exit 0
fi

previous=$(readlink "$target/current" 2>/dev/null || true)
release=$(mktemp -d "$target/release.XXXXXXXX")
chgrp "$service" "$release"
chmod 0750 "$release"
install -o root -g "$service" -m 0640 "$lineage/fullchain.pem" "$release/fullchain.pem"
install -o root -g "$service" -m 0640 "$lineage/privkey.pem" "$release/privkey.pem"
ln -s "${release##*/}" "$release/current"
mv -Tf "$release/current" "$target/current"

if ! systemctl is-active --quiet "$service.service"; then
    exit 0
fi

reload_service() {
    if [[ "$component" == signal ]]; then
        systemctl reload "$service.service"
    else
        systemctl restart "$service.service"
    fi
}

expected=$(openssl x509 -in "$release/fullchain.pem" -noout -fingerprint -sha256)
if reload_service; then
    for attempt in 1 2 3; do
        served=$(
            timeout 4 openssl s_client -connect "$endpoint" -servername "$hostname" \
                -verify_return_error -verify_hostname "$hostname" </dev/null 2>/dev/null |
                openssl x509 -noout -fingerprint -sha256
        ) || served=
        if [[ "$served" == "$expected" ]]; then
            if [[ "$previous" =~ ^release\.[A-Za-z0-9]+$ ]]; then
                rm -f -- "$target/$previous/fullchain.pem" "$target/$previous/privkey.pem"
                rmdir -- "$target/$previous" || true
            fi
            exit 0
        fi
        sleep 1
    done
fi

if [[ "$previous" =~ ^release\.[A-Za-z0-9]+$ ]]; then
    ln -s "$previous" "$release/current"
    mv -Tf "$release/current" "$target/current"
    reload_service || true
fi
printf 'Certificate deployment failed for %s. Check %s and the previous certificate.\n' "$hostname" "$service" >&2
exit 1
