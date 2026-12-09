import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("scripts/npm-latest.mjs");

function probe(candidate: string, response: string, code = 0) {
  const directory = mkdtempSync(join(tmpdir(), "npm-latest-"));
  try {
    writeFileSync(
      join(directory, "npm"),
      `#!/bin/bash
set -euo pipefail
test "$*" = "view @example/test@latest version --json --prefer-online --color=false"
printf '%s' "$RESPONSE"
exit "$EXIT_CODE"
`,
      { mode: 0o700 },
    );
    return spawnSync("node", [script, "@example/test", candidate], {
      encoding: "utf8",
      timeout: 5_000,
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        RESPONSE: response,
        EXIT_CODE: String(code),
      },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([
  ["0.12.0", "0.10.6", "ahead"],
  ["0.12.0", "0.12.0", "equal"],
  ["0.11.0", "0.12.0", "behind"],
  ["1.10.0", "1.9.9", "ahead"],
  ["2.0.0", "1.999.999", "ahead"],
])("compares candidate %s to npm latest %s", (candidate, latest, relation) => {
  const result = probe(candidate, JSON.stringify(latest));
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe(relation);
  expect(result.stderr).toContain(`candidate ${candidate}, latest ${latest} (${relation})`);
});

test.each(["", "undefined", "0.12.0", "null", '"0.12.0-beta.1"', '["0.12.0"]'])(
  "rejects malformed or nonstable registry output",
  (response) => {
    const result = probe("0.12.1", response);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("publication stopped");
  },
);

test("fails closed on a registry error even with apparently valid output", () => {
  const result = probe("0.12.1", '"0.12.0"', 1);
  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe("");
});
