// Evaluate the busiest route modules at isolate startup instead of on their first request
// (DECISIONS M87). Run by scripts/cf-build.mjs after `opennextjs-cloudflare build`.
//
// Why: OpenNext loads a route's module lazily (`require_pageN()` inside requirePage). On Workers Free
// a request that exceeds its 10 ms CPU is terminated mid-evaluation; the CommonJS wrapper has
// already cached the half-built module (and turbopack's async-module promise never settles), so that
// isolate answers every later request for the route with "ComponentMod.handler is not a function"
// or a hung 500 until Cloudflare recycles it. Modules evaluated at startup (global scope, its own
// 1-second budget, outside any request) can't be cut off that way.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")),
  "..",
);
const HANDLER = path.join(root, ".open-next", "server-functions", "default", "handler.mjs");
const MARKER = "/* capital: preload route modules (M87) */";

/** Routes to preload: every admin page/route, and the public pages and APIs players hit most. */
const PRELOAD = [
  /^app\/admin\//,
  /^app\/\(site\)\/page\.js$/,
  /^app\/\(site\)\/tournament\//,
  /^app\/\(site\)\/scrims\//,
  /^app\/\(site\)\/dashboard\//,
  /^app\/\(site\)\/leaderboard\/\[game\]\/\(current\)\//,
  /^app\/\(site\)\/(login|signup|profile|notifications)\//,
  /^app\/\(site\)\/games\/\[game\]\//,
  /^app\/api\/(matches|me|analytics|registration|auth)\//,
  /^app\/_not-found\//,
];

const source = readFileSync(HANDLER, "utf8");
if (source.includes(MARKER)) {
  console.log("patch-preload-pages: already patched");
  process.exit(0);
}
const start = source.indexOf("function requirePage(");
if (start < 0) throw new Error("patch-preload-pages: requirePage not found in handler.mjs");
const body = source.slice(start, start + 60000);
const pairs = [...body.matchAll(/endsWith\("([^"]+)"\)\)return (\w+)\(\)/g)].map((m) => ({
  file: m[1],
  fn: m[2],
}));
const chosen = pairs.filter((p) => PRELOAD.some((re) => re.test(p.file)));
if (!chosen.length) throw new Error("patch-preload-pages: no route modules matched");

const calls = chosen
  .map((p) => `try{${p.fn}()}catch(e){console.error("preload ${p.file}",e)}`)
  .join(";");
const patch = `
${MARKER}
{const __rt=process.env.__NEXT_PRIVATE_RUNTIME_TYPE;process.env.__NEXT_PRIVATE_RUNTIME_TYPE="app";${calls};if(__rt===undefined)delete process.env.__NEXT_PRIVATE_RUNTIME_TYPE;else process.env.__NEXT_PRIVATE_RUNTIME_TYPE=__rt;}
`;
writeFileSync(HANDLER, source + patch);
console.log(
  `patch-preload-pages: ${chosen.length} of ${pairs.length} route modules preload at startup`,
);
