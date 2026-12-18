/**
 * Per-turn session nudges, extracted from App.processMessage: the occasional
 * /init tip, and — for auto/edit sessions — the context-fill handoff trigger
 * plus the long-session /fresh suggestion.
 *
 * The fill trigger is the session's fill fraction of `effectiveInputBudget`
 * (src/agent/context-budget.ts): below 50% nothing, 50–80% a non-interrupting
 * ping, 80% and above the warning that ends the session at the natural break.
 * The turn-count trigger (`freshAfterTurns`) only ever suggests a manual
 * /fresh for long sessions whose context has not filled; the fill handoff is
 * the sole automatic transition. A pure decision; App delivers the notices and
 * runs the handoff at the natural break.
 */

import type { Mode } from "../mode.js";
import { handoffTrigger, type HandoffShares, type HandoffTrigger } from "../agent/context-budget.js";
import { handoffPingNotice, handoffWarningNotice } from "../agent/handoff.js";

export { handoffPingNotice, handoffWarningNotice };

export const INIT_TIP_EVERY_TURNS = 15;
export const INIT_TIP = "Tip: Rerunning /init occasionally helps Autopilot stay accurate as your project evolves.";

export interface TurnNudgeInput {
  /** This turn's number in the session (1-based). */
  turn: number;
  /** The project has an AGENTS.md (or a legacy context file). */
  hasContextFile: boolean;
  /** The stale-context notice was already shown (it says the same thing, louder). */
  contextStale: boolean;
  mode: Mode;
  /** 0 disables the long-session /fresh suggestion. */
  freshAfterTurns: number;
  /** The long-session suggestion was already made this session. */
  freshSuggested: boolean;
  /** Unset means enabled; only an explicit false suppresses handoff notices. */
  autoFreshEnabled?: boolean;
  /** Estimated prompt tokens for the turn about to start. */
  estimatedTokens?: number;
  /** Effective input budget for the active model, in tokens. */
  budgetTokens?: number;
  /** The 50% ping was already delivered this session. */
  pingDelivered: boolean;
  /** The 80% warning was already delivered this session. */
  warningDelivered: boolean;
  /** Tunable threshold shares (defaults: 0.5 / 0.8). */
  shares?: HandoffShares;
}

export interface TurnNudges {
  initTip: boolean;
  /** The context-fill notice to deliver in-conversation: "ping" at 50%, "warning" at 80%. */
  fresh: "ping" | "warning" | null;
  /** The long-session turn-count nudge: prompt a manual /fresh. Never an automatic transition. */
  suggestFresh: boolean;
}

/** The fill fraction the nudge decision used (0 when no budget is known). */
export function turnFill(input: Pick<TurnNudgeInput, "estimatedTokens" | "budgetTokens">): number {
  const budget = input.budgetTokens ?? 0;
  if (budget <= 0 || input.estimatedTokens === undefined) return 0;
  return Math.max(0, input.estimatedTokens) / budget;
}

export function turnNudges(input: TurnNudgeInput): TurnNudges {
  const initTip = input.turn % INIT_TIP_EVERY_TURNS === 0 && input.hasContextFile && !input.contextStale;
  // The handoff is the auto/edit path; plan mode has its own plan handoff.
  if (input.autoFreshEnabled === false || (input.mode !== "auto" && input.mode !== "edit")) {
    return { initTip, fresh: null, suggestFresh: false };
  }
  const trigger: HandoffTrigger = handoffTrigger(turnFill(input), input.shares);
  // The warning supersedes a ping that was not delivered yet.
  const fresh =
    trigger === "warning" ? (input.warningDelivered ? null : "warning")
    : trigger === "ping" ? (input.pingDelivered ? null : "ping")
    : null;
  // The suggestion is a nudge, not a transition: once either fill notice has
  // been delivered (this turn or earlier), it is suppressed for the session.
  const suggestFresh =
    fresh === null &&
    !input.pingDelivered &&
    !input.warningDelivered &&
    input.freshAfterTurns > 0 &&
    input.turn >= input.freshAfterTurns &&
    !input.freshSuggested;
  return { initTip, fresh, suggestFresh };
}

export function freshSuggestion(turns: number): string {
  return `Session has run for ${turns} turns. The model may slow down with accumulated context. Run /fresh to continue with a summarized state, or /compact to compress history.`;
}
