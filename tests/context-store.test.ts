import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openContextStore } from "../src/context-store.js";

test("context store persists only completed bindings and keeps other contexts independent", () => {
  const directory = mkdtempSync(join(tmpdir(), "a2a-context-store-"));
  try {
    const store = openContextStore(directory);
    store.begin("context-a");
    expect(openContextStore(directory).snapshot().size).toBe(0);
    store.complete("context-a", "ses_a");
    store.complete("context-b", "ses_b");
    expect(statSync(join(directory, "contexts.json")).mode & 0o777).toBe(0o600);

    // Reopening simulates loss of the in-memory map after admission, before completion.
    store.begin("context-a");
    expect([...openContextStore(directory).snapshot()]).toEqual([["context-b", "ses_b"]]);
    store.complete("context-a", "ses_a");
    expect(openContextStore(directory).snapshot().get("context-a")).toBe("ses_a");
    expect(() => store.complete("context-c", "ses_a")).toThrow("Duplicate context binding");
    expect(openContextStore(directory).snapshot().size).toBe(2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("context store rejects malformed, nonprivate and aliased mappings", () => {
  const directory = mkdtempSync(join(tmpdir(), "a2a-context-store-"));
  try {
    const file = join(directory, "contexts.json");
    for (const value of [
      "{",
      JSON.stringify({ version: 2, bindings: [] }),
      JSON.stringify({
        version: 1,
        bindings: [
          ["a", "s"],
          ["b", "s"],
        ],
      }),
      JSON.stringify({
        version: 1,
        bindings: [
          ["a", "s"],
          ["a", "t"],
        ],
      }),
      JSON.stringify({ version: 1, bindings: [["", "s"]] }),
    ]) {
      writeFileSync(file, value, { mode: 0o600 });
      expect(() => openContextStore(directory)).toThrow("Persistent A2A context mapping rejected");
    }
    writeFileSync(file, JSON.stringify({ version: 1, bindings: [] }));
    chmodSync(file, 0o644);
    expect(() => openContextStore(directory)).toThrow("Persistent A2A context mapping rejected");
    rmSync(file);
    const target = join(directory, "other.json");
    writeFileSync(target, JSON.stringify({ version: 1, bindings: [] }), { mode: 0o600 });
    symlinkSync(target, file);
    expect(() => openContextStore(directory)).toThrow("Persistent A2A context mapping rejected");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
