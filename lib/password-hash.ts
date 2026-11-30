import { scrypt, timingSafeEqual } from "node:crypto";

/**
 * Passwords (staff: DECISIONS M18, players: M38), stored as
 *   `pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>`
 * PBKDF2-HMAC-SHA256 through Web Crypto (`crypto.subtle`), which is native on Cloudflare Workers and
 * in Node, with a random 16-byte salt per password. The iteration count is in the stored value, so it
 * can be raised later: `needsRehash()` tells the login to re-hash with the current count.
 *
 * Why not scrypt any more (DECISIONS M79): scrypt N=16384, r=8 costs ~28 ms of CPU and 16 MB per
 * check, and Workers Free allows 10 ms of CPU per request, so password logins failed with Error 1102.
 * 20,000 PBKDF2 iterations take ~3 ms. Old `scrypt$N$r$p$salt$hash` values still verify (a login
 * re-hashes them), so nobody is locked out.
 */
export const PBKDF2_ITERATIONS = 20_000;
const PBKDF2_PREFIX = "pbkdf2-sha256";
const SALT_BYTES = 16;
const KEY_BITS = 256;
const SCRYPT_KEY_LEN = 64;

export const PASSWORD_RULES = { min: 8, max: 128 } as const;

/**
 * Compared against when the email is unknown (or has no password), so that case costs the same
 * PBKDF2 work as a real check without hashing anything first. Never matches: it is the hash of a
 * random 32-byte value that was thrown away.
 */
export const DECOY_PASSWORD_HASH =
  "pbkdf2-sha256$20000$yx7RT91B1zG0o3h5PGVZTg==$pV6o5JylpQSo5M55+nFITDnnmIM33IJ3pXQQez5UNXk=";

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromBase64(value: string): Uint8Array | null {
  try {
    const s = atob(value);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password.normalize("NFKC")),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key,
    KEY_BITS,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return [PBKDF2_PREFIX, PBKDF2_ITERATIONS, toBase64(salt), toBase64(hash)].join("$");
}

/** Legacy hashes from before DECISIONS M79: `scrypt$N$r$p$<salt b64>$<hash b64>`. */
function verifyScrypt(password: string, parts: string[]): Promise<boolean> {
  const [, n, r, p, salt, hash] = parts;
  if (!salt || !hash) return Promise.resolve(false);
  const expected = Buffer.from(hash, "base64");
  return new Promise((resolve) =>
    scrypt(
      password.normalize("NFKC"),
      Buffer.from(salt, "base64"),
      SCRYPT_KEY_LEN,
      { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 },
      (e, key) => resolve(!e && key.length === expected.length && timingSafeEqual(key, expected)),
    ),
  );
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts[0] === "scrypt") return verifyScrypt(password, parts);
  if (parts[0] !== PBKDF2_PREFIX || parts.length !== 4) return false;
  const iterations = Number(parts[1]);
  const salt = fromBase64(parts[2]!);
  const expected = fromBase64(parts[3]!);
  if (!Number.isInteger(iterations) || iterations < 1 || !salt || !expected) return false;
  return constantTimeEqual(await pbkdf2(password, salt, iterations), expected);
}

/** True for a legacy scrypt value or fewer iterations than today's: re-hash after a good login. */
export function needsRehash(stored: string): boolean {
  const [algo, iterations] = stored.split("$");
  return algo !== PBKDF2_PREFIX || Number(iterations) < PBKDF2_ITERATIONS;
}

/** "pbkdf2" or "scrypt" (or "unknown"), for the migration report script. Never reveals the hash. */
export function passwordHashScheme(stored: string): "pbkdf2" | "scrypt" | "unknown" {
  const algo = stored.split("$")[0];
  return algo === PBKDF2_PREFIX ? "pbkdf2" : algo === "scrypt" ? "scrypt" : "unknown";
}
