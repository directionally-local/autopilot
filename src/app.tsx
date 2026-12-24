import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useApp, render } from "ink";

import type { ResponseMeta } from "./agent/client.js";
import { activeOpenRouterKey, embeddingAuthFromConfig, llmAuthFromConfig, providerPresetOf } from "./agent/llm-auth.js";
import { buildSystemPrompt, buildSessionPrefix } from "./agent/system-prompt.js";
import { summarizeMessagesViaLlm } from "./agent/llm-summarize.js";
import {
  shouldCompact,
  recallArtifacts,
  estimatePromptTokens,
} from "./agent/artifact-compaction.js";
import {
  effectiveInputBudget,
  hardCompactionThreshold,
  softCompactionThreshold,
} from "./agent/context-budget.js";
import {
  emptySessionState,
  ArtifactStore,
  formatRecalledArtifacts,
  type SessionState,
} from "./agent/session-state.js";
import { ToolExecutor, ALL_TOOLS, toolsForSession } from "./tools/executor.js";
import type { ToolSpec } from "./tools/registry.js";
import { McpManager } from "./mcp/manager.js";
import { LspManager } from "./lsp/manager.js";
import { takeHookStartupNotices } from "./hooks/notices.js";
import { onShellEnvHeldBack, shellEnvNotice } from "./util/shell-env.js";
import { HooksManager, formatHookFailureNotice } from "./hooks/manager.js";
import { sanitizeString, appendStoppedToolResults } from "./agent/messages.js";
import type { ChatMessage, Usage } from "./agent/messages.js";
import { AbortScope } from "./util/abort-scope.js";
import { logger } from "./util/logger.js";
import type { ChatEvent } from "./ui/view-types.js";
import { usePermissionController } from "./ui/use-permission-controller.js";
import { queuePlanPreview } from "./ui/queue-plan.js";
import { createQueueBatch, canDrainQueue, type QueuedPrompt } from "./agent/queue-batch.js";
import { useSubagentList } from "./ui/subagent-list.js";
import { triageIncoming } from "./agent/inbox-triage.js";
import { createTriageCoordinator, decideSubmit, describeActivity, pushHistory, type PromptEditTarget } from "./ui/input-coordinator.js";
import { answerAside } from "./agent/aside.js";
import { workerRegistry } from "./tools/worker-registry.js";
import { recordSubagentEvent } from "./tools/subagent-stats.js";
import type { Task, PlanOption } from "./tools/registry.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTerminalTitle } from "./ui/terminal-title.js";
import { syncHerdrFromTui } from "./util/herdr.js";
import { checkForUpdate, updateNotice } from "./util/update-check.js";
import type { UpdateCheckResult } from "./util/update-check.js";
import { DEFAULT_MODEL, DEFAULT_REASONING_EFFORT, loadConfig, sessionPickedModel, saveConfig, setSessionModelFallback, tuiMemoryEnabled, type AutopilotConfig, type ReasoningEffort, plumbingModelOf } from "./config.js";
import { nextMode, startMode, type Mode } from "./mode.js";
import { classifyIntent } from "./intent/classify.js";
import { resolveTurnCodeMode } from "./agent/turn-code-mode.js";
import { assembleTurn, describeSubagentGuidance, resolveTurnPolicy } from "./agent/session-core.js";
import { getMemoryDb } from "./memory/db.js";
import {
  addCheckpoint,
  generateSessionTitle,
} from "./sessions.js";
import { encodeImageFile } from "./util/image.js";
import { recordUsage, getCostReport, usageEvents } from "./usage-tracker.js";
import type { DailyUsage } from "./usage-tracker.js";
import { MemoryManager } from "./memory/manager.js";
import { loadCustomCommands } from "./commands/loader.js";
import { renderCommand } from "./commands/renderer.js";
import type { CustomCommand } from "./commands/types.js";
import { BUILTIN_COMMAND_NAMES } from "./commands/builtins.js";
import type { SaveCustomCommandOptions } from "./commands/save.js";
import { getModelOrInfer, type ModelEntry } from "./models/registry.js";
import { maybeLspNudge } from "./util/lsp-nudge.js";
import { useModalHost } from "./ui/use-modal-host.js";
import type { AppBridge, AppModal } from "./ui/app-bridge.js";
import type { HookConfig, HookEvent } from "./hooks/types.js";
import type { PlanCompleteChoice } from "./ui/view-types.js";
import { useSessionManager } from "./ui/use-session-manager.js";
import { useTurnController } from "./ui/use-turn-controller.js";
import {
  interruptTurn as runInterruptTurn,
  interruptOrExit as runInterruptOrExit,
  type InterruptDeps,
} from "./ui/input-handlers.js";
import { dispatchSlashCommand, type SlashContext, executeFreshStart } from "./ui/slash-commands.js";
import { isExitCommand } from "./ui/exit-command.js";
import { generateContinuationSummary } from "./agent/continuation-summary.js";
import { runInit as runInitImpl } from "./init/run-init.js";
import { switchedMessage } from "./providers/connect.js";
import { PrivateHttpWarningTracker, providerDestinationLabel, resolveActiveProvider } from "./providers/resolve.js";
import { endSessions } from "./hooks/session-lifecycle.js";
import { submitUserPrompt } from "./hooks/prompt-submit.js";
import type { ProviderId } from "./providers/presets.js";
import { runStartupTasks } from "./ui/run-startup-tasks.js";
import { buildTour, resolveTourInput, tourAtSessionStart } from "./ui/project-tour.js";
import { tourAskModel } from "./ui/project-tour-model.js";
import { initLsp as initLspImpl, initMcp as initMcpImpl } from "./ui/manager-init.js";
import { runCompact as runCompactImpl } from "./agent/run-compact.js";
import { compactAfterTurn, compactMidTurn, compactOnIdleReturn, type AutoCompactionDeps } from "./agent/auto-compaction.js";
import { preFreshCheckpoint } from "./agent/auto-fresh.js";
import { inTurnHandoffFrom, planHandoffTurn, runHandoff, type HandoffTurnPlan } from "./agent/handoff.js";
import { classifyTurnFailure, createTurnCallbacks, settleTurnEvents } from "./ui/turn-callbacks.js";
import { continuePrompt, type WhereYouLeftOff } from "./ui/resume-summary.js";
import { buildPromptContent, expandCustomCommand, turnReasoningEffort } from "./ui/prepare-prompt.js";
import { expandSkillCommand, listInvocableSkills, pickerSkills } from "./skills/invoke.js";
import { freshSuggestion, INIT_TIP, turnNudges } from "./ui/turn-nudges.js";
import { classifyNextMessage, makeTurnId } from "./trace/index.js";
import { toOpenAIToolDefs } from "./tools/registry.js";
import { distillSessionPlan } from "./agent/distill.js";
import { resolvePlanForFresh } from "./agent/plan-resolver.js";
import { enableUserShellCommands } from "./agent/user-shell.js";
import {
  formatBangContext,
  isTerminalHandedOff,
  parseBangCommand,
  runBangCommand,
} from "./ui/bang-command.js";
import {
  handleCommandDelete as handleCommandDeleteImpl,
  handleCommandSave as handleCommandSaveImpl,
  handleLspSave as handleLspSaveImpl,
} from "./ui/command-handlers.js";
import {
  AUTO_COMPACT_THRESHOLD,
  capEvents,
  CONTEXT_LIMIT,
  costLookupFromConfig,
  DEFAULT_AUTO_FRESH_SUGGESTION_TURNS,
  makePrefixMessages,
  mkAssistantId,
  mkKey,
  replaceUserPromptEvent,
  initialPromptToSend,
} from "./ui/app-helpers.js";
import { projectDirsToRead } from "./util/app-dirs.js";
import { dlScreenFollowUp, dlScreenFor, inviteTipAfterWin, withWinTracking, won, type DlScreen, type DlScreenOutcome, type WinTracker } from "./providers/dl-growth.js";
import { DL_PROVIDER_ID, dlGptLimitAutoSwitch, lastKnownDlMe, type DlErrorDetail } from "./providers/directionally-local.js";
import { dlProviderLimitAutoSwitch } from "./providers/dl-free-providers.js";
import { noteDayOfUse, starAskAfterWin, winTipAfterWin, type WinTipState } from "./star-ask.js";
import type { FeedbackLine, FeedbackRequest } from "./feedback.js";
import type { AccessRequestLine, AccessRequestOpen } from "./access-request.js";
import type { GithubAccessOutcome, GithubAccessRequest } from "./github-access.js";
import { ApiError as DlApiError } from "./util/errors.js";

/** The TUI's config is exactly the loaded config. */
export type Cfg = AutopilotConfig;

interface PendingPromptEdit {
  key: string;
  full: string;
  display: string;
  messagesBefore: ChatMessage[];
}

function App({
  initialCfg,
  initialUpdateResult,
  initialLspScope,
  initialLspProjectPath,
  bridge,
  initialResumeSessionId,
  initialResumeReason = "crash",
  initialOpenResumePicker,
  initialPrompt,
}: {
  initialCfg: Cfg | null;
  initialUpdateResult?: UpdateCheckResult;
  initialLspScope: "project" | "global";
  initialLspProjectPath: string | null;
  /** The Camouflage view App reports to and takes actions from. */
  bridge: AppBridge;
  /** Reopen this session on start. */
  initialResumeSessionId?: string;
  /** Why it's reopened: after a renderer crash (#862), or the user asked
   *  (`autopilot resume`, `autopilot -c`). */
  initialResumeReason?: ResumeReason;
  /** Open the /resume picker on start (`autopilot resume` without an id). */
  initialOpenResumePicker?: boolean;
  /** Send this as the first message once the session is ready (`--from-claude-code`). */
  initialPrompt?: { full: string; display: string };
}) {
  const { exit } = useApp();
  const [cfg, setCfg] = useState<Cfg | null>(initialCfg);
  /** The saved global model. /model changes it only with --default. */
  const defaultModelRef = useRef(initialCfg?.model ?? "");
  const modelContextLimit = useMemo(
    () => (cfg ? getModelOrInfer(cfg.model).contextWindow : CONTEXT_LIMIT),
    [cfg?.model],
  );
  const [lspScope, setLspScope] = useState<"project" | "global">(initialLspScope);
  const [lspProjectPath, setLspProjectPath] = useState<string | null>(initialLspProjectPath);
  const [events, setRawEvents] = useState<ChatEvent[]>([]);
  const setEvents = useCallback(
    (updater: React.SetStateAction<ChatEvent[]>) => {
      setRawEvents((prev) => {
        const next = typeof updater === "function" ? (updater as (prev: ChatEvent[]) => ChatEvent[])(prev) : updater;
        return capEvents(next);
      });
    },
    [],
  );
  const [usage, setUsage] = useState<Usage | null>(null);
  const [sessionUsage, setSessionUsage] = useState<DailyUsage | null>(null);

  // Refresh sessionUsage when usage-tracker emits an out-of-band update
  // (e.g. after OpenRouter confirms a turn's cost and patches a turn's real cost).
  // A background subagent finished: say so; its findings reach the agent at
  // the next tool boundary or with your next message.
  useEffect(
    () =>
      workerRegistry.onFinished((w) => {
        if (!w.background || (sessionIdRef.current && w.sessionId !== sessionIdRef.current)) return;
        setEvents((e) => [
          ...e,
          {
            kind: "info",
            key: mkKey(),
            text: `Background subagent #${w.index} ${w.status}${w.costUsd ? ` ($${w.costUsd.toFixed(4)})` : ""}: ${w.task.slice(0, 80)}. Its findings go to the agent ${supervisorRef.current.isRunning ? "at the next tool step" : "with your next message"}.`,
          },
        ]);
      }),
    [],
  );

  useEffect(() => {
    const handler = (sid: string) => {
      if (sessionIdRef.current && sid === sessionIdRef.current) {
        void getCostReport(sid).then((report) => setSessionUsage(report.session));
      }
    };
    usageEvents.on("update", handler);
    return () => {
      usageEvents.off("update", handler);
    };
  }, []);
  const turn = useTurnController();
  const {
    busy, busyRef,
    isAbortingRef,
    supervisorRef,
    turnPhase, setTurnPhase,
    currentToolName, setCurrentToolName,
    turnCounterRef,
    tasks, setTasks, tasksRef,
    beginTurn, endTurn, clearTaskTracking,
  } = turn;
  const [planOptions, setPlanOptions] = useState<PlanOption[] | null>(null);
  const planOptionsRef = useRef<PlanOption[] | null>(null);
  const {
    pending: perm,
    askPermission: askForPermission,
    hasPending: hasPendingPermission,
    decide: decidePermission,
    denyPending: denyPendingPermission,
    clearResolveRef: clearPermissionResolveRef,
  } = usePermissionController(
    () => modeRef.current,
    (toolName) => {
      setEvents((e) => [
        ...e,
        {
          kind: "info",
          key: mkKey(),
          text: `plan mode blocked ${toolName}; exit plan mode to execute`,
        },
      ]);
    },
    // A config rule naming an irreversible action exactly allows it without a
    // prompt here too, as in headless runs (permissions/guardrails.ts).
    () => cfg?.permissions,
  );
  const modals = useModalHost();
  const {
    commandWizard, setCommandWizard,
    setCommandPicker,
    setShowCommandList,
    setShowLspWizard,
    setShowModelPicker,
    setProviderSetup,
    setShowModePicker,
    setShowInboxModal,
    setShowHelpMenu,
    setShowMemoryPicker,
    setShowSkillsPicker,
    setShowShellPicker,
    setShowPlanCompletePicker,
    setShowChangelogImagePicker,
  } = modals;
  const [queue, setQueue] = useState<QueuedPrompt[]>([]);
  // Completion must wake the drain effect even when busy was cleared earlier
  // during an intermediate assistant/tool callback.
  const [queueDrainRevision, setQueueDrainRevision] = useState(0);
  /** Running subagents, for the Camouflage activity panel (bridge snapshot). */
  const runningSubagents = useSubagentList();
  /** Latest queue for async triage callbacks (state closures go stale). */
  const queueRef = useRef<QueuedPrompt[]>([]);
  queueRef.current = queue;
  const triageRef = useRef<ReturnType<typeof createTriageCoordinator> | null>(null);
  const [queuePlanDraft, setQueuePlanDraft] = useState<QueuedPrompt[] | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const latestPromptRef = useRef<PromptEditTarget | null>(null);
  // The free tier's limit / queue / upgrade screen, and what it needs: the
  // prompt to retry once Pro or a top-up is bought, and the error line Esc shows.
  const [dlScreen, setDlScreen] = useState<DlScreen | null>(null);
  /** A blocked request to send again once the model switch it waits for is in `cfg` (the GPT-6 limit's DeepSeek choice). */
  const [dlRetryOn, setDlRetryOn] = useState<{ model: string; text: string; display: string } | null>(null);
  const lastTurnPromptRef = useRef<{ text: string; display: string } | null>(null);
  /** Wall-clock end of the last turn — the idle gap before the next turn. */
  const lastTurnEndAtRef = useRef<number | null>(null);
  const dlScreenErrorRef = useRef<string | null>(null);
  // After a win, one tip a session at most: the free tier's invite tip or the
  // GitHub star ask, never both in the same session.
  const winTipRef = useRef<WinTipState>(null);
  const [starAsk, setStarAsk] = useState<string | null>(null);
  // /feedback's inputs, while open (the view runs the flow; see feedback.ts).
  const [feedback, setFeedback] = useState<FeedbackRequest | null>(null);
  // /request's inputs, while open (the view runs the flow; see access-request.ts).
  const [accessRequest, setAccessRequest] = useState<AccessRequestOpen | null>(null);
  // /tour is open (the view runs it; see ui/product-tour.ts).
  const [productTour, setProductTour] = useState(false);
  const openProductTour = useCallback(() => setProductTour(true), []);
  // A push or pull request without GitHub access: the question, and the tool call waiting on it.
  const [githubAccess, setGithubAccess] = useState<GithubAccessRequest | null>(null);
  const githubAccessResolveRef = useRef<((outcome: GithubAccessOutcome) => void) | null>(null);
  const askGithubAccess = useCallback(
    (req: GithubAccessRequest) =>
      new Promise<GithubAccessOutcome>((resolve) => {
        githubAccessResolveRef.current?.("not-now");
        githubAccessResolveRef.current = resolve;
        setGithubAccess(req);
      }),
    [],
  );
  const pendingPromptEditRef = useRef<PendingPromptEdit | null>(null);

  // cfg.modesEnabled only picks the starting mode (auto by default, edit when on); Shift+Tab and /mode work regardless.
  const modesEnabled = cfg?.modesEnabled === true;
  const [mode, setMode] = useState<Mode>(startMode(initialCfg));
  const [codeMode, setCodeMode] = useState<boolean>(false);
  const [intentTier, setIntentTier] = useState<"light" | "medium" | "heavy" | null>(null);
  const [kimiMdStale, setKimiMdStale] = useState(false);
  const [changelogImageRepo, setChangelogImageRepo] = useState<{ owner: string; name: string } | null>(null);

  // A real SIGINT reaching the process interrupts the turn or exits. Ink
  // reads no keys under the bridge (see renderAppWithBridge); the renderer's
  // own keys arrive as bridge actions.
  useEffect(() => {
    const onSigint = () => {
      logger.info("sigint:fired", {
        hasHandler: sigintHandlerRef.current !== null,
      });
      // A `!` command owns the terminal: Ctrl+C is for it, not for us.
      if (isTerminalHandedOff()) return;
      sigintHandlerRef.current?.();
    };
    process.on("SIGINT", onSigint);
    return () => {
      process.off("SIGINT", onSigint);
    };
  }, []);

  // Bumped after every customCommandsRef change so App re-renders and the
  // bridge snapshot picks up the new commands.
  const [, setCustomCommandsVersion] = useState(0);
  // Same for the skills the `/` picker offers (ENG-520).
  const [, setSkillsVersion] = useState(0);

  const cacheStableRef = useRef(initialCfg?.cacheStablePrompts !== false);
  /**
   * The previous turn's fire-and-forget housekeeping (save, compaction,
   * auto-fresh). Compaction replaces messagesRef.current, so the next turn
   * waits for it before it touches the history; otherwise the replacement
   * lands under the running turn and its messages are dropped (T4-02).
   */
  const postTurnRef = useRef<Promise<void>>(Promise.resolve());
  const messagesRef = useRef<ChatMessage[]>(
    makePrefixMessages(
      cacheStableRef.current,
      cfg?.model ?? DEFAULT_MODEL,
      "edit",
      toolsForSession({ memoryEnabled: cfg?.memoryEnabled }),
      cfg?.preferPullRequests,
      cfg?.memoryEnabled,
    ),
  );
  const executorRef = useRef<ToolExecutor>(new ToolExecutor(ALL_TOOLS));
  const activeAsstIdRef = useRef<number | null>(null);
  const sessionScopeRef = useRef<AbortScope>(new AbortScope());
  /** Per-session cleartext key-travel warning accounting (never a module global). */
  const privateHttpWarningsRef = useRef<PrivateHttpWarningTracker>(new PrivateHttpWarningTracker());
  const activeScopeRef = useRef<AbortScope | null>(null);
  /** Holds the latest Ctrl+C interrupt logic so the SIGINT handler can delegate to it. */
  const sigintHandlerRef = useRef<(() => void) | null>(null);
  const pendingToolCallsRef = useRef<Map<string, string>>(new Map());
  /** Mid-turn messages triaged as steers, delivered at the next tool
   *  boundary or before the final answer (drainPendingInput). */
  const pendingSteersRef = useRef<Array<{ key: string; full: string; display: string; content: string }>>([]);
  const modeRef = useRef<Mode>(mode);
  const effortRef = useRef<ReasoningEffort>(initialCfg?.reasoningEffort ?? DEFAULT_REASONING_EFFORT);
  const usageRef = useRef<Usage | null>(null);
  const responseMetaRef = useRef<ResponseMeta | null>(null);
  const updateTaskTracking = useCallback((nextTasks: Task[]) => {
    tasksRef.current = nextTasks;
    setTasks(nextTasks);
  }, [tasksRef, setTasks]);
  const lastApiErrorRef = useRef<{ httpStatus?: number; code?: number; message: string } | null>(null);
  const updateCheckedRef = useRef(false);
  const sessionStateRef = useRef<SessionState>(emptySessionState());
  const artifactStoreRef = useRef<ArtifactStore>(new ArtifactStore());
  const compiledContextRef = useRef(initialCfg?.compiledContext === true);
  const updateNudgedRef = useRef(false);
  const compactSuggestedRef = useRef(false);
  const freshSuggestedRef = useRef(false);
  /** The 50% ping was delivered this session. */
  const pingDeliveredRef = useRef(false);
  /** The 80% warning was delivered this session. */
  const warningDeliveredRef = useRef(false);
  /** The handoff plan for the current turn; run at the natural break (post-turn). */
  const pendingHandoffRef = useRef<HandoffTurnPlan | null>(null);
  const mcpManagerRef = useRef(new McpManager());
  const mcpToolsRef = useRef<ToolSpec[]>([]);
  const mcpInitRef = useRef(false);
  const submitRef = useRef<(full: string, display?: string) => void>(() => {});
  const lspManagerRef = useRef(new LspManager());
  const lspToolsRef = useRef<ToolSpec[]>([]);
  const lspInitRef = useRef(false);
  const memoryManagerRef = useRef<MemoryManager | null>(null);
  const hooksManagerRef = useRef<HooksManager>(new HooksManager(process.cwd()));
  // Wire hooks into the executor so every tool call — including those
  // generated from inside the code-mode sandbox (heavy-tier turns) —
  // fires PreToolUse / PostToolUse. The ref-based assignment after
  // construction is needed because the executor was created in line
  // with `useRef(new ToolExecutor(...))` above, before HooksManager
  // existed.
  useEffect(() => {
    executorRef.current.setHooks(hooksManagerRef.current);
    return () => executorRef.current.setHooks(null);
  }, []);
  // One-time notice the first time bash holds credential variables back
  // (ENG-1069): count only, never values, and names the passthrough setting.
  useEffect(() => {
    onShellEnvHeldBack((count) => setEvents((e) => [...e, { kind: "info", key: mkKey(), text: shellEnvNotice(count) }]));
    return () => onShellEnvHeldBack(undefined);
  }, [setEvents]);
  // One-time hook notices (legacy kimiflare settings path, 1.29.0 exit-code
  // change). Non-blocking: shown as info lines, recorded so they never repeat.
  useEffect(() => {
    let cancelled = false;
    void takeHookStartupNotices(process.cwd()).then((notices) => {
      if (cancelled) return;
      for (const text of notices) setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // #889: a hook that times out, crashes or can't start is shown once per
  // hook per session (both UIs read `events`); later failures are counted.
  useEffect(
    () =>
      hooksManagerRef.current.onFailure((notice) => {
        if (!notice.firstInSession) return;
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: formatHookFailureNotice(notice), tone: "warn" }]);
      }),
    [],
  );
  const sessionStartRecallRef = useRef<((query: string) => Promise<import("./memory/schema.js").HybridResult[]>) | null>(null);
  const kimiMdStaleNudgedRef = useRef(false);
  /** Show the "subagents unavailable" line once per session (#966). */
  const hotcellNoticeShownRef = useRef(false);
  /** Trace turn id of the turn in flight (set by processMessage). */
  const currentTurnIdRef = useRef<string | null>(null);
  /** Set when the next submitted message is the feedback typed into a permission deny box. */
  const denyFeedbackRef = useRef(false);
  /** Stores the plan distilled from a plan-mode session so it survives follow-up discussion. */
  const sessionPlanRef = useRef<string | null>(null);
  /**
   * Plan text bound to the plan-complete picker when it is armed, so a
   * session reset between arming and picking can't invalidate the pick.
   */
  const planCompletePlanRef = useRef<string | null>(null);

  const sessionMgr = useSessionManager({
    cfg,
    mode,
    messagesRef,
    sessionStateRef,
    artifactStoreRef,
    compiledContextRef,
    responseMetaRef,
    memoryManagerRef,
    setEvents,
    setHistory,
    setUsage,
    setSessionUsage,
    setCfg,
    defaultModelRef,
    resetHandoffNotices: () => {
      pingDeliveredRef.current = false;
      warningDeliveredRef.current = false;
      pendingHandoffRef.current = null;
    },
    mkKey,
  });
  const {
    sessionIdRef,
    sessionTitleRef,
    continuedFromRef,
    resumeSessions,
    checkpointSession,
    checkpointList,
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
    ensureTraceStarted,
    turnHistoryRef,
    noteTurnEnded,
  } = sessionMgr;
  // A /clear or a resume starts a new conversation: the cleartext key-travel
  // warning is once per session, so the tracker is replaced with the session.
  const resetSessionWithWarnings = useCallback(() => {
    privateHttpWarningsRef.current = new PrivateHttpWarningTracker();
    resetSession();
  }, [resetSession]);
  const handleResumePickWithWarnings = useCallback(
    (...args: Parameters<typeof handleResumePick>) => {
      privateHttpWarningsRef.current = new PrivateHttpWarningTracker();
      return handleResumePick(...args);
    },
    [handleResumePick],
  );
  // Pick up a request that stopped mid-task: the summary rides along as context.
  const continueTask = useCallback(
    (s: WhereYouLeftOff) => {
      setResumeOffer(null);
      submitRef.current(continuePrompt(s), "Continue where it left off");
    },
    [setResumeOffer],
  );

  // Batched streaming delta refs to reduce React re-render frequency
  const pendingTextRef = useRef<Map<number, { text: string; reasoning: string }>>(new Map());

  // Reopen a session on start: the one a crashed Camouflage renderer was
  // saving (#862) and the restarted view reopens, or the one
  // `autopilot resume` / `autopilot -c` named.
  const resumedAfterCrashRef = useRef(false);
  useEffect(() => {
    if (!initialResumeSessionId || resumedAfterCrashRef.current || !cfg) return;
    resumedAfterCrashRef.current = true;
    void (async () => {
      const { sessionsDir } = await import("./sessions.js");
      try {
        privateHttpWarningsRef.current = new PrivateHttpWarningTracker();
        await doResumeSession(join(sessionsDir(), `${initialResumeSessionId}.json`));
        if (initialResumeReason === "crash") {
          setEvents((e) => [
            ...e,
            { kind: "info", key: mkKey(), text: "The Camouflage renderer crashed and was restarted; this conversation reopened where it left off." },
          ]);
        }
      } catch (err) {
        const when = initialResumeReason === "crash" ? " after the renderer crash" : "";
        setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `Couldn't reopen the conversation${when}: ${(err as Error).message}. Use /resume.` }]);
      }
    })();
  }, [initialResumeSessionId, initialResumeReason, cfg, doResumeSession]);
  const openedResumePickerRef = useRef(false);
  useEffect(() => {
    if (!initialOpenResumePicker || openedResumePickerRef.current || !cfg) return;
    openedResumePickerRef.current = true;
    void openResumePicker();
  }, [initialOpenResumePicker, cfg, openResumePicker]);
  // `--from-claude-code`: the handoff is the first message, sent once a provider is set up
  // (after first-run onboarding, when there was none). The screen shows `display`.
  const sentInitialPromptRef = useRef(false);
  useEffect(() => {
    const prompt = initialPromptToSend(initialPrompt, cfg, sentInitialPromptRef.current);
    if (!prompt) return;
    sentInitialPromptRef.current = true;
    submitRef.current(prompt.full, prompt.display);
  }, [initialPrompt, cfg]);
  const flushTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const customCommandsRef = useRef<CustomCommand[]>([]);
  /** Skills the `/` picker offers for direct `/<name>` runs (ENG-520). */
  const skillsRef = useRef<{ name: string; description?: string }[]>([]);

  useEffect(() => {
    if (!cfg) return;
    runStartupTasks({
      cfg,
      setCfg,
      setEvents,
      mkKey,
      memoryManagerRef,
      sessionStartRecallRef,
      setKimiMdStale,
      customCommandsRef,
      setCustomCommandsVersion,
      skillsRef,
      setSkillsVersion,
    });
  }, [cfg, setEvents]);

  // The project tour: a summary and three starter tasks, built in the
  // background so typing is never delayed. Typing anything cancels a tour
  // that isn't ready yet; once shown, the first input may be 1–3.
  const tourTasksRef = useRef<string[] | null>(null);
  const tourAbortRef = useRef<AbortController | null>(null);
  const startTour = useCallback(
    (force: boolean) => {
      if (!cfg) return;
      tourAbortRef.current?.abort();
      const ctrl = new AbortController();
      tourAbortRef.current = ctrl;
      const info = (text: string) => setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
      void buildTour({ cwd: process.cwd(), force, enabled: cfg.projectTour !== false, ask: tourAskModel(cfg), signal: ctrl.signal })
        .then((r) => {
          if (ctrl.signal.aborted) return;
          tourAbortRef.current = null;
          if (r.kind === "shown") {
            tourTasksRef.current = r.tasks;
            info(r.text);
          } else if (force && r.reason === "not-a-repo") {
            info("/ideas works inside a git repository.");
          }
        })
        .catch(() => {
          // Best effort: no tour is better than an error at session start.
        });
    },
    [cfg, setEvents],
  );
  const tourCheckedRef = useRef(false);
  useEffect(() => {
    if (!cfg || tourCheckedRef.current) return;
    tourCheckedRef.current = true;
    // Only a brand-new conversation that opens on an empty prompt.
    const show = tourAtSessionStart({
      resuming: Boolean(initialResumeSessionId || initialOpenResumePicker),
      firstMessageQueued: initialPrompt !== undefined,
      hasUserMessage: messagesRef.current.some((m) => m.role === "user"),
    });
    if (show) startTour(false);
  }, [cfg, initialResumeSessionId, initialOpenResumePicker, initialPrompt, startTour]);

  // Periodically clear performance marks to prevent perf_hooks buffer overflow
  // in long-running sessions (react-devtools-core causes marks on every render).
  useEffect(() => {
    const id = setInterval(() => {
      try {
        performance.clearMarks();
        performance.clearMeasures();
      } catch {
        // ignore — not all Node versions expose these globally
      }
    }, 300_000); // every 5 minutes
    return () => clearInterval(id);
  }, []);

  const reloadCustomCommands = useCallback(async () => {
    const { commands, warnings } = await loadCustomCommands(process.cwd());
    customCommandsRef.current = commands;
    setCustomCommandsVersion((v) => v + 1);
    for (const w of warnings) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `commands: ${w}` }]);
    }
    const shadowed = commands.filter((c) => BUILTIN_COMMAND_NAMES.has(c.name.toLowerCase()));
    for (const c of shadowed) {
      setEvents((e) => [
        ...e,
        { kind: "info", key: mkKey(), text: `commands: /${c.name} (${c.filepath}) shadowed by built-in — will not run` },
      ]);
    }
  }, [setEvents]);

  /** Re-read what `/` offers after /skills changed the files (ENG-520). */
  const reloadSkills = useCallback(() => {
    void listInvocableSkills(process.cwd())
      .then((skills) => {
        skillsRef.current = pickerSkills(skills);
        setSkillsVersion((v) => v + 1);
      })
      .catch(() => {
        // Best effort; /skills reports a failed listing itself.
      });
  }, []);

  useEffect(() => {
    if (!cfg || updateCheckedRef.current) return;
    updateCheckedRef.current = true;

    if (initialUpdateResult) {
      if (initialUpdateResult.hasUpdate && !updateNudgedRef.current) {
        updateNudgedRef.current = true;
        for (const text of updateNotice(initialUpdateResult)) setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
      }
      return;
    }

    void checkForUpdate().then((result) => {
      if (result.hasUpdate && !updateNudgedRef.current) {
        updateNudgedRef.current = true;
        for (const text of updateNotice(result)) setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
      }
    });
    // Camouflage UI access is temporarily disabled; skip camouflage-tui update checks.
    // void checkOptionalDependency("camouflage-tui", "beta").then((dep) => { ... });
  }, [cfg, initialUpdateResult]);

  useEffect(() => {
    modeRef.current = mode;
    if (cacheStableRef.current) {
      messagesRef.current[1] = {
        role: "system",
        content: buildSessionPrefix({
          cwd: process.cwd(),
          tools: toolsForSession({ memoryEnabled: cfg?.memoryEnabled, extra: [...mcpToolsRef.current, ...lspToolsRef.current] }),
          model: cfg?.model ?? DEFAULT_MODEL,
          mode,
          preferPullRequests: cfg?.preferPullRequests,
          memoryEnabled: cfg?.memoryEnabled,
        }),
      };
    } else {
      messagesRef.current[0] = {
        role: "system",
        content: buildSystemPrompt({
          cwd: process.cwd(),
          tools: toolsForSession({ memoryEnabled: cfg?.memoryEnabled, extra: [...mcpToolsRef.current, ...lspToolsRef.current] }),
          model: cfg?.model ?? DEFAULT_MODEL,
          mode,
          preferPullRequests: cfg?.preferPullRequests,
          memoryEnabled: cfg?.memoryEnabled,
        }),
      };
    }
    if (mode === "plan") {
      executorRef.current.clearSessionPermissions();
    }
  }, [mode, cfg?.model]);

  useEffect(() => {
    if (!cfg) return;
    const id = setInterval(() => {
      void checkForUpdate().then((result) => {
        if (result.hasUpdate) {
          if (!updateNudgedRef.current) {
            updateNudgedRef.current = true;
            for (const text of updateNotice(result)) setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
          }
        }
      });
      // Camouflage UI access is temporarily disabled; skip camouflage-tui update checks.
      // void checkOptionalDependency("camouflage-tui", "beta").then((dep) => { ... });
    }, 30 * 60 * 1000); // 30 minutes
    return () => clearInterval(id);
  }, [cfg]);

  const initMcp = useCallback(async (announce = true) => {
    if (!cfg) return;
    await initMcpImpl({
      announce,
      cfg,
      setEvents,
      mkKey,
      executorRef,
      messagesRef,
      cacheStableRef,
      modeRef,
      mcpToolsRef,
      lspToolsRef,
      mcpManagerRef,
      mcpInitRef,
    });
  }, [cfg]);

  const initLsp = useCallback(async (announce = true) => {
    if (!cfg) return;
    await initLspImpl({
      announce,
      cfg,
      setEvents,
      mkKey,
      executorRef,
      messagesRef,
      cacheStableRef,
      modeRef,
      mcpToolsRef,
      lspToolsRef,
      lspManagerRef,
      lspInitRef,
    });
  }, [cfg]);

  useEffect(() => {
    // Quiet at startup: only failures are said.
    if (cfg && !mcpInitRef.current) {
      void initMcp(false);
    }
    if (cfg && !lspInitRef.current) {
      void initLsp(false);
    }
  }, [cfg, initMcp, initLsp]);

  /** What automatic compaction needs from the session (refs read at call time). */
  const autoCompactionDeps = (turnId: string | null): AutoCompactionDeps => ({
    compiledContext: compiledContextRef.current,
    getState: () => sessionStateRef.current,
    setState: (state) => {
      sessionStateRef.current = state;
    },
    store: artifactStoreRef.current,
    summarize: (messages, opts) => summarizeMessagesViaLlm({ ...llmAuthFromConfig(cfg!), model: cfg!.model, messages, ...opts }),
    memory: memoryManagerRef.current,
    cwd: process.cwd(),
    budgetTokens: cfg ? effectiveInputBudget(cfg.model) : undefined,
    hardThresholdTokens: cfg ? hardCompactionThreshold(cfg.model, { absoluteCapTokens: cfg.autoCompactCapTokens }) : undefined,
    trace: traceRef.current,
    turnId,
    notify: (kind, text) => setEvents((e) => [...e, { kind, key: mkKey(), text }]),
    save: saveSessionSafe,
    // M6.1: PreCompact is best-effort and never blocks compaction.
    firePreCompact: (signal) => {
      if (!hooksManagerRef.current.hasEnabledHooks("PreCompact")) return;
      void hooksManagerRef.current
        .fire("PreCompact", { event: "PreCompact", session_id: sessionIdRef.current, cwd: process.cwd(), trigger: "auto" }, null, signal)
        .catch(() => {});
    },
  });

  /** Preserve the old session whole before a handoff (the pre-fresh checkpoint). */
  const savePreFreshCheckpoint = async (): Promise<void> => {
    const checkpoint = preFreshCheckpoint({
      messages: messagesRef.current,
      compiledContext: compiledContextRef.current,
      sessionState: sessionStateRef.current,
      artifactStore: artifactStoreRef.current,
    });
    if (!checkpoint) return;
    ensureSessionId();
    const { sessionsDir } = await import("./sessions.js");
    await addCheckpoint(join(sessionsDir(), `${sessionIdRef.current}.json`), checkpoint);
  };

  /** The fallback handoff summary (used only when the model did not author one in-turn). */
  const fallbackHandoffSummary = (): Promise<string | null> =>
    generateContinuationSummary({
      messages: messagesRef.current,
      mode: modeRef.current,
      ...llmAuthFromConfig(cfg!),
      model: plumbingModelOf(cfg!),
      memoryManager: memoryManagerRef.current,
      memoryEnabled: tuiMemoryEnabled(cfg!),
    });

  /**
   * Checkpoint at the natural break, then follow the plan. For a transition,
   * runHandoff owns fallback compaction and reports summary failure first.
   */
  const runHandoffNow = async (plan: HandoffTurnPlan): Promise<void> => {
    try {
      // The link is a required invariant, not best effort: the old session has
      // an id before the handoff cites it, even on the session's first save.
      const oldSessionId = ensureSessionId();
      await runHandoff({
        oldSessionId,
        transition: plan.transitionAtBreak,
        inTurnSummary: inTurnHandoffFrom(messagesRef.current),
        checkpoint: savePreFreshCheckpoint,
        fallbackSummary: fallbackHandoffSummary,
        compact: async () => {
          await compactAfterTurn(
            {
              getMessages: () => messagesRef.current,
              setMessages: (messages) => {
                messagesRef.current = messages;
              },
              overThreshold: true,
              estimateTokens: estimatePromptTokens,
              aggressiveTokenThreshold: cfg?.autoCompactTokenThreshold ?? 500_000,
              signal: new AbortController().signal,
            },
            autoCompactionDeps(currentTurnIdRef.current),
          );
        },
        startFresh: (summary) => {
          executeFreshStart(buildSlashContext(), summary, undefined, {
            continuedFrom: oldSessionId,
          });
          return sessionIdRef.current ?? "";
        },
        notify: (kind, text) => setEvents((e) => [...e, { kind, key: mkKey(), text }]),
      });
    } catch (e) {
      setEvents((es) => [...es, { kind: "error", key: mkKey(), text: `Handoff failed: ${(e as Error).message}` }]);
    }
  };

  /** Mid-turn compaction hook: called between tool-iteration cycles in runAgentTurn.
   *  Prevents context overflow during long exploration sessions. */
  const onIterationEnd = useCallback(
    async (messages: ChatMessage[], signal: AbortSignal): Promise<ChatMessage[]> => {
      if (signal.aborted) return messages;
      // Budget-aware: small-context models compact before the hard preflight
      // limit; large ones still compact at the cost-driven 80k cap.
      if (!shouldCompact({ messages, tokenThreshold: cfg ? softCompactionThreshold(cfg.model, { absoluteCapTokens: cfg.autoCompactCapTokens }) : undefined })) return messages;

      return compactMidTurn(messages, autoCompactionDeps(currentTurnIdRef.current), signal);
    },
    [cfg],
  );

  // The deps for interruptTurn / interruptOrExit. Assigned via a ref
  // below — after updateTool is declared — because the SIGINT handler, the
  // bridge's interrupt action and mid-turn triage all share the same object.
  const interruptDepsRef = useRef<InterruptDeps | null>(null);

  // Keep the SIGINT handler in sync with the latest state/refs so that when
  // the terminal sends a real SIGINT we can still interrupt the turn or exit
  // gracefully.
  sigintHandlerRef.current = () => {
    logger.info("sigint:handler", {
      busy: busyRef.current,
      hasActiveScope: activeScopeRef.current !== null,
      isAborting: isAbortingRef.current,
      hasPerm: hasPendingPermission(),
    });
    // SIGINT does NOT iterate pendingToolCalls to mark them cancelled
    // (`skipPendingToolCleanup: true`); the onError path settles them.
    const outcome = runInterruptOrExit({
      ...interruptDepsRef.current!,
      skipPendingToolCleanup: true,
    });
    if (!outcome.didInterruptTurn && !outcome.hadPermission) {
      logger.info("sigint:handler:exiting");
    }
  };

  const flushAssistantUpdates = useCallback(() => {
    flushTimeoutRef.current = null;
    const pending = pendingTextRef.current;
    if (pending.size === 0) return;
    pendingTextRef.current = new Map();
    setEvents((evts) =>
      evts.map((e) => {
        if (e.kind !== "assistant") return e;
        const delta = pending.get(e.id);
        if (!delta) return e;
        return {
          ...e,
          text: e.text + delta.text,
          reasoning: e.reasoning + delta.reasoning,
        } as ChatEvent;
      }),
    );
  }, []);

  const updateAssistant = useCallback(
    (id: number, patch: (e: Extract<ChatEvent, { kind: "assistant" }>) => Partial<ChatEvent>) => {
      const result = patch({ text: "", reasoning: "" } as Extract<ChatEvent, { kind: "assistant" }>);
      const assistantResult = result as Partial<Extract<ChatEvent, { kind: "assistant" }>>;
      const hasTextDelta = assistantResult.text !== undefined && assistantResult.text.length > 0;
      const hasReasoningDelta = assistantResult.reasoning !== undefined && assistantResult.reasoning.length > 0;

      if (hasTextDelta || hasReasoningDelta) {
        const existing = pendingTextRef.current.get(id) ?? { text: "", reasoning: "" };
        pendingTextRef.current.set(id, {
          text: existing.text + (assistantResult.text ?? ""),
          reasoning: existing.reasoning + (assistantResult.reasoning ?? ""),
        });
        if (!flushTimeoutRef.current) {
          flushTimeoutRef.current = setTimeout(flushAssistantUpdates, 16); // ~60fps
        }
        return;
      }

      // Non-text patches (streaming flag, etc.) apply immediately after flushing
      if (flushTimeoutRef.current) {
        clearTimeout(flushTimeoutRef.current);
        flushAssistantUpdates();
      }
      setEvents((evts) =>
        evts.map((e) =>
          e.kind === "assistant" && e.id === id ? ({ ...e, ...result } as ChatEvent) : e,
        ),
      );
    },
    [flushAssistantUpdates],
  );

  const updateTool = useCallback(
    (id: string, patch: Partial<Extract<ChatEvent, { kind: "tool" }>>) => {
      setEvents((evts) =>
        evts.map((e) =>
          e.kind === "tool" && e.id === id ? ({ ...e, ...patch } as ChatEvent) : e,
        ),
      );
    },
    [],
  );

  const updateResponseMeta = useCallback((meta: ResponseMeta) => {
    responseMetaRef.current = meta;
  }, []);

  // Keep the interruptDepsRef in sync with the latest refs / state. Read
  // by the SIGINT handler above, the bridge and triage.
  interruptDepsRef.current = {
    busyRef, activeScopeRef, isAbortingRef, supervisorRef,
    hasPendingPermission, denyPendingPermission,
    pendingToolCallsRef, updateTool, messagesRef,
    setEvents, mkKey,
    saveSessionSafe, clearTaskTracking,
    lspManagerRef, exit,
  };

  const runCompact = useCallback(async () => {
    if (!cfg) return;
    await runCompactImpl({
      cfg,
      busy,
      mkKey,
      setEvents,
      beginTurn,
      endTurn,
      saveSessionSafe,
      clearPermissionResolveRef,
      sessionScopeRef,
      activeScopeRef,
      compiledContextRef,
      artifactStoreRef,
      messagesRef,
      sessionStateRef,
      pendingToolCallsRef,
      hooks: hooksManagerRef.current,
      sessionId: sessionIdRef.current,
      supervisorRef,
      trace: traceRef.current,
    });
  }, [cfg, busy, saveSessionSafe]);

  const runInit = useCallback(async () => {
    if (!cfg) return;
    await runInitImpl({
      cfg,
      busy,
      mkKey,
      setEvents,
      setCodeMode,
      setTurnPhase,
      setCurrentToolName,
      setUsage,
      setSessionUsage,
      setKimiMdStale,
      onTasks: updateTaskTracking,
      beginTurn,
      endTurn,
      ensureSessionId,
      onIterationEnd,
      updateAssistant,
      updateTool,
      updateResponseMeta,
      askForPermission,
      clearPermissionResolveRef,
      messagesRef,
      sessionScopeRef,
      activeScopeRef,
      mcpToolsRef,
      lspToolsRef,
      executorRef,
      effortRef,
      memoryManagerRef,
      pendingToolCallsRef,
      usageRef,
      activeAsstIdRef,
      responseMetaRef,
      kimiMdStaleNudgedRef,
      lspManagerRef,
      modeRef,
      cacheStableRef,
      lastApiErrorRef,
      supervisorRef,
    });
  }, [cfg, busy, updateAssistant, updateTool, updateResponseMeta, updateTaskTracking]);

  const handleModelPick = useCallback(
    (picked: ModelEntry | null) => {
      setShowModelPicker(false);
      if (!picked) return;
      const previousModel = cfg?.model ?? "the current model";
      const savedDefault = defaultModelRef.current || cfg?.model || picked.id;
      setCfg((c) => (c ? sessionPickedModel(c, picked.id, savedDefault) : c));
      setEvents((e) => [
        ...e,
        {
          kind: "info",
          key: mkKey(),
          text: busy
            ? `model selected: ${picked.id} · ${picked.contextWindow.toLocaleString()} ctx (this session only — default stays ${savedDefault}). The current turn continues with ${previousModel}; your next message will use ${picked.id}. Conversation history is kept.`
            : `model switched: ${previousModel} → ${picked.id} · ${picked.contextWindow.toLocaleString()} ctx (this session only — default stays ${savedDefault}). Your next message will use this model; conversation history is kept.`,
        },
      ]);
    },
    [busy, cfg?.model, mkKey, setShowModelPicker],
  );

  /** `/provider` finished: the new config is saved and its catalog loaded. */
  const handleProviderSwitched = useCallback(
    async (next: AutopilotConfig | null, to: ProviderId) => {
      const loaded = next ?? (await loadConfig());
      if (!loaded) {
        setEvents((e) => [...e, { kind: "error", key: mkKey(), text: "couldn't load the config after switching provider" }]);
        return;
      }
      // Switching provider is an explicit config change: its model becomes
      // the saved default for new sessions.
      defaultModelRef.current = loaded.model;
      setSessionModelFallback(null);
      setCfg(loaded);
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: switchedMessage(loaded, to) }]);
    },
    [mkKey],
  );

  const buildSlashContext = useCallback((): SlashContext => ({
    exit,
    busy,
    mkKey,
    setEvents,
    cfg,
    setCfg,
    defaultModelRef,
    mode,
    setMode,
    setShowReasoning: turn.setShowReasoning,
    setUsage,
    setSessionUsage,
    setShowModelPicker,
    setProviderSetup,
    setShowModePicker,
    setShowInboxModal,
    setShowHooksDashboard: modals.setShowHooksDashboard,
    setShowHelpMenu,
    setShowLspWizard,
    setShowCommandList,
    setCommandWizard,
    setCommandPicker,
    setShowMemoryPicker,
    setShowSkillsPicker,
    reloadSkills,
    setShowShellPicker,
    setShowChangelogImagePicker,
    setChangelogImageRepo,
    setTasks: turn.setTasks,
    lspScope,
    lspProjectPath,
    resetSession: resetSessionWithWarnings,
    clearTaskTracking,
    openResumePicker,
    runCompact,
    runInit,
    initMcp,
    initLsp,
    ensureSessionId,
    saveSessionSafe,
    startTour,
    lspManagerRef,
    mcpManagerRef,
    hooksManagerRef,
    cacheStableRef,
    messagesRef,
    flushTimeoutRef,
    pendingTextRef,
    activeAsstIdRef,
    pendingToolCallsRef,
    usageRef,
    turnCounterRef,
    responseMetaRef,
    executorRef,
    mcpToolsRef,
    mcpInitRef,
    lspToolsRef,
    lspInitRef,
    sessionIdRef,
    continuedFromRef,
    compactSuggestedRef,
    updateNudgedRef,
    freshSuggestedRef,
    memoryManagerRef,
    artifactStoreRef,
    sessionStateRef,
    compiledContextRef,
    lastApiErrorRef,
    activeScopeRef,
    sessionPlanRef,
    traceRef,
    turnHistoryRef,
    openDlScreen: setDlScreen,
    openFeedback: setFeedback,
    openAccessRequest: setAccessRequest,
    openProductTour,
    continueTask,
  }), [
    exit, busy, cfg, mode, lspScope, lspProjectPath,
    setCfg, setMode, setEvents, setUsage, setSessionUsage,
    setShowModelPicker, setProviderSetup, setShowModePicker,
    setShowInboxModal, setShowHelpMenu,
    setShowMemoryPicker, setShowSkillsPicker, reloadSkills, setShowShellPicker,
    setShowChangelogImagePicker, setChangelogImageRepo,
    setShowLspWizard, setShowCommandList,
    setCommandWizard, setCommandPicker,
    turn.setShowReasoning, turn.setTasks,
    resetSessionWithWarnings, clearTaskTracking, openResumePicker, runCompact, runInit,
    initMcp, initLsp, ensureSessionId, startTour, continueTask,
  ]);

  const handlePlanCompletePick = useCallback(
    (picked: PlanCompleteChoice | null) => {
      setShowPlanCompletePicker(false);
      const boundPlan = planCompletePlanRef.current;
      planCompletePlanRef.current = null;
      if (!picked || picked === "continue") return;

      // Prefer the plan bound to the picker when it was armed (immune to
      // session resets in between); fall back to resolving from session state.
      const plan = boundPlan ?? resolvePlanForFresh({
        mode: "plan",
        messages: messagesRef.current,
        sessionPlan: sessionPlanRef.current,
        memoryManager: memoryManagerRef.current,
        memoryEnabled: tuiMemoryEnabled(cfg),
        repoPath: process.cwd(),
      });
      if (!plan) {
        setEvents((e) => [
          ...e,
          { kind: "error", key: mkKey(), text: "No plan found to start fresh with." },
        ]);
        setMode(picked);
        return;
      }

      const clipResult = executeFreshStart(buildSlashContext(), plan, picked, { seedMessages: false });

      setEvents((e) => [
        ...e,
        {
          kind: "info",
          key: mkKey(),
          text: clipResult.success
            ? `Plan copied to clipboard. Starting fresh session in ${picked} mode with plan only…`
            : `Clipboard unavailable. Starting fresh session in ${picked} mode with plan only…`,
        },
      ]);

      if (!clipResult.success) {
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "--- Plan ---\n" + plan }]);
      }

      setMode(picked);
      modeRef.current = picked;
      submitRef.current(plan);
    },
    [mkKey, setShowPlanCompletePicker, setMode, setEvents, submitRef, buildSlashContext],
  );

  const handleSlash = useCallback(
    async (cmd: string): Promise<boolean> => dispatchSlashCommand(buildSlashContext(), cmd),
    [buildSlashContext],
  );

  const handleCommandSave = useCallback(
    (opts: SaveCustomCommandOptions) =>
      handleCommandSaveImpl(
        { setEvents, mkKey, commandWizard, setCommandWizard, reloadCustomCommands },
        opts,
      ),
    [commandWizard, reloadCustomCommands, setEvents],
  );

  const handleCommandDelete = useCallback(
    (cmd: CustomCommand) =>
      handleCommandDeleteImpl(
        { setEvents, mkKey, reloadCustomCommands },
        cmd,
      ),
    [reloadCustomCommands, setEvents],
  );

  const handleLspSave = useCallback(
    (
      servers: NonNullable<Cfg["lspServers"]>,
      enabled: boolean,
      scope: "project" | "global",
    ) =>
      handleLspSaveImpl(
        {
          cfg,
          setCfg,
          setEvents,
          mkKey,
          setLspScope,
          setLspProjectPath,
          setShowLspWizard,
        },
        servers,
        enabled,
        scope,
      ),
    [cfg, setCfg, setEvents, setShowLspWizard],
  );

  // `! <command>`: run it in the user's terminal, show the output, and return
  // the context message the turn continues with (null for a bare `!`).
  const runUserShellCommand = useCallback(
    async (command: string, display: string, queuedKey?: string): Promise<string | null> => {
      if (queuedKey) {
        setEvents((evts) =>
          evts.map((e) => (e.kind === "user" && e.key === queuedKey ? { ...e, text: display, queued: false } : e)),
        );
      } else {
        setEvents((e) => [...e, { kind: "user", key: mkKey(), text: display }]);
      }
      if (!command) {
        setEvents((e) => [
          ...e,
          {
            kind: "info",
            key: mkKey(),
            text: "usage: ! <command> — runs in your terminal (logins and prompts work); the output is shared with the agent",
          },
        ]);
        return null;
      }
      const result = await runBangCommand(command, process.cwd());
      const id = `bang_${mkKey()}`;
      const status = result.signal ? `signal=${result.signal}` : `exit=${result.exitCode ?? "?"}`;
      setEvents((e) => [
        ...e,
        {
          kind: "tool",
          key: id,
          id,
          name: "bash",
          args: JSON.stringify({ command }),
          status: result.exitCode === 0 ? "done" : "error",
          result: `${status}\n${result.output ?? "(output not captured)"}`,
          render: { title: `! ${command}`.slice(0, 120) },
        },
      ]);
      return sanitizeString(formatBangContext(result));
    },
    [mkKey],
  );

  const processMessage = useCallback(
    async (
      text: string,
      displayText?: string,
      opts?: {
        queuedKeys?: string[];
        userPromptForHooks?: string;
        eventKey?: string;
        historyText?: string;
        /** Run the last turn again on the same history (the free tier's request, after buying Pro or a top-up): no new user message. */
        retry?: boolean;
      },
    ) => {
      if (!cfg) return;
      let trimmed = text.trim();
      if (!trimmed) return;
      const retry = opts?.retry === true;

      let display = displayText?.trim() || trimmed;
      const promptKey = opts?.eventKey ?? opts?.queuedKeys?.[0];
      if (!retry && promptKey && !trimmed.startsWith("/") && parseBangCommand(trimmed) === null) {
        const previousTarget = latestPromptRef.current;
        if (opts?.eventKey || previousTarget?.key === promptKey) {
          latestPromptRef.current = {
            key: promptKey,
            historyText: opts?.historyText ?? previousTarget?.historyText ?? display,
            messagesBefore: [...messagesRef.current],
          };
        }
      }

      // Mark busy immediately so no other path can race into processMessage
      // while async setup (image encoding, hooks, etc.) is in flight.
      beginTurn();

      let overrideModel: string | undefined;
      let overrideEffort: ReasoningEffort | undefined;
      // The user typed `/<skill>` (ENG-520): the turn carries that skill, so
      // auto-matching must not add or prefer another one.
      let skillInvoked = false;

      // `! <command>`: run it in the user's terminal, then carry on with the
      // turn so the model can act on the output (e.g. `! npm login`, then
      // publish). A bare `!` only prints usage.
      let bangContext: string | null = null;
      const bangCommand = retry ? null : parseBangCommand(trimmed);
      if (bangCommand !== null) {
        bangContext = await runUserShellCommand(bangCommand, display, opts?.queuedKeys?.[0]);
        if (bangContext === null) {
          endTurn();
          return;
        }
      }

      if (!retry && trimmed.startsWith("/")) {
        const head = trimmed.split(/\s+/)[0]!.toLowerCase();
        const selfManaged = ["/compact", "/init"].includes(head);
        if (await handleSlash(trimmed)) {
          if (!selfManaged) {
            endTurn();
          }
          return;
        }
        const expanded = await expandCustomCommand(trimmed, customCommandsRef.current, (cmd, input) =>
          renderCommand(cmd, input, { cwd: process.cwd() }),
        );
        if (expanded) {
          for (const text of expanded.notices) setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
          if (!expanded.prompt.trim()) {
            endTurn();
            return;
          }
          overrideModel = expanded.model;
          overrideEffort = expanded.effort;
          display = trimmed;
          trimmed = expanded.prompt;
        } else {
          // Not a built-in or custom command: `/<skill>` runs that skill
          // directly (ENG-520). An unknown or disabled name is said out loud
          // and the line goes through as typed, without auto-matching.
          const skillCommand = await expandSkillCommand(trimmed, process.cwd());
          if (skillCommand) {
            skillInvoked = true;
            if (skillCommand.notice) {
              const notice = skillCommand.notice;
              setEvents((e) => [...e, { kind: "info", key: mkKey(), text: notice }]);
            }
            if (skillCommand.kind === "run") {
              display = trimmed;
              trimmed = skillCommand.prompt;
            }
          }
        }
      }

      // A `!` command's output is already the user message: don't re-scan it
      // for @mentions or image paths.
      const { content, images, errors: imageErrors, notices: imageNotices } =
        bangContext !== null || retry
          ? { content: bangContext ?? trimmed, images: [] as string[], errors: [] as string[], notices: [] as string[] }
          : await buildPromptContent(trimmed, (path) =>
              encodeImageFile(path, { maxEdge: cfg.imageMaxEdge, quality: cfg.imageQuality }),
            );
      for (const text of imageErrors) setEvents((es) => [...es, { kind: "error", key: mkKey(), text }]);
      for (const text of imageNotices) setEvents((es) => [...es, { kind: "info", key: mkKey(), text }]);

      // A `!` command already added its own user event; a retry has its user event already.
      if (bangContext === null && !retry) {
        if (opts?.queuedKeys && opts.queuedKeys.length > 0) {
          const queuedKeys = new Set(opts.queuedKeys);
          setEvents((evts) =>
            evts.map((e) =>
              e.kind === "user" && queuedKeys.has(e.key)
                ? { ...e, images: images.length > 0 ? images : e.images, queued: false }
                : e,
            ),
          );
        } else {
          setEvents((e) => [...e, { kind: "user", key: opts?.eventKey ?? mkKey(), text: display, images: images.length > 0 ? images : undefined }]);
        }
      }

      // LSP nudge: if user references code files and LSP is not configured
      const nudge = retry ? null : maybeLspNudge(display, cfg?.lspEnabled ?? false, cfg?.lspServers ?? {});
      if (nudge) {
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: nudge }]);
      }

      // M6.1: classify intent EARLY so the tier is available to the
      // UserPromptSubmit hook payload. Classification is local + cheap
      // (no network). The result is reused below where the turn is
      // actually configured, so this isn't a duplicate cost.
      const classification = classifyIntent(trimmed);

      // SessionStart, then the UserPromptSubmit hook (veto-able), shared with
      // every host. Fired after we know the prompt resolves to actual
      // user-message content (post slash / custom command expansion), with
      // the session id created first so the first prompt carries it. A
      // vetoing hook cancels the turn before any LLM call.
      // A `!` command isn't a user prompt: no UserPromptSubmit hook for it.
      const promptGate =
        bangContext !== null || retry
          ? { blocked: false as const }
          : await submitUserPrompt({
              hooks: hooksManagerRef.current,
              sessionId: ensureSessionId(trimmed),
              cwd: process.cwd(),
              prompt: opts?.userPromptForHooks ?? display,
              tier: classification.tier,
              resumed: messagesRef.current.some((m) => m.role === "assistant"),
              model: overrideModel ?? cfg.model,
              auth: llmAuthFromConfig(cfg),
            });
      if (promptGate.blocked) {
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `hook blocked the prompt: ${promptGate.reason}` }]);
        endTurn();
        return;
      }

      // Let the previous turn's compaction finish before this turn reads or
      // extends the history it may replace (T4-02).
      await postTurnRef.current.catch(() => undefined);

      // A retry runs again on the history as it is: the user message is already there.
      if (!retry) messagesRef.current.push({ role: "user", content });
      lastTurnPromptRef.current = { text: trimmed, display };
      const traceUserSource: "typed" | "deny_feedback" = denyFeedbackRef.current ? "deny_feedback" : "typed";
      denyFeedbackRef.current = false;

      // Pre-turn save: ensure session exists even if user exits mid-turn
      await saveSessionSafe();

      // Recall artifacts before sending if compiled context is enabled
      if (compiledContextRef.current) {
        const { ids, recalled } = recallArtifacts(messagesRef.current, artifactStoreRef.current, sessionStateRef.current);
        if (recalled.length > 0) {
          const recalledText = formatRecalledArtifacts(recalled);
          messagesRef.current.push({ role: "system", content: recalledText });
          sessionStateRef.current = {
            ...sessionStateRef.current,
            artifact_index: { ...sessionStateRef.current.artifact_index },
          };
        }
      }

      // Occasional /init tip; for auto/edit sessions, the context-fill handoff
      // trigger (50% ping / 80% warning) and the long-session /fresh suggestion.
      if (!retry) turnCounterRef.current += 1;
      const budgetTokens = effectiveInputBudget(overrideModel ?? cfg.model);
      const estimatedTokens = estimatePromptTokens(messagesRef.current);
      const nudges = turnNudges({
        turn: turnCounterRef.current,
        hasContextFile: ["AGENTS.md", "KIMI.md", "KIMIFLARE.md", "AGENT.md"].some((name) => existsSync(join(process.cwd(), name))),
        contextStale: kimiMdStale,
        mode: modeRef.current,
        freshAfterTurns: cfg?.autoFreshSuggestionTurns ?? DEFAULT_AUTO_FRESH_SUGGESTION_TURNS,
        freshSuggested: freshSuggestedRef.current,
        autoFreshEnabled: cfg.autoFreshEnabled,
        estimatedTokens,
        budgetTokens,
        pingDelivered: pingDeliveredRef.current,
        warningDelivered: warningDeliveredRef.current,
        shares: { ping: cfg?.autoFreshPingShare, warning: cfg?.autoFreshWarningShare },
      });
      if (nudges.initTip && !retry) setEvents((e) => [...e, { kind: "info", key: mkKey(), text: INIT_TIP }]);
      if (nudges.fresh) {
        const fill = budgetTokens && budgetTokens > 0 ? estimatedTokens / budgetTokens : 0;
        const plan = planHandoffTurn({
          trigger: nudges.fresh,
          fill,
          // Unset means the handoff is the default at the warning; only an
          // explicit `false` opts out (compaction then handles exhaustion).
          autoFreshEnabled: cfg?.autoFreshEnabled,
          mode: modeRef.current,
          oldSessionId: sessionIdRef.current ?? "",
        });
        if (nudges.fresh === "ping") pingDeliveredRef.current = true;
        else warningDeliveredRef.current = true;
        // Delivered in-conversation: the model sees it in its own turn. The
        // checkpoint and transition wait for the natural break (post-turn), so
        // the ping never interrupts an iteration.
        messagesRef.current.push({ role: "system", content: plan.notice });
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: plan.notice.split("\n")[0]! }]);
        pendingHandoffRef.current = plan;
      }
      // The long-session suggestion: a manual /fresh prompt, shown once per
      // session and only before either fill notice has been delivered.
      if (nudges.suggestFresh) {
        freshSuggestedRef.current = true;
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: freshSuggestion(turnCounterRef.current) }]);
      }

      responseMetaRef.current = null;

      // Classification already computed above for the UserPromptSubmit
      // hook payload (M6.1). Reuse it here to avoid re-running.
      setIntentTier(classification.tier);

      // Generate a human-readable title on first turn
      if (!sessionTitleRef.current) {
        sessionTitleRef.current = generateSessionTitle(trimmed, classification.intent);
        setTerminalTitle(sessionTitleRef.current);
      }

      const reasoningEffort = turnReasoningEffort(classification.tier, overrideEffort, effortRef.current);
      const effectiveCodeMode = resolveTurnCodeMode(cfg?.codeMode, classification.tier);
      setCodeMode(effectiveCodeMode);

      const turnScope = sessionScopeRef.current.createChild();
      activeScopeRef.current = turnScope;

      // Pre-turn async work (session-start memory recall + skill routing) is
      // performed inside runAgentTurn so it is covered by the supervisor
      // lifecycle and the turn's abort signal.

      const sharedCallbacks = createTurnCallbacks({
        onProgress: saveSessionSoon,
        mkKey,
        mkAssistantId,
        setEvents,
        updateAssistant,
        updateTool,
        beginTurn,
        endTurn,
        setTurnPhase,
        setCurrentToolName,
        activeAsstIdRef,
        pendingToolCallsRef,
        findTool: (name) => executorRef.current.list().find((t) => t.name === name),
        onUsage: (u) => {
          usageRef.current = u;
          setUsage(u);
        },
        onUsageFinal: (u, meta) => {
          const sid = ensureSessionId();
          void recordUsage(sid, u, costLookupFromConfig(cfg, meta ?? responseMetaRef.current), cfg?.model);
          void getCostReport(sid).then((report) => setSessionUsage(report.session));
        },
        onResponseMeta: updateResponseMeta,
        onTasks: updateTaskTracking,
        onPlanOptions: (options) => {
          planOptionsRef.current = options;
        },
        // The renderer counts these toward the spinner; they are not text
        // and must never be appended to the transcript.
        onToolCallArgs: (delta) => bridge.toolCallArgs?.(delta),
        askPermission: askForPermission,
        onKimiMdStale: () => {
          if (kimiMdStaleNudgedRef.current) return;
          kimiMdStaleNudgedRef.current = true;
          setKimiMdStale(true);
          setEvents((e) => [
            ...e,
            { kind: "info", key: mkKey(), text: "Project context may be stale. Run /init to refresh AGENTS.md based on recent changes." },
          ]);
        },
      });
      privateHttpWarningsRef.current.setHandler(sharedCallbacks.onWarning);

      const cleanupTurn = () => {
        logger.info("cleanupTurn");
        lastTurnEndAtRef.current = Date.now();
        setCodeMode(false);
        const asstId = activeAsstIdRef.current;
        if (asstId !== null) updateAssistant(asstId, () => ({ streaming: false }));
        endTurn();
        setQueueDrainRevision((revision) => revision + 1);
        activeAsstIdRef.current = null;
        activeScopeRef.current = null;
        clearPermissionResolveRef();
        pendingToolCallsRef.current.clear();

        // Clear task list so it doesn't linger into the next turn
        clearTaskTracking();

        setEvents(settleTurnEvents);
      };

      // Clear the one-shot session-start recall so it is not reused.
      sessionStartRecallRef.current = null;

      // An opened PR or passing tests this turn: the free tier's one-time invite tip.
      const win: WinTracker = { prOpened: false };

      // Last-resort guard against race conditions (e.g. queued messages draining
      // while a slash-command-initiated turn like /compact is still winding down).
      // If the supervisor is already running, undo beginTurn() and bail out.
      if (supervisorRef.current.isRunning) {
        endTurn();
        return;
      }

      // SessionCore: subagent guidance, the tool set and the completion check,
      // decided the same way as in every other host.
      const policy = {
        ...(await resolveTurnPolicy({
          cfg,
          prompt: display,
          tools: [...ALL_TOOLS, ...mcpToolsRef.current, ...lspToolsRef.current],
          signal: turnScope.signal,
        })),
        classification,
      };
      const delegationGuidance = policy.guidance;
      const guidanceText = describeSubagentGuidance(delegationGuidance);
      if (guidanceText) setEvents((events) => [...events, { kind: "info", key: mkKey(), text: guidanceText }]);
      if (policy.readinessNotice && !hotcellNoticeShownRef.current) {
        hotcellNoticeShownRef.current = true;
        setEvents((events) => [...events, { kind: "info", key: mkKey(), text: policy.readinessNotice! }]);
      }
      const turnTools = policy.tools;
      void recordSubagentEvent({
        kind: "turn",
        ts: Date.now(),
        sessionId: ensureSessionId(),
        offered: turnTools.some((tool) => tool.name === "subagent"),
        guidance: delegationGuidance.kind,
        reason: delegationGuidance.reason,
        tier: policy.classification.tier,
        policy: cfg.subagentPolicy ?? "auto",
      });

      // Session trace: `session_start` once per session (with the exact tools
      // and system prompt), then this turn's `user_message`.
      const turnId = makeTurnId();
      currentTurnIdRef.current = turnId;
      const trace = await ensureTraceStarted({
        tools: toOpenAIToolDefs(turnTools),
        systemPrompt: messagesRef.current
          .filter((m) => m.role === "system" && typeof m.content === "string")
          .map((m) => m.content as string)
          .join("\n\n"),
        model: overrideModel ?? cfg.model,
        mode: "tui",
        config: cfg,
      });
      if (trace.enabled && !retry) {
        // How the user followed up is a signal about the previous turn.
        const previousTurn = turnHistoryRef.current.at(-1);
        if (previousTurn) {
          trace.emit(
            "outcome",
            { kind: "next_message", turn_id: previousTurn.turnId, classification: classifyNextMessage(trimmed), classifier: "regex" },
            previousTurn.turnId,
          );
        }
        trace.emit(
          "user_message",
          {
            content_blob: trace.blob(typeof content === "string" ? content : trimmed) ?? "",
            source: traceUserSource,
            attachments: Array.isArray(content) ? content.filter((p) => p.type !== "text").length : 0,
          },
          turnId,
        );
      }

      // Idle-return compaction (#1184 follow-up): after a gap long enough
      // that the provider's prompt cache expired, the first request re-reads
      // the whole prompt at full price regardless — compact first so every
      // later step this turn runs on the smaller prompt.
      const idleGapMs = lastTurnEndAtRef.current === null ? 0 : Date.now() - lastTurnEndAtRef.current;
      await compactOnIdleReturn(
        {
          getMessages: () => messagesRef.current,
          setMessages: (messages) => {
            messagesRef.current = messages;
          },
          estimateTokens: estimatePromptTokens,
          idleGapMs,
          minGapMs: (cfg.idleCompactGapMinutes ?? 10) * 60_000,
          signal: turnScope.signal,
        },
        autoCompactionDeps(turnId),
      );

      supervisorRef.current.startTurn(
        assembleTurn({ cfg, policy, host: {
          ...llmAuthFromConfig(cfg),
          privateHttpWarnings: privateHttpWarningsRef.current,
          model: overrideModel ?? cfg.model,
          messages: messagesRef.current,
          executor: executorRef.current,
          cwd: process.cwd(),
          signal: turnScope.signal,
          reasoningEffort,
          sessionId: ensureSessionId(),
          memoryManager: memoryManagerRef.current,
          hooks: hooksManagerRef.current,
          githubToken: cfg.githubOAuthToken,
          keepLastImageTurns: cfg.imageHistoryTurns ?? 2,
          // Unattended-friendly: reset the per-cycle counter automatically,
          // bounded by the hard ceiling (never pause for a modal).
          toolLimitBehavior: "continue",
          maxTotalToolIterations: cfg.maxTotalToolIterations,
          codeMode: effectiveCodeMode,
          allowDirectPush: cfg.allowDirectPush,
          preferPullRequests: cfg.preferPullRequests,
          lspManager: lspManagerRef.current,
          postEditDiagnostics: cfg.postEditDiagnostics,
          postEditDiagnosticsWarnings: cfg.postEditDiagnosticsWarnings,
          onIterationEnd,
          drainPendingInput: () =>
            pendingSteersRef.current.splice(0).map((steer) => ({ role: "user" as const, content: steer.content })),
          // Request preflight archives older turns here when the next request
          // would not fit the model's input budget.
          compaction: {
            getState: () => sessionStateRef.current,
            setState: (state) => {
              sessionStateRef.current = state;
            },
            getStore: () => artifactStoreRef.current,
          },
          sessionStartRecall: sessionStartRecallRef.current ?? undefined,
          skillsDb: getMemoryDb() ?? undefined,
          // A `/skill` the user ran by name owns this turn's skill context.
          suppressSkillRouting: skillInvoked,
          skillRoutingConfig: {
            embeddingModel: cfg.memoryEmbeddingModel,
            embeddingAuth: embeddingAuthFromConfig(cfg),
            maxSkillTokens: modelContextLimit - 10_000,
          },
          mode: modeRef.current,
          cacheStable: cacheStableRef.current,
          trace,
          turnId,
          onFileChange: (path, content) => {
            if (content) {
              lspManagerRef.current.notifyChange(path, content);
            } else {
              void import("node:fs/promises").then(({ readFile }) =>
                readFile(path, "utf8")
                  .then((c) => lspManagerRef.current.notifyChange(path, c))
                  .catch(() => {}),
              );
            }
          },
          callbacks: withWinTracking({ ...sharedCallbacks, askGithubAccess }, win),
        } }),
        {
          onDone: () => {
            noteTurnEnded(turnId);
            // Days of use, for the star ask (3+ distinct days).
            try {
              noteDayOfUse();
            } catch {
              /* best effort */
            }
            if (won(win)) {
              void winTipAfterWin({
                get: () => winTipRef.current,
                set: (s) => {
                  winTipRef.current = s;
                },
                inviteTip: () => inviteTipAfterWin({ providerId: providerPresetOf(llmAuthFromConfig(cfg)).id, enabled: cfg.inviteTip !== false }),
                starAsk: () => starAskAfterWin({ enabled: cfg.starTip !== false }),
              })
                .then((tip) => {
                  if (tip?.kind === "invite") setEvents((es) => [...es, { kind: "info", key: mkKey(), text: tip.line }]);
                  else if (tip?.kind === "star") setStarAsk(tip.line);
                })
                .catch(() => undefined);
            }
            // Fire-and-forget all post-turn housekeeping so the UI returns to
            // idle immediately and the user can type the next message without
            // waiting for compaction, memory recall, or session persistence.
            // The next turn awaits postTurnRef before touching the history.
            postTurnRef.current = (async () => {
              await saveSessionSafe();

              // If the turn was killed (preempted or aborted), skip expensive
              // post-turn work so the next turn can start immediately.
              if (turnScope.signal.aborted) {
                return;
              }

              const plan = pendingHandoffRef.current;
              pendingHandoffRef.current = null;

              if (plan) {
                // A ping only checkpoints. A pending warning owns this
                // turn's post-turn boundary: skip normal compaction whether
                // handoff succeeds or runHandoff handles the fallback.
                await runHandoffNow(plan);
                if (plan.transitionAtBreak) return;
              }

              // Proactive compaction past the model's budget threshold, then an
              // aggressive pass when the history is still huge; if even that
              // leaves it above the absolute backstop, hand off.
              const tokensAfterAggressive = await compactAfterTurn(
                {
                  getMessages: () => messagesRef.current,
                  setMessages: (messages) => {
                    messagesRef.current = messages;
                  },
                  overThreshold: shouldCompact({ messages: messagesRef.current, tokenThreshold: softCompactionThreshold(overrideModel ?? cfg.model, { absoluteCapTokens: cfg?.autoCompactCapTokens }) }),
                  estimateTokens: estimatePromptTokens,
                  aggressiveTokenThreshold: cfg?.autoCompactTokenThreshold ?? 500_000,
                  signal: turnScope.signal,
                },
                autoCompactionDeps(turnId),
              );
              if (tokensAfterAggressive !== null && tokensAfterAggressive > (cfg?.autoFreshTokenThreshold ?? 2_000_000)) {
                await runHandoffNow({
                  trigger: "warning",
                  fill: tokensAfterAggressive / budgetTokens,
                  notice: "",
                  checkpointAtBreak: true,
                  transitionAtBreak: true,
                });
              }
            })().catch((e: unknown) => {
              logger.warn("post-turn housekeeping failed", { error: (e as Error)?.message });
            });

            cleanupTurn();

            // If the turn completed in plan mode and produced a substantive plan,
            // prompt the user to choose the next step (auto, edit, or continue).
            if (modeRef.current === "plan") {
              const plan = distillSessionPlan(messagesRef.current);
              if (plan) {
                sessionPlanRef.current = plan;
                // Durable backup: store the plan under a deterministic topic key
                // so it survives /clear, executeFreshStart, or ref resets.
                if (tuiMemoryEnabled(cfg) && memoryManagerRef.current && sessionIdRef.current) {
                  void memoryManagerRef.current.rememberPlan(plan, process.cwd(), sessionIdRef.current).catch(() => {
                    // Non-fatal: the in-session ref is the primary fast path.
                  });
                }
                // When the model presented explicit plan options, the option
                // pick chains into this picker with the chosen plan instead.
                if (!planOptionsRef.current) {
                  planCompletePlanRef.current = plan;
                  setShowPlanCompletePicker(true);
                }
              }
            }

            if (planOptionsRef.current) {
              setPlanOptions(planOptionsRef.current);
            }
          },
          onError: async (e) => {
            noteTurnEnded(turnId);
            const failure = classifyTurnFailure(e);
            // The free tier ran out or queued this account: offer the ways on (Esc shows the usual line).
            const screen =
              e instanceof DlApiError && failure.kind !== "aborted"
                ? dlScreenFor(e.providerCode, (e.providerDetail ?? {}) as Parameters<typeof dlScreenFor>[1], lastKnownDlMe()?.referral?.link, lastKnownDlMe()?.plan)
                : undefined;
            // GPT-6 on the free tier hit gpt_limit: move this session to the alternative and send the turn again, once.
            // A free model's provider hit provider_limit (any model): the same, with its own line.
            const autoSwitch =
              screen?.kind === "gpt" && e instanceof DlApiError
                ? dlGptLimitAutoSwitch({
                    provider: resolveActiveProvider(cfg).id,
                    model: cfg.model,
                    code: e.providerCode,
                    alternative: screen.alternative,
                    reason: screen.reason,
                    retried: retry,
                  })
                : e instanceof DlApiError && e.providerCode === "provider_limit" && failure.kind !== "aborted"
                  ? dlProviderLimitAutoSwitch({
                      provider: resolveActiveProvider(cfg).id,
                      model: cfg.model,
                      code: e.providerCode,
                      alternative: (e.providerDetail as { alternative?: string } | undefined)?.alternative,
                      servedBy: (e.providerDetail as { provider?: string } | undefined)?.provider,
                      // A dl Pro perk: the reason (pro_only, person_cap), the Upgrade link and the reset day.
                      reason: (e.providerDetail as DlErrorDetail | undefined)?.reason,
                      plans: (e.providerDetail as DlErrorDetail | undefined)?.plans,
                      upgradeUrl: (e.providerDetail as DlErrorDetail | undefined)?.upgradeUrl,
                      approxTokensPerWeek: (e.providerDetail as DlErrorDetail | undefined)?.approxTokensPerWeek,
                      resetsAt: (e.providerDetail as DlErrorDetail | undefined)?.resetsAt,
                      retried: retry,
                    })
                  : null;
            const blocked = lastTurnPromptRef.current;
            if (autoSwitch && blocked) {
              const saved = cfg.model;
              // For this session only: the saved model stays for later sessions.
              if (saved) setSessionModelFallback({ provider: DL_PROVIDER_ID, saved, used: autoSwitch.model });
              setCfg((c) => (c ? { ...c, model: autoSwitch.model } : c));
              const notice = autoSwitch.notice;
              if (notice) setEvents((es) => [...es, { kind: "info", key: mkKey(), text: notice }]);
              setDlRetryOn({ model: autoSwitch.model, ...blocked });
              cleanupTurn();
              return;
            }
            if (screen) {
              dlScreenErrorRef.current = failure.kind === "error" ? failure.text : failure.kind === "api_error" ? failure.message : null;
              setDlScreen(screen);
              cleanupTurn();
              return;
            }
            if (failure.kind === "aborted") {
              // Inject synthetic tool results for any pending tool calls so message
              // history remains valid (assistant msg with tool_calls needs 1:1 results).
              // Idempotent: the interrupt handler may already have done this.
              appendStoppedToolResults(messagesRef.current, pendingToolCallsRef.current);
              setEvents((evts) =>
                evts.map((e) => (e.kind === "tool" && e.status === "running" ? { ...e, status: "error" as const, result: "(stopped)" } : e)),
              );
            } else if (failure.kind === "api_error") {
              const { kind: _kind, ...err } = failure;
              lastApiErrorRef.current = err;
              const statusUrl = providerPresetOf(llmAuthFromConfig(cfg)).statusUrl;
              setEvents((es) => [...es, { kind: "api_error", key: mkKey(), ...err, ...(statusUrl ? { statusUrl } : {}) }]);
            } else {
              setEvents((es) => [...es, { kind: "error", key: mkKey(), text: failure.text, ...(failure.detail ? { detail: failure.detail } : {}) }]);
            }
            cleanupTurn();
          },
        },
      );
    },
    [cfg, handleSlash, updateAssistant, updateTool, saveSessionSafe, updateResponseMeta, setShowPlanCompletePicker, runUserShellCommand, ensureTraceStarted, updateTaskTracking],
  );

  // The GPT-6 limit's DeepSeek choice: once `cfg` holds the new model, send the blocked request again.
  useEffect(() => {
    if (!dlRetryOn || cfg?.model !== dlRetryOn.model) return;
    const { text, display } = dlRetryOn;
    setDlRetryOn(null);
    void processMessage(text, display, { retry: true });
  }, [dlRetryOn, cfg?.model, processMessage]);

  useEffect(() => {
    if (canDrainQueue({
      busy,
      // The free tier's limit screen holds queued prompts too: they'd only hit the same limit.
      // So does the star ask: it reads one key.
      queuePlanOpen: queuePlanDraft !== null || dlScreen !== null || starAsk !== null,
      supervisorIdle: supervisorRef.current.phase === "idle",
      hasPendingWork: pendingPromptEditRef.current !== null || pendingSteersRef.current.length > 0 || queue.length > 0,
    })) {
      const pendingEdit = pendingPromptEditRef.current;
      if (pendingEdit) {
        pendingPromptEditRef.current = null;
        messagesRef.current = [...pendingEdit.messagesBefore];
        setEvents((events) => replaceUserPromptEvent(events, pendingEdit.key, pendingEdit.display, true));
        processMessage(pendingEdit.full, pendingEdit.display, {
          queuedKeys: [pendingEdit.key],
          historyText: pendingEdit.display,
        });
        return;
      }

      // Steers the turn never picked up (it was interrupted or failed) run
      // next as normal prompts instead of being lost.
      if (pendingSteersRef.current.length > 0) {
        const leftovers = pendingSteersRef.current.splice(0).map(({ key, full, display }) => ({ key, full, display }));
        setQueue((q) => [...leftovers, ...q]);
        return;
      }

      if (queue.length > 0) {
        const next = queue[0]!;
        setQueue((q) => q.slice(1));
        processMessage(next.full, next.display, {
          queuedKeys: next.sourceKeys ?? [next.key],
          ...(next.batchPrompts ? { userPromptForHooks: next.batchPrompts.join("\n\n") } : {}),
        });
      }
    }
  }, [busy, queue, queuePlanDraft, dlScreen, starAsk, processMessage, queueDrainRevision]);

  const handleQueuePlanPick = useCallback(
    (choice: "group" | "separate" | null) => {
      if (choice === "group" && queuePlanDraft) {
        const batch = createQueueBatch(queuePlanDraft);
        if (batch) {
          setQueue([batch]);
          setEvents((events) => [
            ...events,
            { kind: "info", key: mkKey(), text: `${batch.sourceKeys?.length ?? queuePlanDraft.length} queued follow-ups grouped into one coordinated turn.` },
          ]);
        }
      }
      setQueuePlanDraft(null);
    },
    [queuePlanDraft],
  );

  // --- Mid-turn triage (#725) -------------------------------------------
  // Messages sent while the agent works are queued first; triage may then
  // pull them out to steer the current turn, interrupt it, or answer as an
  // aside. Unsure → stays queued, and `/now` promotes it.
  /** Update the queue ref and the rendered queue together. */
  const setQueueBoth = (update: (queue: QueuedPrompt[]) => QueuedPrompt[]) => {
    queueRef.current = update(queueRef.current);
    setQueue(update);
  };
  const currentActivity = () =>
    describeActivity({
      messages: messagesRef.current,
      tasks: tasksRef.current,
      pendingTools: [...pendingToolCallsRef.current.values()],
      workers: workerRegistry.list(),
    });
  const triage = createTriageCoordinator({
    isBusy: () => busyRef.current || supervisorRef.current.isRunning,
    subagentsRunning: () => workerRegistry.list().length > 0,
    getQueue: () => queueRef.current,
    setQueue: setQueueBoth,
    markDelivered: (key, note) =>
      setEvents((evts) => [
        ...evts.map((e) => (e.kind === "user" && e.key === key ? { ...e, queued: false } : e)),
        { kind: "info", key: mkKey(), text: note },
      ]),
    notice: (text) => setEvents((evts) => [...evts, { kind: "info", key: mkKey(), text }]),
    transcriptQueueNotes: true,
    activity: currentActivity,
    triage: (text, activity) => triageIncoming(text, activity, { apiKey: activeOpenRouterKey(cfg) }),
    answerAside: cfg
      ? (text, activity) => answerAside(text, activity, { ...llmAuthFromConfig(cfg), model: cfg.plumbingModel ?? cfg.model })
      : null,
    steer: (item, content) => pendingSteersRef.current.push({ key: item.key, full: item.full, display: item.display, content }),
    interrupt: () => runInterruptTurn(interruptDepsRef.current!),
  });
  triageRef.current = triage;

  const submit = useCallback(
    (full: string, display?: string) => {
      if (full.trim()) {
        // The first input after the tour: 1–3 sends that task. Any input
        // ends the tour, and cancels one still being prepared.
        tourAbortRef.current?.abort();
        tourAbortRef.current = null;
        const picked = resolveTourInput(full.trim(), tourTasksRef.current);
        tourTasksRef.current = null;
        if (picked !== full.trim()) {
          full = picked;
          display = picked;
        }
      }
      const trimmedFull = full.trim();
      const trimmedDisplay = (display ?? full).trim() || trimmedFull;
      // Bare `exit` quits, exactly like `/exit`. Only the whole input counts,
      // so a sentence that happens to contain the word still goes to the model.
      if (isExitCommand(trimmedFull)) {
        void lspManagerRef.current.stopAll().finally(() => exit());
        return;
      }
      const busyNow = busyRef.current || supervisorRef.current.isRunning;
      const editTarget = latestPromptRef.current;
      const decision = decideSubmit(trimmedFull, trimmedDisplay, {
        busy: busyNow,
        // The ref, not this render's `queue`: the Camouflage renderer can
        // deliver several lines before App re-renders (type-ahead while a
        // turn starts), and `/queue plan` must see the ones just queued.
        queue: queueRef.current,
        history,
        historyIndex,
        editTarget,
        editTargetVisible: editTarget !== null && events.some((event) => event.kind === "user" && event.key === editTarget.key),
      });
      const clearInput = () => {
        setHistoryIndex(-1);
      };
      const info = (text: string) => setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);

      switch (decision.do) {
        case "ignore":
          return;
        case "queue-plan":
          setHistory((h) => pushHistory(h, trimmedDisplay));
          clearInput();
          if (decision.notice) info(decision.notice);
          else setQueuePlanDraft([...queueRef.current]);
          return;
        case "edit-unchanged":
          clearInput();
          return;
        case "edit-queued":
        case "edit-rerun": {
          const target = decision.target;
          setHistory((items) =>
            items.length > 0 && items[items.length - 1] === target.historyText ? [...items.slice(0, -1), trimmedDisplay] : items,
          );
          clearInput();
          latestPromptRef.current = { ...target, historyText: trimmedDisplay };
          setEvents((events) => replaceUserPromptEvent(events, target.key, trimmedDisplay));
          if (decision.do === "edit-queued") {
            setQueueBoth(() => decision.queue);
            return;
          }
          const edit: PendingPromptEdit = { key: target.key, full: trimmedFull, display: trimmedDisplay, messagesBefore: decision.target.messagesBefore };
          if (busyNow) {
            pendingPromptEditRef.current = edit;
            runInterruptTurn(interruptDepsRef.current!);
          } else {
            messagesRef.current = [...edit.messagesBefore];
            setEvents((events) => replaceUserPromptEvent(events, edit.key, edit.display, true));
            processMessage(edit.full, edit.display, { queuedKeys: [edit.key], historyText: edit.display });
          }
          return;
        }
        case "run-now":
          clearInput();
          if (!triageRef.current!.promoteLatest()) {
            info(busyNow ? "nothing queued to run now" : "nothing is running — queued messages run next anyway");
          }
          return;
        case "subagent-command":
          // Subagent management and /status must work mid-turn: queueing them would make them useless.
          setHistory((h) => pushHistory(h, trimmedDisplay));
          clearInput();
          void handleSlash(trimmedFull);
          return;
        case "enqueue": {
          // Queue first so order is preserved and "unsure" already means queued;
          // triage then decides whether to pull it out to steer, interrupt, or
          // answer as an aside (#725).
          const key = mkKey();
          setEvents((e) => [...e, { kind: "user", key, text: trimmedDisplay, queued: true }]);
          const queued: QueuedPrompt = {
            full: trimmedFull,
            display: trimmedDisplay,
            key,
            ...(decision.isChatPrompt ? { triage: { source: "pending" as const, reason: "deciding…" } } : {}),
          };
          setQueueBoth((q) => [...q, queued]);
          if (decision.isChatPrompt) {
            latestPromptRef.current = { key, historyText: trimmedDisplay, messagesBefore: null };
            void triageRef.current!.triageQueued(queued);
          }
          setHistory((h) => pushHistory(h, trimmedDisplay));
          clearInput();
          return;
        }
        case "run":
          setHistory((h) => pushHistory(h, trimmedDisplay));
          clearInput();
          processMessage(trimmedFull, trimmedDisplay !== trimmedFull ? trimmedDisplay : undefined, {
            eventKey: mkKey(),
            historyText: trimmedDisplay,
          });
          return;
      }
    },
    [processMessage, handleSlash, queue, history, historyIndex, events, exit],
  );
  submitRef.current = submit;

  useEffect(() => {
    if (usage && usage.prompt_tokens / modelContextLimit < AUTO_COMPACT_THRESHOLD * 0.7) {
      compactSuggestedRef.current = false;
    }
    if (compactSuggestedRef.current) return;
    if (busy) return;
    if (!usage || usage.prompt_tokens / modelContextLimit < AUTO_COMPACT_THRESHOLD) return;
    compactSuggestedRef.current = true;
    const pct = Math.round((usage.prompt_tokens / modelContextLimit) * 100);
    setEvents((e) => [
      ...e,
      {
        kind: "info",
        key: mkKey(),
        text: `context ${pct}% full — auto-compacting older turns`,
      },
    ]);
    void runCompact().catch((err) => {
      setEvents((e) => [
        ...e,
        {
          kind: "error",
          key: mkKey(),
          text: `auto-compact failed: ${(err as Error).message} — run /compact manually`,
        },
      ]);
    });
  }, [usage, modelContextLimit, busy, runCompact]);

  function handleChangelogImageGenerate(owner: string, repo: string, days: number) {
          setShowChangelogImagePicker(false);
          const asstId = mkAssistantId();
          setEvents((e) => [
            ...e,
            {
              kind: "assistant",
              key: `asst_${asstId}`,
              id: asstId,
              text: `Generating changelog image for ${owner}/${repo} (last ${days} day${days === 1 ? "" : "s"})…`,
              reasoning: "",
              streaming: true,
            },
          ]);

          const taskList: import("./tools/registry.js").Task[] = [
            { id: "fetch-prs", title: "Fetch merged PRs", status: "pending" },
            { id: "fetch-release", title: "Fetch latest release", status: "pending" },
            { id: "summarize", title: "Summarize with LLM", status: "pending" },
            { id: "render", title: "Render changelog image", status: "pending" },
            { id: "save", title: "Save PNG file", status: "pending" },
          ];
          turn.setTasks(taskList);

          const updateTask = (id: string, status: import("./tools/registry.js").Task["status"]) => {
            turn.setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, status } : t)));
          };

          setTimeout(() => {
            void (async () => {
              try {
                updateTask("fetch-prs", "in_progress");
                updateTask("fetch-release", "in_progress");
                const { changelogImageTool } = await import("./tools/changelog-image.js");
                const result = await changelogImageTool.run({ owner, repo, days }, {
                  cwd: process.cwd(),
                  githubToken: cfg?.githubOAuthToken,
                  llmAuth: llmAuthFromConfig(cfg),
                  model: cfg?.model,
                });
                updateTask("fetch-prs", "completed");
                updateTask("fetch-release", "completed");
                updateTask("summarize", "completed");
                updateTask("render", "completed");
                updateTask("save", "completed");

                const text = typeof result === "string" ? result : result.content;
                setEvents((e) =>
                  e.map((ev) =>
                    ev.kind === "assistant" && ev.id === asstId
                      ? { ...ev, text, streaming: false }
                      : ev,
                  ),
                );
              } catch (err) {
                const msg = `changelog-image failed: ${err instanceof Error ? err.message : String(err)}`;
                setEvents((e) =>
                  e.map((ev) =>
                    ev.kind === "assistant" && ev.id === asstId
                      ? { ...ev, text: msg, streaming: false }
                      : ev,
                  ),
                );
              }
            })();
          }, 0);
  }

  function configuredHooks(): { event: HookEvent; hook: HookConfig }[] {
    const out: { event: HookEvent; hook: HookConfig }[] = [];
    for (const ev of ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "UserPromptSubmit", "Stop", "StopFailure", "PreCompact"] as const) {
      for (const h of hooksManagerRef.current.hooksFor(ev)) out.push({ event: ev, hook: h });
    }
    return out;
  }

  function handlePlanOptionPick(option: PlanOption | null) {
              setPlanOptions(null);
              planOptionsRef.current = null;
              if (option) {
                // Defer the fresh start to the plan-complete picker so the
                // user picks an execution mode first and the session is only
                // reset once, right before the plan is submitted.
                sessionPlanRef.current = option.plan;
                if (tuiMemoryEnabled(cfg) && memoryManagerRef.current && sessionIdRef.current) {
                  void memoryManagerRef.current.rememberPlan(option.plan, process.cwd(), sessionIdRef.current).catch(() => {
                    // Non-fatal: the in-session ref is the primary fast path.
                  });
                }
                planCompletePlanRef.current = option.plan;
                setShowPlanCompletePicker(true);
                setEvents((e) => [
                  ...e,
                  {
                    kind: "info",
                    key: mkKey(),
                    text: `Selected plan "${option.label}" — choose how to execute.`,
                  },
                ]);
              }
  }

  // ── Camouflage view ───────────────────────────────────────────────────
  // Report what's on screen after every render, and keep the view's
  // actions pointing at this render's handlers.
  useEffect(() => {
    const open: AppModal[] = [];
    if (modals.showModelPicker) open.push("model");
    if (modals.providerSetup) open.push("provider");
    if (modals.showModePicker) open.push("mode");
    if (modals.showHelpMenu) open.push("help");
    if (modals.showMemoryPicker) open.push("memory");
    if (modals.showSkillsPicker) open.push("skills");
    if (modals.showShellPicker) open.push("shell");
    if (modals.showPlanCompletePicker) open.push("planComplete");
    if (modals.showCommandList) open.push("commandList");
    if (modals.commandWizard) open.push("commandWizard");
    if (modals.commandPicker) open.push("commandPicker");
    if (modals.showLspWizard) open.push("lspWizard");
    if (modals.showInboxModal) open.push("inbox");
    if (modals.showHooksDashboard) open.push("hooksDashboard");
    if (modals.showChangelogImagePicker) open.push("changelogImage");
    bridge.connect({
      submit: (text) => submitRef.current(text),
      interrupt: () => {
        if (busyRef.current || supervisorRef.current.isRunning) runInterruptTurn(interruptDepsRef.current!);
      },
      cycleMode: () => setMode((m) => nextMode(m)),
      decidePermission,
      denyWithFeedback: (feedback) => {
        // Same as Ink's PermissionModal "Something else": the feedback rides
        // on the decision (for the trace) and is sent as the next message.
        const text = feedback.trim();
        decidePermission({ decision: "deny", scope: "once", ...(text ? { feedback: text } : {}) });
        if (text) {
          denyFeedbackRef.current = true;
          submitRef.current(text);
        }
      },
      pickModel: handleModelPick,
      providerSwitched: (to) => {
        modals.setProviderSetup(null);
        void handleProviderSwitched(null, to);
      },
      pickMode: (m) => {
        setShowModePicker(false);
        if (m) {
          setMode(m);
          setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `mode: ${m}` }]);
        }
      },
      pickResume: handleResumePickWithWarnings,
      pickCheckpoint: handleCheckpointPick,
      pickPlanOption: handlePlanOptionPick,
      pickPlanComplete: handlePlanCompletePick,
      pickQueuePlan: handleQueuePlanPick,
      closeModal: (m) => {
        const close: Record<AppModal, () => void> = {
          model: () => setShowModelPicker(false),
          provider: () => modals.setProviderSetup(null),
          mode: () => setShowModePicker(false),
          help: () => modals.setShowHelpMenu(false),
          memory: () => modals.setShowMemoryPicker(false),
          skills: () => modals.setShowSkillsPicker(false),
          shell: () => modals.setShowShellPicker(false),
          planComplete: () => handlePlanCompletePick(null),
          commandList: () => modals.setShowCommandList(false),
          commandWizard: () => modals.setCommandWizard(null),
          commandPicker: () => modals.setCommandPicker(null),
          lspWizard: () => modals.setShowLspWizard(false),
          inbox: () => modals.setShowInboxModal(false),
          hooksDashboard: () => modals.setShowHooksDashboard(false),
          changelogImage: () => modals.setShowChangelogImagePicker(false),
        };
        close[m]();
      },
      runCommand: (cmd) => {
        void handleSlash(cmd);
      },
      dlScreenDone: (outcome: DlScreenOutcome) => {
        setDlScreen(null);
        const next = dlScreenFollowUp(outcome, dlScreenErrorRef.current, lastTurnPromptRef.current);
        dlScreenErrorRef.current = null;
        if (next.kind === "show-error") setEvents((es) => [...es, { kind: "error", key: mkKey(), text: next.text }]);
        else if (next.kind === "provider-picker") modals.setProviderSetup({});
        // "Ask for more free usage": the /request flow.
        else if (next.kind === "command") void handleSlash(next.command);
        // Bought Pro or a top-up: send the blocked request again.
        else if (next.kind === "retry") void processMessage(next.text, next.display, { retry: true });
        // GPT-6's week used up: switch to DeepSeek, then send the blocked request again on it.
        else if (next.kind === "switch-model") {
          const previous = cfg?.model ?? "the current model";
          const savedDefault = defaultModelRef.current || cfg?.model || next.model;
          setCfg((c) => (c ? sessionPickedModel(c, next.model, savedDefault) : c));
          setEvents((es) => [...es, { kind: "info", key: mkKey(), text: `model switched: ${previous} → ${next.model} (this session only — default stays ${savedDefault}). Conversation history is kept.` }]);
          if (next.retry) setDlRetryOn({ model: next.model, ...next.retry });
        }
      },
      starAskDone: () => setStarAsk(null),
      resumeOfferDone: (choice) => {
        const offer = resumeOffer;
        setResumeOffer(null);
        if (choice === "continue" && offer) continueTask(offer);
      },
      productTourDone: () => setProductTour(false),
      feedbackDone: (line: FeedbackLine) => {
        setFeedback(null);
        setEvents((es) => [...es, { kind: line.severity, key: mkKey(), text: line.text }]);
      },
      accessRequestDone: (line: AccessRequestLine) => {
        setAccessRequest(null);
        setEvents((es) => [...es, { kind: line.severity, key: mkKey(), text: line.text }]);
      },
      githubAccessDone: (outcome: GithubAccessOutcome) => {
        setGithubAccess(null);
        const resolve = githubAccessResolveRef.current;
        githubAccessResolveRef.current = null;
        resolve?.(outcome);
      },
      pickShell: (shell) => {
        if (shell && cfg) {
          const next = { ...cfg, shell: shell === "auto" ? undefined : shell };
          setCfg(next);
          void saveConfig(next).catch(() => {});
          setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `shell set to ${shell}` }]);
        }
        modals.setShowShellPicker(false);
      },
      generateChangelogImage: handleChangelogImageGenerate,
      reloadHooks: () => {
        hooksManagerRef.current.reload();
        return configuredHooks();
      },
      saveLsp: (servers, enabled, scope) => void handleLspSave(servers, enabled, scope),
      openCommandWizard: (wizardMode, name) => {
        const initial = name ? customCommandsRef.current.find((c) => c.name === name) : undefined;
        modals.setCommandPicker(null);
        modals.setCommandWizard({ mode: wizardMode, initial });
      },
      saveCommand: (opts) => {
        void handleCommandSave(opts);
      },
      deleteCommand: (name) => {
        const cmd = customCommandsRef.current.find((c) => c.name === name);
        modals.setCommandPicker(null);
        if (cmd) void handleCommandDelete(cmd);
      },
      exit,
    });
    // Status-bar memory indicator (#1077): repo-scoped count + last write.
    const memStats = tuiMemoryEnabled(cfg) ? memoryManagerRef.current?.getStats(process.cwd()) ?? null : null;
    bridge.sync({
      events,
      busy,
      turnRunning: busy || supervisorRef.current.isRunning,
      sessionId: sessionIdRef.current,
      providerSetup: modals.providerSetup,
      workers: runningSubagents,
      mode,
      model: cfg?.model ?? "",
      providerHost: cfg ? providerDestinationLabel(resolveActiveProvider(cfg)) : "",
      usage,
      sessionUsage,
      contextLimit: modelContextLimit,
      turnPhase,
      currentTool: currentToolName,
      kimiMdStale,
      codeMode,
      intentTier,
      tasks,
      permission: perm ? { tool: perm.tool, args: perm.args, ...(perm.sensitiveReason ? { sensitiveReason: perm.sensitiveReason } : {}), ...(perm.destructive ? { destructive: perm.destructive } : {}) } : null,
      modals: open,
      resumeSessions,
      checkpoints: checkpointSession ? { session: checkpointSession, list: checkpointList } : null,
      planOptions,
      queuePlan: queuePlanDraft ? { prompts: queuePlanPreview(queuePlanDraft).map((p) => p.text) } : null,
      customCommands: customCommandsRef.current.map((c) => ({ name: c.name, description: c.description })),
      skills: skillsRef.current,
      currentShell: cfg?.shell ?? "auto",
      memoryEnabled: tuiMemoryEnabled(cfg),
      memoryCount: memStats?.totalCount ?? 0,
      memoryLastWrite: memStats?.lastCreatedAt ?? null,
      customCommandDefs: customCommandsRef.current,
      commandWizard: modals.commandWizard,
      commandPickerMode: modals.commandPicker?.mode ?? null,
      changelogImageRepo,
      modesEnabled,
      hooks: configuredHooks(),
      dlScreen,
      starAsk,
      resumeOffer: resumeOffer && !busy ? { goal: resumeOffer.goal } : null,
      githubAccess,
      feedback,
      accessRequest,
      productTour,
      lsp: {
        servers: cfg?.lspServers ?? {},
        scope: lspScope,
        hasProjectDir: projectDirsToRead(process.cwd()).length > 0,
      },
    });
    // herdr pane state (#1103); a no-op outside herdr.
    syncHerdrFromTui({
      turnRunning: busy || supervisorRef.current.isRunning,
      sessionId: sessionIdRef.current,
      permissionTool: perm ? perm.tool.name : null,
      awaitingChoice: planOptions !== null || open.includes("planComplete") || dlScreen !== null || githubAccess !== null,
      currentTask: () => lastUserText(events),
    });
  });

  // Camouflage draws everything from the bridge snapshot; Ink renders nothing.
  return null;
}

/** Text of the latest submitted (not queued) user message. */
function lastUserText(events: readonly ChatEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.kind === "user" && !e.queued) return e.text;
  }
  return undefined;
}

/** Why a session is reopened on start (see App's `initialResumeReason`). */
export type ResumeReason = "crash" | "user";

export interface RenderAppOpts {
  /** Reopen this saved session on start. */
  resumeSessionId?: string;
  /** Defaults to "crash" (the renderer-crash fallback, #862). */
  resumeReason?: ResumeReason;
  /** Open the /resume picker on start. */
  openResumePicker?: boolean;
  /** Send this as the first message once the session is ready. */
  initialPrompt?: { full: string; display: string };
}

/**
 * Run App headless behind a bridge (e.g. the Camouflage view): App's logic
 * runs as usual but Ink draws nothing and reads no keys; the bridge owns the
 * terminal.
 */
export async function renderAppWithBridge(
  cfg: Cfg,
  bridge: AppBridge,
  updateResult?: UpdateCheckResult,
  lspScope: "project" | "global" = "global",
  lspProjectPath: string | null = null,
  opts: RenderAppOpts = {},
) {
  enableUserShellCommands();
  const { PassThrough, Writable } = await import("node:stream");
  // Ink's useInput needs a raw-mode-capable stdin; give it one that never
  // produces keys, so the renderer alone reads the terminal.
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  const stdout = Object.assign(new Writable({ write: (_c, _e, cb) => cb() }), { columns: 100, rows: 40, isTTY: false });
  const instance = render(
    <App
      initialCfg={cfg}
      initialUpdateResult={updateResult}
      initialLspScope={lspScope}
      initialLspProjectPath={lspProjectPath}
      bridge={bridge}
      initialResumeSessionId={opts.resumeSessionId}
      initialResumeReason={opts.resumeReason}
      initialOpenResumePicker={opts.openResumePicker}
      initialPrompt={opts.initialPrompt}
    />,
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: false,
    },
  );
  await instance.waitUntilExit();
  await endSessions("exit");
}
