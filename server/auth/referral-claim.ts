import "server-only";
import { deleteCookie, requestCookie } from "@/server/http-core";
import { claimReferral } from "@/server/services/referrals";
import { REFERRAL_COOKIE } from "@/lib/referral";

/**
 * Right after an account is created: credit it to the code in the referral cookie (from /r/CODE or
 * typed on the sign-up page). Returns the Set-Cookie value that drops the cookie once claimed, or
 * null. A referral problem never blocks the login. Framework-free (Worker lanes, DECISIONS M80).
 */
export async function claimReferralFromRequest(
  userId: string,
  headers: Headers,
): Promise<string | null> {
  try {
    const code = requestCookie(headers, REFERRAL_COOKIE);
    if (!code) return null;
    await claimReferral(userId, code);
    return deleteCookie(REFERRAL_COOKIE);
  } catch (e) {
    console.error("referral claim failed", e);
    return null;
  }
}
