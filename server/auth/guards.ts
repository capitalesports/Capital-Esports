import "server-only";
import { notFound, redirect } from "next/navigation";
import { canAccessAdminPath } from "@/lib/admin-nav";
import { assertAdmin, assertModerator, assertUser, hasRole, type Actor } from "@/lib/roles";
import {
  can,
  STAFF_ACCESS_HREF,
  staffCanOpen,
  type StaffSectionKey,
} from "@/lib/staff-permissions";
import { writeAudit } from "@/server/audit";
import { db } from "@/server/db";
import { AppError } from "@/server/errors";
import { getCurrentUser, toActor, type SessionUser } from "./session";

/**
 * Guards for server actions and route handlers. Each throws an AppError
 * (UNAUTHENTICATED / FORBIDDEN) that the action wrapper turns into a response.
 *
 * Staff access (DECISIONS M82): admin actions name their section, e.g. requireAdmin("matches").
 * Owners (ADMIN) and moderators pass exactly as before. A staff member (a player account with
 * granted sections) passes only with "edit" on that section; the actor handed to the service then
 * carries the role the action requires, so the service's own checks apply unchanged. No section
 * (or one the staff member lacks) = denied.
 */

export async function requireUser(): Promise<Actor> {
  const user = await getCurrentUser();
  return assertUser(user ? toActor(user) : null);
}

const STAFF_DENIED = "You don't have permission to change this. Ask the site owner for access.";

async function sectionWriter(
  min: "MODERATOR" | "ADMIN",
  section: StaffSectionKey | undefined,
): Promise<Actor> {
  const user = await getCurrentUser();
  const actor = user ? toActor(user) : null;
  if (user && section && !hasRole(actor, min) && can(user.staffPermissions, section, "edit")) {
    // Every write a staff member makes is recorded with who made it (owners' and moderators'
    // writes are audited by the services as before).
    await writeAudit(db, {
      actorId: user.id,
      action: "staff.write",
      entityType: "AdminSection",
      entityId: section,
      before: null,
      after: { section, as: min },
    });
    return { id: user.id, role: min };
  }
  if (user?.staffPermissions && !hasRole(actor, min)) throw new AppError("FORBIDDEN", STAFF_DENIED);
  return min === "ADMIN" ? assertAdmin(actor) : assertModerator(actor);
}

/** Moderator-level action in an admin section (staff: needs edit on `section`). */
export function requireModerator(section?: StaffSectionKey): Promise<Actor> {
  return sectionWriter("MODERATOR", section);
}

/** Admin-level action in an admin section (staff: needs edit on `section`). */
export function requireAdmin(section?: StaffSectionKey): Promise<Actor> {
  return sectionWriter("ADMIN", section);
}

/**
 * Read-only admin route (CSV exports): owners as before; staff with view on `section` read as an
 * admin would. Never use for anything that writes.
 */
export async function requireSectionReader(
  section: StaffSectionKey,
  /** Further sections staff also need to view (e.g. payments, for amounts in the file). */
  also: StaffSectionKey[] = [],
): Promise<Actor> {
  const user = await getCurrentUser();
  const actor = user ? toActor(user) : null;
  if (
    user &&
    !hasRole(actor, "ADMIN") &&
    [section, ...also].every((s) => can(user.staffPermissions, s, "view"))
  ) {
    return { id: user.id, role: "ADMIN" };
  }
  if (user?.staffPermissions) throw new AppError("FORBIDDEN", STAFF_DENIED);
  return assertAdmin(actor);
}

/** The owner (role ADMIN in the database): staff management, role changes, account merges. */
export async function requireOwner(): Promise<Actor> {
  const user = await getCurrentUser();
  const actor = user ? toActor(user) : null;
  if (user?.staffPermissions) throw new AppError("FORBIDDEN", "Only the site owner can do this.");
  return assertAdmin(actor);
}

/** For pages: redirect to /login (with returnTo) when logged out. */
export async function requirePageUser(returnTo: string): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (!user) redirect(`/login?returnTo=${encodeURIComponent(returnTo)}`);
  return user;
}

/** Staff opening the admin panel: remember it for the owner's list, at most every 5 minutes. */
async function touchStaffSeen(user: SessionUser): Promise<void> {
  const now = Date.now();
  if (user.staffLastSeenAt && now - user.staffLastSeenAt.getTime() < 5 * 60_000) return;
  await db.staffAccess
    .update({ where: { userId: user.id }, data: { lastSeenAt: new Date(now) } })
    .catch(() => undefined);
}

/**
 * For admin pages: staff only, moderators only in their sections, staff members only in the
 * sections (and levels) granted to them; everyone else 404s.
 *
 * Staff members get the page rendered with an elevated role, so the page's reads work as for an
 * owner (ADMIN) or, on the dashboard, a moderator (no money figures). That never grants a write:
 * every action re-checks the staff member's own permissions, and the admin layout disables edit
 * controls in sections they may only view.
 */
export async function requireStaffPage(pathname: string): Promise<SessionUser> {
  const user = await requirePageUser(pathname);
  if (user.role !== "PLAYER") {
    if (!canAccessAdminPath(user.role, pathname)) notFound();
    if (pathname.startsWith(STAFF_ACCESS_HREF) && user.role !== "ADMIN") notFound();
    return user;
  }
  const perms = user.staffPermissions;
  if (!perms || pathname.startsWith(STAFF_ACCESS_HREF) || !staffCanOpen(perms, pathname)) {
    notFound();
  }
  await touchStaffSeen(user);
  const dashboard = pathname === "/admin" || pathname === "/admin/";
  return { ...user, role: dashboard ? "MODERATOR" : "ADMIN" };
}

/** The owner-only Staff access page. */
export async function requireOwnerPage(pathname: string): Promise<SessionUser> {
  const user = await requirePageUser(pathname);
  if (user.role !== "ADMIN") notFound();
  return user;
}
