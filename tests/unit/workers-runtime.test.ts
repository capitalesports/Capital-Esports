import { describe, expect, it } from "vitest";
import { workersAdapterFor } from "@/server/db";
import { clientIp } from "@/server/http";
import { cloudflareBindings, isWorkersRuntime } from "@/server/runtime";

describe("Workers database adapter", () => {
  it("uses Neon's serverless driver for Neon and pg for any other Postgres", () => {
    expect(
      workersAdapterFor("postgresql://u:p@ep-x-pooler.ap-southeast-1.aws.neon.tech/db?sslmode=require"),
    ).toBe("neon");
    expect(workersAdapterFor("postgresql://u:p@localhost:5440/esports")).toBe("pg");
    expect(workersAdapterFor("postgresql://u:p@neon.tech.example.com/db")).toBe("pg");
    expect(workersAdapterFor("not a url")).toBe("pg");
  });
});

describe("runtime detection on Node", () => {
  it("is not Workers and has no bindings", () => {
    expect(isWorkersRuntime()).toBe(false);
    expect(cloudflareBindings()).toBeNull();
  });
});

describe("clientIp", () => {
  it("trusts Cloudflare's CF-Connecting-IP over a client-sent X-Forwarded-For", () => {
    const h = new Headers({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "1.2.3.4, 203.0.113.7" });
    expect(clientIp(h)).toBe("203.0.113.7");
  });

  it("falls back to X-Forwarded-For (Vercel/Node) and then X-Real-IP", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "198.51.100.2, 10.0.0.1" }))).toBe("198.51.100.2");
    expect(clientIp(new Headers({ "x-real-ip": "198.51.100.3" }))).toBe("198.51.100.3");
    expect(clientIp(new Headers())).toBe("unknown");
  });
});
