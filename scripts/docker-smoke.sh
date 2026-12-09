#!/usr/bin/env bash
# Provider-free smoke of an already built Linux image. No model prompts or registry credentials.
set -euo pipefail

image=${1:?Usage: bash scripts/docker-smoke.sh IMAGE}
version=$(node -p "require('./package.json').version")
runtime=$(node -p "require('./package.json').opencodeRuntime.recommended")
test "$(docker run --rm --network none "$image" --version)" = "$version"
test "$(docker run --rm --network none --entrypoint opencode "$image" --version)" = "opencode v$runtime"
test "$(docker run --rm --network none --entrypoint bun "$image" --version)" = "1.4.4"
test "$(docker run --rm --network none --entrypoint id "$image" -u)" != 0

# Host networking is needed because the gateway only listens on loopback.
# Use an ephemeral port and an isolated, credential-free workspace.
container=$(docker run -d --init --network host "$image" \
  --workspace /workspace --port 0 --access read --no-env)
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT
ready=
for ((attempt=0; attempt<90; attempt++)); do
  ready=$(docker logs "$container" 2>/dev/null | jq -Rr 'fromjson? | select(.ready == true) | .url' | tail -n 1)
  if [[ -n $ready ]]; then break; fi
  if [[ $(docker inspect -f '{{.State.Running}}' "$container") != true ]]; then
    echo "Gateway exited before readiness" >&2
    exit 1
  fi
  sleep 4
done
[[ $ready =~ ^http://127\.0\.0\.1:[0-9]+/$ ]]
curl -fsS --max-time 10 "${ready}.well-known/agent-card.json" |
  jq -e --arg url "$ready" '([.supportedInterfaces[] | select(.url == $url and .protocolVersion == "1.0") | .protocolBinding] | sort) == ["HTTP+JSON","JSONRPC"]' >/dev/null
docker stop -t 45 "$container" >/dev/null
test "$(docker inspect -f '{{.State.ExitCode}}' "$container")" = 0
echo "Docker smoke passed: gateway $version, OpenCode $runtime, loopback A2A discovery and clean shutdown."
