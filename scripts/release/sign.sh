set -euo pipefail
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf '%s\n' "$RELEASE_SIGNING_KEY" > "$work/private.pem"
printf '%s\n' "$RELEASE_PUBLIC_KEY" > "$work/public.pem"
openssl dgst -sha256 -sign "$work/private.pem" -out "$work/signature" "$1/SHA256SUMS"
openssl dgst -sha256 -verify "$work/public.pem" -signature "$work/signature" "$1/SHA256SUMS"
mv "$work/signature" "$1/SHA256SUMS.sig"
