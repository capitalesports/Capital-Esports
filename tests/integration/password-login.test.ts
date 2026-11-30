import { beforeEach, describe, expect, it } from "vitest";
import { loginWithPassword, PASSWORD_RATE_LIMITS } from "@/server/services/password-login";
import { randomBytes, scryptSync } from "node:crypto";
import { hashPassword, PBKDF2_ITERATIONS } from "@/lib/password-hash";
import { createUser, resetDb, testDb } from "../helpers/db";

const PASSWORD = "Staff%Pass123";

/** The pre-M79 format, exactly as the old hashPassword() wrote it. */
async function legacyScryptHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = scryptSync(password.normalize("NFKC"), salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  return ["scrypt", 16384, 8, 1, salt.toString("base64"), key.toString("base64")].join("$");
}

async function staff(role: "ADMIN" | "MODERATOR" | "PLAYER", email: string) {
  const u = await createUser({ role, email });
  await testDb().user.update({
    where: { id: u.id },
    data: { passwordHash: await hashPassword(PASSWORD) },
  });
  return u;
}

beforeEach(async () => {
  await resetDb();
});

describe("email + password login", () => {
  it("logs in an admin or moderator with the right password (email in any case)", async () => {
    const admin = await staff("ADMIN", "boss@example.com");
    expect(
      await loginWithPassword({ email: " Boss@Example.com ", password: PASSWORD }, "1.1.1.1"),
    ).toMatchObject({
      id: admin.id,
    });
    const mod = await staff("MODERATOR", "mod@example.com");
    expect(
      (await loginWithPassword({ email: "mod@example.com", password: PASSWORD }, "1.1.1.1")).id,
    ).toBe(mod.id);
  });

  it("logs in a player who has a password (DECISIONS M38)", async () => {
    const player = await staff("PLAYER", "player@example.com");
    expect(
      (await loginWithPassword({ email: "player@example.com", password: PASSWORD }, "1.1.1.2")).id,
    ).toBe(player.id);
  });

  it("gives the same answer for a wrong password, an unknown email and an account without a password", async () => {
    await staff("ADMIN", "boss@example.com");
    await createUser({ email: "nopass@example.com" });
    for (const input of [
      { email: "boss@example.com", password: "wrong-password" },
      { email: "nobody@example.com", password: PASSWORD },
      { email: "nopass@example.com", password: PASSWORD },
    ]) {
      await expect(loginWithPassword(input, "2.2.2.2")).rejects.toMatchObject({
        code: "VALIDATION",
        message: expect.stringContaining("Wrong email or password."),
      });
    }
  });

  it("validates input and refuses banned or deleted accounts", async () => {
    await expect(loginWithPassword({ email: "a@b.co" }, "3.3.3.3")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(loginWithPassword(null, "3.3.3.3")).rejects.toMatchObject({ code: "VALIDATION" });
    const admin = await staff("ADMIN", "gone@example.com");
    await testDb().user.update({ where: { id: admin.id }, data: { deletedAt: new Date() } });
    await expect(
      loginWithPassword({ email: "gone@example.com", password: PASSWORD }, "3.3.3.3"),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("still accepts a legacy scrypt hash and upgrades it to PBKDF2 on login (DECISIONS M79)", async () => {
    const admin = await createUser({ role: "ADMIN", email: "legacy@example.com" });
    const legacy = await legacyScryptHash(PASSWORD);
    await testDb().user.update({ where: { id: admin.id }, data: { passwordHash: legacy } });

    await expect(
      loginWithPassword({ email: "legacy@example.com", password: "wrong-password" }, "5.5.5.5"),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await testDb().user.findUniqueOrThrow({ where: { id: admin.id } })).passwordHash).toBe(
      legacy,
    );

    expect(
      (await loginWithPassword({ email: "legacy@example.com", password: PASSWORD }, "5.5.5.5")).id,
    ).toBe(admin.id);
    const upgraded = (await testDb().user.findUniqueOrThrow({ where: { id: admin.id } }))
      .passwordHash!;
    expect(upgraded).toMatch(new RegExp(`^pbkdf2-sha256\\$${PBKDF2_ITERATIONS}\\$`));
    expect(
      (await loginWithPassword({ email: "legacy@example.com", password: PASSWORD }, "5.5.5.5")).id,
    ).toBe(admin.id);
    expect((await testDb().user.findUniqueOrThrow({ where: { id: admin.id } })).passwordHash).toBe(
      upgraded,
    );
  });

  it("limits attempts per email", async () => {
    await staff("ADMIN", "boss@example.com");
    for (let i = 0; i < PASSWORD_RATE_LIMITS.perEmail.limit; i++) {
      await expect(
        loginWithPassword({ email: "boss@example.com", password: "nope" }, `4.4.4.${i}`),
      ).rejects.toMatchObject({
        code: "VALIDATION",
      });
    }
    await expect(
      loginWithPassword({ email: "boss@example.com", password: PASSWORD }, "4.4.4.99"),
    ).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
  });
});
