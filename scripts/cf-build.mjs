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
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
      console.error(`cf-build: ${path.basename(file)} may only contain NEXT_PUBLIC_* keys (${m[1]})`);
      process.exit(1);
    }
    out[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return out;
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
    console.error(`cf-build: ${name}${HOLD_SUFFIX} exists from an interrupted build; rename it back to ${name} first.`);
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
for (const key of ["DATABASE_URL", "SESSION_SECRET", "CRON_SECRET", "AUTH_OTP_STUB"]) delete env[key];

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
    // worker.ts keys the edge cache by build, so cached pages never point at another build's JS/CSS.
    const buildId = readFileSync(path.join(root, ".next", "BUILD_ID"), "utf8").trim();
    writeFileSync(
      path.join(root, ".open-next", "edge-build-id.mjs"),
      `export default ${JSON.stringify(buildId)};
`,
    );
  }
} finally {
  restore();
}
process.exit(status);
