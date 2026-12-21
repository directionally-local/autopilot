import { noteSessionStart } from "../hooks/session-lifecycle.js";
import type { StopFailureKind } from "../hooks/types.js";
import { ApiError } from "../util/errors.js";
import { providerPresetOf } from "./llm-auth.js";
import { withOtelEvents } from "../util/otel-events.js";
import { runKimi } from "./client.js";
import type { ResponseMeta } from "./client.js";
import { pickLlmAuth, type LlmAuth } from "./llm-auth.js";
import { resetSessionToolState, sessionToolState } from "./session-tool-state.js";
import { workerRegistry } from "../tools/worker-registry.js";
import { finishedReport } from "../tools/workers.js";
import { drainFinishedHandoffs, renderHandoffCompletion } from "../jobs/handoff.js";
import { toOpenAIToolDefs, type ToolSpec } from "../tools/registry.js";
import { applyToolProfile } from "../tools/tool-profile.js";
import type { ToolExecutor, PermissionAsker, ToolResult } from "../tools/executor.js";
import { runtimeSecretsFromAuth, scrubToolResultSecrets } from "./secret-scrubber.js";
import { mergeReasoningDetails, normalizeToolResults, recordToolResult, sanitizeString, stableStringify, stripOldImages } from "./messages.js";
import type { ChatMessage, ReasoningDetail, ToolCall, Usage } from "./messages.js";
import type { Task, PlanOption, RunWaitRequest } from "../tools/registry.js";
import type { MemoryManager } from "../memory/manager.js";
import type { LspManager } from "../lsp/manager.js";
import type { HybridResult } from "../memory/schema.js";
import { hasRecalledMemory } from "../memory/recall-inject.js";
import { logTurnDebug, logTurnOutcome, analyzePrompt, type TurnOutcome } from "../cost-debug.js";
import { EXTRACTORS, editExtractionMode, normalizeFile } from "../memory/extractors.js";
import { createReasoningStripGate, stripHistoricalReasoning } from "./strip-reasoning.js";
import { codeModeCrashDisabledReason, generateTypeScriptApi, runInSandbox, secureSandboxUnavailableReason, takeSandboxUnavailableWarning } from "../code-mode/index.js";
import type { SandboxReadCursor } from "../code-mode/index.js";
import { approxTokens, estimatePromptTokens } from "./artifact-compaction.js";
import { resolveCustomEndpoint } from "./custom-endpoint.js";
import type { PrivateHttpWarningTracker } from "../providers/resolve.js";
import { localContextLength, localContextMessage, localProviderOf, servedPromptLimit } from "../models/local-context.js";
import { logger } from "../util/logger.js";
import { prepareTurn } from "./pre-turn.js";
import type { SemanticSkillRoutingResult } from "../skills/types.js";
import type { SqliteDatabase } from "../util/sqlite.js";
import { getModelOrInfer, noteServedContextWindow } from "../models/registry.js";
import { modelProfileFor } from "../models/profile.js";
import { toolOutputCapForContextWindow } from "../tools/reducer.js";
import { createPermissionGate } from "./permission-gate.js";
import { clampToolResult, compactToFit, ContextBudgetError, effectiveInputBudget, spillToolResult, type CompactionTarget } from "./context-budget.js";
import { withTurnDirective } from "./turn-directive.js";
import { buildPlanReminder, withPlanReminder } from "./plan-reminder.js";
import { classifyVerification } from "../trace/verification.js";
import { CONTINUE_NUDGE, INCOMPLETE_THRESHOLD, prCiNudge, shouldCheckCompletion, toolsUsedSince, type CompletionCheck } from "./completion-check.js";
import { completionGateNotice, headlessContractNotice, recordBashResult, recordHeadlessToolCall, runningSessionJobs, type CompletionGateState, type HeadlessContractState } from "./completion-gate.js";
import type { Mode } from "../mode.js";
import { createNoopRecorder, makeTurnId } from "../trace/recorder.js";
import { beginGitDelta } from "../trace/git-delta.js";
import { sessionTranscript } from "../transcript/claude-jsonl.js";
import type { TraceRecorder } from "../trace/recorder.js";
import type { TurnEndReason } from "../trace/types.js";
import { readEnv } from "../util/env.js";
import type { GithubAccessAsker } from "../github-access.js";
import { isContextLengthError, isTransientModelError, ModelHostError, modelRetryCount, modelRetryDelay, modelRetryLine, retryAfterOf, shouldRetryModelCall, type ModelRetryInfo } from "./model-retry.js";
import { DL_PROVIDER_ID } from "../providers/directionally-local.js";

const shouldStripReasoning = createReasoningStripGate();

export interface AgentCallbacks {
  onAssistantStart?: () => void;
  onReasoningDelta?: (text: string) => void;
  onTextDelta?: (text: string) => void;
  onInfo?: (text: string) => void;
  /** The model call failed on the host and is about to be retried. Whatever
   *  streamed in the failed attempt (text, reasoning, unfinished tool calls)
   *  is dropped from history; the host should drop or mark it on screen too.
   *  Hosts without this get `onInfo(info.line)`. */
  onModelRetry?: (info: ModelRetryInfo) => void;
  onToolCallStart?: (index: number, id: string, name: string) => void;
  onToolCallArgs?: (index: number, delta: string) => void;
  onToolCallFinalized?: (call: ToolCall) => void;
  /** Called right before a tool call is handed to the executor for actual execution.
   *  Fires after onToolCallFinalized, one at a time, as tools are dequeued. */
  onToolWillExecute?: (toolCallId: string, name: string) => void;
  onUsage?: (usage: Usage) => void;
  onUsageFinal?: (usage: Usage, responseMeta?: ResponseMeta) => void;
  onResponseMeta?: (meta: ResponseMeta) => void;
  onAssistantFinal?: (msg: ChatMessage) => void;
  /** Once, when the turn returns normally: why it ended. "complete" is a
   *  plain finish; "guardrail" means a limit stopped it before it finished. */
  onTurnEnd?: (reason: TurnEndReason) => void;
  onToolResult?: (result: ToolResult) => void;
  onTasks?: (tasks: Task[]) => void;
  onPlanOptions?: (options: PlanOption[]) => void;
  /** Sandbox and memory warnings, e.g. Code Mode turned off because the
   *  isolated-vm sandbox is unavailable (once per session). */
  onWarning?: (message: string) => void;
  /** Called when a tool's content was truncated before being shown to the model.
   *  `artifactId`, when present, points at the full raw bytes in the artifact store. */
  onTruncation?: (info: { tool: string; toolCallId: string; rawBytes: number; reducedBytes: number; artifactId?: string }) => void;
  askPermission: PermissionAsker;
  /** Interactive sessions: ask for GitHub access when a push or pull request
   *  fails for want of it (see github-access.ts). */
  askGithubAccess?: GithubAccessAsker;
  /** Notification (never awaited) when a loop or iteration-cap guardrail
   *  acts on its own — the loop never blocks waiting for a user decision. */
  onGuardrail?: (event: GuardrailEvent) => void;
  /** Called when accumulated high-signal memories suggest KIMI.md may be stale. */
  onKimiMdStale?: () => void;
  /** Called when session-start memory recall succeeds and memories are injected. */
  onMemoryRecalled?: (count: number) => void;
  /** Called when semantic skill routing completes. */
  onSkillsSelected?: (result: SemanticSkillRoutingResult) => void;
  /** Called after pre-turn setup (memory + skills) to emit the meta banner. */
  onMetaBanner?: (info: { intentTier: string; skillsActive: number; memoryRecalled: boolean }) => void;
  /** Called when an unattended run yields on a durable timer or job condition. */
  onRunYield?: (request: RunWaitRequest) => void;
  /** Called when a durable run budget is exhausted at a tool boundary. */
  onRunBudgetExceeded?: (reason: string) => void;
  /** Called after preflight compaction archived older turns to fit the model budget. */
  onCompacted?: (info: { tokensBefore: number; tokensAfter: number; turnsRemoved: number; artifactsArchived: number; budgetTokens: number }) => void;
}

/** Credentials come in as `LlmAuth` fields — spread `llmAuthFromConfig(cfg)`. */
export interface AgentTurnOpts extends LlmAuth {
  model: string;
  /** Set when `model` was chosen by intent-based routing (config
   *  `modelRouting`) instead of this model. Logged to cost-debug so the
   *  routing's cache impact is measurable per turn. */
  routedFromModel?: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  executor: ToolExecutor;
  cwd: string;
  signal: AbortSignal;
  callbacks: AgentCallbacks;
  maxToolIterations?: number;
  temperature?: number;
  maxCompletionTokens?: number;
  reasoningEffort?: "low" | "medium" | "high";
  coauthor?: { name: string; email: string };
  sessionId?: string;
  /** Per-session cleartext key-travel warning accounting (never a module global). */
  privateHttpWarnings?: PrivateHttpWarningTracker;
  /** Durable unattended-run identity; enables tool boundary journaling. */
  runId?: string;
  /** Optional override for the durable run/event/timer database. */
  runsDbPath?: string;
  /** Optional override for the durable jobs database (backgrounded bash
   *  commands, #1101). Defaults to the standard state-dir location. */
  jobsDbPath?: string;
  githubToken?: string;
  /** Drop image_url parts from user messages older than this many turns. */
  keepLastImageTurns?: number;
  memoryManager?: MemoryManager | null;
  /** Enable Code Mode: present tools as a TypeScript API and execute generated code in a sandbox. */
  codeMode?: boolean;
  /** Called after write/edit tools succeed so LSP document sync can fire. */
  onFileChange?: (path: string, content: string) => void;
  /** What happens when `maxToolIterations` is reached. "continue" resets the
   *  counter automatically (bounded by `maxTotalToolIterations`), "stop" ends
   *  the turn cleanly, "throw" raises an error. Defaults to "continue" when
   *  `continueOnLimit` is set, otherwise "throw". */
  toolLimitBehavior?: ToolLimitBehavior;
  /** Legacy alias for `toolLimitBehavior: "continue"`. */
  continueOnLimit?: boolean;
  /** Hard ceiling on tool iterations across automatic counter resets, so a
   *  runaway turn stays bounded. When reached, the model is asked for a final
   *  tool-free summary and the turn ends. Default: 5 × `maxToolIterations`. */
  maxTotalToolIterations?: number;
  /** Tool iterations without a successful file change before the stall
   *  guardrail warns once, then ends the turn. Default MAX_STALL_ITERATIONS
   *  (50). Set to 0 to disable. */
  stallIterations?: number;
  /** Consecutive lookup-only tool iterations without a successful write/edit
   *  before the exploration guardrail nudges the model to start editing.
   *  Default EXPLORATION_BUDGET when headless and the prompt names files; 0 disables. */
  explorationBudget?: number;
  /** Cumulative prompt token budget. When exceeded, a final synthesis turn is run and then BudgetExhaustedError is thrown. */
  maxInputTokens?: number;
  /** Intent classification result for this turn, for telemetry. */
  intentClassification?: { intent: string; tier: "light" | "medium" | "heavy"; rawScore: number; confidence: number };
  /** Per-turn harness recommendation about subagent dispatch. May be a
   *  promise (auto mode's Jev refinement), awaited alongside pre-turn work. */
  delegationDirective?: string | Promise<string | undefined>;
  /** End-of-turn "did the agent finish?" check (see completion-check.ts).
   *  When it reports a clearly unfinished turn, the agent is told to
   *  continue, at most once per turn. */
  completionCheck?: CompletionCheck;
  /** Skills injected into the system prompt for this turn. */
  selectedSkills?: { name: string; body: string }[];
  /**
   * M6.1: lifecycle hooks for events the loop owns (`Stop` at clean
   * turn end). PreToolUse / PostToolUse hooks live on the
   * `ToolExecutor` itself, so they fire for every executor caller
   * (standard loop, code-mode sandbox, init, SDK, print mode)
   * automatically — no need to thread `hooks` through to those.
   */
  hooks?: import("../hooks/manager.js").HooksManager;
  /** Where request preflight archives older turns when the next request
   *  would not fit the model's input budget. Without it, an oversized prompt
   *  fails with ContextBudgetError. */
  compaction?: CompactionTarget;
  /** Called after each tool-iteration cycle to allow external compaction or state management.
   *  Return the (possibly mutated) messages array; the caller's array is
   *  updated in place, so hosts holding a reference to it stay in sync. */
  onIterationEnd?: (messages: ChatMessage[], signal: AbortSignal) => Promise<ChatMessage[]>;
  /** Pull user input that arrived mid-turn (e.g. steering). Called at every
   *  tool boundary and again when the model answers without tool calls;
   *  returned messages are appended to history. If any arrive at that final
   *  point the turn continues, so the model responds to them before the turn
   *  ends instead of the input leaking into the next turn. */
  drainPendingInput?: () => ChatMessage[];
  /** Shell override for the bash tool. If omitted, the tool auto-detects based on platform. */
  shell?: string;
  /** When false (default), the bash tool blocks `git push` to the default branch. */
  allowDirectPush?: boolean;
  /** When true (default), the system prompt instructs the model to prefer PRs over direct pushes. */
  preferPullRequests?: boolean;
  /** Print mode: keep the headless section when the system prompt is rebuilt. */
  headless?: boolean;
  /** Re-inject the live `tasks_set` plan on every request (#950). Default: true. */
  planReminder?: boolean;
  /** Remind the model when a whole step went to bookkeeping alone (tasks_set /
   *  memory writes): fold those into the next substantive call. Default: true. */
  bookkeepingReminder?: boolean;
  /** Remind the model when consecutive steps each spend a whole request on a
   *  single read/grep/glob: batch independent lookups into one response.
   *  Default: true. */
  lookupReminder?: boolean;
  /** When a turn ends with every task completed or in progress (none pending),
   *  mark the in-progress tasks completed in the harness instead of letting the
   *  model spend a final response on a lone tasks_set. Default: true. */
  autoFinalizeTasks?: boolean;
  /** Host language server manager, forwarded to tools for post-edit diagnostics. */
  lspManager?: LspManager;
  /** When false, edit/write results omit the post-edit diagnostics block. */
  postEditDiagnostics?: boolean;
  /** Include warnings (not just errors) in the post-edit diagnostics block. */
  postEditDiagnosticsWarnings?: boolean;
  /** Session-start memory recall factory. Called at turn start with the user's prompt so recall is task-relevant, then injected into messages. */
  sessionStartRecall?: (query: string) => Promise<HybridResult[]>;
  /** Skills DB for semantic skill routing. */
  skillsDb?: SqliteDatabase;
  /** The user invoked a skill by name (`/<skill>`, ENG-520): skip auto-matching
   *  so a different skill can't be chosen over the one they asked for. */
  suppressSkillRouting?: boolean;
  /** Config for skill routing. */
  skillRoutingConfig?: {
    embeddingModel?: string;
    /** Embedding credentials when they differ from chat (config `embeddingProvider`). */
    embeddingAuth?: LlmAuth;
    maxSkillTokens?: number;
  };
  /** Current mode for system prompt. */
  mode?: Mode;
  /** Whether to use cache-stable prompt assembly (dual system messages). */
  cacheStable?: boolean;
  /** Retries of a transient host failure of a model call (default 2, or AUTOPILOT_NETWORK_RETRIES). */
  modelRetries?: number;
  /** Waits before a model-call retry; tests pass a fast one. */
  retrySleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** [0, 1) source for the retry wait's jitter (default Math.random); tests pin it. */
  retryRandom?: () => number;
  /** Abort the API stream if no data arrives for this many milliseconds. Default 60000.
   *  A cold upstream provider after tool use can exceed the default — bump this for
   *  long-running embeddings / image-heavy turns. */
  idleTimeoutMs?: number;
  /** Once the first byte arrives, tighten the idle timeout to this value.
   *  Default 30000 — a live stream stalling mid-flight should surface fast. */
  postFirstByteIdleTimeoutMs?: number;
  /** Session trace recorder (src/trace). Every emit point in the turn goes
   *  through it; absent or disabled means no-op and zero behaviour change. */
  trace?: TraceRecorder;
  /** Turn id for trace events. Minted here when the host does not supply one. */
  turnId?: string;
}

export type ToolLimitBehavior = "continue" | "stop" | "throw";

export type GuardrailEvent =
  /** Every tool call in an iteration was blocked; the model was told to change approach. */
  | { kind: "loop_recovery"; message: string }
  /** The model kept hitting the loop guardrail after recovery; the turn ends with a summary. */
  | { kind: "loop_stopped"; message: string }
  /** `maxToolIterations` was reached and the counter was reset automatically. */
  | { kind: "limit_reset"; message: string; totalIterations: number }
  /** `maxToolIterations` was reached with `toolLimitBehavior: "stop"`. */
  | { kind: "limit_stopped"; message: string; totalIterations: number }
  /** `maxTotalToolIterations` was reached; the turn ends with a summary. */
  | { kind: "limit_ceiling"; message: string; totalIterations: number }
  /** The turn went many tool iterations without changing any file: a runaway
   *  loop. On the first trip (`final: false`) the model is warned and gets one
   *  more window; when the window also stalls (`final: true`) the turn ends
   *  with a summary. */
  | { kind: "loop_stall"; message: string; iterationsWithoutProgress: number; final: boolean }
  /** The turn was about to end unfinished; the agent was told to continue. */
  | { kind: "completion_nudge"; message: string; probability: number }
  /** A PR was opened this turn but its CI was never verified; the agent was told to check it. */
  | { kind: "pr_ci_nudge"; message: string }
  /** A step contained only bookkeeping tools; the agent was told to batch them with real work. */
  | { kind: "bookkeeping_nudge"; message: string }
  /** Consecutive lone read/grep/glob steps; the agent was told to batch independent lookups. */
  | { kind: "lookup_nudge"; message: string }
  /** The turn spent its exploration budget on read-only lookups; the agent was
   *  nudged to start editing. */
  | { kind: "exploration_nudge"; message: string; lookups: number; files: string[] };

/** Automatic loop recoveries granted per turn before the turn is wrapped up. */
export const MAX_LOOP_RECOVERIES = 1;

/** Pages served for a repeated full-file read before the loop guardrail blocks it. */
export const MAX_READ_PAGES = 3;

/** Tool iterations without a successful file change before the stall guardrail
 *  acts. Trace analysis (docs/harness-trace-analysis-2026-11.md) showed turns
 *  running 100+ tool calls / hours of wall time with no progress, each
 *  iteration paying full TTFT on a huge context. 50 stalls a runaway turn well
 *  before the hard ceiling (5 × maxToolIterations). */
export const MAX_STALL_ITERATIONS = 50;
/** Warning windows granted before a stalled turn is finalized with a summary. */
export const MAX_STALL_WARNINGS = 1;

/** Bookkeeping-only reminders per turn. Trace analysis
 *  (autopilot-slow-session-2026-11-06.md, recommendation 6) found steps whose
 *  only effect was a lone `tasks_set` — each still pays full TTFT on the
 *  whole context. Two reminders nudge batching without nagging. */
export const MAX_BOOKKEEPING_NUDGES = 2;
/** Per-turn cap on lookup-batching reminders (see loneLookupStreak below). */
export const MAX_LOOKUP_NUDGES = 2;

/** Consecutive lookup-only tool iterations (read/grep/glob, or a lookup-only
 *  execute_code script) without a successful write/edit before the harness
 *  nudges the model to start editing. */
export const EXPLORATION_BUDGET = 8;
/** Lookup-only steps between exploration nudges (second nudge at budget + 3). */
export const EXPLORATION_NUDGE_INTERVAL = 3;
/** Maximum exploration nudges per turn; a successful write/edit resets both. */
export const MAX_EXPLORATION_NUDGES = 2;

/** Consecutive sleep/poll steps (a bare `sleep N`, a process or log-file
 *  check, or a job_status call) before the harness nudges the model to job_wait. */
export const SLEEP_POLL_THRESHOLD = 3;

/** Automatic continuations when a reply hits the output cap while thinking. */
export const MAX_LENGTH_CONTINUES = 2;

/** Sent after a reply that spent its whole output budget thinking. */
export const LENGTH_CONTINUE_NUDGE =
  "You ran out of output tokens while thinking. Stop deliberating and act now: make the next tool call or give your answer.";

/** The UI notice shown each time a length-truncated reply is continued. */
export function lengthContinueNotice(attempt: number): string {
  return `Model hit the output limit while thinking; continuing (${attempt}/${MAX_LENGTH_CONTINUES})`;
}

/** Appended to a tool result when the model is stuck in a sleep/poll loop. */
export function sleepPollNudge(streak: number): string {
  return (
    `[harness] This is ${streak} consecutive sleep/poll step${streak === 1 ? "" : "s"}. ` +
    "Do not sleep or poll in a loop: call job_wait with the job_id to block until the job finishes (or times out) " +
    "and return its exit code and output tail."
  );
}

const PROMPT_FILE_EXTENSIONS = "tsx|ts|jsx|js|mjs|cjs|json|md|py|sh|rs|go|yaml|yml|toml|css|html|sql|txt";
const PROMPT_FILE_PATH_RE = new RegExp(
  `(?<![\\w./-])(?:\\.{0,2}\\/)?(?:[\\w.@~-]+\\/)+[\\w.@~-]+\\.(?:${PROMPT_FILE_EXTENSIONS})(?::\\d+(?::\\d+)?)?(?![\\w/])`,
  "g",
);

/** File paths named in a prompt/brief: tokens with at least one `/` and a
 *  known file extension, optionally followed by `:line` or `:line:col`.
 *  URLs are ignored; duplicates are removed preserving order; capped at 12. */
export function filesNamedInPrompt(prompt: string): string[] {
  const withoutUrls = prompt.replace(/\bhttps?:\/\/\S+/gi, " ");
  const seen = new Set<string>();
  const files: string[] = [];
  for (const match of withoutUrls.matchAll(PROMPT_FILE_PATH_RE)) {
    const path = match[0].replace(/:\d+(?::\d+)?$/, "");
    if (seen.has(path)) continue;
    seen.add(path);
    files.push(path);
    if (files.length >= 12) break;
  }
  return files;
}

const NO_EDITS_PATTERNS: RegExp[] = [
  // "do not edit any file", "don't modify any files", "never change source code"
  /\b(?:do not|don't|never|must not|mustn't)\s+(?:edit|modify|change|touch|write(?:\s+to)?|create|delete)\s+(?:any\s+)?(?:files?|code|source|anything)\b(?!\s+(?:outside|except|other than|besides|beyond|unless|in\s|under\s))/i,
  // "do not make any edits/changes", "don't apply any changes"
  /\b(?:do not|don't)\s+(?:make|apply)\s+any\s+(?:edits|changes|modifications)\b/i,
  // "no edits expected", "no file edits", "no changes required"
  /\bno\s+(?:file\s+)?edits\s+(?:expected|needed|required)\b/i,
  /\bno\s+file\s+edits\b(?!\s+(?:outside|except|other than|besides|beyond|unless|in\s|under\s))/i,
  /\bno\s+(?:file\s+|code\s+)?changes\s+(?:expected|needed|required)\b/i,
  // "without editing/modifying/changing files" — the no-edit object is
  // required so "without changing the public API" stays an edit brief.
  /\bwithout\s+(?:editing|modifying|changing|touching|writing)\s+(?:any\s+)?(?:files?|code|source|anything)\b(?!\s+(?:outside|except|other than|besides|beyond|unless|in\s|under\s))/i,
  // "read-only review/task/brief/analysis/run/audit/report", "review-only"
  /\bread[-\s]?only\s+(?:review|task|brief|analysis|run|audit|report)\b/i,
  /\breview[-\s]only\b/i,
];

/** True when a headless brief explicitly declares that it expects no file
 *  edits ("do not edit any file", "read-only review", "no edits expected", ...).
 *  Such a turn is a lookup task: it is not nudged to edit and the no-file-change
 *  stall guardrail does not apply (the hard iteration ceiling still bounds it). */
export function promptDeclaresNoEdits(prompt: string): boolean {
  return NO_EDITS_PATTERNS.some((re) => re.test(prompt));
}

/** True when a Code Mode script only calls lookup APIs (read/grep/glob) and at
 *  least one of them. Any write/edit/bash or other api.* call makes it false. */
export function isLookupOnlyCode(script: string): boolean {
  const calls = [...script.matchAll(/api\.(\w+)\s*\(/g)].map((m) => m[1]!);
  if (calls.length === 0) return false;
  const lookup = new Set(["read", "grep", "glob"]);
  return calls.some((name) => lookup.has(name)) && calls.every((name) => lookup.has(name));
}

/** Once the transient reminders for a turn are exhausted, this note is appended
 *  to the bookkeeping tool's result instead. It reaches the model as tool
 *  output — which carries more weight than a system reminder — and it persists
 *  in history. Appending messages never touches the cached prompt prefix. */
export const BOOKKEEPING_RESULT_NOTE =
  "[harness] This step contained only plan/memory bookkeeping — a full model request spent on no substantive work. " +
  "Fold updates like this into the same response as a substantive tool call (or your final answer); do not give bookkeeping its own step.";

/** Appended to a duplicate read's result when the same read was already made
 *  in the same model step (batch). */
export const DUPLICATE_READ_NOTE =
  "[autopilot] This is the same read you already made in this step; the result above is the whole answer. Do not repeat it — work from that result, or request a specific offset/limit slice if you need a region.";
export class BudgetExhaustedError extends Error {
  constructor(message = "Cumulative input token budget exhausted") {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}

export class AgentLoopError extends Error {
  constructor(message = "Agent got stuck repeating the same tool calls and was stopped after a recovery attempt") {
    super(message);
    this.name = "AgentLoopError";
  }
}

const codeModeApiCache = new Map<string, string>();

/** AGENTS.md drift: fire `onKimiMdStale` when >=DRIFT_THRESHOLD high-signal
 *  memories land within DRIFT_WINDOW recent turns (per session, see
 *  session-tool-state.ts). RF-2 / OP-8. */
const DRIFT_WINDOW = 10;
const DRIFT_THRESHOLD = 3;
/** Soft cap of total web fetches per session before we nudge for synthesis. */
const SESSION_WEB_FETCH_CAP = 25;

export function _resetDriftEventsForTests(): void {
  resetSessionToolState("driftEvents");
}

/** Fire-and-forget memory-extraction failures this session (for a `/memory health` surface). */
export function getMemoryExtractionErrorCount(sessionId: string | undefined): number {
  return sessionToolState(sessionId).memoryExtractionErrors;
}

export function _resetMemoryExtractionErrorCountsForTests(): void {
  resetSessionToolState("memoryExtractionErrors");
}

/** Test/embed hook: clears session web-fetch state. Not exported in the public API. */
export function _resetSessionWebFetchHistoryForTests(): void {
  resetSessionToolState("webFetchHistory");
}

function isHighSignalMemory(memory: {
  topicKey: string;
  category: string;
  importance: number;
}): boolean {
  return (
    memory.topicKey === "project_dependencies" ||
    memory.topicKey === "project_tsconfig" ||
    memory.topicKey === "project_entry_point" ||
    memory.category === "instruction" ||
    memory.category === "preference" ||
    (memory.category === "event" && memory.importance >= 3)
  );
}

/** When Code Mode is on, these context-heavy IO tools must be called via
 *  api.<tool>() inside execute_code (so only console.log output returns to
 *  context) rather than as direct tools (whose full output floods the prompt).
 *  web_fetch is intentionally excluded so its session anti-abuse budget still
 *  applies on the direct path. */
const CODE_MODE_REDIRECT_TOOLS = new Set(["read", "bash", "grep", "glob"]);

/** Per-turn cap on redirect nudges. After this many, direct calls execute
 *  normally — a safety valve so a stubborn model or an unrunnable sandbox
 *  degrades to plain tool calling instead of looping or bricking. */
const MAX_CODE_MODE_REDIRECTS = 4;

function codeModeRedirectMessage(tool: string): string {
  return (
    `Code Mode is on: \`${tool}\` is not available as a direct tool because its full output would flood your context. ` +
    `Call \`api.${tool}({ ... })\` INSIDE an \`execute_code\` block instead — only what you \`console.log\` is returned to you. ` +
    `You can batch several reads/greps/commands in a single execute_code call.`
  );
}

/**
 * The turn's final assistant reply, for the Stop hook's
 * `last_assistant_message` (Claude Code's field). Looks back no further
 * than the turn's user message, so a turn that ended on a tool call never
 * reports an earlier turn's answer.
 */
export function lastAssistantMessage(messages: readonly ChatMessage[]): { last_assistant_message?: string } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user") break;
    if (m.role !== "assistant") continue;
    const text =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter((p): p is { type: "text"; text: string } => p.type === "text")
              .map((p) => p.text)
              .join("\n")
          : "";
    if (text.trim()) return { last_assistant_message: text };
  }
  return {};
}

/** Per-turn trace bookkeeping shared by the loop body and the `turn_end` emit. */
interface TurnTrace {
  trace: TraceRecorder;
  turnId: string;
  startedAt: number;
  /** Tool names the model issued, in order (including blocked calls). */
  toolsUsed: string[];
  /** Assistant text of the in-flight response (for `turn_end{aborted}`). */
  partialText: string;
  /** Text of the last assistant message appended to history. */
  finalText: string | null;
  costUsd: number;
  /** Set by the loop body when the turn ends for a reason other than a plain completion. */
  endReason: TurnEndReason | null;
  /** The turn reached its Stop hook (fired, or due with no hook enabled). */
  stopped: boolean;
}

/** StopFailure's `error` for a turn that threw. */
export function stopFailureKind(err: unknown): StopFailureKind {
  if (err instanceof DOMException && err.name === "AbortError") return "interrupted";
  if (err instanceof BudgetExhaustedError) return "budget_exhausted";
  if (err instanceof ContextBudgetError) return "context_limit";
  if (err instanceof ApiError) return "model_error";
  return "error";
}

/**
 * Fire StopFailure for a turn that ended without reaching Stop:
 * interrupted, or failed. Every prompt then ends in exactly one Stop or
 * StopFailure, so an observer never shows a dead turn as still running.
 * Not given the turn's signal: an interrupted turn's signal is already
 * aborted. Best-effort, bounded by each hook's own timeout.
 */
async function fireStopFailureHook(opts: AgentTurnOpts, error: StopFailureKind): Promise<void> {
  if (!opts.hooks?.hasEnabledHooks("StopFailure")) return;
  try {
    await opts.hooks.fire(
      "StopFailure",
      {
        event: "StopFailure",
        session_id: opts.sessionId ?? null,
        cwd: opts.cwd,
        error,
        is_interrupt: error === "interrupted",
      },
      null,
    );
  } catch {
    // best-effort — must not mask the turn's own error
  }
}

export async function runAgentTurn(opts: AgentTurnOpts): Promise<void> {
  // Model profiles (#999): per-family caps flow into the reducer so switching
  // models changes what the harness serves without any provider change.
  const profile = modelProfileFor(opts.model);
  opts.executor.setContextWindow?.(getModelOrInfer(opts.model).contextWindow, profile?.caps?.maxToolContentChars);

  // Observability (#871): SessionStart once per session, and model usage /
  // tool results as OpenTelemetry events when an OTLP endpoint is set.
  const provider = providerPresetOf(llmAuthOf(opts)).id;
  opts = { ...opts, callbacks: withOtelEvents(opts.callbacks, { ...(opts.sessionId ? { sessionId: opts.sessionId } : {}), model: opts.model, provider }) };
  await noteSessionStart({
    ...(opts.hooks ? { hooks: opts.hooks } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    cwd: opts.cwd,
    resumed: opts.messages.some((m) => m.role === "assistant"),
    model: opts.model,
    provider,
  });
  // Free tier only: usage events (counts and outcomes, never content).
  let dl: { toolCalls: Record<string, number> } | null = null;
  if (provider === "directionally-local" && opts.sessionId) {
    const events = await import("../providers/dl-events.js");
    await events.noteDlSessionStart(opts.sessionId, { model: opts.model, cwd: opts.cwd }).catch(() => undefined);
    const wrapped = events.withDlEvents(opts.callbacks, opts.sessionId);
    opts = { ...opts, callbacks: wrapped.callbacks };
    dl = { toolCalls: wrapped.toolCalls };
  }
  const dlTurnEnd = (reason: string, err?: unknown): void => {
    if (!dl || !opts.sessionId) return;
    const sessionId = opts.sessionId;
    const toolCalls = dl.toolCalls;
    const durationMs = Math.round(performance.now() - tr.startedAt);
    void import("../providers/dl-events.js").then((events) => {
      if (err !== undefined) events.noteDlError(sessionId, err, opts.model);
      events.noteDlTurnEnd(sessionId, { toolCalls, durationMs, exitReason: reason, model: opts.model });
    }, () => undefined);
  };
  const tr: TurnTrace = {
    trace: opts.trace ?? createNoopRecorder(opts.sessionId ?? ""),
    turnId: opts.turnId ?? makeTurnId(),
    startedAt: performance.now(),
    toolsUsed: [],
    partialText: "",
    finalText: null,
    costUsd: 0,
    endReason: null,
    stopped: false,
  };
  const endTurn = (reason: TurnEndReason, finalText: string | null): void => {
    if (!tr.trace.enabled) return;
    const finalBlob = finalText ? tr.trace.blob(finalText) : null;
    tr.trace.emit(
      "turn_end",
      {
        reason,
        tools_used: tr.toolsUsed,
        ...(tr.costUsd > 0 ? { cost_usd: tr.costUsd } : {}),
        duration_ms: Math.round(performance.now() - tr.startedAt),
        ...(finalBlob ? { final_text_blob: finalBlob } : {}),
      },
      tr.turnId,
    );
  };
  // Workspace delta for `outcome{git_delta}`: snapshot before, measure after.
  // No git subprocesses unless tracing is enabled.
  const gitDelta = await beginGitDelta({ trace: tr.trace, turnId: tr.turnId, sessionId: opts.sessionId, cwd: opts.cwd }).catch(
    () => null,
  );
  try {
    await runAgentTurnInner(opts, tr);
    endTurn(tr.endReason ?? "complete", tr.finalText);
    dlTurnEnd(tr.endReason ?? "complete");
    opts.callbacks.onTurnEnd?.(tr.endReason ?? "complete");
    // A turn stopped on its way out (the Stop hook is skipped on abort).
    if (!tr.stopped && opts.signal.aborted) await fireStopFailureHook(opts, "interrupted");
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      endTurn("aborted", tr.partialText || tr.finalText);
      dlTurnEnd("aborted");
    } else if (err instanceof AgentLoopError || err instanceof BudgetExhaustedError) {
      endTurn("guardrail", tr.finalText);
      dlTurnEnd("guardrail");
    } else {
      endTurn("error", tr.partialText || tr.finalText);
      dlTurnEnd("error", err);
    }
    // A guardrail that summarised first (AgentLoopError) already fired Stop.
    if (!tr.stopped) await fireStopFailureHook(opts, stopFailureKind(err));
    throw err;
  } finally {
    await gitDelta?.finish().catch(() => undefined);
  }
}

async function runAgentTurnInner(opts: AgentTurnOpts, tr: TurnTrace): Promise<void> {
  // Model profiles (#999): caps and guardrail thresholds follow the model.
  const modelProfile = modelProfileFor(opts.model);
  const maxToolContentChars =
    modelProfile?.caps?.maxToolContentChars ??
    toolOutputCapForContextWindow(getModelOrInfer(opts.model).contextWindow);
  const turnStart = tr.startedAt;
  const { trace, turnId } = tr;
  const notifyGuardrail = (ev: GuardrailEvent): void => {
    // completion_nudge is recorded as its own `completion_check` event.
    if (ev.kind !== "completion_nudge") trace.emit("guardrail", { kind: ev.kind, message: ev.message }, turnId);
    opts.callbacks.onGuardrail?.(ev);
  };
  /** Trace a tool call the loop answered itself (guardrail, redirect, unavailable). */
  const traceBlocked = (tc: ToolCall, result: ToolResult, errorCode: string, redirected = false): void => {
    if (!trace.enabled) return;
    const argsBlob = trace.blob(tc.function.arguments) ?? "";
    trace.emit(
      "tool_call",
      {
        tool_call_id: tc.id,
        name: tc.function.name,
        args_blob: argsBlob,
        ...(tc.function.arguments.length <= 2048 ? { args_inline: parseArgsObject(tc.function.arguments) } : {}),
        needs_permission: false,
        code_mode_redirected: redirected,
      },
      turnId,
    );
    const blob = trace.blob(result.content) ?? "";
    const bytes = Buffer.byteLength(result.content, "utf8");
    trace.emit(
      "tool_result",
      {
        tool_call_id: tc.id,
        name: tc.function.name,
        ok: false,
        error_code: errorCode,
        raw_blob: blob,
        raw_bytes: bytes,
        reduced_blob: blob,
        reduced_bytes: bytes,
        duration_ms: 0,
      },
      turnId,
    );
  };
  logger.info("turn:start", { sessionId: opts.sessionId, codeMode: opts.codeMode ?? false });
  const max = opts.maxToolIterations ?? 200;
  const limitBehavior: ToolLimitBehavior =
    opts.toolLimitBehavior ?? (opts.continueOnLimit ? "continue" : "throw");
  const requestedCeiling = opts.maxTotalToolIterations;
  const hardCeiling = Math.max(
    max,
    requestedCeiling !== undefined && Number.isFinite(requestedCeiling) && requestedCeiling > 0
      ? Math.floor(requestedCeiling)
      : max * 5,
  );
  // Code Mode runs model-written code, which only the isolated-vm sandbox
  // can contain. Without it (or after the sandbox process crashed repeatedly
  // this session) the turn uses direct tools (each permission-checked as
  // usual) and the user is told once per session why.
  let codeMode = opts.codeMode ?? false;
  if (codeMode) {
    const unavailable = (await secureSandboxUnavailableReason()) ?? codeModeCrashDisabledReason(opts.sessionId);
    if (unavailable) {
      codeMode = false;
      logger.warn("code_mode:sandbox_unavailable", { sessionId: opts.sessionId, error: unavailable });
      const warning = takeSandboxUnavailableWarning(opts.sessionId, unavailable);
      if (warning) opts.callbacks.onWarning?.(warning);
    }
  }

  // M6.1: fire the Stop hook when the agent finishes its turn (normally,
  // stopped at the iteration limit, or after a guardrail's final summary).
  // Skipped on abort and on error paths that never produced an answer.
  const fireStopHook = async (): Promise<void> => {
    if (opts.signal.aborted) return;
    tr.stopped = true;
    if (!opts.hooks?.hasEnabledHooks("Stop")) return;
    try {
      await opts.hooks.fire(
        "Stop",
        {
          event: "Stop",
          session_id: opts.sessionId ?? null,
          cwd: opts.cwd,
          ...lastAssistantMessage(opts.messages),
        },
        null,
      );
    } catch {
      // best-effort — must not crash turn cleanup
    }
  };

  // Pre-turn phase (#951): memory recall, skill routing and the delegation
  // directive live in pre-turn.ts, so every host gets them identically.
  // Anchor for the transient per-turn directive (see withTurnDirective).
  const turnUserMessage = [...opts.messages].reverse().find((m) => m.role === "user");
  // Claude Code-style JSONL transcript beside the session file (#892): what
  // hook payloads' transcript_path points at. Appended as the turn runs.
  const transcript = sessionTranscript(opts.sessionId, opts.cwd);
  // The turn's prompt, unless the turn resumes without one (history already ends past it).
  if (transcript && turnUserMessage && opts.messages.lastIndexOf(turnUserMessage) > opts.messages.findLastIndex((m) => m.role === "assistant")) {
    transcript.appendUser(turnUserMessage);
  }
  const preTurn = await prepareTurn(opts);
  const { lastUserPrompt, delegationDirective, skillResult, memoryRecallDebug, memoryRecalledCount, preTurnMs } = preTurn;
  const userPromptPreview = lastUserPrompt.slice(0, 200);
  // Exploration budget: a headless brief that names files should edit them,
  // not spend the whole turn reading. Active only for headless turns whose
  // prompt names at least one file, unless the host overrides the budget.
  const explorationFiles = filesNamedInPrompt(lastUserPrompt);
  const noEditsExpected = opts.headless === true && promptDeclaresNoEdits(lastUserPrompt);
  const explorationBudget =
    opts.explorationBudget !== undefined && Number.isFinite(opts.explorationBudget)
      ? Math.max(0, Math.floor(opts.explorationBudget))
      : opts.headless === true && !noEditsExpected && explorationFiles.length > 0
        ? EXPLORATION_BUDGET
        : 0;
  let explorationSteps = 0;
  let explorationNudges = 0;
  const resetExploration = (): void => {
    explorationSteps = 0;
    explorationNudges = 0;
  };

  let toolDefs: ReturnType<typeof toOpenAIToolDefs>;
  let codeModeApiString = "";

  // Code Mode: most tools live inside execute_code's API, but long-running or
  // parallel tools (subagents) stay direct tools — the sandbox is synchronous
  // and time-limited, so it can neither host them nor run them concurrently.
  // Model profiles (#999): the schemas the model sees may differ from the
  // module-level tools (e.g. DeepSeek's strict `edit`), so apply the profile
  // before building both the direct defs and the Code Mode API.
  const profiledTools = applyToolProfile(opts.tools, opts.model);
  const sandboxTools = profiledTools.filter((tool) => !tool.codeModeDirect);
  const directTools = profiledTools.filter((tool) => tool.codeModeDirect);
  if (codeMode) {
    const toolsKey = stableStringify(sandboxTools);
    const cached = codeModeApiCache.get(toolsKey);
    if (cached) {
      codeModeApiString = cached;
    } else {
      codeModeApiString = generateTypeScriptApi(sandboxTools);
      codeModeApiCache.set(toolsKey, codeModeApiString);
    }
    toolDefs = [
      {
        type: "function",
        function: {
          name: "execute_code",
          description:
            `Write and execute TypeScript code to accomplish your task.\n\n` +
            `Available APIs:\n${codeModeApiString}\n\n` +
            `Use console.log() to return results. Only console.log output is sent back to you.\n\n` +
            `The sandbox has no Node built-ins: no require, process, fs, or imports. Only the api.* calls above are available.\n\n` +
            `IMPORTANT — explore through code, not direct tools: to read files, run shell commands, grep, or glob, ` +
            `call api.read(...), api.bash(...), api.grep(...), api.glob(...) INSIDE this code block and console.log only what you need. ` +
            `Do NOT call read/bash/grep/glob as separate tools — their full output floods your context, while here only what you log returns. ` +
            `Batch multiple reads/greps/commands into a single execute_code call.\n\n` +
            `Mutating calls (edit, write, bash, …) run one at a time in call order even inside Promise.all; ` +
            `apply edits to the same file sequentially and re-read the file before editing it again.` +
            (directTools.length > 0
              ? `\n\nNot in this API — call these as separate tools instead: ${directTools.map((t) => t.name).join(", ")}.`
              : ""),
          parameters: {
            type: "object",
            properties: {
              code: {
                type: "string",
                description: "TypeScript code to execute. Use the api object to call available tools.",
              },
              reasoning: {
                type: "string",
                description: "Brief reasoning about what the code does.",
              },
            },
            required: ["code"],
            additionalProperties: false,
          },
        },
      },
      ...toOpenAIToolDefs(directTools),
    ];
  } else {
    toolDefs = toOpenAIToolDefs(profiledTools);
  }

  let turn = 0;
  let lastUsage: Usage | null = null;
  /** Output characters streamed by the current attempt (text, reasoning, tool args). */
  let liveOutputChars = 0;
  /** Prompt tokens for the current attempt, estimated if the provider never reports usage. */
  let livePromptTokens = 0;

  // Anti-loop guardrail: track recent tool call signatures to detect thrashing
  const recentToolCalls: string[] = [];
  const LOOP_WINDOW = 8;
  const LOOP_THRESHOLD = modelProfile?.guardrails?.loopThreshold ?? 2; // default: the 3rd identical call triggers the guardrail
  // Per-turn page cursor for repeated whole-file reads, keyed by path. The
  // cursor used to be derived from `recentToolCalls`, so any unrelated call in
  // between reset the count and the model was handed the same outline again —
  // it saw no progress and repeated until the guardrail blocked it. A monotonic
  // per-file cursor always moves forward, and it is cleared when that file is
  // edited so "edit, then re-read to verify" is never treated as a repeat.
  const readPages = new Map<string, number>();
  // Per-batch duplicate-read tracking: path → signatures of reads already
  // served in this model step. A duplicate in the same step gets the same
  // result as the first read (no paging) with a note; cleared on edit/write.
  const batchReadsByPath = new Map<string, Set<string>>();
  const isBatchReadDuplicate = (path: string, readArgs: Record<string, unknown>): boolean => {
    const signature = stableStringify(readArgs);
    let seen = batchReadsByPath.get(path);
    if (!seen) {
      seen = new Set();
      batchReadsByPath.set(path, seen);
    }
    if (seen.has(signature)) return true;
    seen.add(signature);
    return false;
  };
  const clearBatchReadsFor = (path: string): void => {
    batchReadsByPath.delete(path);
  };
  /**
   * Advance the page cursor for a whole-file read of `path`. Shared by direct
   * `read` calls and `api.read` inside Code Mode (#1080), so both draw on one
   * per-file budget and both move forward on a repeat.
   */
  const advanceReadPage = (path: string): { kind: "first" } | { kind: "page"; page: number } | { kind: "exhausted" } => {
    const served = readPages.get(path) ?? 0;
    if (served === 0) {
      readPages.set(path, 1);
      return { kind: "first" };
    }
    if (served <= MAX_READ_PAGES) {
      readPages.set(path, served + 1);
      return { kind: "page", page: served };
    }
    return { kind: "exhausted" };
  };
  // `execute_code` scripts whose last run was served a new read page. Repeating
  // such a script is paging through a file, not a loop: the guard lets it run.
  // The read budget (MAX_READ_PAGES per file) still bounds the repeats.
  const codeModeProgress = new Set<string>();
  // Calls that already failed on their arguments (invalid_args). The same
  // arguments can never succeed, so a repeat is blocked on the first retry
  // instead of after LOOP_THRESHOLD — the model hears the original error and
  // is told to change the call, rather than burning three identical red rows.
  const failedArgSignatures = new Map<string, string>();

  // Web-fetch volume limits span the session; individual hosts are not treated
  // as loops because research often needs several pages from the same site.
  const webFetchHistory = sessionToolState(opts.sessionId).webFetchHistory;
  let webFetchesThisTurn = 0;
  // Per-turn counter of Code Mode redirect nudges (capped by MAX_CODE_MODE_REDIRECTS).
  let codeModeRedirects = 0;
  const noteCodeModeRedirect = (): void => {
    if (codeModeRedirects === MAX_CODE_MODE_REDIRECTS) {
      trace.emit(
        "guardrail",
        {
          kind: "code_mode_redirect_cap",
          message: `Code Mode redirect cap (${MAX_CODE_MODE_REDIRECTS}) reached — direct tool calls now execute normally.`,
        },
        turnId,
      );
    }
  };
  const MAX_WEB_FETCH_PER_TURN = modelProfile?.caps?.webFetchPerTurn ?? 5;

  let cumulativePromptTokens = 0;
  let iter = 0;
  let totalIter = 0;
  let budgetExhausted = false;
  let loopExhausted = false;
  /** The last detected loop included side-effecting thrash (see the finalize path). */
  let loopWasThrashing = false;
  let loopRecoveries = 0;
  let completionNudges = 0;
  let prCiNudges = 0;
  // Completion gate: a still-running background job or a failed test run
  // must be resolved (or stated plainly) before the final answer, once a turn.
  let completionGateNudged = false;
  const completionGateState: CompletionGateState = {};
  const headlessContractState: HeadlessContractState = { filesEdited: false };
  let headlessContractNudged = false;
  /** Consecutive sleep/poll steps this turn (see SLEEP_POLL_THRESHOLD). */
  let sleepPollStreak = 0;
  /** Automatic continuations after a length-truncated, tool-free reply. */
  let lengthContinues = 0;
  // Set when a guardrail decides the turn must end: the next request is a
  // final, tool-free summary and the turn finishes after it.
  let finalizeReason: "loop" | "limit_ceiling" | "loop_stall" | null = null;

  // Stall guardrail: totalIter value of the last iteration that changed a
  // file (successful write/edit), plus warning windows already granted. A
  // turn that goes `stallIterations` tool calls with no file change is a
  // runaway loop; it gets one warning window, then a final summary.
  // A read-only brief never edits, so no-file-change is not a stall signal;
  // the loop guardrail and hard iteration ceiling still bound the turn.
  const stallIterations = noEditsExpected
    ? 0
    : Math.max(
        0,
        Math.floor(
          opts.stallIterations !== undefined && Number.isFinite(opts.stallIterations)
            ? opts.stallIterations
            : MAX_STALL_ITERATIONS,
        ),
      );
  let lastProgressIter = 0;
  let stallWarnings = 0;

  // Task auto-advance heuristic: track tasks state and mutating tools since
  // the last tasks_set so we can nudge the UI forward when the model forgets.
  let currentTasks: Task[] = [];
  let mutatingToolsSinceLastTasksSet = 0;
  /** #950: verification runs since the last edit, and the one-time nudge. */
  let verificationRunsSinceLastEdit = 0;
  let verificationReminder: string | undefined;
  /** Bookkeeping-only steps seen this turn, and the transient reminder. */
  let bookkeepingNudges = 0;
  let bookkeepingReminder: string | undefined;
  const MUTATING_TOOLS = new Set(["write", "edit", "bash"]);
  /** Tools that update harness state but produce no substantive work. A step
   *  made of only these burned a full model request on bookkeeping alone. */
  const BOOKKEEPING_TOOLS = new Set(["tasks_set", "memory_remember", "memory_forget"]);
  /** Read-only lookup tools. Consecutive steps of one lone lookup each burn a
   *  full model request — TTFT on the whole context — per file, when the
   *  independent calls could have gone out in one parallel response. */
  const LOOKUP_TOOLS = new Set(["read", "grep", "glob"]);
  /** A tool iteration that only looked things up: all direct read/grep/glob
   *  calls, or a single execute_code script that only calls api.read/grep/glob. */
  const isLookupOnlyIteration = (calls: ToolCall[]): boolean => {
    if (calls.length === 0) return false;
    if (calls.every((tc) => LOOKUP_TOOLS.has(tc.function.name))) return true;
    if (calls.length === 1 && calls[0]!.function.name === "execute_code") {
      const code = parseArgsObject(calls[0]!.function.arguments).code;
      return typeof code === "string" && isLookupOnlyCode(code);
    }
    return false;
  };
  /** Consecutive lone-lookup steps seen this turn, nudges given, reminder.
   *  lastLookupKey dedupes re-reads of the same target: those are pagination
   *  loops (handled by the read-pages guardrail), not batchable lookups. */
  let loneLookupStreak = 0;
  let lastLookupKey: string | undefined;
  let lookupNudges = 0;
  let lookupReminder: string | undefined;
  const AUTO_ADVANCE_THRESHOLD = 3;
  /** #950: verification runs after the last edit before the soft nudge. */
  const VERIFICATION_REMINDER_THRESHOLD = 3;
  const originalOnTasks = opts.callbacks.onTasks;
  const wrappedOnTasks = (tasks: Task[]) => {
    currentTasks = tasks;
    mutatingToolsSinceLastTasksSet = 0;
    originalOnTasks?.(tasks);
  };

  // Background subagents that finished (during this turn or since the last
  // one) are delivered like steering input: at the next tool boundary, or
  // before the final answer ends the turn — no polling.
  const drainBackgroundResults = (): ChatMessage[] => {
    const notices: ChatMessage[] = workerRegistry.takeUndelivered(opts.sessionId)
      .map((w) => ({ role: "user", content: `[Automatic notice — not typed by the user] ${finishedReport(w)}` }) as ChatMessage);
    // Foreground bash commands handed off to background jobs (#1101) finish
    // while the agent does other work; deliver their outcome the same way.
    for (const record of drainFinishedHandoffs(opts.sessionId, opts.jobsDbPath)) {
      notices.push({ role: "user", content: `[Automatic notice — not typed by the user] ${renderHandoffCompletion(record, opts.jobsDbPath)}` });
    }
    for (const notice of notices) transcript?.appendUser(notice, { meta: true });
    return notices;
  };
  const appendPendingInput = (): number => {
    const typed = opts.drainPendingInput?.() ?? [];
    for (const msg of typed) if (msg.role === "user") transcript?.appendUser(msg);
    const pending = [...typed, ...drainBackgroundResults()];
    for (const msg of pending) opts.messages.push(msg);
    return pending.length;
  };
  // Results that arrived between turns go in before this turn's first request.
  for (const msg of drainBackgroundResults()) opts.messages.push(msg);

  // Telemetry labels (trace analysis Nov 2026, item 1): requestIds join the
  // cost-debug rows to the request log, and exactly one outcome row per turn
  // records how the turn ended.
  const turnRequestIds: string[] = [];
  let outcomeRecorded = false;
  const recordOutcome = (outcome: TurnOutcome, detail?: string): void => {
    if (outcomeRecorded || !opts.sessionId) return;
    outcomeRecorded = true;
    // Real usage if the provider sent any this turn; otherwise estimate what
    // had streamed when the user interrupted, and mark it as an estimate.
    const streamedCompletionTokens = approxTokens(liveOutputChars);
    const usage = lastUsage ?? {
      prompt_tokens: livePromptTokens,
      completion_tokens: streamedCompletionTokens,
      total_tokens: livePromptTokens + streamedCompletionTokens,
    };
    void logTurnOutcome({
      sessionId: opts.sessionId,
      turn,
      outcome,
      ...(detail ? { detail } : {}),
      durationMs: Math.round(performance.now() - turnStart),
      usage,
      ...(lastUsage ? {} : { usageEstimated: true }),
    });
  };
  // User stops arrive as an abort wherever the loop happens to be.
  const onAbortOutcome = (): void => recordOutcome("aborted");
  opts.signal.addEventListener("abort", onAbortOutcome, { once: true });

  try {
  // (The body of this loop predates the try/catch and keeps its indentation;
  //  the wrapper exists only to label abnormal exits in logTurnOutcome.)
  while (true) {
    // Budget enforcement: before starting a new turn, if we've already hit the
    // limit, run one final synthesis turn and then signal budget exhaustion.
    if (budgetExhausted) {
      opts.messages.push({
        role: "system",
        content:
          "You have reached the cumulative input token budget for this session. " +
          "Please synthesize your findings and provide a final summary of what was accomplished.",
      });
    }

    if (finalizeReason === null && totalIter >= hardCeiling) {
      finalizeReason = "limit_ceiling";
      opts.messages.push({
        role: "system",
        content:
          `You have reached the hard safety ceiling of ${hardCeiling} tool iterations for this turn. ` +
          "Do not call any more tools. Summarize what you accomplished, what remains unfinished, " +
          "and the concrete next steps needed to complete the task.",
      });
      notifyGuardrail({
        kind: "limit_ceiling",
        message: `Tool-iteration ceiling (${hardCeiling}) reached — wrapping up the turn with a summary.`,
        totalIterations: totalIter,
      });
    } else if (
      finalizeReason === null &&
      stallIterations > 0 &&
      totalIter - lastProgressIter >= stallIterations
    ) {
      const stalledFor = totalIter - lastProgressIter;
      if (stallWarnings < MAX_STALL_WARNINGS) {
        stallWarnings++;
        // Grant one more window: the model may be mid-investigation. Only a
        // stall that survives it finalizes the turn.
        lastProgressIter = totalIter;
        opts.messages.push({
          role: "system",
          content:
            `You have made ${stalledFor} consecutive tool calls without changing any files. ` +
            "If you are stuck on the same sub-problem, stop retrying and either change approach, " +
            "ask the user, or state what you need. If the task is actually finished or blocked on " +
            "external input, end your turn now. If this run keeps making no file progress, " +
            "it will be ended automatically with a summary.",
        });
        notifyGuardrail({
          kind: "loop_stall",
          message: `No file changes in ${stalledFor} tool iterations — warned the agent to change approach or wrap up.`,
          iterationsWithoutProgress: stalledFor,
          final: false,
        });
      } else {
        finalizeReason = "loop_stall";
        opts.messages.push({
          role: "system",
          content:
            `The turn has run ${stalledFor} more tool iterations without any file changes despite the earlier warning. ` +
            "Do not call any more tools. Summarize what you found, what is blocking progress, " +
            "and the concrete next step needed.",
        });
        notifyGuardrail({
          kind: "loop_stall",
          message: `Still no file changes after the stall warning — ending the turn with a summary (${stalledFor} iterations without progress).`,
          iterationsWithoutProgress: stalledFor,
          final: true,
        });
      }
    } else if (finalizeReason === null && iter >= max) {
      if (limitBehavior === "continue") {
        opts.messages.push({
          role: "system",
          content:
            "You have reached the tool-call limit for this session. " +
            "The counter has been reset so you can continue working. Please proceed with your task.",
        });
        iter = 0;
        notifyGuardrail({
          kind: "limit_reset",
          message: `Tool-call limit (${max}) reached — counter reset automatically (${totalIter}/${hardCeiling} total).`,
          totalIterations: totalIter,
        });
      } else if (limitBehavior === "stop") {
        notifyGuardrail({
          kind: "limit_stopped",
          message: `Tool-call limit (${max}) reached — turn stopped.`,
          totalIterations: totalIter,
        });
        tr.endReason = "guardrail";
        recordOutcome("guardrail", "limit");
        await fireStopHook();
        return;
      } else {
        throw new Error(`autopilot: tool iteration limit reached (${max})`);
      }
    }

    iter++;
    totalIter++;
    turn++;
    const previousMessages = opts.messages.slice();
    const toolCalls: ToolCall[] = [];
    const toolResults: ToolResult[] = [];
    batchReadsByPath.clear();
    /** Set when any tool call this iteration successfully changes a file —
     *  the stall guardrail's progress signal. */
    let iterationMadeProgress = false;
    let content = "";
    let reasoning = "";
    let finishReason: string | null = null;
    let responseMeta: ResponseMeta | undefined;
    /** This response's own usage (lastUsage carries over from earlier responses). */
    let responseUsage: Usage | null = null;
    let reasoningDetails: ReasoningDetail[] = [];
    tr.partialText = "";
    opts.callbacks.onAssistantStart?.();

    const stripReasoning = shouldStripReasoning(
      providerPresetOf(llmAuthOf(opts)).compat,
      opts.callbacks.onWarning,
    );
    const shadowStrip = readEnv("SHADOW_STRIP") === "1";
    const keepLastRaw = readEnv("REASONING_KEEP_LAST");
    const keepLast = keepLastRaw ? parseInt(keepLastRaw, 10) : 1;

    let shadowStripMetrics:
      | { originalApproxTokens: number; strippedApproxTokens: number; savingsPct: number }
      | undefined;

    /** History → the exact messages sent for this request. */
    const buildApiMessages = (): ChatMessage[] => {
      let out = opts.messages;
      if (stripReasoning || shadowStrip) {
        const stripped = stripHistoricalReasoning(opts.messages, {
          keepLast: Number.isNaN(keepLast) ? 1 : keepLast,
        });
        if (shadowStrip) {
          const originalApproxTokens = analyzePrompt(opts.messages).reduce((sum, sec) => sum + sec.approxTokens, 0);
          const strippedApproxTokens = analyzePrompt(stripped).reduce((sum, sec) => sum + sec.approxTokens, 0);
          shadowStripMetrics = {
            originalApproxTokens,
            strippedApproxTokens,
            savingsPct:
              originalApproxTokens > 0
                ? Math.round(((originalApproxTokens - strippedApproxTokens) / originalApproxTokens) * 100)
                : 0,
          };
        }
        if (stripReasoning) out = stripped;
      }
      if (opts.keepLastImageTurns !== undefined) {
        out = stripOldImages(out, opts.keepLastImageTurns);
      }
      // Per-turn delegation guidance is request-only: it reaches the model on
      // every iteration of this turn, regardless of skill routing, and is never
      // persisted into history or the system prompt.
      const withDirective = withTurnDirective(out, delegationDirective, turnUserMessage);
      // #950: keep the live plan in front of the model without another tool
      // call. Light turns skip it; the plan is usually one step there.
      const planReminder =
        opts.planReminder !== false && opts.intentClassification?.tier !== "light"
          ? buildPlanReminder(currentTasks)
          : undefined;
      const reminders = [planReminder, verificationReminder, bookkeepingReminder, lookupReminder].filter(Boolean).join("\n");
      return withPlanReminder(withDirective, reminders || undefined);
    };

    // Every request: each tool call has exactly one result, right after it
    // (an interrupt or a late tool result may have left it otherwise).
    const repairedResults = normalizeToolResults(opts.messages);
    if (repairedResults > 0) logger.warn("history:tool_results_repaired", { sessionId: opts.sessionId, changes: repairedResults });
    let apiMessages = buildApiMessages();
    let promptTokens = estimatePromptTokens(apiMessages);
    // A local server's own context, asked once per process (models/local-context.ts):
    // the budget below then uses it, and the tool definitions it counts too.
    const llmAuth = llmAuthOf(opts);
    const localEndpoint = llmAuth.customEndpoint ?? resolveCustomEndpoint(); // as runKimi resolves it
    const servedContext = await localContextLength(localEndpoint, opts.model);
    const toolTokens = servedContext ? approxTokens(JSON.stringify(toolDefs ?? []).length) : 0;
    // The API rejects when `input + max_completion_tokens > ctxWindow`, so the
    // budget comes from those exact terms plus a margin for estimator drift.
    const maxPromptTokens = Math.max(1, effectiveInputBudget(opts.model, opts.maxCompletionTokens) - toolTokens);
    if (promptTokens > maxPromptTokens && opts.compaction) {
      // One bounded pass: archive older complete turns (raw content stays in
      // the artifact store), keep the active turn, then re-estimate.
      const requestOverhead = Math.max(0, promptTokens - estimatePromptTokens(opts.messages));
      const outcome = compactToFit(opts.messages, maxPromptTokens - requestOverhead, opts.compaction);
      if (outcome) {
        opts.messages.splice(0, opts.messages.length, ...outcome.messages);
        apiMessages = buildApiMessages();
        promptTokens = estimatePromptTokens(apiMessages);
        const info = {
          tokensBefore: outcome.tokensBefore,
          tokensAfter: outcome.tokensAfter,
          turnsRemoved: outcome.turnsRemoved,
          artifactsArchived: outcome.artifactsArchived,
          budgetTokens: maxPromptTokens,
        };
        logger.info("context:compacted", { sessionId: opts.sessionId, ...info });
        trace.emit(
          "compaction",
          {
            method: "preflight",
            tokens_before: info.tokensBefore,
            tokens_after: info.tokensAfter,
            turns_removed: info.turnsRemoved,
            artifacts_archived: info.artifactsArchived,
          },
          turnId,
        );
        opts.callbacks.onCompacted?.(info);
        // Buffered edit events (#1073): compaction is a flush point — one
        // batched extraction call, fire-and-forget so compaction never waits on it.
        void opts.memoryManager
          ?.flushSessionEdits(opts.sessionId ?? "default", opts.signal)
          .catch((err) =>
            logger.debug("memory:flush_error", {
              sessionId: opts.sessionId,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
      }
    }
    // Past the compaction budget, a local server still takes the prompt while
    // it leaves room for a reply (the client lowers max_tokens to fit).
    const promptLimit = servedContext ? Math.max(maxPromptTokens, servedPromptLimit(servedContext) - toolTokens) : maxPromptTokens;
    if (promptTokens > promptLimit) {
      logger.warn("context:irreducible", { sessionId: opts.sessionId, promptTokens, budgetTokens: promptLimit });
      if (servedContext) {
        throw new ContextBudgetError(
          promptTokens,
          promptLimit,
          servedContext,
          localContextMessage({
            promptTokens: promptTokens + toolTokens,
            contextLength: servedContext,
            model: opts.model,
            providerId: localProviderOf(localEndpoint),
            providerName: providerPresetOf(llmAuth).name,
          }),
        );
      }
      throw new ContextBudgetError(promptTokens, maxPromptTokens, getModelOrInfer(opts.model).contextWindow);
    }

    livePromptTokens = estimatePromptTokens(apiMessages);
    logger.debug("turn:api_request", { sessionId: opts.sessionId, messageCount: apiMessages.length });
    // Transient host failures (5xx, 429, resets, a stream that dies mid-answer)
    // retry this one model call: tools from earlier steps of the turn already
    // ran and are in history, so they never run again. Nothing from a failed
    // attempt reaches history: the assistant message is built only after a
    // stream completes, and tool calls only run once it has.
    const maxModelRetries = modelRetryCount(opts.modelRetries);
    // One hard-compaction recovery per turn, after the provider refuses the prompt size.
    let contextRecovered = false;
    const usageBeforeCall: Usage | null = lastUsage;
    const toolsUsedBeforeCall = tr.toolsUsed.length;
    for (let retries = 0; ; retries++) {
      // Generate the id here so the cost-debug rows can join to the request
      // log's TTFT/stream events (keyed by this requestId), retries included.
      const requestId = crypto.randomUUID();
      turnRequestIds.push(requestId);
      liveOutputChars = 0;
      try {
        const events = runKimi({
          onLargeBody: (warning) => opts.callbacks.onWarning?.(warning),
          onNotice: (message) => opts.callbacks.onInfo?.(message),
          ...(opts.privateHttpWarnings ? { privateHttpWarnings: opts.privateHttpWarnings } : {}),
          ...llmAuthOf(opts),
          model: opts.model,
          requestId,
          messages: apiMessages,
          tools: toolDefs,
          signal: opts.signal,
          temperature: opts.temperature,
          maxCompletionTokens: opts.maxCompletionTokens,
          reasoningEffort: opts.reasoningEffort,
          sessionId: opts.sessionId,
          idleTimeoutMs: opts.idleTimeoutMs ?? 60_000,
          postFirstByteIdleTimeoutMs: opts.postFirstByteIdleTimeoutMs,
          // Retried here, where a failure after the stream started is retried too.
          networkRetries: 0,
          trace,
          turnId,
        });

        let gotFirstChunk = false;
        for await (const ev of events) {
          if (!gotFirstChunk) {
            gotFirstChunk = true;
            logger.debug("turn:api_first_chunk", { sessionId: opts.sessionId });
          }
          switch (ev.type) {
            case "response_meta":
              responseMeta = ev.meta;
              opts.callbacks.onResponseMeta?.(ev.meta);
              break;
            case "reasoning_details":
              reasoningDetails = mergeReasoningDetails(reasoningDetails, ev.details);
              break;
            case "reasoning":
              reasoning += ev.delta;
              liveOutputChars += ev.delta.length;
              opts.callbacks.onReasoningDelta?.(ev.delta);
              break;
            case "text":
              content += ev.delta;
              tr.partialText = content;
              liveOutputChars += ev.delta.length;
              opts.callbacks.onTextDelta?.(ev.delta);
              break;
            case "tool_call_start":
              opts.callbacks.onToolCallStart?.(ev.index, ev.id, ev.name);
              break;
            case "tool_call_args":
              liveOutputChars += ev.argsDelta.length;
              opts.callbacks.onToolCallArgs?.(ev.index, ev.argsDelta);
              break;
            case "tool_call_complete": {
              const callArgs = validateToolArguments(ev.arguments, ev.name, ev.id, ev.finishReason, opts.sessionId);
              const call: ToolCall = {
                id: ev.id,
                type: "function",
                function: { name: normalizeToolName(ev.name, opts.tools), arguments: callArgs },
                ...(ev.extra ? { extra_content: ev.extra } : {}),
              };
              toolCalls.push(call);
              tr.toolsUsed.push(call.function.name);
              opts.callbacks.onToolCallFinalized?.(call);
              break;
            }
            case "usage":
              lastUsage = ev.usage;
              responseUsage = ev.usage;
              opts.callbacks.onUsage?.(ev.usage);
              break;
            case "done":
              finishReason = ev.finishReason;
              break;
          }
        }
        break;
      } catch (err) {
        if (opts.signal.aborted) throw err;
        // The window the provider actually serves can be smaller than the one it
        // advertises: a router in front of many models reports the largest, and a
        // proxied model rejects at its own limit. The preflight estimate passes,
        // the provider refuses the request, and the turn dies with "input exceeds
        // the context window". Learn the observed limit, compact hard once, and
        // send the same request again: nothing ran yet, so no tool repeats.
        if (!contextRecovered && isContextLengthError(err) && opts.compaction) {
          contextRecovered = true;
          const observed = Math.max(4_000, promptTokens);
          noteServedContextWindow(opts.model, observed);
          const target = Math.max(4_000, Math.min(Math.floor(maxPromptTokens / 2), Math.floor(observed / 2)));
          const outcome = compactToFit(opts.messages, target, opts.compaction);
          if (outcome) {
            opts.messages.splice(0, opts.messages.length, ...outcome.messages);
            apiMessages = buildApiMessages();
            logger.warn("context:compacted_after_rejection", {
              sessionId: opts.sessionId,
              observedPromptTokens: observed,
              budgetTokens: target,
              turnsRemoved: outcome.turnsRemoved,
            });
            trace.emit(
              "compaction",
              {
                method: "provider_rejection",
                tokens_before: outcome.tokensBefore,
                tokens_after: outcome.tokensAfter,
                turns_removed: outcome.turnsRemoved,
                artifacts_archived: outcome.artifactsArchived,
              },
              turnId,
            );
            opts.callbacks.onCompacted?.({
              tokensBefore: outcome.tokensBefore,
              tokensAfter: outcome.tokensAfter,
              turnsRemoved: outcome.turnsRemoved,
              artifactsArchived: outcome.artifactsArchived,
              budgetTokens: target,
            });
            content = "";
            reasoning = "";
            finishReason = null;
            reasoningDetails = [];
            toolCalls.length = 0;
            tr.toolsUsed.length = toolsUsedBeforeCall;
            tr.partialText = "";
            responseMeta = undefined;
            responseUsage = null;
            lastUsage = usageBeforeCall;
            liveOutputChars = 0;
            retries -= 1; // a recovery is not one of the transient retries
            continue;
          }
        }
        if (!shouldRetryModelCall(err, retries, maxModelRetries)) {
          if (retries > 0 && isTransientModelError(err)) {
            throw new ModelHostError(retries + 1, err, { freeTier: opts.providerId === DL_PROVIDER_ID });
          }
          throw err;
        }
        const discardedText = content;
        content = "";
        reasoning = "";
        finishReason = null;
        reasoningDetails = [];
        toolCalls.length = 0;
        tr.toolsUsed.length = toolsUsedBeforeCall;
        tr.partialText = "";
        responseMeta = undefined;
        responseUsage = null;
        lastUsage = usageBeforeCall;
        liveOutputChars = 0;
        const delayMs = modelRetryDelay(retries, retryAfterOf(err), opts.retryRandom);
        const line = modelRetryLine(retries + 1, maxModelRetries, err);
        logger.warn("turn:model_retry", {
          sessionId: opts.sessionId,
          retry: retries + 1,
          delayMs,
          discardedChars: discardedText.length,
          error: err instanceof Error ? err.message : String(err),
        });
        if (opts.callbacks.onModelRetry) {
          opts.callbacks.onModelRetry({ retry: retries + 1, maxRetries: maxModelRetries, delayMs, line, discardedText, error: err });
        } else {
          opts.callbacks.onInfo?.(line);
        }
        await (opts.retrySleep ?? sleepUnlessAborted)(delayMs, opts.signal);
        if (opts.signal.aborted) throw new DOMException("aborted", "AbortError");
      }
    }

    if (opts.signal.aborted) throw new DOMException("aborted", "AbortError");

    if (lastUsage) {
      if (typeof lastUsage.cost === "number") tr.costUsd += lastUsage.cost;
      opts.callbacks.onUsageFinal?.(lastUsage, responseMeta);
      cumulativePromptTokens += lastUsage.prompt_tokens;
      // Flip the budget flag regardless of whether this turn produced tool
      // calls — a long pure-text turn past the cap should still trip the
      // limit. The no-tools branch below short-circuits to BudgetExhaustedError
      // instead of an extra synthesis turn. (RF-5 / OP-9.)
      if (
        !budgetExhausted &&
        opts.maxInputTokens !== undefined &&
        opts.maxInputTokens > 0 &&
        cumulativePromptTokens >= opts.maxInputTokens
      ) {
        budgetExhausted = true;
      }
    }

    const assistantMsg: ChatMessage = {
      role: "assistant",
      content: content ? sanitizeString(content) : null,
      ...(reasoning ? { reasoning_content: sanitizeString(reasoning) } : {}),
      ...(reasoningDetails.length ? { reasoning_details: reasoningDetails } : {}),
      ...(toolCalls.length
        ? {
            tool_calls: toolCalls.map((tc) => ({
              ...tc,
              function: {
                name: tc.function.name,
                arguments: sanitizeString(tc.function.arguments),
              },
            })),
          }
        : {}),
    };
    if (finalizeReason !== null) {
      // Final summary pass: never execute tools, and don't leave dangling
      // tool_calls in history (they'd have no matching tool results).
      delete assistantMsg.tool_calls;
      if (!assistantMsg.content) {
        assistantMsg.content =
          finalizeReason === "loop"
            ? "Stopped: I kept repeating blocked tool calls and could not make further progress on this task."
            : finalizeReason === "loop_stall"
              ? "Stopped: the turn ran many tool calls without changing any files, so it was ended to avoid a runaway loop."
              : `Stopped: reached the ${hardCeiling}-iteration safety ceiling for this turn before finishing.`;
      }
    }
    opts.messages.push(assistantMsg);
    transcript?.appendAssistant(assistantMsg, {
      model: responseMeta?.model ?? opts.model,
      usage: responseUsage,
      ...(responseMeta?.generationId ? { responseId: responseMeta.generationId } : {}),
    });
    tr.finalText = typeof assistantMsg.content === "string" ? assistantMsg.content : null;
    opts.callbacks.onAssistantFinal?.(assistantMsg);

    if (finalizeReason !== null) {
      tr.endReason = "guardrail";
      logger.info("turn:finalized", { sessionId: opts.sessionId, reason: finalizeReason, totalIter });
      recordOutcome(budgetExhausted ? "budget_exhausted" : "guardrail", finalizeReason);
      if (budgetExhausted) throw new BudgetExhaustedError();
      await fireStopHook();
      if (finalizeReason === "loop" && loopWasThrashing) throw new AgentLoopError();
      return;
    }

    if (toolCalls.length === 0 && !content.trim() && finishReason === "length" && !budgetExhausted) {
      // The model spent its whole output budget thinking and produced neither
      // text nor a tool call. Nudge it to act instead of ending the turn empty.
      // Bounded per user turn so a model that cannot stop deliberating still
      // ends with the existing warning.
      if (lengthContinues < MAX_LENGTH_CONTINUES) {
        lengthContinues++;
        logger.info("turn:length_continue", { sessionId: opts.sessionId, attempt: lengthContinues });
        opts.callbacks.onInfo?.(lengthContinueNotice(lengthContinues));
        appendPendingInput();
        opts.messages.push({ role: "system", content: LENGTH_CONTINUE_NUDGE });
        continue;
      }
      logger.info("turn:reasoning_only", { sessionId: opts.sessionId, finishReason });
      opts.callbacks.onWarning?.(reasoningOnlyLine(finishReason));
    } else if (toolCalls.length === 0 && !content.trim() && reasoning.trim()) {
      // A thinking model (e.g. served by vLLM) that only reasoned: not an empty answer to
      // retry, but one to explain. The reasoning stays visible like any other.
      logger.info("turn:reasoning_only", { sessionId: opts.sessionId, finishReason });
      opts.callbacks.onWarning?.(reasoningOnlyLine(finishReason));
    }

    if (toolCalls.length === 0) {
      if (opts.sessionId && lastUsage) {
        void logTurnDebug({
          sessionId: opts.sessionId,
          turn,
          messages: opts.messages,
          previousMessages,
          toolResults,
          usage: lastUsage,
          shadowStrip: shadowStripMetrics,
          durationMs: Math.round(performance.now() - turnStart),
          intentClassification: opts.intentClassification,
          codeMode,
          selectedSkills: opts.selectedSkills,
          userPromptPreview,
          preTurnMs,
          memoryRecalled: memoryRecalledCount > 0,
          memoryContextPresent: hasRecalledMemory(opts.messages),
          memoryRecall: memoryRecallDebug,
          model: responseMeta?.model ?? opts.model,
          ...(responseMeta?.generationId ? { generationId: responseMeta.generationId } : {}),
          ...(opts.routedFromModel
            ? { modelRouting: { from: opts.routedFromModel, to: opts.model, tier: opts.intentClassification?.tier ?? "medium" } }
            : {}),
          requestIds: [...turnRequestIds],
        });
      }
      if (budgetExhausted) {
        throw new BudgetExhaustedError();
      }
      // Input that arrived while the model was writing its answer must be
      // answered in this turn, not silently carried into the next one.
      if (appendPendingInput() > 0) continue;
      // Completion gate: a background job this session started is still
      // running, or the last test command failed. Either way a plain "done"
      // would hide an outstanding result; ask the model once to wait/resolve
      // it or say so plainly before ending the turn.
      if (!completionGateNudged) {
        const gateNotice = completionGateNotice({
          runningJobs: runningSessionJobs(opts.sessionId, opts.cwd, opts.jobsDbPath),
          lastTest: completionGateState.lastTest,
        });
        if (gateNotice) {
          completionGateNudged = true;
          logger.info("turn:completion_gate_nudge", {
            sessionId: opts.sessionId,
            lastTestFailed: completionGateState.lastTest !== undefined && completionGateState.lastTest.exitCode !== 0,
          });
          opts.messages.push({ role: "system", content: gateNotice });
          continue;
        }
      }
      if (opts.headless && !headlessContractNudged) {
        const contractNotice = headlessContractNotice(headlessContractState);
        if (contractNotice) {
          headlessContractNudged = true;
          logger.info("turn:headless_contract_nudge", { sessionId: opts.sessionId });
          opts.messages.push({ role: "system", content: contractNotice });
          continue;
        }
      }
      // A PR opened this turn is not finished until its CI is verified. This
      // is deterministic (no model call) so a slow CI run cannot be skipped.
      if (prCiNudges < 1) {
        const nudge = prCiNudge(opts.messages, turnUserMessage);
        if (nudge) {
          prCiNudges++;
          logger.info("turn:pr_ci_nudge", { sessionId: opts.sessionId });
          opts.messages.push({ role: "system", content: nudge });
          notifyGuardrail({
            kind: "pr_ci_nudge",
            message: "A PR was opened without verifying CI — asked the agent to check it.",
          });
          continue;
        }
      }
      // Stopped after only planning or announcing next steps? Ask the agent
      // to continue instead of leaving the user to type "go on". Once per turn.
      if (opts.completionCheck && completionNudges < 1) {
        const input = {
          userRequest: lastUserPrompt,
          finalText: typeof assistantMsg.content === "string" ? assistantMsg.content : "",
          toolsUsed: toolsUsedSince(opts.messages, turnUserMessage),
        };
        if (shouldCheckCompletion(input, opts.intentClassification?.tier)) {
          const p = await opts.completionCheck(input, opts.signal).catch(() => null);
          if (opts.signal.aborted) throw new DOMException("aborted", "AbortError");
          if (p !== null) trace.emit("completion_check", { probability: p, nudged: p < INCOMPLETE_THRESHOLD }, turnId);
          if (p !== null && p < INCOMPLETE_THRESHOLD) {
            completionNudges++;
            logger.info("turn:completion_nudge", { sessionId: opts.sessionId, probability: p });
            opts.messages.push({ role: "system", content: CONTINUE_NUDGE });
            notifyGuardrail({
              kind: "completion_nudge",
              message: "The agent stopped before finishing — asked it to continue.",
              probability: p,
            });
            continue;
          }
        }
      }
      // Auto-finalize the checklist: the model ended the turn with every task
      // completed or in progress (none pending), so only the final
      // "all completed" update is missing. Completing it here makes a
      // bookkeeping-only final step — a full extra model round trip (#963) —
      // unnecessary. A turn that pauses mid-plan (pending tasks remain, e.g.
      // the model asked the user a question) keeps its list untouched.
      if (
        opts.autoFinalizeTasks !== false &&
        currentTasks.length > 0 &&
        currentTasks.some((t) => t.status === "in_progress") &&
        currentTasks.every((t) => t.status !== "pending")
      ) {
        wrappedOnTasks(currentTasks.map((t) => (t.status === "in_progress" ? { ...t, status: "completed" as const } : t)));
      }
      logger.info("turn:complete", { sessionId: opts.sessionId, durationMs: Math.round(performance.now() - turnStart) });
      recordOutcome("completed");
      await fireStopHook();
      return;
    }

    let blockedCount = 0;
    // Blocks that show the model thrashing on side effects: a non-read-only
    // call repeated unchanged (loop_guardrail) or retried with arguments that
    // already failed (invalid_args). Blocks where the harness simply has
    // nothing more to give (read_exhausted, web_fetch_budget, unavailable)
    // are not evidence of a loop (#1080).
    let blockedThrashCount = 0;
    const availableToolNames = new Set(opts.tools.map((tool) => tool.name));
    if (codeMode) availableToolNames.add("execute_code");
    const executorTools = opts.executor.list();
    const isReadOnlyTool = (name: string): boolean =>
      executorTools.find((tool) => tool.name === name)?.isReadOnly === true ||
      opts.tools.find((tool) => tool.name === name)?.isReadOnly === true;

    // ── One pipeline for every tool call ──────────────────────────────
    // guard → execute → record, run by a scheduler that splits the batch
    // into contiguous segments: read-only or isolated (`concurrent`) tools
    // run in parallel, everything else one at a time. Results are always
    // recorded in the original call order.

    type Guarded =
      | { kind: "blocked"; result: ToolResult; errorCode: string; redirected?: boolean }
      | { kind: "code" }
      | { kind: "run"; readRepeat?: number; duplicateReadInBatch?: string };

    /** Guardrails, in order: unavailable tool, repeated call, Code Mode redirect, web-fetch budget. */
    const guard = (tc: ToolCall, loopSignature: string): Guarded => {
      if (!availableToolNames.has(tc.function.name)) {
        return {
          kind: "blocked",
          errorCode: "unavailable",
          result: {
            tool_call_id: tc.id,
            name: tc.function.name,
            content: `Tool ${tc.function.name} is not available under this turn's policy. Continue without it or ask the user to enable it.`,
            ok: false,
          },
        };
      }
      const priorArgFailure = failedArgSignatures.get(loopSignature);
      if (priorArgFailure) {
        return {
          kind: "blocked",
          errorCode: "invalid_args",
          result: {
            tool_call_id: tc.id,
            name: tc.function.name,
            content: `This exact call already failed on its arguments: ${priorArgFailure}\nRepeating it unchanged will fail the same way — fix the arguments (or use a different tool) before retrying.`,
            ok: false,
            guardrail: true,
          },
        };
      }
      // Only a run of identical calls is a loop. A repeat separated by a
      // different call is re-verification after progress — "edit, test, edit,
      // test", or CI polling interleaved with git commands — not thrashing.
      let repeatedCalls = 0;
      for (let i = recentToolCalls.length - 1; i >= 0 && recentToolCalls[i] === loopSignature; i--) {
        repeatedCalls++;
      }
      if (tc.function.name === "read") {
        // A repeated full-file read is not a loop: the reducer answered the
        // first one with an outline, so the model is asking for content it
        // never got. Serve the next page instead of blocking, so every repeat
        // makes progress. A read with an explicit offset/limit is a real
        // repeat and falls through to the guardrail below.
        const readArgs = parseArgsObject(tc.function.arguments);
        const hasSlice = typeof readArgs.offset === "number" || typeof readArgs.limit === "number";
        const readPath = typeof readArgs.path === "string" ? readArgs.path : "";
        if (readPath && isBatchReadDuplicate(readPath, readArgs)) {
          return { kind: "run", duplicateReadInBatch: readPath };
        }
        if (!hasSlice && readPath) {
          // The cursor, not the window count, governs whole-file reads, so a
          // re-read after an edit is never mistaken for a repeat.
          const step = advanceReadPage(readPath);
          if (step.kind === "first") {
            // First read of this file: the reducer's outline.
            return { kind: "run" };
          } else if (step.kind === "page") {
            return { kind: "run", readRepeat: step.page };
          } else {
            return {
              kind: "blocked",
              errorCode: "read_exhausted",
              result: {
                tool_call_id: tc.id,
                name: "read",
                content:
                  `You have already been served ${MAX_READ_PAGES} pages of ${readPath} this turn, so repeating the whole-file read returns nothing new. ` +
                  `Read a specific region with offset/limit, or edit the file and read it again.`,
                ok: false,
                guardrail: true,
              },
            };
          }
        }
      }
      const pagingThroughCode = tc.function.name === "execute_code" && codeModeProgress.has(loopSignature);
      if (repeatedCalls >= LOOP_THRESHOLD && !pagingThroughCode) {
        return {
          kind: "blocked",
          errorCode: "loop_guardrail",
          result: {
            tool_call_id: tc.id,
            name: tc.function.name,
            content: `Loop detected: you have called ${tc.function.name} with the same arguments multiple times in a row. Consider a different approach.`,
            ok: false,
            guardrail: true,
          },
        };
      }
      if (codeMode && tc.function.name === "execute_code") return { kind: "code" };
      if (codeMode && CODE_MODE_REDIRECT_TOOLS.has(tc.function.name) && codeModeRedirects < MAX_CODE_MODE_REDIRECTS) {
        codeModeRedirects++;
        noteCodeModeRedirect();
        return {
          kind: "blocked",
          errorCode: "code_mode_redirect",
          redirected: true,
          result: { tool_call_id: tc.id, name: tc.function.name, content: codeModeRedirectMessage(tc.function.name), ok: false },
        };
      }
      // Web-fetch spiral guardrail.
      if (tc.function.name === "web_fetch") {
        const url = (parseArgsObject(tc.function.arguments).url as string | undefined) ?? "";
        try {
          new URL(url);
          const totalSessionFetches = webFetchHistory.length;
          if (webFetchesThisTurn >= MAX_WEB_FETCH_PER_TURN || totalSessionFetches >= SESSION_WEB_FETCH_CAP) {
            const content = webFetchesThisTurn >= MAX_WEB_FETCH_PER_TURN
              ? `Research budget exceeded: you have already made ${MAX_WEB_FETCH_PER_TURN} web requests this turn. Synthesize what you have learned instead of fetching more pages.`
              : `Session research budget exceeded: ${totalSessionFetches} web fetches across this session. Synthesize what you have learned from prior fetches instead of starting another page.`;
            return { kind: "blocked", errorCode: "web_fetch_budget", result: { tool_call_id: tc.id, name: "web_fetch", content, ok: false, guardrail: true } };
          }
          webFetchHistory.push(url);
          webFetchesThisTurn++;
        } catch {
          // Invalid URL, let it fail normally
        }
      }
      return { kind: "run" };
    };

    const truncate = (tc: ToolCall, content: string, artifactId?: string): string => {
      if (content.length <= maxToolContentChars) return content;
      const rawBytes = content.length;
      const reduced = content.slice(0, maxToolContentChars) + `\n\n[truncated: ${rawBytes - maxToolContentChars} chars omitted]`;
      opts.callbacks.onTruncation?.({ tool: tc.function.name, toolCallId: tc.id, rawBytes, reducedBytes: reduced.length, ...(artifactId ? { artifactId } : {}) });
      return reduced;
    };

    /** Run one tool through the executor (permission, PreToolUse/PostToolUse hooks), then truncate. */
    const execute = async (
      tc: ToolCall,
      ask: typeof opts.callbacks.askPermission,
      readRepeat = 0,
    ): Promise<ToolResult> => {
      opts.callbacks.onToolWillExecute?.(tc.id, tc.function.name);
      logger.debug("turn:tool_start", { sessionId: opts.sessionId, tool: tc.function.name, toolCallId: tc.id });
      // M6.1: PreToolUse / PostToolUse fire inside `executor.run` (see
      // src/tools/executor.ts), so every caller gets them. A vetoed
      // PreToolUse returns a synthetic policy_rejection ToolResult.
      const result = await opts.executor.run(
        { id: tc.id, name: tc.function.name, arguments: tc.function.arguments },
        ask,
        {
          trace,
          turnId,
          cwd: opts.cwd,
          signal: opts.signal,
          onTasks: wrappedOnTasks,
          onProgress: opts.callbacks.onInfo,
          onPlanOptions: opts.callbacks.onPlanOptions,
          coauthor: opts.coauthor,
          memoryManager: opts.memoryManager,
          sessionId: opts.sessionId,
          githubToken: opts.githubToken,
          ...(opts.callbacks.askGithubAccess ? { askGithubAccess: opts.callbacks.askGithubAccess } : {}),
          shell: opts.shell,
          intentTier: opts.intentClassification?.tier,
          llmAuth: llmAuthOf(opts),
          model: opts.model,
          allowDirectPush: opts.allowDirectPush,
          preferPullRequests: opts.preferPullRequests,
          lspManager: opts.lspManager,
          postEditDiagnostics: opts.postEditDiagnostics,
          postEditDiagnosticsWarnings: opts.postEditDiagnosticsWarnings,
          runId: opts.runId,
          onRunBudgetExceeded: opts.callbacks.onRunBudgetExceeded,
          runsDbPath: opts.runsDbPath,
          jobsDbPath: opts.jobsDbPath,
        },
        opts.onFileChange,
        readRepeat > 0 ? { readRepeat } : undefined,
      );
      if (!result.ok && result.errorCode === "policy_rejection") {
        logger.warn("hook:vetoed_tool_call", { sessionId: opts.sessionId, tool: tc.function.name, toolCallId: tc.id });
      }
      logger.debug("turn:tool_end", { sessionId: opts.sessionId, tool: tc.function.name, toolCallId: tc.id, ok: result.ok });
      if (!result.ok && result.errorCode) {
        // M2.1: the classified failure mode, for "which tools fail most, and how?".
        logger.warn("tool:error_classified", {
          sessionId: opts.sessionId,
          tool: tc.function.name,
          toolCallId: tc.id,
          code: result.errorCode,
          recoverable: result.recoverable,
        });
      }
      return { ...result, content: truncate(tc, result.content, result.artifactId) };
    };

    /** Code Mode: run the script in the sandbox; its inner tool calls are reported, the script output is the result. */
    const executeCode = async (tc: ToolCall, loopSignature: string): Promise<ToolResult> => {
      const args = parseArgsObject(tc.function.arguments) as { code?: string };
      let servedNewPage = false;
      const readCursor: SandboxReadCursor = {
        next: (readArgs) => {
          if (typeof readArgs.path !== "string" || !readArgs.path) return { page: 0 };
          if (isBatchReadDuplicate(readArgs.path, readArgs)) {
            return { page: 0, note: DUPLICATE_READ_NOTE };
          }
          const hasSlice = typeof readArgs.offset === "number" || typeof readArgs.limit === "number";
          if (hasSlice) return { page: 0 };
          const step = advanceReadPage(readArgs.path);
          if (step.kind === "page") {
            servedNewPage = true;
            return { page: step.page };
          }
          if (step.kind === "first") servedNewPage = true;
          // Past the budget the script gets the reducer's output again and
          // makes no progress, so an identical repeat is a loop once more.
          return { page: 0 };
        },
        invalidate: (path) => {
          readPages.delete(path);
          clearBatchReadsFor(path);
        },
      };
      const code = args.code || "";
      const sandboxStartedAt = performance.now();
      if (trace.enabled) {
        trace.emit(
          "tool_call",
          {
            tool_call_id: tc.id,
            name: "execute_code",
            args_blob: trace.blob(tc.function.arguments) ?? "",
            ...(tc.function.arguments.length <= 2048 ? { args_inline: parseArgsObject(tc.function.arguments) } : {}),
            needs_permission: false,
            code_mode_redirected: false,
          },
          turnId,
        );
      }
      logger.debug("turn:code_mode_start", { sessionId: opts.sessionId, toolCallId: tc.id, codeChars: code.length });
      const sandboxResult = await runInSandbox({
        code,
        tools: sandboxTools,
        executor: opts.executor,
        askPermission: opts.callbacks.askPermission,
        ctx: {
          cwd: opts.cwd,
          signal: opts.signal,
          onTasks: wrappedOnTasks,
          onPlanOptions: opts.callbacks.onPlanOptions,
          coauthor: opts.coauthor,
          memoryManager: opts.memoryManager,
          sessionId: opts.sessionId,
          githubToken: opts.githubToken,
          trace,
          turnId,
          codeModeParentToolCallId: tc.id,
        },
        timeoutMs: 30000,
        memoryLimitMB: 128,
        readCursor,
      });
      if (servedNewPage) codeModeProgress.add(loopSignature);
      else codeModeProgress.delete(loopSignature);
      if (sandboxResult.toolCalls.some((stc) => stc.ok && (stc.name === "edit" || stc.name === "write"))) {
        iterationMadeProgress = true;
        resetExploration();
      }
      // Repeated sandbox crashes turn Code Mode off for the session: switch
      // this turn to direct tools now (the notice came with the result's warnings).
      if (sandboxResult.crashed && codeMode && codeModeCrashDisabledReason(opts.sessionId)) {
        codeMode = false;
        toolDefs = toOpenAIToolDefs(profiledTools);
        logger.warn("code_mode:disabled_after_crashes", { sessionId: opts.sessionId });
      }
      logger.debug("turn:code_mode_end", {
        sessionId: opts.sessionId,
        toolCallId: tc.id,
        durationMs: Math.round(performance.now() - sandboxStartedAt),
        error: sandboxResult.error ?? null,
        calls: sandboxResult.toolCalls.map((c) => ({
          name: c.name,
          ok: c.ok,
          path: typeof (c.args as { path?: unknown })?.path === "string" ? (c.args as { path: string }).path : undefined,
        })),
      });
      // Individual tool results from inside the script.
      for (const stc of sandboxResult.toolCalls) {
        const inner: ToolResult = { tool_call_id: tc.id, name: stc.name, content: stc.result, ok: stc.ok };
        toolResults.push(inner);
        opts.callbacks.onToolResult?.(inner);
      }
      // Sandbox warnings (e.g. isolated-vm fallback) as a separate UI notice.
      for (const w of sandboxResult.warnings ?? []) opts.callbacks.onWarning?.(w);
      const raw = sandboxResult.error ? `Error: ${sandboxResult.error}\n\nOutput:\n${sandboxResult.output}` : sandboxResult.output;
      const scrubbed = scrubToolResultSecrets(raw, runtimeSecretsFromAuth(llmAuthOf(opts)));
      const content = truncate(tc, scrubbed);
      const result: ToolResult = { tool_call_id: tc.id, name: "execute_code", content, ok: !sandboxResult.error };
      if (trace.enabled) {
        const rawBlob = trace.blob(raw) ?? "";
        trace.emit(
          "tool_result",
          {
            tool_call_id: tc.id,
            name: "execute_code",
            ok: result.ok,
            ...(sandboxResult.error ? { error_code: "sandbox_error" } : {}),
            raw_blob: rawBlob,
            raw_bytes: Buffer.byteLength(raw, "utf8"),
            reduced_blob: raw === content ? rawBlob : trace.blob(content) ?? "",
            reduced_bytes: Buffer.byteLength(content, "utf8"),
            duration_ms: Math.round(performance.now() - sandboxStartedAt),
          },
          turnId,
        );
      }
      return result;
    };

    /** Fire-and-forget memory extraction from a tool result (never breaks the turn). */
    const extractMemories = (tc: ToolCall, result: ToolResult): void => {
      if (!opts.memoryManager) return;
      const policy = opts.memoryManager.extractionPolicy;
      if (policy === "off") return;
      const toolArgs = parseArgsObject(tc.function.arguments);
      const filePath = toolArgs.path as string | undefined;
      // The preceding assistant message, for intent context.
      const lastAssistant = [...opts.messages].reverse().find((m) => m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0);
      const assistantMessage = typeof lastAssistant?.content === "string" ? lastAssistant.content : "";
      const llmOpts = opts.memoryManager.getExtractionLlmOpts();
      // Anchor drift detection to when the memory was extracted, not when the await settles.
      const turnAtMemoryCommit = turn;
      const session = sessionToolState(opts.sessionId);
      for (const extractor of EXTRACTORS) {
        if (!extractor.match(tc.function.name, filePath)) continue;
        if (extractor.id === "edit_event") {
          const mode = editExtractionMode(policy);
          if (mode === "skip") continue;
          if (mode === "buffer") {
            // "session" policy (#1073): no per-edit LLM call and no
            // `File modified` row — buffer the edit for the batched
            // synthesis at compaction/session end. Low-signal paths never
            // reach here (the extractor's match already skipped them).
            if (result.ok && filePath) {
              opts.memoryManager!.recordEdit(opts.sessionId ?? "default", {
                file: normalizeFile(filePath, opts.cwd),
                tool: tc.function.name,
                intent: assistantMessage.slice(-300),
                repoPath: opts.cwd,
                at: Date.now(),
              });
            }
            continue;
          }
          // "aggressive": fall through to per-edit LLM synthesis.
        }
        void (async () => {
          try {
            const memory = await extractor.extract(result.content, filePath, {
              toolArgs: { ...toolArgs, _toolName: tc.function.name },
              assistantMessage,
              cwd: opts.cwd,
              // Extraction LLM opts only in aggressive mode: the read-time
              // deterministic extractors never use them, and "deterministic"
              // must make zero extraction calls (#1073).
              llmOpts: policy === "aggressive" ? { ...llmOpts, signal: opts.signal } : undefined,
            });
            if (!memory) return;
            await opts.memoryManager!.remember(
              memory.content,
              memory.category,
              memory.importance,
              opts.cwd,
              opts.sessionId ?? "unknown",
              opts.signal,
              undefined,
              memory.topicKey,
              memory.relatedFiles,
            );
            // Drift detection, sliding window: fire `onKimiMdStale` when
            // >=DRIFT_THRESHOLD high-signal memories land within DRIFT_WINDOW
            // turns. Clustered changes = drift. (RF-2 / OP-8.)
            if (isHighSignalMemory(memory)) {
              session.driftEvents.push(turnAtMemoryCommit);
              session.driftEvents = session.driftEvents.filter((t) => t >= turnAtMemoryCommit - DRIFT_WINDOW + 1);
              if (session.driftEvents.length >= DRIFT_THRESHOLD) {
                // A throwing callback here would be an unhandled rejection.
                try {
                  opts.callbacks.onKimiMdStale?.();
                } catch (cbErr) {
                  logger.debug("memory:onKimiMdStale_threw", { sessionId: opts.sessionId, error: cbErr instanceof Error ? cbErr.message : String(cbErr) });
                }
                session.driftEvents = [];
              }
            }
          } catch (err) {
            // Never break the turn, but count failures and warn once per session.
            session.memoryExtractionErrors++;
            const msg = err instanceof Error ? err.message : String(err);
            logger.debug("memory:extract_error", { sessionId: opts.sessionId, tool: tc.function.name, count: session.memoryExtractionErrors, error: msg });
            if (session.memoryExtractionErrors === 1) {
              try {
                opts.callbacks.onWarning?.(`[memory] auto-extraction failed (${msg}). Subsequent failures will be counted silently; check /memory health.`);
              } catch (cbErr) {
                logger.debug("memory:onWarning_threw", { sessionId: opts.sessionId, error: cbErr instanceof Error ? cbErr.message : String(cbErr) });
              }
            }
          }
        })();
      }
    };

    /** A step that only waits on a background job: a bare sleep (or sleep plus
     *  a ps/proc check) in bash, or a job_status snapshot. */
    const pollStepKind = (tc: ToolCall): "sleep" | "status" | null => {
      if (tc.function.name === "job_status") return "status";
      if (tc.function.name !== "bash") return null;
      const command = parseArgsObject(tc.function.arguments).command;
      return typeof command === "string" && isSleepPollCommand(command) ? "sleep" : null;
    };

    /** Put a call's outcome in history and on the UI; returns true when a durable run asked to yield. */
    const record = (tc: ToolCall, index: number, loopSignature: string, outcome: Guarded, result: ToolResult): boolean => {
      const guardrailBlocked = outcome.kind === "blocked" && !outcome.redirected;
      if (outcome.kind === "blocked") {
        traceBlocked(tc, result, outcome.errorCode, outcome.redirected === true);
        // A Code Mode redirect is a nudge, not a block: the model retries via execute_code.
        if (guardrailBlocked) {
          blockedCount++;
          if (
            (outcome.errorCode === "loop_guardrail" || outcome.errorCode === "invalid_args") &&
            !isReadOnlyTool(tc.function.name)
          ) {
            blockedThrashCount++;
          }
        }
      }
      if (annotateBookkeeping && BOOKKEEPING_TOOLS.has(tc.function.name)) {
        result = { ...result, content: `${result.content}\n\n${BOOKKEEPING_RESULT_NOTE}` };
      }
      if (outcome.kind === "run" && outcome.duplicateReadInBatch) {
        result = { ...result, content: `${result.content}\n\n${DUPLICATE_READ_NOTE}` };
      }
      // Sleep/poll loop: each `sleep N` (or sleep + ps/proc check) and each
      // job_status snapshot is a full model turn. From the third in a row,
      // point the model at job_wait, which blocks in one call.
      if (outcome.kind === "run") {
        if (pollStepKind(tc)) {
          sleepPollStreak++;
          if (sleepPollStreak >= SLEEP_POLL_THRESHOLD) {
            result = { ...result, content: `${result.content}\n\n${sleepPollNudge(sleepPollStreak)}` };
          }
        } else {
          sleepPollStreak = 0;
        }
      }
      toolResults.push(result);
      // Completion gate input: remember whether the latest test run passed.
      if (tc.function.name === "bash") {
        const gateCommand = parseArgsObject(tc.function.arguments).command;
        recordBashResult(completionGateState, typeof gateCommand === "string" ? gateCommand : undefined, result.meta);
      }
      if (opts.headless && result.ok !== false) {
        recordHeadlessToolCall(headlessContractState, tc.function.name, parseArgsObject(tc.function.arguments));
      }
      // One result per call: a late result after an interrupt replaces the
      // "(stopped)" placeholder instead of becoming a second result.
      const placed = recordToolResult(opts.messages, {
        role: "tool",
        tool_call_id: result.tool_call_id,
        content: clampToolResult(sanitizeString(result.content), (text) => spillToolResult(opts.sessionId ?? "unnamed", result.tool_call_id, text)),
        name: result.name,
      });
      if (placed !== "appended") logger.info("history:late_tool_result", { sessionId: opts.sessionId, toolCallId: result.tool_call_id, placed });
      transcript?.appendToolResult({ tool_call_id: result.tool_call_id, content: sanitizeString(result.content), ok: result.ok });
      opts.callbacks.onToolResult?.(result);
      // A Code Mode redirect isn't a repeated call; everything else feeds the loop guard.
      if (!(outcome.kind === "blocked" && outcome.redirected)) {
        recentToolCalls.push(loopSignature);
        if (recentToolCalls.length > LOOP_WINDOW) recentToolCalls.shift();
      }
      if (outcome.kind === "run") {
        extractMemories(tc, result);
        // A successful edit/write invalidates the read cursor for that file:
        // the edit tool's staleness check requires a fresh read before the next
        // edit, and that re-read has to be served rather than blocked as a
        // repeat of the reads that preceded the change.
        if (result.ok && (tc.function.name === "edit" || tc.function.name === "write")) {
          iterationMadeProgress = true;
          resetExploration();
          const touched = parseArgsObject(tc.function.arguments).path;
          if (typeof touched === "string") {
            readPages.delete(touched);
            clearBatchReadsFor(touched);
          }
        }
        if (!result.ok && result.errorCode === "invalid_args") {
          const firstLine = result.content.split("\n").find((line) => line.trim()) ?? result.content;
          failedArgSignatures.set(loopSignature, firstLine);
        }
      }

      // Heuristic auto-advance: several mutating tools without tasks_set
      // nudge the task list forward so the UI stays honest (unless
      // tasks_set comes later in this batch).
      if (!guardrailBlocked && MUTATING_TOOLS.has(tc.function.name)) {
        mutatingToolsSinceLastTasksSet++;
        const hasTasksSetComing = toolCalls.slice(index + 1).some((t) => t.function.name === "tasks_set");
        if (!hasTasksSetComing && mutatingToolsSinceLastTasksSet >= AUTO_ADVANCE_THRESHOLD) {
          const inProgressIdx = currentTasks.findIndex((t) => t.status === "in_progress");
          const nextPendingIdx = currentTasks.findIndex((t) => t.status === "pending");
          if (inProgressIdx !== -1 && nextPendingIdx !== -1) {
            const updated = currentTasks.map((t, idx) => {
              if (idx === inProgressIdx) return { ...t, status: "completed" as const };
              if (idx === nextPendingIdx) return { ...t, status: "in_progress" as const };
              return t;
            });
            currentTasks = updated;
            mutatingToolsSinceLastTasksSet = 0;
            wrappedOnTasks(updated);
          }
        }
      }

      // #950: a model that keeps re-running tests after its last edit is
      // burning turns. Nudge it once to finish or say what is uncertain.
      if (!guardrailBlocked) {
        if (tc.function.name === "write" || tc.function.name === "edit") {
          verificationRunsSinceLastEdit = 0;
          verificationReminder = undefined;
        } else if (tc.function.name === "bash") {
          const command = parseArgsObject(tc.function.arguments).command;
          if (typeof command === "string" && classifyVerification(command)) {
            verificationRunsSinceLastEdit++;
            if (verificationRunsSinceLastEdit >= VERIFICATION_REMINDER_THRESHOLD && !verificationReminder) {
              verificationReminder =
                `<system-reminder>\nYou have run ${verificationRunsSinceLastEdit} verification commands since your last edit with no new changes. ` +
                `Finish, or state what is still uncertain.\n</system-reminder>`;
            }
          }
        }
      }
      return !!result.waitRequest;
    };

    /** A durable run's wait_for: end the turn here (zero tokens while waiting). */
    const yieldRun = async (waitRequest: NonNullable<ToolResult["waitRequest"]>): Promise<void> => {
      if (opts.onIterationEnd) replaceMessagesInPlace(opts.messages, await opts.onIterationEnd(opts.messages, opts.signal));
      logger.info("run:yielded", { runId: waitRequest.runId, timerId: waitRequest.timerId, condition: waitRequest.condition, wakeAt: waitRequest.wakeAt });
      tr.endReason = "needs_input";
      try {
        opts.callbacks.onRunYield?.(waitRequest);
      } catch (error) {
        logger.warn("run:yield_callback_failed", { runId: waitRequest.runId, timerId: waitRequest.timerId, error: error instanceof Error ? error.message : String(error) });
      }
      await fireStopHook();
    };

    // Scheduling class per call: concurrent (read-only, or isolated from
    // the workspace like sandboxed subagents) vs. sequential. Extending
    // parallelism to mutating calls would need an explicit dependency graph.
    const isConcurrent = (tc: ToolCall): boolean => {
      if (!availableToolNames.has(tc.function.name)) return false;
      const tool = executorTools.find((t) => t.name === tc.function.name);
      return tool?.isReadOnly === true || tool?.concurrent === true;
    };
    // A step made of only bookkeeping calls burned a full model request on
    // bookkeeping alone. The first MAX_BOOKKEEPING_NUDGES get the transient
    // reminder after execution; beyond that, annotate the tool result itself
    // (cache-prefix-safe, and tool output carries more weight with the model).
    const bookkeepingOnlyStep = toolCalls.length > 0 && toolCalls.every((tc) => BOOKKEEPING_TOOLS.has(tc.function.name));
    const annotateBookkeeping =
      bookkeepingOnlyStep && opts.bookkeepingReminder !== false && bookkeepingNudges >= MAX_BOOKKEEPING_NUDGES;

    const segments: Array<{ concurrent: boolean; calls: Array<{ tc: ToolCall; index: number }> }> = [];
    for (const [index, tc] of toolCalls.entries()) {
      const concurrent = isConcurrent(tc);
      const last = segments[segments.length - 1];
      if (last && last.concurrent === concurrent) last.calls.push({ tc, index });
      else segments.push({ concurrent, calls: [{ tc, index }] });
    }

    let yielded: NonNullable<ToolResult["waitRequest"]> | undefined;
    for (const segment of segments) {
      if (segment.concurrent && segment.calls.length > 1) {
        const workerCount = segment.calls.filter(({ tc }) => executorTools.find((t) => t.name === tc.function.name)?.concurrent === true).length;
        opts.callbacks.onInfo?.(
          workerCount > 0
            ? `${segment.calls.length} tool calls running in parallel (${workerCount} isolated worker${workerCount === 1 ? "" : "s"})`
            : `${segment.calls.length} read-only tools running in parallel`,
        );
        // Concurrent calls must not raise overlapping permission prompts: the
        // gate serializes them and approves same-tool calls as one batch.
        const ask = createPermissionGate(
          opts.callbacks.askPermission,
          segment.calls.map(({ tc }) => ({ name: tc.function.name, args: parseArgsObject(tc.function.arguments) })),
        );
        if (opts.signal.aborted) throw new DOMException("aborted", "AbortError");
        const guarded = segment.calls.map(({ tc }) => {
          const loopSignature = `${tc.function.name}:${stableStringify(tc.function.arguments)}`;
          return { loopSignature, outcome: guard(tc, loopSignature) };
        });
        const results = await Promise.all(
          segment.calls.map(({ tc }, i) => {
            const g = guarded[i]!;
            return g.outcome.kind === "blocked"
              ? Promise.resolve(g.outcome.result)
              : execute(tc, ask, g.outcome.kind === "run" ? (g.outcome.readRepeat ?? 0) : 0);
          }),
        );
        for (const [i, { tc, index }] of segment.calls.entries()) {
          if (record(tc, index, guarded[i]!.loopSignature, guarded[i]!.outcome, results[i]!) && !yielded) yielded = results[i]!.waitRequest;
        }
      } else {
        for (const { tc, index } of segment.calls) {
          if (opts.signal.aborted) throw new DOMException("aborted", "AbortError");
          const loopSignature = `${tc.function.name}:${stableStringify(tc.function.arguments)}`;
          const outcome = guard(tc, loopSignature);
          const result =
            outcome.kind === "blocked"
              ? outcome.result
              : outcome.kind === "code"
                ? await executeCode(tc, loopSignature)
                : await execute(tc, opts.callbacks.askPermission, outcome.readRepeat ?? 0);
          if (record(tc, index, loopSignature, outcome, result)) {
            yielded = result.waitRequest;
            break;
          }
        }
      }
      if (yielded) break;
    }
    if (yielded) {
      await yieldRun(yielded);
      return;
    }

    if (blockedCount === toolCalls.length && toolCalls.length > 0) {
      loopExhausted = true;
      // A loop with no side-effecting thrash in it (read-only repeats, or
      // blocks where the harness ran out of pages, budget or permission) is
      // not the model thrashing. End the turn with a summary instead of an
      // error the UI paints as a crash.
      loopWasThrashing = blockedThrashCount > 0;
    }

    // (Drift accumulator decay was removed in OP-8 — drift detection is
    // now a sliding window over recent turns, not a decaying counter.)

    // Mid-turn user input (steering) lands at the tool boundary.
    appendPendingInput();

    if (iterationMadeProgress) {
      lastProgressIter = totalIter;
      resetExploration();
    }
    if (isLookupOnlyIteration(toolCalls)) explorationSteps++;
    if (
      explorationBudget > 0 &&
      explorationNudges < MAX_EXPLORATION_NUDGES &&
      explorationSteps >= explorationBudget + explorationNudges * EXPLORATION_NUDGE_INTERVAL
    ) {
      explorationNudges++;
      const filesText = explorationFiles.length > 0 ? explorationFiles.join(", ") : "the files in your brief";
      const message =
        `You have spent ${explorationSteps} read-only lookups without editing. ` +
        `Your brief names ${filesText}. Stop exploring and make the edit/write now (use write/edit), then verify.`;
      opts.messages.push({ role: "system", content: message });
      notifyGuardrail({
        kind: "exploration_nudge",
        message,
        lookups: explorationSteps,
        files: explorationFiles,
      });
    }

    // Batching guardrail: a step whose only tool calls were bookkeeping
    // (tasks_set / memory writes) spent a full model round trip — TTFT on the
    // whole context — on no substantive work. Remind the model to fold
    // bookkeeping into the next substantive call's response. The reminder is
    // transient (request-only) and clears as soon as a real tool runs.
    if (bookkeepingOnlyStep) {
      if (opts.bookkeepingReminder !== false && bookkeepingNudges < MAX_BOOKKEEPING_NUDGES) {
        bookkeepingNudges++;
        const names = [...new Set(toolCalls.map((tc) => tc.function.name))].join(", ");
        bookkeepingReminder =
          `<system-reminder>\nYour last step contained only bookkeeping (${names}) — a full model request spent on no substantive work. ` +
          `Fold bookkeeping updates into the same response as your next substantive tool call instead of giving them their own step.\n</system-reminder>`;
        notifyGuardrail({
          kind: "bookkeeping_nudge",
          message: `Bookkeeping-only step (${names}) — reminded the agent to batch bookkeeping with substantive calls.`,
        });
      }
    } else if (bookkeepingReminder !== undefined && toolCalls.some((tc) => !BOOKKEEPING_TOOLS.has(tc.function.name))) {
      bookkeepingReminder = undefined;
    }

    // Lookup-batching guardrail: consecutive steps that each run exactly one
    // read/grep/glob pay a full model round trip per file. From the second
    // lone lookup in a row, remind the model to batch independent lookups
    // into one parallel response. The reminder is transient (request-only)
    // and clears on any step that isn't another lone lookup.
    const loneLookupStep = toolCalls.length === 1 && LOOKUP_TOOLS.has(toolCalls[0]!.function.name);
    if (loneLookupStep) {
      let lookupKey = toolCalls[0]!.function.name;
      try {
        const args = JSON.parse(toolCalls[0]!.function.arguments || "{}") as Record<string, unknown>;
        lookupKey += `:${String(args.path ?? args.pattern ?? "")}`;
      } catch { /* malformed arguments can't be batched anyway */ }
      if (lookupKey !== lastLookupKey) loneLookupStreak++;
      lastLookupKey = lookupKey;
      if (loneLookupStreak >= 2 && opts.lookupReminder !== false && lookupNudges < MAX_LOOKUP_NUDGES) {
        lookupNudges++;
        const name = toolCalls[0]!.function.name;
        lookupReminder =
          `<system-reminder>\nYour last ${loneLookupStreak} steps each ran a single ${name} — one full model request per lookup. ` +
          `Batch independent read/grep/glob calls into the same response (parallel tool calls) instead of one lookup per step.\n</system-reminder>`;
        notifyGuardrail({
          kind: "lookup_nudge",
          message: `${loneLookupStreak} consecutive lone-lookup steps (${name}) — reminded the agent to batch independent lookups.`,
        });
      }
    } else {
      loneLookupStreak = 0;
      lastLookupKey = undefined;
      lookupReminder = undefined;
    }

    // Allow external compaction / state management between iterations
    if (opts.onIterationEnd) {
      replaceMessagesInPlace(opts.messages, await opts.onIterationEnd(opts.messages, opts.signal));
      if (opts.signal.aborted) throw new DOMException("aborted", "AbortError");
    }

    if (opts.sessionId && lastUsage) {
      void logTurnDebug({
        sessionId: opts.sessionId,
        turn,
        messages: opts.messages,
        previousMessages,
        toolResults,
        usage: lastUsage,
        shadowStrip: shadowStripMetrics,
        durationMs: Math.round(performance.now() - turnStart),
        intentClassification: opts.intentClassification,
        codeMode,
        selectedSkills: opts.selectedSkills,
        userPromptPreview,
        preTurnMs,
        memoryRecalled: memoryRecalledCount > 0,
        memoryContextPresent: hasRecalledMemory(opts.messages),
        memoryRecall: memoryRecallDebug,
        model: responseMeta?.model ?? opts.model,
        ...(responseMeta?.generationId ? { generationId: responseMeta.generationId } : {}),
        ...(opts.routedFromModel
          ? { modelRouting: { from: opts.routedFromModel, to: opts.model, tier: opts.intentClassification?.tier ?? "medium" } }
          : {}),
        requestIds: [...turnRequestIds],
      });
    }

    if (budgetExhausted) {
      throw new BudgetExhaustedError();
    }
    if (loopExhausted) {
      // Never block on a user decision here: unattended runs must keep
      // moving. Give the model one chance to change approach; if it trips
      // the guardrail again, run a final tool-free summary and end the turn.
      loopExhausted = false;
      recentToolCalls.length = 0;
      if (loopRecoveries < MAX_LOOP_RECOVERIES) {
        loopRecoveries++;
        opts.messages.push({
          role: "system",
          content:
            "Every tool call in your last step was blocked because you kept repeating the same calls with identical arguments. " +
            "Do not repeat them. Either take a genuinely different approach (different tools, arguments, or files), " +
            "or, if you already have enough information, stop calling tools and give your final answer.",
        });
        notifyGuardrail({
          kind: "loop_recovery",
          message: "Loop guardrail: repeated tool calls were blocked — asked the agent to change approach.",
        });
        continue;
      }
      finalizeReason = "loop";
      opts.messages.push({
        role: "system",
        content:
          "You are still repeating blocked tool calls after being asked to change approach, so this turn is ending. " +
          "Do not call any more tools. Summarize what you accomplished, what is blocking you, " +
          "and what the user could do next.",
      });
      notifyGuardrail({
        kind: "loop_stopped",
        message: "Loop guardrail: the agent kept repeating blocked tool calls — ending the turn with a summary.",
      });
      continue;
    }
  }
  } catch (err) {
    // Aborts already recorded via the signal listener; AgentLoopError follows a
    // guardrail outcome that was recorded before the throw.
    if (err instanceof BudgetExhaustedError) recordOutcome("budget_exhausted");
    else if (err instanceof DOMException && err.name === "AbortError") recordOutcome("aborted");
    else if (!(err instanceof AgentLoopError)) recordOutcome("error", err instanceof Error ? err.name : typeof err);
    throw err;
  } finally {
    opts.signal.removeEventListener("abort", onAbortOutcome);
    // A turn that left the loop without any recorded outcome shouldn't happen,
    // but a missing label is worse than a vague one.
    recordOutcome("error", "unlabeled_exit");
  }
}

function parseArgsObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Hosts keep a reference to the messages array they passed in; replacing
 *  the array would leave them holding stale history (everything appended
 *  after a mid-turn compaction would be lost on save). Mutate in place. */
function replaceMessagesInPlace(target: ChatMessage[], next: ChatMessage[]): void {
  if (next === target) return;
  target.splice(0, target.length, ...next);
}

/** `spawn_worker` was renamed to `subagent`; models primed by older history
 *  may still emit the old name. The subagent tool accepts the old arguments. */
function normalizeToolName(name: string, tools: ToolSpec[]): string {
  return name === "spawn_worker" && tools.some((t) => t.name === "subagent") ? "subagent" : name;
}

function validateToolArguments(raw: string, name: string, id: string, finishReason: string | null, sessionId?: string): string {
  let issue: string | null = null;
  if (!raw.trim()) {
    issue = "empty arguments";
  } else {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) issue = "arguments must be a JSON object";
    } catch (error) {
      issue = error instanceof Error ? error.message : "invalid JSON";
    }
  }
  if (issue) {
    logger.warn("turn:tool_arguments_invalid", {
      sessionId,
      tool: name,
      toolCallId: id,
      argumentBytes: Buffer.byteLength(raw, "utf8"),
      finishReason,
      issue,
    });
  }
  return raw;
}

/** The credential subset of turn opts, for side-calls made on the turn's behalf. */
const llmAuthOf = pickLlmAuth;

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * True when a bash command only checks on a background job: a bare `sleep N`,
 * a process check (`ps`/`pgrep`/`pidof`/`jobs`, `cat /proc/...`), or a log
 * check (`wc -c|-l <file>`, `ls -l <file>`, `tail -n N <file>`), chained with
 * `;`/`&&` or piped into a text filter. Conservative: multi-line scripts,
 * backgrounding, redirection, substitution, globs and any other command make
 * it false, so a sleep or check that is part of real work is never flagged.
 */
export function isSleepPollCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\n")) return false;
  const unquoted = trimmed.replace(/'[^']*'|"[^"]*"/g, "''");
  // Redirection, substitution, or a single `&` (backgrounding) means a script.
  if (/[<>`]|\$\(/.test(unquoted)) return false;
  if (/(^|[^&])&([^&]|$)/.test(unquoted)) return false;
  const parts = trimmed.split(/\s*(?:&&|\|\||;)\s*/).filter(Boolean);
  if (parts.length === 0 || parts.length > 3) return false;
  let sawPoll = false;
  for (const part of parts) {
    if (/^sleep\s+\d+(?:\.\d+)?[smhd]?$/.test(part)) {
      sawPoll = true;
      continue;
    }
    if (isPollCheckCommand(part)) {
      sawPoll = true;
      continue;
    }
    return false;
  }
  return sawPoll;
}

/** A single path token that looks like a file: no glob, and a `/` or `.`. */
function isFileLikePath(token: string): boolean {
  return !/[*?\[\]]/.test(token) && (token.includes("/") || token.includes("."));
}

/** `ps`/`pgrep`/`pidof`/`jobs`, `cat /proc/...`, or a log-file check, optionally piped into a text filter. */
function isPollCheckCommand(part: string): boolean {
  const segments = part.split("|").map((segment) => segment.trim()).filter(Boolean);
  const first = segments[0];
  if (!first) return false;
  const filters = segments.slice(1);
  // `tail -f` follows a file forever; it is never a poll.
  const isFilter = (segment: string): boolean =>
    /^(?:grep|head|tail|wc|sort|uniq|awk|cut)(?:\s|$)/.test(segment) && !/^tail\s+-\w*f/i.test(segment);
  if (!filters.every(isFilter)) return false;
  if (/^cat\s+\/proc\/\S+(?:\s+\/proc\/\S+)*$/.test(first)) return true;
  if (/^(?:ps|pgrep|pidof|jobs)(?:\s|$)/.test(first)) return true;
  const wc = /^wc\s+(?:-c|-l)\s+(\S+)$/.exec(first);
  if (wc) return isFileLikePath(wc[1]!);
  const ls = /^ls\s+-l\s+(\S+)$/.exec(first);
  if (ls) return isFileLikePath(ls[1]!);
  const tail = /^tail\s+(?:-n\s+\d+|-n\d+|-\d+)\s+(\S+)$/.exec(first);
  if (tail) return isFileLikePath(tail[1]!);
  return false;
}

/** Said when a reply was all reasoning: no text and no tool calls. */
export function reasoningOnlyLine(finishReason: string | null): string {
  return finishReason === "length"
    ? "The model only thought and gave no answer: it ran out of tokens while thinking. Ask again, or ask for less at once."
    : "The model only thought and gave no answer. Ask again.";
}
