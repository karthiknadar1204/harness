set -euo pipefail
umask 077
assets=$(mktemp -d)
trap 'rm -rf "$assets"' EXIT

cp dist/release/SHA256SUMS dist/release/harness-*.tar.gz "$assets/"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$assets/private.pem" 2>/dev/null
openssl pkey -in "$assets/private.pem" -pubout -out "$assets/test.pem"
RELEASE_SIGNING_KEY="$(cat "$assets/private.pem")" RELEASE_PUBLIC_KEY="$(cat "$assets/test.pem")" \
  bash scripts/release/sign.sh "$assets"
python3 -I scripts/release/install.py "$1" --bin-dir "$2" --public-key "$assets/test.pem" --from-dir "$assets"
python3 -I -X utf8 apps/cli/test/install/smoke.py "$2/harness" "$1"
if [[ -n "${3:-}" ]]; then
  cp "$assets"/{SHA256SUMS,SHA256SUMS.sig,test.pem} "$3/"
fi
