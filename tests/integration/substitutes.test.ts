import { beforeEach, describe, expect, it } from "vitest";
import type { Game, MatchMode } from "@/generated/prisma/client";
import { addDays, utcToIstInput } from "@/lib/time";
import type { Actor } from "@/lib/roles";
import { adminSetSubstitutes, adminSwapSubstitute } from "@/server/services/admin-substitutes";
import { registerForMatch, setSubstitutes } from "@/server/services/registration";
import { createTournament, generateBracket, updateTournament } from "@/server/services/tournaments";
import { createMatch, createPlayer, createUser, resetDb, testDb } from "../helpers/db";

/** Substitutes (DECISIONS M84), through the real services and database. */

const inDays = (d: number, hhmm = "20:00") =>
  `${utcToIstInput(addDays(new Date(), d)).slice(0, 10)}T${hhmm}`;
const actor = (u: { id: string }): Actor => ({ id: u.id, role: "PLAYER" });

let admin: Actor;
let seq = 0;
beforeEach(async () => {
  await resetDb();
  admin = { id: (await createUser({ role: "ADMIN" })).id, role: "ADMIN" };
});

const SIZE: Record<string, number> = { SQUAD: 4, FOUR_V_FOUR: 4, FIVE_V_FIVE: 5 };

function teammates(game: Game, mode: MatchMode) {
  const n = (game === "VALORANT" && mode === "SQUAD" ? 5 : SIZE[mode]!) - 1;
  return Array.from({ length: n }, () => {
    seq += 1;
    return game === "VALORANT"
      ? { gameId: `Mate${seq}#AP1` }
      : { gameId: String(81000000 + seq), ign: `Mate ${seq}` };
  });
}

/** What a captain types for a player who has an account (their profile's ID and name). */
async function idOf(user: { id: string }, game: Game) {
  const p = await testDb().gameProfile.findFirstOrThrow({ where: { userId: user.id, game } });
  return game === "VALORANT" ? { gameId: p.ign ?? p.gameId } : { gameId: p.gameId, ign: p.ign! };
}

async function cup(game: Game, mode: MatchMode, extra: Record<string, string> = {}) {
  return createTournament(admin, {
    game,
    mode,
    title: `${game} ${mode} Cup`,
    startsAt: inDays(3),
    prizePool: "1000",
    ...extra,
  });
}

async function registerTeam(
  t: { entryMatchId: string | null; game: Game; mode: MatchMode },
  substitutes: { gameId: string; ign?: string }[] = [],
  teamName = `Team ${++seq}`,
) {
  const captain = await createPlayer(t.game);
  const r = await registerForMatch(actor(captain), {
    matchId: t.entryMatchId!,
    teamName,
    players: teammates(t.game, t.mode),
    substitutes,
  });
  return { captain, registrationId: r.registrationId, status: r.status };
}

const membersOf = (registrationId: string) =>
  testDb().registrationMember.findMany({ where: { registrationId }, orderBy: { id: "asc" } });

describe("registering a team with a substitute: Free Fire 4v4, BGMI Squad, Valorant 5v5", () => {
  for (const [game, mode] of [
    ["FREE_FIRE", "FOUR_V_FOUR"],
    ["BGMI", "SQUAD"],
    ["VALORANT", "FIVE_V_FIVE"],
  ] as const) {
    it(`${game} ${mode}: the sub is on the roster, marked as sub, and doesn't change the team size`, async () => {
      const t = await cup(game, mode);
      const sub = await createPlayer(game);
      const { status, registrationId } = await registerTeam(t, [await idOf(sub, game)]);
      expect(status).toBe("CONFIRMED");
      const members = await membersOf(registrationId);
      expect(members.filter((m) => !m.isSub)).toHaveLength(SIZE[mode]!);
      expect(members.filter((m) => m.isSub).map((m) => m.userId)).toEqual([sub.id]);
      // The substitute is told too (and gets the room like everyone on the roster).
      expect(
        await testDb().notification.count({
          where: { userId: sub.id, type: "REGISTRATION_CONFIRMED" },
        }),
      ).toBe(1);
      // One entry = one slot, substitute or not.
      expect(await testDb().registration.count({ where: { matchId: t.entryMatchId! } })).toBe(1);
    });
  }

  it("teams without a substitute register exactly as before", async () => {
    const t = await cup("BGMI", "SQUAD");
    const { registrationId } = await registerTeam(t);
    const members = await membersOf(registrationId);
    expect(members).toHaveLength(4);
    expect(members.every((m) => !m.isSub)).toBe(true);
  });
});

describe("substitute rules, enforced on the server", () => {
  it("respects the tournament's limit; solo tournaments and scrims take none", async () => {
    const t = await cup("BGMI", "SQUAD"); // default: 1
    const [a, b] = await Promise.all([createPlayer("BGMI"), createPlayer("BGMI")]);
    await expect(
      registerTeam(t, [await idOf(a, "BGMI"), await idOf(b, "BGMI")]),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      fieldErrors: { substitutes: expect.any(Array) },
    });

    const solo = await cup("BGMI", "SOLO");
    const p = await createPlayer("BGMI");
    await expect(
      registerForMatch(actor(p), {
        matchId: solo.entryMatchId!,
        substitutes: [await idOf(a, "BGMI")],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    const scrim = await createMatch(admin.id, { game: "BGMI", mode: "SQUAD", maxSlots: 25 });
    const cap = await createPlayer("BGMI");
    await expect(
      registerForMatch(actor(cap), {
        matchId: scrim.id,
        teamName: "Scrimmers",
        players: teammates("BGMI", "SQUAD"),
        substitutes: [await idOf(a, "BGMI")],
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      message: "This tournament doesn't take substitutes.",
    });
  });

  it("validates the substitute's ID per game and needs an account with it", async () => {
    const ff = await cup("FREE_FIRE", "FOUR_V_FOUR");
    await expect(registerTeam(ff, [{ gameId: "12ab", ign: "Nope" }])).rejects.toMatchObject({
      code: "VALIDATION",
      fieldErrors: { "substitutes.0": expect.any(Array) },
    });
    await expect(registerTeam(ff, [{ gameId: "99999999", ign: "Nobody" }])).rejects.toMatchObject({
      code: "VALIDATION",
      fieldErrors: { "substitutes.0": [expect.stringMatching(/No account has this/)] },
    });
    const val = await cup("VALORANT", "FIVE_V_FIVE");
    await expect(registerTeam(val, [{ gameId: "NoTagHere" }])).rejects.toMatchObject({
      code: "VALIDATION",
    });
    // The right ID with the wrong in-game name is not that account.
    const sub = await createPlayer("FREE_FIRE");
    const { gameId } = await idOf(sub, "FREE_FIRE");
    await expect(registerTeam(ff, [{ gameId, ign: "Someone Else" }])).rejects.toMatchObject({
      code: "VALIDATION",
    });
  });

  it("one team per player per tournament, as main or sub, by account and by game ID", async () => {
    const t = await cup("BGMI", "SQUAD", { substitutesAllowed: "2" });
    const sub = await createPlayer("BGMI");
    const first = await registerTeam(t, [await idOf(sub, "BGMI")]);
    // Already a sub of another team.
    await expect(registerTeam(t, [await idOf(sub, "BGMI")])).rejects.toMatchObject({
      code: "CONFLICT",
    });
    // A main player of another team (by account: the other captain).
    await expect(registerTeam(t, [await idOf(first.captain, "BGMI")])).rejects.toMatchObject({
      code: "CONFLICT",
    });
    // A main player of another team entered by game ID only (no account): blocked by ID.
    const mainNoAccount = (await membersOf(first.registrationId)).find((m) => !m.userId)!;
    const acct = await createUser({
      games: [{ game: "BGMI", gameId: mainNoAccount.gameId!, ign: mainNoAccount.ign! }],
    });
    await expect(registerTeam(t, [await idOf(acct, "BGMI")])).rejects.toMatchObject({
      code: "CONFLICT",
    });
    // The same player twice on one team (as main and as sub).
    const cap = await createPlayer("BGMI");
    await expect(
      registerForMatch(actor(cap), {
        matchId: t.entryMatchId!,
        teamName: "Twice",
        players: teammates("BGMI", "SQUAD"),
        substitutes: [await idOf(cap, "BGMI")],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
  });
});

describe("captain edits substitutes until registration closes", () => {
  it("captain can add, change and remove a sub before the deadline; everything is audited", async () => {
    const t = await cup("VALORANT", "FIVE_V_FIVE");
    const { captain, registrationId } = await registerTeam(t);
    const [s1, s2] = await Promise.all([createPlayer("VALORANT"), createPlayer("VALORANT")]);
    await setSubstitutes(actor(captain), {
      matchId: t.entryMatchId!,
      substitutes: [await idOf(s1, "VALORANT")],
    });
    await setSubstitutes(actor(captain), {
      matchId: t.entryMatchId!,
      substitutes: [await idOf(s2, "VALORANT")],
    });
    expect((await membersOf(registrationId)).filter((m) => m.isSub).map((m) => m.userId)).toEqual([
      s2.id,
    ]);
    await setSubstitutes(actor(captain), { matchId: t.entryMatchId!, substitutes: [] });
    expect((await membersOf(registrationId)).some((m) => m.isSub)).toBe(false);
    const audit = await testDb().auditLog.findMany({
      where: { action: "registration.substitutes", entityId: registrationId },
    });
    expect(audit).toHaveLength(3);
    expect(audit.every((a) => a.actorId === captain.id)).toBe(true);
  });

  it("refuses anyone but the captain, and the captain after registration closed", async () => {
    const t = await cup("BGMI", "SQUAD");
    const sub = await createPlayer("BGMI");
    const { captain } = await registerTeam(t, [await idOf(sub, "BGMI")]);
    const outsider = await createPlayer("BGMI");
    const input = { matchId: t.entryMatchId!, substitutes: [] };
    // The substitute (on the roster) and an outsider are not the captain.
    await expect(setSubstitutes(actor(sub), input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(setSubstitutes(actor(outsider), input)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(setSubstitutes(null, input)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await testDb().match.update({
      where: { id: t.entryMatchId! },
      data: { status: "REGISTRATION_CLOSED" },
    });
    await expect(setSubstitutes(actor(captain), input)).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });
});

describe("admins after registration closes", () => {
  it("admin edits subs after the deadline; non-admins can't", async () => {
    const t = await cup("BGMI", "SQUAD");
    const { registrationId, captain } = await registerTeam(t);
    await testDb().match.update({
      where: { id: t.entryMatchId! },
      data: { status: "REGISTRATION_CLOSED" },
    });
    const sub = await createPlayer("BGMI");
    await expect(
      adminSetSubstitutes(actor(captain), { registrationId, substitutes: [] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await adminSetSubstitutes(admin, { registrationId, substitutes: [await idOf(sub, "BGMI")] });
    expect((await membersOf(registrationId)).find((m) => m.isSub)?.userId).toBe(sub.id);
    expect(
      await testDb().auditLog.count({
        where: { action: "registration.substitutes.admin", actorId: admin.id },
      }),
    ).toBe(1);
  });

  it("swaps a main player with the sub between games only; played games keep who played", async () => {
    const t = await cup("VALORANT", "FIVE_V_FIVE");
    const sub = await createPlayer("VALORANT");
    const team = await registerTeam(t, [await idOf(sub, "VALORANT")], "Alpha");
    await registerTeam(t, [], "Bravo");
    await testDb().match.update({
      where: { id: t.entryMatchId! },
      data: { status: "REGISTRATION_CLOSED" },
    });
    // Drawing the bracket copies the roster into the game: the sub stays a sub there.
    await generateBracket(admin, { tournamentId: t.id, firstRoundStartsAt: inDays(3) });
    const game1 = await testDb().registration.findFirstOrThrow({
      where: { userId: team.captain.id, match: { tournamentId: t.id, isEntryList: false } },
      include: { members: true, match: true },
    });
    expect(game1.members.filter((m) => m.isSub).map((m) => m.userId)).toEqual([sub.id]);

    const entryMembers = await membersOf(team.registrationId);
    const benchMe = entryMembers.find((m) => !m.isSub && m.userId !== team.captain.id)!;
    const theSub = entryMembers.find((m) => m.isSub)!;
    const swap = {
      registrationId: team.registrationId,
      mainMemberId: benchMe.id,
      subMemberId: theSub.id,
    };

    // Not during a game.
    await testDb().match.update({ where: { id: game1.matchId }, data: { status: "LIVE" } });
    await expect(adminSwapSubstitute(admin, swap)).rejects.toMatchObject({ code: "CONFLICT" });
    // After it: game 1 is played; a later game hasn't started yet.
    await testDb().match.update({ where: { id: game1.matchId }, data: { status: "COMPLETED" } });
    const game2 = await createMatch(admin.id, {
      game: "VALORANT",
      mode: "FIVE_V_FIVE",
      title: "Alpha v Charlie",
      startsAt: addDays(new Date(), 4),
      maxSlots: 2,
      status: "UPCOMING",
      tournamentId: t.id,
    });
    const copy2 = await testDb().registration.create({
      data: { matchId: game2.id, userId: team.captain.id, status: "CONFIRMED", position: 1 },
    });
    await testDb().registrationMember.createMany({
      data: entryMembers.map((m) => ({
        registrationId: copy2.id,
        matchId: game2.id,
        userId: m.userId,
        gameId: m.gameId,
        ign: m.ign,
        isSub: m.isSub,
        status: "CONFIRMED" as const,
      })),
    });
    await expect(adminSwapSubstitute(actor(team.captain), swap)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await adminSwapSubstitute(admin, swap)).toEqual({ gamesUpdated: 1 });

    const flags = async (registrationId: string) =>
      Object.fromEntries((await membersOf(registrationId)).map((m) => [m.gameId, m.isSub]));
    // Sign-up and the game to come: the sub plays, the benched player is the sub.
    for (const id of [team.registrationId, copy2.id]) {
      const f = await flags(id);
      expect(f[theSub.gameId!], id).toBe(false);
      expect(f[benchMe.gameId!], id).toBe(true);
    }
    // The game already played still records who played it.
    const played = await flags(game1.id);
    expect(played[theSub.gameId!]).toBe(true);
    expect(played[benchMe.gameId!]).toBe(false);

    const audit = await testDb().auditLog.findFirstOrThrow({
      where: { action: "registration.substitutes.swap" },
    });
    expect(audit).toMatchObject({ actorId: admin.id, entityId: team.registrationId });
    expect(audit.createdAt).toBeInstanceOf(Date);
  });

  it("the tournament setting: 0-2 for teams, 0 for solo, never below a team's current subs", async () => {
    await expect(cup("BGMI", "SOLO", { substitutesAllowed: "1" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(cup("BGMI", "SQUAD", { substitutesAllowed: "3" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    const t = await cup("BGMI", "SQUAD", { substitutesAllowed: "2" });
    const [a, b] = await Promise.all([createPlayer("BGMI"), createPlayer("BGMI")]);
    await registerTeam(t, [await idOf(a, "BGMI"), await idOf(b, "BGMI")]);
    const base = { tournamentId: t.id, title: t.title, prizePool: "1000", rulesMarkdown: "" };
    await expect(
      updateTournament(admin, { ...base, substitutesAllowed: "1" }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await updateTournament(admin, { ...base, substitutesAllowed: "2" });
    expect(
      (await testDb().tournament.findUniqueOrThrow({ where: { id: t.id } })).substitutesAllowed,
    ).toBe(2);
  });
});
