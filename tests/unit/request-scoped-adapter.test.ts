import { describe, expect, it } from "vitest";
import type { SqlDriverAdapter, SqlQuery } from "@prisma/driver-adapter-utils";
import { requestScopedAdapter } from "@/server/request-scoped-adapter";

const QUERY: SqlQuery = { sql: "SELECT 1", args: [], argTypes: [] };

function fakeAdapter(name: string, log: string[]): SqlDriverAdapter {
  return {
    provider: "postgres",
    adapterName: "fake",
    queryRaw: async () => {
      log.push(`query:${name}`);
      return { columnNames: [], columnTypes: [], rows: [] };
    },
    executeRaw: async () => {
      log.push(`exec:${name}`);
      return 1;
    },
    executeScript: async () => undefined,
    startTransaction: async () => {
      log.push(`tx:${name}`);
      throw new Error("not needed");
    },
    dispose: async () => undefined,
  };
}

describe("requestScopedAdapter (one PrismaClient per Workers isolate)", () => {
  it("routes each call to the current request's own adapter, connecting once per request", async () => {
    const log: string[] = [];
    let current: object | null = null;
    let opened = 0;
    const factory = requestScopedAdapter({
      adapterName: "@prisma/adapter-neon",
      scope: () => current,
      connect: async () => fakeAdapter(`conn${++opened}`, log),
    });
    const shared = await factory.connect();
    expect(shared.adapterName).toBe("@prisma/adapter-neon");
    expect(shared.getConnectionInfo?.()).toEqual({
      schemaName: undefined,
      supportsRelationJoins: true,
    });

    const requestA = {};
    const requestB = {};
    current = requestA;
    await shared.queryRaw(QUERY);
    await shared.executeRaw(QUERY);
    current = requestB;
    await shared.queryRaw(QUERY);
    await shared.startTransaction().catch(() => undefined);
    current = requestA;
    await shared.queryRaw(QUERY);

    expect(opened).toBe(2);
    expect(log).toEqual(["query:conn1", "exec:conn1", "query:conn2", "tx:conn2", "query:conn1"]);
  });

  it("refuses to query outside a request", async () => {
    const factory = requestScopedAdapter({
      adapterName: "@prisma/adapter-pg",
      scope: () => null,
      connect: async () => fakeAdapter("never", []),
    });
    const shared = await factory.connect();
    await expect(shared.queryRaw(QUERY)).rejects.toThrow("outside a request");
  });

  it("sends transactions to their own connection when one is given (Neon: HTTP + WebSocket)", async () => {
    const log: string[] = [];
    const request = {};
    let http = 0;
    let ws = 0;
    const factory = requestScopedAdapter({
      adapterName: "@prisma/adapter-neon",
      scope: () => request,
      connect: async () => fakeAdapter(`http${++http}`, log),
      connectTransactions: async () => fakeAdapter(`ws${++ws}`, log),
    });
    const shared = await factory.connect();
    await shared.queryRaw(QUERY);
    await shared.startTransaction().catch(() => undefined);
    await shared.executeRaw(QUERY);
    await shared.startTransaction().catch(() => undefined);
    expect(log).toEqual(["query:http1", "tx:ws1", "exec:http1", "tx:ws1"]);
    expect([http, ws]).toEqual([1, 1]);
  });
});
