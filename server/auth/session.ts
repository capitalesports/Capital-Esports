import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { SESSION_COOKIE } from "@/lib/session-token";
import { userFromSessionToken, type SessionUser } from "./session-user";

// Framework-free parts (also used by the Worker lanes) live in ./session-user.
export { issueSessionCookie, toActor, type SessionUser } from "./session-user";

/**
 * The logged-in user for this request, or null. Reloaded from the DB on every request
 * (deduplicated per render) so bans, merges and role changes apply immediately.
 */
export const getCurrentUser = cache(async (): Promise<SessionUser | null> =>
  userFromSessionToken((await cookies()).get(SESSION_COOKIE)?.value),
);
