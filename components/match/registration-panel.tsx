"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { IntentLink as Link } from "@/components/common/intent-link";
import { useRouter } from "next/navigation";
import {
  cancelRegistrationAction,
  registerAction,
  respondToRosterAction,
  withRefresh,
} from "./registration-client";
import { useAction } from "@/components/common/use-action";
import { SubBadge } from "@/components/common/sub-badge";
import type { GameProfileValue } from "@/components/profile/game-profile-form";
import { Button } from "@/components/ui/button";
import type { Game } from "@/lib/games";
import { isTeamMode, type MatchMode } from "@/lib/match-modes";
import { PHONE_ITEM, PROFILE_ITEMS } from "@/lib/profile";
import { openCheckout, PayButton, type CheckoutMode } from "./pay-button";
import { ManualPaymentPanel } from "./manual-payment-panel";
import { UseFreeSlotButton } from "./use-free-slot-button";

// Only players adding or fixing a game ID need this form: keep it out of the match page's first load.
const WhatsappGate = dynamic(() => import("./whatsapp-gate").then((m) => m.WhatsappGate));

/** Whether this device already joined (or said so) the WhatsApp community (M70). */
function joinedWhatsapp(): boolean {
  try {
    return localStorage.getItem("whatsapp-community-joined") === "1";
  } catch {
    return false;
  }
}

const SubstitutesEditor = dynamic(() =>
  import("./substitutes-editor").then((m) => m.SubstitutesEditor),
);
const RegistrationDialog = dynamic(() =>
  import("./registration-dialog").then((m) => m.RegistrationDialog),
);

/** The viewer's ID for the match's game (null = not added yet): filled in inside the pop-up. */
export interface PlayingAs {
  game: Game;
  value: GameProfileValue | null;
  /** Has everything admins need (Free Fire/BGMI: the exact in-game name too). */
  complete: boolean;
}

export type RegistrationPanelState =
  | { kind: "ANON"; loginHref: string }
  | { kind: "INCOMPLETE"; profileHref: string; missing: string[] }
  /** No ID for this game yet, or the exact in-game name is missing: alue pre-fills what exists. */
  | { kind: "NEEDS_GAME_ID"; game: Game; value: GameProfileValue | null }
  | { kind: "UNAVAILABLE"; message: string }
  | {
      kind: "REGISTERED";
      status: "PENDING" | "PENDING_PAYMENT" | "CONFIRMED" | "WAITLISTED" | "NO_SHOW";
      waitlistRank: number | null;
      canCancel: boolean;
      teamName: string | null;
      roster: { name: string; igl: boolean; status: string; sub?: boolean }[];
      /** The captain's substitutes (DECISIONS M84); null when the tournament takes none. */
      substitutes?: {
        game: Game;
        allowed: number;
        current: { gameId: string; ign: string }[];
        editable: boolean;
      } | null;
      payment: {
        amountPaise: number;
        expiresAt: string;
        freeSlots: number;
        /** Paid by UPI QR with proof reviewed by an admin (M54). */
        manual?: {
          qrUrl: string | null;
          status: "AWAITING_PROOF" | "SUBMITTED" | "APPROVED" | "REJECTED" | "EXPIRED";
          rejectReason: string | null;
        };
      } | null;
    }
  | { kind: "ROSTER_INVITE"; captainName: string; teamName: string }
  | { kind: "ON_ROSTER"; captainName: string; teamName: string; registrationStatus: string }
  | { kind: "SOLO"; mode: MatchMode; willWaitlist: boolean; playingAs: PlayingAs }
  | {
      kind: "TEAM";
      mode: MatchMode;
      size: number;
      /** Substitutes the tournament allows (0 for scrims), DECISIONS M84. */
      substitutes?: number;
      willWaitlist: boolean;
      playingAs: PlayingAs;
      teams: SavedTeam[];
      createTeamHref: string;
    };

/** A saved team (Teams page) that can fill the registration roster; members exclude the viewer. */
export interface SavedTeam {
  id: string;
  name: string;
  members: {
    id: string;
    name: string;
    gameId: string | null;
    ign: string | null;
    /** Has a complete ID for this game, so they can be entered straight away. */
    ready: boolean;
  }[];
}

const STATUS_TEXT: Record<string, string> = {
  PENDING: "Waiting for teammates to confirm",
  PENDING_PAYMENT: "Waiting for payment",
  CONFIRMED: "Confirmed — you have a slot",
  WAITLISTED: "On the waitlist",
  NO_SHOW: "Marked as no-show",
};

function useRegisterFlow(matchId: string, profileHref: string, checkoutMode: CheckoutMode) {
  const router = useRouter();
  const register = useAction(withRefresh(registerAction, router));
  async function run(input: {
    teamId?: string;
    memberIds?: string[];
    teamName?: string;
    players?: { gameId: string; ign?: string }[];
  }) {
    const r = await register.run({ matchId, ...input });
    // Paid entry: the slot is held; go straight to checkout (or show the UPI QR to pay).
    if (r.ok && r.data.status === "PENDING_PAYMENT") {
      // (The page itself was refreshed by withRefresh: the manual UPI panel shows from there.)
      if (checkoutMode !== "manual") await openCheckout(matchId, checkoutMode, router);
    }
    if (!r.ok && "code" in r && r.code === "PROFILE_INCOMPLETE") {
      const missing = r.fieldErrors?.missing ?? [];
      // A missing game ID is asked for right here; name, date of birth, email and the mobile
      // number (paid entry, DECISIONS M31) live on the profile.
      const onProfile = [...PROFILE_ITEMS, PHONE_ITEM] as readonly string[];
      if (!missing.some((m) => onProfile.includes(m))) router.refresh();
      else router.push(`${profileHref}&missing=${encodeURIComponent(missing.join(", "))}`);
    }
    return r;
  }
  return { run, pending: register.pending, fieldErrors: register.fieldErrors };
}

/**
 * "Register" button that opens the registration pop-up (DECISIONS M14). The pop-up's code loads
 * only when a player opens it, so the match page stays light.
 */
function RegisterLauncher({
  matchId,
  mode,
  size,
  playingAs,
  defaultTeamName,
  savedTeams = [],
  willWaitlist,
  entryFeePaise,
  profileHref,
  checkoutMode,
  whatsappUrl,
  substitutes = 0,
}: {
  matchId: string;
  mode: MatchMode;
  size: number;
  substitutes?: number;
  playingAs: PlayingAs;
  defaultTeamName: string;
  savedTeams?: SavedTeam[];
  willWaitlist: boolean;
  entryFeePaise: number;
  profileHref: string;
  checkoutMode: CheckoutMode;
  whatsappUrl: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [gate, setGate] = useState(false);
  const startRegistration = () => {
    setLoaded(true);
    setOpen(true);
  };
  const { run, pending, fieldErrors } = useRegisterFlow(matchId, profileHref, checkoutMode);
  const team = isTeamMode(mode);
  return (
    <>
      <Button
        className="w-full"
        onClick={() => {
          // WhatsApp community first (M70), until this device has joined.
          if (whatsappUrl && !joinedWhatsapp()) setGate(true);
          else startRegistration();
        }}
      >
        {willWaitlist ? "Join waitlist" : team ? "Register team" : "Register"}
      </Button>
      {team ? (
        <p className="text-muted-foreground text-xs">
          Team of {size}
          {substitutes > 0
            ? ` + up to ${substitutes} substitute${substitutes === 1 ? "" : "s"}`
            : ""}
          : you register as IGL. Use your saved team or enter your players&apos; IDs.
        </p>
      ) : null}
      {gate && whatsappUrl ? (
        <WhatsappGate
          open={gate}
          onOpenChange={setGate}
          whatsappUrl={whatsappUrl}
          onContinue={startRegistration}
        />
      ) : null}
      {loaded ? (
        <RegistrationDialog
          open={open}
          onOpenChange={setOpen}
          mode={mode}
          size={size}
          substitutes={substitutes}
          playingAs={playingAs}
          defaultTeamName={defaultTeamName}
          savedTeams={savedTeams}
          willWaitlist={willWaitlist}
          entryFeePaise={entryFeePaise}
          pending={pending}
          fieldErrors={fieldErrors}
          onSubmit={async (input) => {
            const r = await run(input);
            if (r.ok) setOpen(false);
          }}
        />
      ) : null}
    </>
  );
}
export function RegistrationPanel({
  matchId,
  state,
  profileHref,
  checkoutMode = "stub",
  entryFeePaise = 0,
  whatsappUrl = null,
}: {
  matchId: string;
  state: RegistrationPanelState;
  profileHref: string;
  checkoutMode?: CheckoutMode;
  entryFeePaise?: number;
  /** WhatsApp community link: players are asked to join before registering (M70). */
  whatsappUrl?: string | null;
}) {
  const router = useRouter();
  const cancel = useAction(withRefresh(cancelRegistrationAction, router));
  const respond = useAction(withRefresh(respondToRosterAction, router));

  switch (state.kind) {
    case "ANON":
      return (
        <Button asChild className="w-full">
          <Link href={state.loginHref}>Log in to register</Link>
        </Button>
      );
    case "INCOMPLETE":
      return (
        <div className="space-y-2">
          <p className="text-muted-foreground text-sm">
            Before registering, add your {state.missing.join(", ")}.
          </p>
          <Button asChild className="w-full">
            <Link
              href={`${state.profileHref}&missing=${encodeURIComponent(state.missing.join(", "))}`}
            >
              Complete profile
            </Link>
          </Button>
        </div>
      );
    case "UNAVAILABLE":
      return <p className="text-muted-foreground text-sm">{state.message}</p>;
    case "SOLO":
      return (
        <div className="space-y-3">
          <RegisterLauncher
            matchId={matchId}
            mode={state.mode}
            size={1}
            playingAs={state.playingAs}
            defaultTeamName=""
            willWaitlist={state.willWaitlist}
            entryFeePaise={entryFeePaise}
            profileHref={profileHref}
            checkoutMode={checkoutMode}
            whatsappUrl={whatsappUrl}
          />
        </div>
      );
    case "TEAM":
      return (
        <div className="space-y-3">
          <RegisterLauncher
            matchId={matchId}
            mode={state.mode}
            size={state.size}
            substitutes={state.substitutes ?? 0}
            playingAs={state.playingAs}
            defaultTeamName={state.teams[0]?.name ?? ""}
            savedTeams={state.teams}
            willWaitlist={state.willWaitlist}
            entryFeePaise={entryFeePaise}
            profileHref={profileHref}
            checkoutMode={checkoutMode}
            whatsappUrl={whatsappUrl}
          />
        </div>
      );
    case "ROSTER_INVITE":
      return (
        <div className="space-y-3">
          <p className="text-sm">
            <strong>{state.captainName}</strong> added you to <strong>{state.teamName}</strong> for
            this match. Confirm your spot so the team counts.
          </p>
          <div className="flex gap-2">
            <Button
              disabled={respond.pending}
              onClick={() => respond.run({ matchId, accept: true })}
            >
              Confirm spot
            </Button>
            <Button
              variant="outline"
              disabled={respond.pending}
              onClick={() => respond.run({ matchId, accept: false })}
            >
              Decline
            </Button>
          </div>
        </div>
      );
    case "ON_ROSTER":
      return (
        <p className="text-sm">
          You play for <strong>{state.teamName}</strong> (captain {state.captainName}). Team status:{" "}
          {STATUS_TEXT[state.registrationStatus] ?? state.registrationStatus}.
        </p>
      );
    case "REGISTERED":
      return (
        <div className="space-y-3">
          <p className="font-medium" role="status">
            {STATUS_TEXT[state.status]}
            {state.status === "WAITLISTED" && state.waitlistRank ? ` (#${state.waitlistRank})` : ""}
          </p>
          {state.status === "PENDING_PAYMENT" && state.payment?.manual ? (
            <>
              <ManualPaymentPanel
                matchId={matchId}
                amountPaise={state.payment.amountPaise}
                expiresAt={state.payment.expiresAt}
                qrUrl={state.payment.manual.qrUrl}
                status={state.payment.manual.status}
                rejectReason={state.payment.manual.rejectReason}
              />
              {state.payment.freeSlots > 0 ? (
                <UseFreeSlotButton matchId={matchId} available={state.payment.freeSlots} />
              ) : null}
            </>
          ) : state.status === "PENDING_PAYMENT" && state.payment ? (
            <>
              <PayButton
                matchId={matchId}
                amountPaise={state.payment.amountPaise}
                expiresAt={state.payment.expiresAt}
                mode={checkoutMode}
              />
              {state.payment.freeSlots > 0 ? (
                <UseFreeSlotButton matchId={matchId} available={state.payment.freeSlots} />
              ) : null}
            </>
          ) : null}
          {state.teamName ? (
            <div className="text-sm">
              <p className="text-muted-foreground">{state.teamName} roster:</p>
              <ul className="mt-1 space-y-1">
                {state.roster.map((r) => (
                  <li key={r.name}>
                    {r.name}
                    {r.igl ? (
                      <span className="text-gold ml-1 text-xs font-semibold">IGL</span>
                    ) : null}
                    {r.sub ? <SubBadge /> : null} — {r.status.toLowerCase()}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {state.substitutes ? (
            <SubstitutesEditor matchId={matchId} {...state.substitutes} />
          ) : null}
          {state.canCancel ? (
            <Button
              variant="outline"
              className="w-full"
              disabled={cancel.pending}
              onClick={() => {
                if (
                  confirm(
                    entryFeePaise > 0
                      ? "Cancel your registration? Your slot goes to the next player on the waitlist. The entry fee is NOT refunded when you cancel."
                      : "Cancel your registration? Your slot goes to the next player on the waitlist.",
                  )
                )
                  void cancel.run({ matchId });
              }}
            >
              Cancel registration
            </Button>
          ) : null}
        </div>
      );
  }
}
