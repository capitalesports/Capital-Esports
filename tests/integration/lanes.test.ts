import { beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "@/lib/password-hash";
import { signSession } from "@/lib/session-token";
import { passwordLogin, signupStart } from "@/server/lanes/auth";
import { internalLane, internalToken, INTERNAL_TOKEN_HEADER } from "@/server/lanes/internal";
import { registrationLane } from "@/server/lanes/registration";
import { createTournament } from "@/server/services/tournaments";
import { addDays, utcToIstInput } from "@/lib/time";
import { createMatch, createPlayer, createUser, resetDb, testDb } from "../helpers/db";

/**
 * The Worker lanes (DECISIONS M80) run the app's services without Next.js. These drive them with
 * plain Requests, as worker.ts does, and check they answer like the server actions / route handlers.
 */

const SECRET = process.env.SESSION_SECRET!;
const ORIGIN = "https://capitalesports.in";

async function post(path: string, body: unknown, opts: { userId?: string; origin?: string } = {}) {
  const headers: Record<string, string> = {
    host: "capitalesports.in",
    origin: opts.origin ?? ORIGIN,
    "content-type": "application/json",
  };
  if (opts.userId) headers.cookie = `session=${await signSession(opts.userId, SECRET)}`;
  return new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

let adminId: string;
beforeEach(async () => {
  await resetDb();
  adminId = (await createUser({ role: "ADMIN" })).id;
});

describe("POST /api/registration (server/lanes/registration.ts)", () => {
  it("registers, waitlists when full and cancels, with the server actions' results and messages", async () => {
    const m = await createMatch(adminId, { maxSlots: 1, capped: true });
    const [a, b] = await Promise.all([createPlayer(), createPlayer()]);

    const first = await registrationLane(
      await post(
        "/api/registration",
        { op: "register", input: { matchId: m.id } },
        { userId: a.id },
      ),
    );
    expect(first.headers.get("cache-control")).toContain("no-store");
    expect(await first.json()).toMatchObject({ ok: true, data: { status: "CONFIRMED" } });

    const second = await registrationLane(
      await post(
        "/api/registration",
        { op: "register", input: { matchId: m.id } },
        { userId: b.id },
      ),
    );
    expect(await second.json()).toMatchObject({ ok: true, data: { status: "WAITLISTED" } });

    const cancel = await registrationLane(
      await post("/api/registration", { op: "cancel", input: { matchId: m.id } }, { userId: a.id }),
    );
    expect(await cancel.json()).toEqual({ ok: true, message: "Registration cancelled" });
    // The waitlist moves up exactly as with the server action.
    expect(
      (
        await testDb().registration.findUniqueOrThrow({
          where: { matchId_userId: { matchId: m.id, userId: b.id } },
        })
      ).status,
    ).toBe("CONFIRMED");
  });

  it("refuses logged-out, cross-site, unknown and invalid requests like the actions", async () => {
    const m = await createMatch(adminId, { maxSlots: 4, capped: true });
    const p = await createPlayer();
    const anon = await registrationLane(
      await post("/api/registration", { op: "register", input: { matchId: m.id } }),
    );
    expect(await anon.json()).toMatchObject({ ok: false, code: "UNAUTHENTICATED" });
    const cross = await registrationLane(
      await post(
        "/api/registration",
        { op: "register", input: { matchId: m.id } },
        { userId: p.id, origin: "https://evil.example" },
      ),
    );
    expect(await cross.json()).toMatchObject({ ok: false, code: "FORBIDDEN" });
    const unknown = await registrationLane(
      await post("/api/registration", { op: "delete-everything", input: {} }, { userId: p.id }),
    );
    expect(await unknown.json()).toMatchObject({ ok: false, code: "VALIDATION" });
    const invalid = await registrationLane(
      await post(
        "/api/registration",
        { op: "respond", input: { matchId: m.id, accept: "yes" } },
        { userId: p.id },
      ),
    );
    expect(await invalid.json()).toMatchObject({ ok: false, code: "VALIDATION" });
    expect(await testDb().registration.count()).toBe(0);
  });
});

describe("POST /api/registration op substitutes (DECISIONS M84; also the Android app's API)", () => {
  it("the captain sets a sub before the deadline; anyone else gets FORBIDDEN; after it, CONFLICT", async () => {
    const t = await createTournament(
      { id: adminId, role: "ADMIN" },
      {
        game: "BGMI",
        mode: "SQUAD",
        title: "Lane Cup",
        startsAt: `${utcToIstInput(addDays(new Date(), 3)).slice(0, 10)}T20:00`,
        prizePool: "0",
      },
    );
    const captain = await createPlayer("BGMI");
    const players = [1, 2, 3].map((i) => ({ gameId: String(82000000 + i), ign: `Lane ${i}` }));
    const reg = await registrationLane(
      await post(
        "/api/registration",
        { op: "register", input: { matchId: t.entryMatchId, teamName: "Lane Team", players } },
        { userId: captain.id },
      ),
    );
    expect(await reg.json()).toMatchObject({ ok: true, data: { status: "CONFIRMED" } });
    const sub = await createPlayer("BGMI");
    const p = await testDb().gameProfile.findFirstOrThrow({ where: { userId: sub.id } });
    const body = {
      op: "substitutes",
      input: { matchId: t.entryMatchId, substitutes: [{ gameId: p.gameId, ign: p.ign }] },
    };
    const ok = await registrationLane(
      await post("/api/registration", body, { userId: captain.id }),
    );
    expect(await ok.json()).toMatchObject({ ok: true, message: "Substitutes saved" });
    const other = await createPlayer("BGMI");
    const denied = await registrationLane(
      await post("/api/registration", body, { userId: other.id }),
    );
    expect(await denied.json()).toMatchObject({ ok: false, code: "FORBIDDEN" });
    await testDb().match.update({
      where: { id: t.entryMatchId! },
      data: { status: "REGISTRATION_CLOSED" },
    });
    const late = await registrationLane(
      await post("/api/registration", body, { userId: captain.id }),
    );
    expect(await late.json()).toMatchObject({ ok: false, code: "CONFLICT" });
  });
});

describe("POST /api/auth/password (server/lanes/auth.ts)", () => {
  async function staffWithPassword(passwordHash: string) {
    const u = await createUser({ role: "ADMIN", email: "boss@example.com" });
    await testDb().user.update({ where: { id: u.id }, data: { passwordHash } });
    return u;
  }

  it("logs in and sets the session cookie like the Next.js route did", async () => {
    const u = await staffWithPassword(await hashPassword("Staff%Pass123"));
    const res = await passwordLogin(
      await post("/api/auth/password", { email: "boss@example.com", password: "Staff%Pass123" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, isNew: false, needsProfile: expect.any(Boolean) });
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(
      /^session=[\w-]+\.[\w-]+\.[\w-]+; Path=\/; Expires=.+; Max-Age=604800; HttpOnly; SameSite=lax$/,
    );
    expect(u.id).toBeTruthy();
  });

  it("answers a wrong password with the same 400 as before", async () => {
    await staffWithPassword(await hashPassword("Staff%Pass123"));
    const res = await passwordLogin(
      await post("/api/auth/password", { email: "boss@example.com", password: "nope-nope" }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, code: "VALIDATION" });
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("uses the out-of-band legacy check for scrypt hashes and explains a failed one (M80)", async () => {
    await staffWithPassword("scrypt$16384$8$1$c2FsdA==$aGFzaA==");
    const seen: string[] = [];
    const res = await passwordLogin(
      await post("/api/auth/password", { email: "boss@example.com", password: "Staff%Pass123" }),
      {
        verifyLegacyPassword: async (_pw, stored) => {
          seen.push(stored);
          const { AppError } = await import("@/server/errors");
          throw new AppError("UNAVAILABLE", "Use “Forgot password?”", {
            password: ["Use “Forgot password?”"],
          });
        },
      },
    );
    expect(seen).toEqual(["scrypt$16384$8$1$c2FsdA==$aGFzaA=="]);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      ok: false,
      code: "UNAVAILABLE",
      error: "Use “Forgot password?”",
    });
  });

  it("blocks cross-site sign-ups", async () => {
    const res = await signupStart(
      await post("/api/auth/signup", {}, { origin: "https://evil.example" }),
    );
    expect(res.status).toBe(403);
  });
});

describe("internal lane (reached only through the Worker's own binding)", () => {
  it("refuses requests without the right token and checks a legacy hash with it", async () => {
    const req = (token: string, body: unknown) =>
      new Request("https://internal.invalid/__internal/scrypt", {
        method: "POST",
        headers: { [INTERNAL_TOKEN_HEADER]: token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await internalLane(req("wrong", {}), SECRET)).status).toBe(404);
    expect((await internalLane(req(await internalToken(SECRET), {}), "short")).status).toBe(404);
    const token = await internalToken(SECRET);
    expect(token).not.toContain(SECRET);
    const notScrypt = await internalLane(
      req(token, { password: "x", stored: "pbkdf2-sha256$1$a$b" }),
      SECRET,
    );
    expect(notScrypt.status).toBe(400);
    const { randomBytes, scryptSync } = await import("node:crypto");
    const salt = randomBytes(16);
    const key = scryptSync("Old%Pass1", salt, 64, {
      N: 16384,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    const stored = ["scrypt", 16384, 8, 1, salt.toString("base64"), key.toString("base64")].join(
      "$",
    );
    expect(
      await (await internalLane(req(token, { password: "Old%Pass1", stored }), SECRET)).json(),
    ).toEqual({ ok: true, match: true });
    expect(
      await (await internalLane(req(token, { password: "wrong", stored }), SECRET)).json(),
    ).toEqual({ ok: true, match: false });
  });
});
