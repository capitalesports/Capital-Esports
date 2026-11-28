import "server-only";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { supabaseStorageConfig, stubsForbidden } from "@/server/env";
import { AppError } from "@/server/errors";
import { cloudflareBindings, type R2BucketLike } from "@/server/runtime";

/** Object storage for avatars and result screenshots. */
export interface StorageProvider {
  readonly kind: "supabase" | "r2" | "local";
  /** Store bytes under `key` and return a URL that can be rendered in <img>. */
  put(key: string, bytes: Uint8Array, contentType: string): Promise<string>;
}

class SupabaseStorage implements StorageProvider {
  readonly kind = "supabase" as const;
  constructor(private cfg: { url: string; serviceKey: string; bucket: string }) {}

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<string> {
    const { url, serviceKey, bucket } = this.cfg;
    const res = await fetch(`${url}/storage/v1/object/${bucket}/${key}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": contentType,
        "x-upsert": "true",
        "Cache-Control": "max-age=31536000",
      },
      body: Buffer.from(bytes),
    });
    if (!res.ok) throw new AppError("UNAVAILABLE", "Upload failed. Please try again.");
    return `${url}/storage/v1/object/public/${bucket}/${key}`;
  }
}

/** Keys hold a random UUID (never reused), so served files can be cached for a year. */
export const UPLOAD_CACHE_CONTROL = "public, max-age=31536000, immutable";

/**
 * Cloudflare R2 (replaces Vercel Blob, DECISIONS M35): the `UPLOADS` bucket binding in
 * wrangler.jsonc. Files are served by /api/files/[...key] on the site's own origin, so the stored URL
 * doesn't depend on a bucket domain and stays valid across hosts.
 */
class R2Storage implements StorageProvider {
  readonly kind = "r2" as const;
  constructor(private bucket: R2BucketLike) {}

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<string> {
    try {
      await this.bucket.put(key, bytes, {
        httpMetadata: { contentType, cacheControl: UPLOAD_CACHE_CONTROL },
      });
    } catch {
      throw new AppError("UNAVAILABLE", "Upload failed. Please try again.");
    }
    return `/api/files/${key}`;
  }
}

/** The R2 bucket of the current Workers request, or null on Node. */
export function uploadsBucket(): R2BucketLike | null {
  return cloudflareBindings()?.UPLOADS ?? null;
}

export const LOCAL_UPLOAD_DIR = path.join(process.cwd(), ".uploads");

/** Dev/test stub: writes to ./.uploads and serves through /api/files/[...key]. */
class LocalDiskStorage implements StorageProvider {
  readonly kind = "local" as const;

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<string> {
    const file = localPathForKey(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
    await writeFile(`${file}.type`, contentType);
    return `/api/files/${key}`;
  }
}

/** Resolve a key inside the upload dir, refusing path traversal. */
export function localPathForKey(key: string): string {
  const file = path.resolve(LOCAL_UPLOAD_DIR, key);
  if (!file.startsWith(LOCAL_UPLOAD_DIR + path.sep)) throw new AppError("NOT_FOUND", "Not found");
  return file;
}

export async function readLocalFile(
  key: string,
): Promise<{ bytes: Buffer; contentType: string } | null> {
  try {
    const file = localPathForKey(key);
    const [bytes, contentType] = await Promise.all([
      readFile(file),
      readFile(`${file}.type`, "utf8"),
    ]);
    return { bytes, contentType };
  } catch {
    return null;
  }
}

export function getStorage(): StorageProvider {
  const bucket = uploadsBucket();
  if (bucket) return new R2Storage(bucket);
  const cfg = supabaseStorageConfig();
  if (cfg) return new SupabaseStorage(cfg);
  if (stubsForbidden()) throw new AppError("UNAVAILABLE", "File uploads are not configured.");
  return new LocalDiskStorage();
}
