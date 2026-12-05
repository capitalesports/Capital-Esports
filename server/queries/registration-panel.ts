import "server-only";
import type { RegistrationPanelState } from "@/components/match/registration-panel";
import type { SessionUser } from "@/server/auth/session";
import { paymentProvider, paymentsEnabled } from "@/server/env";
import { isTeamMode, playersPerSlot } from "@/lib/match-schema";
import { entryCap } from "@/lib/lobbies";
import {
  gameProfileFor,
  isGameProfileComplete,
  missingForRegistration,
  PROFILE_ITEMS,
} from "@/lib/profile";
import { BLOCK_MESSAGE, canCancelRegistration, registrationBlock } from "@/lib/registration-rules";
import { db } from "@/server/db";
import { referralRewardsFor } from "@/server/services/referrals";
import { FREE_SLOT_MAX_FEE_PAISE } from "@/lib/referral";
import { getMyTeamsForGame, getViewerEntry, waitlistRank, type PublicMatch } from "./matches";
import { substitutesEditableByCaptain, substitutesFor } from "@/server/services/registration";

async function pendingPayment(
  registrationId: string,
  status: string,
  userId: string,
  qrUrl: string | null,
) {
  if (status !== "PENDING_PAYMENT") return null;
  // Paid by the admin's UPI QR (M54): proof upload and its review status.
  const manual = await db.manualPayment.findUnique({
    where: { registrationId },
    select: { amountPaise: true, expiresAt: true, status: true, rejectReason: true },
  });
  if (manual) {
    const { available } =
      manual.amountPaise <= FREE_SLOT_MAX_FEE_PAISE && manual.status !== "SUBMITTED"
        ? await referralRewardsFor(db, userId)
        : { available: 0 };
    return {
      amountPaise: manual.amountPaise,
      expiresAt: manual.expiresAt.toISOString(),
      freeSlots: available,
      manual: {
        qrUrl,
        status: manual.status,
        rejectReason: manual.rejectReason,
      },
    };
  }
  const p = await db.payment.findUnique({
    where: { registrationId },
    select: { amountPaise: true, expiresAt: true },
  });
  if (!p) return null;
  // Referral reward (M52): free slots the player can spend instead of paying.
  const { available } =
    p.amountPaise <= FREE_SLOT_MAX_FEE_PAISE
      ? await referralRewardsFor(db, userId)
      : { available: 0 };
  return { amountPaise: p.amountPaise, expiresAt: p.expiresAt.toISOString(), freeSlots: available };
}

/** Which checkout the client opens: Razorpay, Cashfree sandbox/production, or the local test checkout. */
export function checkoutMode(): "sandbox" | "production" | "razorpay" | "stub" {
  const provider = paymentProvider();
  if (provider === "razorpay") return "razorpay";
  if (provider === "stub") return "stub";
  return process.env.CASHFREE_ENV === "production" ? "production" : "sandbox";
}

/**
 * The captain's substitutes box (DECISIONS M84): how many the tournament allows, the current ones
 * and whether the captain may still change them (until registration closes). Null: none allowed.
 */
async function captainSubstitutes(
  match: PublicMatch,
  registration: { members: { isSub: boolean; gameId: string | null; ign: string | null }[] },
  now: Date,
) {
  if (!isTeamMode(match.mode)) return null;
  const allowed = await substitutesFor(db, match);
  const current = registration.members
    .filter((m) => m.isSub)
    .map((m) => ({ gameId: m.gameId ?? "", ign: m.ign ?? "" }));
  if (!allowed && !current.length) return null;
  return {
    game: match.game,
    allowed,
    current,
    editable: substitutesEditableByCaptain(match, now),
  };
}

/** Work out what the registration box on a match page should show for this viewer. */
export async function buildPanelState(
  match: PublicMatch,
  user: SessionUser | null,
  returnTo: string,
  now = new Date(),
): Promise<RegistrationPanelState> {
  if (!user) return { kind: "ANON", loginHref: `/login?returnTo=${encodeURIComponent(returnTo)}` };

  const { registration, rosterSpot } = await getViewerEntry(match.id, user.id);
  const active = registration && registration.status !== "CANCELLED";
  if (active) {
    return {
      kind: "REGISTERED",
      status: registration.status as Exclude<typeof registration.status, "CANCELLED">,
      waitlistRank:
        registration.status === "WAITLISTED"
          ? await waitlistRank(match.id, registration.position)
          : null,
      canCancel: canCancelRegistration(match, now, registration.status !== "PENDING_PAYMENT"),
      teamName: registration.team?.name ?? registration.teamName ?? null,
      roster: registration.members.map((m) => ({
        name: m.ign ?? m.user?.displayName ?? "Player",
        // The registering captain is the team's IGL.
        igl: m.userId === registration.userId && !m.isSub,
        status: m.status,
        sub: m.isSub,
      })),
      substitutes: await captainSubstitutes(match, registration, now),
      payment: await pendingPayment(
        registration.id,
        registration.status,
        user.id,
        match.paymentQrUrl,
      ),
    };
  }
  if (rosterSpot && rosterSpot.registration.status !== "CANCELLED") {
    const captainName = rosterSpot.registration.user.displayName ?? "Your captain";
    const teamName =
      rosterSpot.registration.team?.name ?? rosterSpot.registration.teamName ?? "their team";
    if (rosterSpot.status === "INVITED" && rosterSpot.registration.status === "PENDING") {
      return { kind: "ROSTER_INVITE", captainName, teamName };
    }
    return {
      kind: "ON_ROSTER",
      captainName,
      teamName,
      registrationStatus: rosterSpot.registration.status,
    };
  }

  // Name, date of birth and email live on the profile; the game ID (and exact in-game name) is
  // asked for right in the panel.
  const onProfile = missingForRegistration(user, match.game).filter((m) =>
    (PROFILE_ITEMS as readonly string[]).includes(m),
  );
  if (onProfile.length)
    return {
      kind: "INCOMPLETE",
      profileHref: `/profile?returnTo=${encodeURIComponent(returnTo)}`,
      missing: onProfile,
    };
  // Whether registration is possible at all comes first; the player's own game ID (missing or
  // incomplete) is filled in inside the registration pop-up (DECISIONS M14).
  const block = registrationBlock(user, match, now, paymentsEnabled() || !!match.paymentQrUrl);
  if (block) return { kind: "UNAVAILABLE", message: BLOCK_MESSAGE[block] };

  const profile = gameProfileFor(user, match.game);
  const playingAs = {
    game: match.game,
    value: profile ? { gameId: profile.gameId, ign: profile.ign, region: profile.region } : null,
    complete: !!profile && isGameProfileComplete(profile),
  };

  // Open-entry scrims never fill (more lobbies open at close); capped matches waitlist when full.
  const cap = entryCap(match);
  const willWaitlist = cap !== null && match._count.registrations >= cap;
  if (!isTeamMode(match.mode)) return { kind: "SOLO", mode: match.mode, willWaitlist, playingAs };

  // A saved team can fill the roster in one tap (DECISIONS M17): teammates with a complete ID for
  // this game are ready; the rest are shown as missing. The registering player is the IGL.
  const teams = await getMyTeamsForGame(user.id, match.game);
  return {
    kind: "TEAM",
    mode: match.mode,
    size: playersPerSlot(match.game, match.mode),
    substitutes: await substitutesFor(db, match),
    willWaitlist,
    playingAs,
    createTeamHref: "/teams",
    teams: teams.map((t) => ({
      id: t.id,
      name: t.name,
      members: t.members
        .filter((m) => m.user.id !== user.id)
        .map((m) => {
          const p = m.user.gameProfiles[0];
          return {
            id: m.user.id,
            name: m.user.displayName ?? "Player",
            // The ID as the player types it (Valorant: the Riot ID as typed, kept in `ign`).
            gameId: p ? (match.game === "VALORANT" ? (p.ign ?? p.gameId) : p.gameId) : null,
            ign: p && match.game !== "VALORANT" ? p.ign : null,
            ready: !!p && isGameProfileComplete(p),
          };
        }),
    })),
  };
}
