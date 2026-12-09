# Build the checked-out gateway from the repository root.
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
    && mkdir -p /workspace /state \
    && chown node:node /workspace /state \
    && chmod 700 /state

# No model, provider credentials, policy exceptions or persistent sessions are built in.
# The CLI defaults to read-only access and loopback; opt in to extras at runtime.
USER node
WORKDIR /workspace
ENTRYPOINT ["bun", "/app/dist/src/cli.js"]
CMD ["--workspace", "/workspace"]
