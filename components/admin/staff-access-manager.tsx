"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  removeStaffAccessAction,
  saveStaffAccessAction,
  searchStaffCandidatesAction,
} from "@/app/admin/staff/actions";
import { useAction } from "@/components/common/use-action";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  STAFF_PRESETS,
  STAFF_SECTIONS,
  type StaffLevel,
  type StaffPermissions,
  type StaffSectionKey,
} from "@/lib/staff-permissions";

export interface StaffListRow {
  userId: string;
  name: string;
  email: string | null;
  permissions: StaffPermissions;
  summary: string;
  active: boolean;
  /** IST datetime-local value, "" = none */
  expiresAt: string;
  expiresLabel: string | null;
  lastSeen: string | null;
  grantedBy: string | null;
}

interface Candidate {
  id: string;
  displayName: string | null;
  email: string | null;
  hasAccess: boolean;
}

/** Ticking Edit ticks View; unticking View unticks Edit ("edit" includes "view"). */
function toggle(p: StaffPermissions, key: StaffSectionKey, level: StaffLevel, on: boolean) {
  const next = { ...p };
  if (level === "edit") {
    if (on) next[key] = "edit";
    else if (next[key] === "edit") next[key] = "view";
  } else if (on) next[key] = next[key] ?? "view";
  else delete next[key];
  return next;
}

function PermissionGrid({
  value,
  onChange,
}: {
  value: StaffPermissions;
  onChange: (p: StaffPermissions) => void;
}) {
  return (
    <table className="w-full max-w-xl text-sm" aria-label="Sections">
      <thead>
        <tr className="text-muted-foreground text-left">
          <th className="py-2 font-medium">Section</th>
          <th className="w-20 py-2 text-center font-medium">View</th>
          <th className="w-20 py-2 text-center font-medium">Edit</th>
        </tr>
      </thead>
      <tbody>
        {STAFF_SECTIONS.map((s) => (
          <tr key={s.key} className="border-border border-t">
            <td className="py-2">
              {s.label}
              {s.sensitive ? (
                <span className="text-muted-foreground ml-2 text-xs">(sensitive)</span>
              ) : null}
            </td>
            {(["view", "edit"] as const).map((level) => (
              <td key={level} className="py-2 text-center">
                <label className="min-h-tap inline-flex min-w-11 cursor-pointer items-center justify-center">
                  <Checkbox
                    checked={level === "view" ? !!value[s.key] : value[s.key] === "edit"}
                    onCheckedChange={(on) => onChange(toggle(value, s.key, level, on === true))}
                    aria-label={`${s.label}: ${level}`}
                  />
                </label>
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function StaffForm({
  userId,
  name,
  initial,
  initialExpiry,
  onDone,
}: {
  userId: string;
  name: string;
  initial: StaffPermissions;
  initialExpiry: string;
  onDone: () => void;
}) {
  const router = useRouter();
  const [perms, setPerms] = useState<StaffPermissions>(initial);
  const [expiresAt, setExpiresAt] = useState(initialExpiry);
  const save = useAction(saveStaffAccessAction);
  return (
    <form
      className="card-ds space-y-4 p-4"
      aria-label={`Access for ${name}`}
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await save.run({ userId, permissions: perms, expiresAt });
        if (r.ok) {
          router.refresh();
          onDone();
        }
      }}
    >
      <h3 className="font-semibold">Access for {name}</h3>
      <div className="flex flex-wrap gap-2">
        {STAFF_PRESETS.map((p) => (
          <Button
            key={p.id}
            type="button"
            variant="outline"
            onClick={() => setPerms({ ...p.permissions })}
          >
            {p.label}
          </Button>
        ))}
        <Button type="button" variant="ghost" onClick={() => setPerms({})}>
          Clear all
        </Button>
      </div>
      <PermissionGrid value={perms} onChange={setPerms} />
      {save.fieldErrors.permissions ? (
        <p className="text-destructive text-sm">{save.fieldErrors.permissions[0]}</p>
      ) : null}
      <label className="block max-w-xs space-y-1 text-sm">
        <span className="font-medium">Access ends (IST, optional)</span>
        <Input
          type="datetime-local"
          value={expiresAt}
          onChange={(e) => setExpiresAt(e.target.value)}
          aria-invalid={!!save.fieldErrors.expiresAt}
        />
        <span className="text-muted-foreground text-xs">
          Leave empty to keep access until you remove it.
        </span>
        {save.fieldErrors.expiresAt ? (
          <span className="text-destructive block">{save.fieldErrors.expiresAt[0]}</span>
        ) : null}
      </label>
      <div className="flex gap-2">
        <Button type="submit" disabled={save.pending}>
          {save.pending ? "Saving…" : "Save access"}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function AddStaff({ existing }: { existing: Set<string> }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Candidate[] | null>(null);
  const [picked, setPicked] = useState<Candidate | null>(null);
  const search = useAction(searchStaffCandidatesAction);
  if (picked) {
    return (
      <StaffForm
        userId={picked.id}
        name={picked.displayName ?? picked.email ?? "Player"}
        initial={{}}
        initialExpiry=""
        onDone={() => {
          setPicked(null);
          setResults(null);
          setQuery("");
        }}
      />
    );
  }
  return (
    <section aria-labelledby="add-staff-h" className="card-ds space-y-3 p-4">
      <h2 id="add-staff-h" className="font-semibold">
        Add staff
      </h2>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          const r = await search.run({ query });
          setResults(r.ok ? r.data : null);
        }}
      >
        <Input
          aria-label="Email or username"
          placeholder="Email or username of their site account"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="max-w-sm"
        />
        <Button
          type="submit"
          variant="outline"
          disabled={search.pending || query.trim().length < 2}
        >
          Search
        </Button>
      </form>
      {results ? (
        results.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No player account found. They need to sign up on the site first.
          </p>
        ) : (
          <ul className="space-y-1">
            {results.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>
                  <span className="font-medium">{c.displayName ?? "Player"}</span>
                  {c.email ? <span className="text-muted-foreground"> · {c.email}</span> : null}
                </span>
                {c.hasAccess || existing.has(c.id) ? (
                  <span className="text-muted-foreground text-xs">
                    Already has access (edit below)
                  </span>
                ) : (
                  <Button type="button" size="sm" onClick={() => setPicked(c)}>
                    Give access
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )
      ) : null}
    </section>
  );
}

function StaffRow({ row }: { row: StaffListRow }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const remove = useAction(removeStaffAccessAction);
  if (editing) {
    return (
      <li>
        <StaffForm
          userId={row.userId}
          name={row.name}
          initial={row.permissions}
          initialExpiry={row.expiresAt}
          onDone={() => setEditing(false)}
        />
      </li>
    );
  }
  return (
    <li className="card-ds space-y-2 p-4 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-semibold">
            {row.name}
            {row.active ? null : <span className="text-destructive ml-2 text-xs">Expired</span>}
          </p>
          {row.email ? <p className="text-muted-foreground">{row.email}</p> : null}
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>
            Edit
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={remove.pending}
            onClick={async () => {
              if (!window.confirm(`Remove ${row.name}'s admin access? It stops at once.`)) return;
              const r = await remove.run({ userId: row.userId });
              if (r.ok) router.refresh();
            }}
          >
            Remove access
          </Button>
        </div>
      </div>
      <p>{row.summary}</p>
      <p className="text-muted-foreground text-xs">
        Last in the admin panel: {row.lastSeen ?? "never"}
        {row.expiresLabel ? ` · Access ends ${row.expiresLabel}` : " · No end date"}
        {row.grantedBy ? ` · Given by ${row.grantedBy}` : ""}
      </p>
    </li>
  );
}

export function StaffAccessManager({ staff }: { staff: StaffListRow[] }) {
  return (
    <div className="space-y-8">
      <AddStaff existing={new Set(staff.map((s) => s.userId))} />
      <section aria-labelledby="staff-list-h" className="space-y-3">
        <h2 id="staff-list-h" className="text-lg font-semibold">
          Staff ({staff.length})
        </h2>
        {staff.length === 0 ? (
          <p className="text-muted-foreground text-sm">Nobody else has admin access yet.</p>
        ) : (
          <ul className="space-y-3">
            {staff.map((row) => (
              <StaffRow key={row.userId} row={row} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
