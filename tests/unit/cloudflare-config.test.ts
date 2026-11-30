import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "jsonc-parser";
import { CRON_ROUTES } from "@/lib/cron-schedule";

const root = path.resolve(import.meta.dirname, "../..");
const wrangler = parse(readFileSync(path.join(root, "wrangler.jsonc"), "utf8")) as {
  main: string;
  compatibility_flags: string[];
  assets: { binding: string; directory: string };
  r2_buckets: { binding: string }[];
  triggers: { crons: string[] };
  vars: Record<string, string>;
};

describe("wrangler.jsonc", () => {
  it("declares exactly the cron schedules worker.ts handles (Free plan: at most 5)", () => {
    expect([...wrangler.triggers.crons].sort()).toEqual(Object.keys(CRON_ROUTES).sort());
    expect(wrangler.triggers.crons.length).toBeLessThanOrEqual(5);
  });

  it("calls only existing cron routes", () => {
    for (const route of new Set(Object.values(CRON_ROUTES).flat())) {
      const file = path.join(root, "app", ...route.split("/").filter(Boolean), "route.ts");
      expect(() => readFileSync(file), route).not.toThrow();
    }
  });

  it("runs every cron route's jobs one per invocation through the Worker's own binding (M80)", async () => {
    const { CRON_JOBS, CRON_ROUTE_JOBS } = await import("@/server/lanes/internal");
    for (const route of new Set(Object.values(CRON_ROUTES).flat())) {
      const jobs = CRON_ROUTE_JOBS[route];
      expect(jobs, route).toBeDefined();
      for (const job of jobs!) expect(CRON_JOBS[job], job).toBeTypeOf("function");
    }
    const services = wrangler as unknown as {
      name: string;
      services: { binding: string; service: string }[];
    };
    expect(services.services).toContainEqual({ binding: "SELF", service: services.name });
  });

  it("keeps the runtime flags and bindings the app relies on", () => {
    expect(wrangler.main).toBe("worker.ts");
    expect(wrangler.compatibility_flags).toContain("nodejs_compat");
    expect(wrangler.assets).toMatchObject({ binding: "ASSETS", directory: ".open-next/assets" });
    expect(wrangler.r2_buckets.map((b) => b.binding)).toContain("UPLOADS");
  });

  it("marks the deployment as hosted so dev stubs are refused, and holds no secrets", () => {
    expect(wrangler.vars.DEPLOY_ENV).toBe("production");
    for (const key of Object.keys(wrangler.vars)) {
      expect(key).not.toMatch(/SECRET|KEY|TOKEN|PASSWORD|DATABASE_URL/);
    }
  });
});

describe("cloudflare build profiles", () => {
  it("contain only public NEXT_PUBLIC_* values", () => {
    for (const profile of ["production", "e2e"]) {
      const lines = readFileSync(path.join(root, "cloudflare", `build.${profile}.env`), "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.trimStart().startsWith("#"));
      for (const line of lines) expect(line, profile).toMatch(/^NEXT_PUBLIC_[A-Z0-9_]+=/);
    }
  });
});
