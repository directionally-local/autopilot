import type { CompactionTarget } from "./context-budget.js";
import { softCompactionThreshold } from "./context-budget.js";
import { shouldCompact } from "./artifact-compaction.js";
import { compactMidTurn, type AutoCompactionDeps } from "./auto-compaction.js";
import type { ChatMessage } from "./messages.js";

/**
 * Compaction between tool iterations for hosts without the TUI's React
 * state: print mode (`autopilot -p`) and the session server. The TUI
 * compacts once the estimate crosses the soft threshold; without it these
 * hosts only compact in the loop's preflight, which is sized to the model's
 * window — so a long session resends 200K+ token prompts on every turn
 * instead of staying near the same cap the TUI uses.
 */

export interface HostCompactionInput {
  model: string;
  /** Session persistence the compactor reads and writes state and artifacts through. */
  target: CompactionTarget;
  /** Absolute cap on the threshold (config: autoCompactCapTokens). */
  absoluteCapTokens?: number;
  /** Everything `compactMidTurn` needs beyond the session target. */
  deps: Omit<AutoCompactionDeps, "getState" | "setState" | "store">;
}

/** The estimated-token level the TUI and these hosts compact at. */
export function hostCompactionThreshold(model: string, absoluteCapTokens?: number): number {
  return softCompactionThreshold(model, { absoluteCapTokens });
}

/**
 * Returns the `onIterationEnd` hook: compact between iterations once the
 * estimate crosses the soft threshold. A run below the threshold, or one
 * already aborted, is returned untouched. The host's `save` persists the
 * session; state and artifacts are mirrored onto the target first.
 */
export function hostIterationCompaction(
  input: HostCompactionInput,
): (messages: ChatMessage[], signal: AbortSignal) => Promise<ChatMessage[]> {
  const threshold = hostCompactionThreshold(input.model, input.absoluteCapTokens);
  // One store for the life of the host: the compactor archives into it and
  // the target serialises it onto the session file (onChange).
  const store = input.target.getStore();
  const deps: AutoCompactionDeps = {
    ...input.deps,
    getState: () => input.target.getState(),
    setState: (state) => {
      input.target.setState(state);
      input.target.onChange?.();
    },
    store,
  };
  return async (messages, signal) => {
    if (signal.aborted) return messages;
    if (!shouldCompact({ messages, tokenThreshold: threshold })) return messages;
    const compacted = await compactMidTurn(messages, deps, signal);
    input.target.onChange?.();
    return compacted;
  };
}
