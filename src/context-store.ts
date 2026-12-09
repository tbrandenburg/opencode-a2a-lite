import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { StartupError } from "./startup-error.js";
import { requireOwnedPrivate } from "./trusted-path.js";

const limit = 1024 * 1024;
function validId(id: unknown): id is string {
  if (typeof id !== "string" || id.length === 0 || id.length > 1024) return false;
  return !/[\x00-\x1f\x7f]/.test(id);
}

export interface ContextStore {
  snapshot(): Map<string, string>;
  begin(contextId: string): void;
  complete(contextId: string, sessionId: string): void;
}

// The caller holds the existing workspace-bound state directory lock for this store's lifetime.
// Only completed turns are recoverable. Remove the durable binding BEFORE dispatching a new turn;
// a crash during execution must not make an interrupted context look safely resumable.
export function openContextStore(directory: string): ContextStore {
  const file = join(directory, "contexts.json");
  const fail = () => new StartupError("stateDir", "Persistent A2A context mapping rejected");
  let bindings = new Map<string, string>();
  let fd: number | undefined;
  try {
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (fd !== undefined) {
      const info = fstatSync(fd);
      requireOwnedPrivate(info, 0o600, "stateDir");
      if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw fail();
      const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
      if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1)
        throw fail();
      if (!("bindings" in value) || !Array.isArray(value.bindings)) throw fail();
      const sessions = new Set<string>();
      for (const pair of value.bindings as unknown[]) {
        if (!Array.isArray(pair) || pair.length !== 2) throw fail();
        const [context, session]: unknown[] = pair;
        if (!validId(context) || !validId(session)) throw fail();
        if (bindings.has(context) || sessions.has(session)) throw fail();
        bindings.set(context, session);
        sessions.add(session);
      }
    }
  } catch {
    throw fail();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }

  let unhealthy = false;
  function replace(next: Map<string, string>) {
    if (unhealthy) throw new Error("Context persistence unavailable");
    const content = JSON.stringify({ version: 1, bindings: [...next] });
    if (Buffer.byteLength(content) > limit)
      throw new Error("Context persistence capacity exceeded");
    const temp = join(directory, `contexts.${randomUUID()}.tmp`);
    let created = false;
    try {
      const output = openSync(temp, "wx", 0o600);
      created = true;
      try {
        writeFileSync(output, content);
        fsyncSync(output);
      } finally {
        closeSync(output);
      }
      renameSync(temp, file);
      created = false;
      const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
      bindings = next;
    } catch {
      unhealthy = true;
      throw new Error("Context persistence unavailable");
    } finally {
      if (created) unlinkSync(temp);
    }
  }

  return {
    snapshot: () => new Map(bindings),
    begin(contextId) {
      if (unhealthy || !validId(contextId)) throw new Error("Context persistence unavailable");
      if (!bindings.has(contextId)) return;
      const next = new Map(bindings);
      next.delete(contextId);
      replace(next);
    },
    complete(contextId, sessionId) {
      if (!validId(contextId) || !validId(sessionId)) throw new Error("Invalid context binding");
      for (const [context, session] of bindings) {
        if (context !== contextId && session === sessionId)
          throw new Error("Duplicate context binding");
      }
      const next = new Map(bindings);
      next.set(contextId, sessionId);
      replace(next);
    },
  };
}
