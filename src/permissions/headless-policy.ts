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
 *     auto mode approves reads because a person watches the session; print
 *     mode runs unwatched, where a prompt injection could read a key and send
 *     it out with web_fetch, or write ~/.ssh/authorized_keys and keep access.
 *     Broad allow rules and PermissionRequest hooks don't approve them.
 *  6. Calls that ask in every mode (permissions/mode-policy.ts
 *     alwaysAskReason): writes to persistent/credential locations (shell
 *     startup files, git hooks, cron/launchd/systemd units, autostart entries,
 *     Autopilot's config, credentials) including bash redirection/tee/cp/mv/
 *     ln/sed -i/dd, downloads piped into a shell (curl|wget | sh), and
 *     private-network or cloud-metadata fetches are denied unless a config
 *     "allow" rule names that exact command, path or URL. Broad allow rules
 *     and PermissionRequest hooks don't approve them; --dangerously-allow-all
 *     does, as for credentials.
 *  7. A PermissionRequest hook may approve or deny.
 *  8. Interactive mode's own answer: approved unless it would ask a person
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
import { AUTO_ALLOW, alwaysAskReason, decidePermission } from "./mode-policy.js";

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
export type HeadlessDecisionReason = "irreversible" | "git_write" | "allow_all" | "config_rule" | "credentials" | "always_ask" | "hook" | "mode" | "no_one_to_ask";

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

/**
 * True when a config "allow" rule names exactly this always-ask call: the
 * exact bash command, the raw or resolved path/output, or the raw URL.
 */
function exactAlwaysAskRuleAllows(
  req: PermissionRequest,
  rules: Record<string, PermissionRules> | undefined,
  cwd: string,
): boolean {
  const toolRules = rules?.[req.tool.name];
  if (!toolRules) return false;
  const allowed = new Set(
    Object.entries(toolRules)
      .filter(([, rule]) => (rule as PermissionRule) === "allow")
      .map(([pattern]) => pattern.trim().replace(/\s+/g, " ")),
  );
  if (allowed.size === 0) return false;
  const candidates: string[] = [];
  const { args } = req;
  if (req.tool.name === "bash" && typeof args.command === "string") {
    candidates.push(args.command.trim().replace(/\s+/g, " "));
  }
  if (typeof args.path === "string") {
    candidates.push(args.path);
    candidates.push(resolve(cwd, expandHome(args.path)));
  }
  if (req.tool.name === "changelog_image" && typeof args.output === "string") {
    candidates.push(args.output);
    candidates.push(resolve(cwd, expandHome(args.output)));
  }
  if ((req.tool.name === "web_fetch" || req.tool.name === "browser_fetch") && typeof args.url === "string") {
    candidates.push(args.url);
  }
  return candidates.some((c) => allowed.has(c));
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

  const forced = alwaysAskReason(req);
  if (forced !== null) {
    if (exactAlwaysAskRuleAllows(req, opts.rules, opts.cwd)) return { decision: AUTO_ALLOW, reason: "config_rule" };
    return {
      decision: deny(`Permission denied: this call ${forced}, and print mode asks a person about it in every mode (auto included). ${HEADLESS_DENIAL_ADVICE}`),
      reason: "always_ask",
      notice: `[permission denied: ${shown} — ${forced}. Print mode asks a person about this in every mode (auto included); allow exactly this with a config.json rule or --dangerously-allow-all]`,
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
