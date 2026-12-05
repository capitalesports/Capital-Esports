import type { Metadata } from "next";
import { IntentLink as Link } from "@/components/common/intent-link";
import { notFound } from "next/navigation";
import {
  CancelTournamentForm,
  EditTournamentForm,
  GenerateBracketForm,
  LobbyMatchesForm,
  PublishWinnersForm,
} from "@/components/admin/tournament-forms";
import { PageHeader } from "@/components/common/page-header";
import { GameBadge } from "@/components/game/game-badge";
import { StatusPill } from "@/components/match/status-pill";
import {
  BracketView,
  LobbyStandingsTable,
  TournamentSchedule,
} from "@/components/tournament/tournament-views";
import { PaymentQrBox } from "@/components/admin/payment-qr-box";
import { DeleteTournamentButton } from "@/components/admin/delete-tournament-button";
import { TeamCodesPanel } from "@/components/admin/team-codes-panel";
import { reopenBlocker } from "@/server/services/tournament-reopen";
import { listTournamentRooms } from "@/server/queries/tournament-rooms";
import { roomNeedsPassword } from "@/lib/room-rules";
import { RegistrationWindowBox } from "@/components/admin/registration-window-box";
import { requireStaffPage } from "@/server/auth/guards";
import { db } from "@/server/db";
import { paymentsEnabled } from "@/server/env";
import {
  bracketRounds,
  bracketState,
  getTournamentMatches,
  lobbyStandingsFor,
} from "@/server/services/tournament-queries";
import { formatEntryFee, formatINR, paiseToRupeesInput } from "@/lib/money";
import { formatIST, utcToIstInput } from "@/lib/time";
import { rosterRule, substitutesAllowed } from "@/lib/substitutes";

export const metadata: Metadata = { title: "Tournament" };

export default async function AdminTournamentPage({
  params,
}: PageProps<"/admin/tournaments/[id]">) {
  const { id } = await params;
  await requireStaffPage(`/admin/tournaments/${id}`);
  const t = await db.tournament.findUnique({ where: { id } });
  if (!t) notFound();
  const [entry, matches, rooms] = await Promise.all([
    t.entryMatchId
      ? db.match.findUnique({
          where: { id: t.entryMatchId },
          include: {
            registrations: {
              where: { status: { not: "CANCELLED" } },
              orderBy: { position: "asc" },
              include: {
                team: { select: { name: true } },
                user: { select: { displayName: true } },
              },
            },
          },
        })
      : null,
    getTournamentMatches(t.id),
    listTournamentRooms(t.id),
  ]);
  const standings = t.format === "LOBBY_POINTS" ? await lobbyStandingsFor(db, t.id) : [];
  const bracket =
    t.format === "BRACKET" && t.entryMatchId && matches.length
      ? await bracketState(db, t.entryMatchId, t.id)
      : null;
  const confirmed = entry?.registrations.filter((r) => r.status === "CONFIRMED").length ?? 0;
  const allDone =
    matches.length > 0 &&
    matches.every((m) => m.status === "COMPLETED" || m.status === "CANCELLED");
  const cancelled = !!t.cancelledAt;
  const locked = !!entry && !["UPCOMING", "REGISTRATION_OPEN"].includes(entry.status);
  // Start, mode and fee while no games exist; once players signed up, only the start (M81).
  const structureEditable = !cancelled && matches.length === 0;
  const startOnly = !!entry?.registrations.length;
  const hasResultsPending = matches.some((m) => m.status === "RESULTS_PENDING");

  return (
    <>
      <PageHeader
        title={t.title}
        description={
          <span className="inline-flex flex-wrap items-center gap-2">
            <GameBadge game={t.game} />{" "}
            {rosterRule(t.game, t.mode, substitutesAllowed(t.mode, t.substitutesAllowed))} ·{" "}
            {t.format === "BRACKET" ? "Bracket" : "Lobby points"} · starts {formatIST(t.startsAt)} ·
            prize {formatINR(t.prizePoolPaise)} · entry {formatEntryFee(entry?.entryFeePaise ?? 0)}
          </span>
        }
      />
      {!cancelled &&
      entry &&
      entry.entryFeePaise > 0 &&
      !entry.paymentQrUrl &&
      !paymentsEnabled() &&
      (entry.status === "UPCOMING" || entry.status === "REGISTRATION_OPEN") ? (
        <p role="alert" className="bg-destructive/15 text-destructive mb-4 rounded-lg p-3 text-sm">
          <strong>Players can&apos;t register yet:</strong> this tournament has a{" "}
          {formatEntryFee(entry.entryFeePaise)} entry fee but no payment QR. Tick &quot;Collect the
          entry fee with my UPI QR&quot; below and upload your QR (or set the entry fee to 0).
        </p>
      ) : null}
      {cancelled ? (
        <p role="status" className="bg-destructive/15 text-destructive mb-4 rounded-lg p-3 text-sm">
          Cancelled {formatIST(t.cancelledAt!)}
          {t.cancelReason ? `: ${t.cancelReason}` : ""}. Open matches were cancelled and refunded.
        </p>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-4">
          {entry && !cancelled ? (
            <RegistrationWindowBox
              tournamentId={t.id}
              status={entry.status}
              opensAt={entry.registrationOpensAt ? utcToIstInput(entry.registrationOpensAt) : ""}
              closesAt={utcToIstInput(entry.registrationClosesAt)}
              opensLabel={entry.registrationOpensAt ? formatIST(entry.registrationOpensAt) : null}
              closesLabel={formatIST(entry.registrationClosesAt)}
              startsLabel={formatIST(t.startsAt)}
              reopenBlocker={
                entry.status === "REGISTRATION_CLOSED" ? await reopenBlocker(db, t.id) : null
              }
            />
          ) : null}
          {entry && !cancelled ? (
            <PaymentQrBox
              tournamentId={t.id}
              entryFeePaise={entry.entryFeePaise}
              qrUrl={entry.paymentQrUrl}
            />
          ) : null}
          <EditTournamentForm
            t={{
              id: t.id,
              title: t.title,
              prizePool: paiseToRupeesInput(t.prizePoolPaise),
              rulesMarkdown: t.rulesMarkdown,
              streamUrl: t.streamUrl ?? "",
              game: t.game,
              mode: t.mode,
              entryLimit: entry?.entryLimit ? String(entry.entryLimit) : "",
              substitutesAllowed: String(substitutesAllowed(t.mode, t.substitutesAllowed)),
            }}
            structure={
              structureEditable
                ? {
                    game: t.game,
                    mode: t.mode,
                    startsAt: utcToIstInput(t.startsAt),
                    entryFee: paiseToRupeesInput(entry?.entryFeePaise ?? 0),
                  }
                : undefined
            }
            startOnly={startOnly}
            paymentsEnabled={paymentsEnabled()}
          />
          {cancelled ? null : t.format === "LOBBY_POINTS" ? (
            <LobbyMatchesForm
              tournamentId={t.id}
              defaultStart={utcToIstInput(t.startsAt)}
              locked={locked}
            />
          ) : matches.length === 0 ? (
            <GenerateBracketForm
              tournamentId={t.id}
              defaultStart={utcToIstInput(t.startsAt)}
              confirmed={confirmed}
            />
          ) : null}
          {allDone && !cancelled ? (
            <PublishWinnersForm tournamentId={t.id} prizePool={t.prizePoolPaise} />
          ) : null}
          {t.winnersPublishedAt ? (
            <p className="text-success text-sm">
              Winners published {formatIST(t.winnersPublishedAt)}.
            </p>
          ) : null}
          {!cancelled && !t.winnersPublishedAt ? (
            hasResultsPending ? (
              <p className="text-muted-foreground text-sm">
                To cancel this tournament, first approve the results of matches waiting for results.
              </p>
            ) : (
              <CancelTournamentForm tournamentId={t.id} />
            )
          ) : null}
          <DeleteTournamentButton
            tournamentId={t.id}
            title={t.title}
            registrations={entry?.registrations.length ?? 0}
          />
        </div>
        <section aria-label="Sign-ups" className="card-ds space-y-3 p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-semibold">Sign-ups ({confirmed} confirmed)</h2>
            {entry ? <StatusPill status={entry.status} /> : null}
          </div>
          {entry ? (
            <Link
              href={`/admin/matches/${entry.id}`}
              className="text-primary text-sm hover:underline"
            >
              Manage sign-up list
            </Link>
          ) : null}
          <ol className="space-y-1 text-sm">
            {entry?.registrations.map((r) => (
              <li key={r.id}>
                {r.team?.name ?? r.user.displayName}{" "}
                <span className="text-muted-foreground">
                  ({r.status.toLowerCase().replace(/_/g, " ")})
                </span>
              </li>
            ))}
          </ol>
        </section>
      </div>
      {rooms.length && !cancelled ? (
        <div className="mt-8">
          <TeamCodesPanel
            tournamentId={t.id}
            needsPassword={roomNeedsPassword(t.game)}
            rows={rooms.map((r) => ({
              id: r.id,
              label: r.title,
              startsLabel: formatIST(r.startsAt),
              teams: r.teams,
              entries: r.entries,
              status: r.status,
              bracket: r.bracket,
              roomId: r.roomId,
              roomPassword: r.roomPassword,
              sent: !!r.roomId,
              // A bracket game without a winner can still get its code (DECISIONS M72).
              done:
                r.status === "COMPLETED" ||
                r.status === "CANCELLED" ||
                (r.status === "RESULTS_PENDING" && !r.bracket),
            }))}
          />
        </div>
      ) : null}
      <section className="mt-8 space-y-3" aria-label="Matches">
        <h2 className="text-lg font-semibold">{t.format === "BRACKET" ? "Bracket" : "Matches"}</h2>
        {bracket ? (
          <BracketView rounds={bracketRounds(bracket, matches)} linkBase="/admin/matches" />
        ) : (
          <TournamentSchedule matches={matches} linkBase="/admin/matches" />
        )}
      </section>
      {t.format === "LOBBY_POINTS" ? (
        <section className="mt-8 space-y-3" aria-label="Standings">
          <h2 className="text-lg font-semibold">Standings</h2>
          <LobbyStandingsTable standings={standings} />
        </section>
      ) : null}
    </>
  );
}
