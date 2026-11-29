#!/usr/bin/env bash
set -euo pipefail
umask 077

target=/usr/local/lib/uu-remote
config=/etc/uu-remote
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

[[ "$EUID" == 0 ]] || fail 'Run as root on the deployment server.'
[[ "$#" == 4 ]] || fail "Usage: $0 /path/to/linux-amd64/uu-signal public-ipv4 signaling-hostname stun-turn-hostname"
binary=$1
public_ip=$2
signal_host=$3
turn_host=$4
[[ "$public_ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || fail 'Expected a numeric public IPv4 address.'
for hostname in "$signal_host" "$turn_host"; do
    [[ ${#hostname} -le 253 && "$hostname" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$ ]] ||
        fail 'Use lowercase fully qualified DNS hostnames.'
done
[[ -f "$binary" ]] || fail 'Go Linux binary is missing.'
[[ "$(od -An -N4 -tx1 "$binary" | tr -d '[:space:]')" == 7f454c46 ]] || fail 'Expected a Linux ELF binary.'
[[ "$(uname -m)" == x86_64 ]] || fail 'Expected an amd64 host.'
ip -o -4 addr show scope global | awk '{print $4}' | cut -d/ -f1 | grep -Fx "$public_ip" >/dev/null ||
    fail 'Public IPv4 must be configured on a server interface.'

for hostname in "$signal_host" "$turn_host"; do
    addresses=
    for attempt in 1 2 3 4 5; do
        if addresses=$(getent ahostsv4 "$hostname" | awk '{print $1}' | sort -u) && [[ -n "$addresses" ]]; then
            break
        fi
        if [[ "$attempt" != 5 ]]; then sleep 2; fi
    done
    if [[ -z "$addresses" ]]; then
        fail "$hostname has no usable A record. Add a DNS-only record before installation."
    fi
    [[ "$addresses" == "$public_ip" ]] || fail "$hostname must resolve directly to $public_ip."
done

unused_port() {
    local address_filter=$1
    if [[ -n "$(ss -H -lntu "$address_filter")" ]]; then
        fail "A socket already uses $address_filter."
    fi
}

unused_port 'sport = :80'
unused_port 'sport = :9443'
unused_port 'sport = :3478'
unused_port 'sport = :5349'
unused_port 'sport >= :49160 and sport <= :49259'
if systemctl is-active --quiet coturn.service; then
    fail 'Another coturn instance is already running.'
fi
vendor_turn_state=$(systemctl is-enabled coturn.service 2>/dev/null || true)
case "$vendor_turn_state" in
    enabled|enabled-runtime|linked|linked-runtime)
        fail 'An existing coturn unit can start automatically. Review the port conflict first.'
        ;;
esac

install -d -m 0755 "$target" "$config" "$config/tls"
install -d -m 0700 "$config/acme" /var/lib/uu-acme /var/log/uu-acme
for service in uu-signal uu-coturn; do
    getent group "$service" >/dev/null || groupadd --system "$service"
    id "$service" >/dev/null 2>&1 ||
        useradd --system --gid "$service" --no-create-home --shell /usr/sbin/nologin "$service"
done
install -d -m 0700 -o uu-signal -g uu-signal /var/lib/uu-signal

export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l NEEDRESTART_SUSPEND=1
apt-get update
packages=(coturn certbot)
apt_plan=$(LC_ALL=C apt-get -s --no-install-recommends --no-upgrade install "${packages[@]}")
if grep -Eq '^Inst libsqlite3-0 \[' <<<"$apt_plan"; then
    # The sqlite3 client must match the installed runtime version exactly.
    sqlite_version=$(dpkg-query -W -f='${Version}' libsqlite3-0)
    packages+=("sqlite3=$sqlite_version" "libsqlite3-0=$sqlite_version")
    apt_plan=$(LC_ALL=C apt-get -s --no-install-recommends --no-upgrade install "${packages[@]}")
fi
if grep -Eq '^(Remv |Inst [^ ]+ \[)' <<<"$apt_plan"; then
    fail 'The package plan would upgrade or remove an existing dependency. Review it before installing.'
fi

suppress_new_package_unit() {
    local package=$1
    local unit=$2
    if [[ "$(dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null || true)" == installed ]]; then
        return
    fi
    local status
    status=$(systemctl show -p LoadState --value "$unit")
    case "$status" in
        masked) return ;;
        not-found) systemctl mask "$unit" ;;
        *) fail "An existing $unit requires separate review before installing $package." ;;
    esac
}

suppress_new_package_unit coturn coturn.service
suppress_new_package_unit certbot certbot.timer
apt-get install -y --no-install-recommends --no-upgrade "${packages[@]}"

deployment_file=$(mktemp "$config/.deployment.XXXXXXXX")
printf 'PUBLIC_IPV4=%s\nSIGNAL_HOST=%s\nTURN_HOST=%s\n' "$public_ip" "$signal_host" "$turn_host" >"$deployment_file"
mv -Tf "$deployment_file" "$config/deployment.env"

if [[ ! -s "$config/signal-turn-secret" ]]; then
    secret_file=$(mktemp "$config/.turn-secret.XXXXXXXX")
    openssl rand -hex 32 >"$secret_file"
    chgrp uu-signal "$secret_file"
    chmod 0640 "$secret_file"
    mv -Tf "$secret_file" "$config/signal-turn-secret"
fi

config_file=$(mktemp "$config/.turnserver.conf.XXXXXXXX")
cat "$here/turnserver.conf.in" >"$config_file"
printf 'listening-ip=%s\nrelay-ip=%s\nrealm=%s\n' "$public_ip" "$public_ip" "$turn_host" >>"$config_file"
printf 'static-auth-secret=' >>"$config_file"
cat "$config/signal-turn-secret" >>"$config_file"
chgrp uu-coturn "$config_file"
chmod 0640 "$config_file"
mv -Tf "$config_file" "$config/turnserver.conf"

install -m 0755 "$here/publish-certificate.sh" "$target/publish-certificate.sh"
install -m 0755 "$here/check-certificates.sh" "$target/check-certificates.sh"
install -m 0755 "$here/backup.sh" "$target/backup.sh"
install -m 0644 "$here/systemd/"* /etc/systemd/system/

next_binary=$(mktemp "$target/.uu-signal.XXXXXXXX")
install -m 0755 "$binary" "$next_binary"
if [[ -e "$target/uu-signal" ]] && ! cmp -s "$next_binary" "$target/uu-signal"; then
    cp -p "$target/uu-signal" "$target/uu-signal.previous"
fi
mv -Tf "$next_binary" "$target/uu-signal"

acme_account=(--register-unsafely-without-email)
if [[ -n "${ACME_EMAIL:-}" ]]; then
    acme_account=(--email "$ACME_EMAIL")
fi
for component in signal turn; do
    hostname=$signal_host
    [[ "$component" != turn ]] || hostname=$turn_host
    certbot certonly --standalone --preferred-challenges http-01 --http-01-address "$public_ip" \
        --non-interactive --agree-tos \
        --keep-until-expiring --no-directory-hooks --config-dir "$config/acme" \
        --work-dir /var/lib/uu-acme --logs-dir /var/log/uu-acme \
        "${acme_account[@]}" --cert-name "uu-remote-$component" -d "$hostname"
    RENEWED_LINEAGE="$config/acme/live/uu-remote-$component" "$target/publish-certificate.sh"
done

systemd-analyze verify /etc/systemd/system/uu-{signal,coturn,remote-cert-check,remote-renew}.service \
    /etc/systemd/system/uu-remote-{cert-check,renew}.timer
systemctl daemon-reload

stop_on_failure() {
    if [[ "$?" != 0 ]]; then
        systemctl disable --now uu-signal.service uu-coturn.service \
            uu-remote-cert-check.timer uu-remote-renew.timer || true
    fi
}
trap stop_on_failure EXIT
systemctl start uu-signal.service uu-coturn.service

for attempt in 1 2 3 4 5; do
    if curl -fsS --noproxy '*' --max-time 4 --resolve "$signal_host:9443:127.0.0.1" \
        "https://$signal_host:9443/healthz" >/dev/null; then
        break
    fi
    if [[ "$attempt" == 5 ]]; then
        fail 'Signaling health check failed. Inspect journalctl -u uu-signal and the previous binary.'
    fi
    sleep 1
done

timeout 8 openssl s_client -connect "$public_ip:5349" -servername "$turn_host" \
    -verify_return_error -verify_hostname "$turn_host" </dev/null >/dev/null
systemctl enable --now uu-remote-renew.timer uu-remote-cert-check.timer
systemctl enable uu-signal.service uu-coturn.service
trap - EXIT
printf 'Local signaling and TURN/TLS health checks passed. Verify the public paths from an independent network.\n'
