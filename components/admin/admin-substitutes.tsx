"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  adminSetSubstitutesAction,
  adminSwapSubstituteAction,
} from "@/app/admin/tournaments/actions";
import { useAction } from "@/components/common/use-action";
import {
  SubstituteFields,
  substitutesInput,
  type SubstituteDraft,
} from "@/components/match/substitute-fields";
import { Button } from "@/components/ui/button";
import type { Game } from "@/lib/games";

export interface AdminRosterMember {
  memberId: string;
  label: string;
  sub: boolean;
  gameId: string;
  ign: string;
}

/**
 * Admin, on a tournament's sign-up list (DECISIONS M84): edit a team's substitutes at any time,
 * and swap a main player with a substitute between games (the server refuses during a live game
 * and records both in the audit log).
 */
export function AdminSubstitutes({
  registrationId,
  game,
  allowed,
  roster,
}: {
  registrationId: string;
  game: Game;
  allowed: number;
  roster: AdminRosterMember[];
}) {
  const router = useRouter();
  const subs = roster.filter((m) => m.sub);
  const mains = roster.filter((m) => !m.sub);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<SubstituteDraft[]>(
    subs.map((s) => ({ gameId: s.gameId, ign: s.ign })),
  );
  const [main, setMain] = useState(mains[0]?.memberId ?? "");
  const [sub, setSub] = useState(subs[0]?.memberId ?? "");
  const save = useAction(adminSetSubstitutesAction);
  const swap = useAction(adminSwapSubstituteAction);

  if (editing) {
    return (
      <form
        className="mt-2 space-y-2"
        aria-label="Edit substitutes"
        onSubmit={async (e) => {
          e.preventDefault();
          const r = await save.run({ registrationId, substitutes: substitutesInput(game, draft) });
          if (r.ok) {
            setEditing(false);
            router.refresh();
          }
        }}
      >
        <SubstituteFields
          game={game}
          allowed={allowed}
          value={draft}
          onChange={setDraft}
          errors={save.fieldErrors}
          idPrefix={`admin-sub-${registrationId}`}
        />
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={save.pending}>
            Save substitutes
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </div>
      </form>
    );
  }
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>
        {subs.length ? "Edit subs" : "Add sub"}
      </Button>
      {subs.length && mains.length ? (
        <form
          className="flex flex-wrap items-center gap-1"
          aria-label="Swap a player with a substitute"
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await swap.run({ registrationId, mainMemberId: main, subMemberId: sub });
            if (r.ok) router.refresh();
          }}
        >
          <select
            aria-label="Main player to bench"
            className="border-border bg-surface min-h-tap rounded-md border px-2 text-xs"
            value={main}
            onChange={(e) => setMain(e.target.value)}
          >
            {mains.map((m) => (
              <option key={m.memberId} value={m.memberId}>
                {m.label}
              </option>
            ))}
          </select>
          <span className="text-muted-foreground text-xs">⇄</span>
          <select
            aria-label="Substitute to play"
            className="border-border bg-surface min-h-tap rounded-md border px-2 text-xs"
            value={sub}
            onChange={(e) => setSub(e.target.value)}
          >
            {subs.map((m) => (
              <option key={m.memberId} value={m.memberId}>
                {m.label} (SUB)
              </option>
            ))}
          </select>
          <Button type="submit" size="sm" variant="outline" disabled={swap.pending}>
            Swap
          </Button>
        </form>
      ) : null}
    </div>
  );
}
