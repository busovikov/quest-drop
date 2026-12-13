#!/bin/bash
set -euo pipefail
umask 077

lego=$1
support=$2
pc="$support/PCQuest"
trusted="$support/TrustedTLS"
exec 9>"$pc/certificate-job.lock"
/usr/bin/lockf -s -t 60 9
hostname=$(<"$trusted/hostname")
email=$(<"$pc/email")
[[ "$hostname" =~ ^mac-[a-hj-np-z2-9]{6}\.pc-quest\.stream$ ]]
[[ $(/usr/bin/stat -f %z "$pc/certificate-renewal.key") = 32 ]]
options=()
if [[ ${3:-} == initial ]]; then options+=(--accept-tos); fi

if ! HTTPREQ_ENDPOINT=https://pc-quest.stream/api/v1/acme HTTPREQ_USERNAME=pc-quest \
    HTTPREQ_PASSWORD="$(/usr/bin/xxd -p -c 32 "$pc/certificate-renewal.key")" \
    HTTPREQ_PROPAGATION_TIMEOUT=300 "$lego" --log.level error run --path "$pc/acme" \
    --email "$email" --domains "$hostname" --dns httpreq --key-type rsa2048 \
    ${options[@]+"${options[@]}"} </dev/null >/dev/null 2>&1; then
    printf '%s\n' 'Не удалось получить сертификат Let’s Encrypt.' >&2
    exit 1
fi

certificate="$pc/acme/certificates/$hostname"
fingerprint=$(/bin/cat "$certificate.crt" "$certificate.issuer.crt" | /usr/bin/shasum -a 256 | /usr/bin/cut -d' ' -f1)
if [[ -f "$trusted/identity.p12" && -f "$trusted/identity.sha256" ]]; then
    installed=$(/usr/bin/shasum -a 256 "$trusted/identity.p12" | /usr/bin/cut -d' ' -f1)
    if [[ $(<"$trusted/identity.sha256") == "$fingerprint"$'\n'"$installed" ]]; then exit 0; fi
fi

staging=$(/usr/bin/mktemp -d "$trusted/.renew-XXXXXXXX")
cleanup() {
    /bin/rm -f "$staging/leaf.pem" "$staging/identity.p12" "$staging/identity.sha256"
    /bin/rmdir "$staging"
}
trap cleanup EXIT
/usr/bin/openssl x509 -in "$certificate.crt" -out "$staging/leaf.pem" 2>/dev/null
/usr/bin/security verify-cert -q -L -p ssl -n "$hostname" -c "$staging/leaf.pem" -c "$certificate.issuer.crt"
/usr/bin/openssl pkcs12 -export -inkey "$certificate.key" -in "$staging/leaf.pem" \
    -certfile "$certificate.issuer.crt" -out "$staging/identity.p12" -passout "file:$trusted/password" 2>/dev/null
/bin/chmod 600 "$staging/identity.p12"
installed=$(/usr/bin/shasum -a 256 "$staging/identity.p12" | /usr/bin/cut -d' ' -f1)
printf '%s\n%s' "$fingerprint" "$installed" > "$staging/identity.sha256"
/bin/mv -f "$staging/identity.p12" "$trusted/identity.p12"
/bin/mv -f "$staging/identity.sha256" "$trusted/identity.sha256"
