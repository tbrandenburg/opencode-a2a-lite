// Provider-free parity smoke: same native configuration, environment and workspace for run and ACP.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanup, prepare } from "./acp-smoke-config.js";
import { scriptedModel } from "../tests/fixtures/scripted-model.js";
import { launch, signal, until } from "./package-smoke-support.js";

assert.equal(process.platform, "linux");
const fixture = await prepare({ providerFree: true });
const role = "Native global inherit fixture. Follow the scripted tool calls.";
const prompt = "Run the fixture tools.";
const secret = "synthetic-inherit-sentinel";
const global = join(fixture.env.XDG_CONFIG_HOME!, "opencode");
const edit = join(fixture.cwd, "edit.txt");
const shell = join(fixture.cwd, "shell.txt");
const mcp = join(fixture.cwd, "MCP");
mkdirSync(global, { recursive: true });

async function standaloneRoles() {
  const requests: unknown[] = [];
  const model = scriptedModel(
    [
      { name: "fx_ping", args: {} },
      { name: "shell", args: { command: "touch shell.txt" } },
    ],
    (body) => requests.push(body),
  );
  const env = {
    ...fixture.env,
    INHERIT_SENTINEL: secret,
    OPENCODE_CONFIG_CONTENT: '{"agents": {"inline-fixture":{"mode":"subagent"}}}',
  };
  const roles = [
    "Synthetic orchestrator {env:INHERIT_SENTINEL}",
    "Synthetic developer {file:missing-fixture}",
  ];
  const tasks = ["Orchestrator task.", "Developer task.", "Ordinary native task."];
  const permissions = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "deny" },
  ];
  const config = JSON.stringify({
    model: "mock/m",
    default_agent: "inherit-fixture",
    providers: {
      mock: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: model.url + "/v1", apiKey: "synthetic" },
        models: { m: {} },
      },
    },
    permissions,
    agents: { "inherit-fixture": { mode: "primary", system: role, permissions } },
    mcp: {
      fx: {
        type: "local",
        command: [process.execPath, resolve("tests/fixtures/mcp-fixture.ts"), mcp],
      },
    },
    snapshots: false,
    warming: false,
  });
  const gateways: ReturnType<typeof launch>[] = [];
  const urls: string[] = [];
  try {
    writeFileSync(join(global, "opencode.json"), config);
    writeFileSync(join(fixture.cwd, "opencode.json"), "{}");
    rmSync(shell, { force: true });
    rmSync(mcp + ".ping", { force: true });
    for (const [index, system] of roles.entries()) {
      const file = join(fixture.root, "role-" + index + ".md");
      writeFileSync(file, system);
      const gateway = launch(
        [
          process.execPath,
          resolve("src/cli.ts"),
          "--access",
          "inherit",
          "--system-prompt-file",
          file,
          "--port",
          "0",
        ],
        fixture.cwd,
        env,
      );
      gateways.push(gateway);
      const ready = await until(() => {
        const lines = gateway.output.stdout.split("\n");
        const line = lines.find((line) => line.startsWith('{"ready":true'));
        return line ? (JSON.parse(line) as { ready: boolean; url: string }) : undefined;
      }, "standalone inherit readiness");
      assert.equal(ready.ready, true);
      urls.push(ready.url);
      const card = await fetch(new URL(".well-known/agent-card.json", ready.url), {
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(card.status, 200);
      const body = await card.text();
      assert(![...roles, secret].some((value) => body.includes(value)), "role leaked in card");
    }
    assert.equal(new Set(urls).size, 2);
    assert.equal(requests.length, 0, "readiness made an inference request");
    await Promise.all(
      urls.map(async (url, index) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "A2A-Version": "1.0" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: crypto.randomUUID(),
            method: "SendMessage",
            params: {
              message: {
                messageId: crypto.randomUUID(),
                role: "ROLE_USER",
                parts: [{ text: tasks[index] }],
              },
              configuration: { returnImmediately: false },
            },
          }),
          signal: AbortSignal.timeout(35_000),
        });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.result?.task?.status?.state, "TASK_STATE_COMPLETED");
      }),
    );
    assert.equal(readFileSync(mcp + ".ping", "utf8"), "called");
    assert(!existsSync(shell), "native shell denial was lost");
  } finally {
    for (const gateway of gateways) signal(gateway.child, "SIGTERM");
    try {
      for (const gateway of gateways) {
        assert.equal(await gateway.exited, 0, "standalone inherit shutdown failed");
        assert(
          ![...roles, secret].some((value) =>
            (gateway.output.stdout + gateway.output.stderr).includes(value),
          ),
          "role or credential leaked in gateway output",
        );
      }
      // A regular native invocation with the same original environment must still
      // use the configured default agent, not either standalone role.
      const native = Bun.spawn(
        [fixture.executable, "--standalone", "run", "--format", "json", tasks[2]!],
        {
          cwd: fixture.cwd,
          env,
          stdout: "ignore",
          stderr: "ignore",
          timeout: 90_000,
          killSignal: "SIGKILL",
        },
      );
      await native.exited;
      const calls = requests as { messages?: { role: string; content: unknown }[] }[];
      for (const [index, task] of tasks.entries()) {
        const matching = calls.filter((body) => {
          const user = body.messages?.filter((message) => message.role === "user").at(-1);
          return (
            user?.content === task ||
            JSON.stringify(user?.content) === JSON.stringify([{ type: "text", text: task }])
          );
        });
        assert(matching.length >= 3, "missing unchanged task/tool calls");
        const expected = [...roles, role][index]!;
        for (const call of matching) {
          const systemMessages = call.messages?.filter((message) => message.role === "system");
          const systems = JSON.stringify(systemMessages);
          assert(systems.includes(expected), "wrong native system prompt");
          const otherRoles = [...roles, role].filter((value) => value !== expected);
          assert(
            otherRoles.every((value) => !systems.includes(value)),
            "standalone roles crossed process boundary",
          );
          assert(!systems.includes(secret), "prompt reference expanded unexpectedly");
        }
      }
      assert(!existsSync(shell), "native shell denial was lost");
      assert.equal(readFileSync(join(global, "opencode.json"), "utf8"), config);
      assert.equal(readFileSync(join(fixture.cwd, "opencode.json"), "utf8"), "{}");
    } finally {
      model.stop();
    }
  }
  console.log(
    JSON.stringify({ inheritStandaloneRoles: true, unchangedUser: true, nativePermissions: true }),
  );
}

try {
  for (const effect of ["allow", "deny", "ask"] as const) {
    for (const transport of ["run", "a2a"] as const) {
      writeFileSync(edit, "before\n");
      rmSync(shell, { force: true });
      rmSync(mcp + ".ping", { force: true });
      const requests: unknown[] = [];
      const model = scriptedModel(
        [
          { name: "edit", args: { path: "edit.txt", oldString: "before", newString: "after" } },
          { name: "fx_ping", args: {} },
          { name: "shell", args: { command: 'printf "%s" "$INHERIT_SENTINEL" > shell.txt' } },
        ],
        (body) => requests.push(body),
      );
      const env = { ...fixture.env, INHERIT_SENTINEL: secret };
      const allow = { action: "*", resource: "*", effect: "allow" };
      const permissions = [allow, { action: "shell", resource: "*", effect }];
      const config = {
        model: "mock/m",
        default_agent: "inherit-fixture",
        providers: {
          mock: {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: model.url + "/v1", apiKey: "synthetic" },
            models: { m: {} },
          },
        },
        permissions,
        agents: { "inherit-fixture": { mode: "primary", system: role, permissions } },
        mcp: {
          fx: {
            type: "local",
            command: [process.execPath, resolve("tests/fixtures/mcp-fixture.ts"), mcp],
          },
        },
        snapshots: false,
        warming: false,
      };
      writeFileSync(join(global, "opencode.json"), JSON.stringify(config));
      writeFileSync(join(fixture.cwd, "opencode.json"), "{}");
      try {
        if (transport === "run") {
          const child = Bun.spawn(
            [fixture.executable, "--standalone", "run", "--format", "json", prompt],
            {
              cwd: fixture.cwd,
              env,
              stdout: "pipe",
              stderr: "ignore",
              timeout: 90_000,
              killSignal: "SIGKILL",
            },
          );
          const output = await new Response(child.stdout).text();
          const code = await child.exited;
          const tools = output.split("\n").flatMap((line) => {
            try {
              const part = JSON.parse(line).part;
              return part?.type === "tool" ? [part] : [];
            } catch {
              return [];
            }
          });
          const outcome = tools.find((part) => part.tool === "shell");
          assert.equal(outcome?.state.status, effect === "allow" ? "completed" : "error");
          if (effect === "allow") assert.equal(code, 0);
        } else {
          const gateway = launch(
            [process.execPath, resolve("src/cli.ts"), "--access", "inherit", "--port", "0"],
            fixture.cwd,
            env,
          );
          try {
            const ready = await until(() => {
              const line = gateway.output.stdout.split("\n").find((line) => line.endsWith("}"));
              return line ? (JSON.parse(line) as { ready: boolean; url: string }) : undefined;
            }, "inherit readiness");
            assert.equal(ready.ready, true);
            assert.match(ready.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*\/$/);
            const response = await fetch(ready.url, {
              method: "POST",
              headers: { "content-type": "application/json", "A2A-Version": "1.0" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: crypto.randomUUID(),
                method: "SendMessage",
                params: {
                  message: {
                    messageId: crypto.randomUUID(),
                    role: "ROLE_USER",
                    parts: [{ text: prompt }],
                  },
                  configuration: { returnImmediately: false },
                },
              }),
              signal: AbortSignal.timeout(35_000),
            });
            assert.equal(response.status, 200);
            const body = await response.json();
            const task = body.result?.task;
            if (effect === "ask" && task?.status?.state === "TASK_STATE_CANCELED")
              assert.equal(task.metadata?.["opencode.permissionDenied"], "true");
            else assert.equal(task?.status?.state, "TASK_STATE_COMPLETED");
          } finally {
            signal(gateway.child, "SIGTERM");
            assert.equal(await gateway.exited, 0, "inherit shutdown failed");
            assert.match(gateway.output.stderr, /inherited OpenCode environment/);
            assert.doesNotMatch(gateway.output.stderr, /private runtime launch lock/);
            assert(!gateway.output.stderr.includes(secret), "environment value leaked");
          }
        }
        // Title/summary generation can also use the fixture; inspect only task model calls.
        const taskCalls = (
          requests as { messages?: { role: string; content: unknown }[] }[]
        ).filter((body) => {
          const user = body.messages?.filter((message) => message.role === "user").at(-1);
          return (
            user?.content === prompt ||
            JSON.stringify(user?.content) === JSON.stringify([{ type: "text", text: prompt }])
          );
        });
        assert(taskCalls.length >= 3, "scripted shell call was not attempted");
        assert(
          taskCalls.every((body) =>
            JSON.stringify(body.messages?.filter((message) => message.role === "system")).includes(
              role,
            ),
          ),
          "native global agent configuration not loaded: " + transport + "/" + effect,
        );
        assert.equal(readFileSync(edit, "utf8"), "after\n");
        assert.equal(readFileSync(mcp + ".ping", "utf8"), "called");
        assert.equal(existsSync(shell), effect === "allow");
        if (effect === "allow") assert.equal(readFileSync(shell, "utf8"), secret);
        assert.equal(readFileSync(join(global, "opencode.json"), "utf8"), JSON.stringify(config));
        console.log(JSON.stringify({ transport, effect, edit: true, mcp: true, shell: effect }));
      } finally {
        model.stop();
      }
    }
  }
  await standaloneRoles();
  console.log(JSON.stringify({ inheritParity: true }));
} finally {
  await cleanup(fixture.root);
}
