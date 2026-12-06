import "server-only";
import { readPublicFile } from "@/server/public-file";

type OgFont = { name: string; data: ArrayBuffer; weight: 400 | 700 | 800; style: "normal" };

/**
 * Font files copied into public/og-fonts/ by scripts/sync-art.mjs: Barlow Condensed 700/800 (OFL,
 * from assets/fonts; Satori reads WOFF, not WOFF2) and next/og's default Geist (OFL) as a per-glyph
 * fallback for characters Barlow lacks, such as ₹. Served as static files so Workers can read them.
 */
export const OG_FONT_FILES = [
  "barlow-condensed-latin-700-normal.woff",
  "barlow-condensed-latin-800-normal.woff",
  "Geist-Regular.ttf",
] as const;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function load(file: (typeof OG_FONT_FILES)[number]): Promise<ArrayBuffer> {
  const bytes = await readPublicFile(`og-fonts/${file}`);
  if (!bytes) throw new Error(`OG font missing: public/og-fonts/${file} (run npm run sync-art)`);
  return toArrayBuffer(bytes);
}

let cache: OgFont[] | null = null;

/**
 * Loaded once per isolate/process. The finished fonts are cached, not the promise: on Workers a
 * promise another request created never settles in this one if that request was cut off
 * (DECISIONS M86), so concurrent first calls each load (cheap: R2/asset reads).
 */
export async function ogFonts(): Promise<OgFont[]> {
  if (cache) return cache;
  const [bold, extraBold, fallback] = await Promise.all(OG_FONT_FILES.map(load));
  cache = [
    { name: "Barlow Condensed", weight: 700, style: "normal", data: bold! },
    { name: "Barlow Condensed", weight: 800, style: "normal", data: extraBold! },
    { name: "Geist", weight: 400, style: "normal", data: fallback! },
  ];
  return cache;
}
