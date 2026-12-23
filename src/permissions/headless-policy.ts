/**
 * Print mode's permission policy: the interactive TUI's, with no one to ask.
 *
 * Interactive mode starts in `auto` (or `edit` when the modes feature flag
 * is on, mode.ts startMode). Print mode copies what that mode decides on its
 * own (permissions/mode-policy.ts): whatever it approves without asking is
 * approved here too, and the executor takes recovery points before approved
 * recoverable file and git actions exactly as it does for the TUI. Whatever
 * it would stop and ask a person about is denied, because no one can answer.
 *
 * In order:
 *  1. Irreversible actions (permissions/guardrails.ts): a PermissionRequest
 *     hook may deny; otherwise only a config rule naming that exact action
 *     allows them. --dangerously-allow-all and broad rules never do.
 *  2. Git write commands and PR creation (permissions/git-write.ts: commit,
 *     push, merge, rebase, cherry-pick, revert, tag, am, reset --hard,
 *     gh pr create, github_create_pr) are denied unless --allow-git-write or
 *     --dangerously-allow-all is set; broad config rules don't allow them.
 *     Read-only git commands are not affected.
 *  3. --dangerously-allow-all approves everything else, as before.
 *  4. A config rule: "deny" denies, "allow" approves (except step 5), "ask"
 *     means a person decides (step 7).
 *  5. Reads and writes of credentials (util/sensitive-paths.ts: ~/.ssh,
 *     ~/.aws, Autopilot's config, .env files, /proc/<pid>/environ, …) are
 *     denied unless a config "allow" rule names that exact path. Interactive
 *     auto mode approves them because a person watches the session; print
 *     mode runs unwatched, where a prompt injection could read a key and send
 *     it out with web_fetch, or write ~/.ssh/authorized_keys and keep access.
 *     Broad allow rules and PermissionRequest hooks don't approve them.
 *     Bash commands that write a credentials location, shell startup file,
 *     git hook, scheduler entry or Autopilot's config, run a downloaded
 *     script, or fetch a private-network address (other sensitive calls) are
 *     held to the same standard: an exact rule names that command, URL or
 *     path.
 *  6. A PermissionRequest hook may approve or deny.
 *  7. Interactive mode's own answer: approved unless it would ask a person
 *     (an "ask" rule, a PreToolUse hook answering "ask", or `edit` mode's
 *     prompt), which is denied.
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import type { PermissionRule, PermissionRules } from "../config.js";
import type { Mode } from "../mode.js";
import { matchPermissionRule } from "../permissions-evaluator.js";
import { permissionFromHook, toPermissionResult, type PermissionDecisionResult, type PermissionRequest } from "../tools/executor.js";
import { unattendedDestructiveDecision } from "./guardrails.js";
import { gitWriteAction } from "./git-write.js";
import { AUTO_ALLOW, decidePermission } from "./mode-policy.js";

export interface HeadlessPermissionOptions {
  /** --dangerously-allow-all */
  allowAll: boolean;
  /** --allow-git-write: allow git write commands and PR creation in this headless run. */
  allowGitWrite?: boolean;
  /** config.json `permissions` */
  rules?: Record<string, PermissionRules>;
  cwd: string;
  /** The mode an interactive session would start in (mode.ts startMode). */
  mode: Mode;
}

/** Why a call was decided the way it was. */
export type HeadlessDecisionReason = "irreversible" | "git_write" | "allow_all" | "config_rule" | "credentials" | "sensitive" | "hook" | "mode" | "no_one_to_ask";

export interface HeadlessDecision {
  decision: PermissionDecisionResult;
  reason: HeadlessDecisionReason;
  /** A line for stderr / the stream-json event, when the host should say something. */
  notice?: string;
}

/** What the model hears after a denial in a headless run. */
export const HEADLESS_DENIAL_ADVICE =
  "No one can approve it in this headless run: do not retry it or ask for permission; do the task another way, or finish and report what's left.";

function deny(message: string): PermissionDecisionResult {
  return { decision: "deny", scope: "once", message };
}

interface CredentialTarget {
  access: "read" | "write";
  path: string;
}

/**
 * The credentials path a call reads or writes, from the reason its tool gave
 * (util/sensitive-paths.ts readsCredentials / writesCredentials): `path`, the
 * cwd for a search without one, or `output` for a tool that saves a file there.
 */
function credentialTarget(req: PermissionRequest, cwd: string): CredentialTarget | null {
  const reason = req.sensitiveReason ?? "";
  const { args } = req;
  if (reason.startsWith("reads ")) {
    const path = typeof args.path === "string" ? args.path : req.tool.name === "grep" ? cwd : null;
    return path === null ? null : { access: "read", path: resolve(cwd, expandHome(path)) };
  }
  if (reason.startsWith("writes ")) {
    const path = typeof args.path === "string" ? args.path : typeof args.output === "string" ? args.output : null;
    return path === null ? null : { access: "write", path: resolve(cwd, expandHome(path)) };
  }
  return null;
}

function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path;
}

/** True when a config "allow" rule for this tool names exactly this path (no globs or prefixes). */
function exactPathRuleAllows(toolName: string, target: string, rules: Record<string, PermissionRules> | undefined, cwd: string): boolean {
  const toolRules = rules?.[toolName];
  if (!toolRules) return false;
  return Object.entries(toolRules).some(
    ([pattern, rule]) => (rule as PermissionRule) === "allow" && resolve(cwd, expandHome(pattern.trim())) === target,
  );
}

/** Collapse whitespace, the way a bash allow rule names a command. */
function normalizeCommand(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

/** What this call acts on, for an exact-rule comparison: its command, URL or path. */
function sensitiveTarget(req: PermissionRequest, cwd: string): string | null {
  const { args } = req;
  if (typeof args.command === "string") return normalizeCommand(args.command);
  if (typeof args.url === "string") return args.url.trim();
  if (typeof args.path === "string") return resolve(cwd, expandHome(args.path));
  if (typeof args.output === "string") return resolve(cwd, expandHome(args.output));
  return null;
}

/**
 * True when a config "allow" rule for this tool names exactly this command,
 * URL or path — no globs, prefixes or wildcards.
 */
function exactSensitiveRuleAllows(req: PermissionRequest, rules: Record<string, PermissionRules> | undefined, cwd: string): boolean {
  const toolRules = rules?.[req.tool.name];
  const target = sensitiveTarget(req, cwd);
  if (!toolRules || target === null) return false;
  const isBash = typeof req.args.command === "string";
  const isPath = typeof req.args.path === "string" || typeof req.args.output === "string";
  return Object.entries(toolRules).some(([pattern, rule]) => {
    if ((rule as PermissionRule) !== "allow") return false;
    if (isBash) return normalizeCommand(pattern) === target;
    if (isPath) return resolve(cwd, expandHome(pattern.trim())) === target;
    return pattern.trim() === target;
  });
}

/** A rule to suggest for allowing this sensitive call unattended. */
function exactSensitiveRuleExample(req: PermissionRequest): string {
  const { args } = req;
  const target =
    typeof args.command === "string"
      ? normalizeCommand(args.command)
      : typeof args.url === "string"
        ? args.url.trim()
        : typeof args.path === "string"
          ? args.path
          : typeof args.output === "string"
            ? args.output
            : "";
  return `"permissions": { ${JSON.stringify(req.tool.name)}: { ${JSON.stringify(target)}: "allow" } }`;
}

export async function decideHeadlessPermission(req: PermissionRequest, opts: HeadlessPermissionOptions): Promise<HeadlessDecision> {
  const { tool, args } = req;
  const shown = `${tool.name}(${JSON.stringify(args)})`;

  if (req.destructive) {
    const fromHook = await permissionFromHook(req, "edit");
    if (fromHook?.decision === "deny") {
      return { decision: fromHook, reason: "hook", notice: `[permission denied by a PermissionRequest hook: ${tool.name}]` };
    }
    const { decision, message } = unattendedDestructiveDecision(req, opts.rules, opts.cwd);
    return { decision, reason: "irreversible", notice: message };
  }

  if (!opts.allowGitWrite && !opts.allowAll) {
    const action = gitWriteAction(req);
    if (action !== null) {
      return {
        decision: deny(
          `Permission denied: ${action} writes to git or opens a PR, and headless runs don't do that unless started with --allow-git-write. ${HEADLESS_DENIAL_ADVICE}`,
        ),
        reason: "git_write",
        notice: `[permission denied: ${shown} — headless runs don't run ${action} unless started with --allow-git-write]`,
      };
    }
  }

  if (opts.allowAll) return { decision: AUTO_ALLOW, reason: "allow_all" };

  const rule = opts.rules ? matchPermissionRule({ tool: tool.name, args, cwd: opts.cwd }, opts.rules) : null;
  if (rule === "deny") {
    return {
      decision: deny(`Permission denied by a permission rule in the user's config.json. ${HEADLESS_DENIAL_ADVICE}`),
      reason: "config_rule",
      notice: `[permission denied by config rule: ${shown}]`,
    };
  }

  const credentials = credentialTarget(req, opts.cwd);
  if (credentials !== null) {
    if (exactPathRuleAllows(tool.name, credentials.path, opts.rules, opts.cwd)) return { decision: AUTO_ALLOW, reason: "config_rule" };
    const verb = credentials.access === "read" ? "reads" : "writes";
    return {
      decision: deny(`Permission denied: this ${req.sensitiveReason}, and print mode ${verb} credentials only when a config rule names the exact path. ${HEADLESS_DENIAL_ADVICE}`),
      reason: "credentials",
      notice: `[permission denied: ${shown} ${req.sensitiveReason}. Print mode doesn't ${credentials.access} credentials without a config.json rule naming the exact path, e.g. "permissions": { ${JSON.stringify(tool.name)}: { ${JSON.stringify(credentials.path)}: "allow" } }, or --dangerously-allow-all]`,
    };
  }

  // Any other sensitive call — a bash command that writes a startup file, a
  // git hook or a scheduler entry, pipes a download into a shell, or a fetch
  // of a private-network address — runs only when a config rule names exactly
  // this command, URL or path. Broad rules and hooks don't allow it (ENG-418).
  if (req.sensitiveReason) {
    if (exactSensitiveRuleAllows(req, opts.rules, opts.cwd)) return { decision: AUTO_ALLOW, reason: "config_rule" };
    return {
      decision: deny(`Permission denied: this ${req.sensitiveReason}, and print mode runs it only when a config rule names the exact action. ${HEADLESS_DENIAL_ADVICE}`),
      reason: "sensitive",
      notice: `[permission denied: ${shown} — this ${req.sensitiveReason}. Print mode doesn't run a sensitive call without a config.json rule naming the exact action, e.g. ${exactSensitiveRuleExample(req)}, or --dangerously-allow-all]`,
    };
  }

  if (rule === "allow") return { decision: AUTO_ALLOW, reason: "config_rule" };

  const fromHook = await permissionFromHook(req, "edit");
  if (fromHook) {
    return {
      decision: fromHook,
      reason: "hook",
      ...(fromHook.decision === "deny" ? { notice: `[permission denied by a PermissionRequest hook: ${tool.name}]` } : {}),
    };
  }

  const why = rule === "ask" ? "a config rule says to ask" : req.hookAsked ? "a PreToolUse hook asked for a person" : null;
  if (why === null) {
    const outcome = decidePermission(req, opts.mode);
    if (outcome.kind === "resolve") return { decision: toPermissionResult(outcome.decision), reason: "mode" };
  }
  const because = why ?? `interactive ${opts.mode} mode asks before this`;
  return {
    decision: deny(`Permission denied: ${because}. ${HEADLESS_DENIAL_ADVICE}`),
    reason: "no_one_to_ask",
    notice: `[permission denied: ${shown} — ${because} and no one can answer in print mode. Allow it with a config.json permission rule or --dangerously-allow-all]`,
  };
}
