import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inheritedRole,
  loadNativeRole,
  MAX_SYSTEM_PROMPT_BYTES,
  rejectRoleCollision,
  STANDALONE_AGENT,
  validateNativeRole,
} from "../src/native-role.js";
import { parseOptions } from "../src/cli-options.js";
import { policyConfig } from "../src/runtime-policy.js";
import { validateAgentPermissions } from "../src/runtime-policy-check.js";
import { MissingNativeRoleError, verifyMode } from "../src/acp-role.js";
import { launchGateway } from "../src/server.js";

const roots: string[] = [];
const directory = () => {
  const root = mkdtempSync(join(tmpdir(), "native-role-test-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("CLI role flags are startup-only, mutually exclusive and incompatible with resume", () => {
  for (const args of [
    ["--agent", "a", "--system-prompt-file", "p"],
    ["--agent", "a", "--enable", "resume"],
    ["--system-prompt-file", "p", "--enable", "resume"],
    ["--agent", " "],
    ["--agent", "bad\nname"],
    ["--agent", "a", "--agent", "b"],
  ])
    expect(() => parseOptions(args, {}, "/workspace")).toThrow();
  expect(parseOptions(["--agent", "team/architect"], {}, "/workspace")).toEqual({
    action: "run",
    server: { workspace: "/workspace", port: 41241, agent: "team/architect" },
  });
  expect(parseOptions(["--system-prompt-file", "p.md"], {}, "/workspace")).toEqual({
    action: "run",
    server: { workspace: "/workspace", port: 41241, systemPromptFile: "/workspace/p.md" },
  });
  expect(loadNativeRole()).toBeUndefined();
});

test("prompt files are bounded, strict UTF-8 regular files and errors never contain their text/path", () => {
  const root = directory();
  const file = join(root, "private-prompt");
  for (const content of [
    "",
    " \n\t",
    "\0secret",
    Buffer.from([0xc3, 0x28]),
    "x".repeat(MAX_SYSTEM_PROMPT_BYTES + 1),
  ]) {
    writeFileSync(file, content);
    expect(() => loadNativeRole(undefined, file)).toThrow("UTF-8");
    try {
      loadNativeRole(undefined, file);
    } catch (error) {
      expect(String(error)).not.toContain(file);
      expect(String(error)).not.toContain("secret");
    }
  }
  expect(() => loadNativeRole(undefined, root)).toThrow("regular file");
  expect(() => loadNativeRole(undefined, join(root, "missing"))).toThrow("readable");
  writeFileSync(file, "x".repeat(MAX_SYSTEM_PROMPT_BYTES));
  expect(loadNativeRole(undefined, file)?.system?.length).toBe(MAX_SYSTEM_PROMPT_BYTES);
  writeFileSync(file, "  Role α\n");
  expect(loadNativeRole(undefined, file)).toEqual({ id: STANDALONE_AGENT, system: "  Role α\n" });
  chmodSync(file, 0);
  if (process.getuid?.() !== 0) expect(() => loadNativeRole(undefined, file)).toThrow("readable");
  chmodSync(file, 0o600);
});

test("effective role rejects hidden, missing, subagent and prompt overrides", () => {
  const role = { id: "architect", system: "private role" };
  const agent = { id: role.id, mode: "primary", hidden: false, system: role.system };
  expect(() => validateNativeRole(JSON.stringify([agent]), role)).not.toThrow();
  for (const agents of [
    [],
    [{ ...agent, hidden: true }],
    [{ ...agent, mode: "subagent" }],
    [{ ...agent, mode: ["primary"] }],
    [{ ...agent, system: "override" }],
  ])
    expect(() => validateNativeRole(JSON.stringify(agents), role)).toThrow("Native role");
  expect(() => validateNativeRole(JSON.stringify([{ ...agent, mode: "all" }]), role)).not.toThrow();
});

test("standalone role document and markdown collisions reject even an identical prompt", () => {
  const root = directory();
  const role = { id: STANDALONE_AGENT, system: "private role" };
  const source = {
    type: "document",
    path: "/workspace/opencode.json",
    info: { agents: { [role.id]: { system: role.system } } },
  };
  expect(() => rejectRoleCollision(JSON.stringify([source]), role, "/private/config")).toThrow(
    "Native role",
  );
  expect(() => rejectRoleCollision(JSON.stringify([source]), role, source.path)).not.toThrow();
  mkdirSync(join(root, "agents"));
  writeFileSync(join(root, "agents", `${role.id}.md`), role.system);
  expect(() =>
    rejectRoleCollision(
      JSON.stringify([{ type: "directory", path: root }]),
      role,
      "/private/config",
    ),
  ).toThrow("Native role");
});

test("standalone role inherits policy, and project role permissions cannot reopen protected boundaries", () => {
  const config = policyConfig("read-only", [], { id: STANDALONE_AGENT, system: "private" });
  expect(config.agents[STANDALONE_AGENT]?.permissions).toEqual([
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
  ]);
  const agent = {
    id: STANDALONE_AGENT,
    mode: "primary",
    hidden: false,
    permissions: config.permissions,
  };
  expect(() => validateAgentPermissions(JSON.stringify([agent]), "read-only")).not.toThrow();
  for (const action of ["execute", "external_directory"])
    expect(() =>
      validateAgentPermissions(
        JSON.stringify([
          {
            ...agent,
            permissions: [...config.permissions, { action, resource: "*", effect: "allow" }],
          },
        ]),
        "read-only",
      ),
    ).toThrow("capability policy");
});

test("ACP selector rejects missing catalog, missing choice and mismatched current selection", () => {
  const mode = {
    id: "mode",
    name: "Mode",
    type: "select" as const,
    currentValue: "build",
    options: [{ value: "architect", name: "Architect" }],
  };
  expect(() => verifyMode([mode], "architect")).not.toThrow();
  expect(() => verifyMode([mode], "architect", true)).toThrow("Native role");
  expect(() => verifyMode(undefined, "architect")).toThrow("Native role");
  expect(() => verifyMode([mode], "missing")).toThrow(MissingNativeRoleError);
  expect(() => verifyMode([mode], "missing", true)).toThrow("Native role rejected");
  expect(() => verifyMode([{ ...mode, options: [] }], "missing")).toThrow("Native role rejected");
  expect(() => verifyMode([mode, mode], "architect")).toThrow("Native role");
});

test("library launch refuses role/environment ambiguity before touching runtime state", async () => {
  await expect(
    launchGateway({ workspace: "/missing", agent: "a", acp: { env: {} } }),
  ).rejects.toThrow("private runtime");
  await expect(
    launchGateway({
      workspace: "/missing",
      systemPromptFile: "/missing",
      executor: { resume: true },
    }),
  ).rejects.toThrow("resume");
});

test("inherited standalone overlays are isolated and preserve native settings and references", () => {
  const config = String.raw`{
    // Keep this source and its substitutions intact.
    "model": "native/model",
    "default_agent": "ordinary",
    "agents": {"ordinary": {"system": "\u007benv:LITERAL}"}},
    "permissions": [{"action": "shell", "resource": "*", "effect": "deny"}],
    "mcp": {"fx": {"type": "remote", "url": "{env:MCP_URL}"}},
  }`;
  const env = {
    HOME: "/native",
    XDG_CONFIG_HOME: "/native-config",
    XDG_DATA_HOME: "/native-data",
    CUSTOM_TOKEN: "synthetic",
    OPENCODE_CONFIG: "/native/config.jsonc",
    OPENCODE_CONFIG_CONTENT: config,
  };
  const prompts = ["role A {env:CUSTOM_TOKEN}", "role B {file:/private}"];
  const launches = prompts.map((system) => inheritedRole(env, { id: STANDALONE_AGENT, system }));
  expect(launches[0]!.role.id).not.toBe(launches[1]!.role.id);
  for (const [index, launch] of launches.entries()) {
    const { OPENCODE_CONFIG_CONTENT: content, ...native } = launch.env;
    const original: NodeJS.ProcessEnv = { ...env };
    delete original.OPENCODE_CONFIG_CONTENT;
    expect(native).toEqual(original);
    const parsed = Bun.JSONC.parse(content) as { agents: Record<string, unknown> };
    expect(parsed.agents[launch.role.id]).toEqual({
      mode: "primary",
      hidden: false,
      system: prompts[index],
    });
    expect(parsed.agents[launches[1 - index]!.role.id]).toBeUndefined();
    delete parsed.agents[launch.role.id];
    expect(Bun.JSONC.parse(config)).toEqual(parsed);
    expect(content).toContain(String.raw`\u007benv:LITERAL}`);
    expect(content).not.toContain(prompts[index]!);
  }
  expect(env.OPENCODE_CONFIG_CONTENT).toBe(config);
});

test("inherited overlays accept empty maps and reject malformed input without diagnostics", () => {
  const role = { id: STANDALONE_AGENT, system: "synthetic role" };
  for (const content of [undefined, "{}", '{ "agents": {} }', '{"nested":{"agents":{}}}']) {
    const launch = inheritedRole({ OPENCODE_CONFIG_CONTENT: content }, role);
    const result = Bun.JSONC.parse(launch.env.OPENCODE_CONFIG_CONTENT) as {
      agents: Record<string, unknown>;
    };
    expect(result.agents[launch.role.id]).toEqual({
      mode: "primary",
      hidden: false,
      system: role.system,
    });
  }
  for (const content of ["secret malformed", "[]", '{"agents":false}'])
    expect(() => inheritedRole({ OPENCODE_CONFIG_CONTENT: content }, role)).toThrow(
      "Inherited native role configuration rejected",
    );
});
