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

export const SECRET_READ_MESSAGE = "That file holds credentials; Autopilot doesn't read it.";
export const SECRET_SEND_MESSAGE = "That request carries a credential; Autopilot doesn't send secrets.";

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

/**
 * Why a shell command is refused, or null. Tokenises on whitespace and shell
 * metacharacters, expands a leading ~ or $HOME, and checks every path-shaped
 * token (and the literal prefix of a glob) with secretReadRefusal. A leading
 * `--` is stripped so `cat -- ~/.ssh/id_ed25519` is caught.
 */
export function commandReadsSecret(command: string, cwd: string): string | null {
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
