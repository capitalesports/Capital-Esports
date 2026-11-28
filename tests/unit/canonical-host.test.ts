import { describe, expect, it } from "vitest";
import { wwwRedirectTarget } from "@/lib/canonical-host";

describe("wwwRedirectTarget", () => {
  it("sends www to the apex over https, keeping path and query", () => {
    expect(wwwRedirectTarget(new URL("https://www.capitalesports.in/scrims?game=bgmi#x"))).toBe(
      "https://capitalesports.in/scrims?game=bgmi#x",
    );
    expect(wwwRedirectTarget(new URL("http://www.capitalesports.in/"))).toBe("https://capitalesports.in/");
  });

  it("leaves the apex and other hosts alone", () => {
    expect(wwwRedirectTarget(new URL("https://capitalesports.in/"))).toBeNull();
    expect(wwwRedirectTarget(new URL("https://capital-esports.esports-platform.workers.dev/"))).toBeNull();
    expect(wwwRedirectTarget(new URL("http://localhost:8787/"))).toBeNull();
  });
});
