// Sets the Worker's runtime secrets: `node scripts/set-cf-secrets.mjs [--from <env file>] [NAME ...]`
//
// Each value is typed (hidden) or read from an env file and piped to `wrangler secret put` on stdin.
// Values are never printed, logged or passed as command-line arguments. Leave a prompt empty to
// skip that secret (it keeps its current value). Run `npx wrangler login` first.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const ALL = [
  ["DATABASE_URL", "Neon pooled connection string (…-pooler…neon.tech)"],
  ["SESSION_SECRET", "same value as on Vercel (a new one logs everyone out)"],
  ["CRON_SECRET", "any long random string"],
  ["FIREBASE_ADMIN_PROJECT_ID", "Firebase project id"],
  ["FIREBASE_ADMIN_CLIENT_EMAIL", "service account email"],
  ["FIREBASE_ADMIN_PRIVATE_KEY", "service account private key (one line with \\n is fine)"],
  ["VAPID_PUBLIC_KEY", "same as on Vercel (new keys break existing push subscriptions)"],
  ["VAPID_PRIVATE_KEY", "same as on Vercel"],
  ["VAPID_SUBJECT", "mailto:… "],
  ["RESEND_API_KEY", "Resend API key"],
  ["EMAIL_FROM", 'e.g. Esports <no-reply@capitalesports.in>'],
  ["PAYMENTS_ENABLED", "true or false (as on Vercel)"],
  ["GEMINI_API_KEY", "optional: result screenshot reader"],
  ["RAZORPAY_KEY_ID", "optional"],
  ["RAZORPAY_KEY_SECRET", "optional"],
  ["RAZORPAY_WEBHOOK_SECRET", "optional"],
];

const args = process.argv.slice(2);
const fromIdx = args.indexOf("--from");
const fromFile = fromIdx >= 0 ? args[fromIdx + 1] : null;
const only = args.filter((a, i) => fromIdx < 0 || (i !== fromIdx && i !== fromIdx + 1));
const wanted = only.length ? ALL.filter(([k]) => only.includes(k)) : ALL;

function parseEnvFile(file) {
  const out = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim().replace(/^"(.*)"$/s, "$1");
  }
  return out;
}

/** Reads a line without echoing it. */
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.startsWith(question)) rl.output.write(question);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

const fileValues = fromFile ? parseEnvFile(fromFile) : {};
let set = 0;
for (const [name, hint] of wanted) {
  const value = fromFile ? (fileValues[name] ?? "") : await askHidden(`${name} (${hint}): `);
  if (!value) {
    console.log(`  ${name}: skipped`);
    continue;
  }
  const res = spawnSync("npx", ["wrangler", "secret", "put", name], {
    input: value,
    stdio: ["pipe", "ignore", "pipe"],
    shell: process.platform === "win32",
  });
  if (res.status !== 0) {
    console.error(`  ${name}: FAILED (${String(res.stderr).split("\n").find((l) => l.trim()) ?? "wrangler error"})`);
    process.exitCode = 1;
  } else {
    console.log(`  ${name}: set (${value.length} chars)`);
    set++;
  }
}
console.log(`${set} secret(s) set.`);
