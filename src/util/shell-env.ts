/**
 * Environment passed to bash children.
 *
 * Ordinary shell variables and the user's non-secret variables are passed.
 * Credential-looking names (Autopilot/dl internals, provider keys, install
 * code, *_TOKEN, *_KEY, *_SECRET, passwords) are never passed unless the user
 * opts in per variable with AUTOPILOT_SHELL_ENV_PASSTHROUGH.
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

const SECRET_PREFIXES = [
  "AUTOPILOT_", "KIMIFLARE_", "DL_", "CLAUDE_", "CLAUDE_CODE_", "OPENAI_", "ANTHROPIC_",
  "OPENROUTER_", "REQUESTY_", "GEMINI_", "GOOGLE_APPLICATION_", "AZURE_", "AWS_", "CLOUDFLARE_",
  "CF_API_", "GITHUB_", "GITLAB_", "STRIPE_", "SLACK_", "LINEAR_", "RESEND_", "HOTCELL_",
  "KIMI_", "CHATGPT_", "HCLOUD_", "HETZNER_", "NPM_CONFIG_", "DOCKER_AUTH_", "SSH_PRIVATE_",
];

const SECRET_EXACT = new Set(["GH_TOKEN", "GH_PAT", "GH_ENTERPRISE_TOKEN", "KUBECONFIG"]);

const SECRET_WORDS = new Set([
  "TOKEN", "TOKENS", "KEY", "KEYS", "APIKEY", "SECRET", "SECRETS", "PASSWORD", "PASSWD", "PASS",
  "PASSPHRASE", "CREDENTIAL", "CREDENTIALS",
]);

/** True when an environment variable name looks like it carries a credential. */
export function isSecretEnvName(name: string): boolean {
  if (SHELL_ENV_ALLOW.has(name) || name.startsWith("LC_")) return false;
  if (SECRET_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  if (SECRET_EXACT.has(name)) return true;
  const upper = name.toUpperCase();
  const words = upper.split("_");
  if (words.some((word) => SECRET_WORDS.has(word))) return true;
  return [...SECRET_WORDS].some((word) => upper.endsWith(word));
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
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (passthrough.has(key) || !isSecretEnvName(key)) out[key] = value;
  }
  return out;
}
