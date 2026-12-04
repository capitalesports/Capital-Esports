/**
 * Staff access (DECISIONS M82): the owner gives a player account access to chosen admin sections,
 * each at "view" or "edit" level. Pure and unit-tested; enforced on the server in
 * server/auth/guards.ts (actions, routes, pages) and reflected in the admin UI.
 *
 * Who is who:
 * - Owner = a user with role ADMIN: full access, as before; only owners manage staff access.
 * - Moderator (role MODERATOR): the fixed moderator sections, as before (lib/admin-nav.ts).
 * - Staff = a player account with an active StaffAccess row: exactly the sections granted here.
 */

export type StaffLevel = "view" | "edit";

export interface StaffSection {
  key: string;
  label: string;
  href: string;
  /** Personal data, money or the audit trail: off in a new grant, never part of a light preset. */
  sensitive: boolean;
}

/** One entry per admin sidebar section (a unit test keeps it equal to lib/admin-nav.ts). */
export const STAFF_SECTIONS = [
  { key: "matches", label: "Matches", href: "/admin/matches", sensitive: false },
  { key: "results", label: "Results", href: "/admin/results", sensitive: false },
  { key: "teams", label: "Teams", href: "/admin/teams", sensitive: false },
  { key: "reports", label: "Reports", href: "/admin/reports", sensitive: false },
  { key: "tournaments", label: "Tournaments", href: "/admin/tournaments", sensitive: false },
  { key: "users", label: "Users", href: "/admin/users", sensitive: true },
  {
    key: "deletion-requests",
    label: "Deletion requests",
    href: "/admin/deletion-requests",
    sensitive: true,
  },
  { key: "seasons", label: "Seasons", href: "/admin/seasons", sensitive: false },
  { key: "points", label: "Points", href: "/admin/points", sensitive: false },
  { key: "payments", label: "Payment approvals", href: "/admin/payments", sensitive: true },
  { key: "refunds", label: "Refunds", href: "/admin/refunds", sensitive: true },
  { key: "payouts", label: "Prizes", href: "/admin/payouts", sensitive: true },
  { key: "content", label: "Content", href: "/admin/content", sensitive: false },
  { key: "announcements", label: "Announcements", href: "/admin/announcements", sensitive: false },
  { key: "referrals", label: "Referrals", href: "/admin/referrals", sensitive: false },
  { key: "audit", label: "Audit log", href: "/admin/audit", sensitive: true },
] as const satisfies readonly StaffSection[];

export type StaffSectionKey = (typeof STAFF_SECTIONS)[number]["key"];

/** Granted sections; a missing key means no access. */
export type StaffPermissions = Partial<Record<StaffSectionKey, StaffLevel>>;

/** The owner-only Staff access page (never grantable). */
export const STAFF_ACCESS_HREF = "/admin/staff";

const KEYS = new Set<string>(STAFF_SECTIONS.map((s) => s.key));

export function isStaffSectionKey(key: string): key is StaffSectionKey {
  return KEYS.has(key);
}

/** Keeps only known sections with a known level (stored JSON is never trusted as-is). */
export function normalizePermissions(input: unknown): StaffPermissions {
  const out: StaffPermissions = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [key, level] of Object.entries(input as Record<string, unknown>)) {
    if (isStaffSectionKey(key) && (level === "view" || level === "edit")) out[key] = level;
  }
  return out;
}

/** "edit" includes "view". */
export function can(
  permissions: StaffPermissions | null | undefined,
  section: StaffSectionKey,
  level: StaffLevel,
): boolean {
  const granted = permissions?.[section];
  if (!granted) return false;
  return level === "view" || granted === "edit";
}

export function hasAnySection(permissions: StaffPermissions | null | undefined): boolean {
  return !!permissions && Object.keys(permissions).length > 0;
}

/** A grant counts until its expiry (none = until removed). */
export function isAccessActive(expiresAt: Date | null | undefined, now = new Date()): boolean {
  return !expiresAt || expiresAt.getTime() > now.getTime();
}

/** The section an admin path belongs to (null for the dashboard and unknown paths). */
export function staffSectionForPath(pathname: string): StaffSectionKey | null {
  const s = STAFF_SECTIONS.find((x) => pathname === x.href || pathname.startsWith(`${x.href}/`));
  return s ? s.key : null;
}

/** Create and edit forms (…/new, …/edit) need edit access; every other admin page needs view. */
export function levelForPath(pathname: string): StaffLevel {
  return /\/(new|edit)\/?$/.test(pathname) ? "edit" : "view";
}

/** Whether staff with these permissions may open this admin path. Unknown paths: denied. */
export function staffCanOpen(permissions: StaffPermissions, pathname: string): boolean {
  if (pathname === "/admin" || pathname === "/admin/") return true;
  const section = staffSectionForPath(pathname);
  return section ? can(permissions, section, levelForPath(pathname)) : false;
}

export interface StaffPreset {
  id: string;
  label: string;
  permissions: StaffPermissions;
}

export const STAFF_PRESETS: readonly StaffPreset[] = [
  {
    id: "viewer",
    label: "Viewer: Tournaments, Teams, Results, Matches (view only)",
    permissions: { tournaments: "view", teams: "view", results: "view", matches: "view" },
  },
  {
    id: "full",
    label: "Full admin (except staff management)",
    permissions: Object.fromEntries(STAFF_SECTIONS.map((s) => [s.key, "edit"])) as StaffPermissions,
  },
];

/** Personal data (phones, emails) is shown only with Users access. */
export function canSeePersonalData(permissions: StaffPermissions | null | undefined): boolean {
  return can(permissions, "users", "view");
}

/** Payment details (amounts, transaction IDs, UPI, payout accounts) only with Payments access. */
export function canSeePaymentDetails(permissions: StaffPermissions | null | undefined): boolean {
  return can(permissions, "payments", "view");
}

/** "Matches (view), Teams (edit)…" for the audit log and the staff list. */
export function describePermissions(permissions: StaffPermissions): string {
  const parts = STAFF_SECTIONS.filter((s) => permissions[s.key]).map(
    (s) => `${s.label} (${permissions[s.key]})`,
  );
  return parts.length ? parts.join(", ") : "no sections";
}
