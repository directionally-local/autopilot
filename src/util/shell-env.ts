/**
 * Environment passed to bash children.
 *
 * Ordinary shell variables and the user's non-secret variables are passed.
 * Variables whose name carries a secret word (TOKEN, KEY, SECRET, PASSWORD,
 * PASSPHRASE, CREDENTIAL/CREDENTIALS, as a whole word), the exact names
 * GH_TOKEN / GH_PAT / GH_ENTERPRISE_TOKEN / PGPASSWORD and Autopilot's own
 * install code are never passed unless the user opts in per variable with
 * AUTOPILOT_SHELL_ENV_PASSTHROUGH. Variables like AWS_PROFILE, KUBECONFIG,
 * GITHUB_ACTIONS and NPM_CONFIG_REGISTRY are ordinary settings and pass
 * through unchanged.
 */
import { readEnv } from "./env.js";

/** Ordinary shell variables that are always passed to bash children. */
export const SHELL_ENV_ALLOW: ReadonlySet<string> = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "COLORTERM", "TZ",
  "TMPDIR", "TMP", "TEMP", "PAGER", "EDITOR", "VISUAL", "SSH_AUTH_SOCK", "GPG_TTY", "DISPLAY",
  "WAYLAND_DISPLAY", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "FTP_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy", "ftp_proxy", "SSL_CERT_FILE",
  "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "XDG_CONFIG_DIRS", "XDG_DATA_DIRS", "GIT_ASKPASS", "SSH_ASKPASS",
  "SystemRoot", "SYSTEMROOT", "SystemDrive", "ComSpec", "COMSPEC", "PATHEXT", "USERPROFILE",
  "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "OS",
  "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "HOMEDRIVE", "HOMEPATH", "USERNAME",
  "COMPUTERNAME", "WINDIR", "windir", "PUBLIC", "SESSIONNAME",
]);

/** Credential names without a secret word of their own; the whole name has to be listed. */
const SECRET_EXACT = new Set([
  "GH_TOKEN", "GH_PAT", "GH_ENTERPRISE_TOKEN",
  "PGPASSWORD",
]);

const SECRET_WORDS = new Set([
  "TOKEN", "KEY", "SECRET", "PASSWORD", "PASSPHRASE", "CREDENTIAL", "CREDENTIALS",
]);

/** The words of an env var name: split on `_`/`-`/other punctuation and camelCase. */
function envWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toUpperCase());
}

/** True when an environment variable name looks like it carries a credential. */
export function isSecretEnvName(name: string): boolean {
  if (SHELL_ENV_ALLOW.has(name) || name.startsWith("LC_")) return false;
  if (SECRET_EXACT.has(name)) return true;
  // dl.new's one-time install code and Autopilot's own token variables.
  if (name === "DL_INSTALL_CODE" || name === "AUTOPILOT_DL_FREE_TOKEN" || name === "KIMIFLARE_DL_FREE_TOKEN") return true;
  // Whole words only: BYPASS and COMPASS contain PASS but are not credentials,
  // and GITHUB_ACTIONS / KUBECONFIG / AWS_PROFILE are ordinary settings.
  return envWords(name).some((word) => SECRET_WORDS.has(word));
}

/** One-time notice shown the first time shellChildEnv holds credential variables back. */
export function shellEnvNotice(count: number): string {
  return `held back ${count} credential variables from shell commands; pass one through with AUTOPILOT_SHELL_ENV_PASSTHROUGH=NAME`;
}

type HeldBackListener = (count: number) => void;
let heldBackListener: HeldBackListener | undefined;
let heldBackNotified = false;

/** Register where the one-time "held back" notice is shown (TUI info line, stderr, …). */
export function onShellEnvHeldBack(fn: HeldBackListener | undefined): void {
  heldBackListener = fn;
}

/** Test hook: forget that the notice was shown. */
export function resetShellEnvNoticeForTesting(): void {
  heldBackNotified = false;
  heldBackListener = undefined;
}

/** Per-variable opt-in names from AUTOPILOT_SHELL_ENV_PASSTHROUGH (comma/whitespace separated). */
export function shellEnvPassthrough(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const value = readEnv("SHELL_ENV_PASSTHROUGH", env);
  if (!value) return [];
  return value.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * A new environment object for a bash child: non-secret variables plus any
 * explicitly passed-through names. Never mutates `env`.
 */
export function shellChildEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { passthrough?: Iterable<string> } = {},
): Record<string, string> {
  const passthrough = new Set(opts.passthrough ?? shellEnvPassthrough(env));
  const out: Record<string, string> = {};
  let heldBack = 0;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (passthrough.has(key) || !isSecretEnvName(key)) out[key] = value;
    else heldBack++;
  }
  if (heldBack > 0 && !heldBackNotified) {
    heldBackNotified = true;
    if (heldBackListener) heldBackListener(heldBack);
    else process.stderr.write(`${shellEnvNotice(heldBack)}\n`);
  }
  return out;
}
