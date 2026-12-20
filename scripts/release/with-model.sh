set -euo pipefail
umask 077
work=$(mktemp -d)
cleanup() {
  if [[ -n "${pid:-}" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=macos-arm64; hash=01d5101f60460c7b10796057438ea4059b326e551b631411731ce3b350c64743 ;;
  Linux-aarch64) platform=ubuntu-arm64; hash=c087e4362532404bace5ba63e40cd480f1f7150aecba579678f7e6493b3ca976 ;;
  Linux-x86_64) platform=ubuntu-x64; hash=dbddef0308190b0ef8dd81318ac49794f349a1cefce80503ce3c16d47e24d12e ;;
  *) echo "Set HARNESS_TEST_LOCAL_URL and HARNESS_TEST_LOCAL_MODEL for an existing loopback server." >&2; exit 1 ;;
esac
fetch() {
  curl --http1.1 --fail --silent --show-error --location --proto '=https' --retry 3 --retry-all-errors --max-time 180 -o "$1" "$2"
  printf '%s  %s\n' "$3" "$1" | shasum -a 256 -c -
}
pushd "$work" >/dev/null
fetch llama.tar.gz "https://github.com/ggml-org/llama.cpp/releases/download/b13529/llama-b13529-bin-$platform.tar.gz" "$hash"
export HARNESS_TEST_RUNNER_SHA256="$hash"
export HARNESS_TEST_MODEL_SHA256=2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d
fetch model.gguf "https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/09816acd5d99df7be770d85ea30822623dab342c/SmolLM2-135M-Instruct-Q4_K_M.gguf" "$HARNESS_TEST_MODEL_SHA256"
mkdir runner
tar -xzf llama.tar.gz -C runner --strip-components=1
port=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
LD_LIBRARY_PATH="$work/runner" ./runner/llama-server -m model.gguf --alias smollm2 \
  --host 127.0.0.1 --port "$port" -c 4096 -np 1 -t 4 --seed 42 --temp 0 >server.log 2>&1 &
pid=$!
popd >/dev/null
export HARNESS_TEST_LOCAL_URL="http://127.0.0.1:$port/v1"
export HARNESS_TEST_LOCAL_MODEL=local/smollm2
for ((i=0; i<90; i++)); do
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  if curl --noproxy '*' --max-time 1 -fs "http://127.0.0.1:$port/health" >/dev/null && kill -0 "$pid"; then
    "$@"
    exit 0
  fi
  sleep 1
done
tail -20 "$work/server.log" >&2
exit 69
