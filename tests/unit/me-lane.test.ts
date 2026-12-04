import { describe, expect, it } from "vitest";
import { isSameOrigin, logoutLane, ME_SQL, meLane, readCookie, type MeRow } from "@/lib/me-lane";
import { SESSION_ROLL_AFTER_SECONDS, signSession } from "@/lib/session-token";

const SECRET = "x".repeat(40);
const NOW = new Date("2026-12-01T12:00:00Z");

function row(over: Partial<MeRow> = {}): MeRow {
  return {
    id: "u1",
    displayName: "Rohan",
    avatarUrl: null,
    role: "PLAYER",
    pushOptIn: true,
    deletedAt: null,
    bannedAt: null,
    bannedUntil: null,
    unread: "3",
    ...over,
  };
}

async function me(rows: MeRow[], cookie: string | null, issuedAt = NOW) {
  const calls: unknown[][] = [];
  const out = await meLane({
    cookieHeader: cookie,
    secret: SECRET,
    secure: true,
    vapidPublicKey: "vapid-pub",
    now: NOW,
    query: async (sql, params) => {
      calls.push([sql, params]);
      return rows;
    },
  });
  return { ...out, calls, issuedAt };
}

describe("GET /api/me in the Worker (DECISIONS M79)", () => {
  it("answers like the app for a logged-in player, from one query", async () => {
    const token = await signSession("u1", SECRET, NOW);
    const { body, setCookie, calls } = await me([row()], `a=1; session=${token}; b=2`);
    expect(body).toEqual({
      user: {
        id: "u1",
        displayName: "Rohan",
        avatarUrl: null,
        role: "PLAYER",
        unread: 3,
        pushOptIn: true,
        staff: false,
      },
      vapidPublicKey: "vapid-pub",
    });
    expect(setCookie).toBeNull(); // issued just now: not rolled yet
    expect(calls).toEqual([[ME_SQL, ["u1"]]]);
  });

  it("re-issues the session cookie once it is a day old (rolling 7 days)", async () => {
    const old = new Date(NOW.getTime() - (SESSION_ROLL_AFTER_SECONDS + 60) * 1000);
    const token = await signSession("u1", SECRET, old);
    const { setCookie } = await me([row()], `session=${token}`);
    expect(setCookie).toMatch(
      /^session=[\w-]+\.[\w-]+\.[\w-]+; Path=\/; Max-Age=604800; HttpOnly; SameSite=Lax; Secure$/,
    );
  });

  it("is logged out for no, a bad or a foreign token, without touching the database", async () => {
    for (const cookie of [
      null,
      "other=1",
      "session=garbage",
      `session=${await signSession("u1", "y".repeat(40), NOW)}`,
    ]) {
      const { body, calls } = await me([row()], cookie);
      expect(body).toEqual({ user: null, vapidPublicKey: null });
      expect(calls).toHaveLength(0);
    }
  });

  it("is logged out for a missing, deleted or banned account (same as getCurrentUser)", async () => {
    const token = await signSession("u1", SECRET, NOW);
    const cases: MeRow[][] = [
      [],
      [row({ deletedAt: "2026-11-01T00:00:00Z" })],
      [row({ bannedAt: new Date("2026-11-01T00:00:00Z") })],
      [row({ bannedAt: "2026-11-01T00:00:00Z", bannedUntil: "2026-12-31T00:00:00Z" })],
    ];
    for (const rows of cases) {
      const { body, setCookie } = await me(rows, `session=${token}`);
      expect(body.user).toBeNull();
      expect(setCookie).toBeNull();
    }
    // A ban that has ended no longer counts.
    const ended = await me(
      [row({ bannedAt: "2026-10-01T00:00:00Z", bannedUntil: "2026-11-01T00:00:00Z" })],
      `session=${token}`,
    );
    expect(ended.body.user?.id).toBe("u1");
  });

  it("reads cookies like a browser sends them", () => {
    expect(readCookie("a=1; session=abc; c=3", "session")).toBe("abc");
    expect(readCookie("xsession=abc", "session")).toBeUndefined();
    expect(readCookie(null, "session")).toBeUndefined();
  });
});

describe("POST /api/auth/logout in the Worker", () => {
  const h = (o: Record<string, string>) => new Headers(o);

  it("clears the session cookie for a same-origin request", async () => {
    const res = logoutLane(h({ host: "capitalesports.in", origin: "https://capitalesports.in" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("set-cookie")).toBe(
      "session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
  });

  it("blocks cross-site requests like assertSameOrigin", async () => {
    const res = logoutLane(h({ host: "capitalesports.in", origin: "https://evil.example" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      ok: false,
      code: "FORBIDDEN",
      error: "Cross-site request blocked.",
    });
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(isSameOrigin(h({ host: "capitalesports.in" }))).toBe(false);
    expect(
      isSameOrigin(h({ host: "capitalesports.in", referer: "https://capitalesports.in/profile" })),
    ).toBe(true);
    expect(isSameOrigin(h({ host: "capitalesports.in", origin: "not a url" }))).toBe(false);
  });
});
