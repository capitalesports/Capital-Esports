import "server-only";
import { z } from "zod";
import type { MatchStatus } from "@/generated/prisma/client";
import { writeAudit } from "@/server/audit";
import { db, type Tx } from "@/server/db";
import { AppError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { assertAdmin, type Actor } from "@/lib/roles";
import { MAX_SUBSTITUTES } from "@/lib/substitutes";
import { lockMatch, validateSubstitutes } from "./registration";

/**
 * Admins and substitutes (DECISIONS M84). A tournament team is its sign-up registration (entry
 * list); when registration closes its roster is copied into each lobby / bracket game. Admin
 * changes apply to the sign-up and to every copy in a game that hasn't started, so games already
 * played keep the roster that played them (that is the record of who played).
 */

const NOT_STARTED: MatchStatus[] = ["UPCOMING", "REGISTRATION_OPEN", "REGISTRATION_CLOSED"];

async function loadEntry(tx: Tx, registrationId: string) {
  const reg = await tx.registration.findUnique({
    where: { id: registrationId },
    include: {
      members: { orderBy: { id: "asc" } },
      match: { select: { id: true, isEntryList: true, tournamentId: true } },
    },
  });
  if (!reg) throw new AppError("NOT_FOUND", "Registration not found.");
  if (!reg.match.isEntryList || !reg.match.tournamentId) {
    throw new AppError("VALIDATION", "Substitutes belong to tournament teams.");
  }
  return reg;
}

/** The team's copies in this tournament's games, with their game's status. */
async function copiesOf(tx: Tx, tournamentId: string, captainId: string) {
  return tx.registration.findMany({
    where: { userId: captainId, match: { tournamentId, isEntryList: false } },
    include: { members: true, match: { select: { id: true, status: true, title: true } } },
  });
}

const setSchema = z.object({
  registrationId: z.string().min(1),
  substitutes: z
    .array(z.object({ gameId: z.string().max(40), ign: z.string().max(40).optional() }))
    .max(MAX_SUBSTITUTES),
});

/** Admin adds, changes or removes a team's substitutes, also after registration closed. */
export async function adminSetSubstitutes(actor: Actor | null, input: unknown, now = new Date()) {
  const me = assertAdmin(actor);
  const { registrationId, substitutes } = parseInput(setSchema, input);
  return db.$transaction(async (tx) => {
    const entry = await loadEntry(tx, registrationId);
    const match = await lockMatch(tx, entry.matchId);
    const before = entry.members.filter((m) => m.isSub);
    await tx.registrationMember.deleteMany({ where: { registrationId: entry.id, isSub: true } });
    const mains = [
      { gameId: null, userId: entry.userId },
      ...entry.members.filter((m) => !m.isSub).map((m) => ({ gameId: m.gameId, userId: m.userId })),
    ];
    const subs = await validateSubstitutes(tx, match, mains, substitutes, now);
    const copies = (await copiesOf(tx, match.tournamentId!, entry.userId)).filter((c) =>
      NOT_STARTED.includes(c.match.status),
    );
    for (const reg of [{ id: entry.id, matchId: entry.matchId }, ...copies]) {
      if (reg.id !== entry.id) {
        await tx.registrationMember.deleteMany({ where: { registrationId: reg.id, isSub: true } });
      }
      if (subs.length) {
        await tx.registrationMember.createMany({
          data: subs.map((p) => ({
            registrationId: reg.id,
            matchId: reg.matchId,
            userId: p.userId,
            gameId: p.gameId,
            ign: p.ign,
            isSub: true,
            status: "CONFIRMED" as const,
            respondedAt: now,
          })),
        });
      }
    }
    await writeAudit(tx, {
      actorId: me.id,
      action: "registration.substitutes.admin",
      entityType: "Registration",
      entityId: entry.id,
      before: { substitutes: before.map((m) => ({ ign: m.ign, gameId: m.gameId })) },
      after: {
        substitutes: subs.map((p) => ({ ign: p.ign, gameId: p.gameId })),
        gamesUpdated: copies.length,
      },
    });
    return { substitutes: subs.length, gamesUpdated: copies.length };
  });
}

const swapSchema = z.object({
  registrationId: z.string().min(1),
  /** RegistrationMember ids on the sign-up: a main player and a substitute. */
  mainMemberId: z.string().min(1),
  subMemberId: z.string().min(1),
});

/** Which member of `members` is the same player as `m` (by account, else by game ID). */
function samePlayer<T extends { userId: string | null; gameId: string | null }>(
  members: T[],
  m: { userId: string | null; gameId: string | null },
): T | undefined {
  return members.find(
    (x) => (m.userId && x.userId === m.userId) || (!!m.gameId && x.gameId === m.gameId),
  );
}

/**
 * Admin swaps a main player with a substitute between games (DECISIONS M84): refused while one of
 * the team's games is live. Applies to the sign-up and to the games not started yet; games
 * already played keep who played them.
 */
export async function adminSwapSubstitute(actor: Actor | null, input: unknown) {
  const me = assertAdmin(actor);
  const { registrationId, mainMemberId, subMemberId } = parseInput(swapSchema, input);
  return db.$transaction(async (tx) => {
    const entry = await loadEntry(tx, registrationId);
    await lockMatch(tx, entry.matchId);
    const main = entry.members.find((m) => m.id === mainMemberId);
    const sub = entry.members.find((m) => m.id === subMemberId);
    if (!main || main.isSub) throw new AppError("VALIDATION", "Pick a main player of this team.");
    if (!sub || !sub.isSub) throw new AppError("VALIDATION", "Pick a substitute of this team.");
    const copies = await copiesOf(tx, entry.match.tournamentId!, entry.userId);
    const live = copies.find((c) => c.match.status === "LIVE");
    if (live) {
      throw new AppError(
        "CONFLICT",
        `${live.match.title} is being played: swap players between games, not during one.`,
      );
    }
    const regs = [entry, ...copies.filter((c) => NOT_STARTED.includes(c.match.status))];
    for (const reg of regs) {
      const a = samePlayer(reg.members, main);
      const b = samePlayer(reg.members, sub);
      if (!a || !b) continue;
      await tx.registrationMember.update({ where: { id: a.id }, data: { isSub: true } });
      await tx.registrationMember.update({ where: { id: b.id }, data: { isSub: false } });
    }
    await writeAudit(tx, {
      actorId: me.id,
      action: "registration.substitutes.swap",
      entityType: "Registration",
      entityId: entry.id,
      before: { playing: main.ign ?? main.gameId, substitute: sub.ign ?? sub.gameId },
      after: {
        playing: sub.ign ?? sub.gameId,
        substitute: main.ign ?? main.gameId,
        gamesUpdated: regs.length - 1,
      },
    });
    return { gamesUpdated: regs.length - 1 };
  });
}
