# Native startup roles

Issue [#110](https://github.com/tbrandenburg/opencode-a2a-lite/issues/110).

The gateway uses native V2 agent configuration (`agents.<id>.system`) and ACP
`session/set_config_option` with `configId: "mode"`. It never concatenates role instructions
into A2A task text. Role IDs and prompts are not Agent Card extensions or request options.
In managed mode the standalone agent exists only in the gateway's private runtime, using the same
policy and credential restrictions as a launch without a role. In inherit mode it is a separate
process-local native agent (see below).

References consulted before implementation:

- [OpenCode native agents](https://opencode.ai/docs/agents): `system`, primary selection,
  hidden/disabled agents and configuration precedence.
- [OpenCode ACP](https://opencode.ai/docs/acp): mode choices, selection acknowledgement,
  and private process/session ownership.
- [Pinned 2.4.1 ACP selector source](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/cli/src/acp/config-option.ts).
- [Pinned 2.4.1 native agent loader](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/plugin/agent.ts).
- ACP's [config options reference](https://agentclientprotocol.com/protocol/session-config-options),
  including Context7 research on the response's full `configOptions` and `currentValue`.
  The installed SDK 2.0.2 uses string `value`; the proposed boolean-option discriminator
  is not part of this implementation.

## Reproduction and boundaries

Runtime evidence on **2026-11-28**: Linux, **Bun 1.4.4**, **OpenCode 2.4.1**,
with the repository-pinned ACP SDK **2.0.2**. The provider-free native role probe
reported `actualSystemVerified: true`, `unchangedUser: true`,
`sessionsAndContinuations: true` and `fallbackModelCalls: 0`. Earlier admitted
OpenCode versions were not tested for these new options; this evidence does not
extend the existing live-model or macOS acceptance claims.

Recorded local gates: `make check` passed with **295 passed, 1 existing platform skip,
0 failed across 39 files**; the focused ACP/native-role command below passed **41 tests**.
`make runtime-smoke` verified readiness, the card, port reclamation and cleanup.
`make policy-smoke` reported `policyProbes: true` and `stateProbes: true`, including the
existing hostile-project, operator-exception and state-downgrade controls. Lint retained
nonblocking warnings in existing large modules; the new role helpers and test files lint cleanly.
Independent coordinator `make e2e` passed **14 live-model scenarios, 0 failed**, covering
the production CLI's default behavior, context continuity, cancellation, permission denials,
runtime failure and owned cleanup. This suite does not exercise explicit roles; `role-smoke`
provides that real-runtime coverage with a scripted local provider.

```sh
make check
bun test ./tests/native-role.test.ts ./tests/acp-role.test.ts ./tests/acp-client.test.ts
make runtime-smoke
make policy-smoke
make role-smoke
```

`role-smoke` launches the production CLI twice against one disposable workspace, with
separate private runtimes and ephemeral loopback ports. One instance uses a prepared
native primary agent; the other reads a standalone prompt file. A local scripted provider
checks the actual outbound system and user messages for fresh contexts and continuations,
not the model's self-description. Task requests are identified independently of the expected
role before asserting their count and system content, so wrong-role requests cannot be filtered
out. Negative launches must make zero additional model calls.
Only synthetic fixture prompts are used; request payloads are kept in memory and withheld
from output.

Native roles are verified against startup configuration; post-launch workspace mutations
are outside the trust contract. ACP mode change notifications for owned selected sessions
are rejected if they no longer acknowledge the expected role. Arbitrary-session resume is
rejected because an earlier session's role/prompt cannot be reliably established here.
The readiness check creates an unused native session without sending a task.
Explicit roles also reject slash-prefixed task text before ACP dispatch. Native
commands can switch the selected agent and rewrite the user task
([2.4.1 command loader](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/plugin/command.ts));
this conservative guard avoids a catalog-notification race without inventing a command registry.
Default launches retain their existing command behavior.

The role probe is provider-free protocol/configuration evidence, not live-model reasoning-quality
evidence. Release/publication remains a separate step after review and merge.

## Relative-path discussion regression (issue #113)

The extended `make role-smoke` also launches three independent standalone native roles from
one prepared private directory using cwd-relative workspace, role and policy flags. It uses
one shared workspace and an isolated scripted provider and harmless local MCP fixture. It
checks distinct card identities/default descriptions, no inference at readiness, actual system
and unchanged user messages for the scripted task requests, exact coordinator/worker tool
side effects and no shell/edit side effects. Existing prepared-agent and absolute-path checks
remain. The earlier evidence above predates this extension; the new smoke must be run on the
pinned Linux runtime before claiming acceptance. The independent Agentiplex discussion live
run is a separate acceptance step.

## Inherited standalone roles (issue #117)

Linux only. Start two gateways from the same trusted workspace without altering
your OpenCode configuration:

```sh
opencode-a2a-lite --access inherit --name orchestrator --workspace . \
  --port 8001 --system-prompt-file orchestrator.md
opencode-a2a-lite --access inherit --name developer --workspace . \
  --port 8002 --system-prompt-file developer.md
```

Each launch adds a randomly named visible primary agent to its own child
`OPENCODE_CONFIG_CONTENT`. Existing valid JSONC content is retained, including
native references and other agent definitions. The overlay supplies only the
role's system prompt and mode, not a model, permissions, policy or default agent.
It uses native global permissions and defaults for new agents; rules configured
only on a different named agent are not copied. HOME/XDG, saved authentication,
provider/model configuration, tools, plugins, skills and MCP discovery remain native.
As with ordinary inherit mode, the native state is shared and the workspace and
local configuration must be trusted. The overlay exists in child process
environments (visible to the host user), not on disk or in the Agent Card.
Malformed inline JSONC and rejected ACP mode selections fail startup; no work is
accepted until the actual ACP session acknowledges its selected mode. Existing
slash-command and resume restrictions apply. Named `--agent` remains managed-only.

### Authenticated-provider smoke (operator-run)

1. In your existing trusted workspace, confirm ordinary OpenCode can use the
   desired saved login and configured model (for example
   `github-copilot/claude-sonnet-5.5`). Do not export or print credentials.
2. Create two non-sensitive prompt files with distinct instructions, e.g.
   “Reply with ORCHESTRATOR” and “Reply with DEVELOPER”. Launch the two gateways
   above in separate terminals. Confirm both report readiness.
3. Send the same user task, e.g. `a2a send -a http://127.0.0.1:8001/ "State your role." --stream`
   and repeat for port 8002. Check the distinct replies, and confirm the configured
   provider works without extra credential passthrough. Check a harmless tool
   governed by your existing permissions if appropriate.
4. Stop only these gateways with Ctrl-C. Verify ordinary OpenCode still uses
   its previous default agent and configuration.

This live smoke is separate from the provider-free `make inherit-smoke` regression.

## Startup and bridge loss (issues #119 and #120)

A well-formed ACP mode catalog that omits an inherited injected role permits at
most three fresh ACP initialization attempts, with capped startup waits and
backoff. Each uses the identical environment and role ID; the previous owned
process must be cleaned up before the next attempt. An omitted role is not proof
of a collision: OpenCode may have dropped inline configuration under host load.
Malformed configuration, rejected selection and mismatched acknowledgement are
not retried. No task is admitted or replayed, and there is no fallback role,
model or access level.

The following pure OpenCode reproducer was reported on a heavily loaded two-core
Linux host with OpenCode 2.4.2 (issue #119). Run only in a disposable, trusted
workspace with isolated HOME/XDG directories and appropriate authentication.
Inspect individual process outputs and repeat at idle and under load; the
upstream cause and general failure rate are not established.

```bash
export OPENCODE_CONFIG_CONTENT='{"agents":{"zz-probe":{"mode":"primary","hidden":false,"system":"hi"}}}'
for i in 1 2 3 4; do opencode --standalone debug agents > "o_$i" & done
wait
grep -l zz-probe o_*
```

A permanently failed ACP bridge retires its gateway: new HTTP requests (including
Agent Card discovery) are rejected during the existing bounded shutdown drain,
then the listener closes. The foreground CLI exits nonzero after owned cleanup.
An already admitted request can receive its failed terminal state and available
partial output during the drain; an asynchronous client may lose access to the
task record. Interrupted work may have side effects: inspect its outcome before
submitting any new work. No transparent replay or replacement ACP process occurs
after admission. An external supervisor may restart the foreground CLI.

Agent Card reachability is not a guarantee of provider inference or MCP tool
usability. Fresh card probes fail when the gateway retires; discovery semantics
are otherwise unchanged.
