import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Exception } from "./policy-file.js";
import {
  exceptionStatements,
  FULL_ACCESS_ALLOWED,
  policyConfig,
  requiredAgentEffects,
  type PolicyProfile,
} from "./runtime-policy.js";
import { StartupError } from "./startup-error.js";
import type { NativeRole } from "./native-role.js";

type AgentPolicyViolation = "unconfirmed" | "conflict";

// A conflict means the reported ordered rules contain both a required effect and a
// subsequent contradictory effect. It does not establish configuration provenance.
export class AgentPolicyError extends StartupError {
  constructor(readonly reason: AgentPolicyViolation) {
    super("policy");
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function parse(output: string): unknown[] {
  const value: unknown = JSON.parse(output);
  if (!Array.isArray(value)) throw new Error("Invalid OpenCode output");
  return value;
}

function matches(pattern: string, value: string) {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "s").test(value);
}

// A blanket rule for the action must end with the required effect, and no later rule that matches
// the action by exact name or wildcard (for any resource) may differ; otherwise a narrower project
// rule could re-open it. OpenCode asks when nothing matches.
function blanketViolation(
  rules: readonly unknown[],
  action: string,
  wanted: string,
): AgentPolicyViolation | undefined {
  const matching = rules.flatMap((item, index) =>
    record(item) &&
    typeof item.action === "string" &&
    typeof item.resource === "string" &&
    matches(item.action, action)
      ? [{ index, resource: item.resource, effect: item.effect }]
      : [],
  );
  const blanket = matching.filter((item) => item.resource === "*" && item.effect === wanted).at(-1);
  if (!blanket) return "unconfirmed";
  const overrides = matching.filter((item) => item.index > blanket.index && item.effect !== wanted);
  if (!overrides.length) return undefined;
  return overrides.some(
    (item) => item.effect === "allow" || item.effect === "deny" || item.effect === "ask",
  )
    ? "conflict"
    : "unconfirmed";
}

// Last matching rule decides; an agent-level deny after an exception therefore wins.
function exceptionViolation(
  rules: readonly unknown[],
  action: string,
  resource: string,
): AgentPolicyViolation | undefined {
  const found = rules.filter(
    (item) =>
      record(item) &&
      typeof item.action === "string" &&
      typeof item.resource === "string" &&
      matches(item.action, action) &&
      matches(item.resource, resource),
  );
  const last: unknown = found.at(-1);
  if (record(last) && last.effect === "allow") return undefined;
  return record(last) &&
    (last.effect === "deny" || last.effect === "ask") &&
    found.some((item) => record(item) && item.effect === "allow")
    ? "conflict"
    : "unconfirmed";
}

// OpenCode silently drops invalid statements, so the private document it reports must equal
// what was written; any difference fails closed.
export function validatePolicyDocument(
  output: string,
  root: string,
  profile: PolicyProfile,
  exceptions: readonly Exception[] = [],
  role?: NativeRole,
) {
  const path = join(realpathSync(root), "home", ".config", "opencode", "opencode.json");
  const entry = parse(output).find((item) => record(item) && item.path === path);
  if (!record(entry) || !record(entry.info)) throw new StartupError("policy");
  const actual = entry.info;
  const picked = {
    policies: actual.policies,
    permissions: actual.permissions,
    agents: actual.agents,
  };
  const expected: unknown = JSON.parse(JSON.stringify(policyConfig(profile, exceptions, role)));
  if (!isDeepStrictEqual(picked, expected)) throw new StartupError("policy");
}

export function validateAgentPermissions(
  output: string,
  profile: PolicyProfile,
  exceptions: readonly Exception[] = [],
) {
  const agents = parse(output);
  if (!agents.length) throw new AgentPolicyError("unconfirmed");
  let unconfirmed = false;
  const check = (violation: AgentPolicyViolation | undefined) => {
    if (violation === "conflict") throw new AgentPolicyError("conflict");
    if (violation === "unconfirmed") unconfirmed = true;
  };
  for (const agent of agents) {
    if (!record(agent) || !Array.isArray(agent.permissions)) {
      unconfirmed = true;
      continue;
    }
    const rules: readonly unknown[] = agent.permissions;
    for (const required of requiredAgentEffects(profile))
      check(blanketViolation(rules, required.action, required.effect));
    const primary = agent.hidden !== true && agent.mode !== "subagent";
    if (profile === "full-access" && primary)
      for (const action of FULL_ACCESS_ALLOWED) check(blanketViolation(rules, action, "allow"));
    if (primary)
      for (const needed of exceptionStatements(exceptions).permissions)
        check(exceptionViolation(rules, needed.action, needed.resource));
  }
  if (unconfirmed) throw new AgentPolicyError("unconfirmed");
}
