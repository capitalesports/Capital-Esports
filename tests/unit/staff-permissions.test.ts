import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ADMIN_SECTIONS, navForViewer } from "@/lib/admin-nav";
import {
  can,
  canSeePaymentDetails,
  canSeePersonalData,
  describePermissions,
  isAccessActive,
  levelForPath,
  normalizePermissions,
  STAFF_PRESETS,
  STAFF_SECTIONS,
  staffCanOpen,
  staffSectionForPath,
} from "@/lib/staff-permissions";

const ROOT = path.resolve(import.meta.dirname, "../..");
const viewer = STAFF_PRESETS.find((p) => p.id === "viewer")!.permissions;
const full = STAFF_PRESETS.find((p) => p.id === "full")!.permissions;

describe("staff permissions (DECISIONS M82)", () => {
  it("cover every admin sidebar section, nothing more", () => {
    expect(STAFF_SECTIONS.map((s) => [s.href, s.label])).toEqual(
      ADMIN_SECTIONS.map((s) => [s.href, s.label]),
    );
  });

  it("edit includes view; nothing granted means nothing", () => {
    expect(can({ matches: "edit" }, "matches", "view")).toBe(true);
    expect(can({ matches: "edit" }, "matches", "edit")).toBe(true);
    expect(can({ matches: "view" }, "matches", "edit")).toBe(false);
    expect(can({ matches: "view" }, "teams", "view")).toBe(false);
    expect(can(null, "matches", "view")).toBe(false);
    expect(can({}, "matches", "view")).toBe(false);
  });

  it("never trusts stored JSON: unknown sections and levels are dropped", () => {
    expect(
      normalizePermissions({ matches: "edit", staff: "edit", teams: "admin", users: "view", x: 1 }),
    ).toEqual({ matches: "edit", users: "view" });
    for (const bad of [null, "edit", 5, ["matches"], undefined]) {
      expect(normalizePermissions(bad)).toEqual({});
    }
  });

  it("presets: the viewer sees four sections and edits none; full admin edits everything", () => {
    expect(viewer).toEqual({
      tournaments: "view",
      teams: "view",
      results: "view",
      matches: "view",
    });
    for (const s of STAFF_SECTIONS) expect(can(full, s.key, "edit"), s.key).toBe(true);
    // The light preset never reaches personal data, money or the audit trail.
    for (const s of STAFF_SECTIONS.filter((x) => x.sensitive)) {
      expect(can(viewer, s.key, "view"), s.key).toBe(false);
    }
    expect(STAFF_SECTIONS.filter((s) => s.sensitive).map((s) => s.key)).toEqual([
      "users",
      "deletion-requests",
      "payments",
      "refunds",
      "payouts",
      "audit",
    ]);
  });

  it("paths: sections and levels, unknown paths denied, Staff access never", () => {
    expect(staffSectionForPath("/admin/matches/abc")).toBe("matches");
    expect(staffSectionForPath("/admin/matchesx")).toBeNull();
    expect(levelForPath("/admin/matches/new")).toBe("edit");
    expect(levelForPath("/admin/matches/abc/edit")).toBe("edit");
    expect(levelForPath("/admin/matches/abc")).toBe("view");
    expect(staffCanOpen(viewer, "/admin")).toBe(true);
    expect(staffCanOpen(viewer, "/admin/matches")).toBe(true);
    expect(staffCanOpen(viewer, "/admin/matches/abc")).toBe(true);
    expect(staffCanOpen(viewer, "/admin/matches/new")).toBe(false);
    expect(staffCanOpen(viewer, "/admin/matches/abc/edit")).toBe(false);
    expect(staffCanOpen(viewer, "/admin/users")).toBe(false);
    expect(staffCanOpen(full, "/admin/staff")).toBe(false);
    expect(staffCanOpen(full, "/admin/something-new")).toBe(false);
  });

  it("personal and payment details need Users / Payments access", () => {
    expect(canSeePersonalData(viewer)).toBe(false);
    expect(canSeePaymentDetails(viewer)).toBe(false);
    expect(canSeePersonalData({ users: "view" })).toBe(true);
    expect(canSeePaymentDetails({ payments: "view" })).toBe(true);
  });

  it("expiry", () => {
    const now = new Date("2026-12-04T10:00:00Z");
    expect(isAccessActive(null, now)).toBe(true);
    expect(isAccessActive(new Date("2026-12-04T10:00:01Z"), now)).toBe(true);
    expect(isAccessActive(new Date("2026-12-04T10:00:00Z"), now)).toBe(false);
  });

  it("sidebar: owners get Staff access, staff only their sections, moderators as before", () => {
    const owner = navForViewer("ADMIN", null);
    expect(owner.at(-1)).toEqual({ href: "/admin/staff", label: "Staff access", edit: true });
    expect(owner).toHaveLength(ADMIN_SECTIONS.length + 1);
    expect(navForViewer("PLAYER", viewer).map((s) => [s.label, s.edit])).toEqual([
      ["Matches", false],
      ["Results", false],
      ["Teams", false],
      ["Tournaments", false],
    ]);
    expect(navForViewer("MODERATOR", null).map((s) => s.label)).toEqual([
      "Matches",
      "Results",
      "Teams",
      "Reports",
    ]);
    expect(navForViewer("PLAYER", null)).toEqual([]);
    expect(describePermissions(viewer)).toBe(
      "Matches (view), Results (view), Teams (view), Tournaments (view)",
    );
  });
});

describe("every admin write names its section (server-side enforcement)", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name === "actions.ts" || name === "route.ts") files.push(p);
    }
  };
  walk(path.join(ROOT, "app/admin"));

  it("server actions guard with their own folder's section (or the owner guard)", () => {
    const actionFiles = files.filter((f) => f.endsWith("actions.ts"));
    expect(actionFiles.length).toBeGreaterThanOrEqual(14);
    for (const f of actionFiles) {
      const src = readFileSync(f, "utf8");
      const section = path
        .relative(path.join(ROOT, "app/admin"), path.dirname(f))
        .split(path.sep)[0]!;
      const calls = [...src.matchAll(/require(Admin|Moderator)\(([^)]*)\)/g)];
      for (const [call, , arg] of calls) {
        expect(arg, `${path.relative(ROOT, f)}: ${call}`).toBe(`"${section}"`);
      }
      // Every exported action calls a guard.
      const exported = [...src.matchAll(/export async function (\w+)/g)].map((m) => m[1]);
      for (const name of exported) {
        const body = src.slice(src.indexOf(`export async function ${name}`));
        const end = body.indexOf("\nexport ", 1);
        expect(
          /require(Admin|Moderator|Owner)\(|usersWriter\(/.test(
            end < 0 ? body : body.slice(0, end),
          ),
          `${path.relative(ROOT, f)}: ${name}`,
        ).toBe(true);
      }
    }
  });

  it("export routes read through the section guard", () => {
    for (const f of files.filter((x) => x.endsWith("route.ts"))) {
      expect(readFileSync(f, "utf8"), path.relative(ROOT, f)).toMatch(/requireSectionReader\("/);
    }
  });
});
