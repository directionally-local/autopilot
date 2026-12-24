import React, { useCallback, useRef, useState } from "react";
import { setTerminalTitle } from "./terminal-title.js";
import {
  listSessions,
  loadSession,
  loadSessionFromCheckpoint,
  makeSessionId,
  saveSession,
  type Checkpoint,
  type SessionSummary,
} from "../sessions.js";
import {
  ArtifactStore,
  deserializeArtifactStore,
  emptySessionState,
  serializeArtifactStore,
  type SessionState,
} from "../agent/session-state.js";
import type { ChatMessage, Usage } from "../agent/messages.js";
import type { ResponseMeta } from "../agent/client.js";
import { hasLlmAuth, llmAuthFromConfig } from "../agent/llm-auth.js";
import type { MemoryManager } from "../memory/manager.js";
import { injectRecalledMemoryOnce } from "../memory/recall-inject.js";
import { getCostReport } from "../usage-tracker.js";
import type { DailyUsage } from "../usage-tracker.js";
import type { ChatEvent } from "./view-types.js";
import { setLogSessionId } from "../util/log-sink.js";
import { createNoopRecorder, createRecorder, emitSessionStart, type TraceRecorder } from "../trace/index.js";
import type { ToolDef } from "../agent/messages.js";
import type { SessionEndReason, TraceSessionMode } from "../trace/types.js";
import type { Mode } from "../mode.js";
import { DEFAULT_AUTO_FRESH_SUGGESTION_TURNS } from "./app-helpers.js";
import { generateContinuationSummary } from "../agent/continuation-summary.js";
import { resolveActiveProvider } from "../providers/resolve.js";
import { buildResumeReplay } from "./resume-replay.js";
import { buildWhereYouLeftOff, formatWhereYouLeftOff, type WhereYouLeftOff } from "./resume-summary.js";
import { hasExplicitSessionModel, plumbingModelOf, sessionPickedModel, setSessionModelFallback, tuiMemoryEnabled, type AutopilotConfig } from "../config.js";

/**
 * Pull the first chunk of user text out of a message list — used to
 * derive a stable session id on the first turn. Returns `"session"` if
 * no user message has any text content, mirroring the pre-extraction
 * fallback in `app.tsx`.
 */
/** The text a new session id is made from: the prompt that opens the
 *  session when the host has it before the history does (UserPromptSubmit
 *  fires before the message is added), else the first user message. */
export function sessionNameText(messages: ChatMessage[], firstPrompt?: string): string {
  return firstPrompt?.trim() || extractFirstUserText(messages);
}

export function extractFirstUserText(messages: ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user");
  if (!firstUser) return "session";
  if (typeof firstUser.content === "string") {
    return firstUser.content || "session";
  }
  if (Array.isArray(firstUser.content)) {
    const textPart = firstUser.content.find((p) => p.type === "text");
    if (textPart?.text) return textPart.text;
  }
  return "session";
}

/**
 * Build a brief, zero-latency summary from session state for display on
 * `/resume`. Returns `null` when there's nothing useful to show.
 */
/** The transcript a resumed conversation opens with (see ui/resume-replay.ts). */
export function resumeReplayEvents(
  file: { messages: ChatMessage[]; title?: string; updatedAt: string },
  mkKey: () => string,
  from?: "checkpoint",
  o: { now?: number; timeZone?: string } = {},
): ChatEvent[] {
  const replay = buildResumeReplay(file, o);
  const events: ChatEvent[] = [];
  if (replay.totalRequests > replay.exchanges.length) {
    events.push({ kind: "info", key: mkKey(), text: `Last ${replay.exchanges.length} of ${replay.totalRequests} requests in this conversation:` });
  }
  replay.exchanges.forEach((e, i) => {
    events.push({ kind: "user", key: mkKey(), text: e.user });
    if (e.answer) events.push({ kind: "assistant", key: mkKey(), id: -(i + 1), text: e.answer, reasoning: "", streaming: false });
  });
  events.push({ kind: "info", key: mkKey(), text: from === "checkpoint" ? `${replay.line} (from a checkpoint)` : replay.line });
  return events;
}

/**
 * The config to run a reopened session with. A session's model is restored
 * only on the provider it ran on; elsewhere it keeps the current model and
 * explains why. The global default on disk is never changed.
 */
export function resumeSessionModel(
  cfg: AutopilotConfig,
  file: { model?: string; provider?: string },
  defaultModel: string,
): { cfg: AutopilotConfig; notice?: string } {
  if (!file.model || file.model === cfg.model) return { cfg };
  // Sessions saved before provider tracking have no provider to compare.
  // Keep the current model silently instead of guessing from the model id.
  if (!file.provider) return { cfg };
  const active = resolveActiveProvider(cfg).id;
  if (file.provider !== active) {
    return {
      cfg,
      notice: `This conversation ran on ${file.provider}, but this session is using ${active}; keeping ${cfg.model} for now. Switch providers with /provider to use ${file.model}.`,
    };
  }
  return { cfg: sessionPickedModel(cfg, file.model, defaultModel) };
}

export function buildLocalResumeSummary(state: SessionState): string | null {
  const parts: string[] = [];
  if (state.task) parts.push(`Task: ${state.task}`);
  if (state.files_modified.length > 0) {
    parts.push(`Modified: ${state.files_modified.join(", ")}`);
  }
  if (state.next_actions.length > 0) {
    parts.push(`Next: ${state.next_actions.slice(0, 3).join("; ")}`);
  }
  return parts.length > 0 ? parts.join(" | ") : null;
}

export interface SessionManagerDeps {
  /** Config needed at save/resume time. Null while booting. */
  cfg: AutopilotConfig | null;
  /** Current agent mode. */
  mode: Mode;
  // Refs the hook needs to read/write at save and resume time. These
  // belong to the wider app (the agent loop mutates them too), so they're
  // injected rather than owned.
  messagesRef: React.MutableRefObject<ChatMessage[]>;
  sessionStateRef: React.MutableRefObject<SessionState>;
  artifactStoreRef: React.MutableRefObject<ArtifactStore>;
  compiledContextRef: React.MutableRefObject<boolean>;
  responseMetaRef: React.MutableRefObject<ResponseMeta | null>;
  memoryManagerRef: React.MutableRefObject<MemoryManager | null>;
  // State setters the resume flow needs to reach into.
  setEvents: React.Dispatch<React.SetStateAction<ChatEvent[]>>;
  setHistory: (h: string[]) => void;
  setUsage: (u: Usage | null) => void;
  setSessionUsage: (s: DailyUsage | null) => void;
  setCfg: React.Dispatch<React.SetStateAction<AutopilotConfig | null>>;
  /** The saved global model; switching sessions must not overwrite it. */
  defaultModelRef: React.MutableRefObject<string>;
  /** Clear App's delivery state when replacing the conversation. */
  resetHandoffNotices: () => void;
  /** Stable key generator for event-list items. */
  mkKey: () => string;
}

export interface SessionManager {
  // Identity refs (kept here, but returned so other code can keep
  // calling `sessionIdRef.current` unchanged).
  sessionIdRef: React.MutableRefObject<string | null>;
  sessionTitleRef: React.MutableRefObject<string | null>;
  /** The session this one continues from after a context handoff (persisted as `continuedFrom`). */
  continuedFromRef: React.MutableRefObject<string | null>;

  // Picker state (powers the resume + checkpoint modals).
  resumeSessions: SessionSummary[] | null;
  setResumeSessions: (s: SessionSummary[] | null) => void;
  checkpointSession: SessionSummary | null;
  setCheckpointSession: (s: SessionSummary | null) => void;
  checkpointList: Checkpoint[];
  setCheckpointList: (c: Checkpoint[]) => void;
  hasPickerOpen: boolean;

  // Operations.
  /** The session id, created on first use. `firstPrompt` names a new
   *  session after a prompt not yet in the history (UserPromptSubmit fires
   *  before the message is added). */
  ensureSessionId: (firstPrompt?: string) => string;
  saveSessionSafe: () => Promise<void>;
  /**
   * Save now in the background, coalescing calls that arrive while a save is
   * running into one more save. Called mid-turn (after each model reply and
   * tool result) so a crash or closed terminal loses at most the step in
   * flight, and the call that was running is recorded as interrupted.
   */
  saveSessionSoon: () => void;
  /** A reopened conversation stopped mid-task: offer to continue it (null when not offered). */
  resumeOffer: WhereYouLeftOff | null;
  setResumeOffer: (s: WhereYouLeftOff | null) => void;
  openResumePicker: () => Promise<void>;
  doResumeSession: (filePath: string, checkpointId?: string) => Promise<void>;
  handleResumePick: (picked: SessionSummary | null) => Promise<void>;
  handleCheckpointPick: (checkpointId: string | null) => Promise<void>;
  /** Clears the identity refs. Used by /clear. */
  resetSession: () => void;

  // Session trace (src/trace). A no-op recorder unless tracing is enabled.
  traceRef: React.MutableRefObject<TraceRecorder>;
  /** Recorder for the current session id; creates it on first use. */
  ensureTrace: () => TraceRecorder;
  /** Emit `session_start` once per recorder, with what the model will see. Returns the recorder. */
  ensureTraceStarted: (info: TraceStartInfo) => Promise<TraceRecorder>;
  /** Emit `session_end` (if a session was started) and drop the recorder. */
  endTrace: (reason: SessionEndReason) => void;
  /** Ended turns of the current session, oldest first. */
  turnHistoryRef: React.MutableRefObject<TurnRecord[]>;
  /** Record that a turn ended (for /good, /bad, next-message, and revert signals). */
  noteTurnEnded: (turnId: string) => void;
}

/** A turn that has ended, for outcome signals that arrive after the fact. */
export interface TurnRecord {
  turnId: string;
  endedAt: number;
}

export interface TraceStartInfo {
  tools: ToolDef[];
  systemPrompt: string;
  model: string;
  mode: TraceSessionMode;
  config: import("../trace/session-start.js").CollectSessionStartOptions["config"];
  toolProfile?: string;
}

export function useSessionManager(deps: SessionManagerDeps): SessionManager {
  const sessionIdRef = useRef<string | null>(null);
  const sessionCreatedAtRef = useRef<string | null>(null);
  const sessionTitleRef = useRef<string | null>(null);
  const continuedFromRef = useRef<string | null>(null);

  const [resumeSessions, setResumeSessions] = useState<SessionSummary[] | null>(null);
  const [checkpointSession, setCheckpointSession] = useState<SessionSummary | null>(null);
  const [checkpointList, setCheckpointList] = useState<Checkpoint[]>([]);
  const [resumeOffer, setResumeOffer] = useState<WhereYouLeftOff | null>(null);
  // Stash deps in a ref so the public callbacks keep stable identities.
  // Same pattern as M4.1's PermissionController and M4.2's PickerController.
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const ensureSessionId = useCallback((firstPrompt?: string) => {
    if (sessionIdRef.current) return sessionIdRef.current;
    const text = sessionNameText(depsRef.current.messagesRef.current, firstPrompt);
    sessionIdRef.current = makeSessionId(text);
    setLogSessionId(sessionIdRef.current);
    return sessionIdRef.current;
  }, []);

  // --- Session trace lifecycle -------------------------------------------
  const traceRef = useRef<TraceRecorder>(createNoopRecorder());
  const traceStartedRef = useRef(false);

  const turnHistoryRef = useRef<TurnRecord[]>([]);
  const noteTurnEnded = useCallback((turnId: string) => {
    turnHistoryRef.current.push({ turnId, endedAt: Date.now() });
    if (turnHistoryRef.current.length > 100) turnHistoryRef.current.shift();
  }, []);

  const endTrace = useCallback((reason: SessionEndReason) => {
    const trace = traceRef.current;
    if (trace.enabled && traceStartedRef.current) trace.emit("session_end", { reason }, null);
    traceStartedRef.current = false;
    traceRef.current = createNoopRecorder();
  }, []);

  /** `outcome{reverted}` for the turns a /clear or checkpoint restore throws away. */
  const traceReverted = useCallback((how: "clear" | "restore_checkpoint", turns: TurnRecord[]) => {
    const trace = traceRef.current;
    if (!trace.enabled) return;
    for (const turn of turns) trace.emit("outcome", { kind: "reverted", turn_id: turn.turnId, how }, turn.turnId);
  }, []);

  const ensureTrace = useCallback((): TraceRecorder => {
    const id = ensureSessionId();
    const cfgTrace = depsRef.current.cfg?.trace;
    const wantEnabled = cfgTrace?.enabled === true;
    const current = traceRef.current;
    if (current.sessionId === id && current.enabled === wantEnabled) return current;
    if (current.enabled && traceStartedRef.current) current.emit("session_end", { reason: "exit" }, null);
    traceStartedRef.current = false;
    traceRef.current = createRecorder({ enabled: wantEnabled, sessionId: id, root: cfgTrace?.root });
    return traceRef.current;
  }, [ensureSessionId]);

  const ensureTraceStarted = useCallback(
    async (info: TraceStartInfo): Promise<TraceRecorder> => {
      const trace = ensureTrace();
      if (!trace.enabled || traceStartedRef.current) return trace;
      traceStartedRef.current = true;
      await emitSessionStart(trace, {
        cwd: process.cwd(),
        model: info.model,
        mode: info.mode,
        config: info.config,
        tools: info.tools,
        systemPrompt: info.systemPrompt,
        toolProfile: info.toolProfile,
      });
      return trace;
    },
    [ensureTrace],
  );

  // Close the trace when the app unmounts (/exit) or the process exits
  // (Ctrl+C, crash). The write is synchronous, so it is safe in the exit
  // handler; `endTrace` is idempotent, so both paths may run.
  React.useEffect(() => {
    const onExit = () => endTrace("exit");
    process.on("exit", onExit);
    return () => {
      process.off("exit", onExit);
      endTrace("exit");
    };
  }, [endTrace]);

  const saveSessionSafe = useCallback(async () => {
    const d = depsRef.current;
    if (!d.cfg) return;
    ensureSessionId();
    const now = new Date().toISOString();
    if (!sessionCreatedAtRef.current) {
      sessionCreatedAtRef.current = now;
    }
    try {
      await saveSession({
        id: sessionIdRef.current!,
        cwd: process.cwd(),
        model: d.cfg.model,
        provider: resolveActiveProvider(d.cfg).id,
        createdAt: sessionCreatedAtRef.current,
        updatedAt: now,
        title: sessionTitleRef.current ?? undefined,
        continuedFrom: continuedFromRef.current ?? undefined,
        messages: d.messagesRef.current,
        sessionState: d.compiledContextRef.current ? d.sessionStateRef.current : undefined,
        artifactStore: serializeArtifactStore(d.artifactStoreRef.current),
      });
    } catch (e) {
      d.setEvents((es) => [
        ...es,
        { kind: "error", key: d.mkKey(), text: `session save failed: ${(e as Error).message}` },
      ]);
    }
  }, [ensureSessionId]);

  const progressSaveRef = useRef({ running: false, again: false });
  const saveSessionSoon = useCallback(() => {
    const s = progressSaveRef.current;
    if (s.running) {
      s.again = true;
      return;
    }
    s.running = true;
    void (async () => {
      try {
        do {
          s.again = false;
          await saveSessionSafe();
        } while (s.again);
      } finally {
        s.running = false;
      }
    })();
  }, [saveSessionSafe]);

  const openResumePicker = useCallback(async () => {
    const sessions = await listSessions(200, process.cwd());
    setResumeSessions(sessions);
  }, []);

  const doResumeSession = useCallback(
    async (filePath: string, checkpointId?: string) => {
      const d = depsRef.current;
      try {
        const loaded = checkpointId ? await loadSessionFromCheckpoint(filePath, checkpointId) : null;
        const file = loaded ? loaded.file : await loadSession(filePath);

        d.resetHandoffNotices();
        d.messagesRef.current = file.messages;
        // Restoring a checkpoint of the current session discards the turns
        // that ended after it: a negative signal for those turns.
        if (loaded && file.id === sessionIdRef.current) {
          const since = Date.parse(loaded.checkpoint.timestamp);
          traceReverted("restore_checkpoint", turnHistoryRef.current.filter((t) => Number.isNaN(since) || t.endedAt > since));
        }
        endTrace(checkpointId ? "restore_checkpoint" : "exit");
        turnHistoryRef.current = [];
        sessionIdRef.current = file.id;
        sessionTitleRef.current = file.title ?? null;
        continuedFromRef.current = file.continuedFrom ?? null;
        if (file.title) setTerminalTitle(file.title);
        setLogSessionId(file.id);
        sessionCreatedAtRef.current = file.createdAt;
        // The model is part of the session: restore the one it was saved
        // with, in memory only. The global default on disk stays untouched.
        let modelNotice: string | undefined;
        if (file.model && d.cfg) {
          const savedDefault = d.defaultModelRef.current || d.cfg.model || file.model;
          const restored = resumeSessionModel(d.cfg, file, savedDefault);
          d.setCfg(restored.cfg);
          modelNotice = restored.notice;
        }
        if (file.sessionState && d.compiledContextRef.current) {
          d.sessionStateRef.current = file.sessionState;
        }
        if (file.artifactStore) {
          d.artifactStoreRef.current = deserializeArtifactStore(file.artifactStore);
        } else {
          d.artifactStoreRef.current = new ArtifactStore();
        }

        const manager = d.memoryManagerRef.current;
        if (manager) {
          try {
            const cwd = process.cwd();
            // Use the session title (derived from the first user message) so
            // recall is task-relevant instead of matching every row via cwd.
            const results = await manager.recall({ text: file.title || cwd, repoPath: cwd, limit: 5 });
            if (results.length > 0) {
              const text = await manager.synthesizeRecalled(results);
              injectRecalledMemoryOnce(d.messagesRef.current, text);
            }
          } catch {
            // Non-fatal
          }
        }

        const nonSystemCount = file.messages.filter((m) => m.role !== "system").length;
        // Show the conversation as it was — the last few requests and the
        // start of each answer — then where it continues. No model call.
        d.setEvents(resumeReplayEvents(file, d.mkKey, checkpointId ? "checkpoint" : undefined));
        if (modelNotice) {
          d.setEvents((es) => [...es, { kind: "info", key: d.mkKey(), text: modelNotice! }]);
        }
        // Stopped mid-task (crash, Ctrl-C, closed terminal, dropped
        // connection): say where, and offer to continue. No model call.
        const leftOff = checkpointId ? null : buildWhereYouLeftOff(file.messages);
        if (leftOff?.stoppedMidTask) {
          d.setEvents((es) => [...es, { kind: "info", key: d.mkKey(), text: formatWhereYouLeftOff(leftOff, { updatedAt: file.updatedAt }) }]);
        }
        setResumeOffer(null);

        // The model's own context restoration is unchanged: the handoff
        // summary is still added to its messages, but no longer shown.
        if (d.cfg && hasLlmAuth(llmAuthFromConfig(d.cfg))) {
          try {
            const summary = await generateContinuationSummary({
              messages: d.messagesRef.current,
              mode: d.mode,
              ...llmAuthFromConfig(d.cfg),
              model: plumbingModelOf(d.cfg),
              memoryManager: d.memoryManagerRef.current,
              memoryEnabled: tuiMemoryEnabled(d.cfg),
            });
            if (summary) {
              d.messagesRef.current.push({
                role: "system",
                content: `[session resume summary]\n${summary}`,
              });
            }
          } catch {
            // Non-fatal — the full conversation is restored either way
          }
        }

        // Offer Continue once the model's context is restored, so the
        // Continue prompt lands after the handoff summary.
        if (leftOff?.stoppedMidTask) setResumeOffer(leftOff);

        // Suggest /fresh for long auto/edit sessions resumed without a checkpoint
        if (!checkpointId) {
          const threshold = d.cfg?.autoFreshSuggestionTurns ?? DEFAULT_AUTO_FRESH_SUGGESTION_TURNS;
          if (
            d.cfg?.autoFreshEnabled !== false &&
            threshold > 0 &&
            nonSystemCount >= threshold &&
            (d.mode === "auto" || d.mode === "edit")
          ) {
            d.setEvents((es) => [
              ...es,
              {
                kind: "info",
                key: d.mkKey(),
                text: `This session has ${nonSystemCount} turns. The model may slow down with accumulated context. Run /fresh to continue with a summarized state, or /compact to compress history.`,
              },
            ]);
          }
        }

        const userMsgs = file.messages
          .filter((m) => m.role === "user" && m.content)
          .map((m) => {
            if (!m.content) return "";
            if (typeof m.content === "string") return m.content;
            const textPart = m.content.find((p) => p.type === "text");
            return textPart?.text ?? "";
          })
          .filter((text) => text.length > 0);
        if (userMsgs.length > 0) d.setHistory(userMsgs);
        d.setUsage(null);
        d.setSessionUsage(null);
        d.responseMetaRef.current = null;
        void getCostReport(file.id).then((report) => d.setSessionUsage(report.session));
      } catch (e) {
        d.setEvents((es) => [
          ...es,
          { kind: "error", key: d.mkKey(), text: `failed to load session: ${(e as Error).message}` },
        ]);
      }
    },
    [],
  );

  const handleResumePick = useCallback(
    async (picked: SessionSummary | null) => {
      setResumeSessions(null);
      if (!picked) return;
      if (picked.checkpointCount > 0) {
        // Load checkpoints and show picker.
        try {
          const file = await loadSession(picked.filePath);
          setCheckpointList(file.checkpoints ?? []);
          setCheckpointSession(picked);
        } catch (e) {
          depsRef.current.setEvents((es) => [
            ...es,
            { kind: "error", key: depsRef.current.mkKey(), text: `failed to load checkpoints: ${(e as Error).message}` },
          ]);
          await doResumeSession(picked.filePath);
        }
        return;
      }
      await doResumeSession(picked.filePath);
    },
    [doResumeSession],
  );

  const handleCheckpointPick = useCallback(
    async (checkpointId: string | null) => {
      const session = checkpointSession;
      setCheckpointSession(null);
      setCheckpointList([]);
      if (!session || !checkpointId) {
        // User cancelled or went back — reopen the session list.
        if (session) {
          setResumeSessions(await listSessions(200, process.cwd()));
        }
        return;
      }
      await doResumeSession(session.filePath, checkpointId === "__start__" ? undefined : checkpointId);
    },
    [checkpointSession, doResumeSession],
  );

  const resetSession = useCallback(() => {
    // A /clear within two turns of a turn is a negative signal for it.
    traceReverted("clear", turnHistoryRef.current.slice(-2));
    turnHistoryRef.current = [];
    endTrace("clear");
    sessionIdRef.current = null;
    setLogSessionId(null);
    sessionCreatedAtRef.current = null;
    sessionTitleRef.current = null;
    continuedFromRef.current = null;
    setTerminalTitle("autopilot");
    const d = depsRef.current;
    d.resetHandoffNotices();
    // A new session starts on the saved global model, not one explicitly
    // selected for the session that just ended. An automatic free-tier
    // fallback stays in place: it protects the saved choice on disk.
    if (hasExplicitSessionModel()) {
      if (d.defaultModelRef.current) {
        d.setCfg((current) => (current ? { ...current, model: d.defaultModelRef.current } : current));
      }
      setSessionModelFallback(null);
    }
    d.sessionStateRef.current = emptySessionState();
    d.artifactStoreRef.current = new ArtifactStore();
  }, [endTrace, traceReverted]);

  return {
    sessionIdRef,
    sessionTitleRef,
    continuedFromRef,
    resumeSessions, setResumeSessions,
    checkpointSession, setCheckpointSession,
    checkpointList, setCheckpointList,
    hasPickerOpen: resumeSessions !== null || checkpointSession !== null,
    ensureSessionId,
    saveSessionSafe,
    saveSessionSoon,
    resumeOffer,
    setResumeOffer,
    openResumePicker,
    doResumeSession,
    handleResumePick,
    handleCheckpointPick,
    resetSession,
    traceRef,
    ensureTrace,
    ensureTraceStarted,
    endTrace,
    turnHistoryRef,
    noteTurnEnded,
  };
}
