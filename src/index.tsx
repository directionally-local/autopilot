import "./util/migrate-on-start.js";
import { Command, Option } from "commander";
import { logger } from "./util/logger.js";
import { loadConfig, type AutopilotConfig } from "./config.js";
import { PROVIDER_PRESETS } from "./providers/presets.js";
import { resolveLspConfig } from "./util/lsp-config.js";
import { checkForUpdate } from "./util/update-check.js";
import type { UpdateCheckResult } from "./util/update-check.js";
import { getAppVersion } from "./util/version.js";
import { headerTitle, versionText } from "./util/dl-identity.js";
import { runPrintMode } from "./print-mode.js";
import { registerEvalCommand } from "./eval/cli.js";
import { registerInsightsCommand } from "./insights/cli.js";
import type { PrintFormat } from "./print-mode.js";
import type { InteractiveResumeRequest } from "./interactive-resume.js";

/** `autopilot resume [id]`: reopen a conversation in the interactive UI. */
let resumeCommand: InteractiveResumeRequest | null = null;

const program = new Command();
program
  .name("autopilot")
  .description("Terminal coding agent. Bring your own provider: OpenRouter, OpenAI, DeepSeek, Kimi, Z.ai, Ollama, any OpenAI-compatible endpoint.")
  .version(versionText())
  .option("-p, --print <prompt>", "one-shot mode: send prompt, stream reply to stdout, exit")
  .option("-m, --model <id>", "model id for the active provider (defaults to its configured model)")
  // KimiFlare Cloud was retired with the move to OpenRouter. Keep the flag
  // parseable so old scripts don't break; it's ignored with a notice.
  .addOption(new Option("--cloud", "(retired) legacy cloud mode").hideHelp())
  .option("--dangerously-allow-all", "print mode: also approve calls that would need a person, overriding config rules and hooks (edits and recoverable commands don't need it; credentials reads and writes need it or a rule naming the exact path; irreversible actions need a rule naming them exactly)")
  .option("--allow-git-write", "print mode: allow git commit/push/merge and opening pull requests (headless runs deny them by default)")
  .addOption(new Option("--worker-profile <profile>", "internal worker permission profile").hideHelp())
  .option("--reasoning", "include reasoning in stdout (print mode only)")
  .option("--thinking", "alias for --reasoning")
  .option("--continue-on-limit", "reset tool-call counter and continue when the 200-call limit is hit (print mode only)")
  .option("--max-total-tool-iterations <n>", "hard ceiling on tool iterations per turn across --continue-on-limit resets (default 1000)", (v) => parseInt(v, 10))
  .option("--max-input-tokens <n>", "cumulative prompt token budget; exits 42 when exhausted (print mode only)", (v) => parseInt(v, 10))
  .option("--emit-events", "emit Camouflage NDJSON events to stdout; requires -p (for initial prompt)")
  .option("--multi-turn", "with --emit-events: keep reading stdin for UserInputSubmitted follow-ups after the initial turn")
  .option("--mode <mode>", "run mode: interactive (default), print, rpc")
  .option("-c, --continue", "continue the most recent session in the current working directory")
  .option("-S, --session <id>", "resume a specific session by id")
  .option("--simple", "simple view: a plain line-by-line prompt instead of the full screen view, for terminals where it fails (also AUTOPILOT_SIMPLE_VIEW=1)")
  .option("--from-claude-code", "continue this folder's most recent Claude Code conversation in a new session (read locally; asks first)")
  .option("-f, --file <path>", "attach file(s) to the prompt; repeatable, supports globs (print mode only)", (v, prev: string[] | undefined) => (prev ?? []).concat(v))
  .option("--format <mode>", "output format for print mode: text (default), json, stream-json")
  .option("--dir <path>", "run in the specified directory instead of the current one (print mode only)")
  .option("--title <title>", "override the auto-generated session title (print mode only)")
  .option("--attach <url>", "attach to a running autopilot serve instance (print mode only)")
  .option("--on <server>", "run the task on a paired server (autopilot remote add) instead of this machine")
  .option("--local", "run on this machine (the default)")
  .option("--repo <owner/name>", "with --on: GitHub repository (default: this checkout's origin)")
  .option("--detach", "with --on: start the task and return without streaming its output")
  .argument("[task...]", "with --on: the task to run on the server");

program
  .command("cost")
  .description("Show cost attribution by task type (requires costAttribution enabled)")
  .option("-w, --week", "last 7 days (default)")
  .option("-m, --month", "last 30 days")
  .option("-d, --day", "today only")
  .option("-s, --session <id>", "single session detail")
  .option("-c, --category <name>", "filter by category")
  .option("--json", "machine-readable output")
  .option("--reclassify", "re-run classification on all sessions")
  .option("--local-only", "skip OpenRouter reconciliation (no network)")
  .option("--verify", "check recorded tokens and cost against OpenRouter's generation records (latest session, or -s <id>)")
  .action(async (cmdOpts) => {
    const cfg = await loadConfig();
    if (cmdOpts.verify) {
      const { activeOpenRouterKey } = await import("./agent/llm-auth.js");
      const orKey = activeOpenRouterKey(cfg);
      if (!orKey) {
        console.error("autopilot cost --verify checks costs against OpenRouter's records, so it needs OpenRouter as the active provider (OPENROUTER_API_KEY or `autopilot auth openrouter`).");
        process.exit(2);
      }
      const { pickSession, verifySession, formatVerifyReport } = await import("./cost-verify.js");
      const session = await pickSession(cmdOpts.session);
      if (!session) {
        console.error(cmdOpts.session ? `Session ${cmdOpts.session} not found.` : "No sessions with OpenRouter generations yet.");
        process.exit(1);
      }
      const result = await verifySession(session, orKey);
      console.log(formatVerifyReport(result));
      const bad = result.rows.some((r) => !r.missing && r.fields.some((f) => !f.ok));
      process.exit(bad ? 1 : 0);
    }
    const enabled = cfg?.costAttribution ?? false;
    if (!enabled) {
      console.error(
        "Cost attribution is disabled. Enable it with:\n" +
          "  KIMI_COST_ATTRIBUTION=1 autopilot cost\n" +
          "Or add costAttribution: true to ~/.config/autopilot/config.json",
      );
      process.exit(1);
    }

    const { runCostCommand } = await import("./cost-attribution/cli.js");
    await runCostCommand({ ...cmdOpts, config: cfg });
  });

/** Runs a remote-server command: Ctrl-C aborts it, and errors print as one line. */
async function runRemoteCommand(fn: (signal: AbortSignal) => Promise<number | void>): Promise<void> {
  const controller = new AbortController();
  const onInterrupt = () => controller.abort();
  process.once("SIGINT", onInterrupt);
  try {
    const code = await fn(controller.signal);
    if (typeof code === "number") process.exitCode = code;
  } catch (error) {
    if (controller.signal.aborted) return;
    const { describeError } = await import("./remote/cli.js");
    console.error(`autopilot: ${describeError(error)}`);
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}

const remoteCommand = program.command("remote").description("Pair this machine with Autopilot servers that run tasks for you");
remoteCommand
  .command("add")
  .description("Pair with a server: approve the code it shows in your browser (no keys copied)")
  .argument("<url>", "server URL, e.g. https://acme.example.com")
  .option("-n, --name <name>", "short name for --on (default: the host's first label)")
  .option("--no-open", "print the approval link instead of opening a browser")
  .action((url: string, cmdOpts: { name?: string; open: boolean }) => runRemoteCommand(async (signal) => {
    const { remoteAdd } = await import("./remote/cli.js");
    await remoteAdd({ url, open: cmdOpts.open, signal, ...(cmdOpts.name ? { name: cmdOpts.name } : {}) });
  }));
remoteCommand
  .command("list")
  .description("List paired servers")
  .action(() => runRemoteCommand(async () => {
    const { remoteList } = await import("./remote/cli.js");
    await remoteList();
  }));
remoteCommand
  .command("remove")
  .description("Forget a paired server")
  .argument("<name>")
  .action((name: string) => runRemoteCommand(async () => {
    const { remoteRemove } = await import("./remote/cli.js");
    return (await remoteRemove(name)) ? 0 : 1;
  }));

const runsCommand = program
  .command("runs")
  .description("List tasks running or finished on your servers")
  .option("--on <server>", "only this server")
  .option("--json", "machine-readable output")
  .action((cmdOpts: { on?: string; json?: boolean }) => runRemoteCommand(async () => {
    const { listRuns } = await import("./remote/cli.js");
    await listRuns({ ...(cmdOpts.on ? { remote: cmdOpts.on } : {}), json: !!cmdOpts.json });
  }));
runsCommand
  .command("watch")
  .description("Show a run's output and follow it until it ends (Ctrl-C detaches)")
  .argument("<run>", "run ID or prefix")
  .option("--on <server>", "server the run is on")
  .action((id: string, cmdOpts: { on?: string }) => runRemoteCommand(async (signal) => {
    const { watchRun } = await import("./remote/cli.js");
    return watchRun({ id, signal, ...(cmdOpts.on ? { remote: cmdOpts.on } : {}) });
  }));
runsCommand
  .command("cancel")
  .description("Stop a running task")
  .argument("<run>", "run ID or prefix")
  .option("--on <server>", "server the run is on")
  .action((id: string, cmdOpts: { on?: string }) => runRemoteCommand(async () => {
    const { cancelRun } = await import("./remote/cli.js");
    await cancelRun({ id, ...(cmdOpts.on ? { remote: cmdOpts.on } : {}) });
  }));

program
  .command("pull")
  .description("Check out a run's branch in this repository")
  .argument("<run>", "run ID or prefix")
  .option("--on <server>", "server the run is on")
  .action((id: string, cmdOpts: { on?: string }) => runRemoteCommand(async () => {
    const { pullRun } = await import("./remote/cli.js");
    await pullRun({ id, cwd: process.cwd(), ...(cmdOpts.on ? { remote: cmdOpts.on } : {}) });
  }));
program
  .command("attach-remote")
  .description(
    "Open the interactive UI on a conversation running on an dl server. " +
      "Reads AUTOPILOT_REMOTE_URL and AUTOPILOT_REMOTE_TOKEN from the environment. Quitting detaches; the conversation keeps running.",
  )
  .option("--conversation <id>", "reconnect to this conversation (replays its history, then follows it live)")
  .option("--workspace <id>", "start a new conversation in this server workspace")
  .option("--kind <kind>", "with --workspace: \"code\" (clones --repo; default) or \"chat\" (a sandbox without a repository)")
  .option("--repo <owner/name>", "with --workspace: the GitHub repository to clone (code conversations)")
  .option("--model <id>", "with --workspace: the model to start with")
  .option("--base-commit <sha>", "with --workspace: start from this commit (full SHA)")
  .option("--patch-file <path>", "with --base-commit: a git diff --binary of uncommitted changes to apply first")
  .option("--state-file <path>", "write {conversationId, branch, repository} here (0600) once the conversation exists")
  .option("--title <text>", "title shown in the UI header")
  .action(async (_cmdOpts: unknown, command: Command) => {
    const { attachRemote } = await import("./remote/attach-cli.js");
    const { gracefulExit, installExitHandlers } = await import("./util/exit.js");
    // Closing the terminal (SIGHUP) or a parent's SIGTERM only detaches: give
    // the terminal back and exit 0; the conversation keeps running on the server.
    installExitHandlers({ exitCode: () => 0 });
    // The root command also declares --model, --repo and --title; Commander
    // may attach those flags there, so read them from the merged globals.
    const all = command.optsWithGlobals() as Record<string, unknown>;
    const flags: import("./remote/attach-cli.js").AttachRemoteFlags = {};
    for (const key of ["conversation", "workspace", "kind", "repo", "model", "baseCommit", "patchFile", "stateFile", "title"] as const) {
      if (typeof all[key] === "string") flags[key] = all[key];
    }
    const code = await attachRemote(flags, {
      mount: async ({ header, commands, run }) => {
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          throw new Error("attach-remote needs a terminal (TTY) for the interactive UI");
        }
        const { runCamouflageView } = await import("./camouflage-view.js");
        const { CamouflageUnavailable, runWithCrashRestarts, crashGiveUpMessage } = await import("./camouflage-launch.js");
        try {
          // A renderer crash reopens the UI and replays the conversation again.
          const outcome = await runWithCrashRestarts(async () => {
            await runCamouflageView({ version: getAppVersion(), header, commands, run });
          });
          if (outcome.gaveUp) process.stderr.write(crashGiveUpMessage({ crashes: outcome.crashes, sessionId: null, crashFile: outcome.crashFile, reason: outcome.reason }));
        } catch (err) {
          if (err instanceof CamouflageUnavailable) {
            process.stderr.write(err.message);
            await gracefulExit(1);
          }
          throw err;
        }
      },
    }).catch((error: unknown) => {
      process.stderr.write(`autopilot attach-remote: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    });
    await gracefulExit(code);
  });
registerEvalCommand(program);
registerInsightsCommand(program);

function registerServerCommands(dlCommand: Command): void {
dlCommand
  .command("setup")
  .description("Configure the dl server for one or more local Git workspaces")
  .requiredOption("-w, --workspace <path>", "Local Git repository root (repeatable)", (value, previous: string[] = []) => [...previous, value])
  .option("--provider <id>", "LLM provider cells use (a provider preset id, e.g. deepseek, ollama); default OpenRouter")
  .option("--base-url <url>", "with --provider: its API base URL instead of the preset's")
  .option("--json", "Print the selected workspace IDs as JSON")
  .action(async (options: { workspace: string[]; provider?: string; baseUrl?: string; json?: boolean }) => {
    const { setupLocalDlConfig } = await import("./server/dl-setup.js");
    try {
      const setup = await setupLocalDlConfig({
        workspacePaths: options.workspace,
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      });
      const result = {
        configPath: setup.path,
        provider: setup.config.provider.id,
        workspaces: setup.selectedWorkspaces.map(({ id, displayName, rootPath }) => ({ id, displayName, rootPath })),
      };
      if (options.json) {
        console.log(JSON.stringify(result));
      } else {
        console.log(`dl server config: ${setup.path}`);
        console.log(`Provider: ${setup.config.provider.name}`);
        for (const workspace of result.workspaces) console.log(`Workspace: ${workspace.id} · ${workspace.displayName}`);
      }
    } catch (error) {
      console.error(`autopilot server setup: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 2;
    }
  });

const dlTokenCommand = dlCommand.command("token").description("Manage scoped dl server API credentials");
dlTokenCommand
  .command("create")
  .description("Create a 30-day credential scoped to selected workspace IDs")
  .requiredOption("-n, --name <name>", "Credential label")
  .requiredOption("-w, --workspace <id>", "Allowed workspace ID (repeatable)", (value, previous: string[] = []) => [...previous, value])
  .option("--expires-in-days <days>", "Expiry in days (1-365)", (value) => Number.parseInt(value, 10), 30)
  .option("--json", "Print the newly created credential as JSON (includes the one-time token)")
  .action(async (options: { name: string; workspace: string[]; expiresInDays: number; json?: boolean }) => {
    const { loadDlServerConfig } = await import("./server/dl-workspaces.js");
    const { DlStore } = await import("./server/dl-store.js");
    try {
      const config = await loadDlServerConfig();
      const workspaceIds = [...new Set(options.workspace)];
      if (!Number.isInteger(options.expiresInDays) || options.expiresInDays < 1 || options.expiresInDays > 365) {
        throw new Error("--expires-in-days must be an integer from 1 through 365");
      }
      if (workspaceIds.some((id) => !config.workspaces.some((workspace) => workspace.id === id))) {
        throw new Error("credential includes an unknown workspace ID");
      }
      const store = new DlStore();
      try {
        const created = store.createCredential({
          name: options.name,
          workspaceIds,
          scopes: ["workspaces:read", "models:read", "conversations:read", "conversations:write", "approvals:resolve"],
          expiresAt: Date.now() + options.expiresInDays * 24 * 60 * 60 * 1000,
        });
        if (options.json) {
          console.log(JSON.stringify({
            credentialId: created.id,
            workspaceIds: created.workspaceIds,
            scopes: created.scopes,
            createdAt: created.createdAt,
            expiresAt: created.expiresAt,
            token: created.token,
          }));
        } else {
          console.log(`Credential ID: ${created.id}`);
          console.log(`Workspace scope: ${created.workspaceIds.join(", ")}`);
          console.log(`Expires: ${new Date(created.expiresAt).toISOString()}`);
          console.log("Copy this token into the Aster app's Keychain now; it will not be shown again:");
          console.log(created.token);
        }
      } finally {
        store.close();
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    }
  });
dlTokenCommand
  .command("list")
  .description("List credentials: paired devices and owner browsers (never the tokens)")
  .option("--json", "Print as JSON")
  .action(async (options: { json?: boolean }) => {
    const { DlStore } = await import("./server/dl-store.js");
    const store = new DlStore();
    try {
      const credentials = store.listCredentials();
      if (options.json) {
        console.log(JSON.stringify(credentials.map((credential) => ({
          ...credential,
          createdAt: new Date(credential.createdAt).toISOString(),
          expiresAt: new Date(credential.expiresAt).toISOString(),
          lastUsedAt: credential.lastUsedAt === null ? null : new Date(credential.lastUsedAt).toISOString(),
        }))));
        return;
      }
      if (credentials.length === 0) console.log("No credentials.");
      for (const credential of credentials) {
        const used = credential.lastUsedAt === null ? "never used" : `last used ${new Date(credential.lastUsedAt).toISOString().slice(0, 16)}`;
        console.log(`${credential.id}  ${credential.status.padEnd(7)}  ${credential.name}  (${used})`);
      }
    } finally {
      store.close();
    }
  });
dlTokenCommand
  .command("revoke")
  .description("Revoke a dl server credential immediately")
  .argument("<credential-id>")
  .action(async (credentialId: string) => {
    const { DlStore } = await import("./server/dl-store.js");
    const store = new DlStore();
    try {
      if (!store.revokeCredential(credentialId)) {
        console.error("dl server credential not found");
        process.exitCode = 1;
        return;
      }
      console.log(`Revoked credential ${credentialId}`);
    } finally {
      store.close();
    }
  });

dlCommand
  .command("runs")
  .description("List code runs from every credential, newest first")
  .option("--limit <n>", "How many (1-500)", (value) => Number.parseInt(value, 10), 50)
  .option("--json", "Print as JSON")
  .action(async (options: { limit: number; json?: boolean }) => {
    const { DlStore } = await import("./server/dl-store.js");
    const store = new DlStore();
    try {
      const limit = Number.isInteger(options.limit) ? Math.min(Math.max(options.limit, 1), 500) : 50;
      const runs = store.listAllConversations(limit).map((run) => ({
        conversationId: run.id,
        status: run.status,
        active: run.activeRunId !== null,
        repository: run.repository,
        branch: run.branch,
        pullRequestURL: run.pullRequestURL,
        startedBy: run.credentialName,
        createdAt: new Date(run.createdAt).toISOString(),
        updatedAt: new Date(run.updatedAt).toISOString(),
      }));
      if (options.json) {
        console.log(JSON.stringify(runs));
        return;
      }
      if (runs.length === 0) console.log("No runs yet.");
      for (const run of runs) {
        console.log([run.conversationId.slice(0, 8), run.status.padEnd(12), run.repository ?? "", run.pullRequestURL ?? run.branch ?? "", run.startedBy ?? ""].join("  "));
      }
    } finally {
      store.close();
    }
  });

const dlPairCommand = dlCommand.command("pair").description("Approve devices pairing with this server (run on the server)");
dlPairCommand
  .command("list")
  .description("List pairing codes waiting for approval")
  .action(async () => {
    const { DlStore } = await import("./server/dl-store.js");
    const store = new DlStore();
    try {
      const pending = store.listPendingDeviceAuthorizations();
      if (pending.length === 0) console.log("No pairings waiting.");
      for (const entry of pending) {
        const renews = entry.renewsCredentialName !== null ? `  (renews the expired credential "${entry.renewsCredentialName}")` : "";
        console.log(`${entry.userCode}  ${entry.clientName}  expires ${new Date(entry.expiresAt).toISOString()}${renews}`);
      }
    } finally {
      store.close();
    }
  });
for (const decision of ["approve", "deny"] as const) {
  dlPairCommand
    .command(decision)
    .description(decision === "approve" ? "Approve the code a device shows; it receives a 90-day credential for every workspace" : "Deny the code a device shows")
    .argument("<code>")
    .action(async (code: string) => {
      const { DlStore } = await import("./server/dl-store.js");
      const { CLIENT_CREDENTIAL_TTL_MS, configuredWorkspaceIds } = await import("./server/dl-pairing.js");
      const workspaceIds = await configuredWorkspaceIds();
      if (!workspaceIds) {
        console.error("dl server workspaces are not configured on this server (see autopilot server setup).");
        process.exitCode = 2;
        return;
      }
      const store = new DlStore();
      try {
        const outcome = store.resolveDeviceAuthorization(code, decision, { workspaceIds, credentialTtlMs: CLIENT_CREDENTIAL_TTL_MS });
        const messages = {
          approved: "Approved. The device finishes signing in on its own.",
          denied: "Denied.",
          not_found: "No pairing with that code.",
          expired: "That code expired; start pairing again on the device.",
          already_resolved: "That code was already approved or denied.",
        } as const;
        if (outcome === "approved" || outcome === "denied") console.log(messages[outcome]);
        else {
          console.error(messages[outcome]);
          process.exitCode = 1;
        }
      } finally {
        store.close();
      }
    });
}

dlCommand
  .command("owner")
  .description("Owner access for approving devices in a browser")
  .command("link")
  .description("Print a one-time link (valid 24 hours) that makes the browser opening it this server's owner")
  .option("--url <base>", "Public base URL of this server (default: AUTOPILOT_PUBLIC_URL)")
  .action(async (options: { url?: string }) => {
    const base = (options.url ?? process.env.AUTOPILOT_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\/[^\s/]+$/.test(base)) {
      console.error("Pass --url https://your-server (or set AUTOPILOT_PUBLIC_URL).");
      process.exitCode = 2;
      return;
    }
    const { DlStore } = await import("./server/dl-store.js");
    const { OWNER_CLAIM_TTL_MS } = await import("./server/dl-pairing.js");
    const store = new DlStore();
    try {
      const claim = store.createOwnerClaim(OWNER_CLAIM_TTL_MS);
      console.log(`${base}/api/v1/auth/claim?token=${claim.token}`);
    } finally {
      store.close();
    }
  });
}

const serverCommand = program.command("server").description("Manage the dl server API");
registerServerCommands(serverCommand);

// Pre-rename name, kept as a hidden alias so existing scripts and dl's installer keep working.
const legacyDlCommand = program.command("aster", { hidden: true }).description("Deprecated alias for `autopilot server`");
legacyDlCommand.hook("preAction", () => {
  process.stderr.write("autopilot: `autopilot aster` is deprecated; use `autopilot server`.\n");
});
registerServerCommands(legacyDlCommand);

const logsCmd = program
  .command("logs")
  .description("Inspect autopilot's structured logs (jsonl, one file per day, 7-day retention)");

logsCmd
  .command("path")
  .description("Print today's log file path. Useful for tailing: tail -f $(autopilot logs path) | jq")
  .action(async () => {
    const { logPathFor } = await import("./util/log-sink.js");
    console.log(logPathFor());
  });

logsCmd
  .command("dir")
  .description("Print the log directory")
  .action(async () => {
    const { logDir } = await import("./util/log-sink.js");
    console.log(logDir());
  });

logsCmd
  .command("prune")
  .description("Delete log files older than 7 days")
  .action(async () => {
    const { pruneOldLogs } = await import("./util/log-sink.js");
    const removed = pruneOldLogs();
    console.log(`pruned ${removed} log files`);
  });

const historyCmd = program
  .command("history")
  .description("Show where your local sessions and traces live and how much space they take")
  .action(async () => {
    const { formatHistoryUsage, localHistoryUsage } = await import("./local-history.js");
    const cfg = await loadConfig().catch(() => null);
    console.log(formatHistoryUsage(await localHistoryUsage(cfg?.trace?.root)));
  });

historyCmd
  .command("prune")
  .description("Delete saved sessions and traces not touched in the given number of days")
  .requiredOption("--older-than <days>", "age cutoff in days (0 deletes everything)")
  .action(async (opts: { olderThan: string }) => {
    const days = Number(opts.olderThan);
    if (!Number.isFinite(days) || days < 0) {
      console.error("--older-than must be a number of days, 0 or more");
      process.exitCode = 1;
      return;
    }
    const { pruneSessions } = await import("./sessions.js");
    const { pruneTraces } = await import("./trace/retention.js");
    const { formatHistoryUsage, localHistoryUsage } = await import("./local-history.js");
    const cfg = await loadConfig().catch(() => null);
    const sessions = await pruneSessions(days);
    const traces = await pruneTraces({ root: cfg?.trace?.root, olderThanDays: days });
    console.log(`deleted ${sessions} session files and ${traces.removed.length} traces older than ${days} days`);
    console.log(formatHistoryUsage(await localHistoryUsage(cfg?.trace?.root)));
  });

program
  .command("trust")
  .description("Review and trust this project's hooks and LSP servers (they do not run until trusted)")
  .argument("[dir]", "project directory (default: the current directory)")
  .option("-y, --yes", "trust without asking (after reviewing the listed commands yourself)")
  .action(async (dir: string | undefined, opts: { yes?: boolean }) => {
    const { resolve } = await import("node:path");
    const { formatPendingReview, pendingProjectConfig, trustPendingProjectConfig } = await import("./util/project-config-review.js");
    const cwd = resolve(dir ?? process.cwd());
    const pending = pendingProjectConfig(cwd);
    if (pending.length === 0) {
      console.log("Nothing to trust: this project has no untrusted hooks or LSP servers.");
      return;
    }
    console.log("These project files run commands on this machine and are not trusted:");
    console.log(formatPendingReview(pending));
    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        console.error("Not a terminal: re-run with --yes to trust the files above.");
        process.exitCode = 1;
        return;
      }
      const { createInterface } = await import("node:readline/promises");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question("Trust exactly this content? [y/N] ")).trim().toLowerCase();
      rl.close();
      if (answer !== "y" && answer !== "yes") {
        console.log("Not trusted.");
        return;
      }
    }
    const trusted = trustPendingProjectConfig(cwd);
    console.log(`Trusted ${trusted.map((p) => p.path).join(", ")}. Any later change to these files needs review again.`);
  });

program
  .command("resume")
  .description("Reopen a saved conversation: by id, or pick one from this directory")
  .argument("[id]", "session id (printed when you exit autopilot)")
  .action(async (id: string | undefined) => {
    resumeCommand = id ? { sessionId: id } : {};
    await main();
    const { runShutdownTasks } = await import("./util/exit.js");
    await runShutdownTasks();
  });

program
  .command("connect")
  .description(
    "Connect a model provider and pick a model with the same screens as the first run: a searchable provider list, " +
      "key entry checked with the provider, then its live model list. The choice is saved to Autopilot's config, so a plain `autopilot` uses it. " +
      "For installers: --state-file writes the provider, base URL, key, model and auth header as JSON (mode 0600) and hides providers a plain key gateway cannot proxy; " +
      "--model-only keeps the active provider and only changes the model. Exits 0 when saved, 1 when cancelled, 2 on a usage error.",
  )
  .option("--state-file <path>", "write the connection as JSON here, readable by you only (parent directories are created)")
  .option("--model-only", "keep the active provider; only pick and save a model")
  .action(async (cmdOpts: { stateFile?: string; modelOnly?: boolean }) => {
    const { runConnectCommand } = await import("./connect-command.js");
    const { CONNECT_EXIT } = await import("./providers/connect-state.js");
    const { gracefulExit, installExitHandlers } = await import("./util/exit.js");
    installExitHandlers({ exitCode: () => CONNECT_EXIT.cancelled });
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write("autopilot connect: needs a terminal (TTY) for the provider and model screens.\n");
      await gracefulExit(CONNECT_EXIT.usage);
    }
    const { runCamouflageView } = await import("./camouflage-view.js");
    const { CamouflageCrashed, CamouflageUnavailable } = await import("./camouflage-launch.js");
    const code = await runConnectCommand(cmdOpts, {
      mount: (run) =>
        runCamouflageView({
          version: getAppVersion(),
          header: { title: headerTitle(), detail: ["Connect a model provider", "Billed to your own account with that provider · Esc to cancel"] },
          commands: [],
          run,
        }).then(() => undefined),
    }).catch(async (err: unknown) => {
      if (err instanceof CamouflageUnavailable) {
        process.stderr.write(err.message);
        return CONNECT_EXIT.usage;
      }
      if (err instanceof CamouflageCrashed) {
        process.stderr.write(`autopilot connect: the renderer stopped (${err.message}); nothing was saved. Run it again.\n`);
        return CONNECT_EXIT.cancelled;
      }
      process.stderr.write(`autopilot connect: ${err instanceof Error ? err.message : String(err)}\n`);
      return CONNECT_EXIT.cancelled;
    });
    await gracefulExit(code);
  });

/** The free tier's commands' real I/O: the active provider, the terminal, the browser, the service. */
async function dlCommandDeps(): Promise<import("./dl-commands.js").DlCommandDeps> {
  const dl = await import("./providers/directionally-local.js");
  const { llmAuthFromConfig, providerPresetOf } = await import("./agent/llm-auth.js");
  const { openBrowser } = await import("./ui/app-helpers.js");
  const { copyWithOsc52 } = await import("./util/osc52.js");
  const cfg = await loadConfig().catch(() => null);
  const provider = providerPresetOf(llmAuthFromConfig(cfg));
  const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
  return {
    providerId: provider.id,
    providerName: provider.name,
    print: (line) => console.log(line),
    fetchMe: () => dl.fetchDlMe(),
    copy: (text) => copyWithOsc52(text),
    checkout: (product, quantity) => dl.dlCheckout(product, quantity !== undefined ? { quantity } : {}),
    portal: () => dl.dlBillingPortal(),
    openBrowser: (url) => openBrowser(url),
    ask: tty
      ? async (question) => {
          const { createInterface } = await import("node:readline/promises");
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await rl.question(question);
          } finally {
            rl.close();
          }
        }
      : null,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

program
  .command("invite")
  .description("Directionally Local free tier: show your invite link (copied to the clipboard where the terminal allows), who joined, and your bonus. Each friend who starts using dl gives you both +10M tokens a week.")
  .action(async () => {
    const { runInviteCommand } = await import("./dl-commands.js");
    process.exitCode = await runInviteCommand(await dlCommandDeps());
  });

program
  .command("upgrade")
  .description("Directionally Local: buy a one-time top-up (opens the payment page, then waits up to 10 minutes for it to show); on Pro, open the page to manage or cancel your plan")
  .argument("[product]", "topup (asked when omitted)")
  .action(async (product: string | undefined) => {
    const { runUpgradeCommand } = await import("./dl-commands.js");
    process.exitCode = await runUpgradeCommand(product, await dlCommandDeps());
  });

const authCommand = program
  .command("auth")
  .description("Connect an LLM provider (or GitHub); `autopilot auth status` lists providers")
  .addCommand(
    new Command("openrouter")
      .description(
        "Connect your OpenRouter account: sign in through the browser (default), paste a key, or pass one. For headless setups, OPENROUTER_API_KEY works too.",
      )
      .argument("[key]", "an existing key (sk-or-…) to save instead of signing in")
      .option("--paste", "paste an existing key (prompted without echo) instead of signing in")
      .option("--code", "sign in on another device and paste the code OpenRouter shows (default over SSH)")
      .action(async (keyArg: string | undefined, cmdOpts: { paste?: boolean; code?: boolean }) => {
        const { checkOpenRouterKey, looksLikeOpenRouterKey, OPENROUTER_KEYS_URL } = await import("./models/openrouter.js");
        const { patchPersistedConfig } = await import("./config.js");
        let key = keyArg?.trim();
        if (!key && cmdOpts.paste) {
          console.log(`Create a key at ${OPENROUTER_KEYS_URL}, then paste it here.`);
          key = (await promptHidden("OpenRouter API key: ")).trim();
        }
        if (!key) {
          try {
            key = await signInFromCli(!!cmdOpts.code);
          } catch (e) {
            console.error(e instanceof Error ? e.message : String(e));
            process.exit(1);
          }
        }
        if (!looksLikeOpenRouterKey(key)) {
          console.error("That doesn't look like an OpenRouter key — they start with sk-or-.");
          process.exit(1);
        }
        const res = await checkOpenRouterKey(key);
        if (!res.ok) {
          console.error(res.reason === "invalid" ? "OpenRouter rejected this key." : `Couldn't verify the key: ${res.message}`);
          process.exit(1);
        }
        const savedTo = await patchPersistedConfig({ openrouterApiKey: key });
        const { switchProvider } = await import("./providers/keys.js");
        await switchProvider(await loadConfig().catch(() => null), "openrouter");
        const credit = typeof res.info.limitRemaining === "number" ? ` · $${res.info.limitRemaining.toFixed(2)} credit left` : "";
        console.log(`✓ Connected${res.info.label ? ` (${res.info.label})` : ""}${credit}`);
        console.log(`Saved to ${savedTo}. Run \`autopilot\` to start.`);
      }),
  )
  .addCommand(
    new Command("requesty")
      .description(
        "Save a Requesty API key and make Requesty the active provider. For headless setups, REQUESTY_API_KEY works too.",
      )
      .argument("[key]", "an existing Requesty key to save instead of pasting one")
      .action(async (keyArg: string | undefined) => {
        const { checkRequestyKey, REQUESTY_KEYS_URL } = await import("./models/requesty.js");
        const { patchPersistedConfig } = await import("./config.js");
        let key = keyArg?.trim();
        if (!key) {
          console.log(`Create a key at ${REQUESTY_KEYS_URL}, then paste it here.`);
          key = (await promptHidden("Requesty API key: ")).trim();
        }
        if (!key) {
          console.error("No key entered.");
          process.exit(1);
        }
        const res = await checkRequestyKey(key);
        if (!res.ok) {
          console.error(res.reason === "invalid" ? "Requesty rejected this key." : `Couldn't verify the key: ${res.message}`);
          process.exit(1);
        }
        const savedTo = await patchPersistedConfig({ requestyApiKey: key });
        const { switchProvider } = await import("./providers/keys.js");
        await switchProvider(await loadConfig().catch(() => null), "requesty");
        console.log("✓ Connected to Requesty");
        console.log(`Saved to ${savedTo}. Run \`autopilot\` to start.`);
      }),
  )
  .addCommand(
    new Command("use")
      .description("Make a provider the active one: directionally-local, openrouter, requesty, anthropic, openai, chatgpt, gemini, vertex, bedrock, minimax, copilot, xai, mistral, groq, cerebras, together, fireworks, deepinfra, vercel, cloudflare, azure, deepseek, moonshot, kimi-code, zai, zai-coding, ollama, lmstudio, vllm, custom")
      .argument("<provider>", "provider id")
      .action(async (id: string) => {
        const { isProviderId, getPreset } = await import("./providers/presets.js");
        const { switchProvider } = await import("./providers/keys.js");
        const { isProviderUsable, resolveActiveProvider } = await import("./providers/resolve.js");
        if (!isProviderId(id)) {
          console.error(`Unknown provider "${id}". Run \`autopilot auth status\` to list them.`);
          process.exit(2);
        }
        const cfg = await loadConfig();
        if (cfg && resolveActiveProvider(cfg).id === "directionally-local" && id !== "directionally-local" && getPreset(id).keyRequired) {
          const { dlNotFreeLine } = await import("./providers/directionally-local.js");
          console.log(dlNotFreeLine(getPreset(id).name));
        }
        await switchProvider(cfg, id);
        const next = resolveActiveProvider({ ...(cfg ?? {}), provider: id });
        console.log(`✓ ${getPreset(id).name} is now the active provider.`);
        if (!isProviderUsable(next)) console.log(`It has no key yet: run \`autopilot auth ${id}\`.`);
      }),
  )
  .addCommand(
    new Command("status")
      .description("List providers, which one is active, and where each key comes from")
      .action(async () => {
        const { providerStatus } = await import("./providers/keys.js");
        const cfg = await loadConfig();
        for (const r of providerStatus(cfg)) {
          const key = r.key === null ? "no key" : r.key === "not needed" ? "no key needed" : `key in ${r.key}`;
          console.log(`${r.active ? "›" : " "} ${r.id.padEnd(11)} ${r.name}${r.active ? " (active)" : ""} · ${key}`);
        }
      }),
  );

for (const id of ["anthropic", "openai", "gemini", "minimax", "xai", "mistral", "groq", "cerebras", "together", "fireworks", "deepinfra", "vercel", "cloudflare", "azure", "deepseek", "moonshot", "kimi-code", "zai", "zai-coding", "ollama", "lmstudio", "vllm"] as const) {
  authCommand.addCommand(
    new Command(id)
      .description(
        PROVIDER_PRESETS[id].keyRequired
          ? `Connect ${PROVIDER_PRESETS[id].name} with an API key (validated, saved to config.json) and make it the active provider`
          : `Use a local ${PROVIDER_PRESETS[id].name} (checks it is reachable) as the active provider`,
      )
      .argument("[key]", "the key to save instead of pasting one")
      .option("--base-url <url>", "use a different endpoint (e.g. Ollama on another host)")
      .option("--account-id <id>", "Cloudflare account id (Workers AI)")
      .option("--resource <name>", "Azure OpenAI resource name (https://<name>.openai.azure.com)")
      .action(async (keyArg: string | undefined, cmdOpts: { baseUrl?: string; accountId?: string; resource?: string }) => {
        if (id === "azure" && cmdOpts.resource && !cmdOpts.baseUrl) cmdOpts.baseUrl = `https://${cmdOpts.resource}.openai.azure.com/openai/v1`;
        if (id === "azure" && !cmdOpts.baseUrl && !process.env.AZURE_RESOURCE_NAME) {
          console.error("Azure OpenAI needs your resource: pass --resource <name> (or --base-url), or set AZURE_RESOURCE_NAME.");
          process.exit(1);
        }
        const { getPreset } = await import("./providers/presets.js");
        const { checkProviderKey, saveProviderKey, switchProvider } = await import("./providers/keys.js");
        const preset = getPreset(id);
        let key = keyArg?.trim();
        if (!key && preset.keyRequired) {
          if (preset.keysUrl) console.log(`Create a key at ${preset.keysUrl}, then paste it here.`);
          key = (await promptHidden(`${preset.name} API key: `)).trim();
        }
        if (!key && preset.keyRequired) {
          console.error("No key entered.");
          process.exit(1);
        }
        if (id === "cloudflare") {
          const accountId = cmdOpts.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID ?? (await loadConfig().catch(() => null))?.accountId;
          if (!accountId) {
            console.error("Workers AI needs your Cloudflare account id: pass --account-id <id> or set CLOUDFLARE_ACCOUNT_ID.");
            process.exit(1);
          }
          const { patchPersistedConfig } = await import("./config.js");
          await patchPersistedConfig({ accountId });
        }
        const { PrivateHttpWarningTracker } = await import("./providers/resolve.js");
        const res = await checkProviderKey(id, key, cmdOpts.baseUrl, undefined, new PrivateHttpWarningTracker((m) => console.error(m)));
        if (!res.ok) {
          console.error(res.message);
          process.exit(1);
        }
        const savedTo = await saveProviderKey(id, key, cmdOpts.baseUrl);
        await switchProvider(await loadConfig().catch(() => null), id);
        console.log(`✓ Connected to ${preset.name}${res.detail ? ` ${res.detail}` : ""} — now the active provider.`);
        console.log(`Saved to ${savedTo}. Run \`autopilot\` to start.`);
      }),
  );
}

authCommand.addCommand(
  new Command("bedrock")
    .description("Use Amazon Bedrock with your AWS credentials or a Bedrock API key, and make it the active provider")
    .option("--region <region>", "AWS region (default: AWS_REGION / AWS_DEFAULT_REGION / us-east-1)")
    .action(async (cmdOpts: { region?: string }) => {
      const { bedrockAuth } = await import("./providers/bedrock.js");
      const { patchProviderSettings, switchProvider } = await import("./providers/keys.js");
      if (!bedrockAuth()) {
        console.error("No AWS credentials found. Set AWS_BEARER_TOKEN_BEDROCK (a Bedrock API key), or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, or configure ~/.aws/credentials (AWS_PROFILE). For SSO: eval \"$(aws configure export-credentials --format env)\".");
        process.exit(1);
      }
      if (cmdOpts.region) await patchProviderSettings("bedrock", { region: cmdOpts.region });
      await switchProvider(await loadConfig().catch(() => null), "bedrock");
      console.log(`✓ Amazon Bedrock${cmdOpts.region ? ` (${cmdOpts.region})` : ""} is now the active provider.`);
    }),
);

authCommand.addCommand(
  new Command("vertex")
    .description("Use Google Vertex AI with your Google credentials (ADC) and make it the active provider")
    .option("--project <id>", "Google Cloud project (default: GOOGLE_VERTEX_PROJECT / GOOGLE_CLOUD_PROJECT / gcloud config)")
    .option("--location <location>", "Vertex location (default: global)")
    .action(async (cmdOpts: { project?: string; location?: string }) => {
      const { vertexAccessToken, vertexProject, adcProject } = await import("./providers/vertex.js");
      const { switchProvider } = await import("./providers/keys.js");
      const { patchPersistedConfig } = await import("./config.js");
      const cfg = await loadConfig().catch(() => null);
      const project = cmdOpts.project ?? vertexProject(cfg?.providers?.vertex) ?? (await adcProject());
      if (!project) {
        console.error("No Google Cloud project: pass --project <id> or set GOOGLE_VERTEX_PROJECT.");
        process.exit(1);
      }
      try {
        await vertexAccessToken();
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
      const settings = { ...cfg?.providers?.vertex, project, ...(cmdOpts.location ? { location: cmdOpts.location } : {}) };
      await patchPersistedConfig({ providers: { ...cfg?.providers, vertex: settings } });
      await switchProvider(await loadConfig().catch(() => null), "vertex");
      console.log(`✓ Google Vertex AI (project ${project}, ${cmdOpts.location ?? settings.location ?? "global"}) is now the active provider.`);
    }),
);

authCommand.addCommand(
  new Command("chatgpt")
    .description("Sign in with ChatGPT (token sharing) to use your ChatGPT plan's models, and make it the active provider")
    .action(async () => {
      const { hostId, startChatGPTSignIn, saveChatGPTSettings } = await import("./providers/chatgpt.js");
      const { switchProvider } = await import("./providers/keys.js");
      const { openBrowser } = await import("./ui/app-helpers.js");
      try {
        const cfg = await loadConfig().catch(() => null);
        const signIn = await startChatGPTSignIn({ savedClientId: cfg?.providers?.chatgpt?.clientId, hostId: await hostId() });
        console.log("Opening your browser to sign in with ChatGPT — allow token sharing for Autopilot.");
        console.log(`If it doesn't open: ${signIn.url}`);
        openBrowser(signIn.url);
        await saveChatGPTSettings(await signIn.done);
        await switchProvider(await loadConfig().catch(() => null), "chatgpt");
        console.log("✓ Signed in with ChatGPT — now the active provider. Usage counts against your ChatGPT plan.");
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
    }),
);

authCommand.addCommand(
  new Command("directionally-local")
    .description("Sign in to the Directionally Local free tier with GitHub (device code) and make it the active provider")
    .option("--referral <code>", "an invite code (or dl.new/r/<code> link) to send with the sign-in; DL_REFERRAL works too")
    .action(async (cmdOpts: { referral?: string }) => {
      const { runDlSignIn } = await import("./providers/dl-signin-cli.js");
      const code = await runDlSignIn(cmdOpts.referral ? { referral: cmdOpts.referral } : {});
      if (code !== 0) process.exit(code);
      console.log("Directionally Local, free is now the active provider. Run `autopilot` to start; /usage shows what's left this week.");
    }),
);

authCommand.addCommand(
  new Command("logout")
    .description("Sign out of a provider: for directionally-local, revoke the sign-in and remove its access and refresh tokens from config.json")
    .argument("<provider>", "provider id (directionally-local)")
    .action(async (id: string) => {
      if (id !== "directionally-local") {
        console.error(`\`autopilot auth logout\` signs out of directionally-local for now. To clear every saved key, use /logout in a session.`);
        process.exit(2);
      }
      const dl = await import("./providers/directionally-local.js");
      console.log(await dl.dlSignOut());
    }),
);

authCommand.addCommand(
  new Command("copilot")
    .description("Sign in to GitHub Copilot with GitHub's device login and make Copilot the active provider")
    .option("--enterprise <domain>", "GitHub Enterprise domain (e.g. company.ghe.com)")
    .action(async (cmdOpts: { enterprise?: string }) => {
      const { startDeviceFlow, pollDeviceFlow, checkCopilotAccess } = await import("./providers/copilot.js");
      const { saveProviderKey, switchProvider } = await import("./providers/keys.js");
      try {
        const code = await startDeviceFlow(cmdOpts.enterprise);
        console.log(`Open ${code.verificationUri} and enter the code: ${code.userCode}`);
        console.log("Waiting for you to approve…");
        const token = await pollDeviceFlow(code, cmdOpts.enterprise);
        const access = await checkCopilotAccess(token, cmdOpts.enterprise);
        const savedTo = await saveProviderKey("copilot", token, access.apiBase);
        await switchProvider(await loadConfig().catch(() => null), "copilot");
        console.log(`✓ Connected to GitHub Copilot${access.plan ? ` (${access.plan} plan)` : ""} — now the active provider.`);
        console.log(`Saved to ${savedTo}. Run \`autopilot\` and pick a model with /model.`);
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
    }),
);

authCommand.addCommand(
    new Command("github")
      .description("Authenticate with GitHub via OAuth device flow")
      .action(async () => {
        const { authGitHubForTui } = await import("./util/github-auth.js");
        for await (const step of authGitHubForTui()) {
          console.log(step.message);
          if (step.url && step.code) {
            console.log(`\nOpen: ${step.url}`);
            console.log(`Code: ${step.code}\n`);
          }
          if (step.done) break;
          if (step.error) process.exit(1);
        }
      }),
  );

program
  .command("acp")
  .description("Run as an ACP agent over stdio, for Zed, T3 Code and other Agent Client Protocol editors (dl zed sets up Zed)")
  .option("--login", "sign in to the dl free tier in this terminal (what an editor runs for the agent's sign-in), then exit")
  .action(async (cmdOpts: { login?: boolean }) => {
    if (cmdOpts.login) {
      const { runAcpLogin } = await import("./acp/index.js");
      process.exit(await runAcpLogin());
    }
    const { runAcpServer } = await import("./acp/index.js");
    await runAcpServer();
    const { runShutdownTasks } = await import("./util/exit.js");
    await runShutdownTasks();
    process.exit(0);
  });

program
  .command("serve")
  .description("Start a headless HTTP server for API access and CI integration")
  .option("--port <n>", "port to listen on", (v) => parseInt(v, 10), 4096)
  .option("--hostname <host>", "hostname to listen on", "127.0.0.1")
  .action(async (cmdOpts) => {
    const { resolveServeConfig } = await import("./server/serve-config.js");
    const resolved = resolveServeConfig(await loadConfig());
    if (!resolved) {
      console.error(`autopilot serve: ${await noCredentialsMessage()}`);
      process.exit(2);
    }
    if (resolved.dlOnly) {
      console.error("autopilot serve: no provider key on this host; serving the dl server API, whose cells reach the model through Hotcell's gateway.");
    }
    const cfg = resolved.config;
    await initOtel();
    await ensureModelCatalog(cfg);
    const { startServer } = await import("./server/index.js");
    try {
      await startServer({
        port: cmdOpts.port,
        hostname: cmdOpts.hostname,
        config: cfg,
      });
    } catch (err) {
      // Expected startup failures (no password off-loopback, port in use): a message, not a stack trace.
      console.error(`autopilot serve: ${(err as Error).message}`);
      process.exit(1);
    }
  });

/** Positional words after the options: a task for --on. */
let positionalTask: string[] = [];

/** Hidden `--worker-profile` values the CLI accepts (see getWorkerTools). */
const WORKER_PROFILES = new Set(["research", "build"]);

program.action(async (task: string[] = []) => {
  positionalTask = task;
  await main();
  // Every mode that returns normally (TUI, print, emit, RPC): end open
  // sessions and flush OTel before the event loop drains (#877).
  const { runShutdownTasks } = await import("./util/exit.js");
  await runShutdownTasks();
});
program.parse();

const opts = program.opts<{
  print?: string;
  model?: string;
  cloud?: boolean;
  dangerouslyAllowAll?: boolean;
  allowGitWrite?: boolean;
  workerProfile?: string;
  reasoning?: boolean;
  thinking?: boolean;
  continueOnLimit?: boolean;
  maxTotalToolIterations?: number;
  maxInputTokens?: number;
  emitEvents?: boolean;
  multiTurn?: boolean;
  ui?: string;
  mode?: string;
  continue?: boolean;
  session?: string;
  simple?: boolean;
  fromClaudeCode?: boolean;
  file?: string[];
  format?: string;
  dir?: string;
  title?: string;
  attach?: string;
  on?: string;
  local?: boolean;
  repo?: string;
  detach?: boolean;
}>();

/** Start the OTLP exporter when AUTOPILOT_OTEL_ENDPOINT is set, flushed at exit. */
async function initOtel(): Promise<void> {
  const { initOtelSink, installOtelExitHook, shutdownOtelSink } = await import("./util/otel-sink.js");
  const { onShutdown, SHUTDOWN_PHASE } = await import("./util/exit.js");
  if (initOtelSink()) {
    installOtelExitHook();
    onShutdown("otel-flush", shutdownOtelSink, SHUTDOWN_PHASE.flush);
  }
}

/** `autopilot --on <server> "task"`: the task runs in a sandbox on a paired server. */
async function runRemoteTask(): Promise<void> {
  if (opts.on === undefined) {
    console.error(`autopilot: unknown command "${positionalTask[0]}". To run a task here use -p "…"; on a server, --on <server> "…".`);
    process.exit(2);
  }
  if (opts.local) {
    console.error("autopilot: --on and --local can't be combined.");
    process.exit(2);
  }
  const task = (positionalTask.join(" ") || opts.print || "").trim();
  if (!task) {
    console.error(`autopilot: --on needs a task, e.g. autopilot --on ${opts.on} "fix the flaky checkout test"`);
    process.exit(2);
  }
  const cfg = await loadConfig().catch(() => null);
  await runRemoteCommand(async (signal) => {
    const { runOnRemote } = await import("./remote/cli.js");
    return runOnRemote({
      remote: opts.on,
      task,
      cwd: opts.dir ?? process.cwd(),
      signal,
      detach: !!opts.detach,
      ...(opts.model ? { model: opts.model } : {}),
      ...(cfg?.model ? { preferredModel: cfg.model } : {}),
      ...(opts.repo ? { repository: opts.repo } : {}),
    });
  });
}

async function main() {
  // Initialize the OTLP/HTTP log exporter if `AUTOPILOT_OTEL_ENDPOINT`
  // is set. No-op otherwise — the env-var gate keeps this zero-cost for
  // users who don't care. Done before loadConfig so any early errors
  // ship too.
  await initOtel();
  // SessionEnd hooks and the OTel flush on SIGTERM/SIGHUP and crashes too
  // (#877). SIGINT stays with each mode: it cancels the turn first.
  const { installExitHandlers } = await import("./util/exit.js");
  installExitHandlers({ crashes: true });
  const { warnRuntimeAdvisoryOncePerDay } = await import("./util/runtime-advisory.js");
  await warnRuntimeAdvisoryOncePerDay();

  if (opts.fromClaudeCode && (opts.print !== undefined || opts.continue || opts.session || resumeCommand || opts.on !== undefined || positionalTask.length > 0 || opts.mode === "rpc")) {
    console.error("autopilot: --from-claude-code starts a new interactive session; it can't be combined with -p, -c, -S, resume, --on or --mode.");
    process.exit(2);
  }

  if (opts.on !== undefined || positionalTask.length > 0) {
    await runRemoteTask();
    return;
  }

  if (opts.print !== undefined && opts.print.trim() === "") {
    console.error('autopilot: -p needs a non-empty prompt, e.g. autopilot -p "fix the failing test"');
    process.exit(2);
  }

  // dl.new's personal install command: its one-time code signs this machine in to the free tier
  // before the config loads, so the first run starts signed in (providers/dl-install-code.ts).
  if (process.env.DL_INSTALL_CODE && opts.print === undefined && opts.mode !== "rpc" && !opts.emitEvents) {
    const { redeemDlInstallCode } = await import("./providers/dl-install-code.js");
    const redeemed = await redeemDlInstallCode();
    if (redeemed.kind !== "none") process.stderr.write(`${redeemed.line}\n`);
  }

  const globalCfg = await loadConfig();
  const updateResult = await checkForUpdate();

  let cfg = globalCfg;
  let lspScope: "project" | "global" = "global";
  let lspProjectPath: string | null = null;

  if (globalCfg) {
    const resolved = await resolveLspConfig(globalCfg, process.cwd());
    cfg = {
      ...globalCfg,
      lspEnabled: resolved.lspEnabled,
      lspServers: resolved.lspServers,
    };
    lspScope = resolved.scope;
    lspProjectPath = resolved.projectPath;
  }

  // Load OpenRouter's model catalog (cache-first, 6h TTL; public endpoint, no
  // key needed) so context windows, pricing, capability gates and the model
  // picker reflect every model OpenRouter serves. Never blocks startup on a
  // network failure — the registry falls back to its seed list.
  // Requesty's catalog is loaded instead when Requesty is the gateway.
  await ensureModelCatalog(cfg);

  if (opts.cloud) {
    console.error("autopilot: --cloud ignored — the cloud service was retired; autopilot runs on your own provider key.");
  }

  if (opts.mode === "rpc") {
    const { startRpcServer } = await import("./sdk/rpc.js");
    await startRpcServer();
    return;
  }

  if (opts.workerProfile && (!WORKER_PROFILES.has(opts.workerProfile) || opts.print === undefined)) {
    console.error(`autopilot: unsupported or misplaced worker profile "${opts.workerProfile}" (requires -p).`);
    process.exit(2);
  }

  if (opts.emitEvents) {
    if (opts.print === undefined) {
      console.error(
        "autopilot: --emit-events requires -p \"<prompt>\" (one-shot mode).\n" +
          "Multi-turn stdin-driven emit mode is not yet implemented.",
      );
      process.exit(2);
    }
    if (!cfg) {
      console.error("autopilot: --emit-events requires credentials.");
      process.exit(2);
    }
    const model = requireModel(opts.model || cfg.model);
    const { runEmitMode } = await import("./emit-mode.js");
    await runEmitMode({
      ...cfg,
      model,
      prompt: opts.print,
      allowAll: !!opts.dangerouslyAllowAll,
      multiTurn: !!opts.multiTurn,
      codeMode: cfg.codeMode,
      continueOnLimit: !!opts.continueOnLimit,
      maxTotalToolIterations: opts.maxTotalToolIterations ?? cfg.maxTotalToolIterations,
      maxInputTokens: opts.maxInputTokens,
    });
    return;
  }

  if (opts.print !== undefined) {
    if (!cfg) {
      console.error(`autopilot: ${await noCredentialsMessage()}`);
      process.exit(2);
    }
    const model = requireModel(opts.model || cfg.model);
    const format = (opts.format ?? "text") as PrintFormat;
    if (format !== "text" && format !== "json" && format !== "stream-json") {
      console.error(`autopilot: invalid --format "${format}". Use: text, json, stream-json`);
      process.exit(2);
    }

    // Attach mode: connect to a running server
    if (opts.attach) {
      const { runAttachMode } = await import("./attach-mode.js");
      await runAttachMode({
        attachUrl: opts.attach,
        prompt: opts.print,
        model,
        files: opts.file,
        format,
        allowAll: !!opts.dangerouslyAllowAll,
        sessionId: opts.session,
      });
      return;
    }

    await runPrintMode({
      ...cfg,
      model,
      prompt: opts.print,
      allowAll: !!opts.dangerouslyAllowAll,
      allowGitWrite: !!opts.allowGitWrite,
      showReasoning: !!(opts.reasoning || opts.thinking),
      codeMode: cfg.codeMode,
      continueOnLimit: !!opts.continueOnLimit,
      maxTotalToolIterations: opts.maxTotalToolIterations ?? cfg.maxTotalToolIterations,
      maxInputTokens: opts.maxInputTokens,
      updateResult,
      continueSession: !!opts.continue,
      sessionId: opts.session,
      files: opts.file,
      format,
      dir: opts.dir,
      title: opts.title,
      permissions: cfg.permissions,
      workerProfile: opts.workerProfile as "research" | "build" | undefined,
      trace: cfg.trace,
      traceConfigSnapshot: cfg,
    });
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(
      "autopilot: interactive mode requires a TTY. Use `autopilot -p \"...\"` for non-TTY / piped usage.",
    );
    process.exit(2);
  }

  // The simple view (#1222), asked for by --simple or AUTOPILOT_SIMPLE_VIEW=1.
  const { simpleViewRequested } = await import("./simple-view.js");
  if (simpleViewRequested(opts.simple)) {
    if (opts.fromClaudeCode) {
      console.error("autopilot: --from-claude-code needs the full screen view; it can't be combined with the simple view.");
      process.exit(2);
    }
    await startSimpleView(cfg, await simpleViewSession(), updateResult);
    return;
  }

  // Camouflage is the full screen interface. First-run setup (no credentials yet)
  // runs inside it before the session starts. A machine where the renderer
  // can't start gets an explanation and exit code 2. A renderer that keeps
  // crashing, or dies before its first frame, hands over to the simple view.
  // `autopilot resume [id]`, `-c` or `-S <id>`: which saved session to open (#906).
  const startup = opts.fromClaudeCode ? await claudeCodeStartup(!cfg) : await interactiveStartup(cfg);
  // Null on first run until Camouflage's onboarding saves a provider and model.
  let sessionCfg: AutopilotConfig | null = cfg ? { ...cfg, model: requireModel(opts.model || cfg.model) } : null;
  const { runCamouflageView } = await import("./camouflage-view.js");
  const { CamouflageUnavailable, runWithCrashRestarts, crashGiveUpMessage, simpleViewSwitchNotice } = await import("./camouflage-launch.js");
  const { renderAppWithBridge } = await import("./app.js");
  const { gracefulExit } = await import("./util/exit.js");
  try {
    // Assigned inside the restart callback, so TypeScript must not narrow it to "done".
    let result = "done" as Awaited<ReturnType<typeof runCamouflageView>>;
    // The renderer dying mid-session (#862) doesn't end the user's work: the
    // session is saved after every turn, so mount a fresh renderer on it, a
    // bounded number of times. A crash during first-run setup (no session
    // yet) restarts setup.
    const outcome = await runWithCrashRestarts(
      async (resumeSessionId) => {
        result = await runCamouflageView({
          cfg: sessionCfg,
          version: getAppVersion(),
          runApp: async (bridge, appCfg) => {
            if (appCfg !== sessionCfg) {
              // Just onboarded: pick up the project's LSP settings like a normal start.
              const resolved = await resolveLspConfig(appCfg, process.cwd());
              appCfg = { ...appCfg, lspEnabled: resolved.lspEnabled, lspServers: resolved.lspServers };
              lspScope = resolved.scope;
              lspProjectPath = resolved.projectPath;
              sessionCfg = appCfg;
            }
            // After a crash, reopen the session the crashed renderer was saving;
            // otherwise honour `autopilot resume` / `-c` / `-S`.
            return renderAppWithBridge(
              appCfg,
              bridge,
              updateResult,
              lspScope,
              lspProjectPath,
              resumeSessionId ? { resumeSessionId, resumeReason: "crash" } : startup,
            );
          },
        });
      },
      {
        onRestart: ({ sessionId, restart, error }) => {
          logger.warn("camouflage.crash_restart", { error: error.message, sessionId, restart });
          process.stderr.write(sessionId ? "Reopening this conversation…\n" : "Restarting the renderer…\n");
        },
      },
    );
    if (outcome.gaveUp) {
      logger.error("camouflage.crash_gave_up", {
        error: outcome.lastError.message,
        sessionId: outcome.sessionId,
        crashes: outcome.crashes,
        reason: outcome.reason,
        crashFile: outcome.crashFile,
      });
      // First-run setup may have saved a provider before the crash.
      const fallbackCfg = sessionCfg ?? (await loadConfig().catch(() => null));
      if (!fallbackCfg) {
        // The simple view has no first-run setup: say how to connect a provider and come back.
        const { simpleViewStartHint } = await import("./simple-view.js");
        process.stderr.write(crashGiveUpMessage(outcome));
        process.stderr.write(`Connect a provider, then start the simple view with ${simpleViewStartHint()}:\n${await noCredentialsMessage()}\n`);
        await gracefulExit(1);
      }
      process.stderr.write(simpleViewSwitchNotice(outcome));
      await startSimpleView(fallbackCfg, outcome.sessionId ?? undefined, updateResult);
      await gracefulExit(process.exitCode === undefined ? 0 : Number(process.exitCode));
      return;
    }
    await gracefulExit(result === "setup-failed" ? 1 : 0);
  } catch (err) {
    if (!(err instanceof CamouflageUnavailable)) throw err;
    logger.warn("camouflage.unavailable", { error: err.reason });
    process.stderr.write(err.message);
    process.exit(2);
  }
}

/** The conversation `-c`, `-S <id>` or `autopilot resume <id>` asks the simple view to continue. */
async function simpleViewSession(): Promise<string | undefined> {
  const request: InteractiveResumeRequest | null =
    resumeCommand ?? (opts.session ? { sessionId: opts.session } : opts.continue ? { latest: true } : null);
  if (!request) return undefined;
  const { resolveInteractiveResume } = await import("./interactive-resume.js");
  const target = await resolveInteractiveResume(request);
  if (target.kind === "session") return target.sessionId;
  console.error(
    target.kind === "error"
      ? `autopilot: ${target.message}`
      : "autopilot: the simple view has no session picker; pass the session id: autopilot resume <id> --simple",
  );
  process.exit(1);
}

/**
 * The simple view (simple-view.ts): each line is a print-mode turn on one
 * session. Needs a configured provider (it has no first-run setup).
 */
async function startSimpleView(cfg: AutopilotConfig | null, sessionId: string | undefined, updateResult: UpdateCheckResult): Promise<void> {
  if (!cfg) {
    console.error(`autopilot: ${await noCredentialsMessage()}`);
    process.exit(2);
  }
  const model = requireModel(opts.model || cfg.model);
  const { runSimpleView, terminalReadLine } = await import("./simple-view.js");
  let update = updateResult;
  await runSimpleView(
    { sessionId: sessionId ?? null },
    {
      readLine: terminalReadLine,
      write: (text) => process.stdout.write(text),
      runTurn: async (prompt, id, onSession) => {
        await runPrintMode({
          ...cfg,
          model,
          prompt,
          allowAll: false,
          // The simple view is an interactive session, not a headless run.
          allowGitWrite: true,
          showReasoning: !!(opts.reasoning || opts.thinking),
          codeMode: cfg.codeMode,
          continueOnLimit: !!opts.continueOnLimit,
          maxTotalToolIterations: opts.maxTotalToolIterations ?? cfg.maxTotalToolIterations,
          // The update notice once, not before every turn.
          updateResult: update,
          ...(id ? { sessionId: id } : {}),
          format: "text",
          permissions: cfg.permissions,
          trace: cfg.trace,
          traceConfigSnapshot: cfg,
          onSession,
          keepSessionOpen: true,
        });
        update = { ...update, hasUpdate: false };
      },
    },
  );
}

/** `autopilot resume [id]`, or `-c` / `-S <id>` without `-p`: which
 *  conversation the interactive UI reopens on start. Exits on a bad id. */
async function interactiveStartup(cfg: AutopilotConfig | null): Promise<import("./app.js").RenderAppOpts> {
  const request: InteractiveResumeRequest | null =
    resumeCommand ?? (opts.session ? { sessionId: opts.session } : opts.continue ? { latest: true } : null);
  if (!request) return {};
  const { resolveInteractiveResume } = await import("./interactive-resume.js");
  const target = await resolveInteractiveResume(request);
  if (target.kind === "error") {
    console.error(`autopilot: ${target.message}`);
    process.exit(1);
  }
  if (!cfg) return {};
  return target.kind === "picker" ? { openResumePicker: true } : { resumeSessionId: target.sessionId, resumeReason: "user" };
}

/**
 * `--from-claude-code`: find this folder's latest Claude Code conversation, ask, and start a
 * new session whose first message is the handoff. Read locally; exits when there is nothing
 * to continue or the answer is no.
 */
async function claudeCodeStartup(firstRun: boolean): Promise<import("./app.js").RenderAppOpts> {
  const handoff = await import("./claude-code-handoff.js");
  const cwd = process.cwd();
  let conversation: Awaited<ReturnType<typeof handoff.findLatestClaudeCodeConversation>>;
  try {
    conversation = await handoff.findLatestClaudeCodeConversation({ cwd });
  } catch (err) {
    console.error(`autopilot: couldn't read Claude Code's conversations: ${(err as Error).message}`);
    process.exit(1);
  }
  if (!conversation) {
    console.error(handoff.noConversationMessage(cwd));
    process.exit(1);
  }
  const answer = await handoff.askEnterOrNo(handoff.handoffQuestion(conversation), { input: process.stdin, output: process.stdout });
  if (answer === "cancel") process.exit(130);
  if (answer === "no") {
    console.log("Not continued; nothing was sent.");
    process.exit(0);
  }
  // First run asks its question before the session starts (unless a key in the environment
  // skips it); the handoff is sent once a provider is saved (App's initialPrompt).
  if (firstRun) {
    const { envKeyProvider } = await import("./providers/connect.js");
    if (!envKeyProvider()) console.log(handoff.handoffAfterSetupLine(conversation));
  }
  return { initialPrompt: { full: handoff.buildHandoffMessage(conversation), display: handoff.handoffDisplay(conversation) } };
}

/** Read a line from the terminal without echoing it (for secrets). */
/** The model to run, or exit with a hint (local runtimes and custom endpoints have no default). */
function requireModel(model: string | undefined): string {
  if (model) return model;
  console.error("autopilot: no model selected for this provider — pass -m <model-id>, set KIMI_MODEL, or pick one with /model.");
  process.exit(2);
}

/** What to do when the active provider has no credentials (print mode, serve). */
async function noCredentialsMessage(): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  const { configPath } = await import("./config.js");
  const { resolveActiveProvider } = await import("./providers/resolve.js");
  let persisted: Partial<AutopilotConfig> = {};
  try {
    persisted = JSON.parse(await readFile(configPath(), "utf8")) as Partial<AutopilotConfig>;
  } catch {
    /* no file */
  }
  const { id, preset } = resolveActiveProvider(persisted);
  const how =
    id === "custom"
      ? "set AUTOPILOT_BASE_URL (and AUTOPILOT_API_KEY if your endpoint needs one)"
      : `set ${preset.apiKeyEnv[0]}${preset.keysUrl ? ` (create a key at ${preset.keysUrl})` : ""}, or run  autopilot auth ${id}`;
  return [
    `no ${preset.name} credentials configured.`,
    `To use ${preset.name}, ${how}.`,
    "Other providers: `autopilot auth status` lists them; e.g. OPENROUTER_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY,",
    "or AUTOPILOT_PROVIDER=ollama for a local Ollama.",
  ].join("\n");
}

/** Load the active provider's model catalog (see src/models/catalog.ts). */
async function ensureModelCatalog(cfg: AutopilotConfig | null): Promise<void> {
  const { llmAuthFromConfig } = await import("./agent/llm-auth.js");
  const { ensureCatalogForProvider } = await import("./models/catalog.js");
  await ensureCatalogForProvider(llmAuthFromConfig(cfg));
}

async function promptHidden(question: string): Promise<string> {
  const { createInterface } = await import("node:readline");
  const { Writable } = await import("node:stream");
  let muted = false;
  const output = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) process.stdout.write(chunk);
      cb();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
    muted = true;
  });
}

/**
 * `autopilot auth openrouter` sign-in: browser + local callback by default;
 * with `code` (or over SSH / without a display) print a link to open on any
 * device and read the code OpenRouter shows back from the terminal.
 */
async function signInFromCli(codeMode: boolean): Promise<string> {
  const oauth = await import("./models/openrouter-oauth.js");
  const { openBrowser } = await import("./ui/app-helpers.js");
  const pkce = oauth.createPkce();
  if (codeMode || oauth.isHeadlessEnvironment()) {
    const url = oauth.buildAuthUrl({ challenge: pkce.challenge });
    console.log("Sign in with OpenRouter — open this link on any device and approve autopilot:\n");
    console.log(`  ${url}\n`);
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const code = (await rl.question("Paste the code OpenRouter shows: ")).trim();
    rl.close();
    return oauth.exchangeCode(code, pkce.verifier);
  }
  const listener = await oauth.startLoopbackListener();
  const url = oauth.buildAuthUrl({ challenge: pkce.challenge, callbackUrl: listener.callbackUrl });
  const opened = openBrowser(url);
  console.log(
    opened
      ? "Opening your browser to sign in with OpenRouter — approve autopilot there."
      : "Open this link to sign in with OpenRouter and approve autopilot:",
  );
  console.log(`\n  ${url}\n`);
  console.log("Waiting… (Ctrl+C to cancel; use --code to sign in from another device)");
  const code = await listener.code;
  void import("./util/refocus-terminal.js").then((m) => m.refocusTerminal()).catch(() => {});
  return oauth.exchangeCode(code, pkce.verifier);
}
