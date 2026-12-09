import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("scripts/docker-publish.sh");
const digest = "sha256:" + "a".repeat(64);

function publish(mode: string, latest = "1.2.3") {
  const directory = mkdtempSync(join(tmpdir(), "docker-release-test-"));
  const bin = join(directory, "bin");
  try {
    mkdirSync(bin);
    mkdirSync(join(directory, "scripts"));
    writeFileSync(join(directory, "package.json"), '{"name":"@example/test","version":"1.2.3"}\n');
    writeFileSync(join(directory, "calls"), "");
    writeFileSync(join(directory, "summary"), "");
    writeFileSync(join(directory, "scripts/docker-smoke.sh"), 'echo smoke >> "$CALLS"\n');
    writeFileSync(join(bin, "git"), "#!/bin/bash\necho revision\n", { mode: 0o700 });
    writeFileSync(join(bin, "npm"), '#!/bin/bash\nprintf \'"%s"\\n\' "$TEST_LATEST"\n', {
      mode: 0o700,
    });
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/bash
set -euo pipefail
echo "$*" >> "$CALLS"
case "$1" in
  login) cat >/dev/null ;;
  logout|tag|pull) ;;
  push) touch "$STATE" ;;
  image)
    if [[ $* == *image.revision* ]]; then
      if [[ $MODE == mismatch ]]; then echo wrong; else echo revision; fi
    else
      echo 1.2.3
    fi
    ;;
  buildx)
    case "$3" in
      create) ;;
      inspect)
        if [[ $MODE == network ]]; then echo "registry unavailable" >&2; exit 1; fi
        if [[ $MODE == new && ! -f $STATE ]]; then echo "manifest unknown" >&2; exit 1; fi
        printf '"%s"\\n' "$DIGEST"
        ;;
      *) exit 2 ;;
    esac
    ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    const result = spawnSync("bash", [script, "local:tested"], {
      cwd: directory,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GHCR_TOKEN: "synthetic-token",
        GITHUB_ACTOR: "fixture",
        GITHUB_REPOSITORY: "example/test",
        GITHUB_STEP_SUMMARY: join(directory, "summary"),
        CALLS: join(directory, "calls"),
        STATE: join(directory, "uploaded"),
        TEST_LATEST: latest,
        MODE: mode,
        DIGEST: digest,
      },
    });
    return { status: result.status, calls: readFileSync(join(directory, "calls"), "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("publishes a new version and promotes the exact digest when npm latest matches", () => {
  const result = publish("new");
  expect(result.status).toBe(0);
  expect(result.calls).toContain("push ghcr.io/example/test:1.2.3");
  expect(result.calls).toContain(
    `imagetools create --prefer-index=false --tag ghcr.io/example/test:latest ghcr.io/example/test@${digest}`,
  );
});

test("reuses and tests an existing release rather than overwriting it", () => {
  const result = publish("existing");
  expect(result.status).toBe(0);
  expect(result.calls).toContain("smoke");
  expect(result.calls).not.toContain("push ");
});

test("never rolls latest backwards when retrying an older release", () => {
  const result = publish("existing", "1.3.0");
  expect(result.status).toBe(0);
  expect(result.calls).not.toContain("imagetools create");
  expect(result.calls).not.toContain("push ");
});

test.each(["network", "mismatch"])("fails closed for %s registry state", (mode) => {
  const result = publish(mode);
  expect(result.status).not.toBe(0);
  expect(result.calls).not.toContain("push ");
  expect(result.calls).not.toContain("imagetools create");
});
