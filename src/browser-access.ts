import type { RequestHandler } from "express";
import { StartupError } from "./startup-error.js";

// Exact serialized HTTP loopback origins only. No wildcard, credentials, paths,
// opaque origins or implicit defaults. The gateway itself remains unauthenticated.
export function browserOrigins(values: readonly string[] = []): readonly string[] {
  const origins = new Set<string>();
  for (const value of values) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new StartupError("corsOrigin");
    }
    if (
      url.protocol !== "http:" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.origin !== value ||
      origins.has(value)
    )
      throw new StartupError("corsOrigin");
    origins.add(value);
  }
  return [...origins];
}

const headers = ["content-type", "a2a-version", "a2a-extensions", "authorization", "accept"];

export function browserAccess(origins: readonly string[]): RequestHandler {
  const allowed = new Set(origins);
  return (request, response, next) => {
    response.vary("Origin");
    const origin = request.get("Origin");
    if (origin === undefined) return next();
    // Reject the actual request too, not just its CORS response. In particular,
    // a simple cross-origin POST must never admit a task.
    if (!allowed.has(origin)) return response.status(403).end();
    response.set("Access-Control-Allow-Origin", origin);
    response.set("Access-Control-Expose-Headers", "A2A-Version, A2A-Extensions");
    if (request.method !== "OPTIONS") return next();
    response.vary("Access-Control-Request-Method");
    response.vary("Access-Control-Request-Headers");
    const method = request.get("Access-Control-Request-Method");
    const requested = (request.get("Access-Control-Request-Headers") ?? "")
      .split(",")
      .map((header) => header.trim().toLowerCase())
      .filter(Boolean);
    if (!method || !["GET", "POST"].includes(method) || requested.some((h) => !headers.includes(h)))
      return response.status(403).end();
    response.set("Access-Control-Allow-Methods", "GET, POST");
    response.set("Access-Control-Allow-Headers", headers.join(", "));
    return response.status(204).end();
  };
}
