"use client";

import { FieldError } from "@/components/common/field-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { GAME_CONFIG, type Game } from "@/lib/games";
import { needsIgn } from "@/lib/profile";

export interface SubstituteDraft {
  gameId: string;
  ign: string;
}

/**
 * Optional substitute players (DECISIONS M84): the right ID field for the game (Free Fire UID and
 * BGMI character ID are numbers, Valorant a Riot ID Name#Tag) plus the exact in-game name where
 * the game needs it. A substitute must have a site account with that ID (checked on the server).
 */
export function SubstituteFields({
  game,
  allowed,
  value,
  onChange,
  errors,
  idPrefix = "sub",
}: {
  game: Game;
  allowed: number;
  value: SubstituteDraft[];
  onChange: (next: SubstituteDraft[]) => void;
  errors: Record<string, string[] | undefined>;
  idPrefix?: string;
}) {
  const withIgn = needsIgn(game);
  const set = (i: number, patch: Partial<SubstituteDraft>) =>
    onChange(value.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  return (
    <fieldset className="border-border space-y-3 rounded-lg border border-dashed p-3">
      <legend className="px-1 text-xs font-semibold">
        Substitute{allowed === 1 ? "" : "s"} (optional, up to {allowed})
      </legend>
      <p className="text-muted-foreground text-xs">
        A substitute needs an account on this site with this {GAME_CONFIG[game].idLabel}. They get
        the room ID too, but don&apos;t play unless an admin swaps them in.
      </p>
      {value.map((s, i) => (
        <div key={i} className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold">Substitute {i + 1}</span>
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground min-h-tap text-xs underline"
              onClick={() => onChange(value.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-${i}-id`} className="text-xs">
              {game === "VALORANT" ? "Riot ID (Name#TAG)" : GAME_CONFIG[game].idLabel}
            </Label>
            <Input
              id={`${idPrefix}-${i}-id`}
              value={s.gameId}
              onChange={(e) => set(i, { gameId: e.target.value })}
              inputMode={game === "VALORANT" ? "text" : "numeric"}
              placeholder={game === "VALORANT" ? "Name#TAG" : "123456789"}
              autoComplete="off"
              aria-invalid={!!errors[`substitutes.${i}`]}
              required
            />
          </div>
          {withIgn ? (
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-${i}-ign`} className="text-xs">
                Exact in-game name
              </Label>
              <Input
                id={`${idPrefix}-${i}-ign`}
                value={s.ign}
                onChange={(e) => set(i, { ign: e.target.value })}
                placeholder="Same capitals and symbols"
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                aria-invalid={!!errors[`substitutes.${i}`]}
                required
              />
            </div>
          ) : null}
          <FieldError id={`${idPrefix}-${i}-error`} messages={errors[`substitutes.${i}`]} />
        </div>
      ))}
      {value.length < allowed ? (
        <button
          type="button"
          className="text-gold min-h-tap text-sm font-medium underline-offset-4 hover:underline"
          onClick={() => onChange([...value, { gameId: "", ign: "" }])}
        >
          + Add a substitute
        </button>
      ) : null}
      <FieldError id={`${idPrefix}-error`} messages={errors.substitutes} />
    </fieldset>
  );
}

/** What the server takes: the in-game name only for games that need it. */
export function substitutesInput(game: Game, subs: SubstituteDraft[]) {
  return subs.map((s) => (needsIgn(game) ? s : { gameId: s.gameId }));
}
