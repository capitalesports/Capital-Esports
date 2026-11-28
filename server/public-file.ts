import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { cloudflareBindings } from "@/server/runtime";

/**
 * Reads a file shipped in `public/` (e.g. "art/app-icon.png"). On Cloudflare Workers there is no
 * project filesystem, so it comes from the static-assets binding; on Node it is read from disk.
 * Returns null when the file is missing.
 */
export async function readPublicFile(relativePath: string): Promise<Uint8Array | null> {
  const assets = cloudflareBindings()?.ASSETS;
  if (assets) {
    const res = await assets.fetch(new URL(`/${relativePath}`, "https://assets.local"));
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  }
  try {
    return await readFile(path.join(process.cwd(), "public", ...relativePath.split("/")));
  } catch {
    return null;
  }
}
