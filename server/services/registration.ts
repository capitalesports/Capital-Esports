import "server-only";
import { z } from "zod";
import type { RegistrationStatus } from "@/generated/prisma/client";
import { writeAudit } from "@/server/audit";
import { db, type Tx } from "@/server/db";
import { paymentProvider, paymentsEnabled } from "@/server/env";
import { AppError } from "@/server/errors";
import { catchUpMatchStatuses } from "@/server/jobs/status-catch-up";
import { enforceRateLimit } from "@/server/rate-limit";
import { parseInput } from "@/server/validation";
import { isBanRecordActive, isRegistrationBlocked } from "@/lib/bans";
import { GAME_CONFIG } from "@/lib/games";
import { entryCap } from "@/lib/lobbies";
import { isTeamMode, playersPerSlot } from "@/lib/match-schema";
import {
  isGameProfileComplete,
  missingForRegistration,
  PHONE_FOR_MONEY_MESSAGE,
  PHONE_ITEM,
} from "@/lib/profile";
import {
  BLOCK_MESSAGE,
  canCancelRegistration,
  placementFor,
  registrationBlock,
} from "@/lib/registration-rules";
import { assertUser, type Actor } from "@/lib/roles";
import { MAX_SUBSTITUTES, substitutesAllowed } from "@/lib/substitutes";
import { gameProfileRecord, gameProfileSchema } from "@/lib/validators";
import { notify, type NotificationEvent } from "./notify";
import { trackOnce } from "./analytics";
import { teamNameSchema } from "./teams";
import { enterPendingPayment } from "./payments";

/** Registration statuses that occupy a slot. PENDING_PAYMENT holds the slot while paying (Phase 6). */
export const SLOT_HOLDING: RegistrationStatus[] = ["CONFIRMED", "PENDING_PAYMENT"];
/** Registration statuses that still count as "registered" for duplicate checks. */
const ACTIVE: RegistrationStatus[] = ["PENDING", "PENDING_PAYMENT", "CONFIRMED", "WAITLISTED"];

/** Serialise every registration change for a match (row lock held until the transaction ends). */
export async function lockMatch(tx: Tx, matchId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Match" WHERE "id" = ${matchId} FOR UPDATE`;
  const match = await tx.match.findUnique({
    where: { id: matchId },
    select: {
      id: true,
      game: true,
      mode: true,
      status: true,
      startsAt: true,
      registrationClosesAt: true,
      maxSlots: true,
      entryFeePaise: true,
      paymentQrUrl: true,
      entryLimit: true,
      isEntryList: true,
      tournamentId: true,
      bracketRound: true,
      parentMatchId: true,
    },
  });
  if (!match) throw new AppError("NOT_FOUND", "Match not found.");
  return match;
}

type LockedMatch = Awaited<ReturnType<typeof lockMatch>>;

/** Open-entry scrims and tournament sign-ups take everyone (split at close); others fill up to maxSlots. */
function capacityOf(match: LockedMatch): number {
  return entryCap(match) ?? Number.POSITIVE_INFINITY;
}

async function slotsTaken(tx: Tx, matchId: string) {
  return tx.registration.count({ where: { matchId, status: { in: SLOT_HOLDING } } });
}

async function nextPosition(tx: Tx, matchId: string) {
  const agg = await tx.registration.aggregate({ where: { matchId }, _max: { position: true } });
  return (agg._max.position ?? 0) + 1;
}

/** Everyone who plays under a registration: the registrant plus confirmed roster members. */
async function playersOf(tx: Tx, registrationId: string, registrantId: string) {
  const roster = await tx.registrationMember.findMany({
    where: { registrationId },
    select: { userId: true },
  });
  return [...new Set([registrantId, ...roster.flatMap((r) => (r.userId ? [r.userId] : []))])];
}

/** Is this user already playing in this match (own registration or someone's roster)? */
async function alreadyInMatch(tx: Tx, matchId: string, userIds: string[]) {
  const [regs, roster] = await Promise.all([
    tx.registration.findMany({
      where: { matchId, userId: { in: userIds }, status: { in: ACTIVE } },
      select: { userId: true },
    }),
    tx.registrationMember.findMany({
      where: { matchId, userId: { in: userIds }, registration: { status: { in: ACTIVE } } },
      select: { userId: true },
    }),
  ]);
  return new Set([...regs.map((r) => r.userId), ...roster.map((r) => r.userId)]);
}

/**
 * Fill free slots from the waitlist, lowest position first. Returns the promoted registrations' players.
 */
export async function promoteWaitlist(
  tx: Tx,
  match: Pick<
    LockedMatch,
    | "id"
    | "maxSlots"
    | "entryFeePaise"
    | "paymentQrUrl"
    | "isEntryList"
    | "entryLimit"
    | "tournamentId"
    | "bracketRound"
    | "parentMatchId"
  >,
): Promise<string[]> {
  const promoted: string[] = [];
  let taken = await slotsTaken(tx, match.id);
  // Up to the match's cap: maxSlots, or the scrim / tournament limit (M69, M75).
  const cap = entryCap(match) ?? Number.POSITIVE_INFINITY;
  while (taken < cap) {
    const next = await tx.registration.findFirst({
      where: { matchId: match.id, status: "WAITLISTED" },
      orderBy: { position: "asc" },
    });
    if (!next) break;
    // Paid matches: the promoted player gets a 10-minute window to pay; free matches confirm at once.
    if (match.entryFeePaise > 0) await enterPendingPayment(tx, next, match);
    else await tx.registration.update({ where: { id: next.id }, data: { status: "CONFIRMED" } });
    promoted.push(...(await playersOf(tx, next.id, next.userId)));
    taken++;
  }
  return promoted;
}

export const REGISTER_LIMIT = { limit: 20, windowSeconds: 600 };

const registerSchema = z.object({
  matchId: z.string().min(1),
  teamId: z.string().min(1).optional(),
  memberIds: z.array(z.string().min(1)).max(10).optional(),
  /** Captain-entered roster: team name + every teammate's game ID and exact in-game name. */
  teamName: z.string().max(40).optional(),
  players: z
    .array(z.object({ gameId: z.string().max(40), ign: z.string().max(40).optional() }))
    .max(10)
    .optional(),
  /** Optional substitutes (DECISIONS M84), entered like the players. */
  substitutes: z
    .array(z.object({ gameId: z.string().max(40), ign: z.string().max(40).optional() }))
    .max(MAX_SUBSTITUTES)
    .optional(),
});

/** How many substitutes a team may add in this match: its tournament's setting, none for scrims. */
export async function substitutesFor(
  tx: Tx,
  match: Pick<LockedMatch, "tournamentId" | "mode">,
): Promise<number> {
  if (!match.tournamentId) return 0;
  const t = await tx.tournament.findUnique({
    where: { id: match.tournamentId },
    select: { substitutesAllowed: true, mode: true },
  });
  return t ? substitutesAllowed(t.mode, t.substitutesAllowed) : 0;
}

/**
 * Validate substitutes like roster players (format per game, bans, duplicates), plus: each one
 * must be a site account with that game ID and in-game name (they get the room and
 * notifications), not a main player of this team, and not already in another team of this match
 * (by account or by game ID). `mains` are the team's playing roster.
 */
export async function validateSubstitutes(
  tx: Tx,
  match: Pick<LockedMatch, "id" | "game" | "mode" | "tournamentId">,
  mains: { gameId: string | null; userId: string | null }[],
  subs: { gameId: string; ign?: string }[],
  now: Date,
): Promise<RosterPlayer[]> {
  if (!subs.length) return [];
  const allowed = await substitutesFor(tx, match);
  if (subs.length > allowed) {
    const message =
      allowed === 0
        ? "This tournament doesn't take substitutes."
        : `This tournament allows ${allowed} substitute${allowed === 1 ? "" : "s"}.`;
    throw new AppError("VALIDATION", message, { substitutes: [message] });
  }
  const label = GAME_CONFIG[match.game].idLabel;
  const fieldErrors: Record<string, string[]> = {};
  const parsed: RosterPlayer[] = [];
  for (const [i, s] of subs.entries()) {
    const r = gameProfileSchema.safeParse({
      game: match.game,
      gameId: s.gameId,
      ign: s.ign,
      region: "AP",
    });
    if (!r.success) {
      fieldErrors[`substitutes.${i}`] = [r.error.issues[0]?.message ?? "Check this ID and name"];
      continue;
    }
    const record = gameProfileRecord(r.data);
    parsed.push({ gameId: record.gameId, ign: record.ign ?? record.gameId, userId: null });
  }
  if (Object.keys(fieldErrors).length) {
    throw new AppError("VALIDATION", "Check the substitute's details.", fieldErrors);
  }
  const mainIds = mains.flatMap((m) => (m.gameId ? [m.gameId] : []));
  const ids = parsed.map((p) => p.gameId);
  const all = [...mainIds, ...ids];
  const dupe = ids.find((id) => all.indexOf(id) !== all.lastIndexOf(id));
  if (dupe) {
    throw new AppError("VALIDATION", `The same ${label} is entered twice (${dupe}).`, {
      substitutes: [`${label} ${dupe} is already on this team`],
    });
  }
  const bans = await tx.ban.findMany({
    where: { game: match.game, gameId: { in: ids } },
    select: { gameId: true, expiresAt: true, liftedAt: true },
  });
  const banned = bans.find((b) => isBanRecordActive(b, now));
  if (banned) throw new AppError("FORBIDDEN", `${label} ${banned.gameId} is banned.`);

  const profiles = await tx.gameProfile.findMany({
    where: { game: match.game, gameId: { in: ids } },
    select: {
      gameId: true,
      ign: true,
      userId: true,
      user: {
        select: {
          bannedAt: true,
          bannedUntil: true,
          registrationBlockedUntil: true,
          deletedAt: true,
        },
      },
    },
  });
  for (const [i, p] of parsed.entries()) {
    const owner = profiles.find((g) => g.gameId === p.gameId);
    const sameName = !!owner?.ign && owner.ign.trim().toLowerCase() === p.ign.trim().toLowerCase();
    if (!owner || owner.user.deletedAt || !sameName) {
      fieldErrors[`substitutes.${i}`] = [
        `No account has this ${label}${match.game === "VALORANT" ? "" : " and in-game name"}: the substitute signs up on the site and adds it to their profile first.`,
      ];
      continue;
    }
    if (isRegistrationBlocked(owner.user, now)) {
      throw new AppError("FORBIDDEN", `${p.ign} is blocked from registering right now.`);
    }
    p.userId = owner.userId;
  }
  if (Object.keys(fieldErrors).length) {
    throw new AppError("VALIDATION", "Each substitute needs an account.", fieldErrors);
  }
  const subUsers = parsed.map((p) => p.userId!);
  if (subUsers.some((u, i) => subUsers.indexOf(u) !== i)) {
    throw new AppError("VALIDATION", "The same player is entered twice as a substitute.");
  }
  const mainUsers = new Set(mains.flatMap((m) => (m.userId ? [m.userId] : [])));
  const both = parsed.find((p) => mainUsers.has(p.userId!));
  if (both) {
    throw new AppError("VALIDATION", `${both.ign} is already a main player of this team.`);
  }
  // One team per player per tournament (the sign-up list is one match): by account and by ID.
  const [clashUsers, clashIds] = await Promise.all([
    alreadyInMatch(tx, match.id, subUsers),
    tx.registrationMember.findMany({
      where: { matchId: match.id, gameId: { in: ids }, registration: { status: { in: ACTIVE } } },
      select: { gameId: true },
    }),
  ]);
  const taken = parsed.filter(
    (p) => clashUsers.has(p.userId!) || clashIds.some((c) => c.gameId === p.gameId),
  );
  if (taken.length) {
    throw new AppError(
      "CONFLICT",
      `Already in a team for this tournament: ${taken.map((p) => p.ign).join(", ")}.`,
    );
  }
  return parsed;
}

export interface RosterPlayer {
  gameId: string;
  ign: string;
  /** The account that owns this game ID, if any (it gets points and sees the room). */
  userId: string | null;
}

/**
 * Validate a captain-entered roster: exactly the mode's team size (captain first, from his own
 * profile), valid IDs with exact in-game names, no duplicates, no banned IDs or blocked accounts,
 * nobody already playing in this match.
 */
async function buildRoster(
  tx: Tx,
  match: LockedMatch,
  captainId: string,
  captain: { gameId: string; ign: string | null },
  players: { gameId: string; ign?: string }[],
  now: Date,
): Promise<RosterPlayer[]> {
  const size = playersPerSlot(match.game, match.mode);
  if (players.length !== size - 1) {
    throw new AppError("VALIDATION", `Enter all ${size - 1} teammates.`, {
      players: [`Enter all ${size - 1} teammates`],
    });
  }
  const fieldErrors: Record<string, string[]> = {};
  const roster: RosterPlayer[] = [
    { gameId: captain.gameId, ign: captain.ign ?? captain.gameId, userId: captainId },
  ];
  for (const [i, p] of players.entries()) {
    const parsed = gameProfileSchema.safeParse({
      game: match.game,
      gameId: p.gameId,
      ign: p.ign,
      region: "AP",
    });
    if (!parsed.success) {
      fieldErrors[`players.${i}`] = [
        parsed.error.issues[0]?.message ?? "Check this player's ID and name",
      ];
      continue;
    }
    const record = gameProfileRecord(parsed.data);
    roster.push({ gameId: record.gameId, ign: record.ign ?? record.gameId, userId: null });
  }
  if (Object.keys(fieldErrors).length) {
    throw new AppError("VALIDATION", "Check the highlighted players.", fieldErrors);
  }
  const label = GAME_CONFIG[match.game].idLabel;
  const ids = roster.map((p) => p.gameId);
  const dupe = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dupe) throw new AppError("VALIDATION", `The same ${label} is entered twice (${dupe}).`);

  const bans = await tx.ban.findMany({
    where: { game: match.game, gameId: { in: ids } },
    select: { gameId: true, expiresAt: true, liftedAt: true },
  });
  const banned = bans.find((b) => isBanRecordActive(b, now));
  if (banned) {
    const who = roster.find((p) => p.gameId === banned.gameId)!;
    throw new AppError("FORBIDDEN", `${who.ign} (${label} ${who.gameId}) is banned.`);
  }

  // Link teammates who have an account with that ID: they get points and see the room. Only when
  // the in-game name the captain typed matches that account's too: a game ID can't be verified,
  // so someone who merely claimed another player's ID isn't handed the room (security review).
  const profiles = await tx.gameProfile.findMany({
    where: { game: match.game, gameId: { in: ids } },
    select: {
      gameId: true,
      ign: true,
      userId: true,
      user: {
        select: {
          bannedAt: true,
          bannedUntil: true,
          registrationBlockedUntil: true,
          deletedAt: true,
        },
      },
    },
  });
  for (const p of roster) {
    const owner = profiles.find((g) => g.gameId === p.gameId);
    if (!owner || p.userId) continue;
    if (owner.user.deletedAt) continue;
    const sameName =
      !!owner.ign && !!p.ign && owner.ign.trim().toLowerCase() === p.ign.trim().toLowerCase();
    if (!sameName) continue;
    if (isRegistrationBlocked(owner.user, now)) {
      throw new AppError("FORBIDDEN", `${p.ign} is blocked from registering right now.`);
    }
    p.userId = owner.userId;
  }

  const linked = roster.flatMap((p) => (p.userId ? [p.userId] : []));
  const [clashIds, clashIgns] = await Promise.all([
    alreadyInMatch(tx, match.id, linked),
    tx.registrationMember.findMany({
      where: { matchId: match.id, gameId: { in: ids }, registration: { status: { in: ACTIVE } } },
      select: { gameId: true },
    }),
  ]);
  const taken = roster.filter(
    (p) => (p.userId && clashIds.has(p.userId)) || clashIgns.some((c) => c.gameId === p.gameId),
  );
  if (taken.length) {
    throw new AppError(
      "CONFLICT",
      `Already playing in this match: ${taken.map((p) => p.ign).join(", ")}.`,
    );
  }
  return roster;
}

export interface RegisterResult {
  registrationId: string;
  status: RegistrationStatus;
}

/**
 * Register for a match. Solo/duo: the player takes a slot or joins the waitlist (open-entry scrims
 * never fill: extra lobbies are opened when registration closes).
 * Squad/5v5: the captain registers a team with a chosen roster; the registration stays PENDING
 * until every member confirms (see respondToRoster).
 */
export async function registerForMatch(
  actor: Actor | null,
  input: unknown,
  now = new Date(),
): Promise<RegisterResult> {
  const me = assertUser(actor);
  const { matchId, teamId, memberIds, teamName, players, substitutes } = parseInput(
    registerSchema,
    input,
  );
  await enforceRateLimit(
    `register:${me.id}`,
    REGISTER_LIMIT.limit,
    REGISTER_LIMIT.windowSeconds,
    "Too many registration attempts. Please wait a few minutes.",
  );
  // Registration that just opened (or closed) by the clock counts now, not at the next cron run.
  await catchUpMatchStatuses();
  const events: NotificationEvent[] = [];

  const result = await db.$transaction(async (tx) => {
    const match = await lockMatch(tx, matchId);
    const user = await tx.user.findUniqueOrThrow({
      where: { id: me.id },
      include: { gameProfiles: { select: { game: true, gameId: true, ign: true } } },
    });

    const missing = missingForRegistration(user, match.game);
    if (missing.length) {
      throw new AppError(
        "PROFILE_INCOMPLETE",
        `Complete your profile first: add your ${missing.join(", ")}.`,
        { missing },
      );
    }
    // Cashfree needs the payer's mobile number (DECISIONS M31); Razorpay doesn't (M43).
    if (match.entryFeePaise > 0 && !user.phone && paymentProvider() === "cashfree") {
      throw new AppError("PROFILE_INCOMPLETE", PHONE_FOR_MONEY_MESSAGE, { missing: [PHONE_ITEM] });
    }
    // A paid match takes entries when online payments are on, or by its UPI QR (M54).
    const block = registrationBlock(user, match, now, paymentsEnabled() || !!match.paymentQrUrl);
    if (block)
      throw new AppError(block === "BLOCKED" ? "FORBIDDEN" : "CONFLICT", BLOCK_MESSAGE[block]);
    if ((await alreadyInMatch(tx, matchId, [me.id])).size) {
      throw new AppError(
        "CONFLICT",
        "You are already registered for this match (or on a team's roster: you can leave it from your dashboard).",
      );
    }

    const existing = await tx.registration.findUnique({
      where: { matchId_userId: { matchId, userId: me.id } },
    });
    const position = await nextPosition(tx, matchId);

    if (!isTeamMode(match.mode) && substitutes?.length) {
      const message = "Players register alone in this mode: no substitutes.";
      throw new AppError("VALIDATION", message, { substitutes: [message] });
    }
    if (!isTeamMode(match.mode)) {
      const placed = placementFor(await slotsTaken(tx, matchId), capacityOf(match));
      const paid = match.entryFeePaise > 0;
      const status: RegistrationStatus =
        placed === "CONFIRMED" && paid ? "PENDING_PAYMENT" : placed;
      const data = { status, position, teamId: null, cancelledAt: null };
      const reg = existing
        ? await tx.registration.update({ where: { id: existing.id }, data })
        : await tx.registration.create({ data: { ...data, matchId, userId: me.id } });
      if (status === "PENDING_PAYMENT") await enterPendingPayment(tx, reg, match, now);
      if (status === "CONFIRMED")
        events.push({ type: "REGISTRATION_CONFIRMED", userIds: [me.id], matchId });
      return { registrationId: reg.id, status };
    }

    // The captain enters the whole roster by game ID (DECISIONS M13): confirmed at once, no invites.
    if (players) {
      const captainProfile = user.gameProfiles.find((p) => p.game === match.game)!;
      const roster = await buildRoster(tx, match, me.id, captainProfile, players, now);
      const subs = await validateSubstitutes(tx, match, roster, substitutes ?? [], now);
      const placed = placementFor(await slotsTaken(tx, matchId), capacityOf(match));
      const status: RegistrationStatus =
        placed === "CONFIRMED" && match.entryFeePaise > 0 ? "PENDING_PAYMENT" : placed;
      // Filled from the player's saved team (DECISIONS M17): link it so results count for the team.
      const saved = teamId ? await savedTeamFor(tx, teamId, me.id, match.game) : null;
      const name = saved
        ? saved.name
        : parseInput(z.object({ teamName: teamNameSchema }), { teamName }).teamName;
      const data = {
        status,
        position,
        teamId: saved?.id ?? null,
        teamName: name,
        cancelledAt: null,
      };
      const reg = existing
        ? await tx.registration.update({ where: { id: existing.id }, data })
        : await tx.registration.create({ data: { ...data, matchId, userId: me.id } });
      await tx.registrationMember.createMany({
        data: [
          ...roster.map((p) => ({ ...p, isSub: false })),
          ...subs.map((p) => ({ ...p, isSub: true })),
        ].map((p) => ({
          registrationId: reg.id,
          matchId,
          userId: p.userId,
          gameId: p.gameId,
          ign: p.ign,
          isSub: p.isSub,
          status: "CONFIRMED" as const,
          respondedAt: now,
        })),
      });
      if (status === "PENDING_PAYMENT") await enterPendingPayment(tx, reg, match, now);
      if (status === "CONFIRMED") {
        // Substitutes are told too: they get the room like everyone on the roster (M84).
        const linked = [...roster, ...subs].flatMap((p) => (p.userId ? [p.userId] : []));
        events.push({
          type: "REGISTRATION_CONFIRMED",
          userIds: [...new Set([me.id, ...linked])],
          matchId,
        });
      }
      return { registrationId: reg.id, status };
    }

    if (substitutes?.length) {
      const message = "Add substitutes after registering: open your registration and edit them.";
      throw new AppError("VALIDATION", message, { substitutes: [message] });
    }
    const roster = await validateRoster(tx, match, me.id, teamId, memberIds ?? [], now);
    const data = { status: "PENDING" as const, position, teamId: teamId!, cancelledAt: null };
    const reg = existing
      ? await tx.registration.update({ where: { id: existing.id }, data })
      : await tx.registration.create({ data: { ...data, matchId, userId: me.id } });
    await tx.registrationMember.createMany({
      data: roster.map((userId) => ({
        registrationId: reg.id,
        matchId,
        userId,
        status: userId === me.id ? ("CONFIRMED" as const) : ("INVITED" as const),
        respondedAt: userId === me.id ? now : null,
      })),
    });
    events.push({ type: "ROSTER_INVITE", userIds: roster.filter((u) => u !== me.id), matchId });
    return { registrationId: reg.id, status: "PENDING" as const };
  });

  await Promise.all(events.map(notify));
  await trackOnce("FIRST_REGISTRATION", me.id);
  return result;
}

/** The saved team a roster was filled from: same game, and the registering player is in it. */
async function savedTeamFor(tx: Tx, teamId: string, userId: string, game: LockedMatch["game"]) {
  const team = await tx.team.findUnique({
    where: { id: teamId },
    select: {
      id: true,
      name: true,
      game: true,
      members: { where: { userId, status: "CONFIRMED" } },
    },
  });
  if (!team || team.game !== game || !team.members.length) {
    throw new AppError("VALIDATION", "Choose one of your own teams for this game.", {
      teamId: ["Choose one of your own teams for this game"],
    });
  }
  return team;
}

/** Validate the captain's roster choice and return the player IDs (captain included). */
async function validateRoster(
  tx: Tx,
  match: LockedMatch,
  captainId: string,
  teamId: string | undefined,
  memberIds: string[],
  now: Date,
): Promise<string[]> {
  if (!teamId)
    throw new AppError("VALIDATION", "Choose the team you are registering.", {
      teamId: ["Choose a team"],
    });
  const team = await tx.team.findUnique({
    where: { id: teamId },
    include: {
      members: {
        where: { status: "CONFIRMED" },
        include: {
          user: {
            select: {
              id: true,
              displayName: true,
              bannedAt: true,
              bannedUntil: true,
              registrationBlockedUntil: true,
              gameProfiles: { select: { game: true, ign: true } },
            },
          },
        },
      },
    },
  });
  if (!team) throw new AppError("NOT_FOUND", "Team not found.");
  if (team.captainId !== captainId)
    throw new AppError("FORBIDDEN", "Only the team captain can register the team.");
  if (team.game !== match.game)
    throw new AppError("VALIDATION", "This team plays a different game.");

  const size = playersPerSlot(match.game, match.mode);
  const chosen = [...new Set([captainId, ...memberIds])];
  if (chosen.length !== size) {
    throw new AppError("VALIDATION", `Pick exactly ${size} players including yourself.`, {
      memberIds: [`Pick exactly ${size} players`],
    });
  }
  const members = new Map(team.members.map((m) => [m.userId, m.user]));
  for (const id of chosen) {
    const u = members.get(id);
    if (!u)
      throw new AppError("VALIDATION", "Every player must be a confirmed member of the team.");
    const gp = u.gameProfiles.find((p) => p.game === match.game);
    if (!gp || !isGameProfileComplete(gp)) {
      throw new AppError(
        "VALIDATION",
        `${u.displayName ?? "A teammate"} has not added ${gp ? "their exact in-game name" : "a game ID"} for this game.`,
      );
    }
    if (isRegistrationBlocked(u, now))
      throw new AppError(
        "FORBIDDEN",
        `${u.displayName ?? "A teammate"} is blocked from registering.`,
      );
  }
  const clash = await alreadyInMatch(tx, match.id, chosen);
  if (clash.size) {
    const names = chosen
      .filter((id) => clash.has(id))
      .map((id) => members.get(id)?.displayName ?? "A teammate");
    throw new AppError("CONFLICT", `Already registered for this match: ${names.join(", ")}.`);
  }
  return chosen;
}

const respondSchema = z.object({ matchId: z.string().min(1), accept: z.boolean() });

/** A roster member confirms or declines their spot. When everyone confirms, the squad is placed. */
export async function respondToRoster(actor: Actor | null, input: unknown, now = new Date()) {
  const me = assertUser(actor);
  const { matchId, accept } = parseInput(respondSchema, input);
  const events: NotificationEvent[] = [];

  const outcome = await db.$transaction(async (tx) => {
    const match = await lockMatch(tx, matchId);
    const row = await tx.registrationMember.findUnique({
      where: { matchId_userId: { matchId, userId: me.id } },
      include: { registration: true },
    });
    if (!row || row.status !== "INVITED" || row.registration.status !== "PENDING") {
      throw new AppError("NOT_FOUND", "You have no pending invitation for this match.");
    }
    if (match.status !== "REGISTRATION_OPEN" || now >= match.registrationClosesAt) {
      throw new AppError("CONFLICT", "Registration for this match has closed.");
    }

    if (!accept) {
      await tx.registration.update({
        where: { id: row.registrationId },
        data: { status: "CANCELLED", cancelledAt: now },
      });
      await tx.registrationMember.deleteMany({ where: { registrationId: row.registrationId } });
      return "DECLINED" as const;
    }

    await tx.registrationMember.update({
      where: { id: row.id },
      data: { status: "CONFIRMED", respondedAt: now },
    });
    const waiting = await tx.registrationMember.count({
      where: { registrationId: row.registrationId, status: { not: "CONFIRMED" } },
    });
    if (waiting > 0) return "PENDING" as const;

    const placed = placementFor(await slotsTaken(tx, matchId), capacityOf(match));
    const status: RegistrationStatus =
      placed === "CONFIRMED" && match.entryFeePaise > 0 ? "PENDING_PAYMENT" : placed;
    await tx.registration.update({
      where: { id: row.registrationId },
      data: { status, position: await nextPosition(tx, matchId) },
    });
    // Paid squads: the captain pays within 10 minutes of the squad completing.
    if (status === "PENDING_PAYMENT") await enterPendingPayment(tx, row.registration, match, now);
    if (status === "CONFIRMED") {
      events.push({
        type: "REGISTRATION_CONFIRMED",
        userIds: await playersOf(tx, row.registrationId, row.registration.userId),
        matchId,
      });
    }
    return status;
  });

  await Promise.all(events.map(notify));
  return outcome;
}

const cancelSchema = z.object({ matchId: z.string().min(1) });

/**
 * Leave a team's roster that a captain put me on (by my game ID) before the match starts. The
 * captain's registration stays; I'm free to register myself or with another team.
 */
export async function leaveRoster(actor: Actor | null, input: unknown) {
  const me = assertUser(actor);
  const { matchId } = parseInput(cancelSchema, input);
  await db.$transaction(async (tx) => {
    const match = await lockMatch(tx, matchId);
    const row = await tx.registrationMember.findUnique({
      where: { matchId_userId: { matchId, userId: me.id } },
      include: { registration: { select: { id: true, userId: true } } },
    });
    if (!row || row.registration.userId === me.id) {
      throw new AppError("NOT_FOUND", "You are not on another team's roster for this match.");
    }
    if (!["UPCOMING", "REGISTRATION_OPEN", "REGISTRATION_CLOSED"].includes(match.status)) {
      throw new AppError("CONFLICT", "This match has already started.");
    }
    await tx.registrationMember.delete({ where: { id: row.id } });
    await writeAudit(tx, {
      actorId: me.id,
      action: "registration.leaveRoster",
      entityType: "Registration",
      entityId: row.registration.id,
      before: { userId: me.id, gameId: row.gameId, ign: row.ign },
    });
  });
  return { left: true };
}

/**
 * Cancel my registration (or my team's, as captain) until registration closes; promotes the
 * waitlist. A paid entry fee is not refunded when the player cancels (DECISIONS M42).
 */
export async function cancelRegistration(actor: Actor | null, input: unknown, now = new Date()) {
  const me = assertUser(actor);
  const { matchId } = parseInput(cancelSchema, input);
  const events: NotificationEvent[] = [];

  await db.$transaction(async (tx) => {
    const match = await lockMatch(tx, matchId);
    const reg = await tx.registration.findUnique({
      where: { matchId_userId: { matchId, userId: me.id } },
    });
    if (!reg || !ACTIVE.includes(reg.status))
      throw new AppError("NOT_FOUND", "You are not registered for this match.");
    if (!canCancelRegistration(match, now, reg.status !== "PENDING_PAYMENT")) {
      throw new AppError(
        "CONFLICT",
        match.entryFeePaise > 0
          ? "Paid entries cannot be cancelled."
          : "Registration has closed; you can no longer cancel.",
      );
    }
    await tx.registration.update({
      where: { id: reg.id },
      data: { status: "CANCELLED", cancelledAt: now },
    });
    await tx.registrationMember.deleteMany({ where: { registrationId: reg.id } });
    // Money: an unpaid attempt simply fails; a paid entry is kept, not refunded (M42).
    if (reg.paymentId) {
      await tx.payment.updateMany({
        where: { id: reg.paymentId, status: "CREATED" },
        data: { status: "FAILED" },
      });
    }
    if (SLOT_HOLDING.includes(reg.status)) {
      const promoted = await promoteWaitlist(tx, match);
      if (promoted.length) events.push({ type: "WAITLIST_PROMOTED", userIds: promoted, matchId });
    }
  });

  await Promise.all(events.map(notify));
}

/** Called when registration closes: squads that never fully confirmed lose their registration. */
export async function cancelIncompleteRegistrations(tx: Tx, matchId: string, now = new Date()) {
  const pending = await tx.registration.findMany({
    where: { matchId, status: "PENDING" },
    select: { id: true },
  });
  if (!pending.length) return 0;
  const ids = pending.map((p) => p.id);
  await tx.registration.updateMany({
    where: { id: { in: ids } },
    data: { status: "CANCELLED", cancelledAt: now },
  });
  await tx.registrationMember.deleteMany({ where: { registrationId: { in: ids } } });
  return ids.length;
}

/** Is this user playing in the match with a confirmed slot (as registrant or confirmed roster member)? */
export async function isConfirmedPlayer(matchId: string, userId: string): Promise<boolean> {
  const own = await db.registration.findFirst({
    where: { matchId, userId, status: "CONFIRMED" },
    select: { id: true },
  });
  if (own) return true;
  const roster = await db.registrationMember.findFirst({
    where: { matchId, userId, status: "CONFIRMED", registration: { status: "CONFIRMED" } },
    select: { id: true },
  });
  return !!roster;
}

const substitutesSchema = z.object({
  matchId: z.string().min(1),
  substitutes: z
    .array(z.object({ gameId: z.string().max(40), ign: z.string().max(40).optional() }))
    .max(MAX_SUBSTITUTES),
});

/** Registration still takes changes (open, or not yet open): after that only an admin edits. */
export function substitutesEditableByCaptain(
  match: { status: string; registrationClosesAt: Date | null },
  now = new Date(),
): boolean {
  if (match.status !== "UPCOMING" && match.status !== "REGISTRATION_OPEN") return false;
  return !match.registrationClosesAt || now < match.registrationClosesAt;
}

/**
 * The captain sets the team's substitutes (DECISIONS M84): replaces them all with `substitutes`
 * (empty = remove them). Captain only, until registration closes; every rule as at registration.
 */
export async function setSubstitutes(actor: Actor | null, input: unknown, now = new Date()) {
  const me = assertUser(actor);
  const { matchId, substitutes } = parseInput(substitutesSchema, input);
  // Registration that just closed by the clock counts now, not at the next cron run.
  await catchUpMatchStatuses();
  const events: NotificationEvent[] = [];
  const result = await db.$transaction(async (tx) => {
    const match = await lockMatch(tx, matchId);
    if (!isTeamMode(match.mode)) {
      throw new AppError("VALIDATION", "Players register alone in this mode: no substitutes.");
    }
    const reg = await tx.registration.findUnique({
      where: { matchId_userId: { matchId, userId: me.id } },
      include: { members: true },
    });
    if (!reg || !ACTIVE.includes(reg.status)) {
      // Not the captain of a team in this match (a roster player, or not registered).
      throw new AppError("FORBIDDEN", "Only your team's captain can change its substitutes.");
    }
    if (!substitutesEditableByCaptain(match, now)) {
      throw new AppError(
        "CONFLICT",
        "Registration has closed: only an admin can change substitutes now.",
      );
    }
    const before = reg.members.filter((m) => m.isSub);
    await tx.registrationMember.deleteMany({ where: { registrationId: reg.id, isSub: true } });
    const mains = [
      { gameId: null, userId: reg.userId },
      ...reg.members.filter((m) => !m.isSub).map((m) => ({ gameId: m.gameId, userId: m.userId })),
    ];
    const subs = await validateSubstitutes(tx, match, mains, substitutes, now);
    if (subs.length) {
      await tx.registrationMember.createMany({
        data: subs.map((p) => ({
          registrationId: reg.id,
          matchId,
          userId: p.userId,
          gameId: p.gameId,
          ign: p.ign,
          isSub: true,
          status: "CONFIRMED" as const,
          respondedAt: now,
        })),
      });
    }
    await writeAudit(tx, {
      actorId: me.id,
      action: "registration.substitutes",
      entityType: "Registration",
      entityId: reg.id,
      before: { substitutes: before.map((m) => ({ ign: m.ign, gameId: m.gameId })) },
      after: { substitutes: subs.map((p) => ({ ign: p.ign, gameId: p.gameId })) },
    });
    const added = subs.flatMap((p) =>
      p.userId && !before.some((b) => b.userId === p.userId) ? [p.userId] : [],
    );
    if (added.length && reg.status === "CONFIRMED") {
      events.push({ type: "REGISTRATION_CONFIRMED", userIds: added, matchId });
    }
    return { substitutes: subs.map((p) => ({ ign: p.ign, gameId: p.gameId })) };
  });
  await Promise.all(events.map(notify));
  return result;
}
