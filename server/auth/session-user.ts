import "server-only";
import { db } from "@/server/db";
import { secureCookies, sessionSecret } from "@/server/env";
import { isAccountBanned } from "@/lib/bans";
import {
  isAccessActive,
  normalizePermissions,
  type StaffPermissions,
} from "@/lib/staff-permissions";
import type { Actor } from "@/lib/roles";
import {
  SESSION_COOKIE,
  sessionCookieOptions,
  signSession,
  verifySession,
} from "@/lib/session-token";

/**
 * Session user and session cookie without Next.js (no next/headers): used by server/auth/session.ts
 * and by the Worker lanes, which read the cookie from the request themselves (DECISIONS M80).
 */

export async function issueSessionCookie(
  userId: string,
): Promise<{ name: string; value: string; options: ReturnType<typeof sessionCookieOptions> }> {
  return {
    name: SESSION_COOKIE,
    value: await signSession(userId, sessionSecret()),
    options: sessionCookieOptions(secureCookies()),
  };
}

const sessionUserSelect = {
  id: true,
  phone: true,
  displayName: true,
  dateOfBirth: true,
  avatarUrl: true,
  role: true,
  strikes: true,
  bannedAt: true,
  bannedUntil: true,
  banReason: true,
  registrationBlockedUntil: true,
  deletedAt: true,
  email: true,
  emailVerifiedAt: true,
  emailOptIn: true,
  pushOptIn: true,
  gameProfiles: { select: { id: true, game: true, gameId: true, ign: true, region: true } },
  staffAccess: { select: { permissions: true, expiresAt: true, lastSeenAt: true } },
} as const;

type LoadedUser = NonNullable<Awaited<ReturnType<typeof loadUser>>>;

export type SessionUser = Omit<LoadedUser, "staffAccess"> & {
  /**
   * Admin sections a player account was given (DECISIONS M82), or null: no access, access expired,
   * or an owner/moderator (whose access comes from the role). Read fresh on every request, so a
   * removal applies to the next request.
   */
  staffPermissions: StaffPermissions | null;
  /** When the staff member last opened the admin panel (for throttling the update). */
  staffLastSeenAt: Date | null;
};

function loadUser(id: string) {
  return db.user.findUnique({ where: { id }, select: sessionUserSelect });
}

function withStaff(user: LoadedUser, now = new Date()): SessionUser {
  const { staffAccess, ...rest } = user;
  const active =
    rest.role === "PLAYER" && staffAccess && isAccessActive(staffAccess.expiresAt, now);
  const permissions = active ? normalizePermissions(staffAccess.permissions) : null;
  return {
    ...rest,
    staffPermissions: permissions && Object.keys(permissions).length ? permissions : null,
    staffLastSeenAt: active ? staffAccess.lastSeenAt : null,
  };
}

/**
 * The user behind a session token, or null for a missing/invalid token or a deleted or banned
 * account. Reloaded from the DB every time so bans, merges and role changes apply immediately.
 */
export async function userFromSessionToken(
  token: string | undefined | null,
): Promise<SessionUser | null> {
  const claims = await verifySession(token, sessionSecret());
  if (!claims) return null;
  const user = await loadUser(claims.userId);
  if (!user || user.deletedAt || isAccountBanned(user)) return null;
  return withStaff(user);
}

export function toActor(user: Pick<SessionUser, "id" | "role">): Actor {
  return { id: user.id, role: user.role };
}

export { SESSION_COOKIE };
