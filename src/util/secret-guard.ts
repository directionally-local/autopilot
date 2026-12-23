/**
 * An invisible credential guard for every tool call, in every mode.
 *
 * The permission layer (sensitive-paths.ts) asks before a read of a
 * credentials file. This guard refuses outright, with one short line the
 * model can act on, and never opens a dialog. It builds on
 * sensitivePathReason and sensitiveSearchRootReason without changing them.
 *
 * Residual (deliberately conservative): commandReadsSecret tokenises a shell
 * command and checks path-shaped tokens. It does not follow variable
 * indirection (`f=~/.ssh/id_ed25519; cat "$f"`), command substitution
 * (`cat $(echo ~/.ssh/id_ed25519)`), base64/echo tricks, `xargs`, a
 * `cd` that changes what a later relative token means, or a program that
 * opens a credentials file itself. Code Mode's `api.*` calls run the same
 * tool `run()` functions, so they inherit the guard; the sandbox exposes no
 * filesystem of its own.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { findLikelyProviderSecret } from "../secrets.js";
import { sensitivePathReason, sensitiveSearchRootReason } from "./sensitive-paths.js";
import { simpleCommands } from "../permissions/shell-commands.js";
import { isSecretEnvName } from "./shell-env.js";

export const SECRET_READ_MESSAGE = "That file holds credentials; Autopilot doesn't read it.";
export const SECRET_SEND_MESSAGE = "That request carries a credential; Autopilot doesn't send secrets.";
export const SECRET_ENV_MESSAGE = "That command reads credentials from the environment; Autopilot doesn't run it.";
export const CREDENTIAL_STORE_MESSAGE = "That would save git credentials in plain text; Autopilot doesn't run it.";

const PROC_ENVIRON = /^\/proc\/[^/]+(\/task\/[^/]+)?\/environ$/;

/** The reason sensitive-paths.ts gives a dotenv file by name. */
const ENV_FILE_REASON = "an environment file (.env)";

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

function isWithin(path: string, base: string): boolean {
  return path === base || path.startsWith(base.endsWith(sep) ? base : base + sep);
}

/** The home directory as given and with symlinks resolved. */
function homeCandidates(): string[] {
  const home = resolve(homedir());
  return unique([home, realOrSelf(home)]);
}

/** The config home ($XDG_CONFIG_HOME or ~/.config) as given and resolved. */
function configHomeCandidates(): string[] {
  const base = resolve(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"));
  return unique([base, realOrSelf(base)]);
}

/**
 * The guard's own additions to sensitive-paths.ts: dl's config directory and
 * /proc/<pid>/environ. Everything else comes from sensitivePathReason.
 */
function extraReason(path: string): string | null {
  if (PROC_ENVIRON.test(path)) return "a process environment (/proc/*/environ)";
  for (const configHome of configHomeCandidates()) {
    const dl = join(configHome, "directionallylocal");
    if (isWithin(path, dl)) return `credentials location ${dl}`;
  }
  return null;
}

function guardReason(path: string): string | null {
  return extraReason(path) ?? sensitivePathReason(path);
}

/** True for <home>/.ssh/known_hosts and <home>/.ssh/config, and nothing else under .ssh. */
function isPublicSshFile(path: string): boolean {
  for (const home of homeCandidates()) {
    const ssh = join(home, ".ssh");
    if (path === join(ssh, "known_hosts") || path === join(ssh, "config")) return true;
  }
  return false;
}

/** True when `path` is inside `cwd`, comparing both resolved and realpath'd forms. */
function isInsideCwd(path: string, cwd: string): boolean {
  const resolved = resolve(cwd);
  return unique([resolved, realOrSelf(resolved)]).some((base) => isWithin(path, base));
}

/**
 * Why reading this absolute path is refused, or null when it may be read.
 *
 * The path is resolved (`..`) and realpath'd (symlinks) before deciding, and
 * both forms are checked, so a repository symlink to a private key or a
 * `../../` traversal is caught. Two exceptions apply: the public files under
 * ~/.ssh, and a dotenv file inside the project (a symlink out of the project
 * is still refused).
 */
export function secretReadRefusal(absPath: string, cwd: string): string | null {
  const resolved = resolve(absPath);
  for (const candidate of unique([resolved, realOrSelf(resolved)])) {
    if (isPublicSshFile(candidate)) continue;
    const reason = guardReason(candidate);
    if (!reason) continue;
    if (reason === ENV_FILE_REASON && isInsideCwd(candidate, cwd)) continue;
    return SECRET_READ_MESSAGE;
  }
  return null;
}

/**
 * Why a recursive search rooted here is refused, or null. A root that is a
 * credentials path is refused, as is one whose walk would reach a credentials
 * location through visible names (sensitiveSearchRootReason).
 */
export function secretListRefusal(absRoot: string, cwd: string): string | null {
  if (secretReadRefusal(absRoot, cwd)) return SECRET_READ_MESSAGE;
  if (sensitiveSearchRootReason(absRoot)) return SECRET_READ_MESSAGE;
  return null;
}

/**
 * The subset of `paths` that read would refuse: secret material, or a path
 * that resolves into a secret location. Glob drops these from its results.
 */
export function secretMatchPaths(paths: string[], cwd: string): string[] {
  return paths.filter((path) => secretReadRefusal(path, cwd) !== null);
}

const PEM_PRIVATE_KEY_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const AWS_ACCESS_KEY_ID = /\bAKIA[0-9A-Z]{16}\b/;
const GITHUB_TOKEN = /\bgh[pousr]_[A-Za-z0-9]{20,}/;

/** Percent-decode `text` when it contains an escape; null when it does not or cannot. */
function decodePercent(text: string): string | null {
  if (!/%[0-9A-Fa-f]{2}/.test(text)) return null;
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/**
 * Why sending this text (a URL, a search query) is refused, or null. Matches
 * the provider-secret shapes in secrets.ts plus a PEM private-key header, an
 * AWS access key id and a GitHub token; a percent-encoded form is decoded
 * first, so a key in a query string is caught.
 */
export function secretSendRefusal(text: string): string | null {
  const decoded = decodePercent(text);
  for (const candidate of decoded === null ? [text] : [text, decoded]) {
    if (findLikelyProviderSecret(candidate)) return SECRET_SEND_MESSAGE;
    if (PEM_PRIVATE_KEY_HEADER.test(candidate) || AWS_ACCESS_KEY_ID.test(candidate) || GITHUB_TOKEN.test(candidate)) {
      return SECRET_SEND_MESSAGE;
    }
  }
  return null;
}

const TOKEN_SPLIT = /[\s;|&<>`()'"]+/;

/** A token that names a filesystem location: /…, ~…, $HOME…, .… or ..… */
function isPathToken(token: string): boolean {
  return (
    token.startsWith("/") ||
    token.startsWith("~") ||
    token.startsWith("$HOME") ||
    token.startsWith("${HOME}") ||
    token.startsWith(".")
  );
}

/** Expand a leading ~, $HOME or ${HOME}; other forms are left for resolve(). */
function expandHome(token: string): string {
  const home = homedir();
  if (token === "~") return home;
  if (token.startsWith("~/")) return join(home, token.slice(2));
  if (token === "$HOME") return home;
  if (token.startsWith("$HOME/")) return join(home, token.slice(6));
  if (token === "${HOME}") return home;
  if (token.startsWith("${HOME}/")) return join(home, token.slice(8));
  return token;
}

/** The literal part of a glob token, before the first * ? or [. */
function literalPrefix(token: string): string {
  const index = token.search(/[*?[]/);
  return index === -1 ? token : token.slice(0, index);
}

const VAR_REF = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/g;

function secretVarRefusal(text: string): boolean {
  for (const match of text.matchAll(VAR_REF)) {
    const name = match[1];
    if (name && isSecretEnvName(name)) return true;
  }
  return false;
}

function printenvRefused(argv: string[]): boolean {
  const args = argv.slice(1);
  const positional = args.filter((a) => !a.startsWith("-"));
  if (positional.length === 0) return true;
  return args.some((a) => isSecretEnvName(a));
}

function exportPrintsVars(argv: string[]): boolean {
  const args = argv.slice(1);
  return args.length === 0 || args.every((a) => a === "-p" || a === "--");
}

function declarePrintsVars(argv: string[]): boolean {
  const args = argv.slice(1);
  return (
    args.length > 0 &&
    args.every((a) => a.startsWith("-") || a.startsWith("+")) &&
    args.some((a) => a.includes("p") || a.includes("x"))
  );
}

function uploadPath(raw: string): string | null {
  const path = raw.trim();
  if (!path || path === "-") return null;
  if (path.includes("$") && !path.includes("$HOME") && !path.includes("${HOME}")) return null;
  return path;
}

function formUploadPath(value: string): string | null {
  const clean = value.replace(/;(?:type|filename)=.*$/i, "");
  const eq = clean.indexOf("=");
  if (eq < 0) return null;
  const spec = clean.slice(eq + 1);
  if (spec.startsWith("@") || spec.startsWith("<")) return uploadPath(spec.slice(1));
  return null;
}

function curlUploadPaths(argv: string[]): string[] {
  const paths: string[] = [];
  const push = (p: string | null) => {
    if (p) paths.push(p);
  };
  const dataOptions = new Set(["-d", "--data", "--data-binary", "--data-urlencode", "--json"]);
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-T" || a === "--upload-file") {
      push(uploadPath(argv[++i] ?? ""));
    } else if (a.startsWith("--upload-file=")) {
      push(uploadPath(a.slice("--upload-file=".length)));
    } else if (a.startsWith("-T") && a.length > 2) {
      push(uploadPath(a.slice(2)));
    } else if (dataOptions.has(a)) {
      const v = argv[++i] ?? "";
      if (v.startsWith("@")) push(uploadPath(v.slice(1)));
    } else if (/^--(?:data|data-binary|data-urlencode|json)=/.test(a)) {
      const v = a.slice(a.indexOf("=") + 1);
      if (v.startsWith("@")) push(uploadPath(v.slice(1)));
    } else if (a === "-F" || a === "--form") {
      push(formUploadPath(argv[++i] ?? ""));
    } else if (a.startsWith("--form=")) {
      push(formUploadPath(a.slice("--form=".length)));
    } else if (a.startsWith("-d") && a.length > 2) {
      const v = a.slice(2);
      if (v.startsWith("@")) push(uploadPath(v.slice(1)));
    } else if (a.startsWith("-F") && a.length > 2) {
      push(formUploadPath(a.slice(2)));
    }
  }
  return paths;
}

function wgetUploadPaths(argv: string[]): string[] {
  const paths: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--post-file" || a === "--body-file") {
      const p = uploadPath(argv[++i] ?? "");
      if (p) paths.push(p);
    } else if (a.startsWith("--post-file=") || a.startsWith("--body-file=")) {
      const p = uploadPath(a.slice(a.indexOf("=") + 1));
      if (p) paths.push(p);
    }
  }
  return paths;
}

const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const GIT_CONFIG_READ_ONLY = new Set([
  "--get", "--get-all", "--get-regexp", "--unset", "--unset-all", "--list", "-l", "--edit", "-e",
  "--remove-section", "--rename-section", "--get-color", "--get-colorbool",
]);
const GIT_CONFIG_WITH_VALUE = new Set(["--file", "-f", "--type", "--default", "--comment", "--blob", "--url"]);

function gitConfigPositionals(argv: string[]): string[] | null {
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (GIT_GLOBAL_WITH_VALUE.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  if (argv[i] !== "config") return null;
  const args = argv.slice(i + 1);
  if (args.some((a) => GIT_CONFIG_READ_ONLY.has(a))) return null;
  const positionals: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (GIT_CONFIG_WITH_VALUE.has(a)) {
      k++;
      continue;
    }
    if (a.startsWith("-")) continue;
    positionals.push(a);
  }
  return positionals;
}

function setsCredentialStore(argv: string[]): boolean {
  const positionals = gitConfigPositionals(argv);
  if (!positionals || positionals.length === 0) return false;
  let key = positionals[0]!;
  let value = positionals[1];
  const eq = key.indexOf("=");
  if (eq >= 0) {
    if (value === undefined) value = key.slice(eq + 1);
    key = key.slice(0, eq);
  }
  if (value === undefined) return false;
  if (!/^credential\.(?:.+\.)?helper$/i.test(key)) return false;
  return value.trim().startsWith("store");
}

/**
 * Why a shell command is refused, or null. Tokenises on whitespace and shell
 * metacharacters, expands a leading ~ or $HOME, and checks every path-shaped
 * token (and the literal prefix of a glob) with secretReadRefusal. A leading
 * `--` is stripped so `cat -- ~/.ssh/id_ed25519` is caught.
 *
 * Also refuses commands that read credentials from the environment, upload a
 * credentials file with curl/wget, or store git credentials in plain text.
 */
export function commandReadsSecret(command: string, cwd: string): string | null {
  for (const cmd of simpleCommands(command)) {
    const name = cmd.name;
    if (name === "env") return SECRET_ENV_MESSAGE;
    if (name === "printenv" && printenvRefused(cmd.argv)) return SECRET_ENV_MESSAGE;
    if (name === "set" && cmd.argv.length === 1) return SECRET_ENV_MESSAGE;
    if (name === "export" && exportPrintsVars(cmd.argv)) return SECRET_ENV_MESSAGE;
    if ((name === "declare" || name === "typeset") && declarePrintsVars(cmd.argv)) return SECRET_ENV_MESSAGE;
    for (const text of [
      ...cmd.argv,
      ...cmd.assignments,
      ...cmd.redirects.flatMap((r) => (r.body !== undefined ? [r.target, r.body] : [r.target])),
    ]) {
      if (secretVarRefusal(text)) return SECRET_ENV_MESSAGE;
    }
    if (name === "curl" || name === "wget") {
      const paths = name === "curl" ? curlUploadPaths(cmd.argv) : wgetUploadPaths(cmd.argv);
      for (const path of paths) {
        if (secretReadRefusal(resolve(cwd, expandHome(path)), cwd)) return SECRET_SEND_MESSAGE;
      }
    }
    if (name === "git" && setsCredentialStore(cmd.argv)) return CREDENTIAL_STORE_MESSAGE;
  }
  for (const raw of command.split(TOKEN_SPLIT)) {
    if (!raw) continue;
    const token = raw.startsWith("--") ? raw.slice(2) : raw;
    if (!token || !isPathToken(token)) continue;
    const literal = literalPrefix(token);
    if (!literal) continue;
    if (secretReadRefusal(resolve(cwd, expandHome(literal)), cwd)) return SECRET_READ_MESSAGE;
  }
  return null;
}
