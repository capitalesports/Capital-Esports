import { ImageResponse } from "next/og";
import { AppIcon } from "@/components/og/app-icon";
import { artworkDataUri } from "@/server/art-data";
import { ogFonts } from "@/server/og-fonts";

// 48 px: Google Search shows a site's icon only when it is a multiple of 48 px square.
export const size = { width: 48, height: 48 };
export const contentType = "image/png";

/** Browser tab icon, from the same source as the PWA icons. */
export default async function Icon() {
  return new ImageResponse(<AppIcon px={48} art={await artworkDataUri("app-icon")} />, {
    ...size,
    fonts: await ogFonts(),
  });
}
