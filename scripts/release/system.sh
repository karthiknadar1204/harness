set -euo pipefail
umask 077
work=$(mktemp -d)
out="$PWD/dist/system"
mkdir -p "$out"
rm -f "$out"/{report.json,context.json,SHA256SUMS,SHA256SUMS.sig,test.pem}
export HARNESS_E2E_CLI="$work/bin/harness"
export NEXT_TELEMETRY_DISABLED=1
stage=setup
cleanup() {
  if [[ ! -s "$out/report.json" ]]; then
    printf '{"decision":"blocked","incomplete":"%s","checks":"skipped"}\n' "$stage" > "$out/report.json"
  fi
  rm -rf "$work"
}
trap cleanup EXIT

if [[ -z "${TEST_DATABASE_URL:-}" ]]; then
  bun run db:up
  export TEST_DATABASE_URL=postgresql://harness:harness@127.0.0.1:5433/harness
fi
image=$(bun -e 'import {sandboxImage} from "./packages/workspace/src/sandbox.ts"; console.log(sandboxImage)')
docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image"
stage=installation
case "${1:-}" in
  --candidate) bun scripts/release/checksums.ts dist/release "$(bun -p 'process.platform + "-" + process.arch')" ;;
  "") bun run release:build ;;
  *) echo "Usage: bun run test:system [--candidate]" >&2; exit 1 ;;
esac
version=$(bun -p 'require("./apps/cli/package.json").version')
bash scripts/release/test-install.sh "$version" "$work/bin" "$out"
stage=website
api_port=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
export HARNESS_API_ORIGIN="http://127.0.0.1:$api_port"
printf 'System test API · %s\n' "$HARNESS_API_ORIGIN"
bun run --cwd apps/web build
stage=provider
bash scripts/release/with-model.sh bun evals/release/run.ts
