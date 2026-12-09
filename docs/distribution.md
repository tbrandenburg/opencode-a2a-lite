# Distribution and release

`@tbrandenburg/opencode-a2a-lite` ships JavaScript with a Bun shebang, not a
compiled Bun executable. Consumers need Bun 1.4.4 and OpenCode separately;
2.5.0 is recommended, with stable 2.2.7 as the minimum. `npx` also needs Node 22+. See the [README](../README.md) for
the Linux and experimental macOS runtime contract. Old published versions without
the `darwin` manifest entry remain Linux-only. Upgrading the package does not
replace standalone Bun or OpenCode's embedded runtime; see
[runtime security evidence](bun-runtime-security.md).

The `prepack` hook deletes stale generated `dist/src`, rebuilds the executable and
sets its executable bit. The package allowlist includes the runtime files, README,
license and manifest, but not tests, scripts or development dependencies.

## Verify and release

```sh
make install
make check
make package-smoke
make release BUMP=patch # or BUMP=minor, BUMP=major, VERSION=x.y.z
```

`make package-smoke` packs and installs a local tarball into an isolated external
consumer, verifies its allowlist and CLI, and exercises controlled ACP startup,
errors, Agent Card, signal handling and owned-process cleanup. It needs npm
dependency access but no provider credentials. It does not validate a published
package or a real model. Live checks require separate authorization; see
[acceptance](acceptance.md).

`make release` requires a clean default branch matching origin, checks that the
tag is absent, reruns `make check`, creates the version commit and annotated tag,
and pushes both atomically. The [publish workflow](../.github/workflows/publish.yml)
requires Linux and macOS validation and a provider-free smoke test of the
Linux amd64 container before npm Trusted Publishing, GHCR publication and
GitHub Release creation. Verify scope ownership, intended version and trusted publisher
configuration before running it; monitor the workflow and check the published
version and integrity. The stable-channel guard queries the exact npm latest tag\nusing structured JSON, logs the validated candidate and current version, and\nrejects older or unconfirmed versions. PR release validation exercises this\nread-only registry lookup; it never uploads a package. npm may report that a newly published version is still
being processed before it becomes visible.

If the atomic push fails, inspect the local commit/tag and remote state; do not
discard them blindly. If publication fails, retain the tag and inspect the
registry before retrying the workflow against that tag. If npm publication succeeded but GHCR publication or GitHub Release creation
failed, rerun the workflow against the existing tag rather than creating a new
version. The workflow skips an existing registry version only
if its integrity matches the packed artifact; mismatched integrity fails.

## Container publication

A stable Git tag `vX.Y.Z` must match the package manifest and belong to the
default branch history. The same publish workflow builds the repository-root
Dockerfile with the manifest's recommended OpenCode version and tests the actual
image without provider credentials. It verifies the gateway, OpenCode and Bun
versions, nonroot execution, loopback Agent Card discovery and clean shutdown;
this is not a live inference acceptance. PRs run the Docker smoke without
registry writes. Workflow dispatch defaults to dry-run.

After npm publication succeeds, the exact tested image is pushed to
`ghcr.io/tbrandenburg/opencode-a2a-lite:X.Y.Z` (Linux amd64).
An existing version tag is not overwritten; a retry checks its release
revision/version and smokes the existing image. `latest` points to the same
digest only when npm's latest stable version matches. Older release retries
do not roll it back. The workflow summary records the digest. Publication is
not atomic across npm and GHCR: retain the tag and rerun if one succeeds but
the other fails. Concurrent stable release runs are serialized; check for
superseded pending runs if pushing multiple tags. The first release using this
workflow creates the stable container tags; preview tags remain separate.

```sh
docker pull ghcr.io/tbrandenburg/opencode-a2a-lite:latest
# Or pin the exact gateway release or published manifest digest.
```

The gateway is unauthenticated, loopback-only, and not an OS sandbox.
Use Linux host networking only on a trusted host; supply a reviewed workspace
and model configuration at runtime. See the [Docker exercise](../examples/a2a-contexts/README.md)
for configuration and persistent-state examples. GitHub Packages controls
registry visibility and access.

Never put npm tokens, OTPs, provider keys, raw prompts or diagnostics in commands,
logs, issues or release notes. Manual first-publication and historical acceptance
details remain in the [previous release guide](https://github.com/tbrandenburg/opencode-a2a-lite/blob/519075932bb8398b76407127bac593af2e29687b/docs/distribution.md).
