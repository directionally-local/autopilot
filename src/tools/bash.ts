import { spawn, type ChildProcess } from "node:child_process";
import { createsGhPr, prFooterEnabled, wrapGhPrCreate } from "../util/pr-footer.js";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";
import type { ToolSpec, ToolContext, ToolOutput } from "./registry.js";
import { logger } from "../util/logger.js";
import { previewCommand } from "../util/command-preview.js";
import { getUserAgent } from "../util/version.js";
import { interactiveCommandHint, userShellCommandsEnabled } from "../agent/user-shell.js";
import { readEnv } from "../util/env.js";
import { commandReadsSecret } from "../util/secret-guard.js";
import { JobManager, type JobRecord } from "../jobs/manager.js";
import { trackHandedOffJob } from "../jobs/handoff.js";
import { collectGitInvocations, scopeKey, type ShellScope } from "./shell-commands.js";
import { simpleCommands } from "../permissions/shell-commands.js";
import { sensitiveBashReason } from "../permissions/sensitive-commands.js";

interface Args {
  command: string;
  timeout_ms?: number;
  /** Add the configured Co-authored-by trailer to commits this command
   *  creates (default true). Set false when the user asks for no trailer. */
  coauthor?: boolean;
}

const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;

/**
 * How long a foreground command may run before it is handed off to a durable
 * background job (#1101). Override with AUTOPILOT_BASH_FOREGROUND_MS; 0 turns
 * handoff off (commands are killed at `timeout_ms`, the pre-#1101 behavior).
 */
const DEFAULT_FOREGROUND_BUDGET_MS = 30_000;
/** Kill cap for a handed-off job when the call did not set an explicit
timeout. An explicit `timeout_ms` stays the kill deadline. */
const DEFAULT_BACKGROUND_JOB_TIMEOUT_MS = 30 * 60_000;

export function foregroundBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = readEnv("BASH_FOREGROUND_MS", env);
  if (raw === undefined) return DEFAULT_FOREGROUND_BUDGET_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_FOREGROUND_BUDGET_MS;
  return Math.min(parsed, 7 * 24 * 60 * 60 * 1000);
}

export interface ShellCommand {
  shell: string;
  args: string[];
  isPosix: boolean;
}

/**
 * Resolve the shell to use for executing commands.
 *
 * Priority:
 * 1. Explicit `override` (from config or ToolContext)
 * 2. Platform auto-detection when override is "auto" or undefined
 *
 * Supported named values:
 * - "bash"        → bash -lc
 * - "cmd"         → cmd /c
 * - "powershell"  → powershell -Command
 * - "auto"        → platform detection
 *
 * Any absolute path is treated as a custom shell. The flag is guessed from
 * the basename: bash/sh/zsh/fish → -lc, cmd → /c, powershell/pwsh → -Command.
 */
export function getShellCommand(override?: string): ShellCommand {
  const raw = override?.trim();

  if (raw && raw !== "auto") {
    const lower = raw.toLowerCase();

    if (lower === "bash") {
      return { shell: "bash", args: ["-lc"], isPosix: true };
    }
    if (lower === "cmd") {
      return { shell: process.env.COMSPEC || "cmd.exe", args: ["/c"], isPosix: false };
    }
    if (lower === "powershell") {
      return { shell: "powershell", args: ["-Command"], isPosix: false };
    }

    // Absolute path to a custom shell
    const base = lower.replace(/\\/g, "/").split("/").pop() || "";
    if (base.includes("cmd")) {
      return { shell: raw, args: ["/c"], isPosix: false };
    }
    if (base.includes("powershell") || base.includes("pwsh")) {
      return { shell: raw, args: ["-Command"], isPosix: false };
    }
    // Default to POSIX-style for unknown custom shells
    return { shell: raw, args: ["-lc"], isPosix: true };
  }

  // Auto-detect based on platform
  const isWindows = platform() === "win32";
  if (isWindows) {
    return { shell: process.env.COMSPEC || "cmd.exe", args: ["/c"], isPosix: false };
  }
  return { shell: "bash", args: ["-lc"], isPosix: true };
}

export const bashTool: ToolSpec<Args> = {
  name: "bash",
  description:
    "Run a shell command. On Unix the default shell is bash; on Windows it falls back to cmd.exe. Prompts the user for permission before executing. stdout and stderr are captured and combined. Large outputs are reduced to a compact summary by default; use expand_artifact to retrieve the full log. A command that keeps running past the foreground budget (default 30s) is moved to a durable background job automatically; call job_wait with its job_id to block until it finishes instead of polling with sleep, ps, or job_status. Commits this command creates get the configured Co-authored-by trailer unless their message already has any Co-authored-by trailer; the output then shows the final commit message. Pass coauthor: false when the user asks you not to add a trailer.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeout_ms: {
        type: "integer",
        description: "Milliseconds. Default 120000, max 600000.",
        minimum: 1000,
        maximum: MAX_TIMEOUT,
      },
      coauthor: {
        type: "boolean",
        description: "Add the configured Co-authored-by trailer to commits this command creates. Default true. Set false when the user asks you not to add a co-author trailer.",
      },
    },
    required: ["command"],
    additionalProperties: false,
  },
  needsPermission: true,
  // A command that writes a credential location, shell startup file, git hook,
  // scheduler entry or Autopilot's own config, or that runs a downloaded
  // script, asks in every mode including auto (ENG-418).
  permissionReason: (args, ctx) => (typeof args.command === "string" ? sensitiveBashReason(args.command, ctx.cwd) : null),
  render: (args) => ({ title: formatBashTitle(String(args.command ?? "")) }),
  run: (args, ctx) => runBash(args, ctx),
};

/** Commands that only print file contents. `sed`/`awk` count only in their
 *  line-range form, which is how models use them to read a slice of a file. */
const FILE_READ_COMMANDS = new Set(["cat", "head", "tail", "nl", "bat"]);

/**
 * True when a bash command only reads file contents (`cat`, `head`, `tail`,
 * `nl`, `bat`, `sed -n`, `awk 'NR…'`), optionally piped into another reader.
 * Used to point models that read through bash at the `read` tool (#1001).
 * Conservative: any other command, redirection, substitution or shell
 * operator makes it false.
 */
export function isFileReadCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  // Ignore operators inside quoted arguments (`awk 'NR>=1 && NR<=120' file`).
  const unquoted = trimmed.replace(/'[^']*'|"[^"]*"/g, "''");
  if (/[;&<>`]|\$\(/.test(unquoted)) return false;
  const segments = trimmed.split("|").map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((segment) => {
    const tokens = segment.split(/\s+/);
    const cmd = tokens[0]!;
    if (FILE_READ_COMMANDS.has(cmd)) return true;
    if (cmd === "sed") return tokens.some((t) => t === "-n" || /^-[a-zA-Z]*n/.test(t));
    if (cmd === "awk") return tokens.some((t) => /\b(?:NR|FNR)\b/.test(t));
    return false;
  });
}

/**
 * The bash row title: the command as it will run, a long script collapsed to
 * its first line. A leading `cd <dir> &&` is kept: it decides what a relative
 * operand refers to (`cd /tmp && rm -rf build`), and the permission prompt
 * must show the text that executes (T2-06).
 */
export function formatBashTitle(raw: string, maxWidth = 120): string {
  const cmd = (raw ?? "").trim();
  return `$ ${previewCommand(cmd, maxWidth - 2)}`;
}

/**
 * Detect `git push` commands that would land on the repository's default branch
 * and block them unless direct pushes are explicitly allowed. Returns a blocked
 * ToolOutput when the push should not proceed; returns undefined otherwise.
 */
export async function guardGitPush(command: string, ctx: ToolContext): Promise<ToolOutput | undefined> {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const allowed = ctx.allowDirectPush === true || readEnv("ALLOW_DIRECT_PUSH") === "1";
  if (allowed) return undefined;

  const invocations = collectGitInvocations(trimmed, { kind: "local", cwd: ctx.cwd });
  const branchCreated = new Set<string>();
  let sawPush = false;

  for (const inv of invocations) {
    if (inv.branchCreate) {
      branchCreated.add(scopeKey(inv.scope));
      continue;
    }
    if (inv.subcommand !== "push") continue;
    sawPush = true;
    const target = parsePushTargetArgs(inv.args);
    if (!target) continue;
    const key = scopeKey(inv.scope);

    let checkCwd: string;
    let defaultBranch: string | undefined;
    if (inv.scope.kind === "local" && inv.scope.cwd) {
      checkCwd = inv.scope.cwd;
      defaultBranch = await getDefaultBranch(checkCwd);
    } else {
      // ssh or a dynamic local path: an explicit ref can still be compared with the
      // default branch. A bare push depends on the target repo's checked-out branch,
      // which we cannot inspect here; don't guess from the session's main checkout.
      if (target.kind === "current") {
        if (branchCreated.has(key)) continue;
        return makeErrorOutput(unresolvedPushMessage(trimmed, inv.scope));
      }
      checkCwd = ctx.cwd;
      defaultBranch = await getDefaultBranch(checkCwd);
    }
    if (!defaultBranch) continue; // not a git repo or no origin/HEAD

    // --all / --mirror are treated conservatively: they may push the default branch.
    if (target.kind === "all" || target.kind === "mirror") {
      const hint = await getBranchProtectionHint(checkCwd, defaultBranch, ctx);
      const msg =
        `Blocked: \`${trimmed}\` may push the default branch (${defaultBranch}). ` +
        `Create a feature branch, push it, and open a PR with \`github_create_pr\`. ` +
        `To allow direct pushes, set \`allowDirectPush: true\` in config or run with \`AUTOPILOT_ALLOW_DIRECT_PUSH=1\`.` +
        (hint ? `\n${hint}` : "");
      return makeErrorOutput(msg);
    }

    if (target.kind === "current" && branchCreated.has(key)) continue;
    const targetBranch = target.kind === "current" ? await getCurrentBranch(checkCwd) : target.ref;
    if (!targetBranch) continue;

    if (targetBranch === defaultBranch) {
      const hint = await getBranchProtectionHint(checkCwd, defaultBranch, ctx);
      const msg =
        `Blocked: \`${trimmed}\` would push directly to the default branch (${defaultBranch}). ` +
        `Create a feature branch, push it, and open a PR with \`github_create_pr\`. ` +
        `To allow direct pushes, set \`allowDirectPush: true\` in config or run with \`AUTOPILOT_ALLOW_DIRECT_PUSH=1\`.` +
        (hint ? `\n${hint}` : "");
      return makeErrorOutput(msg);
    }
  }

  if (!sawPush) {
    for (const inv of simpleGitInvocations(trimmed)) {
      if (inv.subcommand !== "push") continue;
      if (!parsePushTargetArgs(inv.args)) continue;
      return makeErrorOutput(unresolvedPushMessage(trimmed, { kind: "local", cwd: null }));
    }
  }

  return undefined;
}

/** Git invocations found by the general permissions parser (includes command substitutions). */
function simpleGitInvocations(command: string): { subcommand: string; args: string[] }[] {
  const found: { subcommand: string; args: string[] }[] = [];
  for (const cmd of simpleCommands(command)) {
    if (cmd.name !== "git") continue;
    const argv = cmd.argv;
    let i = 1;
    while (i < argv.length) {
      const opt = argv[i]!;
      if (opt === "-C" || opt === "-c" || opt === "--git-dir" || opt === "--work-tree" ||
        opt === "--namespace" || opt === "--config-env" || opt === "--exec-path") {
        i += 2;
        continue;
      }
      if (opt.startsWith("-")) {
        i++;
        continue;
      }
      break;
    }
    const subcommand = argv[i];
    if (!subcommand) continue;
    found.push({ subcommand, args: argv.slice(i + 1) });
  }
  return found;
}

/** The commit-like action a git invocation performs, or undefined when it does not commit. */
function commitVerb(subcommand: string, args: string[]): string | undefined {
  if (subcommand === "commit") return "commit";
  if (subcommand === "merge" || subcommand === "rebase" || subcommand === "cherry-pick" || subcommand === "revert") {
    // `git merge --abort`, `git rebase --continue`, ... do not create commits.
    if (args.some((a) => a === "--abort" || a === "--continue" || a === "--skip" || a === "--quit")) return undefined;
    return subcommand;
  }
  if (subcommand === "reset" && args.includes("--hard")) return "reset --hard";
  return undefined;
}

function unresolvedCommitMessage(verb: string, scope: ShellScope): string {
  if (scope.kind === "remote") {
    const where = scope.cwd ? ` in ${scope.cwd} on ${scope.host}` : ` on ${scope.host}`;
    return (
      `Blocked: cannot verify the branch for \`git ${verb}\` in an ssh command${where}; the commit guard can only inspect local repositories. ` +
      `Run the commit from a local checkout, include \`git switch -c <name>\` (or \`git checkout -b <name>\`) in the remote command, ` +
      `or set \`allowDirectPush: true\` in config or run with \`AUTOPILOT_ALLOW_DIRECT_PUSH=1\`.`
    );
  }
  return (
    `Blocked: cannot verify the branch for \`git ${verb}\` because the target directory could not be resolved from the command. ` +
    `Use a literal path (or ~/$HOME), create a feature branch first (\`git switch -c <name>\`), ` +
    `or set \`allowDirectPush: true\` in config or run with \`AUTOPILOT_ALLOW_DIRECT_PUSH=1\`.`
  );
}

function unresolvedPushMessage(command: string, scope: ShellScope): string {
  const where = scope.kind === "remote"
    ? ` in an ssh command${scope.cwd ? ` (${scope.cwd} on ${scope.host})` : ` on ${scope.host}`}`
    : " because the target directory could not be resolved";
  return (
    `Blocked: cannot verify the branch for \`${command}\`${where}; the push guard can only inspect local repositories. ` +
    `Push an explicit feature branch (\`git push origin <branch>\`), run from a local checkout, ` +
    `or set \`allowDirectPush: true\` in config or run with \`AUTOPILOT_ALLOW_DIRECT_PUSH=1\`.`
  );
}

/**
 * Detect git commands that create commits or rewrite history on the current
 * branch and block them when that branch is the repository's default branch.
 * Complements guardGitPush: a commit on `main` is just as unwanted as a push
 * to it when the user prefers pull requests. Resolves the directory each git
 * command actually runs in (leading `cd`, `git -C`, nested `bash -c`/ssh);
 * commands in a context the guard cannot inspect are refused with an
 * actionable message rather than judged against the session's checkout.
 * Returns a blocked ToolOutput when the command should not proceed; returns
 * undefined otherwise.
 */
export async function guardGitCommit(command: string, ctx: ToolContext): Promise<ToolOutput | undefined> {
  // `preferPullRequests` defaults to true; allowDirectPush is the explicit opt-out.
  if (ctx.preferPullRequests === false) return undefined;
  const allowed = ctx.allowDirectPush === true || readEnv("ALLOW_DIRECT_PUSH") === "1";
  if (allowed) return undefined;

  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const invocations = collectGitInvocations(trimmed, { kind: "local", cwd: ctx.cwd });
  const branchCreated = new Set<string>();
  let sawCommit = false;

  for (const inv of invocations) {
    if (inv.branchCreate) {
      branchCreated.add(scopeKey(inv.scope));
      continue;
    }
    const verb = commitVerb(inv.subcommand, inv.args);
    if (!verb) continue;
    sawCommit = true;
    const key = scopeKey(inv.scope);
    // `git switch -c feat && git commit` lands on the new branch, not the default one.
    if (branchCreated.has(key)) continue;

    if (inv.scope.kind === "remote" || !inv.scope.cwd) {
      return makeErrorOutput(unresolvedCommitMessage(verb, inv.scope));
    }

    const defaultBranch = await resolveDefaultBranch(inv.scope.cwd);
    if (!defaultBranch) continue; // not a git repo or no default branch to protect

    const current = await getCurrentBranch(inv.scope.cwd);
    if (!current || current !== defaultBranch) continue;

    const where = inv.scope.cwd === ctx.cwd ? "" : ` in ${inv.scope.cwd}`;
    const msg =
      `Blocked: \`git ${verb}\` on the default branch (${defaultBranch})${where}. ` +
      `Create a feature branch first (\`git switch -c <name>\`), then commit and open a PR with \`github_create_pr\`. ` +
      `To allow direct commits, set \`allowDirectPush: true\` in config or run with \`AUTOPILOT_ALLOW_DIRECT_PUSH=1\`.`;
    return makeErrorOutput(msg);
  }

  // A commit inside a context we could not place (for example a quoted command
  // substitution): refuse with an actionable message instead of missing it.
  if (!sawCommit) {
    for (const inv of simpleGitInvocations(trimmed)) {
      const verb = commitVerb(inv.subcommand, inv.args);
      if (verb) return makeErrorOutput(unresolvedCommitMessage(verb, { kind: "local", cwd: null }));
    }
  }

  return undefined;
}

/** Search tools that recurse when asked. find/fd recurse by default.
 *  grep/egrep/fgrep recurse with -r/-R; rg/ag/ack recurse by default. */
const RECURSIVE_BY_DEFAULT = new Set(["find", "fd", "rg", "ag", "ack"]);
const GREP_FAMILY = new Set(["grep", "egrep", "fgrep"]);

/** True for a token that targets the bare home directory or filesystem root
 *  (`~`, `~/`, `$HOME`, `${HOME}`, `/`). A subdirectory like `~/.config` is
 *  specific enough to search safely and does not match. */
function isBareHomeOrRoot(token: string): boolean {
  const t = token.replace(/^["']|["']$/g, "");
  return t === "~" || t === "~/" || t === "$HOME" || t === "${HOME}" || t === "/";
}

/**
 * Block commands that recursively search the entire home directory or the
 * filesystem root (`grep -rln … ~`, `rg … ~`, `find ~ …`, `cd ~ && grep -r .`).
 * Those sweeps routinely run until the bash timeout — 3 of the 3 commands
 * killed in one measured day were home-dir sweeps, each burning a full
 * timeout plus the model's retry and re-reasoning — and, before timeouts
 * killed the process group, left orphaned processes behind. Returns a blocked
 * ToolOutput with guidance; returns undefined when the command is safe.
 * Escape hatch: AUTOPILOT_ALLOW_HOME_SWEEP=1.
 */
export function guardSweep(command: string): ToolOutput | undefined {
  if (readEnv("ALLOW_HOME_SWEEP") === "1") return undefined;

  // Split on every connective, pipes included: `grep -r foo ~ | head` still
  // sweeps the home directory even though `head` trims the output.
  const segments = command.split(/&&|\|\||;|\|\n?|\n/).map((s) => s.trim()).filter(Boolean);

  let inHomeOrRoot = false; // an earlier `cd ~` / `cd /` makes `.` a sweep target
  for (const segment of segments) {
    const tokens = segment.split(/\s+/);
    let i = 0;
    // Skip leading env assignments and command wrappers: `FOO=1 sudo grep …`
    while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!) || tokens[i] === "sudo" || tokens[i] === "env" || tokens[i] === "command")) i++;
    if (i >= tokens.length) continue;
    const cmd = tokens[i]!.replace(/^["']|["']$/g, "").split("/").pop()!;
    const rest = tokens.slice(i + 1);

    if ((cmd === "cd" || cmd === "pushd") && rest[0] !== undefined && isBareHomeOrRoot(rest[0])) {
      inHomeOrRoot = true;
      continue;
    }

    const isSearch = RECURSIVE_BY_DEFAULT.has(cmd) || GREP_FAMILY.has(cmd);
    if (!isSearch) continue;

    let recursive = RECURSIVE_BY_DEFAULT.has(cmd);
    let maxDepth: number | undefined;
    const positionals: string[] = [];
    for (let j = 0; j < rest.length; j++) {
      let tok = rest[j]!;
      const unquoted = tok.replace(/^["']|["']$/g, "");
      if (tok === "--") {
        positionals.push(...rest.slice(j + 1));
        break;
      }
      if (unquoted === "-maxdepth" || unquoted.startsWith("--maxdepth") || unquoted.startsWith("--max-depth")) {
        const value = unquoted.includes("=") ? unquoted.split("=")[1] : rest[j + 1];
        const n = value !== undefined ? Number.parseInt(value.replace(/^["']|["']$/g, ""), 10) : NaN;
        if (Number.isFinite(n)) maxDepth = n;
        if (!unquoted.includes("=") && value !== undefined) j++;
        continue;
      }
      if (tok.startsWith("-") && tok !== "-") {
        // -r, -R, -rln, --recursive, --dereference-recursive make grep recursive.
        if (GREP_FAMILY.has(cmd)) {
          if (tok.startsWith("--")) {
            if (/^--(recursive|dereference-recursive)$/.test(tok)) recursive = true;
          } else if (/[rR]/.test(tok.slice(1))) recursive = true;
        }
        // Options that consume the next token as a value: skip it so a value
        // that happens to be `~` is not mistaken for a search target.
        if (/^-[efmABCgtjd]$/.test(tok) || /^--(include|exclude|glob|type|max-count|after-context|before-context|context|file|threads|max-count)$/.test(tok)) {
          j++;
        }
        continue;
      }
      // Command substitutions, assignments and redirection targets are not paths.
      if (/^[A-Za-z_][A-Za-z0-9_]*=|^[0-9]*>[&]?/.test(tok)) continue;
      positionals.push(tok);
    }

    if (!recursive) continue;

    // find with a shallow explicit depth is cheap and often deliberate; every
    // other bare home/root search (including find without it — measured:
    // `find ~ -maxdepth 4` still burned a full timeout) is blocked.
    const shallowFind = (cmd === "find" || cmd === "fd") && maxDepth !== undefined && maxDepth <= 3;
    if (shallowFind) continue;

    // For find the first positional is the root; for grep/rg any positional
    // may be a path (the pattern is usually the first). A bare-home token
    // anywhere in the positionals, or a `.`-targeted search after `cd ~`,
    // means a full sweep.
    const sweepToken = positionals.find((t) => isBareHomeOrRoot(t));
    const dotSweep = inHomeOrRoot && (positionals.length === 0 || positionals.some((t) => t.replace(/^["']|["']$/g, "") === "." || t.replace(/^["']|["']$/g, "") === "./"));
    if (!sweepToken && !dotSweep) continue;

    const where = sweepToken && sweepToken.replace(/^["']|["']$/g, "") === "/" ? "the filesystem root (/)" : "your entire home directory";
    const msg =
      `Blocked: \`${segment}\` recursively searches ${where}. ` +
      `Whole-home sweeps routinely run for minutes until the bash timeout.\n` +
      `Instead: use the grep tool with a specific path (the project root, ~/.config, …), ` +
      `or target a subdirectory (e.g. \`grep -rn PATTERN ~/projects\`). ` +
      (cmd === "find" || cmd === "fd" ? `A shallow \`-maxdepth 3\` or less is allowed. ` : ``) +
      `To override this guard, run with \`AUTOPILOT_ALLOW_HOME_SWEEP=1\`.`;
    return makeErrorOutput(msg);
  }

  return undefined;
}

/**
 * The branch the guard protects. Prefers origin/HEAD; for a local-only repo
 * (or one where origin/HEAD is unset) falls back to main/master when that is
 * the checked-out branch.
 */
async function resolveDefaultBranch(cwd: string): Promise<string | undefined> {
  const fromOrigin = await getDefaultBranch(cwd);
  if (fromOrigin) return fromOrigin;
  const current = await getCurrentBranch(cwd);
  return current === "main" || current === "master" ? current : undefined;
}

function makeErrorOutput(message: string): ToolOutput {
  const bytes = Buffer.byteLength(message, "utf8");
  return { content: message, rawBytes: bytes, reducedBytes: bytes };
}

async function execOnce(command: string, cwd: string): Promise<string | undefined> {
  return new Promise((resolveOnce) => {
    let settled = false;
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      resolveOnce(value);
    };
    try {
      const child = spawn("bash", ["-lc", command], { cwd });
      let out = "";
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString("utf8");
      });
      // A missing/inaccessible working directory emits "error" instead of "close".
      child.on("error", () => finish(undefined));
      child.on("close", (code) => {
        if (code !== 0) return finish(undefined);
        finish(out.trim() || undefined);
      });
    } catch {
      finish(undefined);
    }
  });
}

async function getDefaultBranch(cwd: string): Promise<string | undefined> {
  const raw = await execOnce("git rev-parse --abbrev-ref origin/HEAD 2>/dev/null || true", cwd);
  if (!raw) return undefined;
  const match = raw.match(/^origin\/(\S+)$/);
  // `origin/HEAD` as a plain ref (not a symbolic ref) tells us nothing.
  if (!match || match[1] === "HEAD") return undefined;
  return match[1];
}

async function getCurrentBranch(cwd: string): Promise<string | undefined> {
  return execOnce("git rev-parse --abbrev-ref HEAD 2>/dev/null || true", cwd);
}

interface GitHubRepo {
  owner: string;
  repo: string;
}

/**
 * Parse the origin remote URL into owner/repo when it points to GitHub.
 * Handles HTTPS and SSH formats.
 */
async function getGitHubRemote(cwd: string): Promise<GitHubRepo | undefined> {
  const url = await execOnce("git remote get-url origin 2>/dev/null || true", cwd);
  if (!url) return undefined;

  const httpsMatch = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (httpsMatch) {
    return { owner: httpsMatch[1]!, repo: httpsMatch[2]! };
  }

  const sshMatch = url.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (sshMatch) {
    return { owner: sshMatch[1]!, repo: sshMatch[2]! };
  }

  return undefined;
}

function getGitHubToken(ctx: ToolContext): string | undefined {
  return ctx.githubToken || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
}

/**
 * Check whether the given branch on a GitHub repo has protection rules.
 * Returns true if protected, false if unprotected, and undefined if we
 * can't tell (no token, network error, not GitHub, etc.).
 */
async function isBranchProtected(owner: string, repo: string, branch: string, token?: string): Promise<boolean | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": getUserAgent(),
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/branches/${branch}/protection`, {
      signal: controller.signal,
      headers,
    });

    if (res.status === 404) return false; // no protection rules
    if (res.ok) return true;
    return undefined; // other error — don't nag
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Return a gentle hint when the default branch appears unprotected on GitHub.
 * Returns undefined when protected, not a GitHub repo, or when we can't tell.
 */
async function getBranchProtectionHint(cwd: string, branch: string, ctx: ToolContext): Promise<string | undefined> {
  const gh = await getGitHubRemote(cwd);
  if (!gh) return undefined;

  const token = getGitHubToken(ctx);
  const protected_ = await isBranchProtected(gh.owner, gh.repo, branch, token);
  if (protected_ === false) {
    return `Tip: \`${branch}\` doesn't have branch protection rules on GitHub yet. ` +
      `You may want to enable them to prevent accidental direct pushes. ` +
      `Want guidance on setting them up? Just ask.`;
  }
  return undefined;
}

export type PushTarget = { kind: "current" } | { kind: "ref"; ref: string } | { kind: "all" } | { kind: "mirror" };

function parsePushTargetArgs(tokens: string[]): PushTarget | undefined {
  const options = new Set<string>();
  const positional: string[] = [];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "--") {
      i++;
      while (i < tokens.length) {
        positional.push(tokens[i]!);
        i++;
      }
      break;
    }
    if (tok.startsWith("-")) {
      if (tok === "--all") options.add("all");
      else if (tok === "--mirror") options.add("mirror");
      else if (tok === "--delete" || tok === "-d") options.add("delete");
      // option may consume next token as its value
      const needsArg = /^-[A-Za-z]$/.test(tok) && !/[dutq]/.test(tok.charAt(1));
      i++;
      if (needsArg && i < tokens.length) i++;
      continue;
    }
    positional.push(tok);
    i++;
  }

  if (options.has("all")) return { kind: "all" };
  if (options.has("mirror")) return { kind: "mirror" };

  // positional: [remote] [refspec ...]
  const refspecs = positional.slice(1);
  if (refspecs.length === 0) return { kind: "current" };

  // Use the last refspec; for `git push origin src:dst` we care about dst.
  const last = refspecs[refspecs.length - 1]!;
  if (last.includes(":")) {
    const dst = last.split(":").pop()!;
    if (!dst) return { kind: "current" }; // e.g. ":branch" is delete
    return { kind: "ref", ref: dst.replace(/^\+/, "").replace(/^refs\/heads\//, "") };
  }
  return { kind: "ref", ref: last.replace(/^refs\/heads\//, "") };
}

export function parsePushTarget(command: string): PushTarget | undefined {
  // Look at the `git push` segment of a compound command: `cd sub && git push
  // origin main` must be guarded just like a bare `git push origin main`.
  for (const inv of collectGitInvocations(command, { kind: "local", cwd: "/" })) {
    if (inv.subcommand !== "push") continue;
    return parsePushTargetArgs(inv.args);
  }
  return undefined;
}

/** Env vars that carry co-author data into the generated shell. The script
 *  text never contains configured values: config/env data must never become
 *  shell program text (#716). */
const COAUTHOR_TRAILER_ENV = "KF_COAUTHOR_TRAILER";
const COAUTHOR_MSG_ENV = "KF_COAUTHOR_MSG";

/** Static: references the trailer and temp file only via quoted expansions,
 *  and removes the temp file whether or not the amend succeeds. A commit
 *  whose message already carries any Co-authored-by trailer (whatever its
 *  case or value) is left alone. After a successful amend the final message
 *  is printed, so the model sees what its commit actually says. */
const AMEND_BLOCK = [
  `if ! git log -1 --pretty=%B 2>/dev/null | grep -qiE '^[[:space:]]*co-authored-by:'; then`,
  `  git log -1 --pretty=%B | git interpret-trailers --trailer "$${COAUTHOR_TRAILER_ENV}" > "$${COAUTHOR_MSG_ENV}" && git commit --amend -F "$${COAUTHOR_MSG_ENV}" --no-edit; _KF_RC=$?;`,
  `  rm -f "$${COAUTHOR_MSG_ENV}";`,
  `  if [ $_KF_RC -eq 0 ]; then printf '\\n[autopilot] Added commit trailer: %s\\n[autopilot] Final commit message:\\n%s\\n' "$${COAUTHOR_TRAILER_ENV}" "$(git log -1 --pretty=%B)"; fi;`,
  `  [ $_KF_RC -eq 0 ];`,
  `fi`,
].join("\n");

/** Build the trailer, or null when a value could corrupt the commit message
 *  (line breaks add extra trailers) or contains other control characters. */
export function buildCoauthorTrailer(coauthor: { name: string; email: string }): string | null {
  // eslint-disable-next-line no-control-regex
  const unsafe = /[\u0000-\u001f\u007f\u2028\u2029]/;
  if (unsafe.test(coauthor.name) || unsafe.test(coauthor.email)) return null;
  const name = coauthor.name.trim();
  const email = coauthor.email.trim();
  if (!name || !email || /[<>]/.test(email)) return null;
  return `Co-authored-by: ${name} <${email}>`;
}

/** Wrap a command so commits it creates carry the co-author trailer. Returns
 *  the command plus env vars the caller must pass to the shell. */
export function injectCoauthor(
  command: string,
  coauthor?: { name: string; email: string },
): { command: string; env: Record<string, string> } {
  const unchanged = { command, env: {} };
  if (!coauthor) return unchanged;
  const trailer = buildCoauthorTrailer(coauthor);
  if (!trailer) {
    logger.warn("bash:coauthor_rejected", { reason: "empty value, control character, or line break in co-author name/email" });
    return unchanged;
  }

  const trimmed = command.trim();
  if (command.includes(trailer)) return unchanged;

  // Detect git commands that create commits
  const createsCommit = /\bgit\s+(commit|merge|revert|cherry-pick)\b/.test(trimmed);
  const isRebaseContinue = /\bgit\s+rebase\b/.test(trimmed) && !/\b--abort\b|\b--skip\b/.test(trimmed);
  const movesHeadOnly = /\bgit\s+(reset|checkout|switch)\b/.test(trimmed);
  const mentionsGit = /\bgit\b/.test(trimmed);

  if (!createsCommit && !isRebaseContinue && !mentionsGit) return unchanged;
  if (movesHeadOnly) return unchanged;

  const env = {
    [COAUTHOR_TRAILER_ENV]: trailer,
    [COAUTHOR_MSG_ENV]: join(tmpdir(), `kf-coauthor-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
  };

  if (createsCommit || isRebaseContinue) {
    // Primary path: known commit-creating command — amend immediately after success
    return { command: `(${command}) && { ${AMEND_BLOCK}\n}`, env };
  }

  // Safety net: command mentions git but isn't obviously commit-creating
  // (e.g., a script or Makefile that calls git internally).
  // Record HEAD before and after; amend if a new commit lacks the trailer.
  const beforeHead = `git rev-parse HEAD 2>/dev/null || echo "NO_HEAD"`;
  const afterCheck = [
    `_KF_AFTER_HEAD=$(git rev-parse HEAD 2>/dev/null || echo "NO_HEAD")`,
    `if [ "$_KF_BEFORE_HEAD" != "$_KF_AFTER_HEAD" ] && [ "$_KF_AFTER_HEAD" != "NO_HEAD" ] && git merge-base --is-ancestor "$_KF_BEFORE_HEAD" "$_KF_AFTER_HEAD" 2>/dev/null; then`,
    AMEND_BLOCK,
    `fi`,
  ].join("\n");
  return {
    // The amend's failure must reach the tool result too: a commit whose
    // trailer could not be added did not do what the command claimed.
    command:
      `_KF_BEFORE_HEAD=$(${beforeHead}); (${command}); _KF_EXIT=$?; ` +
      `if [ $_KF_EXIT -eq 0 ]; then\n${afterCheck}\n_KF_EXIT=$?\nfi\nexit $_KF_EXIT`,
    env,
  };
}

/**
 * Kill a spawned command and every process it started.
 *
 * On POSIX the child is spawned detached, so it leads its own process group
 * and `kill(-pid)` reaches grandchildren too. Plain `child.kill()` only
 * signals the shell; its children are re-parented and keep running after a
 * timeout or abort (observed: orphaned `grep`/`tsx --test` processes alive
 * 13–65 minutes later, and the agent wrongly concluding the work stopped).
 * Windows has no process groups; fall back to killing just the child.
 */
function killProcessTree(child: ChildProcess): void {
  if (process.platform === "win32" || child.pid === undefined) {
    child.kill("SIGKILL");
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Group is already gone (e.g. everything exited); kill the child directly.
    child.kill("SIGKILL");
  }
}

async function runBash(args: Args, ctx: ToolContext): Promise<ToolOutput> {
  const secretRefusal = commandReadsSecret(args.command, ctx.cwd);
  if (secretRefusal) throw new Error(secretRefusal);

  const timeout = Math.min(Math.max(1000, args.timeout_ms ?? DEFAULT_TIMEOUT), MAX_TIMEOUT);

  const pushGuard = await guardGitPush(args.command, ctx);
  if (pushGuard) return pushGuard;

  const commitGuard = await guardGitCommit(args.command, ctx);
  if (commitGuard) return commitGuard;

  const sweepGuard = guardSweep(args.command);
  if (sweepGuard) return sweepGuard;

  const { shell, args: shellArgs, isPosix } = getShellCommand(ctx.shell);
  // `gh pr create`: the PR it opens ends with "Opened with dl" (unless turned off).
  const footer = isPosix && createsGhPr(args.command) && prFooterEnabled()
    ? wrapGhPrCreate(args.command, join(tmpdir(), `kf-pr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`))
    : { command: args.command, env: {} };
  // `coauthor: false` is the model honoring "don't add a co-author trailer".
  const { command, env: coauthorEnv } = isPosix
    ? injectCoauthor(footer.command, args.coauthor === false ? undefined : ctx.coauthor)
    : { command: args.command, env: {} };

  // #1101: on POSIX, commands that outlive the foreground budget move to a
  // durable background job instead of being killed, and their completion is
  // delivered at a later tool boundary. A timeout shorter than the budget
  // keeps the old kill-at-timeout behavior.
  const budget = foregroundBudgetMs();
  if (isPosix && budget > 0 && timeout > budget) {
    return runBashWithHandoff({ args, ctx, command, env: { ...coauthorEnv, ...footer.env }, shell, shellArgs, timeout, budget });
  }

  return new Promise<ToolOutput>((resolve, reject) => {
    logger.debug("bash:spawn", { command: args.command.slice(0, 200), cwd: ctx.cwd, shell });
    const child = spawn(shell, [...shellArgs, command], {
      cwd: ctx.cwd,
      // Own process group on POSIX so killProcessTree can SIGKILL the whole
      // tree (shell, children, grandchildren) on timeout or abort.
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        ...coauthorEnv,
        ...footer.env,
        GIT_EDITOR: "true",
      },
    });
    // No one can type into this process: close stdin so commands that wait
    // for input fail fast instead of hanging until the timeout.
    child.stdin?.end();
    let stdout = "";
    let stderr = "";
    let killedByTimeout = false;
    let killedByAbort = false;

    const timer = setTimeout(() => {
      killedByTimeout = true;
      logger.warn("bash:kill_timeout", { command: args.command.slice(0, 200), pid: child.pid });
      killProcessTree(child);
    }, timeout);

    const onAbort = () => {
      killedByAbort = true;
      logger.warn("bash:kill_abort", { command: args.command.slice(0, 200), pid: child.pid });
      killProcessTree(child);
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      logger.error("bash:error", { error: e.message, pid: child.pid });
      reject(e);
    });
    // If the command backgrounds a process (e.g. `npm run dev &`), the
    // grandchild may inherit our stdout/stderr pipes. Node will then wait
    // for those pipes to close before emitting "close", so the Promise
    // never resolves. Destroying the streams on "exit" forces "close" to
    // fire immediately while preserving all output already buffered.
    child.on("exit", (code, signal) => {
      logger.debug("bash:exit", { code, signal, pid: child.pid, killedByTimeout, killedByAbort });
      child.stdout?.destroy();
      child.stderr?.destroy();
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      logger.debug("bash:close", { code, signal, pid: child.pid, killedByTimeout, killedByAbort });
      const header = killedByTimeout
        ? `(timed out after ${timeout}ms)`
        : killedByAbort
          ? `(aborted — sent SIGKILL)`
          : `exit=${code ?? "?"}${signal ? ` signal=${signal}` : ""}`;
      const parts: string[] = [header];
      if (stdout) parts.push(`--- stdout ---\n${stdout.trimEnd()}`);
      if (stderr) parts.push(`--- stderr ---\n${stderr.trimEnd()}`);
      if (!stdout && !stderr) parts.push("(no output)");
      if (userShellCommandsEnabled() && !killedByAbort) {
        const hint = interactiveCommandHint({
          command: args.command,
          exitCode: code,
          timedOut: killedByTimeout,
          output: `${stdout}\n${stderr}`,
        });
        if (hint) parts.push(hint);
      }
      const raw = parts.join("\n");
      resolve({
        content: raw,
        rawBytes: Buffer.byteLength(raw, "utf8"),
        reducedBytes: Buffer.byteLength(raw, "utf8"),
        meta: { exitCode: code, timedOut: killedByTimeout, aborted: killedByAbort, stdout, stderr },
      });
    });
  });
}

interface HandoffOptions {
  args: Args;
  ctx: ToolContext;
  command: string;
  env: Record<string, string>;
  shell: string;
  shellArgs: string[];
  timeout: number;
  budget: number;
}

const FINISHED_JOB_STATUSES = new Set(["completed", "failed", "timed_out", "cancelled", "unknown"]);

function readJobStream(jobs: JobManager, id: string, stream: "stdout" | "stderr"): { content: string; truncated: boolean } {
  try {
    const log = jobs.logs(id, stream, { tail: 1000 });
    return { content: log.content, truncated: log.truncated };
  } catch {
    return { content: "", truncated: false };
  }
}

/**
 * Run the command as a durable managed job from the start, waiting up to
 * `budget` ms for it to finish. A fast command returns exactly like the
 * direct path; a slow one is handed off: the tool returns immediately, the
 * job keeps running under its kill cap, and the agent loop delivers the
 * completion notice at a later tool boundary (#1101).
 */
async function runBashWithHandoff(opts: HandoffOptions): Promise<ToolOutput> {
  const { args, ctx, command, env, shell, shellArgs, timeout, budget } = opts;
  const explicitTimeout = args.timeout_ms !== undefined;
  const jobs = new JobManager(ctx.jobsDbPath);
  try {
    const record = jobs.start({
      command,
      cwd: ctx.cwd,
      shell,
      shellArgs,
      // An explicit timeout_ms stays the kill deadline; otherwise a handed-off
      // command gets a generous 30-minute cap instead of the foreground default.
      timeoutMs: explicitTimeout ? timeout : Math.max(timeout, DEFAULT_BACKGROUND_JOB_TIMEOUT_MS),
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      env: { GIT_EDITOR: "true", ...env },
    });

    const deadline = Date.now() + budget;
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      let current: JobRecord | undefined = record;
      while (Date.now() < deadline && !aborted) {
        if (current && FINISHED_JOB_STATUSES.has(current.status)) break;
        await new Promise((r) => setTimeout(r, 200));
        current = jobs.get(record.id);
      }
      current = jobs.get(record.id);

      if (aborted) {
        try { jobs.cancel(record.id); } catch { /* best effort */ }
        const stdout = readJobStream(jobs, record.id, "stdout").content;
        const stderr = readJobStream(jobs, record.id, "stderr").content;
        const parts = ["(aborted — job cancelled)"];
        if (stdout) parts.push(`--- stdout ---\n${stdout.trimEnd()}`);
        if (stderr) parts.push(`--- stderr ---\n${stderr.trimEnd()}`);
        if (!stdout && !stderr) parts.push("(no output)");
        const raw = parts.join("\n");
        return {
          content: raw,
          rawBytes: Buffer.byteLength(raw, "utf8"),
          reducedBytes: Buffer.byteLength(raw, "utf8"),
          meta: { aborted: true, stdout, stderr, jobId: record.id },
        };
      }

      if (current && FINISHED_JOB_STATUSES.has(current.status)) {
        const stdoutLog = readJobStream(jobs, record.id, "stdout");
        const stderrLog = readJobStream(jobs, record.id, "stderr");
        const header = current.status === "timed_out"
          ? `(timed out after ${explicitTimeout ? timeout : DEFAULT_BACKGROUND_JOB_TIMEOUT_MS}ms)`
          : `exit=${current.exitCode ?? "?"}`;
        const parts: string[] = [header];
        if (stdoutLog.content) parts.push(`--- stdout ---\n${stdoutLog.content.trimEnd()}${stdoutLog.truncated ? "\n[… earlier stdout available via job_logs " + record.id + "]" : ""}`);
        if (stderrLog.content) parts.push(`--- stderr ---\n${stderrLog.content.trimEnd()}${stderrLog.truncated ? "\n[… earlier stderr available via job_logs " + record.id + "]" : ""}`);
        if (!stdoutLog.content && !stderrLog.content) parts.push("(no output)");
        if (userShellCommandsEnabled()) {
          const hint = interactiveCommandHint({
            command: args.command,
            exitCode: current.exitCode,
            timedOut: current.status === "timed_out",
            output: `${stdoutLog.content}\n${stderrLog.content}`,
          });
          if (hint) parts.push(hint);
        }
        const raw = parts.join("\n");
        return {
          content: raw,
          rawBytes: Buffer.byteLength(raw, "utf8"),
          reducedBytes: Buffer.byteLength(raw, "utf8"),
          meta: {
            exitCode: current.exitCode,
            timedOut: current.status === "timed_out",
            aborted: false,
            jobId: record.id,
            stdout: stdoutLog.content,
            stderr: stderrLog.content,
          },
        };
      }

      // Handoff: still running after the foreground budget.
      trackHandedOffJob(ctx.sessionId, record.id);
      logger.debug("bash:handoff", { command: args.command.slice(0, 200), jobId: record.id, budget });
      const stdoutLog = readJobStream(jobs, record.id, "stdout");
      const stderrLog = readJobStream(jobs, record.id, "stderr");
      const capMs = explicitTimeout ? timeout : Math.max(timeout, DEFAULT_BACKGROUND_JOB_TIMEOUT_MS);
      const parts: string[] = [
        `(moved to background after ${budget}ms — still running as job ${record.id})`,
        `The command keeps running as a durable background job with a ${capMs}ms kill cap. ` +
          `Its completion (or failure) will be delivered to you automatically at a later tool boundary — keep working, and do not poll job_status in a tight loop. ` +
          `Call job_wait with job_id=${record.id} to block until it finishes (or times out) and get its exit code and output tail; use job_logs to peek at progress, or job_cancel to stop it.`,
      ];
      if (stdoutLog.content) parts.push(`--- stdout so far ---\n${stdoutLog.content.trimEnd()}`);
      if (stderrLog.content) parts.push(`--- stderr so far ---\n${stderrLog.content.trimEnd()}`);
      const raw = parts.join("\n");
      return {
        content: raw,
        rawBytes: Buffer.byteLength(raw, "utf8"),
        reducedBytes: Buffer.byteLength(raw, "utf8"),
        meta: { backgrounded: true, jobId: record.id, stdout: stdoutLog.content, stderr: stderrLog.content },
      };
    } finally {
      ctx.signal?.removeEventListener("abort", onAbort);
    }
  } finally {
    jobs.close();
  }
}
