// One-off migration of uploaded files from Vercel Blob to the Cloudflare R2 bucket (UPLOADS).
//
//   1. Copy:    BLOB_READ_WRITE_TOKEN=... node scripts/migrate-blob-to-r2.mjs copy
//               Lists every blob and uploads it to R2 under the same key (`wrangler r2 object put
//               --remote`, so `wrangler login` first). Re-runnable: keys already copied are skipped
//               (tracked in .r2-migration/copied.json).
//   2. Rewrite: DATABASE_URL=<direct Neon URL> node scripts/migrate-blob-to-r2.mjs rewrite [--apply]
//               Finds every text column holding a Vercel Blob URL and rewrites it to /api/files/<key>,
//               which the Worker serves from R2. Dry run unless --apply; one transaction. AuditLog
//               rows (history) and JSON columns are left as they are.
//
// Run the rewrite only once the Worker serves the site (relative /api/files URLs need it). Old Blob
// URLs keep working until the Blob store is deleted, so nothing breaks in between.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const BUCKET = "capital-esports-uploads";
const BLOB_URL = /https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\//gi;
const root = path.resolve(import.meta.dirname, "..");
const work = path.join(root, ".r2-migration");
const copiedFile = path.join(work, "copied.json");

async function copy() {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) throw new Error("Set BLOB_READ_WRITE_TOKEN (Vercel → Storage → Blob → .env.local).");
  const { list } = await import("@vercel/blob");
  mkdirSync(work, { recursive: true });
  const copied = new Set(existsSync(copiedFile) ? JSON.parse(readFileSync(copiedFile, "utf8")) : []);
  let cursor;
  let total = 0;
  let done = 0;
  do {
    const page = await list({ token, cursor, limit: 1000 });
    for (const blob of page.blobs) {
      total++;
      if (copied.has(blob.pathname)) continue;
      const res = await fetch(blob.url);
      if (!res.ok) throw new Error(`download failed (${res.status}): ${blob.pathname}`);
      const type = res.headers.get("content-type") ?? "application/octet-stream";
      const tmp = path.join(work, "current.bin");
      writeFileSync(tmp, new Uint8Array(await res.arrayBuffer()));
      const put = spawnSync(
        "npx",
        [
          "wrangler", "r2", "object", "put", `${BUCKET}/${blob.pathname}`,
          "--file", tmp, "--content-type", type,
          "--cache-control", "public, max-age=31536000, immutable", "--remote",
        ],
        { cwd: root, stdio: ["ignore", "ignore", "inherit"], shell: process.platform === "win32" },
      );
      if (put.status !== 0) throw new Error(`R2 upload failed: ${blob.pathname}`);
      copied.add(blob.pathname);
      writeFileSync(copiedFile, JSON.stringify([...copied]));
      done++;
      if (done % 25 === 0) console.log(`copied ${done} new (${copied.size}/${total} seen so far)`);
    }
    cursor = page.cursor;
  } while (cursor);
  console.log(`copy finished: ${total} blobs, ${done} copied now, ${copied.size} in R2 in total`);
}

const quote = (id) => `"${id.replace(/"/g, '""')}"`;

async function rewrite(apply) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL (prefer the direct, non-pooled Neon URL).");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows: cols } = await client.query(`
      select table_name, column_name, data_type from information_schema.columns
      where table_schema = 'public' and data_type in ('text', 'character varying', 'ARRAY')
        and table_name not in ('AuditLog', '_prisma_migrations')`);
    const copied = new Set(existsSync(copiedFile) ? JSON.parse(readFileSync(copiedFile, "utf8")) : []);
    if (apply && !copied.size) throw new Error("No copy log (.r2-migration/copied.json): run `copy` first.");
    await client.query("begin");
    let changed = 0;
    const missing = new Set();
    for (const { table_name: t, column_name: c, data_type: type } of cols) {
      const like = "%.public.blob.vercel-storage.com/%";
      const cond = type === "ARRAY" ? `array_to_string(${quote(c)}, ' ') like $1` : `${quote(c)} like $1`;
      const { rows } = await client.query(`select ctid, ${quote(c)} as v from ${quote(t)} where ${cond}`, [like]);
      for (const row of rows) {
        const values = Array.isArray(row.v) ? row.v : [row.v];
        for (const v of values) {
          for (const m of v.matchAll(/\.public\.blob\.vercel-storage\.com\/([^\s"'?#]+)/gi)) {
            if (!copied.has(decodeURIComponent(m[1]))) missing.add(m[1]);
          }
        }
        const next = Array.isArray(row.v)
          ? row.v.map((v) => v.replace(BLOB_URL, "/api/files/"))
          : row.v.replace(BLOB_URL, "/api/files/");
        await client.query(`update ${quote(t)} set ${quote(c)} = $1 where ctid = $2`, [next, row.ctid]);
        changed++;
      }
      if (rows.length) console.log(`${t}.${c}: ${rows.length} row(s)`);
    }
    if (missing.size) console.warn(`WARNING: ${missing.size} referenced file(s) not in the copy log (run copy first):`, [...missing].slice(0, 10));
    if (apply && !missing.size) {
      await client.query("commit");
      console.log(`rewrite applied: ${changed} value(s)`);
    } else {
      await client.query("rollback");
      console.log(`dry run: ${changed} value(s) would change${apply ? " (not applied: missing files)" : "; pass --apply to write"}`);
    }
  } finally {
    await client.end();
  }
}

const [cmd, flag] = process.argv.slice(2);
if (cmd === "copy") await copy();
else if (cmd === "rewrite") await rewrite(flag === "--apply");
else {
  console.error("usage: node scripts/migrate-blob-to-r2.mjs copy | rewrite [--apply]");
  process.exit(1);
}
