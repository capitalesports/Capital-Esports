"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useAction } from "@/components/common/use-action";
import { Button } from "@/components/ui/button";
import type { Game } from "@/lib/games";
import { setSubstitutesAction, withRefresh } from "./registration-client";
import { SubstituteFields, substitutesInput, type SubstituteDraft } from "./substitute-fields";

/**
 * The captain's substitutes after registering (DECISIONS M84): add, change or remove them until
 * registration closes; after that only an admin can (the server enforces both).
 */
export function SubstitutesEditor({
  matchId,
  game,
  allowed,
  current,
  editable,
}: {
  matchId: string;
  game: Game;
  allowed: number;
  current: SubstituteDraft[];
  editable: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [subs, setSubs] = useState<SubstituteDraft[]>(current);
  const save = useAction(withRefresh(setSubstitutesAction, router));
  if (!editable || !editing) {
    return (
      <div className="space-y-1 text-sm">
        <p className="text-muted-foreground">
          Substitutes: {current.length ? current.map((s) => s.ign || s.gameId).join(", ") : "none"}{" "}
          ({current.length} of {allowed})
        </p>
        {editable ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>
            {current.length ? "Edit substitutes" : "Add a substitute"}
          </Button>
        ) : (
          <p className="text-muted-foreground text-xs">
            Registration has closed: ask an admin to change substitutes.
          </p>
        )}
      </div>
    );
  }
  return (
    <form
      className="space-y-3"
      aria-label="Substitutes"
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await save.run({ matchId, substitutes: substitutesInput(game, subs) });
        if (r.ok) setEditing(false);
      }}
    >
      <SubstituteFields
        game={game}
        allowed={allowed}
        value={subs}
        onChange={setSubs}
        errors={save.fieldErrors}
        idPrefix="edit-sub"
      />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={save.pending}>
          {save.pending ? "Saving…" : "Save substitutes"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            setSubs(current);
            setEditing(false);
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
