/**
 * Git write commands and PR creation in a headless run.
 *
 * A headless run started with an empty prompt once inferred a task from the
 * dirty worktree, committed, pushed and opened a PR. Unless the user passes
 * --allow-git-write, these actions are denied (permissions/headless-policy.ts).
 */

import type { PermissionRequest } from "../tools/executor.js";
import { simpleCommands } from "./shell-commands.js";
import { ghApiWrite, interpreterEval, SHELLS } from "./destructive.js";

/** Git global options before the subcommand that take a separate value. */
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
]);

const GIT_WRITE_SUBCOMMANDS = new Set(["commit", "push", "merge", "rebase", "cherry-pick", "revert", "tag", "am", "update-ref"]);
/** Subcommands whose --abort/--quit forms are not writes. --continue/--skip do write (they commit or move on). */
const GIT_NOOP_CAPABLE = new Set(["merge", "rebase", "cherry-pick", "revert"]);
const GIT_NOOP_FLAGS = new Set(["--abort", "--quit"]);

/** gh flags that take a separate value, so the loop below skips the value too. */
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "-h", "--hostname"]);

/** Index of the first non-flag argument at or after `from`, skipping gh flags and their values. */
function skipGhFlags(argv: string[], from: number): number {
  let i = from;
  while (i < argv.length && argv[i]!.startsWith("-")) {
    i += !argv[i]!.includes("=") && GH_VALUE_FLAGS.has(argv[i]!) ? 2 : 1;
  }
  return i;
}

/** The subcommand a git invocation runs, skipping global options (`-C dir`, `-c k=v`, …). */
function gitSubcommand(argv: string[]): { sub: string; rest: string[] } | null {
  let i = 1;
  while (i < argv.length && argv[i]!.startsWith("-")) {
    i += GIT_GLOBAL_VALUE_OPTIONS.has(argv[i]!) ? 2 : 1;
  }
  const sub = argv[i];
  return sub === undefined ? null : { sub, rest: argv.slice(i + 1) };
}

/**
 * `git update-ref --verify` only checks a ref exists; any other call moves or
 * deletes one (`-d` deletes). Only the deleting forms are writes here: a
 * plain `update-ref refs/x SHA` is how scripts set a ref and is covered by
 * the destructive classifier when it would lose data.
 */
function isUpdateRefWrite(args: string[]): boolean {
  if (args.some((x) => x === "-d" || x === "--delete")) return true;
  return !args.some((x) => x === "--verify");
}

const DECODER = /^(?:base64|base32|base58|basenc|xxd|hexdump|uudecode|rot13|gunzip|zcat|bunzip2|unxz)$/i;

/**
 * The git write or PR action a call performs, or null when it is read-only or unrelated.
 *
 * Hidden wrappers count too: a command run inside an interpreter
 * (`python3 -c …`, `node -e …`), a shell fed a script (`echo … | sh`, `bash <<EOF`),
 * decoded text (`base64 -d`), a command name built from variables (`git$IFScommit`),
 * or a script whose text can't be read. Those return a reason naming the wrapper
 * (`python3 -c`, `sh -c`, `piped to a shell`, …): headless runs deny them unless
 * --allow-git-write or --dangerously-allow-all.
 */
export function gitWriteAction(req: Pick<PermissionRequest, "tool" | "args">): string | null {
  if (req.tool.name === "github_create_pr") return "github_create_pr";
  if (req.tool.name !== "bash" && req.tool.name !== "job_start") return null;
  const command = req.args.command;
  if (typeof command !== "string" || command.length === 0) return null;
  for (const cmd of simpleCommands(command)) {
    const argv = cmd.argv;
    if (argv.length === 0) continue;
    const name = cmd.name;
    const dynamic = /\$[A-Za-z_{(@*#?!0-9-`]/.test(argv[0]!);
    if (dynamic) return `unreadable command (${argv[0]})`;
    // A shell's `-c` script is read the same way (`bash -c "git push"` is `git push`).
    if (name === "git") {
      const g = gitSubcommand(argv);
      if (!g) continue;
      if (g.sub === "reset") {
        if (g.rest.includes("--hard")) return "git reset --hard";
        continue;
      }
      if (g.sub === "update-ref") {
        if (isUpdateRefWrite(g.rest)) return "git update-ref";
        continue;
      }
      if (GIT_WRITE_SUBCOMMANDS.has(g.sub)) {
        if (GIT_NOOP_CAPABLE.has(g.sub) && g.rest.some((r) => GIT_NOOP_FLAGS.has(r))) continue;
        if (g.sub === "tag" && (g.rest.length === 0 || g.rest.some((r) => r === "-l" || r === "--list" || r.startsWith("--list=")))) continue;
        return `git ${g.sub}`;
      }
      continue;
    }
    if (name === "gh") {
      const pr = skipGhFlags(argv, 1);
      if (argv[pr] === "pr" && argv[skipGhFlags(argv, pr + 1)] === "create") return "gh pr create";
      if (argv[pr] === "pr" && argv[skipGhFlags(argv, pr + 1)] === "merge") return "gh pr merge";
      if (argv[pr] === "api" && ghApiWrite(argv.slice(pr + 1))) return "gh api (write)";
    }
    if (SHELLS.has(name)) {
      const c = argv.findIndex((x) => /^-[a-zA-Z]*c[A-Za-z]*$/.test(x) || x === "--command");
      if (c >= 0) {
        // Read the script the shell would run: `bash -c "git push"` is `git push`.
        const inner = argv[c + 1] ?? "";
        const nested = gitWriteAction({ tool: req.tool, args: { command: inner } });
        if (nested) return nested;
        continue;
      }
      // A shell reading its script from a pipe or here-document: the script text is not visible.
      if (argv.length === 1 && (cmd.pipedFrom || cmd.redirects.some((r) => r.op === "<<" || r.op === "<<-" || r.op === "<<<"))) return "script piped to a shell";
      continue;
    }
    if (interpreterEval(name, argv.slice(1))) return `${name} -c/-e (code cannot be read)`;
    if (DECODER.test(name) && argv.slice(1).some((x) => /^-[a-zA-Z]*[drR]$|^--(?:decode|reverse|unhex)$/.test(x))) return "base64 -d (decoded text)";
  }
  return null;
}
