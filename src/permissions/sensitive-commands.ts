/**
 * Bash commands that write where a prompt injection could persist, or that
 * run a freshly downloaded script (ENG-418).
 *
 * In auto mode the bash tool otherwise runs every command unprompted. These
 * writes survive the session and run again outside Autopilot: a line appended
 * to a shell startup file, a git hook, a cron job, a launchd or systemd unit,
 * a write into a credentials location (including Autopilot's own config), or
 * `curl … | sh`. A command that does any of these is flagged with a reason the
 * permission layer asks about in every mode, the same way a credentials read
 * or write already does.
 *
 * The command is read with the same shell parser the destructive-action
 * classifier uses (permissions/shell-commands.ts), so wrappers (`sudo tee`,
 * `bash -c '…'`), pipes and redirections are seen the way the shell runs
 * them. This is a best-effort reading for asking the right question, not a
 * sandbox: it errs on the side of finding a write.
 */

import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { sensitivePathReason, writesCredentials } from "../util/sensitive-paths.js";
import { simpleCommands, type SimpleCommand } from "./shell-commands.js";

/** Expand a leading ~, $HOME or ${HOME}; anything else is left to resolve(). */
function expandHome(p: string): string {
  const home = homedir();
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  if (p === "$HOME" || p === "${HOME}") return home;
  if (p.startsWith("$HOME/")) return join(home, p.slice(6));
  if (p.startsWith("${HOME}/")) return join(home, p.slice(8));
  return p;
}

/** The absolute path a shell word names, or null when it still depends on a variable or substitution. */
function absPath(word: string, cwd: string): string | null {
  const w = word.trim();
  if (!w) return null;
  if (/^(?:~|\$HOME|\$\{HOME\})(?:\/|$)/.test(w)) {
    const expanded = expandHome(w);
    return /\$|`/.test(expanded) ? null : resolve(expanded);
  }
  if (/[$`]/.test(w)) return null;
  return isAbsolute(w) ? resolve(w) : resolve(cwd, w);
}

// Shell startup files: appending to one runs the line in the next shell.
const HOME_STARTUP = /^\.(bashrc|bash_profile|bash_login|bash_logout|profile|zshenv|zprofile|zshrc|zlogin|zlogout|kshrc|cshrc|tcshrc|inputrc)$/;
const SYSTEM_STARTUP = new Set([
  "/etc/profile",
  "/etc/bash.bashrc",
  "/etc/bashrc",
  "/etc/zshrc",
  "/etc/zshenv",
  "/etc/zprofile",
  "/etc/zlogin",
  "/etc/csh.cshrc",
  "/etc/csh.login",
  "/etc/environment",
]);
const ETC_STARTUP_DIR = /^\/etc\/(?:profile\.d|bash_completion\.d)\//;
const GIT_HOOK = /(?:^|\/)\.git\/hooks(?:\/|$)/;
const CRON_PATH = /^\/(?:etc\/(?:crontab|anacrontab|cron\.[a-z]+\/)|var\/spool\/cron(?:\/|$)|var\/at\/tabs\/)/;
const LAUNCHD = /(?:^|\/)Library\/Launch(?:Agents|Daemons)(?:\/|$)/;
const SYSTEMD = /^(?:\/(?:etc|lib|usr\/lib|run)\/systemd\/|\/home\/[^/]+\/\.config\/systemd\/|\/root\/\.config\/systemd\/)/;

function configHome(): string {
  return (process.env.XDG_CONFIG_HOME || join(homedir(), ".config")).replace(/\\/g, "/");
}

/**
 * Why writing this absolute path is a persistence risk — a credentials
 * location, a shell startup file, a git hook, a cron entry, a launchd or
 * systemd unit — or null when it is not.
 */
export function sensitiveWriteTargetReason(absPath: string): string | null {
  const cred = sensitivePathReason(absPath);
  if (cred) return writesCredentials(cred);
  const p = absPath.replace(/\\/g, "/");
  const name = basename(p);
  const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
  const startup = HOME_STARTUP.test(name) && (p === `${home}/${name}` || p.startsWith("/etc/"));
  if (startup || SYSTEM_STARTUP.has(p) || ETC_STARTUP_DIR.test(p) || p.startsWith(`${configHome()}/fish/`)) {
    return `writes a shell startup file (${p})`;
  }
  if (GIT_HOOK.test(p)) return `writes a git hook (${p})`;
  if (CRON_PATH.test(p)) return `writes a cron job (${p})`;
  if (LAUNCHD.test(p)) return `writes a launchd unit (${p})`;
  if (SYSTEMD.test(p) || p.startsWith(`${configHome()}/systemd/`)) return `writes a systemd unit (${p})`;
  return null;
}

/** Positional arguments, skipping options and the value of each option in `valueOpts`. */
function positionals(args: string[], valueOpts: readonly string[]): string[] {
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

const COPY_VALUE_OPTS = ["-t", "--target-directory", "-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group", "--chmod", "--chown"];

/** Where cp / mv / ln / install / rsync write: the target directory, or the last operand. */
function copyDestination(args: string[]): string[] {
  let targetDir: string | null = null;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (a === "-t" || a === "--target-directory") {
      targetDir = args[++i] ?? targetDir;
      continue;
    }
    if (a.startsWith("--target-directory=")) {
      targetDir = a.slice("--target-directory=".length);
      continue;
    }
    if (a.startsWith("-") && a !== "-") {
      if (COPY_VALUE_OPTS.includes(a)) i++;
      continue;
    }
    pos.push(a);
  }
  if (targetDir) return [targetDir];
  return pos.length >= 2 ? [pos[pos.length - 1]!] : [];
}

const WRITE_REDIRECT_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<>", ">&"]);

/** The absolute paths one simple command writes (redirections and writer arguments). */
function writePaths(sc: SimpleCommand, dir: string): string[] {
  const raw: string[] = [];
  for (const r of sc.redirects) {
    if (!WRITE_REDIRECT_OPS.has(r.op)) continue;
    if (/^\d+$/.test(r.target)) continue; // 2>&1 duplicates a descriptor
    raw.push(r.target);
  }
  const args = sc.argv.slice(1);
  switch (sc.name) {
    case "tee":
      raw.push(...positionals(args, []));
      break;
    case "cp":
    case "mv":
    case "ln":
    case "install":
    case "rsync":
      raw.push(...copyDestination(args));
      break;
    case "dd":
      for (const a of args) if (a.startsWith("of=")) raw.push(a.slice(3));
      break;
    case "truncate":
      raw.push(...positionals(args, ["-s", "--size", "-r", "--reference"]));
      break;
    case "sed": {
      const inPlace = args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place="));
      if (!inPlace) break;
      const hasExpr = args.some((a) => a === "-e" || a.startsWith("--expression=") || a === "--expression" || a === "-f" || a.startsWith("--file=") || a === "--file" || /^-[a-zA-Z]*[ef]/.test(a));
      const pos = positionals(args, ["-e", "--expression", "-f", "--file"]);
      raw.push(...(hasExpr ? pos : pos.slice(1)));
      break;
    }
    case "curl": {
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-o" || a === "--output") {
          const v = args[++i];
          if (v && v !== "-") raw.push(v);
        } else if (a.startsWith("--output=")) {
          const v = a.slice("--output=".length);
          if (v && v !== "-") raw.push(v);
        } else if (/^-o./.test(a)) {
          const v = a.slice(2);
          if (v !== "-") raw.push(v);
        }
      }
      break;
    }
    case "wget": {
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-O" || a === "--output-document") {
          const v = args[++i];
          if (v && v !== "-") raw.push(v);
        } else if (a.startsWith("--output-document=")) {
          const v = a.slice("--output-document=".length);
          if (v && v !== "-") raw.push(v);
        } else if (/^-O./.test(a)) {
          const v = a.slice(2);
          if (v !== "-") raw.push(v);
        }
      }
      break;
    }
  }
  return raw.map((w) => absPath(w, dir)).filter((p): p is string => p !== null);
}

/** `crontab -l` only lists; any other form installs, edits or removes a crontab. */
function crontabWrites(args: string[]): boolean {
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-u" || a === "--user") {
      i++;
      continue;
    }
    if (a.startsWith("--user=")) continue;
    rest.push(a);
  }
  return !(rest.length === 1 && (rest[0] === "-l" || rest[0] === "--list"));
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);
const INTERPRETERS = new Set(["python", "python3", "node", "perl", "ruby"]);
const DOWNLOADERS = new Set(["curl", "wget"]);

/** The downloader feeding this command through a pipeline, if any (`curl … | base64 -d | sh`). */
function pipedDownloader(sc: SimpleCommand | undefined): string | null {
  let cur = sc;
  for (let guard = 0; cur && guard < 8; guard++) {
    if (DOWNLOADERS.has(cur.name)) return cur.name;
    cur = cur.pipedFrom;
  }
  return null;
}

/** A command substitution or process substitution word that runs curl/wget (`<(curl …)`, `$(wget …)`). */
function downloadSubstitution(arg: string): boolean {
  if (!/^(?:\$\(|<\(|`)/.test(arg)) return false;
  return /(?:^|[(<`\s])(?:curl|wget)\b/.test(arg);
}

/**
 * Why a bash command needs the user's permission in every mode, or null.
 *
 * Flags: writes to a credentials location, shell startup file, git hook,
 * cron entry, launchd/systemd unit, or Autopilot's own config (via
 * redirection, `tee`, `cp`/`mv`/`ln`/`install`/`rsync`, `dd of=`, `truncate`,
 * `sed -i`, `curl -o`, `wget -O`, or `crontab`); scheduling with `at`/`batch`;
 * and running a downloaded script (`curl … | sh`, `bash <(curl …)`,
 * `$(curl …)` as a command).
 */
export function sensitiveBashReason(command: string, cwd: string): string | null {
  if (!command.trim()) return null;
  let dir = cwd;
  for (const sc of simpleCommands(command)) {
    if (sc.name === "cd") {
      const target = sc.argv.slice(1).find((a) => !a.startsWith("-"));
      if (target && target !== "-") {
        const p = absPath(target, dir);
        if (p) dir = p;
      }
      continue;
    }
    if ((SHELLS.has(sc.name) || INTERPRETERS.has(sc.name)) && pipedDownloader(sc.pipedFrom)) {
      return "runs a script downloaded from the network";
    }
    const runsSubstitution = SHELLS.has(sc.name) || INTERPRETERS.has(sc.name) || sc.name === "eval" || sc.name === "source" || sc.name === ".";
    if (downloadSubstitution(sc.argv[0] ?? "") || (runsSubstitution && sc.argv.slice(1).some(downloadSubstitution))) {
      return "runs a script downloaded from the network";
    }
    if (sc.name === "crontab" && crontabWrites(sc.argv.slice(1))) return "writes a cron job (crontab)";
    if (sc.name === "at" || sc.name === "batch") return `schedules a job (${sc.name})`;
    for (const p of writePaths(sc, dir)) {
      const reason = sensitiveWriteTargetReason(p);
      if (reason) return reason;
    }
  }
  return null;
}
