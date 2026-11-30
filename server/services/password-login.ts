import "server-only";
import { z } from "zod";
import { db } from "@/server/db";
import { AppError } from "@/server/errors";
import { enforceRateLimit } from "@/server/rate-limit";
import { parseInput } from "@/server/validation";
import { normalizeEmail } from "@/lib/input-rules";
import {
  DECOY_PASSWORD_HASH,
  hashPassword,
  needsRehash,
  PASSWORD_RULES,
  passwordHashScheme,
  verifyPassword,
} from "@/lib/password-hash";
import { isProfileComplete } from "@/lib/profile";
import { assertAccountCanLogIn, assertPhoneNotBanned } from "./auth";

export const PASSWORD_RATE_LIMITS = {
  perIp: { limit: 20, windowSeconds: 15 * 60 },
  perEmail: { limit: 5, windowSeconds: 15 * 60 },
} as const;

const schema = z.object({
  email: z.string().max(254),
  password: z.string().min(1, "Enter your password").max(PASSWORD_RULES.max),
});

const WRONG = () =>
  new AppError(
    "VALIDATION",
    "Wrong email or password. Had an account before the relaunch? Please sign up again.",
    { password: ["Wrong email or password"] },
  );

/**
 * Email + password login (staff: DECISIONS M18; players who signed up with a password: M38). Only
 * accounts with a password and a verified email can use it; the answer is the same for an unknown
 * email, an account without a password and a wrong password.
 */
export async function loginWithPassword(
  input: unknown,
  ip: string,
  options: {
    /**
     * Checks a legacy scrypt hash (~28 ms of CPU). The Worker passes one that runs the check in a
     * separate invocation so the login itself stays within the Free plan's 10 ms (DECISIONS M80);
     * it throws an AppError when the check can't be done. Default: in-process.
     */
    verifyLegacy?: (password: string, stored: string) => Promise<boolean>;
  } = {},
): Promise<{ id: string; profileComplete: boolean }> {
  const { email: raw, password } = parseInput(schema, input);
  const email = normalizeEmail(raw);
  if (!email) throw WRONG();
  const rate = "Too many login attempts. Please wait 15 minutes and try again.";
  await enforceRateLimit(
    `password:ip:${ip}`,
    PASSWORD_RATE_LIMITS.perIp.limit,
    PASSWORD_RATE_LIMITS.perIp.windowSeconds,
    rate,
  );
  await enforceRateLimit(
    `password:${email}`,
    PASSWORD_RATE_LIMITS.perEmail.limit,
    PASSWORD_RATE_LIMITS.perEmail.windowSeconds,
    rate,
  );

  // Only the columns the checks below need (no game profiles: the result is just id + completeness).
  const user = await db.user.findUnique({
    where: { email },
    select: {
      id: true,
      phone: true,
      email: true,
      passwordHash: true,
      emailVerifiedAt: true,
      displayName: true,
      dateOfBirth: true,
      deletedAt: true,
      mergedIntoId: true,
      bannedAt: true,
      bannedUntil: true,
      banReason: true,
    },
  });
  const stored = user?.passwordHash && user.emailVerifiedAt ? user.passwordHash : null;
  const ok =
    stored && options.verifyLegacy && passwordHashScheme(stored) === "scrypt"
      ? await options.verifyLegacy(password, stored)
      : await verifyPassword(password, stored ?? DECOY_PASSWORD_HASH);
  if (!user || !stored || !ok) throw WRONG();

  await assertPhoneNotBanned(user.phone, user.email);
  assertAccountCanLogIn(user);
  // Legacy scrypt (or older iteration count): upgrade now that we know the password (M79). Only if
  // the stored value is still the one checked, so a concurrent password change is never overwritten.
  if (needsRehash(stored)) {
    await db.user.updateMany({
      where: { id: user.id, passwordHash: stored },
      data: { passwordHash: await hashPassword(password) },
    });
  }
  return { id: user.id, profileComplete: isProfileComplete(user) };
}
