import { describe, expect, it } from "vitest";
import { playersPerSlot, type MatchMode } from "@/lib/match-modes";
import {
  defaultSubstitutes,
  playingMembers,
  rosterRule,
  substituteLimit,
  substituteSettingIssue,
  substitutesAllowed,
} from "@/lib/substitutes";
import { gameProfileSchema } from "@/lib/validators";

describe("team size per mode (DECISIONS M84)", () => {
  it("required players come from the mode", () => {
    expect(playersPerSlot("FREE_FIRE", "SOLO")).toBe(1);
    expect(playersPerSlot("FREE_FIRE", "ONE_V_ONE")).toBe(1);
    expect(playersPerSlot("FREE_FIRE", "TWO_V_TWO")).toBe(2);
    expect(playersPerSlot("FREE_FIRE", "SQUAD")).toBe(4);
    expect(playersPerSlot("FREE_FIRE", "FOUR_V_FOUR")).toBe(4);
    expect(playersPerSlot("BGMI", "SQUAD")).toBe(4);
    expect(playersPerSlot("VALORANT", "FIVE_V_FIVE")).toBe(5);
    // Duo players register one slot each and pair up in the lobby (DECISIONS D3.1).
    expect(playersPerSlot("BGMI", "DUO")).toBe(1);
  });
});

describe("substitutes allowed per tournament", () => {
  const team: MatchMode[] = ["SQUAD", "TWO_V_TWO", "FOUR_V_FOUR", "FIVE_V_FIVE"];
  const alone: MatchMode[] = ["SOLO", "DUO", "ONE_V_ONE"];

  it("defaults to 1 for teams and 0 for players who register alone", () => {
    for (const m of team) expect(defaultSubstitutes(m), m).toBe(1);
    for (const m of alone) expect(defaultSubstitutes(m), m).toBe(0);
  });

  it("is 0, 1 or 2 for teams, and can't be raised above 0 for solo / duo / 1v1", () => {
    for (const m of team) {
      expect(substituteLimit(m)).toBe(2);
      for (const n of [0, 1, 2]) expect(substituteSettingIssue(m, n), `${m} ${n}`).toBeNull();
      expect(substituteSettingIssue(m, 3)).toMatch(/At most 2/);
      expect(substituteSettingIssue(m, -1)).not.toBeNull();
      expect(substituteSettingIssue(m, 1.5)).not.toBeNull();
    }
    for (const m of alone) {
      expect(substituteLimit(m)).toBe(0);
      expect(substituteSettingIssue(m, 0)).toBeNull();
      expect(substituteSettingIssue(m, 1)).toMatch(/can't be allowed/);
    }
  });

  it("uses the setting, or the default, and never exceeds the mode's limit", () => {
    expect(substitutesAllowed("SQUAD", null)).toBe(1);
    expect(substitutesAllowed("SQUAD", 0)).toBe(0);
    expect(substitutesAllowed("SQUAD", 2)).toBe(2);
    expect(substitutesAllowed("SQUAD", 9)).toBe(2);
    expect(substitutesAllowed("SOLO", 2)).toBe(0);
    expect(substitutesAllowed("ONE_V_ONE", null)).toBe(0);
  });

  it("states the rule for the tournament page", () => {
    expect(rosterRule("FREE_FIRE", "SQUAD", 1)).toBe("Squad: 4 + 1 substitute");
    expect(rosterRule("FREE_FIRE", "FOUR_V_FOUR", 2)).toBe("4v4: 4 + 2 substitutes");
    expect(rosterRule("BGMI", "SQUAD", 0)).toBe("Squad: 4 players");
    expect(rosterRule("VALORANT", "FIVE_V_FIVE", 1)).toBe("5v5: 5 + 1 substitute");
    expect(rosterRule("FREE_FIRE", "SOLO", 0)).toBe("Solo: 1 player");
  });

  it("substitutes never count as playing members", () => {
    const roster = [
      { id: "a", isSub: false },
      { id: "b", isSub: false },
      { id: "s", isSub: true },
    ];
    expect(playingMembers(roster).map((m) => m.id)).toEqual(["a", "b"]);
  });
});

describe("game ID format per game (main players and substitutes alike)", () => {
  const ok = (game: string, gameId: string, ign?: string) =>
    gameProfileSchema.safeParse({ game, gameId, ign, region: "AP" }).success;
  it("Free Fire UID and BGMI character ID are numbers; Valorant is a Riot ID Name#Tag", () => {
    expect(ok("FREE_FIRE", "1234567890", "Player")).toBe(true);
    expect(ok("FREE_FIRE", "12ab567890", "Player")).toBe(false);
    expect(ok("BGMI", "5123456789", "Player")).toBe(true);
    expect(ok("BGMI", "not-a-number", "Player")).toBe(false);
    expect(ok("VALORANT", "Sova#AP1")).toBe(true);
    expect(ok("VALORANT", "Sova")).toBe(false);
    expect(ok("VALORANT", "Sova#toolongtag")).toBe(false);
  });
});
