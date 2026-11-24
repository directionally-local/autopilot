/**
 * Slash-command dispatcher extracted from app.tsx.
 *
 * Each handler reads/writes app state through the `SlashContext` interface
 * — the same "deps bag" pattern used by `input-handlers.ts`. The dispatcher
 * matches the first whitespace-delimited token (lowercased) against the
 * registry. Behaviorally identical to the previous in-component
 * `handleSlash` callback.
 */
import { buildWhereYouLeftOff, formatWhereYouLeftOff, type WhereYouLeftOff } from "./resume-summary.js";
import { setupImportReport } from "../import/setup.js";
import { approveServerByName, importedMcpListLines } from "../import/mcp.js";
import React from "react";
import { workerRegistry } from "../tools/worker-registry.js";
import { formatSubagentStats, readSubagentStats } from "../tools/subagent-stats.js";
import { join } from "node:path";
import { unlink, writeFile } from "node:fs/promises";

import type { Cfg } from "../app.js";
import { configPath, loadConfig, saveConfig, patchPersistedConfig, pickedModel, sessionPickedModel, readPersistedConfig, tuiMemoryEnabled, DEFAULT_MODEL, plumbingModelOf, type AutopilotConfig } from "../config.js";
import type { ChatEvent } from "./view-types.js";
import type { ChatMessage, Usage } from "../agent/messages.js";
import type { ResponseMeta } from "../agent/client.js";
import { activeOpenRouterKey, llmAuthFromConfig, providerPresetOf, usesRequesty } from "../agent/llm-auth.js";
import { askJev, presentJevAnswer, type JevQuestion } from "../agent/jev.js";
import { buildJevContext, formatJevContextReceipt } from "../agent/jev-context.js";
import { checkOpenRouterKey, OPENROUTER_KEYS_URL } from "../models/openrouter.js";
import { getPreset, isProviderId, type ProviderId } from "../providers/presets.js";
import { resolveActiveProvider, resolveProviderKey } from "../providers/resolve.js";
import { checkProviderKey, looksLikeProviderKey, providerStatus, saveProviderKey, switchProvider } from "../providers/keys.js";
import { switchedMessage } from "../providers/connect.js";
import { DL_FREE_MODEL, DL_FREE_MODELS, DL_PROVIDER_ID, dlBillingPortal, dlNotFreeLine, fetchDlMe, renderDlUsage, revokeDlTokens, withoutDlCredentials, type DlMe, type DlRevokeResult } from "../providers/directionally-local.js";
import { dlInviteReport, dlUpgradeStep, type DlScreen } from "../providers/dl-growth.js";
import { copyWithOsc52 } from "../util/osc52.js";
import { endSession } from "../hooks/session-lifecycle.js";
import { ensureCatalogForProvider } from "../models/catalog.js";
import { checkRequestyKey } from "../models/requesty.js";
import type { Mode } from "../mode.js";
import type { SubagentPolicy } from "../intent/subagent-policy.js";
import type { DailyUsage } from "../usage-tracker.js";
import { projectOf } from "../permissions/guardrails.js";
import { undoLatest } from "../permissions/recovery.js";
import { buildAudit } from "../permissions/audit.js";
import {
  carryOverSessionBaseline,
  formatCostReport,
  costNote,
  formatGenerationsSection,
  getCostReport,
  getSessionGenerations,
} from "../usage-tracker.js";
import { listModels, getModelOrInfer, migrateLegacyModelId, vendorOf, isFreeModel, type ModelEntry } from "../models/registry.js";
import { modelProfileId } from "../models/profile.js";
import { validateModelId } from "../agent/client.js";
import { getShellCommand } from "../tools/bash.js";
import {
  createSkill,
  deleteSkill,
  findSkillFile,
  setSkillEnabled,
} from "../skills/manager.js";
import { formatSkillsListing, listInvocableSkills } from "../skills/invoke.js";
import {
  addCheckpoint,
  loadSession,
  type Checkpoint,
} from "../sessions.js";
import {
  type ArtifactStore,
  serializeArtifactStore,
  type SessionState,
} from "../agent/session-state.js";
import { toolsForSession, type ToolExecutor } from "../tools/executor.js";
import type { ToolSpec } from "../tools/registry.js";
import type { McpManager } from "../mcp/manager.js";
import type { LspManager } from "../lsp/manager.js";
import type { MemoryManager } from "../memory/manager.js";
import { formatMigrationPlan } from "../memory/migrate-repo.js";
import type { HooksManager } from "../hooks/manager.js";
import { RECOMMENDED_HOOKS, getRecommendedHook } from "../hooks/recommended.js";
import {
  appendHook,
  setHookEnabled,
  globalSettingsPath,
  projectSettingsPath,
  legacyGlobalSettingsPath,
  legacyProjectSettingsPath,
} from "../hooks/settings.js";
import { HOOK_EVENTS } from "../hooks/types.js";
import { formatPendingReview, pendingProjectConfig, trustPendingProjectConfig, type PendingProjectFile } from "../util/project-config-review.js";
import type { AbortScope } from "../util/abort-scope.js";
import type { CustomCommand } from "../commands/types.js";
import { checkForUpdate, updateNotice } from "../util/update-check.js";
import { getAppVersion } from "../util/version.js";
import {
  detectGitHubRepo,
  mkAssistantId,
  openBrowser,
  rebuildSystemPromptForMode,
} from "./app-helpers.js";
import { resolvePlanForFresh } from "../agent/plan-resolver.js";
import { generateContinuationSummary } from "../agent/continuation-summary.js";
import { withSessionCitation } from "../agent/handoff.js";
import { writeToClipboard } from "../util/clipboard.js";
import type { Task } from "../tools/registry.js";
import type { TraceRecorder } from "../trace/recorder.js";
import type { TurnRecord } from "./use-session-manager.js";
import { launchedByDl, readEnv } from "../util/env.js";
import { BUG_REPORT_EMAIL, BUG_REPORT_LINE, BUG_REPORT_URL } from "./bug-report.js";
import type { FeedbackRequest } from "../feedback.js";
import { accessNotFreeTierLine, type AccessRequestOpen } from "../access-request.js";

type SetEvents = React.Dispatch<React.SetStateAction<ChatEvent[]>>;

export interface SlashContext {
  // App-level
  exit: () => void;
  busy: boolean;
  mkKey: () => string;
  setEvents: SetEvents;

  // Config
  cfg: Cfg | null;
  setCfg: React.Dispatch<React.SetStateAction<Cfg | null>>;
  /** The saved global model, which /model changes only with --default. */
  defaultModelRef?: React.MutableRefObject<string>;

  // Mode / reasoning
  mode: Mode;
  setMode: React.Dispatch<React.SetStateAction<Mode>>;
  setShowReasoning: React.Dispatch<React.SetStateAction<boolean>>;

  // Misc UI state setters
  setUsage: React.Dispatch<React.SetStateAction<Usage | null>>;
  setSessionUsage: React.Dispatch<React.SetStateAction<DailyUsage | null>>;

  // Modal setters
  setShowModelPicker: (v: boolean) => void;
  /** Open the step-by-step provider flow (`/provider`), optionally at one provider. */
  setProviderSetup: (v: { initial?: ProviderId } | null) => void;
  setShowModePicker: (v: boolean) => void;
  setShowInboxModal: (v: boolean) => void;
  setShowLspWizard: (v: boolean) => void;
  setShowCommandList: (v: boolean) => void;
  setCommandWizard: (v: { mode: "create" | "edit"; command?: CustomCommand } | null) => void;
  setCommandPicker: (v: { mode: "edit" | "delete" } | null) => void;
  setShowHooksDashboard: (v: boolean) => void;
  setShowHelpMenu: (v: boolean) => void;
  setShowMemoryPicker: (v: boolean) => void;
  setShowSkillsPicker: (v: boolean) => void;
  /** Re-read the skills the `/` picker offers after /skills changed them (ENG-520). */
  reloadSkills?: () => void;
  setShowShellPicker: (v: boolean) => void;
  setShowChangelogImagePicker: (v: boolean) => void;
  setChangelogImageRepo: React.Dispatch<React.SetStateAction<{ owner: string; name: string } | null>>;

  // Task tracking (for non-turn UI like changelog-image generation)
  setTasks: React.Dispatch<React.SetStateAction<Task[]>>;

  // LSP scope (for /lsp scope)
  lspScope: "project" | "global";
  lspProjectPath: string | null;

  // Async actions exposed by useCallback hooks in App
  resetSession: () => void;
  clearTaskTracking: () => void;
  openResumePicker: () => void | Promise<void>;
  runCompact: () => Promise<void> | void;
  runInit: () => Promise<void> | void;
  initMcp: () => Promise<void> | void;
  initLsp: () => Promise<void> | void;
  ensureSessionId: () => unknown;
  /** Persist the session now (used to write the handoff link immediately). */
  saveSessionSafe?: () => Promise<void>;
  /** Show the project summary and starter tasks now (`/ideas`), even if shown before or turned off. */
  startTour?: (force: boolean) => void;
  /** Open the product tour (`/tour`): the view runs it (ui/product-tour.ts). */
  openProductTour?: () => void;
  /** Send the "continue where it left off" prompt for this summary (`/continue`, the resume offer). */
  continueTask?: (s: WhereYouLeftOff) => void;

  // Refs
  lspManagerRef: React.MutableRefObject<LspManager>;
  mcpManagerRef: React.MutableRefObject<McpManager>;
  hooksManagerRef: React.MutableRefObject<HooksManager>;
  cacheStableRef: React.MutableRefObject<boolean>;
  messagesRef: React.MutableRefObject<ChatMessage[]>;
  flushTimeoutRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>;
  pendingTextRef: React.MutableRefObject<Map<number, { text: string; reasoning: string }>>;
  activeAsstIdRef: React.MutableRefObject<number | null>;
  pendingToolCallsRef: React.MutableRefObject<Map<string, string>>;
  usageRef: React.MutableRefObject<Usage | null>;
  turnCounterRef: React.MutableRefObject<number>;
  responseMetaRef: React.MutableRefObject<ResponseMeta | null>;
  executorRef: React.MutableRefObject<ToolExecutor>;
  mcpToolsRef: React.MutableRefObject<ToolSpec[]>;
  mcpInitRef: React.MutableRefObject<boolean>;
  lspToolsRef: React.MutableRefObject<ToolSpec[]>;
  lspInitRef: React.MutableRefObject<boolean>;
  sessionIdRef: React.MutableRefObject<string | null>;
  /** The session this one continues from after a context handoff. */
  continuedFromRef: React.MutableRefObject<string | null>;
  compactSuggestedRef: React.MutableRefObject<boolean>;
  updateNudgedRef: React.MutableRefObject<boolean>;
  freshSuggestedRef: React.MutableRefObject<boolean>;
  memoryManagerRef: React.MutableRefObject<MemoryManager | null>;
  artifactStoreRef: React.MutableRefObject<ArtifactStore>;
  sessionStateRef: React.MutableRefObject<SessionState>;
  compiledContextRef: React.MutableRefObject<boolean>;
  lastApiErrorRef: React.MutableRefObject<{ httpStatus?: number; code?: number; message: string } | null>;
  activeScopeRef: React.MutableRefObject<AbortScope | null>;
  sessionPlanRef: React.MutableRefObject<string | null>;
  /** Session trace recorder (src/trace); a no-op unless tracing is enabled. */
  traceRef: React.MutableRefObject<TraceRecorder>;
  /** Turns of this session that have ended, oldest first (for /good, /bad, and revert signals). */
  turnHistoryRef: React.MutableRefObject<TurnRecord[]>;
  /** Show a free-tier screen (/upgrade's Pro and top-up choice). */
  openDlScreen?: (screen: DlScreen) => void;
  /** Open `/feedback`'s inputs (the view runs feedback.ts's flow). */
  openFeedback?: (o: FeedbackRequest) => void;
  /** Open `/request`'s inputs (the view runs access-request.ts's flow). */
  openAccessRequest?: (o: AccessRequestOpen) => void;
}

type Handler = (ctx: SlashContext, rest: string[], arg: string) => boolean | Promise<boolean>;

// ── Handlers ─────────────────────────────────────────────────────────────

const handleExit: Handler = (ctx) => {
  void ctx.lspManagerRef.current.stopAll().finally(() => ctx.exit());
  return true;
};

const handleClear: Handler = (ctx) => {
  const { busy, mkKey, setEvents } = ctx;
  if (busy) {
    setEvents((e) => [
      ...e,
      { kind: "info", key: mkKey(), text: "can't /clear while model is running — press Esc to interrupt first" },
    ]);
    return true;
  }
  if (ctx.cacheStableRef.current && ctx.messagesRef.current.length >= 2) {
    ctx.messagesRef.current = [ctx.messagesRef.current[0]!, ctx.messagesRef.current[1]!];
  } else {
    ctx.messagesRef.current = [ctx.messagesRef.current[0]!];
  }
  if (ctx.sessionIdRef.current) void endSession(ctx.sessionIdRef.current, "clear");
  ctx.hooksManagerRef.current.resetFailureCounts();
  ctx.resetSession();
  ctx.executorRef.current.clearArtifacts();
  if (ctx.flushTimeoutRef.current) {
    clearTimeout(ctx.flushTimeoutRef.current);
    ctx.flushTimeoutRef.current = null;
  }
  ctx.pendingTextRef.current.clear();
  ctx.activeAsstIdRef.current = null;
  ctx.pendingToolCallsRef.current.clear();
  ctx.usageRef.current = null;
  ctx.turnCounterRef.current = 0;
  // Finished events are printed once via <Static> and aren't part of Ink's
  // live output, so emptying `events` no longer blanks the screen. Clear the
  // visible screen ourselves; scrollback is left alone on purpose.
  if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
  setEvents([]);
  ctx.setUsage(null);
  ctx.setSessionUsage(null);
  ctx.responseMetaRef.current = null;
  ctx.clearTaskTracking();
  ctx.compactSuggestedRef.current = false;
  ctx.updateNudgedRef.current = false;
  ctx.freshSuggestedRef.current = false;
  ctx.sessionPlanRef.current = null;
  return true;
};

export function executeFreshStart(
  ctx: SlashContext,
  planText: string,
  overrideMode?: Mode,
  opts: { seedMessages?: boolean; continuedFrom?: string } = {},
): { success: boolean } {
  // Capture old session ID before reset so we can carry its cost forward and
  // record the session link (`continuedFrom`) on the new session.
  const oldSessionId = opts.continuedFrom ?? ctx.sessionIdRef.current;
  // The handoff cites the session it continues, so the new session can find
  // the old checkpoint and transcript by id.
  const summary = oldSessionId ? withSessionCitation(planText, oldSessionId) : planText;

  // Reset session (reuse /clear logic)
  if (ctx.cacheStableRef.current && ctx.messagesRef.current.length >= 2) {
    ctx.messagesRef.current = [ctx.messagesRef.current[0]!, ctx.messagesRef.current[1]!];
  } else {
    ctx.messagesRef.current = [ctx.messagesRef.current[0]!];
  }
  ctx.resetSession();
  ctx.executorRef.current.clearArtifacts();
  if (ctx.flushTimeoutRef.current) {
    clearTimeout(ctx.flushTimeoutRef.current);
    ctx.flushTimeoutRef.current = null;
  }
  ctx.pendingTextRef.current.clear();
  ctx.activeAsstIdRef.current = null;
  ctx.pendingToolCallsRef.current.clear();
  ctx.usageRef.current = null;
  ctx.turnCounterRef.current = 0;
  ctx.setEvents([]);
  ctx.setUsage(null);
  ctx.setSessionUsage(null);
  ctx.responseMetaRef.current = null;
  ctx.clearTaskTracking();
  ctx.compactSuggestedRef.current = false;
  ctx.updateNudgedRef.current = false;
  ctx.freshSuggestedRef.current = false;
  ctx.sessionPlanRef.current = null;

  // Rebuild system prompt for the current mode so the agent sees the
  // correct instructions (e.g. auto mode) instead of a stale plan-mode prompt.
  rebuildSystemPromptForMode(
    ctx.messagesRef.current,
    ctx.cacheStableRef.current,
    ctx.cfg?.model ?? DEFAULT_MODEL,
    overrideMode ?? ctx.mode,
    toolsForSession({
      memoryEnabled: ctx.cfg?.memoryEnabled,
      extra: [...ctx.mcpToolsRef.current, ...ctx.lspToolsRef.current],
    }),
    ctx.cfg?.preferPullRequests,
    ctx.cfg?.memoryEnabled,
  );

  // Seed with plan unless the caller will submit it separately (e.g. the
  // Ink plan-complete picker already calls submitRef.current(plan)).
  if (opts.seedMessages !== false) {
    ctx.messagesRef.current.push({ role: "user", content: summary });
  }

  // Force creation of the new session ID and carry over the old cost baseline
  const newSessionId = ctx.ensureSessionId() as string;
  if (oldSessionId) {
    // The link is a required invariant, not best effort: record it on the new
    // session and persist immediately so it exists even if the user exits
    // before the next save.
    ctx.continuedFromRef.current = oldSessionId;
    void ctx.saveSessionSafe?.();
    void carryOverSessionBaseline(oldSessionId, newSessionId).then(() => {
      void getCostReport(newSessionId).then((report) => ctx.setSessionUsage(report.session));
    });
  }

  return writeToClipboard(summary);
}

const handleFresh: Handler = async (ctx) => {
  const { busy, mkKey, setEvents, cfg } = ctx;
  if (busy) {
    setEvents((e) => [
      ...e,
      { kind: "info", key: mkKey(), text: "can't /fresh while model is running — press Esc to interrupt first" },
    ]);
    return true;
  }

  // Mode-aware summary: plan mode uses the captured plan (in-session ref or
  // durable memory topic key); auto/edit/multi-agent produce a handoff document
  // via LLM.
  const summary =
    ctx.mode === "plan"
      ? resolvePlanForFresh({
          mode: ctx.mode,
          messages: ctx.messagesRef.current,
          sessionPlan: ctx.sessionPlanRef.current,
          memoryManager: ctx.memoryManagerRef.current,
          memoryEnabled: tuiMemoryEnabled(cfg),
          repoPath: process.cwd(),
        })
      : await generateContinuationSummary({
          messages: ctx.messagesRef.current,
          mode: ctx.mode,
          ...llmAuthFromConfig(cfg),
          model: plumbingModelOf(cfg),
          memoryManager: ctx.memoryManagerRef.current,
          memoryEnabled: tuiMemoryEnabled(cfg),
        });

  if (!summary) {
    setEvents((e) => [
      ...e,
      { kind: "error", key: mkKey(), text: "No plan or summary found to start fresh with." },
    ]);
    return true;
  }

  const clipResult = executeFreshStart(ctx, summary);

  setEvents((e) => [
    ...e,
    {
      kind: "info",
      key: mkKey(),
      text: clipResult.success
        ? "Summary copied to clipboard. Starting fresh session with continuation context…"
        : "Clipboard unavailable. Starting fresh session with continuation context…",
    },
  ]);

  if (!clipResult.success) {
    setEvents((e) => [
      ...e,
      { kind: "info", key: mkKey(), text: "--- Continuation Context ---\n" + summary },
    ]);
  }

  return true;
};

const handleReasoning: Handler = (ctx) => {
  ctx.setShowReasoning((s) => {
    const next = !s;
    ctx.setEvents((e) => [
      ...e,
      { kind: "info", key: ctx.mkKey(), text: `reasoning: ${next ? "shown" : "hidden"}` },
    ]);
    return next;
  });
  return true;
};

const handleCost: Handler = (ctx, _rest, arg) => {
  const { cfg, setCfg, setEvents, mkKey, sessionIdRef } = ctx;
  if (!cfg) return true;
  if (arg === "on") {
    const next = { ...cfg, costAttribution: true };
    setCfg(next);
    void saveConfig(next).catch(() => {});
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "cost attribution enabled" }]);
    return true;
  }
  if (arg === "verify") {
    const key = activeOpenRouterKey(cfg);
    if (!key) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "cost verify checks against OpenRouter's generation records, so it needs OpenRouter as the active provider" }]);
      return true;
    }
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "checking this session's numbers against OpenRouter's generation records…" }]);
    void import("../cost-verify.js")
      .then(async ({ pickSession, verifySession, formatVerifyReport }) => {
        const session = await pickSession(sessionIdRef.current ?? undefined);
        const text = session
          ? formatVerifyReport(await verifySession(session, key))
          : "No OpenRouter generations recorded for this session yet.";
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
      })
      .catch((err) => {
        setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `cost verify failed: ${(err as Error).message}` }]);
      });
    return true;
  }
  if (arg === "off") {
    const next = { ...cfg, costAttribution: false };
    setCfg(next);
    void saveConfig(next).catch(() => {});
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "cost attribution disabled" }]);
    return true;
  }
  void getCostReport(sessionIdRef.current ?? undefined)
    .then(async (report) => {
      const provider = providerPresetOf(llmAuthFromConfig(cfg));
      const lines = [formatCostReport(report, costNote(provider))];
      const sid = sessionIdRef.current;
      const logs = sid ? await getSessionGenerations(sid).catch(() => []) : [];
      const genSection = formatGenerationsSection(logs);
      if (genSection) lines.push("", genSection);
      if (cfg?.costAttribution) {
        const { getCategoryReportText } = await import("../cost-attribution/tui-report.js");
        const catReport = await getCategoryReportText(sessionIdRef.current ?? undefined);
        if (catReport) {
          lines.push("", "─── Cost by task type ───", catReport);
        }
      }
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: lines.join("\n") }]);
    })
    .catch((err) => {
      setEvents((e) => [
        ...e,
        { kind: "error", key: mkKey(), text: `cost report failed: ${(err as Error).message}` },
      ]);
    });
  return true;
};

const handleShell: Handler = (ctx, _rest, arg) => {
  const { cfg, setCfg, setEvents, mkKey } = ctx;
  if (!cfg) return true;
  if (!arg) {
    ctx.setShowShellPicker(true);
    return true;
  }
  if (arg === "auto" || arg === "bash" || arg === "cmd" || arg === "powershell") {
    const next = { ...cfg, shell: arg === "auto" ? undefined : arg };
    setCfg(next);
    void saveConfig(next).catch(() => {});
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `shell set to ${arg}` }]);
    return true;
  }
  if (arg) {
    // Allow absolute paths as custom shells
    const next = { ...cfg, shell: arg };
    setCfg(next);
    void saveConfig(next).catch(() => {});
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `shell set to ${arg}` }]);
    return true;
  }
  const detected = getShellCommand(cfg.shell);
  setEvents((e) => [
    ...e,
    {
      kind: "info",
      key: mkKey(),
      text: `shell: ${cfg.shell ?? "auto"} (${detected.shell} ${detected.args.join(" ")})`,
    },
  ]);
  return true;
};

/** `/subagents list` and the running section of `/subagents`. */
export function formatRunningSubagents(now = Date.now()): string {
  const workers = workerRegistry.list();
  if (workers.length === 0) return "no subagents running";
  return [
    `${workers.length} subagent${workers.length === 1 ? "" : "s"} running:`,
    ...workers.map((w) => `  #${w.index}  ${formatElapsed(now - w.startedAt)}  ${w.status === "cancelling" ? "(cancelling) " : ""}${oneLine(w.task, 90)}`),
    "cancel one with /subagents cancel <n>, or all with /subagents cancel all — the turn keeps going",
  ].join("\n");
}

/** `/subagents cancel <n>|all`: stop specific workers without interrupting the turn. */
export function cancelSubagents(target: string | undefined): string {
  if (!target) return "usage: /subagents cancel <n>|all";
  if (target.toLowerCase() === "all") {
    const n = workerRegistry.cancelAll();
    return n === 0 ? "no subagents running" : `cancelling ${n} subagent${n === 1 ? "" : "s"}; the turn continues without their results`;
  }
  const ref = target.replace(/^#/, "");
  const cancelled = workerRegistry.cancel(/^\d+$/.test(ref) ? Number(ref) : ref);
  if (!cancelled) return `no running subagent #${ref} (see /subagents list)`;
  return `cancelling subagent #${cancelled.index} (${oneLine(cancelled.task, 60)}); the turn continues`;
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return m > 0 ? `${m}m${String(sec).padStart(2, "0")}s` : `${sec}s`;
}

function oneLine(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

const handleSubagents: Handler = (ctx, rest, arg) => {
  const { cfg, setCfg, setEvents, mkKey, busy } = ctx;
  const policy = arg as SubagentPolicy;
  if (arg === "stats") {
    void readSubagentStats().then((stats) => {
      setEvents((events) => [...events, { kind: "info", key: mkKey(), text: formatSubagentStats(stats) }]);
    });
    return true;
  }
  if (arg === "list" || arg === "ls") {
    setEvents((events) => [...events, { kind: "info", key: mkKey(), text: formatRunningSubagents() }]);
    return true;
  }
  if (arg.startsWith("cancel") || arg.startsWith("stop")) {
    setEvents((events) => [...events, { kind: "info", key: mkKey(), text: cancelSubagents(rest[1]) }]);
    return true;
  }
  if (!arg || arg === "help") {
    setEvents((events) => [...events, {
      kind: "info",
      key: mkKey(),
      text: `${formatRunningSubagents()}\n\nsubagent policy: ${cfg?.subagentPolicy ?? "auto"}\nusage: /subagents off|suggest|auto · /subagents list · /subagents cancel <n>|all · /subagents stats\n\nauto (default) lets the coordinator assess substantial tasks and delegate independent work; it is conditional, not a promise to spawn. suggest surfaces possible opportunities; off disables automatic suggestions. Explicit user instructions still win. Worker calls use normal permission checks and respect spend, concurrency, timeout, and read-only limits. Subagents run in local Hotcell sandboxes: install and start Hotcell and run "hotcell keys add openrouter". They see your current working tree (including uncommitted changes) and are read-only.`,
    }]);
    return true;
  }
  if (busy) {
    setEvents((events) => [...events, { kind: "info", key: mkKey(), text: "can't change /subagents while the agent is working" }]);
    return true;
  }
  if (policy !== "off" && policy !== "suggest" && policy !== "auto") {
    setEvents((events) => [...events, { kind: "error", key: mkKey(), text: "usage: /subagents off|suggest|auto" }]);
    return true;
  }
  if (!cfg) {
    setEvents((events) => [...events, { kind: "error", key: mkKey(), text: "connect a provider (/provider) before changing subagent policy" }]);
    return true;
  }
  const next = { ...cfg, subagentPolicy: policy, subagentPolicyExplicit: true };
  setCfg(next);
  void saveConfig(next).catch(() => {});
  setEvents((events) => [...events, {
    kind: "info",
    key: mkKey(),
    text: `subagent policy set to ${policy}${policy === "auto" ? " (worker tool calls still require permission)" : ""}`,
  }]);
  return true;
};

const handleJev: Handler = async (ctx, rest) => {
  const { cfg, setEvents, mkKey } = ctx;
  const info = (text: string, kind: "info" | "error" = "info") =>
    setEvents((events) => [...events, { kind, key: mkKey(), text }]);
  const setResult = (key: string, event: ChatEvent) =>
    setEvents((events) => events.map((item) => item.key === key ? event : item));
  const subcommand = rest[0]?.toLowerCase() ?? "";
  let args = rest.slice(1).join(" ").trim();
  const noContext = /(?:^|\s)--no-context(?=\s|$)/i.test(args);
  const showContext = /(?:^|\s)--show-context(?=\s|$)/i.test(args);
  args = args.replace(/(?:^|\s)--(?:no-context|show-context)(?=\s|$)/gi, " ").trim();

  if (!subcommand || subcommand === "help") {
    info([
      "Jev returns typed decisions, not free-form reasoning, and does not change /model.",
      "It may send recent chat for explicit references and project metadata/license evidence for current-project questions to OpenRouter.",
      "A short context receipt is shown by default; append --show-context to display the exact excerpts sent.",
      "Append --no-context to send only the question.",
      "Jev does not receive system prompts or tool output, read arbitrary source files, or browse the web.",
      "  /jev yes <question>",
      "  /jev choose <question> --options option-a|option-b|...",
      "  /jev score <question> --scale low|medium|high",
    ].join("\n"));
    return true;
  }
  if (ctx.busy) {
    info("can't run /jev while the agent is working — press Esc to interrupt first", "error");
    return true;
  }

  let question: JevQuestion;
  if (subcommand === "yes") {
    if (!args) {
      info("usage: /jev yes <question>", "error");
      return true;
    }
    question = { kind: "yes", prompt: args };
  } else if (subcommand === "choose" || subcommand === "score") {
    const flag = subcommand === "choose" ? "--options" : "--scale";
    const flagIndex = args.toLowerCase().lastIndexOf(`${flag} `);
    if (flagIndex < 0) {
      info(`usage: /jev ${subcommand} <question> ${flag} option-1|option-2|...`, "error");
      return true;
    }
    const prompt = args.slice(0, flagIndex).trim();
    const values = args.slice(flagIndex + flag.length).trim().split("|").map((item) => item.trim()).filter(Boolean);
    if (!prompt || values.length < 2 || values.length > 12 || new Set(values.map((value) => value.toLowerCase())).size !== values.length) {
      info(`${flag} needs a question and 2–12 distinct, non-empty values separated by |`, "error");
      return true;
    }
    question = subcommand === "choose"
      ? { kind: "choose", prompt, options: values }
      : { kind: "score", prompt, scale: values };
  } else {
    info("unknown Jev question type — use /jev yes, /jev choose, or /jev score", "error");
    return true;
  }

  if (question.prompt.length > 4_000) {
    info("Jev questions must be 4,000 characters or fewer", "error");
    return true;
  }
  // Jev is OpenRouter's Decisions API: only available while OpenRouter is the active provider.
  const apiKey = activeOpenRouterKey(cfg);
  if (!apiKey) {
    info(`/jev uses OpenRouter's Decisions API — switch to OpenRouter (and set a key with /key set, from ${OPENROUTER_KEYS_URL}) to use it`, "error");
    return true;
  }

  const eventKey = mkKey();
  setEvents((events) => [
    ...events,
    { kind: "user", key: mkKey(), text: `/jev ${rest.join(" ")}` },
    { kind: "info", key: eventKey, text: "Jev is evaluating…", pending: true },
  ]);
  try {
    const context = noContext ? [] : await buildJevContext(question.prompt, ctx.messagesRef.current, process.cwd());
    const receipt = formatJevContextReceipt(context, showContext);
    setResult(eventKey, { kind: "info", key: eventKey, text: `Jev is evaluating · ${receipt}`, pending: true });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const answer = await askJev(apiKey, question, { context });
    const presentation = presentJevAnswer(question, answer);
    setResult(eventKey, {
      kind: "jev",
      key: eventKey,
      result: presentation.text,
      probability: presentation.probability,
      tone: presentation.tone,
      receipt,
    });
  } catch (error) {
    setResult(eventKey, {
      kind: "error",
      key: eventKey,
      text: `Jev failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  return true;
};

const handleModel: Handler = (ctx, rest, arg) => {
  const { cfg, setCfg, setEvents, mkKey } = ctx;
  // `/model --default [id]` changes the saved default; everything else is
  // this session only. The flag may appear before or after the id.
  const wantsDefault = rest.some((t) => t.toLowerCase() === "--default");
  const modelArgs = rest.filter((t) => t.toLowerCase() !== "--default");
  const sub = modelArgs[0]?.toLowerCase() ?? "";

  // `/model` with no args → open the picker
  if (!arg) {
    ctx.setShowModelPicker(true);
    return true;
  }

  // `/model list [filter]` → textual list grouped by vendor (tool-capable models only)
  if (sub === "list") {
    const filter = modelArgs.slice(1).join(" ").toLowerCase();
    const all = listModels().filter(
      (m) => m.supports.tools && (!filter || m.id.toLowerCase().includes(filter)),
    );
    const byVendor = new Map<string, ModelEntry[]>();
    for (const m of all) {
      const v = isFreeModel(m) ? "free" : vendorOf(m.id);
      const arr = byVendor.get(v) ?? [];
      arr.push(m);
      byVendor.set(v, arr);
    }
    const lines: string[] = [`available models (current: ${cfg?.model ?? "unknown"}):`];
    for (const [vendor, list] of [...byVendor.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`  ${vendor}:`);
      for (const m of list) {
        const marker = m.id === cfg?.model ? "●" : " ";
        const ctxStr = m.contextWindow >= 1_000_000
          ? `${(m.contextWindow / 1_000_000).toFixed(1)}M`
          : `${Math.round(m.contextWindow / 1_000)}k`;
        const price = isFreeModel(m)
          ? "free"
          : `$${Number(m.pricing.inputPerMtok.toPrecision(4))}/$${Number(m.pricing.outputPerMtok.toPrecision(4))}`;
        lines.push(`    ${marker} ${m.id}  (${ctxStr} ctx, ${price} per Mtok)`);
      }
    }
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: lines.join("\n") }]);
    return true;
  }

  // `/model <id>` → set directly. Ids are checked against the active
  // provider's format: OpenRouter's vendor/model (Cloudflare-era @cf/ ids are
  // translated); anything without whitespace elsewhere (Ollama's
  // "llama3.1:8b", DeepSeek's "deepseek-chat", Requesty policies).
  const provider = providerPresetOf(llmAuthFromConfig(cfg));
  const raw = modelArgs.join(" ").trim();
  // A bare `--default` promotes the current session model to the default.
  const requested = wantsDefault && !raw ? cfg?.model ?? "" : raw;
  const id = provider.id === "openrouter" ? migrateLegacyModelId(requested) : requested;
  try {
    if (provider.id === "openrouter") validateModelId(id);
    else if (!id || /\s/.test(id)) throw new Error("bad model id");
  } catch {
    setEvents((e) => [
      ...e,
      {
        kind: "info",
        key: mkKey(),
        text:
          provider.id === "openrouter"
            ? `invalid model id: ${id} — OpenRouter ids look like vendor/model, e.g. ${DEFAULT_MODEL}`
            : `invalid model id: ${id || "(empty)"} — pick one from /model list`,
      },
    ]);
    return true;
  }
  // Free only: any other model needs the person's own key, so connect a provider for it.
  if (provider.id === "directionally-local" && !DL_FREE_MODELS.some((m) => m.id === id)) {
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `${dlNotFreeLine(id)} Pick a provider for your own key below (or any time with /provider); /model ${DL_FREE_MODEL} keeps you on the free tier.` }]);
    // The whole provider list (OpenRouter, Anthropic, OpenAI and the rest), not one provider chosen for them.
    ctx.setProviderSetup({});
    return true;
  }
  const entry = getModelOrInfer(id);
  const known = listModels().some((m) => m.id === id);
  const profile = modelProfileId(id);
  const profileNote = profile ? ` · profile ${profile}` : "";
  const savedDefault = ctx.defaultModelRef?.current || cfg?.model || id;
  if (wantsDefault && ctx.defaultModelRef) ctx.defaultModelRef.current = id;
  setCfg((prev) => {
    if (!prev) return prev;
    if (wantsDefault) {
      // Explicitly making it the default is the one /model path that writes
      // config; the saved default follows for every later session.
      const updated = pickedModel(prev, id);
      void saveConfig(updated, { explicitModel: true }).catch(() => {});
      return updated;
    }
    // A normal pick belongs to this session (and its session file), never to
    // the global default or another running session.
    return sessionPickedModel(prev, id, savedDefault);
  });
  const scope = wantsDefault ? "now the default for new sessions" : `this session only — default stays ${savedDefault}`;
  const toolsNote = entry.supports.tools ? "" : " ⚠ no tool calling — the agent can't edit files or run commands with this model";
  const prefix = ctx.busy
    ? `model selected: ${id}${profileNote}${known ? "" : ` · not in ${provider.name}'s catalog — check the id with /model list if requests fail`}. The current turn continues with ${cfg?.model ?? "the current model"}; your next message will use ${id} (${scope}). Conversation history is kept.`
    : `model switched: ${cfg?.model ? `${cfg.model} → ` : ""}${id}${profileNote}${known ? "" : ` · not in ${provider.name}'s catalog — check the id with /model list if requests fail`} (${scope}). Your next message will use this model; conversation history is kept.`;
  setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `${prefix}${toolsNote}` }]);
  return true;
};

/**
 * /settings — feature toggles. `/settings` lists them; `/settings <name> on|off`
 * flips one and persists it to the config file.
 */
const SETTINGS: Record<string, { key: "modesEnabled" | "postEditDiagnostics" | "projectTour" | "refocusTerminal" | "prFooter" | "inviteTip" | "starTip"; describe: string }> = {
  modes: {
    key: "modesEnabled",
    describe: "plan / edit / auto permission modes (off: every turn runs in auto)",
  },
  diagnostics: {
    key: "postEditDiagnostics",
    describe: "append LSP/syntax diagnostics to edit and write results",
  },
  ideas: {
    key: "projectTour",
    describe: "project summary and three starter tasks on a repository's first session (off by default; /ideas any time)",
  },
  refocus: {
    key: "refocusTerminal",
    describe: "macOS: bring this terminal back to the front after a browser sign-in",
  },
  "pr-footer": {
    key: "prFooter",
    describe: "end pull requests the agent opens with \"Opened with dl, a free coding agent.\"",
  },
  "invite-tip": {
    key: "inviteTip",
    describe: "free tier: one line with your invite link after your first opened PR or passing tests",
  },
  "star-tip": {
    key: "starTip",
    describe: "one line asking for a GitHub star after a win, once you've used it on 3+ days (shown once)",
  },
};

const handleSettings: Handler = (ctx, rest) => {
  const { cfg, setCfg, setEvents, mkKey } = ctx;
  const info = (text: string) => setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
  if (!cfg) return true;
  const name = rest[0]?.toLowerCase();
  const value = rest[1]?.toLowerCase();
  if (!name) {
    const lines = ["settings (change with /settings <name> on|off):"];
    for (const [n, s] of Object.entries(SETTINGS)) {
      // prFooter, inviteTip and starTip are on unless set to false.
      const on = s.key === "prFooter" || s.key === "inviteTip" || s.key === "starTip" ? cfg[s.key] !== false : !!cfg[s.key];
      lines.push(`  ${n.padEnd(10)} ${on ? "on " : "off"}  ${s.describe}`);
    }
    info(lines.join("\n"));
    return true;
  }
  const setting = SETTINGS[name];
  if (!setting || (value !== "on" && value !== "off")) {
    info(`usage: /settings ${Object.keys(SETTINGS).join("|")} on|off`);
    return true;
  }
  const on = value === "on";
  setCfg((prev) => (prev ? { ...prev, [setting.key]: on } : prev));
  void patchPersistedConfig({ [setting.key]: on }).catch(() => undefined);
  if (setting.key === "modesEnabled") {
    info(
      on
        ? "modes on — now in edit (prompts before mutating tools). Shift+Tab cycles edit → plan → auto; /mode switches directly."
        : "modes off — every turn runs in auto.",
    );
  } else {
    info(`${name} ${on ? "on" : "off"}`);
  }
  return true;
};

/** /ideas — the project summary and three starter tasks. */
const handleIdeas: Handler = (ctx) => {
  if (ctx.startTour) ctx.startTour(true);
  else ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text: "/ideas isn't available in this session." }]);
  return true;
};

/** /tour — a step-by-step tour of what's different about dl (ui/product-tour.ts). */
const handleTour: Handler = (ctx) => {
  if (ctx.openProductTour) ctx.openProductTour();
  else ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text: "/tour isn't available in this session." }]);
  return true;
};

/** /key — show, replace or clear the active provider's API key. */
const handleKey: Handler = async (ctx, rest) => {
  const { cfg, setCfg, setEvents, mkKey } = ctx;
  const info = (text: string, kind: "info" | "error" = "info") =>
    setEvents((e) => [...e, { kind, key: mkKey(), text }]);
  const sub = rest[0]?.toLowerCase() ?? "";
  const active = resolveActiveProvider(cfg);
  const { id, preset } = active;
  const envVar = preset.apiKeyEnv.find((n) => process.env[n]?.trim());
  const keysUrl = id === "openrouter" ? OPENROUTER_KEYS_URL : preset.keysUrl;

  if (sub === "set") {
    const candidate = rest.slice(1).join("").trim();
    if (!candidate) {
      info(`usage: /key set <key>  (${preset.name}${keysUrl ? ` — create a key at ${keysUrl}` : ""})`);
      return true;
    }
    if (!looksLikeProviderKey(id, candidate)) {
      info(id === "openrouter" ? "that doesn't look like an OpenRouter key — they start with sk-or-" : "that doesn't look like an API key", "error");
      return true;
    }
    info(`checking key with ${preset.name}…`);
    const res = await checkProviderKey(id, candidate, active.baseUrl);
    if (!res.ok) {
      info(res.reason === "invalid" ? `${preset.name} rejected that key — nothing was saved` : `couldn't verify the key: ${res.message}`, "error");
      return true;
    }
    await saveProviderKey(id, candidate);
    const next = await loadConfig();
    if (next) setCfg(next);
    info(`${preset.name} key saved to ${configPath()}` + (envVar ? ` — note: ${envVar} in your environment still takes precedence` : ""));
    return true;
  }

  if (sub === "clear") {
    await saveProviderKey(id, undefined);
    info(
      envVar
        ? `removed the ${preset.name} key from the config file (the one in ${envVar} is still used)`
        : `${preset.name} key removed — autopilot will ask for one on next launch`,
    );
    return true;
  }

  if (!active.apiKey) {
    info(
      preset.keyRequired
        ? `no ${preset.name} key configured — run /key set <key>${keysUrl ? ` (create one at ${keysUrl})` : ""}`
        : `${preset.name} needs no key${active.baseUrl ? ` (${active.baseUrl})` : ""}`,
    );
    return true;
  }
  const key = active.apiKey;
  const masked = `${key.slice(0, 8)}…${key.slice(-4)}`;
  const source = envVar ? "environment" : "config file";
  if (id === "openrouter") {
    // OpenRouter reports label, spend and remaining credit for a key.
    const res = await checkOpenRouterKey(key);
    if (!res.ok) {
      info(`OpenRouter key ${masked} (${source}): ${res.message}`, "error");
      return true;
    }
    const parts = [`OpenRouter key ${masked} (${source})`];
    if (res.info.label) parts.push(`label: ${res.info.label}`);
    if (typeof res.info.usage === "number") parts.push(`spent: $${res.info.usage.toFixed(2)}`);
    if (typeof res.info.limitRemaining === "number") parts.push(`credit left: $${res.info.limitRemaining.toFixed(2)}`);
    if (res.info.isFreeTier) parts.push("free tier (free models only)");
    info(parts.join(" · "));
    return true;
  }
  const res = await checkProviderKey(id, key, active.baseUrl);
  info(res.ok ? `${preset.name} key ${masked} (${source}) · valid` : `${preset.name} key ${masked} (${source}): ${res.message}`, res.ok ? "info" : "error");
  return true;
};

/** /provider — list providers, or switch: /provider <id> [key]. */
const handleProvider: Handler = async (ctx, rest) => {
  const { cfg, setCfg, setEvents, mkKey } = ctx;
  const info = (text: string, kind: "info" | "error" = "info") =>
    setEvents((e) => [...e, { kind, key: mkKey(), text }]);
  const target = rest[0]?.toLowerCase();
  // `/provider` and `/provider <id>`: the step-by-step flow (searchable list,
  // sign-in or a masked key, then a model). Keys never go through the transcript.
  if (!target) {
    ctx.setProviderSetup({});
    return true;
  }
  if (isProviderId(target) && rest.length === 1) {
    ctx.setProviderSetup({ initial: target });
    return true;
  }
  if (target === "list") {
    const lines = ["providers (switch with /provider <id> [key]):"];
    for (const r of providerStatus(cfg)) {
      const key = r.key === null ? "no key" : r.key === "not needed" ? "no key needed" : `key in ${r.key}`;
      lines.push(`  ${r.active ? "›" : " "} ${r.id.padEnd(11)} ${r.name}${r.active ? " (active)" : ""} · ${key}`);
    }
    info(lines.join("\n"));
    return true;
  }
  if (!isProviderId(target)) {
    info(`unknown provider "${target}" — /provider lists them`, "error");
    return true;
  }
  const preset = getPreset(target);
  const keyArg = rest.slice(1).join("").trim();
  if (keyArg) {
    info(`checking key with ${preset.name}…`);
    const res = await checkProviderKey(target, keyArg, cfg?.providers?.[target]?.baseUrl);
    if (!res.ok) {
      info(`${preset.name}: ${res.message} — nothing was changed`, "error");
      return true;
    }
    await saveProviderKey(target, keyArg);
  } else if (target === "custom" ? !(cfg?.baseUrl || readEnv("BASE_URL")) : preset.keyRequired && !resolveProviderKey(target, cfg)) {
    info(
      target === "custom"
        ? "set the endpoint first: AUTOPILOT_BASE_URL, or `baseUrl` (and `apiKey`) in config"
        : target === "copilot"
          ? "sign in to GitHub Copilot first: run `autopilot auth copilot` in a terminal (GitHub device login), then /provider copilot"
          : `no ${preset.name} key — run /provider ${target} <key>${preset.apiKeyEnv[0] ? ` or set ${preset.apiKeyEnv[0]}` : ""}${preset.keysUrl ? ` (create one at ${preset.keysUrl})` : ""}`,
      "error",
    );
    return true;
  } else if (!preset.keyRequired && target !== "custom") {
    const reach = await checkProviderKey(target, resolveProviderKey(target, cfg), cfg?.providers?.[target]?.baseUrl);
    if (!reach.ok) {
      info(`${reach.message} — staying on ${resolveActiveProvider(cfg).preset.name}`, "error");
      return true;
    }
  }
  await switchProvider(cfg, target);
  const next = await loadConfig();
  if (!next) {
    info(`couldn't load the config after switching to ${preset.name}`, "error");
    return true;
  }
  await ensureCatalogForProvider(llmAuthFromConfig(next));
  setCfg(next);
  info(switchedMessage(next, target));
  return true;
};
/** Plan/edit/auto modes are feature-flagged (cfg.modesEnabled, off by default).
 *  Returns false — after telling the user how to turn them on — when off. */
function modesGate(ctx: SlashContext): boolean {
  if (ctx.cfg?.modesEnabled) return true;
  ctx.setEvents((e) => [
    ...e,
    {
      kind: "info",
      key: ctx.mkKey(),
      text: "Modes are off — every turn runs in auto. Turn plan/edit/auto modes on with  /settings modes on",
    },
  ]);
  return false;
}

const handleMode: Handler = (ctx, _rest, arg) => {
  if (!modesGate(ctx)) return true;
  const { setEvents, mkKey, mode } = ctx;
  if (!arg) {
    ctx.setShowModePicker(true);
    return true;
  }
  if (arg === "edit" || arg === "plan" || arg === "auto") {
    const prevMode = mode;
    ctx.setMode(arg);
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `mode: ${arg}` }]);
    // Nudge about /fresh when switching from plan to auto/edit with heavy context
    if (prevMode === "plan" && (arg === "auto" || arg === "edit")) {
      const nonSystemCount = ctx.messagesRef.current.filter((m) => m.role !== "system").length;
      if (nonSystemCount > 10) {
        setEvents((e) => [
          ...e,
          { kind: "info", key: mkKey(), text: "Tip: you have extensive planning context. Run `/fresh` to start clean with just the plan." },
        ]);
      }
    }
    return true;
  }
  setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /mode edit|plan|auto" }]);
  return true;
};

const handlePlan: Handler = (ctx) => {
  if (!modesGate(ctx)) return true;
  ctx.setMode("plan");
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text: "mode: plan" }]);
  return true;
};

const handleAuto: Handler = (ctx) => {
  if (!modesGate(ctx)) return true;
  ctx.setMode("auto");
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text: "mode: auto" }]);
  return true;
};

const handleEdit: Handler = (ctx) => {
  if (!modesGate(ctx)) return true;
  ctx.setMode("edit");
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text: "mode: edit" }]);
  return true;
};

const handleSkills: Handler = (ctx, rest) => {
  const { setEvents, mkKey } = ctx;
  const sub = rest[0]?.toLowerCase() ?? "";
  const subRest = rest.slice(1).join(" ").trim();

  // Bare `/skills` and `/skills list` print the skills with the name to type
  // for each (ENG-520). `/skills menu` keeps the old management picker.
  if (sub === "" || sub === "list") {
    void listInvocableSkills(process.cwd())
      .then((skills) => {
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: formatSkillsListing(skills) }]);
      })
      .catch((err) => {
        setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `failed to list skills: ${(err as Error).message}` }]);
      });
    return true;
  }

  if (sub === "menu") {
    ctx.setShowSkillsPicker(true);
    return true;
  }

  if (sub === "add") {
    const name = subRest.trim();
    if (!name) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /skills add <name>" }]);
      return true;
    }
    void createSkill({ name, scope: "project", cwd: process.cwd() })
      .then((result) => {
        ctx.reloadSkills?.();
        setEvents((e) => [
          ...e,
          { kind: "info", key: mkKey(), text: `created skill '${name}' → ${result.filepath}` },
          { kind: "info", key: mkKey(), text: `edit the file to add your instructions` },
        ]);
      })
      .catch((err) => {
        setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `failed to create skill: ${(err as Error).message}` }]);
      });
    return true;
  }

  if (sub === "edit") {
    const name = subRest.trim();
    if (!name) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /skills edit <name>" }]);
      return true;
    }
    void findSkillFile(name, process.cwd())
      .then((filepath) => {
        if (!filepath) {
          setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `skill '${name}' not found` }]);
          return;
        }
        setEvents((e) => [
          ...e,
          { kind: "info", key: mkKey(), text: `skill '${name}' → ${filepath}` },
          { kind: "info", key: mkKey(), text: `open it in your editor to make changes` },
        ]);
      })
      .catch((err) => {
        setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `failed to find skill: ${(err as Error).message}` }]);
      });
    return true;
  }

  if (sub === "delete") {
    const name = subRest.trim();
    if (!name) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /skills delete <name>" }]);
      return true;
    }
    void deleteSkill(name, process.cwd())
      .then((result) => {
        ctx.reloadSkills?.();
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `deleted skill '${name}' (${result.filepath})` }]);
      })
      .catch((err) => {
        setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `failed to delete skill: ${(err as Error).message}` }]);
      });
    return true;
  }

  if (sub === "enable") {
    const name = subRest.trim();
    if (!name) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /skills enable <name>" }]);
      return true;
    }
    void setSkillEnabled(name, true, process.cwd())
      .then((result) => {
        ctx.reloadSkills?.();
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `enabled skill '${name}' (${result.filepath})` }]);
      })
      .catch((err) => {
        setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `failed to enable skill: ${(err as Error).message}` }]);
      });
    return true;
  }

  if (sub === "disable") {
    const name = subRest.trim();
    if (!name) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /skills disable <name>" }]);
      return true;
    }
    void setSkillEnabled(name, false, process.cwd())
      .then((result) => {
        ctx.reloadSkills?.();
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `disabled skill '${name}' (${result.filepath})` }]);
      })
      .catch((err) => {
        setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `failed to disable skill: ${(err as Error).message}` }]);
      });
    return true;
  }

  setEvents((e) => [
    ...e,
    {
      kind: "info",
      key: mkKey(),
      text: "usage: /skills [list|menu] | add <name> | edit <name> | delete <name> | enable <name> | disable <name>",
    },
  ]);
  return true;
};

const MEMORY_USAGE = "usage: /memory [on|off|menu|clear|doctor|migrate-repo <old> <new>|export [path]|delete <id>|search <query>]";

/** One-line vector-recall status shared by `/memory` stats and `/memory doctor`. */
function memoryVectorLine(vec: { model: string | null; provider: string; current: number; stale: number }): string {
  return vec.model
    ? `vector recall: ${vec.model} via ${vec.provider} — ${vec.current} indexed` +
        (vec.stale > 0 ? `, ${vec.stale} waiting to be (re-)embedded (100 per startup)` : "")
    : `vector recall: off — ${vec.provider} has no embeddings API; recall uses text and topic keys. ` +
        `Set memoryEmbeddingModel, or embeddingProvider to a provider with embeddings.`;
}

const handleMemory: Handler = (ctx, rest, arg) => {
  const { cfg, setCfg, setEvents, mkKey, memoryManagerRef } = ctx;
  if (!cfg) return true;

  // Toggle. Rebuilds the system prompt so the memory bullet and the
  // advertised tool list match the new setting immediately (#1077).
  if (arg === "on" || arg === "off") {
    const enabled = arg === "on";
    const next = { ...cfg, memoryEnabled: enabled };
    setCfg(next);
    void saveConfig(next).catch(() => {});
    rebuildSystemPromptForMode(
      ctx.messagesRef.current,
      ctx.cacheStableRef.current,
      next.model ?? DEFAULT_MODEL,
      ctx.mode,
      toolsForSession({ memoryEnabled: enabled, extra: [...ctx.mcpToolsRef.current, ...ctx.lspToolsRef.current] }),
      next.preferPullRequests,
      enabled,
    );
    setEvents((e) => [...e, { kind: "memory", key: mkKey(), text: enabled ? "memory enabled" : "memory disabled" }]);
    return true;
  }

  if (arg === "menu") {
    ctx.setShowMemoryPicker(true);
    return true;
  }

  if (cfg.memoryEnabled === false) {
    setEvents((e) => [
      ...e,
      { kind: "info", key: mkKey(), text: "memory is disabled. Use /memory on to enable it, or set AUTOPILOT_MEMORY_ENABLED=1" },
    ]);
    return true;
  }

  const manager = memoryManagerRef.current;

  if (arg === "clear") {
    const cleared = manager?.clearRepo(process.cwd()) ?? 0;
    setEvents((e) => [...e, { kind: "memory", key: mkKey(), text: `cleared ${cleared} memories for this repo` }]);
    return true;
  }
  if (arg === "doctor") {
    if (!manager) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "memory manager not initialized" }]);
      return true;
    }
    try {
      // Health, recall hit rate and noise ratio (#1077) …
      const report = manager.doctor(process.cwd());
      if (!report) {
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "memory manager not initialized" }]);
        return true;
      }
      const pct = (n: number) => `${Math.round(n * 100)}%`;
      const lines = [
        `health: ${report.open ? "ok" : "closed"} · ${report.dbPath} (${Math.round(report.dbSizeBytes / 1024)} KB)`,
        `memories: ${report.live} live for this repo` +
          ` (fact ${report.byCategory.fact}, event ${report.byCategory.event}, instruction ${report.byCategory.instruction}, task ${report.byCategory.task}, preference ${report.byCategory.preference})`,
        `last write: ${report.lastCreatedAt ? new Date(report.lastCreatedAt).toISOString() : "never"}` +
          ` · last cleanup: ${report.lastCleanupAt ? new Date(report.lastCleanupAt).toISOString() : "never"}`,
        memoryVectorLine(report.embedding),
        report.recalls.total > 0
          ? `recall hit rate: ${report.recalls.hits}/${report.recalls.total} (${pct(report.recalls.hitRate ?? 0)}) returned at least one memory`
          : "recall hit rate: no recalls recorded yet",
        report.noise.ratio !== null
          ? `noise ratio: ${report.noise.lowImportance}/${report.live} low-importance (≤2) (${pct(report.noise.ratio)})`
          : "noise ratio: n/a (no live memories)",
        "",
        // … plus the orphaned repo_path candidates after a repo move/rename (#1105).
        manager.doctorReport(process.cwd()),
      ];
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: lines.join("\n") }]);
    } catch (err) {
      setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `memory doctor failed: ${(err as Error).message}` }]);
    }
    return true;
  }
  if (arg === "migrate-repo" || arg.startsWith("migrate-repo ")) {
    // `arg` is lowercased by the dispatcher; parse the original-case tokens.
    const tokens = rest.slice(1);
    const flags = new Set(tokens.filter((t) => t.startsWith("--")).map((t) => t.toLowerCase()));
    const paths = tokens.filter((t) => !t.startsWith("--"));
    const usage = "usage: /memory migrate-repo <old-path> <new-path> [--apply] [--merge]";
    const mgr = memoryManagerRef.current;
    if (paths.length !== 2 || !mgr) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: paths.length !== 2 ? usage : "memory manager not initialized" }]);
      return true;
    }
    try {
      const plan = mgr.migrateRepo(paths[0]!, paths[1]!, {
        apply: flags.has("--apply"),
        merge: flags.has("--merge"),
      });
      const kind = plan.blocked ? "error" : "memory";
      setEvents((e) => [...e, { kind, key: mkKey(), text: formatMigrationPlan(plan) }]);
    } catch (err) {
      setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `${(err as Error).message}\n${usage}` }]);
    }
    return true;
  }

  if (arg === "export" || arg.startsWith("export ")) {
    if (!manager) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "memory manager not initialized" }]);
      return true;
    }
    const explicit = rest.slice(1).join(" ").trim();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const target = explicit || join(process.cwd(), `autopilot-memory-export-${stamp}.json`);
    void (async () => {
      const memories = manager.list();
      const payload = {
        exportedAt: new Date().toISOString(),
        dbPath: manager.doctor(process.cwd())?.dbPath ?? null,
        count: memories.length,
        memories,
      };
      await writeFile(target, JSON.stringify(payload, null, 2), "utf8");
      setEvents((e) => [
        ...e,
        { kind: "memory", key: mkKey(), text: `exported ${memories.length} memories to ${target}` },
      ]);
    })().catch((err) => {
      setEvents((e) => [...e, { kind: "error", key: mkKey(), text: `memory export failed: ${(err as Error).message}` }]);
    });
    return true;
  }

  if (arg.startsWith("delete ")) {
    const id = rest.slice(1).join(" ").trim();
    if (!id) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /memory delete <id>" }]);
      return true;
    }
    const removed = manager?.remove(id) ?? false;
    setEvents((e) => [
      ...e,
      removed
        ? { kind: "memory", key: mkKey(), text: `deleted memory ${id}` }
        : { kind: "info", key: mkKey(), text: `memory ${id} not found (try /memory search <query> to list ids)` },
    ]);
    return true;
  }

  if (arg.startsWith("search ")) {
    const query = rest.slice(1).join(" ").trim();
    if (!query) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /memory search <query>" }]);
      return true;
    }
    void manager?.recall({ text: query, repoPath: process.cwd(), limit: 10 }).then((results) => {
      if (results.length === 0) {
        setEvents((es) => [...es, { kind: "info", key: mkKey(), text: "no memories found" }]);
      } else {
        const lines = results.map(
          (r) => `  [${r.memory.category}] ${r.memory.content} (score: ${r.combinedScore.toFixed(2)}, id: ${r.memory.id})`,
        );
        setEvents((es) => [...es, { kind: "info", key: mkKey(), text: `memories:\n${lines.join("\n")}` }]);
      }
    });
    return true;
  }

  if (arg && arg !== "stats") {
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: MEMORY_USAGE }]);
    return true;
  }

  // `/memory` (or `/memory stats`): repo-scoped stats for the current repo (#1077).
  const stats = manager?.getStats(process.cwd());
  if (stats) {
    const sizeKb = Math.round(stats.dbSizeBytes / 1024);
    const lines = [
      `this repo: ${stats.totalCount} memories (db ${sizeKb} KB)`,
      `  fact: ${stats.byCategory.fact}, event: ${stats.byCategory.event}, instruction: ${stats.byCategory.instruction}`,
      `  task: ${stats.byCategory.task}, preference: ${stats.byCategory.preference}`,
      `last write: ${stats.lastCreatedAt ? new Date(stats.lastCreatedAt).toISOString() : "never"}`,
      `last cleanup: ${stats.lastCleanupAt ? new Date(stats.lastCleanupAt).toISOString() : "never"}`,
    ];
    const vec = manager?.embeddingStatus(process.cwd());
    if (vec) {
      lines.push(memoryVectorLine(vec));
    }
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: lines.join("\n") }]);
  } else {
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "memory manager not initialized" }]);
  }
  return true;
};

/** `/status`: where the current request stands (ui/resume-summary.ts), from the history, no model call. */
const handleStatus: Handler = (ctx) => {
  const { setEvents, mkKey } = ctx;
  const s = buildWhereYouLeftOff(ctx.messagesRef.current, { running: ctx.busy });
  const text = !s
    ? "Nothing to report yet: no request in this conversation."
    : formatWhereYouLeftOff(s, {
        heading: ctx.busy ? "Status: working" : s.stoppedMidTask ? "Status: stopped mid-task (/continue picks it up)" : "Status: last request finished",
      });
  setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
  return true;
};

/** `/continue`: pick up a request that stopped mid-task, with the summary as context. */
const handleContinue: Handler = (ctx) => {
  const { setEvents, mkKey } = ctx;
  if (ctx.busy) {
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "A turn is running; /continue is for picking up a request that stopped." }]);
    return true;
  }
  const s = buildWhereYouLeftOff(ctx.messagesRef.current);
  if (!s || !s.stoppedMidTask || !ctx.continueTask) {
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "Nothing to continue: the last request finished. /status shows what it did." }]);
    return true;
  }
  ctx.continueTask(s);
  return true;
};

const handleResume: Handler = (ctx) => {
  void ctx.openResumePicker();
  return true;
};

const handleCheckpoint: Handler = (ctx, rest, arg) => {
  const { setEvents, mkKey, sessionIdRef } = ctx;

  // `/checkpoint list` → list checkpoints (replaces old `/checkpoints`)
  if (arg === "list") {
    const currentId = sessionIdRef.current;
    if (!currentId) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "no active session" }]);
      return true;
    }
    void (async () => {
      try {
        const { sessionsDir } = await import("../sessions.js");
        const file = await loadSession(join(sessionsDir(), `${currentId}.json`));
        const cps = file.checkpoints ?? [];
        if (cps.length === 0) {
          setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "no checkpoints in this session" }]);
          return;
        }
        const lines = [
          "checkpoints:",
          ...cps.map(
            (cp, i) =>
              `  ${i + 1}. "${cp.label}" — turn ${cp.turnIndex} · ${new Date(cp.timestamp).toLocaleString(undefined, {
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}`,
          ),
        ];
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: lines.join("\n") }]);
      } catch (e) {
        setEvents((es) => [
          ...es,
          { kind: "error", key: mkKey(), text: `failed to list checkpoints: ${(e as Error).message}` },
        ]);
      }
    })();
    return true;
  }

  const label = rest.join(" ").trim() || `checkpoint ${new Date().toLocaleString()}`;
  const turnIndex = ctx.messagesRef.current.length;
  if (turnIndex === 0) {
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "nothing to checkpoint yet" }]);
    return true;
  }
  const cp: Checkpoint = {
    id: `cp_${Date.now()}`,
    label,
    turnIndex,
    timestamp: new Date().toISOString(),
    sessionState: ctx.compiledContextRef.current ? ctx.sessionStateRef.current : undefined,
    artifactStore: serializeArtifactStore(ctx.artifactStoreRef.current),
  };
  void (async () => {
    try {
      ctx.ensureSessionId();
      const { sessionsDir } = await import("../sessions.js");
      const filePath = join(sessionsDir(), `${ctx.sessionIdRef.current}.json`);
      await addCheckpoint(filePath, cp);
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `checkpoint saved: "${label}"` }]);
    } catch (e) {
      setEvents((es) => [
        ...es,
        { kind: "error", key: mkKey(), text: `checkpoint failed: ${(e as Error).message}` },
      ]);
    }
  })();
  return true;
};

const handleCompact: Handler = (ctx) => {
  void ctx.runCompact();
  return true;
};

const handleInit: Handler = (ctx) => {
  void ctx.runInit();
  return true;
};

const handleUpdate: Handler = (ctx, _rest, arg) => {
  const { setEvents, mkKey } = ctx;
  if (arg === "camouflage") {
    setEvents((e) => [
      ...e,
      {
        kind: "info",
        key: mkKey(),
        text: launchedByDl()
          ? "The Camouflage renderer ships with dl; updating dl updates it."
          : "The Camouflage renderer ships with autopilot; updating autopilot updates it.",
      },
    ]);
    return true;
  }
  void checkForUpdate(true).then((result) => {
    for (const text of updateNotice(result, { explicit: true })) setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
  });
  return true;
};

const handleSetupImport: Handler = (ctx) => {
  const text = setupImportReport(process.cwd(), { configuredMcp: Object.keys(ctx.cfg?.mcpServers ?? {}) });
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text }]);
  return true;
};

const handleMcp: Handler = (ctx, _rest, arg) => {
  const { setEvents, mkKey, busy } = ctx;
  if (arg === "list") {
    const servers = ctx.mcpManagerRef.current.listServers();
    const imported = importedMcpListLines();
    if (imported.length > 0) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "From your other coding agents:\n" + imported.join("\n") }]);
    }
    if (servers.length === 0 && imported.length > 0) return true;
    if (servers.length === 0) {
      setEvents((e) => [
        ...e,
        { kind: "info", key: mkKey(), text: "no MCP servers connected — add them to ~/.config/autopilot/config.json" },
      ]);
    } else {
      const lines = servers.map((s) => `  ${s.name} (${s.type}) — ${s.toolCount} tool${s.toolCount === 1 ? "" : "s"}`);
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "MCP servers:\n" + lines.join("\n") }]);
    }
    return true;
  }
  if (arg.startsWith("approve ")) {
    const name = arg.slice("approve ".length).trim();
    const line = name ? approveServerByName(name) : "usage: /mcp approve <name>";
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: line }]);
    return true;
  }
  if (arg === "reload") {
    if (busy) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "can't /mcp reload while model is running" }]);
      return true;
    }
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "reloading MCP servers..." }]);
    for (const tool of ctx.mcpToolsRef.current) {
      ctx.executorRef.current.unregister(tool.name);
    }
    ctx.mcpToolsRef.current = [];
    ctx.mcpInitRef.current = false;
    void ctx.initMcp();
    return true;
  }
  setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /mcp list | reload | approve <name>" }]);
  return true;
};

const handleLsp: Handler = (ctx, _rest, arg) => {
  const { setEvents, mkKey, busy, lspScope, lspProjectPath } = ctx;
  if (arg === "list") {
    const servers = ctx.lspManagerRef.current.listActive();
    const scopeLine =
      lspScope === "project" && lspProjectPath ? ` (project: ${lspProjectPath})` : " (global config)";
    if (servers.length === 0) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `no LSP servers active${scopeLine}` }]);
    } else {
      const lines = servers.map(
        (s) => `  ${s.id} (${s.rootUri}) — ${s.state}, ${s.toolCount} tool${s.toolCount === 1 ? "" : "s"}`,
      );
      setEvents((e) => [
        ...e,
        { kind: "info", key: mkKey(), text: `LSP servers${scopeLine}:\n` + lines.join("\n") },
      ]);
    }
    return true;
  }
  if (arg === "reload") {
    if (busy) {
      setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "can't /lsp reload while model is running" }]);
      return true;
    }
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "reloading LSP servers..." }]);
    for (const tool of ctx.lspToolsRef.current) {
      ctx.executorRef.current.unregister(tool.name);
    }
    ctx.lspToolsRef.current = [];
    ctx.lspInitRef.current = false;
    void Promise.resolve(ctx.initLsp()).catch((e) => {
      setEvents((es) => [
        ...es,
        { kind: "error", key: mkKey(), text: `LSP reload failed: ${(e as Error).message}` },
      ]);
    });
    return true;
  }
  if (arg === "scope") {
    const scopeText =
      lspScope === "project" && lspProjectPath
        ? `project scope: ${lspProjectPath}`
        : "global scope: ~/.config/autopilot/config.json";
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: scopeText }]);
    return true;
  }
  if (arg === "config" || arg === "") {
    ctx.setShowLspWizard(true);
    return true;
  }
  setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /lsp list | reload | scope | config" }]);
  return true;
};

/**
 * `/trust` lists the project hook and LSP settings that were not loaded
 * because they are untrusted, with every command they would run.
 * `/trust yes` trusts exactly those files' current content and reloads hooks.
 */
const handleTrust: Handler = (ctx, _rest, arg) => {
  const { setEvents, mkKey } = ctx;
  const cwd = process.cwd();
  const info = (text: string) => setEvents((e) => [...e, { kind: "info", key: mkKey(), text }]);
  const pending = pendingProjectConfig(cwd);
  if (pending.length === 0) {
    info("Nothing to trust: this project has no untrusted hooks or LSP servers.");
    return true;
  }
  if (arg === "yes") {
    let trusted: PendingProjectFile[];
    try {
      trusted = trustPendingProjectConfig(cwd);
    } catch (e) {
      setEvents((es) => [...es, { kind: "error", key: mkKey(), text: `could not save trust: ${(e as Error).message}` }]);
      return true;
    }
    ctx.hooksManagerRef.current.reload();
    const lsp = trusted.some((p) => p.kind === "lsp");
    info(
      `Trusted ${trusted.map((p) => p.path).join(", ")}. Project hooks are active now` +
        (lsp ? "; restart autopilot to start the project's LSP servers." : "."),
    );
    return true;
  }
  info(
    `These project files run commands on this machine and are not trusted:\n${formatPendingReview(pending)}\n` +
      "Only trust them if you trust this repository. Type /trust yes to trust exactly this content; any later change needs review again.",
  );
  return true;
};

const handleHooks: Handler = (ctx, rest, arg) => {
  const { setEvents, mkKey } = ctx;
  const cwd = process.cwd();

  // M6.1: `/hooks` (no args) opens the interactive dashboard. Typing
  // `/hooks list` keeps the old text-dump behavior for users who
  // prefer that.
  if (arg === "") {
    ctx.setShowHooksDashboard(true);
    return true;
  }

  if (arg === "list") {
    const lines: string[] = [];
    let any = false;
    for (const ev of HOOK_EVENTS) {
      const hooks = ctx.hooksManagerRef.current.hooksFor(ev);
      if (hooks.length === 0) continue;
      any = true;
      lines.push(`${ev}:`);
      for (const h of hooks) {
        const id = h.id ?? "?";
        const en = h.enabled === false ? " [disabled]" : "";
        const src = h.source ? ` (${h.source})` : "";
        const matcher = h.matcher ? `  matcher=${h.matcher}` : "";
        const closed = h.failClosed ? "  failClosed" : "";
        const failures = h.id ? ctx.hooksManagerRef.current.failureCount(h.id) : 0;
        const failed = failures > 0 ? `  [failed ${failures}× this session]` : "";
        const desc = h.description ? `\n      ${h.description}` : "";
        lines.push(`  ${id}${en}${src}${matcher}${closed}${failed}\n      $ ${h.command}${desc}`);
      }
    }
    if (!any) {
      lines.push("no hooks configured. Type `/hooks` for the interactive dashboard.");
    }
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: lines.join("\n") }]);
    return true;
  }

  if (arg === "recommended") {
    const lines = ["Recommended hooks (all disabled by default):"];
    for (const r of RECOMMENDED_HOOKS) {
      lines.push(`  ${r.id}  [${r.event}]`);
      if (r.hook.description) lines.push(`      ${r.hook.description}`);
    }
    lines.push("");
    lines.push("Enable one with: /hooks enable <id> [global|project]");
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: lines.join("\n") }]);
    return true;
  }

  if (arg === "path") {
    setEvents((e) => [
      ...e,
      {
        kind: "info",
        key: mkKey(),
        text:
          `global: ${globalSettingsPath()}\n` +
          `project: ${projectSettingsPath(cwd)}\n` +
          `also read (legacy): ${legacyGlobalSettingsPath()}, ${legacyProjectSettingsPath(cwd)}`,
      },
    ]);
    return true;
  }

  if (arg === "reload") {
    ctx.hooksManagerRef.current.reload();
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "hooks reloaded" }]);
    return true;
  }

  // `enable <id> [global|project]` — adds a recommended hook to
  // settings.json with `enabled: true`. If the id refers to an
  // existing user hook (recommended or otherwise), flips its
  // `enabled` flag instead.
  if (arg === "enable" || arg === "disable") {
    const id = rest[1];
    if (!id) {
      setEvents((e) => [
        ...e,
        { kind: "info", key: mkKey(), text: `usage: /hooks ${arg} <id> [global|project]` },
      ]);
      return true;
    }
    const scope: "global" | "project" = rest[2] === "global" ? "global" : "project";

    if (arg === "enable") {
      // Existing hook by id → just flip; recommended hook → append.
      const flipped = setHookEnabled(cwd, id, true);
      if (flipped) {
        ctx.hooksManagerRef.current.reload();
        setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `hook ${id} enabled in ${flipped}` }]);
        return true;
      }
      const rec = getRecommendedHook(id);
      if (!rec) {
        setEvents((e) => [
          ...e,
          { kind: "info", key: mkKey(), text: `no hook with id ${id}. Try /hooks recommended` },
        ]);
        return true;
      }
      let path: string;
      try {
        path = appendHook(scope, cwd, rec.event, { ...rec.hook, enabled: true });
      } catch (e) {
        setEvents((ev) => [
          ...ev,
          { kind: "error", key: mkKey(), text: `could not enable ${rec.id}: ${(e as Error).message}` },
        ]);
        return true;
      }
      ctx.hooksManagerRef.current.reload();
      setEvents((e) => [
        ...e,
        { kind: "info", key: mkKey(), text: `enabled ${rec.id} (${rec.event}) in ${path}` },
      ]);
      return true;
    }

    // disable
    const flipped = setHookEnabled(cwd, id, false);
    if (!flipped) {
      setEvents((e) => [
        ...e,
        { kind: "info", key: mkKey(), text: `no hook with id ${id} to disable` },
      ]);
      return true;
    }
    ctx.hooksManagerRef.current.reload();
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `hook ${id} disabled in ${flipped}` }]);
    return true;
  }

  setEvents((e) => [
    ...e,
    {
      kind: "info",
      key: mkKey(),
      text:
        "usage: /hooks [list | recommended | path | reload | enable <id> [global|project] | disable <id>]",
    },
  ]);
  return true;
};

/** /hello: the old voice-note page is retired; open a GitHub issue instead. */
const handleHello: Handler = (ctx) => {
  const { setEvents, mkKey } = ctx;
  openBrowser(BUG_REPORT_URL);
  setEvents((e) => [...e, { kind: "info", key: mkKey(), text: `Opened ${BUG_REPORT_URL} in your browser. No GitHub account? Email ${BUG_REPORT_EMAIL}` }]);
  return true;
};

/** /bug: where to report a bug. It only prints; nothing is filed for the person. */
const handleBug: Handler = (ctx) => {
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text: BUG_REPORT_LINE }]);
  return true;
};

const handleInbox: Handler = (ctx) => {
  ctx.setShowInboxModal(true);
  return true;
};

/**
 * What `/logout` removes from the saved config: every provider key (and the
 * free tier's refresh token and expiry), keeping every other setting (theme,
 * MCP servers, per-provider base URLs and models, …). `removed` names each
 * credential, for saying exactly what went.
 */
export function logoutPatch(persisted: Partial<AutopilotConfig> | null): {
  patch: Partial<AutopilotConfig>;
  removed: string[];
  dlTokens: { accessToken?: string; refreshToken?: string };
} {
  const removed: string[] = [];
  if (persisted?.openrouterApiKey) removed.push("OpenRouter key");
  if (persisted?.requestyApiKey) removed.push("Requesty key");
  if (persisted?.apiKey) removed.push("custom endpoint key");
  if (persisted?.apiToken) removed.push("Cloudflare API token");
  const providers = { ...(persisted?.providers ?? {}) };
  const dl = providers[DL_PROVIDER_ID];
  const dlTokens = { ...(dl?.apiKey ? { accessToken: dl.apiKey } : {}), ...(dl?.refreshToken ? { refreshToken: dl.refreshToken } : {}) };
  for (const id of Object.keys(providers) as ProviderId[]) {
    const settings = providers[id];
    if (!settings) continue;
    if (id === DL_PROVIDER_ID) {
      const what = [settings.apiKey ? "access token" : "", settings.refreshToken ? "refresh token" : ""].filter(Boolean);
      if (what.length) removed.push(`Directionally Local free-tier ${what.join(" and ")}`);
      providers[id] = withoutDlCredentials(settings);
      continue;
    }
    const { apiKey, refreshToken, expiresAt: _expiresAt, ...rest } = settings;
    if (apiKey || refreshToken) removed.push(`${getPreset(id).name} ${refreshToken ? "sign-in" : "key"}`);
    providers[id] = rest;
  }
  return {
    patch: { openrouterApiKey: undefined, requestyApiKey: undefined, apiKey: undefined, accountId: undefined, apiToken: undefined, providers },
    removed,
    dlTokens,
  };
}

/** `/logout`'s line: what was removed, whether the free-tier sign-in was revoked, and keys the environment still holds. */
export function logoutLine(o: { removed: string[]; path: string; revoke: DlRevokeResult; envKeys: string[] }): string {
  const parts = [o.removed.length ? `Removed from ${o.path}: ${o.removed.join(", ")}.` : `No saved credentials in ${o.path}; nothing was removed.`];
  if (o.revoke === "revoked") parts.push("The free-tier sign-in was revoked on the service.");
  else if (o.revoke === "unsupported") parts.push("The service had nothing to revoke.");
  else if (o.revoke === "unreachable") parts.push("The free-tier refresh token couldn't be revoked on the service; it stops working on its own within 30 days.");
  if (o.envKeys.length) parts.push(`Keys in your environment for ${o.envKeys.join(", ")} will still be used next launch.`);
  return parts.join(" ");
}

const handleLogout: Handler = async (ctx) => {
  const persisted = await readPersistedConfig().catch(() => null);
  const { patch, removed, dlTokens } = logoutPatch(persisted);
  const revoke = await revokeDlTokens(dlTokens);
  await patchPersistedConfig(patch).catch(() => undefined);
  const envKeys = providerStatus(ctx.cfg).filter((r) => r.key === "env").map((r) => r.name);
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text: logoutLine({ removed, path: configPath(), revoke, envKeys }) }]);
  ctx.setCfg(null);
  return true;
};

const handleCommand: Handler = (ctx, rest) => {
  const { setEvents, mkKey } = ctx;
  const sub = rest[0]?.toLowerCase() ?? "";
  // `/command` (no args) opens the interactive list — same as `/command list`
  if (sub === "" || sub === "list") {
    ctx.setShowCommandList(true);
    return true;
  }
  if (sub === "create") {
    ctx.setCommandWizard({ mode: "create" });
    return true;
  }
  if (sub === "edit") {
    ctx.setCommandPicker({ mode: "edit" });
    return true;
  }
  if (sub === "delete") {
    ctx.setCommandPicker({ mode: "delete" });
    return true;
  }
  setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "usage: /command create | edit | delete | list" }]);
  return true;
};

const handleRemote: Handler = (ctx) => {
  ctx.setEvents((e) => [
    ...e,
    {
      kind: "info",
      key: ctx.mkKey(),
      text: "Remote sessions on Cloudflare were retired. For unattended work, use local subagents (/subagents) or a headless run (autopilot -p \"…\").",
    },
  ]);
  return true;
};

const handleHelp: Handler = (ctx) => {
  // The help's footer: the renderer draws no subtitle under a searchable list,
  // so the line goes under "› /help", where it stays visible above the menu.
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text: BUG_REPORT_LINE }]);
  ctx.setShowHelpMenu(true);
  return true;
};

const handleChangelogImage: Handler = (ctx, rest) => {
  const { cfg, setEvents, mkKey, setShowChangelogImagePicker, setChangelogImageRepo, setTasks } = ctx;
  if (!cfg) {
    setEvents((e) => [...e, { kind: "error", key: mkKey(), text: "Not configured yet." }]);
    return true;
  }

  // Parse args: /changelog-image [owner/repo] [days]
  let owner = cfg.githubRepo?.split("/")[0];
  let repo = cfg.githubRepo?.split("/")[1];
  let days = 7;

  if (rest.length > 0 && rest[0]!.includes("/")) {
    const parts = rest[0]!.split("/");
    owner = parts[0];
    repo = parts[1];
  }
  if (rest.length > 1) {
    const d = parseInt(rest[1]!, 10);
    if (!Number.isNaN(d)) days = d;
  }

  const runGeneration = (o: string, r: string, d: number) => {
    const asstId = mkAssistantId();
    setEvents((e) => [
      ...e,
      {
        kind: "assistant",
        key: `asst_${asstId}`,
        id: asstId,
        text: `Generating changelog image for ${o}/${r} (last ${d} day${d === 1 ? "" : "s"})…`,
        reasoning: "",
        streaming: true,
      },
    ]);

    const taskList: Task[] = [
      { id: "fetch-prs", title: "Fetch merged PRs", status: "pending" },
      { id: "fetch-release", title: "Fetch latest release", status: "pending" },
      { id: "summarize", title: "Summarize with LLM", status: "pending" },
      { id: "render", title: "Render changelog image", status: "pending" },
      { id: "save", title: "Save PNG file", status: "pending" },
    ];
    setTasks(taskList);

    const updateTask = (id: string, status: Task["status"]) => {
      setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, status } : t)));
    };

    void (async () => {
      try {
        const { changelogImageTool } = await import("../tools/changelog-image.js");

        updateTask("fetch-prs", "in_progress");
        updateTask("fetch-release", "in_progress");
        const result = await changelogImageTool.run({ owner: o, repo: r, days: d }, {
          cwd: process.cwd(),
          githubToken: cfg.githubOAuthToken,
          llmAuth: llmAuthFromConfig(cfg),
          model: cfg.model,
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
  };

  const tryOpenPicker = (o: string | undefined, r: string | undefined) => {
    if (o && r) {
      // If no explicit args given, open the TUI picker
      if (rest.length === 0) {
        setChangelogImageRepo({ owner: o, name: r });
        setShowChangelogImagePicker(true);
        return;
      }
      runGeneration(o, r, days);
      return;
    }
    setEvents((e) => [
      ...e,
      {
        kind: "error",
        key: mkKey(),
        text: "Usage: /changelog-image [owner/repo] [days]\nSet githubRepo in config or pass owner/repo explicitly.",
      },
    ]);
  };

  if (owner && repo) {
    tryOpenPicker(owner, repo);
    return true;
  }

  // Auto-detect from git remote
  void import("../ui/app-helpers.js").then(({ detectGitHubRepo }) => {
    const detected = detectGitHubRepo();
    tryOpenPicker(detected?.owner, detected?.name);
  });

  return true;
};

/** `/good` and `/bad [reason]`: an explicit rating of the most recent turn,
 *  recorded as `outcome{rating}` on the session trace. */
function rateLastTurn(ctx: SlashContext, value: "good" | "bad", reason: string): boolean {
  const { mkKey, setEvents } = ctx;
  const last = ctx.turnHistoryRef.current.at(-1);
  if (!last) {
    setEvents((e) => [...e, { kind: "info", key: mkKey(), text: "nothing to rate yet — finish a turn first" }]);
    return true;
  }
  const trace = ctx.traceRef.current;
  if (!trace.enabled) {
    setEvents((e) => [
      ...e,
      { kind: "info", key: mkKey(), text: "session tracing is off, so the rating was not recorded (enable with AUTOPILOT_TRACE=1)" },
    ]);
    return true;
  }
  trace.emit("outcome", { kind: "rating", turn_id: last.turnId, value, ...(reason ? { reason } : {}) }, last.turnId);
  setEvents((e) => [
    ...e,
    { kind: "info", key: mkKey(), text: `recorded ${value === "good" ? "👍 good" : "👎 bad"} for the last turn${reason ? `: ${reason}` : ""}` },
  ]);
  return true;
}

const handleGood: Handler = (ctx, rest) => rateLastTurn(ctx, "good", rest.join(" ").trim());
const handleBad: Handler = (ctx, rest) => rateLastTurn(ctx, "bad", rest.join(" ").trim());

/**
 * `/usage`: the free tier's weekly allowance — tokens used and left this
 * week and when it resets (GET /v1/me). Other providers: a pointer to /cost.
 */
export async function usageText(cfg: Cfg | null, opts: { fetchImpl?: typeof fetch; now?: number } = {}): Promise<string> {
  const provider = providerPresetOf(llmAuthFromConfig(cfg));
  if (provider.id !== "directionally-local") {
    return `/usage shows the Directionally Local free tier's weekly allowance; you're on ${provider.name}. Use /cost for this session's spend, or /provider to switch to the free tier.`;
  }
  try {
    return renderDlUsage(await fetchDlMe(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}), opts.now);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** `/invite`: the free tier's invite link (copied), who joined, and the bonus earned. */
export async function inviteText(
  cfg: Cfg | null,
  opts: { fetchMe?: () => Promise<DlMe>; copy?: (text: string) => boolean } = {},
): Promise<string> {
  const provider = providerPresetOf(llmAuthFromConfig(cfg));
  return dlInviteReport({
    providerId: provider.id,
    providerName: provider.name,
    ...(opts.fetchMe ? { fetchMe: opts.fetchMe } : {}),
    copy: opts.copy ?? ((text) => copyWithOsc52(text)),
  });
}

const handleInvite: Handler = async (ctx) => {
  const text = await inviteText(ctx.cfg);
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text }]);
  return true;
};

/** `/upgrade`: the Pro and top-up choice; on Pro, the billing portal. */
const handleUpgrade: Handler = async (ctx) => {
  const provider = providerPresetOf(llmAuthFromConfig(ctx.cfg));
  const step = await dlUpgradeStep({ providerId: provider.id, providerName: provider.name, portal: () => dlBillingPortal(), openBrowser });
  if (step.kind === "screen" && ctx.openDlScreen) ctx.openDlScreen(step.screen);
  else {
    const text = step.kind === "text" ? step.text : launchedByDl() ? "Upgrade with /upgrade in a dl session." : `Upgrade from the terminal with \`autopilot upgrade\`.`;
    ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text }]);
  }
  return true;
};

const handleUsage: Handler = async (ctx) => {
  const text = await usageText(ctx.cfg);
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text }]);
  return true;
};

/**
 * `/undo`: restore the latest recovery point Autopilot saved before a
 * destructive file or git action in this project (permissions/recovery.ts).
 */
const handleUndo: Handler = (ctx) => {
  const text = undoLatest(projectOf(process.cwd()));
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text }]);
  return true;
};

/**
 * `/audit`: what the agent could destroy from here, and what saves you
 * (#1125). Read-only: allowed destructive actions, reachable databases and
 * cloud accounts (names and hosts only), recovery that exists, and suggested
 * rules. Nothing is applied; nothing is sent anywhere.
 */
const handleAudit: Handler = (ctx) => {
  const text = buildAudit({
    cwd: process.cwd(),
    permissions: ctx.cfg?.permissions,
    mcpServers: ctx.cfg?.mcpServers,
  });
  ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text }]);
  return true;
};

/**
 * `/feedback [text]`: the message (typed now or after the command) and an
 * optional reply address go to the team by email. Only the typed message is
 * sent, never the conversation (see feedback.ts).
 */
const handleFeedback: Handler = (ctx, rest) => {
  if (!ctx.openFeedback) {
    ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text: `/feedback isn't available here. Email ${BUG_REPORT_EMAIL} or open ${BUG_REPORT_URL}` }]);
    return true;
  }
  const inline = rest.join(" ").trim();
  const providerId = providerPresetOf(llmAuthFromConfig(ctx.cfg)).id;
  ctx.openFeedback({ providerId, ...(inline ? { inline } : {}) });
  return true;
};

/**
 * `/request`: ask for more free tokens (free tier only). The view checks the
 * request's status, asks two questions inline and sends them (see
 * access-request.ts). Text typed after the command is ignored, never sent.
 */
const handleRequest: Handler = (ctx) => {
  const provider = providerPresetOf(llmAuthFromConfig(ctx.cfg));
  const say = (text: string) => ctx.setEvents((e) => [...e, { kind: "info", key: ctx.mkKey(), text }]);
  if (provider.id !== "directionally-local") say(accessNotFreeTierLine(provider.name));
  else if (!ctx.openAccessRequest) say("/request isn't available here; run it in a dl session.");
  else ctx.openAccessRequest({ providerId: provider.id, providerName: provider.name });
  return true;
};

// ── Registry ─────────────────────────────────────────────────────────────

const handlers: Record<string, Handler> = {
  "/exit": handleExit,
  "/clear": handleClear,
  "/fresh": handleFresh,
  "/reasoning": handleReasoning,
  "/cost": handleCost,
  "/usage": handleUsage,
  "/invite": handleInvite,
  "/upgrade": handleUpgrade,
  "/request": handleRequest,
  "/shell": handleShell,
  "/model": handleModel,
  "/jev": handleJev,
  "/subagents": handleSubagents,
  "/key": handleKey,
  "/provider": handleProvider,
  "/settings": handleSettings,
  "/tour": handleTour,
  "/ideas": handleIdeas,
  "/mode": handleMode,
  "/plan": handlePlan,
  "/auto": handleAuto,
  "/edit": handleEdit,
  "/skills": handleSkills,
  "/memory": handleMemory,
  "/resume": handleResume,
  "/status": handleStatus,
  "/continue": handleContinue,
  "/checkpoint": handleCheckpoint,
  "/undo": handleUndo,
  "/audit": handleAudit,
  "/compact": handleCompact,
  "/good": handleGood,
  "/bad": handleBad,
  "/init": handleInit,
  "/setup-import": handleSetupImport,
  "/update": handleUpdate,
  "/feedback": handleFeedback,
  "/mcp": handleMcp,
  "/lsp": handleLsp,
  "/hooks": handleHooks,
  "/trust": handleTrust,
  "/hello": handleHello,
  "/bug": handleBug,
  "/inbox": handleInbox,
  "/logout": handleLogout,
  "/command": handleCommand,
  "/remote": handleRemote,
  "/changelog-image": handleChangelogImage,
  "/help": handleHelp,
};

/**
 * Match the first whitespace-delimited token of `cmd` (lowercased) against
 * the slash-command registry. Returns true if a handler consumed the
 * command, false if `cmd` is unrecognized (so the caller can fall through
 * to custom-command lookup).
 */
export function dispatchSlashCommand(ctx: SlashContext, cmd: string): boolean | Promise<boolean> {
  const raw = cmd.trim();
  const [head, ...rest] = raw.split(/\s+/);
  const c = (head ?? "").toLowerCase();
  const arg = rest.join(" ").trim().toLowerCase();
  const handler = handlers[c];
  if (!handler) return false;
  return handler(ctx, rest, arg);
}

/**
 * Every command this dispatcher answers, without the slash. `BUILTIN_HANDLER_NAMES`
 * in commands/builtins.ts must list these (a test keeps them in step): a skill
 * with one of these names can never run, because the command wins first.
 */
export function builtinHandlerNames(): string[] {
  return Object.keys(handlers).map((key) => key.replace(/^\//, ""));
}
