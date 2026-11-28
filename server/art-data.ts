import "server-only";
import { hasArtwork, type ArtworkName } from "@/lib/artwork";
import { readPublicFile } from "@/server/public-file";

/** Delivered artwork as a data: URI for ImageResponse (Satori), or null while the file is missing. */
export async function artworkDataUri(name: ArtworkName): Promise<string | null> {
  if (!hasArtwork(name)) return null;
  const file = await readPublicFile(`art/${name}.png`);
  return file ? `data:image/png;base64,${Buffer.from(file).toString("base64")}` : null;
}
