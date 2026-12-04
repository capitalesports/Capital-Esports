import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/server/auth/session";
import { secureCookies, sessionSecret } from "@/server/env";
import { vapidPublicKey } from "@/server/providers/notification-channels";
import { unreadCount } from "@/server/services/inbox";
import type { MeResponse } from "@/lib/me";
import {
  SESSION_COOKIE,
  sessionCookieOptions,
  shouldRollSession,
  signSession,
  verifySession,
} from "@/lib/session-token";

export const dynamic = "force-dynamic";

const PRIVATE = { "Cache-Control": "private, no-store, max-age=0" };

/**
 * The logged-in visitor for the site header. Pages are served from the edge cache with a logged-out
 * header (worker.ts), and the browser fills in the account menu from here. Also re-issues the session
 * cookie once a day (rolling 7 days), as proxy.ts does for rendered pages, since cached pages never
 * reach the proxy.
 */
export async function GET() {
  const user = await getCurrentUser();
  if (!user)
    return NextResponse.json({ user: null, vapidPublicKey: null } satisfies MeResponse, {
      headers: PRIVATE,
    });
  const body: MeResponse = {
    user: {
      id: user.id,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      role: user.role,
      unread: await unreadCount(user.id),
      pushOptIn: user.pushOptIn,
      staff: !!user.staffPermissions,
    },
    vapidPublicKey: vapidPublicKey(),
  };
  const res = NextResponse.json(body, { headers: PRIVATE });
  const secret = sessionSecret();
  const claims = await verifySession((await cookies()).get(SESSION_COOKIE)?.value, secret);
  if (claims && shouldRollSession(claims)) {
    res.cookies.set(
      SESSION_COOKIE,
      await signSession(claims.userId, secret),
      sessionCookieOptions(secureCookies()),
    );
  }
  return res;
}
