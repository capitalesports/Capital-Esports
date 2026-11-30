/**
 * Imported by worker.ts before the Next.js server handler, which builds its NextNodeServer (and loads
 * instrumentation.ts) while the module is evaluated. worker.ts evaluates it at isolate startup
 * (DECISIONS M79), before @opennextjs/cloudflare's per-request init() has run, so the globals and
 * environment that init() would have set up are provided here first. init() still runs on the first
 * request and sets them again (same values).
 */
// Bindings at global scope (Workers runtime module). Not in the TypeScript project's types.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import { env } from "cloudflare:workers";
import process from "node:process";

const g = globalThis as Record<string, unknown>;
g.__dirname ??= "";
g.__filename ??= "";
for (const [key, value] of Object.entries((env ?? {}) as Record<string, unknown>)) {
  if (typeof value === "string") process.env[key] ??= value;
}
