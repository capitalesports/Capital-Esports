/**
 * `www.` requests go to the bare domain (worker.ts), keeping path and query. The site is served on
 * the apex only (sessions, sitemap and canonical URLs use NEXT_PUBLIC_SITE_URL).
 */
export function wwwRedirectTarget(url: URL): string | null {
  if (!url.hostname.startsWith("www.")) return null;
  const target = new URL(url.toString());
  target.hostname = url.hostname.slice(4);
  target.protocol = "https:";
  target.port = "";
  return target.toString();
}
