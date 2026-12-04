/**
 * Requests worker.ts answers itself, without the Next.js app (DECISIONS M79): a Next.js route costs
 * 5–50 ms of CPU even warm, and Workers Free allows 10 ms. Same answers as the app's routes:
 * - GET /api/me (app/api/me/route.ts): every page view asks, logged in or not;
 * - POST /api/auth/logout (app/api/auth/logout/route.ts).
 * Pure: the database query is passed in (worker.ts uses Neon's HTTP driver), so this is unit-tested.
 */
import { isAccountBanned } from "./bans";
import type { MeResponse } from "./me";
import {
  SESSION_COOKIE,
  sessionCookieOptions,
  shouldRollSession,
  signSession,
  verifySession,
} from "./session-token";

/** The session user (same checks as getCurrentUser) and their unread count, in one round trip. */
export const ME_SQL = `SELECT u."id", u."displayName", u."avatarUrl", u."role", u."pushOptIn",
  u."deletedAt", u."bannedAt", u."bannedUntil",
  (SELECT count(*)::int FROM "Notification" n WHERE n."userId" = u."id" AND n."readAt" IS NULL) AS "unread",
  EXISTS (SELECT 1 FROM "StaffAccess" s WHERE s."userId" = u."id"
    AND (s."expiresAt" IS NULL OR s."expiresAt" > now()) AND s."permissions" <> '{}'::jsonb) AS "staff"
FROM "User" u WHERE u."id" = $1`;

export interface MeRow {
  id: string;
  displayName: string | null;
  avatarUrl: string | null;
  role: "PLAYER" | "MODERATOR" | "ADMIN";
  pushOptIn: boolean;
  deletedAt: Date | string | null;
  bannedAt: Date | string | null;
  bannedUntil: Date | string | null;
  unread: number | string;
  /** Has (unexpired) staff access (DECISIONS M82). */
  staff?: boolean;
}

export const ME_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
} as const;

const LOGGED_OUT: MeResponse = { user: null, vapidPublicKey: null };

/** A cookie's value from a Cookie header (undefined when absent). */
export function readCookie(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function sessionSetCookie(value: string, secure: boolean): string {
  const o = sessionCookieOptions(secure);
  return [
    `${SESSION_COOKIE}=${value}`,
    `Path=${o.path}`,
    `Max-Age=${o.maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(o.secure ? ["Secure"] : []),
  ].join("; ");
}

const date = (v: Date | string | null) => (v === null ? null : new Date(v));

/** GET /api/me: the header's account data, and a re-issued session cookie once a day. */
export async function meLane(options: {
  cookieHeader: string | null;
  secret: string;
  secure: boolean;
  vapidPublicKey: string | null;
  query: (sql: string, params: unknown[]) => Promise<MeRow[]>;
  now?: Date;
}): Promise<{ body: MeResponse; setCookie: string | null }> {
  const now = options.now ?? new Date();
  const claims = await verifySession(
    readCookie(options.cookieHeader, SESSION_COOKIE),
    options.secret,
    now,
  );
  if (!claims) return { body: LOGGED_OUT, setCookie: null };
  const [row] = await options.query(ME_SQL, [claims.userId]);
  if (
    !row ||
    row.deletedAt !== null ||
    isAccountBanned({ bannedAt: date(row.bannedAt), bannedUntil: date(row.bannedUntil) }, now)
  ) {
    return { body: LOGGED_OUT, setCookie: null };
  }
  const body: MeResponse = {
    user: {
      id: row.id,
      displayName: row.displayName,
      avatarUrl: row.avatarUrl,
      role: row.role,
      unread: Number(row.unread),
      pushOptIn: row.pushOptIn,
      staff: row.role === "PLAYER" && row.staff === true,
    },
    vapidPublicKey: options.vapidPublicKey,
  };
  const setCookie = shouldRollSession(claims, now)
    ? sessionSetCookie(await signSession(claims.userId, options.secret, now), options.secure)
    : null;
  return { body, setCookie };
}

/** Same CSRF rule as assertSameOrigin (server/http.ts): Origin (or Referer) host = request host. */
export function isSameOrigin(headers: Headers): boolean {
  const host = headers.get("x-forwarded-host") ?? headers.get("host");
  const origin = headers.get("origin") ?? headers.get("referer");
  if (!host || !origin) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** POST /api/auth/logout: clears the caller's session cookie (same-origin requests only). */
export function logoutLane(headers: Headers): Response {
  if (!isSameOrigin(headers)) {
    return Response.json(
      { ok: false, code: "FORBIDDEN", error: "Cross-site request blocked." },
      { status: 403, headers: { "X-Content-Type-Options": "nosniff" } },
    );
  }
  return Response.json(
    { ok: true },
    {
      headers: {
        "X-Content-Type-Options": "nosniff",
        "Set-Cookie": `${SESSION_COOKIE}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
      },
    },
  );
}
