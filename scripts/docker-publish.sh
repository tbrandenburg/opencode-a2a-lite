#!/usr/bin/env bash
# Called only from the stable release workflow, after npm publication succeeds.
set -euo pipefail

local_image=${1:?Usage: bash scripts/docker-publish.sh IMAGE}
image="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"
version=$(node -p "require('./package.json').version")
name=$(node -p "require('./package.json').name")
revision=$(git rev-parse HEAD)
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
test "$(git rev-parse "refs/tags/v$version^{commit}")" = "$revision"

# A release is immutable by convention: never replace an existing version with a new build.
# A retry can reuse a previously uploaded image only for this exact release revision.
export DOCKER_CONFIG
DOCKER_CONFIG=$(mktemp -d)
trap 'docker logout ghcr.io >/dev/null 2>&1 || true; rm -rf "$DOCKER_CONFIG"' EXIT
printf '%s' "${GHCR_TOKEN:?Missing registry token}" |
  docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin

manifest_digest() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest.Digest}}' | tr -d '"'
}
assert_release_image() {
  test "$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1")" = "$revision"
  test "$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$1")" = "$version"
}

ref="$image:$version"
if existing=$(manifest_digest "$ref" 2>&1); then
  [[ $existing =~ ^sha256:[0-9a-f]{64}$ ]]
  docker pull "$image@$existing"
  assert_release_image "$image@$existing"
  # Verify the exact existing registry image rather than silently replacing it on reruns.
  bash scripts/docker-smoke.sh "$image@$existing"
  digest=$existing
  echo "Reusing existing release image at $digest"
else
  # Registry failures other than a missing manifest must not authorize an overwrite.
  if ! grep -Eqi 'manifest unknown|manifest[^[:cntrl:]]*not found|: not found' <<<"$existing"; then
    echo "Could not determine whether the version tag exists; publication stopped." >&2
    exit 1
  fi
  assert_release_image "$local_image"
  docker tag "$local_image" "$ref"
  docker push "$ref"
  digest=$(manifest_digest "$ref")
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]]
fi

# npm's stable channel is the source of truth. Wait briefly for registry propagation.
# Never roll latest back when retrying an older release.
promotion=
for ((attempt=0; attempt<12; attempt++)); do
  if latest=$(npm view "$name" dist-tags.latest --prefer-online 2>/dev/null); then
    if [[ $latest =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
      promotion=$(node -e '
        const [candidate, latest] = process.argv.slice(1).map(v => v.split(".").map(BigInt));
        for (let i = 0; i < 3; i++) {
          if (candidate[i] < latest[i]) { console.log("skip"); process.exit(); }
          if (candidate[i] > latest[i]) { console.log("wait"); process.exit(); }
        }
        console.log("promote");
      ' "$version" "$latest")
      if [[ $promotion != wait ]]; then break; fi
    fi
  fi
  sleep 5
done
case $promotion in
  promote)
    docker buildx imagetools create --prefer-index=false --tag "$image:latest" "$image@$digest"
    test "$(manifest_digest "$image:latest")" = "$digest"
    echo "Promoted $ref to latest."
    ;;
  skip) echo "npm latest is newer; leaving Docker latest unchanged." ;;
  *) echo "npm latest not confirmed; version image is published, retry this tag to complete promotion." >&2; exit 1 ;;
esac
{
  echo "### Stable Linux amd64 container"
  echo
  echo "\`docker pull $ref\`"
  echo
  echo "\`docker pull $image@$digest\`"
  echo
  echo "Latest promotion: $promotion"
} >> "$GITHUB_STEP_SUMMARY"
