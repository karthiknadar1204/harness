set -euo pipefail
umask 077
work=$(mktemp -d)
keychain="$work/signing.keychain-db"
cleanup() {
  security delete-keychain "$keychain" &>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

password=$(openssl rand -hex 32)
security create-keychain -p "$password" "$keychain"
security unlock-keychain -p "$password" "$keychain"
printf '%s' "$APPLE_CERTIFICATE_BASE64" | base64 -D > "$work/developer.p12"
security import "$work/developer.p12" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign -k "$keychain"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
identity=$(security find-identity -v -p codesigning "$keychain" | awk '/Developer ID Application:/ {print $2}')
[[ $identity =~ ^[A-F0-9]{40}$ ]] || exit 1
codesign --force --timestamp --options runtime --identifier com.karthiknadar1204.harness \
  --keychain "$keychain" --sign "$identity" --entitlements scripts/release/entitlements.plist "$1"
codesign --verify --strict "$1"
ditto -c -k --keepParent "$1" "$work/harness.zip"
printf '%s' "$APPLE_API_KEY_BASE64" | base64 -D > "$work/auth.p8"
xcrun notarytool submit "$work/harness.zip" --key "$work/auth.p8" --key-id "$APPLE_KEY_ID" \
  --issuer "$APPLE_ISSUER_ID" --wait --output-format json > "$work/result.json"
test "$(plutil -extract status raw "$work/result.json")" = Accepted
