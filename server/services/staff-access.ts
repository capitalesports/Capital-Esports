import "server-only";
import { z } from "zod";
import { writeAudit } from "@/server/audit";
import { db } from "@/server/db";
import { AppError } from "@/server/errors";
import { parseInput } from "@/server/validation";
import { isAccountBanned } from "@/lib/bans";
import { assertAdmin, type Actor } from "@/lib/roles";
import {
  describePermissions,
  hasAnySection,
  isAccessActive,
  normalizePermissions,
  type StaffPermissions,
} from "@/lib/staff-permissions";
import { istInputToUtc } from "@/lib/time";

/**
 * Staff access (DECISIONS M82): owners give a player account access to chosen admin sections,
 * change it, or remove it. Owners only, checked against the database as well as the actor (an
 * actor handed to a service by a staff guard carries the role ADMIN, so the role alone isn't
 * proof of ownership).
 */

async function assertOwner(actor: Actor | null | undefined): Promise<Actor> {
  const me = assertAdmin(actor);
  const row = await db.user.findUnique({
    where: { id: me.id },
    select: { role: true, staffAccess: { select: { id: true } } },
  });
  if (!row || row.role !== "ADMIN" || row.staffAccess) {
    throw new AppError("FORBIDDEN", "Only the site owner can manage staff access.");
  }
  return me;
}

export interface StaffRow {
  userId: string;
  displayName: string | null;
  email: string | null;
  permissions: StaffPermissions;
  summary: string;
  expiresAt: Date | null;
  active: boolean;
  lastSeenAt: Date | null;
  grantedBy: string | null;
  updatedAt: Date;
}

export async function listStaff(actor: Actor | null, now = new Date()): Promise<StaffRow[]> {
  await assertOwner(actor);
  const rows = await db.staffAccess.findMany({
    orderBy: { createdAt: "asc" },
    include: {
      user: { select: { id: true, displayName: true, email: true } },
      grantedBy: { select: { displayName: true } },
    },
  });
  return rows.map((r) => {
    const permissions = normalizePermissions(r.permissions);
    return {
      userId: r.userId,
      displayName: r.user.displayName,
      email: r.user.email,
      permissions,
      summary: describePermissions(permissions),
      expiresAt: r.expiresAt,
      active: isAccessActive(r.expiresAt, now) && hasAnySection(permissions),
      lastSeenAt: r.lastSeenAt,
      grantedBy: r.grantedBy?.displayName ?? null,
      updatedAt: r.updatedAt,
    };
  });
}

/** Player accounts matching an email or username, for the "Add staff" search. */
export async function searchStaffCandidates(actor: Actor | null, input: unknown) {
  await assertOwner(actor);
  const { query } = parseInput(z.object({ query: z.string().trim().min(2).max(100) }), input);
  const users = await db.user.findMany({
    where: {
      role: "PLAYER",
      deletedAt: null,
      OR: [
        { email: { contains: query.toLowerCase(), mode: "insensitive" } },
        { displayName: { contains: query, mode: "insensitive" } },
      ],
    },
    select: {
      id: true,
      displayName: true,
      email: true,
      staffAccess: { select: { id: true } },
    },
    orderBy: { displayName: "asc" },
    take: 10,
  });
  return users.map((u) => ({
    id: u.id,
    displayName: u.displayName,
    email: u.email,
    hasAccess: !!u.staffAccess,
  }));
}

const grantSchema = z.object({
  userId: z.string().min(1),
  permissions: z.record(z.string(), z.enum(["view", "edit"])),
  /** IST "YYYY-MM-DDTHH:mm", or "" for no expiry. */
  expiresAt: z.string().max(40).optional(),
});

/** Give access, or change it (same call). */
export async function saveStaffAccess(actor: Actor | null, input: unknown, now = new Date()) {
  const me = await assertOwner(actor);
  const v = parseInput(grantSchema, input);
  const permissions = normalizePermissions(v.permissions);
  if (!hasAnySection(permissions)) {
    throw new AppError("VALIDATION", "Tick at least one section.", {
      permissions: ["Tick at least one section"],
    });
  }
  let expiresAt: Date | null = null;
  if (v.expiresAt) {
    expiresAt = istInputToUtc(v.expiresAt);
    if (!expiresAt || expiresAt <= now) {
      throw new AppError("VALIDATION", "Pick an expiry in the future (or none).", {
        expiresAt: ["Pick a time in the future"],
      });
    }
  }
  if (v.userId === me.id) throw new AppError("VALIDATION", "You already have full access.");

  return db.$transaction(async (tx) => {
    const user = await tx.user.findUnique({
      where: { id: v.userId },
      select: {
        id: true,
        role: true,
        deletedAt: true,
        bannedAt: true,
        bannedUntil: true,
        staffAccess: true,
      },
    });
    if (!user || user.deletedAt) throw new AppError("NOT_FOUND", "Account not found.");
    if (user.role !== "PLAYER") {
      throw new AppError(
        "CONFLICT",
        "This account is already an owner or moderator: its access comes from its role.",
      );
    }
    if (isAccountBanned(user)) throw new AppError("CONFLICT", "This account is banned.");
    const before = user.staffAccess
      ? {
          permissions: describePermissions(normalizePermissions(user.staffAccess.permissions)),
          expiresAt: user.staffAccess.expiresAt,
        }
      : null;
    await tx.staffAccess.upsert({
      where: { userId: user.id },
      create: { userId: user.id, permissions, expiresAt, grantedById: me.id },
      update: { permissions, expiresAt, grantedById: me.id },
    });
    await writeAudit(tx, {
      actorId: me.id,
      action: before ? "staff.update" : "staff.grant",
      entityType: "User",
      entityId: user.id,
      before,
      after: { permissions: describePermissions(permissions), sections: permissions, expiresAt },
    });
    return { userId: user.id, created: !before };
  });
}

/** Takes access away at once: the next request by that account no longer passes any staff check. */
export async function removeStaffAccess(actor: Actor | null, input: unknown) {
  const me = await assertOwner(actor);
  const { userId } = parseInput(z.object({ userId: z.string().min(1) }), input);
  return db.$transaction(async (tx) => {
    const row = await tx.staffAccess.findUnique({ where: { userId } });
    if (!row) throw new AppError("NOT_FOUND", "This account has no staff access.");
    await tx.staffAccess.delete({ where: { userId } });
    await writeAudit(tx, {
      actorId: me.id,
      action: "staff.remove",
      entityType: "User",
      entityId: userId,
      before: {
        permissions: describePermissions(normalizePermissions(row.permissions)),
        expiresAt: row.expiresAt,
      },
      after: null,
    });
    return { userId };
  });
}
