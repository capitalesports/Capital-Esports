/**
 * Substitutes (DECISIONS M84): a team may add up to N substitute players to its tournament roster.
 * Pure rules, shared by the server (enforcement) and the interface (forms, labels). Zod-free, so
 * client components may import it.
 *
 * - Required players come from the mode (playersPerSlot): Squad 4 (Valorant 5), 2v2 2, 4v4 4,
 *   5v5 5. Solo, Duo and 1v1 register one player per slot (Duo players pair up in the lobby,
 *   DECISIONS D3.1), so they never take substitutes.
 * - Per tournament, 0, 1 or 2 substitutes; default 1 for team modes, 0 otherwise.
 * - A substitute never counts toward the team size, the slot count or points; they get the room
 *   and notifications, and an admin can swap them in between matches.
 */
import type { Game } from "./games";
import { isTeamMode, MODE_LABEL, playersPerSlot, type MatchMode } from "./match-modes";

export const MAX_SUBSTITUTES = 2;

/** The most substitutes a tournament in this mode may allow. */
export function substituteLimit(mode: MatchMode): number {
  return isTeamMode(mode) ? MAX_SUBSTITUTES : 0;
}

export function defaultSubstitutes(mode: MatchMode): number {
  return isTeamMode(mode) ? 1 : 0;
}

/** The tournament's setting (null = default), never above what the mode allows. */
export function substitutesAllowed(mode: MatchMode, setting: number | null | undefined): number {
  const value = setting ?? defaultSubstitutes(mode);
  return Math.max(0, Math.min(substituteLimit(mode), Math.trunc(value)));
}

/** Why a setting is refused, or null. */
export function substituteSettingIssue(mode: MatchMode, setting: number): string | null {
  if (!Number.isInteger(setting) || setting < 0) return "Pick 0, 1 or 2 substitutes.";
  if (setting > substituteLimit(mode)) {
    return substituteLimit(mode) === 0
      ? `${MODE_LABEL[mode]} players register alone: substitutes can't be allowed.`
      : `At most ${MAX_SUBSTITUTES} substitutes.`;
  }
  return null;
}

/** "Squad: 4 + 1 substitute", "5v5: 5 + 2 substitutes", "Solo: 1 player". */
export function rosterRule(game: Game, mode: MatchMode, subs: number): string {
  const size = playersPerSlot(game, mode);
  const base = `${MODE_LABEL[mode]}: ${size}`;
  if (!isTeamMode(mode)) return `${base} player${size === 1 ? "" : "s"}`;
  if (subs <= 0) return `${base} players`;
  return `${base} + ${subs} substitute${subs === 1 ? "" : "s"}`;
}

/** Players who actually play under a roster: everyone except substitutes. */
export function playingMembers<T extends { isSub: boolean }>(members: T[]): T[] {
  return members.filter((m) => !m.isSub);
}
