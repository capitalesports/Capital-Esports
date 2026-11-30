import { NextResponse } from "next/server";
import { SNAPSHOT_PREFIX } from "@/lib/edge-cache";
import { readLocalFile, UPLOAD_CACHE_CONTROL, uploadsBucket } from "@/server/providers/storage";

/** User content on our own origin: never runs as a document, even if a type check were bypassed. */
const UPLOAD_CSP = "default-src 'none'; sandbox";

/**
 * Serves uploaded files: from the R2 bucket on Cloudflare (keys contain a random UUID, so they are
 * cached for a year at the edge and in browsers), or from the local-disk stub in dev/test.
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/files/[...key]">) {
  const { key } = await ctx.params;
  const name = key.join("/");
  // The bucket also holds the edge cache's page snapshots (worker.ts); those are not uploads.
  if (name.startsWith(SNAPSHOT_PREFIX)) return new NextResponse("Not found", { status: 404 });
  const bucket = uploadsBucket();
  if (bucket) {
    const object = await bucket.get(name);
    if (!object) return new NextResponse("Not found", { status: 404 });
    return new NextResponse(object.body, {
      headers: {
        "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
        "Cache-Control": UPLOAD_CACHE_CONTROL,
        ETag: object.httpEtag,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": UPLOAD_CSP,
      },
    });
  }
  const file = await readLocalFile(name);
  if (!file) return new NextResponse("Not found", { status: 404 });
  return new NextResponse(new Uint8Array(file.bytes), {
    headers: {
      "Content-Type": file.contentType,
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": UPLOAD_CSP,
    },
  });
}
