// Worker bundle size vs the Cloudflare plan limit (after `npm run cf:build`).
//   node scripts/check-worker-size.mjs            limit 3 MiB gzip (Workers Free)
//   WORKER_SIZE_LIMIT_MIB=10 node scripts/...     Workers Paid
// Uses `wrangler deploy --dry-run`, which bundles exactly like a deploy and prints the gzip size
// Cloudflare checks against the limit. Nothing is uploaded.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const limitMiB = Number(process.env.WORKER_SIZE_LIMIT_MIB ?? 3);
const outdir = mkdtempSync(path.join(tmpdir(), "worker-size-"));
try {
  const res = spawnSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", outdir], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  const out = `${res.stdout}\n${res.stderr}`;
  if (res.status !== 0) {
    console.error(out);
    process.exit(res.status ?? 1);
  }
  const m = /Total Upload:\s*([\d.]+)\s*KiB\s*\/\s*gzip:\s*([\d.]+)\s*KiB/i.exec(out);
  if (!m) {
    console.error("check-worker-size: could not read the size from wrangler output:\n" + out);
    process.exit(1);
  }
  const [rawKiB, gzipKiB] = [Number(m[1]), Number(m[2])];
  const largest = readdirSync(outdir, { recursive: true })
    .map((f) => path.join(outdir, String(f)))
    .filter((f) => statSync(f).isFile())
    .map((f) => ({ f: path.relative(outdir, f), kib: statSync(f).size / 1024 }))
    .sort((a, b) => b.kib - a.kib)
    .slice(0, 6);
  console.log(`Worker bundle: ${(rawKiB / 1024).toFixed(2)} MiB raw, ${(gzipKiB / 1024).toFixed(2)} MiB gzip`);
  console.log(`Limit: ${limitMiB} MiB gzip`);
  for (const { f, kib } of largest) console.log(`  ${kib.toFixed(0).padStart(7)} KiB  ${f}`);
  if (gzipKiB / 1024 > limitMiB) {
    console.error(`FAIL: ${(gzipKiB / 1024).toFixed(2)} MiB gzip is over the ${limitMiB} MiB limit`);
    process.exit(1);
  }
  console.log("OK: within the limit");
} finally {
  rmSync(outdir, { recursive: true, force: true });
}
