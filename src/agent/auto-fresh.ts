import type { Checkpoint } from "../sessions.js";
import { serializeArtifactStore, type ArtifactStore, type SessionState } from "./session-state.js";
import type { ChatMessage } from "./messages.js";

/** The pre-fresh checkpoint for a history, or null when it's empty. */
export function preFreshCheckpoint(deps: {
  messages: ChatMessage[];
  compiledContext: boolean;
  sessionState: SessionState;
  artifactStore: ArtifactStore;
  now?: () => number;
}): Checkpoint | null {
  const turnIndex = deps.messages.length;
  if (turnIndex === 0) return null;
  const now = deps.now?.() ?? Date.now();
  return {
    id: `cp_prefresh_${now}`,
    label: "pre-fresh auto-save",
    turnIndex,
    timestamp: new Date(now).toISOString(),
    sessionState: deps.compiledContext ? deps.sessionState : undefined,
    artifactStore: serializeArtifactStore(deps.artifactStore),
  };
}
