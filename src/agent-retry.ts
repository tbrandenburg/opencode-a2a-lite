import { StartupError } from "./startup-error.js";
import { AgentPolicyError, validateAgentPermissions } from "./runtime-policy-check.js";
import type { Exception } from "./policy-file.js";
import type { PolicyProfile } from "./runtime-policy.js";
import { validateNativeRole, type NativeRole } from "./native-role.js";

export type AgentRetry = {
  deadlineMs: number;
  maxAttempts: number;
  delayMs: number;
  // Only for controlled negative test fixtures; production always uses the full retry budget.
  stopOnConflict?: boolean;
};

// Probes take 10-36s on a slow cold host (#93), so the budget covers about five of them.
export const AGENT_RETRY: AgentRetry = {
  deadlineMs: 180_000,
  maxAttempts: 10,
  delayMs: 250,
};
const AGENT_RETRY_DELAY_CAP_MS = 4_000;
// Probes passed in about 5s and failed at 7s or more on a loaded host (#93, #103).
export const SLOW_PROBE_MS = 7_000;

function pause(ms: number, abort: AbortSignal) {
  return new Promise<void>((done, fail) => {
    if (abort.aborted) return fail(new StartupError("runtime"));
    const timer = setTimeout(() => {
      abort.removeEventListener("abort", stop);
      done();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      fail(new StartupError("runtime"));
    };
    abort.addEventListener("abort", stop, { once: true });
  });
}

// OpenCode 2.3.x/2.4.x intermittently report `debug agents` without the private global config for
// one process. Only this probe is retried, each time in a fresh process, with capped exponential
// backoff until a monotonic deadline or attempt cap. A deterministic weakening fails every attempt
// and keeps the sanitized policy error. Negative fixtures may stop on observed conflicting
// rules, but missing or incomplete rules retain the retry budget.
export async function verifyAgents(
  run: (args: string[]) => Promise<string>,
  policy: PolicyProfile,
  exceptions: readonly Exception[] | undefined,
  abort: AbortSignal,
  retry: AgentRetry,
  lastProbeMs: () => number = () => 0,
  role?: NativeRole,
) {
  const started = performance.now();
  for (let attempt = 1; ; attempt += 1) {
    try {
      const output = await run(["--standalone", "debug", "agents"]);
      validateAgentPermissions(output, policy, exceptions);
      if (role) validateNativeRole(output, role);
      if (attempt > 1)
        console.error(`Private runtime preflight: agent check passed on attempt ${attempt}`);
      return;
    } catch (error) {
      if (!(error instanceof AgentPolicyError)) throw error;
      if (retry.stopOnConflict && error.reason === "conflict") {
        console.error(
          "Private runtime preflight: observed conflicting permission rules (negative probe)",
        );
        throw error;
      }
      const wait = Math.min(retry.delayMs * 2 ** (attempt - 1), AGENT_RETRY_DELAY_CAP_MS);
      if (attempt >= retry.maxAttempts || performance.now() - started + wait >= retry.deadlineMs) {
        const slow = lastProbeMs() >= SLOW_PROBE_MS;
        const elapsed = Math.round(performance.now() - started);
        if (slow) {
          console.error(
            `Private runtime preflight: ${attempt} agent check attempt(s) over ${elapsed}ms, last probe took ${Math.round(lastProbeMs())}ms; host appears overloaded; start fewer gateways at once`,
          );
          throw new StartupError("overloaded");
        }
        console.error(
          `Private runtime preflight: ${attempt} agent check attempt(s) over ${elapsed}ms did not confirm the required permissions; configuration may be missing or conflicting`,
        );
        throw error;
      }
      console.error(
        `Private runtime preflight: agent check attempt ${attempt} did not confirm the required permissions; retrying`,
      );
      await pause(wait, abort);
    }
  }
}
