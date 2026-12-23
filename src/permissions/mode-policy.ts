/**
 * What each permission mode decides on its own, before anyone is asked.
 * Shared by the interactive TUI (ui/use-permission-controller.ts) and print
 * mode (permissions/headless-policy.ts), so both follow one policy.
 *
 * Auto approves ordinary calls without asking, but calls that write
 * persistent/credential locations, pipe a download into a shell, or fetch
 * private-network addresses ask in every mode (auto included).
 */

import type { PermissionDecision, PermissionDecisionResult, PermissionRequest } from "../tools/executor.js";
import { isBlockedInPlanMode, isReadOnlyBash, type Mode } from "../mode.js";
import type { PermissionRules } from "../config.js";

/** Pre-built typed decisions for the two auto-resolve paths so we don't
 *  recreate them on every call. M2.2 — see `PermissionDecisionResult`. */
export const AUTO_ALLOW: PermissionDecisionResult = { decision: "allow", scope: "once" };
export const AUTO_DENY: PermissionDecisionResult = { decision: "deny", scope: "once" };

export type PermissionOutcome =
  | { kind: "resolve"; decision: PermissionDecision }
  | { kind: "prompt" }
  | { kind: "plan_blocked"; toolName: string };

export interface DecidePermissionOptions {
  /**
   * When the active mode is "plan" and the requested tool is blocked, the
   * default is to emit a "plan mode blocked" event and deny. If this flag
   * is true and the blocked tool is `bash`, prompt the user instead. This
   * preserves the pre-refactor asymmetry between the init-turn and
   * main-turn call sites in `app.tsx` (the init-turn path allowed
   * one-shot bash prompts while in plan mode; the main-turn path did
   * not).
   */
  promptOnBlockedBash?: boolean;
  /**
   * The config's permission rules (config.json `permissions`). Consulted for
   * an irreversible call: a rule naming that exact action allows it without a
   * prompt, the same way headless runs and dl server sessions do
   * (permissions/guardrails.ts). Globs and broad patterns never count.
   */
  rules?: Record<string, PermissionRules>;
  /** Where relative paths in `args` resolve. Defaults to process.cwd(). */
  cwd?: string;
}

/**
 * True when `url` names a loopback host literally: localhost, *.localhost,
 * 127.x.x.x, ::1 (including the expanded and IPv4-mapped spellings). A name
 * that merely resolves to loopback (mysite.local) is not matched; it stays
 * conservative and asks.
 */
export function isLoopbackUrl(url: unknown): boolean {
  let hostname: string;
  try {
    hostname = new URL(String(url)).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return false;
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname === "::1" || hostname === "0:0:0:0:0:0:0:1") return true;
  if (/^127(\.\d{1,3}){3}$/.test(hostname)) return true;
  // IPv4-mapped loopback, dotted or as WHATWG URL normalizes it (::ffff:7f00:1).
  if (/^::ffff:127(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(hostname)) return true;
  return false;
}

/**
 * The reason a call must ask the user in every mode (auto included), or null
 * when auto mode may approve it. Writes to persistent/credential locations,
 * downloads piped into a shell and private-network fetches always ask; any
 * other sensitive bash call asks too, while a plain "reads ..." reason stays
 * as it was. A web_fetch/browser_fetch to a loopback literal or localhost name
 * is allowed from auto mode.
 */
export function alwaysAskReason(req: PermissionRequest): string | null {
  if (!req.sensitiveReason) return null;
  if (
    req.sensitiveReason.startsWith("writes ") ||
    req.sensitiveReason.startsWith("fetches ") ||
    req.sensitiveReason.startsWith("pipes ")
  ) {
    if (
      req.sensitiveReason.startsWith("fetches ") &&
      (req.tool.name === "web_fetch" || req.tool.name === "browser_fetch") &&
      isLoopbackUrl(req.args.url)
    ) {
      return null;
    }
    return req.sensitiveReason;
  }
  if (req.tool.name === "bash") return req.sensitiveReason;
  return null;
}

export function decidePermission(
  req: PermissionRequest,
  mode: Mode,
  opts: DecidePermissionOptions = {},
): PermissionOutcome {
  if (mode === "auto") {
    if (alwaysAskReason(req) !== null) return { kind: "prompt" };
    return { kind: "resolve", decision: AUTO_ALLOW };
  }
  if (mode === "plan" && isBlockedInPlanMode(req.tool.name)) {
    if (
      req.tool.name === "bash" &&
      typeof req.args.command === "string" &&
      isReadOnlyBash(req.args.command)
    ) {
      return { kind: "resolve", decision: AUTO_ALLOW };
    }
    if (req.tool.name === "bash" && opts.promptOnBlockedBash) {
      return { kind: "prompt" };
    }
    return { kind: "plan_blocked", toolName: req.tool.name };
  }
  return { kind: "prompt" };
}

