// Cloudflare Workers build: `npm run cf:build` (production) or `npm run cf:build -- --profile e2e`.
//
// Why a wrapper:
// - @opennextjs/cloudflare compiles every key of .env, .env.production, .env.local and
//   .env.production.local into the Worker bundle (as fallbacks for missing bindings). Local files
//   hold local secrets and dev-only flags, so they are moved aside for the build and always put back.
//   Runtime configuration comes only from wrangler.jsonc vars and `wrangler secret put`.
// - NEXT_PUBLIC_* values are inlined into the browser bundle at build time, so they are supplied
//   here from cloudflare/build.<profile>.env (public values only; never put a secret there).
// - CLOUDFLARE_BUILD=1 makes next.config.ts use the workerd Prisma client.
// - The edge cache serves copies rendered by earlier builds while it refreshes them (DECISIONS M79),
//   so the hashed /_next/static files of the last few builds stay deployed next to the new ones
//   (kept between builds in .cf-static-history/, which CI restores with actions/cache).
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const profileArg = args.indexOf("--profile");
const profile = profileArg >= 0 ? args[profileArg + 1] : "production";
const profileFile = path.join(root, "cloudflare", `build.${profile}.env`);
if (!existsSync(profileFile)) {
  console.error(`cf-build: unknown profile "${profile}" (missing ${profileFile})`);
  process.exit(1);
}

/** Minimal KEY=value parser (no interpolation); only NEXT_PUBLIC_* keys are accepted. */
function readPublicEnv(file) {
  const out = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    if (!m[1].startsWith("NEXT_PUBLIC_")) {
      console.error(
        `cf-build: ${path.basename(file)} may only contain NEXT_PUBLIC_* keys (${m[1]})`,
      );
      process.exit(1);
    }
    out[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return out;
}

const STATIC_DIR = path.join(root, ".open-next", "assets", "_next", "static");
const HISTORY_DIR = path.join(root, ".cf-static-history");
const KEEP_BUILDS = 3;

/** Marks which profile built .open-next/, so only production builds go into the history. */
const PROFILE_FILE = path.join(root, ".open-next", "edge-build-profile");

/** Saves the previous production build's /_next/static (before it is replaced) under its build id. */
function saveStaticHistory() {
  const idFile = path.join(root, ".open-next", "edge-build-id.mjs");
  if (!existsSync(STATIC_DIR) || !existsSync(idFile)) return;
  // An e2e build in between must not push a deployed build's files out of the history.
  if (existsSync(PROFILE_FILE) && readFileSync(PROFILE_FILE, "utf8").trim() !== "production")
    return;
  const id = /"([^"]+)"/.exec(readFileSync(idFile, "utf8"))?.[1];
  if (!id || !/^[\w-]+$/.test(id)) return;
  const target = path.join(HISTORY_DIR, id);
  if (!existsSync(target)) cpSync(STATIC_DIR, target, { recursive: true });
}

/** Adds the last KEEP_BUILDS - 1 builds' static files to the new build (never overwriting). */
function restoreStaticHistory(currentId) {
  if (!existsSync(HISTORY_DIR)) return;
  const builds = readdirSync(HISTORY_DIR)
    .filter((d) => d !== currentId)
    .map((d) => ({ d, t: statSync(path.join(HISTORY_DIR, d)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { d } of builds.slice(KEEP_BUILDS - 1)) {
    rmSync(path.join(HISTORY_DIR, d), { recursive: true, force: true });
  }
  for (const { d } of builds.slice(0, KEEP_BUILDS - 1)) {
    cpSync(path.join(HISTORY_DIR, d), STATIC_DIR, {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
    console.log(`cf-build: kept /_next/static from build ${d}`);
  }
}

const BAKED_ENV_FILES = [".env", ".env.production", ".env.local", ".env.production.local"];
const HOLD_SUFFIX = ".cf-build-hold";
const held = [];

function restore() {
  while (held.length) {
    const file = held.pop();
    renameSync(file + HOLD_SUFFIX, file);
    console.log(`cf-build: restored ${path.basename(file)}`);
  }
}

for (const name of BAKED_ENV_FILES) {
  const file = path.join(root, name);
  if (existsSync(file + HOLD_SUFFIX)) {
    console.error(
      `cf-build: ${name}${HOLD_SUFFIX} exists from an interrupted build; rename it back to ${name} first.`,
    );
    process.exit(1);
  }
}

const env = { ...process.env, ...readPublicEnv(profileFile), CLOUDFLARE_BUILD: "1" };
if (process.platform === "win32") {
  // See scripts/win-symlink-shim.cjs (symlinks need Developer Mode on Windows).
  const shim = path.join(root, "scripts", "win-symlink-shim.cjs").replace(/\\/g, "/");
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --require "${shim}"`.trim();
}
// Values that must not leak from the calling shell into the bundle's process.env fallbacks.
for (const key of ["DATABASE_URL", "SESSION_SECRET", "CRON_SECRET", "AUTH_OTP_STUB"])
  delete env[key];

let status = 1;
try {
  for (const name of BAKED_ENV_FILES) {
    const file = path.join(root, name);
    if (!existsSync(file)) continue;
    renameSync(file, file + HOLD_SUFFIX);
    held.push(file);
    console.log(`cf-build: moved ${name} aside so it is not baked into the Worker`);
  }
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      restore();
      process.exit(130);
    });
  }
  console.log(`cf-build: profile ${profile}`);
  if (profile === "production") saveStaticHistory();
  const passthrough =
    profileArg >= 0 ? args.filter((_, i) => i !== profileArg && i !== profileArg + 1) : args;
  const result = spawnSync("npx", ["opennextjs-cloudflare", "build", ...passthrough], {
    cwd: root,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  status = result.status ?? 1;
  if (status === 0) {
    // worker.ts stamps cached copies with the build; another build's copy is served as stale.
    const buildId = readFileSync(path.join(root, ".next", "BUILD_ID"), "utf8").trim();
    writeFileSync(
      path.join(root, ".open-next", "edge-build-id.mjs"),
      `export default ${JSON.stringify(buildId)};
`,
    );
    writeFileSync(PROFILE_FILE, profile);
    // Busy route modules are evaluated at isolate startup, not on first request (DECISIONS M87).
    const preload = spawnSync("node", [path.join(root, "scripts", "patch-preload-pages.mjs")], {
      cwd: root,
      stdio: "inherit",
    });
    if (preload.status !== 0) status = preload.status ?? 1;
    if (profile === "production") {
      // Record this build too, so the next build can keep its files.
      const own = path.join(HISTORY_DIR, buildId);
      if (!existsSync(own)) cpSync(STATIC_DIR, own, { recursive: true });
      restoreStaticHistory(buildId);
    }
  }
} finally {
  restore();
}
process.exit(status);
