import "server-only";
import type {
  IsolationLevel,
  SqlDriverAdapter,
  SqlDriverAdapterFactory,
  SqlQuery,
} from "@prisma/driver-adapter-utils";

/**
 * A Prisma driver adapter that forwards every call to the current request's own adapter.
 *
 * Why: on Cloudflare Workers a socket opened in one request can't be used by another, so each
 * request needs its own connection. But constructing a PrismaClient costs ~8 ms of CPU (it decodes
 * the parameterization schema and starts with an empty query-plan cache), close to the whole 10 ms
 * Workers Free budget. With this adapter one PrismaClient serves the isolate (schema decoded once,
 * query plans cached across requests) while connections and transactions stay per request.
 *
 * `scope()` returns an object unique to the current request (the Cloudflare request store), or
 * null outside a request; `connect` opens that request's adapter (created lazily, once per request).
 * `connectTransactions`, when given, opens a second adapter used only for transactions: on Neon,
 * plain queries go over HTTP (one fetch each, no connection handshake) and transactions over a
 * WebSocket connection, which HTTP can't hold open.
 */
export function requestScopedAdapter(options: {
  adapterName: string;
  scope: () => object | null;
  connect: () => Promise<SqlDriverAdapter>;
  connectTransactions?: () => Promise<SqlDriverAdapter>;
  schemaName?: string;
}): SqlDriverAdapterFactory {
  const queries = new WeakMap<object, Promise<SqlDriverAdapter>>();
  const transactions = new WeakMap<object, Promise<SqlDriverAdapter>>();

  function perRequest(
    cache: WeakMap<object, Promise<SqlDriverAdapter>>,
    connect: () => Promise<SqlDriverAdapter>,
  ): Promise<SqlDriverAdapter> {
    const scope = options.scope();
    if (!scope) return Promise.reject(new Error("Database used outside a request"));
    let adapter = cache.get(scope);
    if (!adapter) {
      adapter = connect();
      cache.set(scope, adapter);
    }
    return adapter;
  }
  const current = () => perRequest(queries, options.connect);
  const forTransactions = () =>
    options.connectTransactions ? perRequest(transactions, options.connectTransactions) : current();

  const adapter: SqlDriverAdapter = {
    provider: "postgres",
    adapterName: options.adapterName,
    queryRaw: async (query: SqlQuery) => (await current()).queryRaw(query),
    executeRaw: async (query: SqlQuery) => (await current()).executeRaw(query),
    executeScript: async (script: string) => (await current()).executeScript(script),
    startTransaction: async (isolationLevel?: IsolationLevel) =>
      (await forTransactions()).startTransaction(isolationLevel),
    // Same answer as PrismaNeon / PrismaPg; needed before any request-specific adapter exists.
    getConnectionInfo: () => ({ schemaName: options.schemaName, supportsRelationJoins: true }),
    // The shared client is never disconnected; per-request adapters end with their request.
    dispose: async () => undefined,
  };

  return {
    provider: "postgres",
    adapterName: options.adapterName,
    connect: async () => adapter,
  };
}
