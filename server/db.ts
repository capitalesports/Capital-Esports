import "server-only";
import { PrismaNeon, PrismaNeonHttp } from "@prisma/adapter-neon";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { requestScopedAdapter } from "@/server/request-scoped-adapter";
import { cloudflareRequest } from "@/server/runtime";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function connectionString(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return url;
}

/**
 * Cloudflare Workers: a socket opened in one request can't be used by another, so each request gets
 * its own connection over Neon's serverless driver (one WebSocket per request: a single subrequest,
 * and interactive transactions still work), keyed on the per-request context object. The
 * PrismaClient itself is shared by the isolate (see server/request-scoped-adapter.ts): creating one
 * per request cost ~8 ms of CPU, most of the Workers Free 10 ms budget.
 */
let workersShared: PrismaClient | null = null;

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
  if (!cloudflareRequest()) return null;
  if (!workersShared) {
    const url = connectionString();
    const neon = workersAdapterFor(url) === "neon";
    workersShared = new PrismaClient({
      adapter: requestScopedAdapter({
        adapterName: neon ? "@prisma/adapter-neon" : "@prisma/adapter-pg",
        scope: cloudflareRequest,
        // Neon: plain queries over HTTP (no per-request WebSocket handshake and auth), transactions
        // over a WebSocket. Other hosts (local e2e): one pg connection over Workers TCP for both.
        connect: () =>
          neon
            ? new PrismaNeonHttp(url, {}).connect()
            : new PrismaPg({ connectionString: url, max: 1 }).connect(),
        connectTransactions: neon
          ? () => new PrismaNeon({ connectionString: url }).connect()
          : undefined,
      }),
    });
  }
  return workersShared;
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
