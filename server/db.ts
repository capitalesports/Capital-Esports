import "server-only";
import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { cloudflareRequest } from "@/server/runtime";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function connectionString(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return url;
}

/**
 * Cloudflare Workers: a socket opened in one request can't be used by another, so each request gets
 * its own client over Neon's serverless driver (one WebSocket per request: a single subrequest, and
 * interactive transactions still work). Keyed on the per-request context object, so it's dropped
 * with the request.
 */
const perRequest = new WeakMap<object, PrismaClient>();

/**
 * Neon databases (production) go through Neon's serverless driver over WebSocket. Any other Postgres
 * (the local database behind `wrangler dev` / `opennextjs-cloudflare preview` in tests) speaks only
 * the plain protocol, which `pg` reaches over Workers TCP sockets (nodejs_compat).
 */
export function workersAdapterFor(url: string): "neon" | "pg" {
  try {
    return new URL(url).hostname.endsWith(".neon.tech") ? "neon" : "pg";
  } catch {
    return "pg";
  }
}

function workersClient(): PrismaClient | null {
  const request = cloudflareRequest();
  if (!request) return null;
  let client = perRequest.get(request);
  if (!client) {
    const url = connectionString();
    const adapter =
      workersAdapterFor(url) === "neon"
        ? new PrismaNeon({ connectionString: url })
        : new PrismaPg({ connectionString: url, max: 1 });
    client = new PrismaClient({ adapter });
    perRequest.set(request, client);
  }
  return client;
}

/** Node.js (dev, `next start`, tests, scripts): one long-lived pg pool per process. */
function nodeClient(): PrismaClient {
  globalForPrisma.prisma ??= new PrismaClient({
    adapter: new PrismaPg({ connectionString: connectionString() }),
  });
  return globalForPrisma.prisma;
}

/** Lazily created so importing this module never needs a database (e.g. at build time). */
export function getDb(): PrismaClient {
  return workersClient() ?? nodeClient();
}

export const db: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop, receiver) {
    return Reflect.get(getDb(), prop, receiver);
  },
});

export type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
