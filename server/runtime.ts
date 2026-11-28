import "server-only";

/**
 * Where the server code runs: Cloudflare Workers (production, via @opennextjs/cloudflare) or Node.js
 * (`next dev`, `next start`, tests, scripts). Workers code paths read bindings from the per-request
 * Cloudflare context; Node code paths keep using the filesystem and a long-lived Postgres pool.
 */

/** Bindings declared in wrangler.jsonc (only the ones the app reads directly). */
export interface CloudflareBindings {
  ASSETS?: { fetch(input: Request | URL | string): Promise<Response> };
  UPLOADS?: R2BucketLike;
}

/** The subset of the R2 bucket API the app uses (avoids depending on @cloudflare/workers-types). */
export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{
    body: ReadableStream;
    httpEtag: string;
    httpMetadata?: { contentType?: string };
  } | null>;
}

/** The per-request store @opennextjs/cloudflare keeps in AsyncLocalStorage ({ env, ctx, cf }). */
interface CloudflareRequestStore {
  env: CloudflareBindings & Record<string, unknown>;
  ctx: { waitUntil(p: Promise<unknown>): void };
}

/** Same symbol as `getCloudflareContext()` in @opennextjs/cloudflare reads (returns undefined on Node). */
const CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");

export function isWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

/**
 * The current request's Cloudflare store, or null outside a Workers request (Node, build time).
 * The object is created once per request, so it is also a per-request identity (see server/db.ts).
 */
export function cloudflareRequest(): CloudflareRequestStore | null {
  if (!isWorkersRuntime()) return null;
  const store = (globalThis as Record<symbol, unknown>)[CONTEXT_SYMBOL];
  return (store as CloudflareRequestStore | undefined) ?? null;
}

export function cloudflareBindings(): CloudflareBindings | null {
  return cloudflareRequest()?.env ?? null;
}
