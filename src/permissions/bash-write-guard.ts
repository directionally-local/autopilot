/**
 * What a bash command would write or fetch that needs the user's permission
 * in every mode (auto included): persistent-write targets (credentials, shell
 * startup files, git hooks, cron/launchd/systemd units, Autopilot's config),
 * downloads piped into a shell, scheduler/service changes, and private-network
 * or cloud-metadata fetches.
 *
 * Best-effort like shell-commands.ts: it reads the command the way a shell
 * would split it and errs on the side of asking.
 */
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { simpleCommands, type SimpleCommand } from "./shell-commands.js";
import { sensitiveWritePathReason } from "../util/sensitive-paths.js";
import { describeNonPublic, isLoopbackTarget, resolveNetworkTarget } from "../util/network-target.js";

const SHELL_INTERPRETERS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish",
  "python", "python3", "node", "perl", "ruby", "php", "source", ".",
]);

const WRITE_REDIRECT_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);

const SKIP_TARGETS = new Set(["", "-", "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero"]);

const FETCH_COMMANDS = new Set(["curl", "wget", "http", "https", "fetch", "nc", "ncat", "netcat", "telnet"]);

const METADATA_HOSTS = new Set([
  "metadata.google.internal", "metadata.goog", "metadata", "instance-data",
  "metadata.azure.internal", "metadata.tencentyun.com", "100.100.100.200", "fd00:ec2::254",
]);

const HOSTLIKE_URL = /^(localhost|\[[0-9a-fA-F:]+\]|\d+\.\d+\.\d+\.\d+|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)(:\d+)?([\/?#].*)?$/;

const SYSTEMCTL_READONLY = new Set([
  "status", "show", "cat", "list-units", "list-unit-files", "list-timers", "list-sockets",
  "list-jobs", "list-dependencies", "list-machines", "is-active", "is-enabled", "is-failed",
  "is-system-running", "show-environment", "help",
]);

const LAUNCHCTL_READONLY = new Set(["list", "print", "print-disabled", "blame", "version", "help"]);

/** Non-option arguments, skipping the value of each option in `valueOpts`. */
function positionalArgs(args: string[], valueOpts: string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (valueOpts.includes(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-") && a !== "-") continue;
    out.push(a);
  }
  return out;
}

/** Expand a leading ~, $HOME or ${HOME} and resolve against cwd. */
function resolveTarget(target: string, cwd: string): string {
  const home = homedir();
  let t = target;
  if (t === "~") t = home;
  else if (t.startsWith("~/")) t = resolve(home, t.slice(2));
  else if (t === "$HOME" || t === "${HOME}") t = home;
  else if (t.startsWith("$HOME/")) t = resolve(home, t.slice(6));
  else if (t.startsWith("${HOME}/")) t = resolve(home, t.slice(8));
  return resolve(cwd, t);
}

/** Every path this simple command writes, as written. */
function writeTargets(cmd: SimpleCommand, cwd: string): string[] {
  const targets: string[] = [];
  for (const r of cmd.redirects) {
    if (WRITE_REDIRECT_OPS.has(r.op)) targets.push(r.target);
  }
  const args = cmd.argv.slice(1);
  switch (cmd.name) {
    case "tee":
      for (const a of args) {
        if (a !== "-" && !a.startsWith("-")) targets.push(a);
      }
      break;
    case "cp":
    case "mv":
    case "install":
    case "rsync": {
      let targetDir: string | null = null;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-t" || a === "--target-directory") {
          targetDir = args[i + 1] ?? null;
          break;
        }
        if (a.startsWith("--target-directory=")) {
          targetDir = a.slice("--target-directory=".length);
          break;
        }
        if (a.startsWith("-t") && a.length > 2 && !a.startsWith("--")) {
          targetDir = a.slice(2);
          break;
        }
      }
      const isInstallDir = cmd.name === "install" && args.some((a) => a === "-d" || a === "--directory" || /^-[A-Za-z]*d/.test(a));
      if (isInstallDir) {
        for (const p of positionalArgs(args, ["-t", "--target-directory", "-m", "-o", "-g", "-S", "--mode", "--owner", "--group", "--suffix"])) {
          targets.push(p);
        }
      } else if (targetDir !== null) {
        targets.push(targetDir);
      } else {
        const pos = positionalArgs(args, ["-t", "--target-directory", "-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group"]);
        if (pos.length >= 2) targets.push(pos[pos.length - 1]!);
      }
      break;
    }
    case "ln": {
      const pos = positionalArgs(args, ["-t", "--target-directory", "-S", "--suffix"]);
      if (pos.length >= 2) targets.push(pos[pos.length - 1]!);
      else if (pos.length === 1) targets.push(join(cwd, basename(pos[0]!)));
      break;
    }
    case "sed": {
      const inPlace = args.some((a) => a === "-i" || a.startsWith("-i.") || a === "--in-place" || /^-[A-Za-z]*i/.test(a));
      if (!inPlace) break;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-e" || a === "-f") {
          i++;
          continue;
        }
        if (a === "--") {
          targets.push(...args.slice(i + 1));
          break;
        }
        if (a.startsWith("-") && a !== "-") continue;
        targets.push(a);
      }
      break;
    }
    case "dd":
      for (const a of args) {
        if (a.startsWith("of=")) targets.push(a.slice(3));
      }
      break;
  }
  return targets;
}

function crontabReadOnly(args: string[]): boolean {
  let hasList = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-l") {
      hasList = true;
      continue;
    }
    if (a === "-u") {
      i++;
      continue;
    }
    if (a.startsWith("-u") && a.length > 2) continue;
    return false;
  }
  return hasList;
}

/** Candidate URLs / host tokens a fetch command names. */
function urlCandidates(cmd: SimpleCommand): string[] {
  const out: string[] = [];
  const args = cmd.argv.slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(a)) out.push(a);
    if (a === "--url") {
      const v = args[i + 1];
      if (v) out.push(v);
    }
    if (a.startsWith("--url=")) out.push(a.slice("--url=".length));
    if (
      !a.startsWith("-") &&
      !/\s/.test(a) &&
      !a.includes("=") &&
      !/^[@<>]/.test(a) &&
      HOSTLIKE_URL.test(a)
    ) {
      out.push(`http://${a}`);
    }
  }
  return out;
}

function candidateHost(candidate: string): string {
  try {
    return new URL(candidate).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    const raw = candidate.trim().toLowerCase().replace(/^\[|\]$/g, "");
    // Strip a :port only for a non-IPv6 host.
    return raw.includes(":") && raw.indexOf(":") !== raw.lastIndexOf(":") ? raw : raw.replace(/:\d+$/, "");
  }
}

export async function bashSensitiveReason(command: string, cwd: string): Promise<string | null> {
  // Download piped into a shell through process/command substitution.
  const subst = /(?:^|[;&|(]\s*|\s)(sh|bash|zsh|dash|ksh|fish|source|\.)\s+(?:-[a-zA-Z]*c\s+)?["']?(?:<\(|\$\()\s*(curl|wget)\b/.exec(command);
  if (subst) return `pipes a download into a shell (${subst[2]} | ${subst[1]})`;
  const evalMatch = /\beval\s+["']?\$\(\s*(curl|wget)\b/.exec(command);
  if (evalMatch) return `pipes a download into a shell (${evalMatch[1]} | eval)`;

  for (const cmd of simpleCommands(command)) {
    // a) Download piped into a shell or interpreter.
    if (SHELL_INTERPRETERS.has(cmd.name)) {
      let p = cmd.pipedFrom;
      while (p) {
        if (p.name === "curl" || p.name === "wget") {
          return `pipes a download into a shell (${p.name} | ${cmd.name})`;
        }
        p = p.pipedFrom;
      }
    }

    // b) Writes to persistent / credential locations.
    for (const target of writeTargets(cmd, cwd)) {
      if (SKIP_TARGETS.has(target)) continue;
      const resolved = resolveTarget(target, cwd);
      const reason = sensitiveWritePathReason(resolved);
      if (reason) return `writes ${reason}`;
    }

    // c) Scheduler and service commands.
    if (cmd.name === "crontab") {
      if (!crontabReadOnly(cmd.argv.slice(1))) return "edits the user's crontab";
    } else if (cmd.name === "launchctl") {
      const sub = cmd.argv.slice(1).find((a) => !a.startsWith("-"));
      if (sub !== undefined && !LAUNCHCTL_READONLY.has(sub)) return `changes launchd services (launchctl ${sub})`;
    } else if (cmd.name === "systemctl") {
      const args = cmd.argv.slice(1);
      let sub: string | undefined;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (
          a === "-t" || a === "--type" || a === "-p" || a === "--property" ||
          a === "--state" || a === "-H" || a === "--host" || a === "-M" || a === "--machine"
        ) {
          i++;
          continue;
        }
        if (a.startsWith("-")) continue;
        sub = a;
        break;
      }
      if (sub !== undefined && !SYSTEMCTL_READONLY.has(sub)) return `changes systemd units (systemctl ${sub})`;
    }

    // d) Private-network / cloud-metadata fetches.
    if (FETCH_COMMANDS.has(cmd.name)) {
      const candidates = urlCandidates(cmd);
      for (const candidate of candidates) {
        const host = candidateHost(candidate);
        if (METADATA_HOSTS.has(host)) return `fetches a cloud metadata address (${host})`;
      }
      for (const a of cmd.argv.slice(1)) {
        if (a.startsWith("-")) continue;
        const raw = a.trim().toLowerCase().replace(/^\[|\]$/g, "");
        if (METADATA_HOSTS.has(raw)) return `fetches a cloud metadata address (${raw})`;
      }
      for (const candidate of candidates) {
        try {
          const t = await resolveNetworkTarget(candidate, "bash");
          if (t.nonPublic) {
            if (isLoopbackTarget(t)) continue;
            return `fetches ${describeNonPublic(t)}`;
          }
        } catch {
          // Not a parseable URL: nothing to classify.
        }
      }
    }
  }
  return null;
}
