/**
 * Git write commands and PR creation in a headless run.
 *
 * A headless run started with an empty prompt once inferred a task from the
 * dirty worktree, committed, pushed and opened a PR. Unless the user passes
 * --allow-git-write, these actions are denied (permissions/headless-policy.ts).
 */

import type { PermissionRequest } from "../tools/executor.js";
import { simpleCommands } from "./shell-commands.js";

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

const GIT_WRITE_SUBCOMMANDS = new Set(["commit", "push", "merge", "rebase", "cherry-pick", "revert", "tag", "am"]);
/** Subcommands whose --abort/--continue/--skip/--quit forms are not writes. */
const GIT_NOOP_CAPABLE = new Set(["merge", "rebase", "cherry-pick", "revert"]);
const GIT_NOOP_FLAGS = new Set(["--abort", "--continue", "--skip", "--quit"]);

/** The git write or PR action a call performs, or null when it is read-only or unrelated. */
export function gitWriteAction(req: Pick<PermissionRequest, "tool" | "args">): string | null {
  if (req.tool.name === "github_create_pr") return "github_create_pr";
  if (req.tool.name !== "bash" && req.tool.name !== "job_start") return null;
  const command = req.args.command;
  if (typeof command !== "string" || command.length === 0) return null;
  for (const cmd of simpleCommands(command)) {
    const argv = cmd.argv;
    if (cmd.name === "git") {
      let i = 1;
      while (i < argv.length && argv[i]!.startsWith("-")) {
        i += GIT_GLOBAL_VALUE_OPTIONS.has(argv[i]!) ? 2 : 1;
      }
      const sub = argv[i];
      if (sub === undefined) continue;
      const rest = argv.slice(i + 1);
      if (sub === "reset") {
        if (rest.includes("--hard")) return "git reset --hard";
        continue;
      }
      if (GIT_WRITE_SUBCOMMANDS.has(sub)) {
        if (GIT_NOOP_CAPABLE.has(sub) && rest.some((r) => GIT_NOOP_FLAGS.has(r))) continue;
        if (sub === "tag" && (rest.length === 0 || rest.some((r) => r === "-l" || r === "--list" || r.startsWith("--list=")))) continue;
        return `git ${sub}`;
      }
      continue;
    }
    if (cmd.name === "gh" && argv[1] === "pr" && argv[2] === "create") return "gh pr create";
  }
  return null;
}
