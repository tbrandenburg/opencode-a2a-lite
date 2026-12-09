# Run from the repository root; the image builds the checked-out gateway, not npm's release.
FROM node:24-bookworm-slim

ARG OPENCODE_VERSION=2.5.0
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git iproute2 procps \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g bun@1.4.4 "@opencode/cli@${OPENCODE_VERSION}" \
    && opencode --version

WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile
COPY src ./src
RUN bun run build \
    && mkdir -p /lab/workspace /lab/state \
    && chmod 700 /lab/state \
    && printf '%s\n' '{"model":{"providerID":"opencode","model":"big-pickle"}}' > /lab/workspace/opencode.json

WORKDIR /lab/workspace
# The gateway remains loopback-only. Linux host networking is used by the documented lab.
ENTRYPOINT ["bun", "/app/dist/src/cli.js", "--workspace", "/lab/workspace", "--port", "41241", "--access", "read", "--enable", "resume", "--state-dir", "/lab/state", "--no-env", "--prompt-timeout", "120s"]
