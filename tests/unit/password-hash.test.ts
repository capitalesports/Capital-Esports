import { randomBytes, scryptSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DECOY_PASSWORD_HASH,
  hashPassword,
  needsRehash,
  passwordHashScheme,
  PBKDF2_ITERATIONS,
  verifyPassword,
} from "@/lib/password-hash";

function legacyScrypt(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password.normalize("NFKC"), salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  return ["scrypt", 16384, 8, 1, salt.toString("base64"), key.toString("base64")].join("$");
}

describe("password hashing (PBKDF2-SHA256, DECISIONS M79)", () => {
  it("verifies the right password only, with a fresh salt each time", async () => {
    const a = await hashPassword("Correct%Horse9");
    const b = await hashPassword("Correct%Horse9");
    expect(a).toMatch(
      new RegExp(
        `^pbkdf2-sha256\\$${PBKDF2_ITERATIONS}\\$[A-Za-z0-9+/=]{24}\\$[A-Za-z0-9+/=]{44}$`,
      ),
    );
    expect(a).not.toBe(b);
    expect(a).not.toContain("Correct");
    expect(await verifyPassword("Correct%Horse9", a)).toBe(true);
    expect(await verifyPassword("correct%horse9", a)).toBe(false);
    expect(await verifyPassword("", a)).toBe(false);
    expect(needsRehash(a)).toBe(false);
    expect(passwordHashScheme(a)).toBe("pbkdf2");
  });

  it("keeps the iteration count in the stored value and asks for a re-hash when it is lower", async () => {
    const weaker = (await hashPassword("Correct%Horse9")).replace(
      `$${PBKDF2_ITERATIONS}$`,
      "$1000$",
    );
    expect(await verifyPassword("Correct%Horse9", weaker)).toBe(false); // hash was made with the full count
    expect(needsRehash(weaker)).toBe(true);
  });

  it("still verifies legacy scrypt hashes, which need a re-hash", async () => {
    const legacy = legacyScrypt("Old%Password1");
    expect(await verifyPassword("Old%Password1", legacy)).toBe(true);
    expect(await verifyPassword("old%password1", legacy)).toBe(false);
    expect(needsRehash(legacy)).toBe(true);
    expect(passwordHashScheme(legacy)).toBe("scrypt");
  });

  it("the decoy is a well-formed hash that never matches", async () => {
    expect(passwordHashScheme(DECOY_PASSWORD_HASH)).toBe("pbkdf2");
    expect(needsRehash(DECOY_PASSWORD_HASH)).toBe(false);
    expect(await verifyPassword("decoy-password-never-matches", DECOY_PASSWORD_HASH)).toBe(false);
  });

  it("rejects malformed stored values", async () => {
    expect(await verifyPassword("x", "")).toBe(false);
    expect(await verifyPassword("x", "bcrypt$abc")).toBe(false);
    expect(await verifyPassword("x", "pbkdf2-sha256$abc$!!$!!")).toBe(false);
    expect(await verifyPassword("x", "pbkdf2-sha256$0$AAAA$AAAA")).toBe(false);
    expect(passwordHashScheme("bcrypt$abc")).toBe("unknown");
  });
});
