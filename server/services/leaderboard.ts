import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db, type Tx } from "@/server/db";
import type { Game } from "@/lib/games";
import { defaultPointsConfig, rankStandings, type PointsConfigValues } from "@/lib/points";

export const LEADERBOARD_PAGE_SIZE = 50;

export async function pointsConfigFor(tx: Tx, game: Game): Promise<PointsConfigValues> {
  const row = await tx.pointsConfig.findUnique({ where: { game } });
  if (!row) return defaultPointsConfig(game);
  return {
    placementPoints: (row.placementPoints as number[]).map(Number),
    killPoints: row.killPoints,
    winPoints: row.winPoints,
    lossPoints: row.lossPoints,
    tournamentMultiplier: row.tournamentMultiplier,
  };
}

/** Players who appear on leaderboards: not merged away and not currently banned. */
export function rankedUserWhere(now = new Date()): Prisma.UserWhereInput {
  return {
    deletedAt: null,
    OR: [{ bannedAt: null }, { bannedUntil: { lte: now } }],
  };
}

/**
 * Rebuild the cached standings for a season from its PointsEntry rows.
 * Banned and merged-away accounts are left out (their points stay, and count again after an unban).
 */
export async function refreshLeaderboard(tx: Tx, seasonId: string): Promise<number> {
  const season = await tx.season.findUniqueOrThrow({
    where: { id: seasonId },
    select: { game: true },
  });
  const entries = await tx.pointsEntry.findMany({
    where: { seasonId, user: rankedUserWhere() },
    select: {
      userId: true,
      points: true,
      kills: true,
      won: true,
      roundDiff: true,
      createdAt: true,
    },
  });
  const standings = rankStandings(season.game, entries);
  await tx.leaderboardSnapshot.deleteMany({ where: { seasonId } });
  if (standings.length) {
    const now = new Date();
    await tx.leaderboardSnapshot.createMany({
      data: standings.map((s) => ({ ...s, seasonId, updatedAt: now })),
    });
  }
  return standings.length;
}

export async function getActiveSeason(game: Game) {
  return db.season.findFirst({ where: { game, isActive: true }, orderBy: { startsAt: "desc" } });
}

/** One page of a season's standings with display names and current team for the game. */
export async function getStandingsPage(
  seasonId: string,
  game: Game,
  page = 1,
  pageSize = LEADERBOARD_PAGE_SIZE,
) {
  const p = Math.min(10_000, Math.max(1, Math.trunc(page) || 1));
  const [rows, total] = await Promise.all([
    db.leaderboardSnapshot.findMany({
      where: { seasonId },
      orderBy: [{ rank: "asc" }, { userId: "asc" }],
      skip: (p - 1) * pageSize,
      take: pageSize,
      include: {
        user: {
          select: {
            id: true,
            displayName: true,
            avatarUrl: true,
            teamMemberships: {
              where: { game, status: "CONFIRMED" },
              select: { team: { select: { name: true } } },
              take: 1,
            },
          },
        },
      },
    }),
    db.leaderboardSnapshot.count({ where: { seasonId } }),
  ]);
  return {
    page: p,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    total,
    rows: rows.map((r) => ({
      rank: r.rank,
      userId: r.userId,
      name: r.user.displayName ?? "Player",
      avatarUrl: r.user.avatarUrl,
      team: r.user.teamMemberships[0]?.team.name ?? null,
      points: r.points,
      matches: r.matches,
      wins: r.wins,
      kills: r.kills,
      roundDiff: r.roundDiff,
    })),
  };
}

export interface TournamentRecord {
  /** Different tournaments the player scored in this season (a 4-match tournament counts once). */
  played: number;
  /** Of those, tournaments whose published winners have the player in 1st place. */
  won: number;
}

/**
 * Tournaments played and won per player in a season (home leaderboard preview). Played = distinct
 * tournaments among the player's season points entries; won = those where the published podium's
 * place 1 includes the player (solo winner, or a member of the winning team).
 */
export async function tournamentRecords(
  seasonId: string,
  userIds: string[],
): Promise<Map<string, TournamentRecord>> {
  const out = new Map<string, TournamentRecord>(userIds.map((id) => [id, { played: 0, won: 0 }]));
  if (!userIds.length) return out;
  const entries = await db.pointsEntry.findMany({
    where: { seasonId, userId: { in: userIds }, match: { tournamentId: { not: null } } },
    select: { userId: true, match: { select: { tournamentId: true } } },
  });
  const playedBy = new Map<string, Set<string>>();
  for (const e of entries) {
    const tid = e.match.tournamentId;
    if (!tid) continue;
    const set = playedBy.get(e.userId) ?? new Set<string>();
    set.add(tid);
    playedBy.set(e.userId, set);
  }
  const tournamentIds = [...new Set([...playedBy.values()].flatMap((s) => [...s]))];
  const champions = new Map<string, Set<string>>();
  if (tournamentIds.length) {
    const published = await db.tournament.findMany({
      where: { id: { in: tournamentIds }, winnersPublishedAt: { not: null } },
      select: { id: true, winners: true },
    });
    for (const t of published) {
      const winners = Array.isArray(t.winners)
        ? (t.winners as unknown as { place?: number; userIds?: unknown }[])
        : [];
      const first = winners.find((w) => w.place === 1);
      const ids = Array.isArray(first?.userIds) ? first.userIds.filter((x) => typeof x === "string") : [];
      champions.set(t.id, new Set(ids as string[]));
    }
  }
  for (const [userId, set] of playedBy) {
    let won = 0;
    for (const tid of set) if (champions.get(tid)?.has(userId)) won++;
    out.set(userId, { played: set.size, won });
  }
  return out;
}

export async function listPastSeasons(game: Game) {
  return db.season.findMany({
    where: { game, isActive: false },
    orderBy: { endsAt: "desc" },
    include: {
      results: {
        orderBy: { rank: "asc" },
        include: { user: { select: { id: true, displayName: true } } },
      },
    },
  });
}

/** A player's rank and totals in the active season of a game (share cards, player pages). */
export async function playerStanding(userId: string, game: Game) {
  const season = await getActiveSeason(game);
  if (!season) return null;
  const row = await db.leaderboardSnapshot.findUnique({
    where: { seasonId_userId: { seasonId: season.id, userId } },
  });
  return row
    ? { season, ...row }
    : { season, rank: null, points: 0, matches: 0, wins: 0, kills: 0, roundDiff: 0 };
}
