import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ChatMessage } from "./messages.js";
import { stateDir } from "../util/app-dirs.js";
import { getModelOrInfer } from "../models/registry.js";
import { capOutputTokens, servedContextLength } from "../models/local-context.js";
import { compactMessagesViaArtifacts, estimatePromptTokens } from "./artifact-compaction.js";
import {
  ArtifactStore,
  deserializeArtifactStore,
  emptySessionState,
  serializeArtifactStore,
  type SerializedArtifact,
  type SessionState,
} from "./session-state.js";

/** Default completion budget when the caller doesn't pin one. The API counts
 *  `input + max_completion_tokens` against the context window. */
export const DEFAULT_MAX_COMPLETION_TOKENS = 16_384;

/** Headroom for estimator drift: prompt tokens are estimated from characters,
 *  which under-counts code- and JSON-heavy content. */
export const BUDGET_SAFETY_MARGIN_TOKENS = 8_192;

/** Legacy absolute cap. Kept for callers that still import it; budget-relative
 *  thresholds no longer apply it unless a host opts in via `absoluteCapTokens`. */
export const PROACTIVE_COMPACTION_CAP_TOKENS = 80_000;

/** Default absolute cap applied to the compaction thresholds when the user
 *  hasn't set `autoCompactCapTokens`. Long sessions otherwise grow to fill
 *  large context windows, which drives up time-to-first-token on every
 *  request and the cost of a cold prompt cache. Set the config value to 0
 *  to opt out and let thresholds scale with the model's context window. */
export const DEFAULT_AUTO_COMPACT_CAP_TOKENS = 150_000;

/** Soft threshold: elide stale tool output at this share of the input budget. */
export const SOFT_COMPACTION_SHARE = 0.6;

/** Hard threshold: summarize only when the history is still above this share. */
export const HARD_COMPACTION_SHARE = 0.85;

/** Handoff ping: deliver the in-conversation notice at this share of the input
 *  budget. Below the soft compaction share (0.6), so the handoff starts before
 *  compaction would. */
export const HANDOFF_PING_SHARE = 0.5;

/** Handoff warning: finish the iteration and transition at this share. Below
 *  the hard compaction share (0.85), so the handoff fires before compaction
 *  would. */
export const HANDOFF_WARNING_SHARE = 0.8;

/** What the context-fill trigger asks for at a given fill. */
export type HandoffTrigger = "none" | "ping" | "warning";

/** Tunable shares; the defaults are the spec's starting points. */
export interface HandoffShares {
  ping?: number;
  warning?: number;
}

/** The session's fill fraction of its effective input budget. */
export function contextFillFraction(estimatedTokens: number, budgetTokens: number): number {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) return 0;
  return Math.max(0, estimatedTokens) / budgetTokens;
}

/**
 * The handoff decision over a fill fraction: below 50% nothing, 50–80% a
 * non-interrupting ping, 80% and above the warning that ends the session at
 * the natural break. Fractions of the budget, never absolute token counts.
 */
export function handoffTrigger(fill: number, shares: HandoffShares = {}): HandoffTrigger {
  const ping = shares.ping ?? HANDOFF_PING_SHARE;
  const warning = shares.warning ?? HANDOFF_WARNING_SHARE;
  if (!Number.isFinite(fill) || fill < ping) return "none";
  if (fill < warning) return "ping";
  return "warning";
}

/** Recent turns to keep raw, tried in order until the history fits. */
const KEEP_TURNS_LADDER = [4, 2, 1] as const;

/** Largest prompt the model accepts: context window minus the completion
 *  budget and a safety margin. Shared by request preflight and compaction.
 *  When a local server reported the context it serves the model with
 *  (models/local-context.ts), that context counts, the completion budget is
 *  capped the way the client caps `max_tokens`, and the margin shrinks with
 *  the window (8k of a 32k window would be a quarter of it). */
export function effectiveInputBudget(model: string, maxCompletionTokens?: number): number {
  const requested = maxCompletionTokens ?? DEFAULT_MAX_COMPLETION_TOKENS;
  const served = servedContextLength(model);
  if (served) {
    const completion = capOutputTokens(requested, served, model);
    const margin = Math.min(BUDGET_SAFETY_MARGIN_TOKENS, Math.floor(served / 16));
    return Math.max(1, served - completion - margin);
  }
  const contextWindow = getModelOrInfer(model).contextWindow;
  return Math.max(1, contextWindow - requested - BUDGET_SAFETY_MARGIN_TOKENS);
}

export interface CompactionThresholdOpts {
  maxCompletionTokens?: number;
  /** Optional absolute token cap (cost control). Off by default. */
  absoluteCapTokens?: number;
}

/** Estimated-token level at which hosts elide stale tool output. */
export function softCompactionThreshold(model: string, opts: CompactionThresholdOpts = {}): number {
  const budget = effectiveInputBudget(model, opts.maxCompletionTokens);
  const soft = Math.floor(budget * SOFT_COMPACTION_SHARE);
  return opts.absoluteCapTokens ? Math.min(soft, opts.absoluteCapTokens) : soft;
}

/** Estimated-token level above which hosts summarize instead of only eliding. */
export function hardCompactionThreshold(model: string, opts: CompactionThresholdOpts = {}): number {
  const budget = effectiveInputBudget(model, opts.maxCompletionTokens);
  const hard = Math.floor(budget * HARD_COMPACTION_SHARE);
  return opts.absoluteCapTokens ? Math.min(hard, opts.absoluteCapTokens) : hard;
}

/** Estimated-token level at which the in-conversation handoff ping is delivered. */
export function handoffPingThreshold(model: string, maxCompletionTokens?: number): number {
  return Math.floor(effectiveInputBudget(model, maxCompletionTokens) * HANDOFF_PING_SHARE);
}

/** Estimated-token level at which the handoff warning fires and the session transitions. */
export function handoffWarningThreshold(model: string, maxCompletionTokens?: number): number {
  return Math.floor(effectiveInputBudget(model, maxCompletionTokens) * HANDOFF_WARNING_SHARE);
}

/** @deprecated Use {@link softCompactionThreshold}. Budget-relative since #947. */
export function proactiveCompactionThreshold(model: string, maxCompletionTokens?: number): number {
  return softCompactionThreshold(model, { maxCompletionTokens });
}

/** The prompt cannot fit even after compacting everything but the active turn
 *  (or, for a local server's reported context, before the request is sent). */
export class ContextBudgetError extends Error {
  constructor(
    readonly estimatedTokens: number,
    readonly budgetTokens: number,
    readonly contextWindow: number,
    /** Replaces the default message (local servers: see models/local-context.ts). */
    message?: string,
  ) {
    super(
      message ??
      `autopilot: context window exceeded (~${estimatedTokens.toLocaleString()} tokens needed, ` +
        `${budgetTokens.toLocaleString()} available of ${contextWindow.toLocaleString()}). ` +
        `Older turns were already compacted; the current turn alone is too large. ` +
        `Pick a model with a larger context window, or make this turn smaller (e.g. fewer or smaller attachments, or read a smaller part of the file).`,
    );
    this.name = "ContextBudgetError";
  }
}

/** Where compaction reads and writes durable state. Hosts persist it with
 *  their session so archived turns stay recoverable. */
export interface CompactionTarget {
  getState(): SessionState;
  setState(state: SessionState): void;
  getStore(): ArtifactStore;
  /** Called after state/store changed so the host can mirror it for saving. */
  onChange?(): void;
}

export interface CompactionOutcome {
  messages: ChatMessage[];
  tokensBefore: number;
  tokensAfter: number;
  turnsRemoved: number;
  artifactsArchived: number;
}

/**
 * Compact older complete turns into session state + archived artifacts until
 * `messages` fits `budgetTokens`. Keeps system messages, the active (last)
 * turn, and valid assistant/tool pairing (whole turns are moved or kept).
 * Tries progressively smaller working sets; bounded, never loops. Returns null
 * when no turn could be removed.
 */
export function compactToFit(messages: ChatMessage[], budgetTokens: number, target: CompactionTarget): CompactionOutcome | null {
  const tokensBefore = estimatePromptTokens(messages);
  for (const keepLastTurns of KEEP_TURNS_LADDER) {
    // Dry run against a scratch store so a too-weak attempt leaves no trace.
    const scratch = new ArtifactStore();
    const attempt = compactMessagesViaArtifacts({ messages, state: target.getState(), store: scratch, keepLastTurns });
    if (attempt.metrics.rawTurnsRemoved === 0) continue;
    const isLast = keepLastTurns === KEEP_TURNS_LADDER[KEEP_TURNS_LADDER.length - 1];
    if (attempt.metrics.estimatedTokensAfter > budgetTokens && !isLast) continue;

    const store = target.getStore();
    for (const artifact of scratch.list()) store.add(artifact);
    target.setState(attempt.newState);
    target.onChange?.();
    return {
      messages: attempt.newMessages,
      tokensBefore,
      tokensAfter: attempt.metrics.estimatedTokensAfter,
      turnsRemoved: attempt.metrics.rawTurnsRemoved,
      artifactsArchived: attempt.metrics.archivedArtifacts,
    };
  }
  return null;
}

/** Compaction target backed by a persisted session file: state and archived
 *  artifacts are written onto the object, so any later save persists them. */
export function sessionFileCompactionTarget(file: {
  sessionState?: SessionState;
  artifactStore?: SerializedArtifact[];
}): CompactionTarget {
  let store: ArtifactStore | null = null;
  return {
    getState: () => file.sessionState ?? emptySessionState(),
    setState: (state) => {
      file.sessionState = state;
    },
    getStore: () => (store ??= file.artifactStore ? deserializeArtifactStore(file.artifactStore) : new ArtifactStore()),
    onChange: () => {
      if (store) file.artifactStore = serializeArtifactStore(store);
    },
  };
}

/** Largest single tool result kept in history, in estimated tokens. One huge
 *  read (a generated page, a minified bundle, a dumped document) can otherwise
 *  take the whole window by itself. Compaction cannot rescue that case: it
 *  archives older turns and keeps the active one, and the active turn is
 *  exactly what is too large. The provider then rejects the request, which the
 *  user sees as "input exceeds the context window of this model". */
export const MAX_TOOL_RESULT_TOKENS = 24_000;

/** How many spilled results one session keeps on disk before the oldest go. */
const TOOL_RESULT_SPILL_KEEP = 20;

function safeSegment(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "result";
}

/** Keep a bounded number of spills per session: newer results matter more. */
function pruneSpills(dir: string): void {
  try {
    const entries = readdirSync(dir)
      .map((name) => {
        const path = join(dir, name);
        try {
          return { path, mtime: statSync(path).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((e): e is { path: string; mtime: number } => e !== null)
      .sort((a, b) => b.mtime - a.mtime);
    for (const entry of entries.slice(TOOL_RESULT_SPILL_KEEP)) {
      try {
        unlinkSync(entry.path);
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* pruning is best-effort */
  }
}

/**
 * Write one oversize tool result to disk so the model can still read the part
 * that did not fit in history, and return the absolute path to name in the
 * clamped result. Returns null when it cannot be written (the clamp then only
 * says the rest was dropped); never throws.
 */
export function spillToolResult(sessionId: string, toolCallId: string, content: string): string | null {
  try {
    const dir = join(stateDir(), "tool-results", safeSegment(sessionId));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${Date.now()}-${safeSegment(toolCallId)}-${randomUUID().slice(0, 8)}.txt`);
    writeFileSync(file, content, { mode: 0o600 });
    pruneSpills(dir);
    return file;
  } catch {
    return null;
  }
}

/** Clamp one tool result to {@link MAX_TOOL_RESULT_TOKENS}, keeping its head
 *  and its tail (where errors and summaries live) and saying how to get the
 *  rest. Character-based like the token estimator (≈4 chars per token).
 *  `spill` is offered the full text so it can be saved somewhere the model can
 *  still read it; without a spill, the result is only truncated. */
export function clampToolResult(content: string, spill?: (text: string) => string | null): string {
  const maxChars = MAX_TOOL_RESULT_TOKENS * 4;
  if (content.length <= maxChars) return content;
  const headChars = Math.floor(maxChars * 0.75);
  const tailChars = maxChars - headChars;
  const saved = spill?.(content) ?? null;
  const where = saved
    ? `The full result is saved at ${saved}; read it with the read tool (offset/limit) or grep/sed.`
    : "Read a narrower range (offset/limit, head, or one section) to see the rest.";
  return (
    content.slice(0, headChars) +
    `\n\n… [autopilot: tool result truncated: kept the first ${headChars} and last ${tailChars} of ${content.length} characters. ${where}] …\n\n` +
    content.slice(-tailChars)
  );
}
