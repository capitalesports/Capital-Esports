/**
 * How many stored passwords still use the legacy scrypt format (DECISIONS M79). Prints counts only:
 * no emails, ids or hashes.
 *
 *   npx tsx scripts/password-hash-report.ts            (DATABASE_URL from .env)
 *
 * Legacy values upgrade themselves on the next successful password login. Staff who can't log in
 * (see DECISIONS M79) can be given a fresh password with scripts/set-staff-password.ts.
 */
import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { passwordHashScheme } from "../lib/password-hash";

const db = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? "" }),
});
try {
  const rows = await db.user.findMany({
    where: { passwordHash: { not: null }, deletedAt: null },
    select: { passwordHash: true, role: true },
  });
  const counts: Record<string, number> = {};
  for (const r of rows) {
    const key = `${passwordHashScheme(r.passwordHash!)} ${r.role === "PLAYER" ? "player" : "staff"}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  console.log(`accounts with a password: ${rows.length}`);
  for (const [k, n] of Object.entries(counts).sort()) console.log(`  ${k.padEnd(16)} ${n}`);
} finally {
  await db.$disconnect();
}
