"use server";

import { runOffloaded } from "@/server/lanes/admin-offload";
import { adminSetSubstitutes, adminSwapSubstitute } from "@/server/services/admin-substitutes";
import { revalidatePath } from "next/cache";
import { runAction } from "@/server/action";
import { requireAdmin } from "@/server/auth/guards";
import {
  addLobbyMatches,
  cancelTournament,
  createTournament,
  generateBracket,
  lockEntries,
  publishWinners,
  setRegistrationWindow,
  updateTournament,
} from "@/server/services/tournaments";
import { deleteTournament } from "@/server/services/tournament-delete";
import { reopenRegistration } from "@/server/services/tournament-reopen";
import { declareWinner } from "@/server/services/bracket-winner";

function refresh(id?: string) {
  revalidatePath("/admin/tournaments");
  if (id) revalidatePath(`/admin/tournaments/${id}`);
  revalidatePath("/tournament", "layout");
  revalidatePath("/");
}

export async function createTournamentAction(input: Record<string, string>) {
  return runAction(async () => {
    const t = await createTournament(await requireAdmin("tournaments"), input);
    refresh();
    return t.id;
  }, "Tournament created; sign-ups are open");
}

export async function updateTournamentAction(input: {
  tournamentId: string;
  title: string;
  prizePool: string;
  rulesMarkdown: string;
  streamUrl?: string;
  startsAt?: string;
  mode?: string;
  entryFee?: string;
  entryLimit?: string;
  substitutesAllowed?: string;
}) {
  return runAction(async () => {
    await updateTournament(await requireAdmin("tournaments"), input);
    refresh(input.tournamentId);
  }, "Tournament saved");
}

export async function cancelTournamentAction(input: { tournamentId: string; reason: string }) {
  return runAction(async () => {
    const r = await cancelTournament(await requireAdmin("tournaments"), input);
    refresh(input.tournamentId);
    revalidatePath("/scrims");
    return r;
  }, "Tournament cancelled; entries are being refunded");
}

export async function reopenRegistrationAction(input: { tournamentId: string; closesAt: string }) {
  return runAction(async () => {
    const r = await reopenRegistration(await requireAdmin("tournaments"), input);
    refresh(input.tournamentId);
    return r;
  }, "Registration reopened");
}

export async function declareWinnerAction(input: {
  tournamentId: string;
  matchId: string;
  winnerRegistrationId: string;
  winnerRounds?: string;
  loserRounds?: string;
}) {
  return runAction(async () => {
    const actor = await requireAdmin("tournaments");
    // Its own Worker invocation and CPU budget (DECISIONS M86).
    await runOffloaded("declare-winner", { actor: { id: actor.id, role: actor.role }, input }, () =>
      declareWinner(actor, input),
    );
    refresh(input.tournamentId);
    revalidatePath("/dashboard");
  }, "Winner saved; they move to the next round");
}

export async function deleteTournamentAction(input: { tournamentId: string }) {
  return runAction(async () => {
    const r = await deleteTournament(await requireAdmin("tournaments"), input);
    refresh();
    revalidatePath("/scrims");
    return r;
  }, "Tournament deleted");
}

export async function addLobbyMatchesAction(input: {
  tournamentId: string;
  count: string;
  firstStartsAt: string;
  gapMinutes: string;
}) {
  return runAction(async () => {
    await addLobbyMatches(await requireAdmin("tournaments"), input);
    refresh(input.tournamentId);
  }, "Lobby matches added");
}

export async function lockEntriesAction(input: { tournamentId: string }) {
  return runAction(async () => {
    const r = await lockEntries(await requireAdmin("tournaments"), input);
    refresh(input.tournamentId);
    return r;
  }, "Registration closed; entries split into lobbies");
}

export async function generateBracketAction(input: {
  tournamentId: string;
  firstRoundStartsAt: string;
}) {
  return runAction(async () => {
    await generateBracket(await requireAdmin("tournaments"), input);
    refresh(input.tournamentId);
  }, "Bracket drawn");
}

export async function publishWinnersAction(input: { tournamentId: string; prizes: string[] }) {
  return runAction(async () => {
    await publishWinners(await requireAdmin("tournaments"), input);
    refresh(input.tournamentId);
  }, "Winners published to the home carousel");
}

/** When the tournament's registration opens and closes (DECISIONS M57). */
export async function setRegistrationWindowAction(input: {
  tournamentId: string;
  opensAt: string;
  closesAt: string;
}) {
  return runAction(async () => {
    const r = await setRegistrationWindow(await requireAdmin("tournaments"), input);
    refresh(input.tournamentId);
    return r;
  }, "Registration times saved");
}

/** Admin: a team's substitutes, also after registration closed (DECISIONS M84). */
export async function adminSetSubstitutesAction(input: {
  registrationId: string;
  substitutes: { gameId: string; ign?: string }[];
}) {
  return runAction(async () => {
    const r = await adminSetSubstitutes(await requireAdmin("tournaments"), input);
    revalidatePath("/admin/tournaments", "layout");
    revalidatePath("/admin/matches", "layout");
    return r;
  }, "Substitutes saved");
}

/** Admin: swap a main player with a substitute between games (DECISIONS M84). */
export async function adminSwapSubstituteAction(input: {
  registrationId: string;
  mainMemberId: string;
  subMemberId: string;
}) {
  return runAction(async () => {
    const r = await adminSwapSubstitute(await requireAdmin("tournaments"), input);
    revalidatePath("/admin/tournaments", "layout");
    revalidatePath("/admin/matches", "layout");
    return r;
  }, "Players swapped");
}
