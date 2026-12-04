import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { signSession, SESSION_COOKIE } from "@/lib/session-token";
import { STAFF_PRESETS, STAFF_SECTIONS, type StaffPermissions } from "@/lib/staff-permissions";
import { createUser, resetDb, testDb } from "../helpers/db";

/**
 * Staff access (DECISIONS M82), enforced on the server: drives the real guards, services, every
 * admin server action and the CSV export routes with a staff member's session cookie.
 */

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    delete: (name: string) => jar.delete(name),
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
  unstable_rethrow: () => undefined,
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined }));
// React's cache() dedupes per request; in tests we want a fresh read each call.
vi.mock("react", async (orig) => ({
  ...(await orig<typeof import("react")>()),
  cache: <T>(fn: T) => fn,
}));

const guards = await import("@/server/auth/guards");
const staffService = await import("@/server/services/staff-access");

const ROOT = path.resolve(import.meta.dirname, "../..");
const viewer = STAFF_PRESETS.find((p) => p.id === "viewer")!.permissions;
const everythingView = Object.fromEntries(
  STAFF_SECTIONS.map((s) => [s.key, "view"]),
) as StaffPermissions;

async function loginAs(userId: string) {
  jar.set(SESSION_COOKIE, await signSession(userId, process.env.SESSION_SECRET!));
}

async function grant(
  userId: string,
  ownerId: string,
  permissions: StaffPermissions,
  expiresAt?: Date,
) {
  await testDb().staffAccess.upsert({
    where: { userId },
    create: { userId, permissions, grantedById: ownerId, expiresAt: expiresAt ?? null },
    update: { permissions, expiresAt: expiresAt ?? null },
  });
}

/** Every exported server action under app/admin. */
async function adminActions(): Promise<
  { file: string; name: string; fn: (...a: unknown[]) => unknown }[]
> {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const p = path.join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n === "actions.ts") files.push(p);
    }
  };
  walk(path.join(ROOT, "app/admin"));
  const out = [];
  for (const file of files) {
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    for (const [name, fn] of Object.entries(mod)) {
      if (typeof fn === "function") {
        out.push({ file: path.relative(ROOT, file), name, fn: fn as (...a: unknown[]) => unknown });
      }
    }
  }
  return out;
}

async function outcome(call: () => unknown): Promise<string> {
  try {
    const r = (await call()) as { ok?: boolean; code?: string } | undefined;
    return r && r.ok === false ? String(r.code) : "OK";
  } catch (e) {
    return (e as { code?: string; message?: string }).code ?? String((e as Error).message);
  }
}

let owner: { id: string };
beforeEach(async () => {
  jar.clear();
  await resetDb();
  owner = await createUser({ role: "ADMIN", email: "owner@example.com" });
});

describe("a view-only staff member can't change anything", () => {
  it("gets 403 (FORBIDDEN) from every admin write action, and nothing is written", async () => {
    const staff = await createUser({ displayName: "Viewer", email: "viewer@example.com" });
    // View on every section: still not one write allowed.
    await grant(staff.id, owner.id, everythingView);
    await loginAs(staff.id);
    const actions = await adminActions();
    expect(actions.length).toBeGreaterThanOrEqual(66);
    const auditBefore = await testDb().auditLog.count();
    const results: string[] = [];
    for (const a of actions) {
      results.push(`${a.file} › ${a.name}: ${await outcome(() => a.fn(new FormData()))}`);
    }
    for (const r of results) expect(r).toMatch(/: FORBIDDEN$/);
    expect(await testDb().auditLog.count()).toBe(auditBefore);
  });

  it("gets 403 from the CSV export routes it has no access to", async () => {
    const staff = await createUser();
    await grant(staff.id, owner.id, viewer);
    await loginAs(staff.id);
    const routes = [
      ["../../app/admin/audit/export/route", {}],
      ["../../app/admin/payouts/export/route", {}],
      ["../../app/admin/referrals/export/route", {}],
      ["../../app/admin/seasons/[id]/export/route", { params: Promise.resolve({ id: "x" }) }],
    ] as const;
    for (const [mod, ctx] of routes) {
      const { GET } = (await import(mod)) as { GET: (r: Request, c: unknown) => Promise<Response> };
      const res = await GET(new Request("https://capitalesports.in/admin/x/export"), ctx);
      expect(res.status, mod).toBe(403);
    }
  });

  it("opens only its sections; create/edit pages, other sections and Staff access are 404s", async () => {
    const staff = await createUser();
    await grant(staff.id, owner.id, viewer);
    await loginAs(staff.id);
    for (const p of [
      "/admin",
      "/admin/matches",
      "/admin/matches/abc",
      "/admin/teams/t1",
      "/admin/results",
      "/admin/tournaments/x",
    ]) {
      const user = await guards.requireStaffPage(p);
      expect(user.staffPermissions, p).toEqual(viewer);
    }
    for (const p of [
      "/admin/matches/new",
      "/admin/matches/abc/edit",
      "/admin/users",
      "/admin/payments",
      "/admin/audit",
      "/admin/staff",
      "/admin/reports",
    ]) {
      await expect(guards.requireStaffPage(p), p).rejects.toThrow("NEXT_NOT_FOUND");
    }
    await expect(guards.requireOwnerPage("/admin/staff")).rejects.toThrow("NEXT_NOT_FOUND");
    // The owner list shows when they were last in the admin panel.
    expect(
      (await testDb().staffAccess.findUniqueOrThrow({ where: { userId: staff.id } })).lastSeenAt,
    ).not.toBeNull();
  });
});

describe("edit access, removal and expiry", () => {
  it("edit on a section passes that section only, as the role the action needs, and is audited", async () => {
    const staff = await createUser();
    await grant(staff.id, owner.id, { matches: "edit", teams: "view" });
    await loginAs(staff.id);
    expect(await guards.requireAdmin("matches")).toEqual({ id: staff.id, role: "ADMIN" });
    expect(await guards.requireModerator("matches")).toEqual({ id: staff.id, role: "MODERATOR" });
    await expect(guards.requireAdmin("teams")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(guards.requireAdmin("users")).rejects.toMatchObject({ code: "FORBIDDEN" });
    // No section named = denied for staff.
    await expect(guards.requireAdmin()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(guards.requireOwner()).rejects.toMatchObject({ code: "FORBIDDEN" });
    const audit = await testDb().auditLog.findMany({ where: { actorId: staff.id } });
    expect(audit.map((a) => [a.action, a.entityId])).toEqual([
      ["staff.write", "matches"],
      ["staff.write", "matches"],
    ]);
  });

  it("removal and expiry apply to the very next request", async () => {
    const staff = await createUser();
    await grant(staff.id, owner.id, { matches: "edit" });
    await loginAs(staff.id);
    await expect(guards.requireAdmin("matches")).resolves.toMatchObject({ role: "ADMIN" });
    await testDb().staffAccess.delete({ where: { userId: staff.id } });
    await expect(guards.requireAdmin("matches")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(guards.requireStaffPage("/admin")).rejects.toThrow("NEXT_NOT_FOUND");

    await grant(staff.id, owner.id, { matches: "edit" }, new Date(Date.now() - 1000));
    await expect(guards.requireAdmin("matches")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(guards.requireStaffPage("/admin/matches")).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("owners and moderators pass exactly as before", async () => {
    await loginAs(owner.id);
    expect(await guards.requireAdmin("matches")).toEqual({ id: owner.id, role: "ADMIN" });
    expect(await guards.requireAdmin()).toEqual({ id: owner.id, role: "ADMIN" });
    expect(await guards.requireOwner()).toEqual({ id: owner.id, role: "ADMIN" });
    expect((await guards.requireStaffPage("/admin/staff")).role).toBe("ADMIN");
    const mod = await createUser({ role: "MODERATOR" });
    await loginAs(mod.id);
    expect(await guards.requireModerator("matches")).toEqual({ id: mod.id, role: "MODERATOR" });
    await expect(guards.requireAdmin("matches")).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Admins only.",
    });
    await expect(guards.requireStaffPage("/admin/staff")).rejects.toThrow("NEXT_NOT_FOUND");
    // Nobody gets staff-audit rows for ordinary owner/moderator calls.
    expect(await testDb().auditLog.count({ where: { action: "staff.write" } })).toBe(0);
  });

  it("staff with Users edit can't touch owner or moderator accounts, change roles or merge", async () => {
    const staff = await createUser();
    await grant(staff.id, owner.id, { users: "edit" });
    await loginAs(staff.id);
    const users = await import("@/app/admin/users/actions");
    expect(
      await users.banUserAction({ userId: owner.id, reason: "Taking over the site" }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await users.setUserRoleAction({ userId: staff.id, role: "ADMIN" })).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
    const victim = await createUser();
    expect(
      await users.mergeUsersAction({ primaryId: staff.id, duplicateId: victim.id }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(
      (await testDb().user.findUniqueOrThrow({ where: { id: owner.id } })).bannedAt,
    ).toBeNull();
    expect((await testDb().user.findUniqueOrThrow({ where: { id: staff.id } })).role).toBe(
      "PLAYER",
    );
    // A player account is fine.
    expect(
      await users.banUserAction({ userId: victim.id, reason: "Cheating in lobbies" }),
    ).toMatchObject({ ok: true });
  });
});

describe("managing staff access (owner only)", () => {
  const ownerActor = () => ({ id: owner.id, role: "ADMIN" as const });

  it("grants, changes and removes access, each in the audit log with who did it", async () => {
    const p = await createUser({ displayName: "Asha", email: "asha@example.com" });
    expect(await staffService.searchStaffCandidates(ownerActor(), { query: "asha@" })).toEqual([
      { id: p.id, displayName: "Asha", email: "asha@example.com", hasAccess: false },
    ]);
    await staffService.saveStaffAccess(ownerActor(), {
      userId: p.id,
      permissions: viewer,
      expiresAt: "",
    });
    await staffService.saveStaffAccess(ownerActor(), {
      userId: p.id,
      permissions: { ...viewer, teams: "edit" },
      expiresAt: "2099-01-01T10:00",
    });
    const [row] = await staffService.listStaff(ownerActor());
    expect(row).toMatchObject({
      userId: p.id,
      active: true,
      permissions: { ...viewer, teams: "edit" },
    });
    expect(row!.expiresAt?.toISOString()).toBe("2099-01-01T04:30:00.000Z");
    await staffService.removeStaffAccess(ownerActor(), { userId: p.id });
    expect(await testDb().staffAccess.count()).toBe(0);
    const audit = await testDb().auditLog.findMany({
      where: { entityId: p.id },
      orderBy: { createdAt: "asc" },
    });
    expect(audit.map((a) => [a.action, a.actorId])).toEqual([
      ["staff.grant", owner.id],
      ["staff.update", owner.id],
      ["staff.remove", owner.id],
    ]);
  });

  it("validates: some section, a future expiry, player accounts only, not yourself", async () => {
    const p = await createUser();
    const mod = await createUser({ role: "MODERATOR" });
    await expect(
      staffService.saveStaffAccess(ownerActor(), { userId: p.id, permissions: {} }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      staffService.saveStaffAccess(ownerActor(), { userId: p.id, permissions: { staff: "edit" } }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      staffService.saveStaffAccess(ownerActor(), {
        userId: p.id,
        permissions: viewer,
        expiresAt: "2000-01-01T10:00",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      staffService.saveStaffAccess(ownerActor(), { userId: mod.id, permissions: viewer }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      staffService.saveStaffAccess(ownerActor(), { userId: owner.id, permissions: viewer }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      staffService.removeStaffAccess(ownerActor(), { userId: p.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses everyone but the owner, even a staff member with full access", async () => {
    const staff = await createUser();
    await grant(staff.id, owner.id, STAFF_PRESETS.find((x) => x.id === "full")!.permissions);
    const target = await createUser();
    // The actor a staff guard hands out says ADMIN: the database says otherwise.
    const elevated = { id: staff.id, role: "ADMIN" as const };
    await expect(
      staffService.saveStaffAccess(elevated, { userId: target.id, permissions: viewer }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(staffService.listStaff(elevated)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      staffService.saveStaffAccess(
        { id: target.id, role: "PLAYER" },
        { userId: target.id, permissions: viewer },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await loginAs(staff.id);
    const actions = await import("@/app/admin/staff/actions");
    expect(
      await actions.saveStaffAccessAction({ userId: target.id, permissions: viewer }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await actions.removeStaffAccessAction({ userId: staff.id })).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
  });
});
