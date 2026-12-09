# Black-box A2A context continuity lab (Linux Docker)

Exercise the checked-out gateway through standard A2A 1.0 JSON-RPC and HTTP+JSON only.
The external Python 3 client does not call Docker, OpenCode, ACP, read the
container filesystem, or send OpenCode-specific metadata. It uses distinct
synthetic markers in three contexts and checks exact recall, stable context IDs,
new task IDs, cross-binding task retrieval and unknown-context rejection. This is a manual
live-model acceptance, not provider-free CI evidence.

GitHub Actions also runs the lab on explicit workflow dispatch or on same-repository
PRs labeled `live-a2a-contexts`. Superseded runs are canceled; ordinary PR checks do
not require a live model.

After the opt-in live acceptance passes, CI publishes the exact tested Linux
amd64 image to GHCR as `ghcr.io/tbrandenburg/opencode-a2a-lite`.
For a PR, use `pr-125` (replace 125 with the PR number) or the commit-specific
`sha-<tested-commit>` tag. The workflow summary records the registry digest
for reproducible pulls. Registry visibility and access are controlled in
GitHub Packages; authenticate to GHCR if the package is private.

```sh
docker pull ghcr.io/tbrandenburg/opencode-a2a-lite:pr-125
docker tag ghcr.io/tbrandenburg/opencode-a2a-lite:pr-125 opencode-a2a-lite
```

The PR tag is a pre-release build of the reusable gateway image. The image
runs as the unprivileged `node` user, defaults to read-only access and loopback,
and does not enable resume or configure a model by default. No credentials,
receipt or native session state are included. The lab selects its test model
and opts into resume at runtime.

Alternatively, from a clean checkout at the repository root, build the image:

```sh
docker build -t opencode-a2a-lite .
```

OpenCode is pinned to 2.5.0 (override with `--build-arg OPENCODE_VERSION=2.4.1`
or 2.3.2 for comparison). OpenCode 2.5.0 has passed the provider-free persistent-state policy checks;
a preflight failure is still a test failure, not a reason to bypass policy checks. Big Pickle is a remote model;
availability and exact recall are not guaranteed. Use only synthetic inputs.

The gateway binds to loopback only. On a trusted Linux host with free port
41241, create a **fresh** volume and container (do not reuse unrelated state):

```sh
docker volume create a2a-context-lab-state
docker run -d --init --network host --name a2a-context-lab \
  --mount source=a2a-context-lab-state,target=/state \
  --mount type=bind,source="$PWD/examples/a2a-contexts/opencode.json",target=/workspace/opencode.json,readonly \
  opencode-a2a-lite --workspace /workspace --port 41241 --access read \
  --enable resume --state-dir /state --no-env --prompt-timeout 120s
```

Host networking is deliberately used so the outside client can reach the
loopback listener without publishing a public endpoint or executing anything
inside the container. Every local process that can reach the listener can
exercise its authority; this is not authenticated or an OS sandbox. Do not use
on a shared host. Wait for successful Agent Card discovery (startup alone does
not prove inference):

```sh
curl -fsS http://127.0.0.1:41241/.well-known/agent-card.json
```

Use a new private receipt directory. Create three contexts and continue them
in a separate client invocation; then repeat without restarting the container:

```sh
receipt_dir=$(mktemp -d)
python3 examples/a2a-contexts/exercise.py create --binding rpc --receipt "$receipt_dir/contexts.json"
python3 examples/a2a-contexts/exercise.py continue --binding http --receipt "$receipt_dir/contexts.json"
python3 examples/a2a-contexts/exercise.py continue --binding rpc --receipt "$receipt_dir/contexts.json"
```

Every follow-up sends the original `contextId` and a new `messageId`. No old
task IDs, native IDs or metadata are sent in SendMessage. Each process exits
between phases, so there is no client-side conversation runtime to restore.

Optional separate restart acceptance (with the same volume and workspace):

```sh
docker restart -t 60 a2a-context-lab
# Wait for the card to become available again before continuing.
curl -fsS http://127.0.0.1:41241/.well-known/agent-card.json
python3 examples/a2a-contexts/exercise.py continue --binding http --receipt "$receipt_dir/contexts.json"
```

Completed context IDs should remain stable. Old task history is not durable;
interrupted or failed turns are not automatically replayed or made recoverable.
Do not retry uncertain submissions blindly. Cleanup only the resources created
for this lab:

```sh
docker rm -f a2a-context-lab
docker volume rm a2a-context-lab-state
rm -r "$receipt_dir"
```

Expected results are not measured results until the commands actually pass.
The receipt contains synthetic markers and A2A handles; the volume contains
native conversation history and must not be published.
