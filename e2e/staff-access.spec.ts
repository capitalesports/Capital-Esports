import { expect, test, type Page } from "@playwright/test";
import { loginViaUi } from "./support/auth";
import { e2eDb } from "./support/db";
import { createOpenScrim } from "./support/fixtures";

/**
 * Staff access (DECISIONS M82): the owner gives a player account view-only access to four
 * sections, the player sees only those and can't change anything, the owner removes it and the
 * player is locked out at once.
 */
test.describe.configure({ mode: "serial" });

const VIEWER_PHONE = "9811100777";
const VIEWER_NAME = "Staff Viewer E2E";

async function asOwner(page: Page) {
  await loginViaUi(page, "9999900001", "/admin/staff");
  // The seeded owner's profile is incomplete, so login may stop at /profile first.
  await page.waitForURL((url) => url.pathname !== "/login");
  await page.goto("/admin/staff");
}

async function asViewer(page: Page, to = "/admin") {
  await loginViaUi(page, VIEWER_PHONE, to);
  await page.waitForURL((url) => url.pathname !== "/login");
}

test("owner gives view-only access; the viewer sees four sections and can't edit; removal locks them out", async ({
  browser,
}) => {
  const db = e2eDb();
  await db.user.deleteMany({ where: { phone: `+91${VIEWER_PHONE}` } });
  await db.user.create({
    data: {
      phone: `+91${VIEWER_PHONE}`,
      displayName: VIEWER_NAME,
      email: "staff.viewer.e2e@example.com",
      emailVerifiedAt: new Date(),
      dateOfBirth: new Date("2000-01-01"),
    },
  });
  const scrim = await createOpenScrim({
    title: "Staff View Scrim",
    game: "FREE_FIRE",
    mode: "SOLO",
    maxSlots: 12,
    minutesFromNow: 600,
  });

  // 1. The owner adds the viewer with the ready-made preset.
  const ownerCtx = await browser.newContext();
  const owner = await ownerCtx.newPage();
  await asOwner(owner);
  await expect(owner.getByRole("heading", { name: "Staff access" })).toBeVisible();
  await owner.getByLabel("Email or username").fill("staff.viewer.e2e");
  await owner.getByRole("button", { name: "Search" }).click();
  await owner.getByRole("button", { name: "Give access" }).click();
  await owner
    .getByRole("button", { name: "Viewer: Tournaments, Teams, Results, Matches (view only)" })
    .click();
  await expect(owner.getByRole("checkbox", { name: "Matches: view" })).toBeChecked();
  await expect(owner.getByRole("checkbox", { name: "Matches: edit" })).not.toBeChecked();
  await expect(owner.getByRole("checkbox", { name: "Users: view" })).not.toBeChecked();
  await owner.getByRole("button", { name: "Save access" }).click();
  await expect(owner.getByText("Staff access saved")).toBeVisible();
  const row = owner.getByRole("listitem").filter({ hasText: VIEWER_NAME });
  await expect(row).toContainText(
    "Matches (view), Results (view), Teams (view), Tournaments (view)",
  );

  // 2. The viewer sees only the four sections.
  const viewerCtx = await browser.newContext();
  const viewer = await viewerCtx.newPage();
  await asViewer(viewer);
  const nav = viewer.getByRole("navigation", { name: "Admin" });
  await expect(nav.getByRole("link")).toHaveText(["Matches", "Results", "Teams", "Tournaments"]);
  for (const hidden of ["/admin/users", "/admin/payments", "/admin/staff", "/admin/audit"]) {
    await viewer.goto(hidden);
    await expect(viewer.getByRole("heading", { name: "Page not found" }), hidden).toBeVisible();
  }

  // 3. …and can't change anything: view-only banner, every control that writes is disabled,
  //    create/edit pages are 404s. (The server refuses the actions too: tests/integration.)
  await viewer.goto(`/admin/matches/${scrim.id}`);
  await expect(viewer.getByRole("status").filter({ hasText: "View only" })).toBeVisible();
  const enabled = await viewer
    .locator("main")
    .evaluate((main) =>
      [...main.querySelectorAll<HTMLButtonElement>("button, input, select, textarea")]
        .filter((el) => !el.closest('form[method="get" i]') && !el.disabled)
        .map((el) => el.outerHTML.slice(0, 80)),
    );
  expect(enabled).toEqual([]);
  await viewer.goto(`/admin/matches/${scrim.id}/edit`);
  await expect(viewer.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await viewer.goto("/admin/matches");
  // Search/filter still works for a viewer.
  await expect(viewer.locator('main form[method="get"] button').first()).toBeEnabled();

  // 4. The owner removes access: the viewer's next request is refused.
  owner.once("dialog", (d) => void d.accept());
  await row.getByRole("button", { name: "Remove access" }).click();
  await expect(owner.getByText("Access removed")).toBeVisible();
  await expect(owner.getByText(VIEWER_NAME)).toHaveCount(0);
  await viewer.goto("/admin/matches");
  await expect(viewer.getByRole("heading", { name: "Page not found" })).toBeVisible();

  // Every grant and removal is in the audit log, by the owner.
  const ownerId = (await db.user.findUniqueOrThrow({ where: { phone: "+919999900001" } })).id;
  const audit = await db.auditLog.findMany({
    where: { action: { in: ["staff.grant", "staff.remove"] }, actorId: ownerId },
  });
  expect(audit.map((a) => a.action).sort()).toEqual(["staff.grant", "staff.remove"]);

  await ownerCtx.close();
  await viewerCtx.close();
});
