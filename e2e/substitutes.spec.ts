import { expect, test, type Page } from "@playwright/test";
import { loginViaUi } from "./support/auth";
import { e2eDb } from "./support/db";

/**
 * Substitutes (DECISIONS M84) in Free Fire 4v4, BGMI Squad and Valorant 5v5 tournaments: the
 * captain registers a team with a sub, the sub is labelled SUB, the captain can't edit after
 * registration closes, and an admin swaps the sub in (audited).
 */
test.describe.configure({ mode: "serial" });

const CASES = [
  {
    game: "FREE_FIRE" as const,
    slug: "free-fire",
    mode: "FOUR_V_FOUR" as const,
    format: "BRACKET" as const,
    dialog: "Free Fire 4v4 registration",
    rule: "4v4: 4 + 1 substitute",
    captain: { phone: "9811100911", id: "9110000911", ign: "FF Cap" },
    sub: { phone: "9811100912", id: "9110000912", ign: "FF Bench" },
    mates: [
      { id: "9110000921", ign: "FF Two" },
      { id: "9110000922", ign: "FF Three" },
      { id: "9110000923", ign: "FF Four" },
    ],
  },
  {
    game: "BGMI" as const,
    slug: "bgmi",
    mode: "SQUAD" as const,
    format: "LOBBY_POINTS" as const,
    dialog: "BGMI Squad registration",
    rule: "Squad: 4 + 1 substitute",
    captain: { phone: "9811100913", id: "8110000913", ign: "BG Cap" },
    sub: { phone: "9811100914", id: "8110000914", ign: "BG Bench" },
    mates: [
      { id: "8110000931", ign: "BG Two" },
      { id: "8110000932", ign: "BG Three" },
      { id: "8110000933", ign: "BG Four" },
    ],
  },
  {
    game: "VALORANT" as const,
    slug: "valorant",
    mode: "FIVE_V_FIVE" as const,
    format: "BRACKET" as const,
    dialog: "Valorant 5v5 registration",
    rule: "5v5: 5 + 1 substitute",
    captain: { phone: "9811100915", id: "ValCap#AP1", ign: "ValCap#AP1" },
    sub: { phone: "9811100916", id: "ValBench#AP1", ign: "ValBench#AP1" },
    mates: [
      { id: "ValTwo#AP1", ign: "" },
      { id: "ValThree#AP1", ign: "" },
      { id: "ValFour#AP1", ign: "" },
      { id: "ValFive#AP1", ign: "" },
    ],
  },
];

const entryIds: Record<string, { tournamentId: string; entryId: string }> = {};

async function switchUser(page: Page, phone: string, returnTo: string) {
  await page.context().clearCookies();
  await loginViaUi(page, phone, returnTo);
  await page.waitForURL((u) => u.pathname !== "/login");
}

test.beforeAll(async () => {
  const db = e2eDb();
  const admin = await db.user.findUniqueOrThrow({ where: { phone: "+919999900001" } });
  const startsAt = new Date(Date.now() + 2 * 86400_000);
  const weekOf = new Date(
    Date.UTC(startsAt.getUTCFullYear(), startsAt.getUTCMonth(), startsAt.getUTCDate()),
  );
  for (const c of CASES) {
    for (const [p, name] of [
      [c.captain, `${c.game} Captain`],
      [c.sub, `${c.game} Sub`],
    ] as const) {
      await db.user.deleteMany({ where: { phone: `+91${p.phone}` } });
      await db.user.create({
        data: {
          phone: `+91${p.phone}`,
          displayName: name,
          dateOfBirth: new Date("2001-01-01"),
          gameProfiles: {
            create:
              c.game === "VALORANT"
                ? { game: c.game, gameId: p.id.toLowerCase(), ign: p.ign, region: "AP" }
                : { game: c.game, gameId: p.id, ign: p.ign },
          },
        },
      });
    }
    const t = await db.tournament.create({
      data: {
        game: c.game,
        title: `E2E Subs ${c.mode}`,
        format: c.format,
        mode: c.mode,
        startsAt,
        weekOf,
        prizePoolPaise: 100000,
      },
    });
    const entry = await db.match.create({
      data: {
        game: c.game,
        kind: "TOURNAMENT",
        mode: c.mode,
        title: `E2E Subs ${c.mode} — sign-up`,
        startsAt,
        registrationClosesAt: new Date(startsAt.getTime() - 1800_000),
        maxSlots: 2,
        status: "REGISTRATION_OPEN",
        isEntryList: true,
        tournamentId: t.id,
        createdById: admin.id,
      },
    });
    await db.tournament.update({ where: { id: t.id }, data: { entryMatchId: entry.id } });
    entryIds[c.game] = { tournamentId: t.id, entryId: entry.id };
  }
});

// Leave other specs the tournament pages they expect: these tournaments are this week's too.
test.afterAll(async () => {
  await e2eDb().tournament.updateMany({
    where: { id: { in: Object.values(entryIds).map((e) => e.tournamentId) } },
    data: { cancelledAt: new Date(), cancelReason: "E2E substitutes spec done" },
  });
});

for (const c of CASES) {
  test(`${c.game} ${c.mode}: captain registers a team with a substitute, shown as SUB`, async ({
    page,
  }) => {
    const { tournamentId, entryId } = entryIds[c.game]!;
    const url = `/tournament/${c.slug}?t=${tournamentId}`;
    await switchUser(page, c.captain.phone, url);
    await page.goto(url);
    // The tournament states its team rule.
    await expect(page.getByText(c.rule)).toBeVisible();
    const panel = page.getByRole("region", { name: "Registration" });
    await panel.getByRole("button", { name: "Register team" }).click();
    const dialog = page.getByRole("dialog", { name: c.dialog });
    await dialog.getByLabel("Team name").fill(`${c.game} Subs Squad`);
    for (const [i, m] of c.mates.entries()) {
      const row = dialog.getByRole("group", { name: `Player ${i + 2}` });
      await row.getByRole("textbox").first().fill(m.id);
      if (m.ign) await row.getByLabel("Exact in-game name").fill(m.ign);
    }
    const subs = dialog.getByRole("group", { name: /Substitute/ });
    await subs.getByRole("button", { name: "+ Add a substitute" }).click();
    await subs.getByRole("textbox").first().fill(c.sub.id);
    if (c.game !== "VALORANT") await subs.getByLabel("Exact in-game name").fill(c.sub.ign);
    await dialog.getByRole("button", { name: "Register team" }).click();
    await expect(dialog).toBeHidden();
    await expect(panel.getByRole("status")).toContainText("Confirmed");
    // The roster shows the substitute labelled SUB, and the captain can still change subs.
    const subLine = panel.getByRole("listitem").filter({ hasText: c.sub.ign });
    await expect(subLine).toContainText("SUB");
    await expect(panel.getByRole("button", { name: "Edit substitutes" })).toBeVisible();

    const reg = await e2eDb().registration.findFirstOrThrow({
      where: { matchId: entryId },
      include: { members: true },
    });
    expect(reg.members.filter((m) => m.isSub).map((m) => m.ign)).toEqual([c.sub.ign]);
    expect(reg.members.filter((m) => !m.isSub)).toHaveLength(c.mates.length + 1);
  });
}

test("registration closes: captains can't edit substitutes; an admin swaps the sub in, audited", async ({
  page,
}) => {
  const db = e2eDb();
  for (const c of CASES) {
    await db.match.update({
      where: { id: entryIds[c.game]!.entryId },
      data: { status: "REGISTRATION_CLOSED" },
    });
  }
  for (const c of CASES) {
    const url = `/tournament/${c.slug}?t=${entryIds[c.game]!.tournamentId}`;
    await switchUser(page, c.captain.phone, url);
    await page.goto(url);
    const panel = page.getByRole("region", { name: "Registration" });
    // Once closed, the tournament page shows no registration controls at all, and the server
    // refuses the captain's change (CONFLICT; tests/integration/substitutes.test.ts).
    await expect(panel).toContainText("Registration is closed.");
    await expect(page.getByRole("button", { name: /substitute/i })).toHaveCount(0);
    const res = await page.request.post("/api/registration", {
      headers: { origin: new URL(page.url()).origin, "content-type": "application/json" },
      data: {
        op: "substitutes",
        input: { matchId: entryIds[c.game]!.entryId, substitutes: [] },
      },
    });
    expect(await res.json()).toMatchObject({ ok: false, code: "CONFLICT" });
  }

  await switchUser(page, "9999900001", "/admin");
  for (const c of CASES) {
    const { entryId } = entryIds[c.game]!;
    await page.goto(`/admin/matches/${entryId}`);
    const row = page.getByRole("row").filter({ hasText: `${c.game} Subs Squad` });
    await expect(row).toContainText("SUB");
    await row.getByRole("button", { name: "Swap" }).click();
    await expect(page.getByText("Players swapped")).toBeVisible();
    const members = (
      await db.registration.findFirstOrThrow({
        where: { matchId: entryId },
        include: { members: true },
      })
    ).members;
    // The sub now plays; the captain (first in the list) is benched.
    expect(members.find((m) => m.ign === c.sub.ign)?.isSub).toBe(false);
    expect(members.filter((m) => m.isSub)).toHaveLength(1);
    const audit = await db.auditLog.findFirst({
      where: { action: "registration.substitutes.swap", entityId: members[0]!.registrationId },
    });
    expect(audit?.actorId).toBeTruthy();
  }
});
