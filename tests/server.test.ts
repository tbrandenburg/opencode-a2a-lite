import { afterEach, expect, spyOn, test as bunTest } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { createGateway, type ServerOptions } from "../src/server.js";
import { parseOptions } from "../src/cli-options.js";
import { browserOrigins } from "../src/browser-access.js";
import { openContextStore } from "../src/context-store.js";
import { randomUUID } from "node:crypto";
import { until } from "./fixtures/sdk-cancellation.js";
import { fixtureStartupMs, fixtureTestMs } from "./fixtures/acp-test-timeouts.js";

const gateways: ReturnType<typeof createGateway>[] = [];
const fixture = fileURLToPath(new URL("./fixtures/acp-peer.ts", import.meta.url));
const test = (name: string, run: () => Promise<void>) => bunTest(name, run, fixtureTestMs);
function gateway(
  mode = "normal",
  overrides: Partial<ServerOptions> = {},
  retryInheritedRole = false,
) {
  const instance = createGateway(
    {
      workspace: process.cwd(),
      port: 0,
      ...overrides,
      acp: {
        executable: process.execPath,
        args: [fixture, mode],
        versionArgs: [fixture, mode, "--version"],
        env: { PATH: process.env.PATH },
        startupTimeoutMs: fixtureStartupMs,
        promptTimeoutMs: 2_000,
        closeTimeoutMs: 600,
        ...overrides.acp,
      },
    },
    retryInheritedRole,
  );
  gateways.push(instance);
  return instance;
}
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((instance) => instance.close()));
});

async function freePort() {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

test("H01 discovery snapshots configured identity after ACP initializes; closes terminally", async () => {
  let initialized = false;
  const tags = [" planning ", "text", "planning", "review"];
  const identity = { name: " planner ", description: " Plans work ", tags };
  const instance = gateway("normal", {
    identity,
    createExecutor(bridge) {
      initialized = true;
      return {
        async execute() {
          await bridge.newSession();
          throw new Error("Not implemented");
        },
        async cancelTask() {
          throw new Error("Not implemented");
        },
      };
    },
  });
  identity.name = "changed-before-start";
  tags.push("changed-before-start");
  const [ready, again] = await Promise.all([instance.start(), instance.start()]);
  expect(again.url).toBe(ready.url);
  expect(initialized).toBe(true);
  const response = await fetch(new URL(".well-known/agent-card.json", ready.url));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    name: "planner",
    description: "Plans work",
    version: manifest.version,
    supportedInterfaces: [
      { url: ready.url, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: ready.url, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" },
    ],
    capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false },
    skills: [
      {
        id: "text-prompt",
        tags: ["text", "planning", "review"],
        inputModes: ["text/plain"],
        outputModes: ["text/plain"],
      },
    ],
  });
  await instance.close();
  await instance.close();
  await expect(fetch(ready.url)).rejects.toThrow();
  await expect(instance.start()).rejects.toThrow("closed");
});

async function rpc(url: string, method: string, params: object) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "A2A-Version": "1.0" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
  });
  return response.json();
}

const REST_HEADERS = { "Content-Type": "application/a2a+json", "A2A-Version": "1.0" };

function rest(url: string, route: string, body?: object, origin?: string) {
  return fetch(new URL(`./${route}`, url), {
    method: body === undefined ? "GET" : "POST",
    headers: { ...REST_HEADERS, ...(origin === undefined ? {} : { Origin: origin }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function message(text: string, contextId?: string) {
  return {
    messageId: randomUUID(),
    role: "ROLE_USER",
    ...(contextId ? { contextId } : {}),
    parts: [{ text }],
  };
}

test("HTTP+JSON uses the same task store, context validation and cancellation as JSON-RPC", async () => {
  const { url } = await gateway().start();
  const first = await rest(url, "message:send", { message: message("whoami") });
  expect(first.status).toBe(200);
  expect(first.headers.get("content-type")).toContain("application/a2a+json");
  const { task } = await first.json();
  expect(task.status.state).toBe("TASK_STATE_COMPLETED");
  const fromRpc = await rpc(url, "GetTask", { id: task.id });
  expect(fromRpc.result.contextId).toBe(task.contextId);
  expect(fromRpc.result.artifacts).toEqual(task.artifacts);

  const stream = await rest(url, "message:stream", {
    message: message("cancel", task.contextId),
  });
  expect(stream.status).toBe(200);
  expect(stream.headers.get("content-type")).toContain("text/event-stream");
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let wire = "";
  let taskId = "";
  try {
    // Read until the fixture's prompt is active, then cancel from the other binding.
    while (
      !wire
        .split("\n\n")
        .slice(0, -1)
        .some((frame) => frame.includes("ready"))
    ) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Stream ended before active prompt");
      wire += decoder.decode(chunk.value, { stream: true });
    }
    const frames = wire
      .split("\n\n")
      .slice(0, -1)
      .flatMap((frame) => frame.split("\n"))
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)));
    const initial = frames.find((event) => event.task)?.task;
    expect(initial.contextId).toBe(task.contextId);
    taskId = initial.id;
    expect(taskId).not.toBe(task.id);
    const canceled = await rpc(url, "CancelTask", { id: taskId });
    expect(canceled.result.status.state).toBe("TASK_STATE_CANCELED");
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      wire += decoder.decode(chunk.value, { stream: true });
    }
    expect(wire).toContain("TASK_STATE_CANCELED");
    const fetched = await rest(url, `tasks/${encodeURIComponent(taskId)}`);
    expect(fetched.status).toBe(200);
    const stored = await fetched.json();
    expect(stored.status.state).toBe("TASK_STATE_CANCELED");
    expect(stored.contextId).toBe(task.contextId);
    const reply = stored.artifacts
      .flatMap((artifact: { parts: { text?: string }[] }) => artifact.parts)
      .map((part: { text?: string }) => part.text ?? "")
      .join("");
    // The ACP fixture emits a final update on cancel receipt before its prompt settles.
    expect(reply).toBe("readylate-before-stoplate-cancelled");
  } finally {
    await reader.cancel();
  }

  const next = await rpc(url, "SendMessage", { message: message("whoami", task.contextId) });
  expect(next.result.task.status.state).toBe("TASK_STATE_COMPLETED");
  const fetched = await rest(url, `tasks/${encodeURIComponent(next.result.task.id)}`);
  expect((await fetched.json()).contextId).toBe(task.contextId);
  const missing = await rest(url, "message:send", { message: message("whoami", randomUUID()) });
  expect((await missing.json()).task.status.state).toBe("TASK_STATE_FAILED");
});

test("browser allowlist accepts only distinct canonical HTTP loopback origins", async () => {
  const values = ["http://localhost:3000", "http://127.0.0.1:8080", "http://[::1]:3000"];
  expect(browserOrigins(values)).toEqual(values);
  expect(
    parseOptions(["--cors-origin", values[0]!, "--cors-origin", values[1]!], {}),
  ).toMatchObject({
    action: "run",
    server: { corsOrigins: values.slice(0, 2) },
  });
  for (const bad of [
    "*",
    "null",
    "https://localhost:3000",
    "http://localhost:3000/",
    "http://user@localhost:3000",
    "http://localhost:3000?q=x",
    "http://127.1:3000",
    "http://example.com:3000",
    "http://localhost.example.com:3000",
  ]) {
    expect(() => browserOrigins([bad])).toThrow("--cors-origin");
    expect(() => createGateway({ workspace: process.cwd(), corsOrigins: [bad] })).toThrow(
      "--cors-origin",
    );
  }
  expect(() => browserOrigins([values[0]!, values[0]!])).toThrow("--cors-origin");
});

test("HTTP+JSON and JSON-RPC accept only explicitly trusted browser origins", async () => {
  const origin = "http://localhost:3000";
  const { url } = await gateway("normal", { corsOrigins: [origin] }).start();
  const discovery = await fetch(new URL(".well-known/agent-card.json", url), {
    headers: { Origin: origin },
  });
  expect(discovery.headers.get("access-control-allow-origin")).toBe(origin);
  expect(discovery.headers.get("vary")).toContain("Origin");
  expect(discovery.headers.get("access-control-allow-credentials")).toBeNull();
  const preflight = await fetch(new URL("./message:stream", url), {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type,a2a-version",
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
  expect(preflight.headers.get("access-control-allow-headers")).toContain("a2a-version");
  for (const bad of ["https://example.com", "http://localhost:3001", "null"]) {
    const blocked = await rest(url, "message:send", { message: message("whoami") }, bad);
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get("access-control-allow-origin")).toBeNull();
    const rpcBlocked = await fetch(url, {
      method: "POST",
      headers: { ...REST_HEADERS, Origin: bad },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "SendMessage",
        params: { message: message("whoami") },
      }),
    });
    expect(rpcBlocked.status).toBe(403);
  }
  const headerBlocked = await fetch(new URL("./message:send", url), {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "x-unreviewed",
    },
  });
  expect(headerBlocked.status).toBe(403);
  const allowed = await rest(url, "message:send", { message: message("whoami") }, origin);
  expect(allowed.status).toBe(200);
  expect(allowed.headers.get("access-control-allow-origin")).toBe(origin);
  const { task } = await allowed.json();
  // No blocked browser request could allocate an earlier ACP session.
  expect(task.metadata["opencode.sessionId"]).toBe("session-1");
  const off = await gateway().start();
  expect((await rest(off.url, "message:send", { message: message("whoami") }, origin)).status).toBe(
    403,
  );
  expect((await rest(off.url, "message:send", { message: message("whoami") })).status).toBe(200);
});

test("HTTP+JSON tenant routes cannot address the shared single-workspace contexts", async () => {
  const { url } = await gateway().start();
  const first = await rest(url, "message:send", { message: message("whoami") });
  const { task } = await first.json();
  for (const route of ["other/message:send", "message:send?tenant=other"]) {
    const response = await rest(url, route, { message: message("whoami", task.contextId) });
    expect(response.status).toBeGreaterThanOrEqual(400);
  }
  const bodyTenant = await rest(url, "message:send", {
    tenant: "other",
    message: message("whoami", task.contextId),
  });
  expect(bodyTenant.status).toBeGreaterThanOrEqual(400);
  const normal = await rest(url, "message:send", { message: message("whoami", task.contextId) });
  expect((await normal.json()).task.status.state).toBe("TASK_STATE_COMPLETED");
});

test("H02 HTTP rejects mixed text/data input and persists truthful failure", async () => {
  const ready = await gateway().start();
  const body = await rpc(ready.url, "SendMessage", {
    message: {
      messageId: "failure",
      role: "ROLE_USER",
      parts: [{ text: "hello" }, { data: { value: 1 } }],
    },
  });
  expect(body.result.task.status.state).toBe("TASK_STATE_FAILED");
  expect(body.result.task.status.message.parts[0].text).toContain("plain text");
  const stored = await rpc(ready.url, "GetTask", { id: body.result.task.id });
  expect(stored.result.status.state).toBe("TASK_STATE_FAILED");
  expect(JSON.stringify(body)).not.toMatch(/wrong-session|child|private/);
});

test("H02b opt-in activity (tools and thoughts) and session metadata flow over HTTP without tool output", async () => {
  const send = async (activity: boolean) => {
    const instance = gateway("normal", activity ? { executor: { activity: true } } : {});
    const ready = await instance.start();
    const card = await (await fetch(new URL(".well-known/agent-card.json", ready.url))).json();
    const body = await rpc(ready.url, "SendMessage", {
      message: { messageId: `m-${activity}`, role: "ROLE_USER", parts: [{ text: "hello" }] },
    });
    const stored = await rpc(ready.url, "GetTask", { id: body.result.task.id, historyLength: 10 });
    await instance.close();
    return { card, task: stored.result };
  };
  const off = await send(false);
  expect(off.card.capabilities.extensions ?? []).toEqual([]);
  expect(off.task.artifacts.map((artifact: { name: string }) => artifact.name)).toEqual([
    "response",
  ]);
  const on = await send(true);
  expect(on.card.capabilities.extensions[0].uri).toBe("urn:opencode-a2a-lite:activity:v1");
  expect(on.task.status.state).toBe("TASK_STATE_COMPLETED");
  const activity = on.task.artifacts.find(
    (artifact: { name: string }) => artifact.name === "activity",
  );
  expect(activity.parts.map((part: { data?: unknown }) => part.data).filter(Boolean)).toEqual([
    { thought: "private" },
    { toolCallId: "private-tool", title: "private tool" },
    { toolCallId: "private-tool", status: "completed" },
  ]);
  for (const task of [off.task, on.task]) {
    expect(task.metadata["opencode.sessionId"]).toMatch(/^session-/);
    expect(task.metadata["opencode.stopReason"]).toBe("end_turn");
    expect(JSON.stringify(task)).not.toContain("secret-tool-output");
    expect(JSON.stringify(task)).not.toContain("child-thought");
  }
});

test("H02c standard A2A contexts switch across bindings and reattach after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "a2a-context-store-"));
  const start = () =>
    gateway("normal", {
      executor: { resume: true, contextStore: openContextStore(directory) },
    });
  const send = async (url: string, contextId?: string, text = "whoami", http = false) => {
    if (http) {
      const response = await rest(url, "message:send", { message: message(text, contextId) });
      expect(response.status).toBe(200);
      return (await response.json()).task;
    }
    const body = await rpc(url, "SendMessage", {
      message: {
        messageId: randomUUID(),
        role: "ROLE_USER",
        ...(contextId ? { contextId } : {}),
        parts: [{ text }],
      },
    });
    expect(body.error).toBeUndefined();
    return body.result.task;
  };
  const reply = (task: { artifacts: { name: string; parts: { text?: string }[] }[] }) =>
    task.artifacts
      .filter((artifact) => artifact.name === "response")
      .flatMap((artifact) => artifact.parts.map((part) => part.text ?? ""))
      .join("");
  const first = start();
  try {
    const { url } = await first.start();
    const a = await send(url);
    const b = await send(url, undefined, "whoami", true);
    const c = await send(url);
    const contexts = [a, b, c];
    expect(new Set(contexts.map((task) => task.contextId)).size).toBe(3);
    expect(new Set(contexts.map(reply)).size).toBe(3);
    const ids = new Set(contexts.map((task) => task.id));
    const check = async (endpoint: string, previous: (typeof contexts)[number], http: boolean) => {
      const next = await send(endpoint, previous.contextId, "whoami", http);
      expect(next.status.state).toBe("TASK_STATE_COMPLETED");
      expect(next.contextId).toBe(previous.contextId);
      expect(reply(next)).toBe(reply(previous));
      expect(ids.has(next.id)).toBe(false);
      ids.add(next.id);
    };
    for (const [i, previous] of [b, a, c, b].entries()) await check(url, previous, i % 2 === 1);
    await first.close();

    const second = start();
    try {
      const { url: restarted } = await second.start();
      for (const [i, previous] of [c, a, b, a].entries())
        await check(restarted, previous, i % 2 === 0);
      const unknown = await send(restarted, randomUUID());
      expect(unknown.status.state).toBe("TASK_STATE_FAILED");
      const failed = await send(restarted, b.contextId, "limit");
      expect(failed.status.state).toBe("TASK_STATE_FAILED");
      expect(openContextStore(directory).snapshot().has(b.contextId)).toBe(false);
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("H03 ACP startup timeout never opens HTTP or advertises early readiness", async () => {
  const port = await freePort();
  const directory = await mkdtemp(join(tmpdir(), "a2a-http-startup-"));
  const marker = join(directory, "initializing");
  const peer = fileURLToPath(new URL("./fixtures/acp-http-startup.ts", import.meta.url));
  const instance = gateway("startup-hang", {
    port,
    acp: {
      args: [peer, marker],
      versionArgs: [peer, marker, "--version"],
      startupTimeoutMs: 800,
    },
  });
  try {
    let settled = false;
    const pending = instance
      .start()
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await until(() => Bun.file(marker).exists());
    expect(settled).toBe(false);
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    const failure = await pending;
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("ACP startup timed out");
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    await expect(instance.start()).rejects.toThrow("closed");
  } finally {
    await instance.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("H12 incompatible ACP protocol rejects startup without HTTP discovery and retires terminally", async () => {
  const port = await freePort();
  const peer = fileURLToPath(new URL("./fixtures/acp-http-startup.ts", import.meta.url));
  const instance = gateway("protocol-2", {
    port,
    acp: { args: [peer, "--protocol-2"], versionArgs: [peer, "--protocol-2", "--version"] },
  });
  await expect(instance.start()).rejects.toThrow("ACP startup failed");
  await expect(fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`)).rejects.toThrow();
  await expect(instance.start()).rejects.toThrow("closed");
});

test("H04 close during initialization prevents late readiness and closes owned ACP", async () => {
  const port = await freePort();
  const directory = await mkdtemp(join(tmpdir(), "a2a-http-close-startup-"));
  const marker = join(directory, "initializing");
  const peer = fileURLToPath(new URL("./fixtures/acp-http-startup.ts", import.meta.url));
  const instance = gateway("startup-hang", {
    port,
    acp: {
      args: [peer, marker],
      versionArgs: [peer, marker, "--version"],
      startupTimeoutMs: 800,
    },
  });
  try {
    let settled = false;
    const pending = instance
      .start()
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await until(() => Bun.file(marker).exists());
    expect(settled).toBe(false);
    await instance.close();
    expect(await pending).toBeInstanceOf(Error);
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  } finally {
    await instance.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("H11 direct gateway options enforce the trusted workspace and loopback boundary", async () => {
  expect(() => createGateway({ workspace: "relative" })).toThrow("absolute");
  expect(() => createGateway({ workspace: process.cwd(), host: "0.0.0.0" })).toThrow("loopback");
  expect(() => createGateway({ workspace: process.cwd(), port: -1 })).toThrow("port");
  const missing = gateway("normal", { workspace: "/nonexistent/a2a-workspace-test" });
  await expect(missing.start()).rejects.toThrow("existing directory");
  await expect(missing.start()).rejects.toThrow("closed");
});

test("H05 listener conflict fails closed without stopping the existing listener", async () => {
  const existing = createServer();
  await new Promise<void>((resolve) => existing.listen(0, "127.0.0.1", resolve));
  const address = existing.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  try {
    const instance = gateway("normal", { port: address.port });
    await expect(instance.start()).rejects.toBeInstanceOf(Error);
    expect(existing.listening).toBe(true);
    await expect(instance.start()).rejects.toThrow("closed");
  } finally {
    await new Promise<void>((resolve, reject) =>
      existing.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("H06 shutdown bounds a client that leaves its HTTP request incomplete", async () => {
  const instance = gateway();
  const ready = await instance.start();
  const client = connect(Number(new URL(ready.url).port), "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    client.once("connect", resolve);
    client.once("error", reject);
  });
  client.write("GET / HTTP/1.1\r\nHost: localhost\r\n");
  const disconnected = new Promise<void>((resolve, reject) => {
    client.once("close", () => resolve());
    client.once("error", reject);
  });
  const sentinel = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("sentinel"),
  });
  try {
    const started = performance.now();
    await instance.close();
    await disconnected;
    expect(performance.now() - started).toBeLessThan(2_500);
    expect(client.destroyed).toBe(true);
    await expect(fetch(ready.url)).rejects.toThrow();
    const replacement = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        replacement.once("error", reject);
        replacement.listen(Number(new URL(ready.url).port), "127.0.0.1", resolve);
      });
      expect(replacement.listening).toBe(true);
      const response = await fetch(sentinel.url);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("sentinel");
    } finally {
      await new Promise<void>((resolve, reject) =>
        replacement.close((error) => (error ? reject(error) : resolve())),
      );
    }
  } finally {
    client.destroy();
    await sentinel.stop(true);
  }
});

test("H07 Bun shutdown rejects work with 503 throughout the HTTP drain before closing its listener", async () => {
  let executions = 0;
  const instance = gateway("normal", {
    createExecutor() {
      return {
        async execute() {
          executions++;
          throw new Error("Shutdown admitted work");
        },
        async cancelTask() {
          throw new Error("Unexpected cancellation");
        },
      };
    },
  });
  const ready = await instance.start();
  const started = performance.now();
  const closing = instance.close();
  expect(instance.close()).toBe(closing);
  const response = await fetch(ready.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "A2A-Version": "1.0" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "SendMessage",
      params: {
        message: { messageId: "drain", role: "ROLE_USER", parts: [{ text: "hello" }] },
      },
    }),
  });
  expect(response.status).toBe(503);
  expect(await response.text()).toBe("");
  expect(executions).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const card = await fetch(new URL(".well-known/agent-card.json", ready.url));
  expect(card.status).toBe(503);
  expect(await card.text()).toBe("");
  await closing;
  expect(performance.now() - started).toBeGreaterThanOrEqual(1_000);
  expect(executions).toBe(0);
  await expect(fetch(ready.url)).rejects.toThrow();
});

test("inherited role startup retries only missing choices, before HTTP admission", async () => {
  for (const [mode, attempts] of [
    ["role-missing-once", 2],
    ["role-missing-always", 3],
    ["role-fallback", 1],
  ] as const) {
    const directory = await mkdtemp(join(tmpdir(), "a2a-role-retry-"));
    const marker = join(directory, "launches");
    const port = await freePort();
    const card = `http://127.0.0.1:${port}/.well-known/agent-card.json`;
    const instance = gateway(
      mode,
      {
        port,
        acp: { agent: "architect", env: { PATH: process.env.PATH, ACP_TEST_LAUNCHES: marker } },
      },
      true,
    );
    try {
      const pending = instance.start();
      void pending.catch(() => undefined);
      if (mode === "role-missing-once") {
        await until(() => Bun.file(marker).exists(), fixtureStartupMs);
        await expect(fetch(card)).rejects.toThrow();
        const ready = await pending;
        const body = await rpc(ready.url, "SendMessage", {
          message: { messageId: "role", role: "ROLE_USER", parts: [{ text: "hello" }] },
        });
        expect(body.result.task.status.state).toBe("TASK_STATE_COMPLETED");
      } else {
        const message =
          mode === "role-missing-always" ? "Inherited native role missing" : "Native role rejected";
        await expect(pending).rejects.toThrow(message);
        await expect(fetch(card)).rejects.toThrow();
      }
      const launches = (await Bun.file(marker).text()).trim().split("\n");
      expect(launches).toHaveLength(attempts);
      expect(new Set(launches).size).toBe(attempts);
      for (const pid of launches.slice(0, -1)) {
        expect(() => process.kill(Number(pid), 0)).toThrow("No such process");
      }
    } finally {
      await instance.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

for (const mode of ["normal", "role-ok"]) {
  test(`permanent idle ACP exit retires HTTP discovery (${mode})`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "a2a-idle-exit-"));
    const marker = join(directory, "launches");
    const instance = gateway(mode, {
      acp: {
        ...(mode === "role-ok" ? { agent: "architect" } : {}),
        env: { PATH: process.env.PATH, ACP_TEST_LAUNCHES: marker },
      },
    });
    try {
      const ready = await instance.start();
      const card = new URL(".well-known/agent-card.json", ready.url);
      expect((await fetch(card)).status).toBe(200);
      const pid = Number((await Bun.file(marker).text()).trim());
      expect(pid).toBeGreaterThan(1);
      process.kill(pid, "SIGKILL");
      await instance.failed;
      const response = await fetch(card).catch(() => undefined);
      expect(response === undefined || response.status === 503).toBe(true);
      await instance.close();
      await expect(fetch(card)).rejects.toThrow();
      await expect(instance.start()).rejects.toThrow("closed");
    } finally {
      await instance.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test(`mid-task ACP exit preserves failure and partial response (${mode})`, async () => {
    const instance = gateway(mode, mode === "role-ok" ? { acp: { agent: "architect" } } : {});
    const ready = await instance.start();
    const body = await rpc(ready.url, "SendMessage", {
      message: { messageId: "exit", role: "ROLE_USER", parts: [{ text: "exit-after-chunk" }] },
    });
    expect(body.result.task.status.state).toBe("TASK_STATE_FAILED");
    expect(JSON.stringify(body)).toContain("partial-before-exit");
    await instance.failed;
    await instance.close();
    await expect(fetch(new URL(".well-known/agent-card.json", ready.url))).rejects.toThrow();
  });
}

test("prompt RPC failure logs only safe metadata and preserves the public error", async () => {
  const instance = gateway();
  const ready = await instance.start();
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const body = await rpc(ready.url, "SendMessage", {
      message: { messageId: "rpc-error", role: "ROLE_USER", parts: [{ text: "rpc-error" }] },
    });
    expect(body.result.task.status.state).toBe("TASK_STATE_FAILED");
    expect(body.result.task.status.message.parts[0].text).toBe("ACP prompt failed");
    await instance.failed;
    await instance.close();
    const diagnostics = JSON.stringify(log.mock.calls);
    expect(diagnostics).toContain("Gateway retiring: ACP prompt failed: rpc_error (code -32602)");
    expect(diagnostics).not.toContain("secret-peer-payload");
    expect(JSON.stringify(body)).not.toContain("secret-peer-payload");
    await expect(fetch(new URL(".well-known/agent-card.json", ready.url))).rejects.toThrow();
  } finally {
    log.mockRestore();
  }
});

const linux = process.platform === "linux" ? bunTest : bunTest.skip;
linux(
  "foreground inherited launch retries the same injected role and exits nonzero on ACP death",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "a2a-inherited-failure-"));
    const marker = join(directory, "launches");
    const roleIds = join(directory, "roles");
    const prompt = join(directory, "prompt.md");
    const port = await freePort();
    const card = `http://127.0.0.1:${port}/.well-known/agent-card.json`;
    await Bun.write(prompt, "Synthetic standalone test role");
    const launch = fileURLToPath(new URL("./fixtures/launch-gateway-peer.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, launch, "role-missing-once", String(port), prompt], {
      env: {
        PATH: process.env.PATH,
        ACP_TEST_LAUNCHES: marker,
        ACP_TEST_ROLE_IDS: roleIds,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = new Response(child.stdout).text();
    const diagnostics = new Response(child.stderr).text();
    try {
      await until(async () => (await fetch(card).catch(() => undefined))?.status === 200, 12_000);
      const launches = (await Bun.file(marker).text()).trim().split("\n");
      expect(launches).toHaveLength(2);
      const ids = (await Bun.file(roleIds).text()).trim().split("\n");
      expect(ids).toHaveLength(2);
      expect(ids[0]).toMatch(/^a2a-standalone-[a-f0-9]{32}$/);
      expect(ids[0]).toBe(ids[1]!);
      expect(() => process.kill(Number(launches[0]), 0)).toThrow("No such process");
      process.kill(Number(launches[1]), "SIGKILL");
      await until(() => child.exitCode !== null, 5_000);
      expect(await child.exited).toBe(1);
      expect(await output).toContain('"ready":true');
      const log = await diagnostics;
      expect(log).toContain("retrying fresh initialization");
      expect(log).toContain("Gateway retiring");
      expect(log).toContain("interrupted work may have side effects");
      await expect(fetch(card)).rejects.toThrow();
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
      await child.exited;
      await rm(directory, { recursive: true, force: true });
    }
  },
  20_000,
);
