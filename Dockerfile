# Build the checked-out gateway from the repository root.
FROM node:24-bookworm-slim

# Default to the repository-wide runtime pin; override for compatibility probes.
ARG OPENCODE_VERSION
WORKDIR /app
COPY package.json ./
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git iproute2 procps \
    && rm -rf /var/lib/apt/lists/* \
    && version="${OPENCODE_VERSION:-$(node -p "require('./package.json').opencodeRuntime.recommended")}" \
    && npm install -g bun@1.4.4 "@opencode/cli@$version" \
    && test "$(opencode --version)" = "opencode v$version"

COPY bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile
COPY src ./src
RUN bun run build \
    && mkdir -p /workspace /state \
    && chown node:node /workspace /state \
    && chmod 700 /state

# No model, provider credentials, policy exceptions or persistent sessions are built in.
# The CLI defaults to read-only access and loopback; opt in to extras at runtime.
USER node
WORKDIR /workspace
ENTRYPOINT ["bun", "/app/dist/src/cli.js"]
CMD ["--workspace", "/workspace"]
