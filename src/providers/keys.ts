/**
 * Provider key management shared by onboarding, `/provider`, `/key`,
 * `/logout` and `autopilot auth <provider>`: validating a key against the
 * provider, and writing keys and the provider choice into config.json
 * without disturbing other settings.
 */

import { readFile } from "node:fs/promises";
import { configPath, patchPersistedConfig, type AutopilotConfig } from "../config.js";
import { checkOpenRouterKey, looksLikeOpenRouterKey } from "../models/openrouter.js";
import { checkRequestyKey } from "../models/requesty.js";
import { getPreset, keyHeaders, PROVIDER_IDS, type ProviderId } from "./presets.js";
import { anthropicHeaders } from "../agent/protocols/anthropic.js";
import { gatedFetch, HttpGateRefusalError, resolveActiveProvider, resolveProviderKey, type HostResolver, type PrivateHttpWarningTracker, type ProviderSettings } from "./resolve.js";
import { DL_FREE_MODELS } from "./directionally-local.js";

export type ProviderKeyCheck =
  | { ok: true; detail?: string }
  | { ok: false; reason: "invalid" | "network" | "http" | "format"; message: string };

/** Cheap shape check before any network call. */
export function looksLikeProviderKey(id: ProviderId, key: string): boolean {
  if (id === "openrouter") return looksLikeOpenRouterKey(key);
  return key.length >= 8 && !/\s/.test(key);
}

/**
 * Validate a key (or, for keyless local runtimes, reachability) without
 * spending tokens: OpenRouter's GET /key, otherwise an authenticated
 * GET <baseUrl>/models.
 */
export async function checkProviderKey(
  id: ProviderId,
  key: string | undefined,
  baseUrl?: string,
  fetchImpl?: typeof fetch,
  /** The caller's per-session key-travel warning tracker (the connect screens' channel). */
  warnings?: PrivateHttpWarningTracker,
  /** DNS resolver for the resolution gate; defaults to `dns.lookup`. Tests inject it. */
  resolver?: HostResolver,
): Promise<ProviderKeyCheck> {
  const preset = getPreset(id);
  if (key && !looksLikeProviderKey(id, key)) {
    return { ok: false, reason: "format", message: id === "openrouter" ? "OpenRouter keys start with sk-or-." : "That doesn't look like an API key." };
  }
  if (id === "openrouter") {
    if (!key) return { ok: false, reason: "invalid", message: "An OpenRouter key is required." };
    const res = await checkOpenRouterKey(key, fetchImpl ?? fetch);
    if (!res.ok) return { ok: false, reason: res.reason, message: res.message };
    const credit = typeof res.info.limitRemaining === "number" ? ` · $${res.info.limitRemaining.toFixed(2)} credit left` : "";
    return { ok: true, detail: `${res.info.label ? `(${res.info.label})` : ""}${credit}`.trim() || undefined };
  }
  if (id === "requesty") {
    if (!key) return { ok: false, reason: "invalid", message: "A Requesty key is required." };
    const res = await checkRequestyKey(key, fetchImpl ?? fetch);
    return res.ok ? { ok: true } : { ok: false, reason: res.reason === "config" ? "http" : res.reason, message: res.message };
  }
  if (id === "cloudflare") {
    // Workers AI has no /models on its OpenAI-compatible API; verify the token itself.
    if (!key) return { ok: false, reason: "invalid", message: "A Cloudflare API token is required (Workers AI permission)." };
    try {
      const res = await (fetchImpl ?? fetch)("https://api.cloudflare.com/client/v4/user/tokens/verify", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
      if (res.status === 401 || res.status === 403) return { ok: false, reason: "invalid", message: "Cloudflare rejected this token." };
      if (!res.ok) return { ok: false, reason: "http", message: `Cloudflare returned HTTP ${res.status}.` };
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: "network", message: `Couldn't reach Cloudflare: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  if (id === "bedrock") {
    const { bedrockAuth } = await import("./bedrock.js");
    return bedrockAuth()
      ? { ok: true }
      : { ok: false, reason: "invalid", message: "No AWS credentials: set AWS_BEARER_TOKEN_BEDROCK (a Bedrock API key), or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, or configure ~/.aws/credentials (AWS_PROFILE)." };
  }
  if (id === "vertex") {
    // Proves Google credentials work (no request to Vertex itself is needed).
    try {
      const { vertexAccessToken } = await import("./vertex.js");
      await vertexAccessToken(fetchImpl ?? fetch);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: "invalid", message: e instanceof Error ? e.message : String(e) };
    }
  }
  if (id === "chatgpt") {
    // Tokens come from the browser sign-in; there is nothing cheap to check them against.
    return key ? { ok: true } : { ok: false, reason: "invalid", message: "Sign in with `autopilot auth chatgpt`." };
  }
  if (id === "directionally-local") {
    if (!key) return { ok: false, reason: "invalid", message: "Sign in with `autopilot auth directionally-local` (GitHub device login)." };
    try {
      const { fetchDlMe, formatTokens } = await import("./directionally-local.js");
      const me = await fetchDlMe({ token: key, fetchImpl: fetchImpl ?? fetch });
      return { ok: true, detail: `(@${me.login} · ${formatTokens(Math.max(0, me.allowance.remaining))} tokens left this week)` };
    } catch (e) {
      const status = (e as { status?: number }).status;
      return { ok: false, reason: status === undefined ? "network" : "invalid", message: e instanceof Error ? e.message : String(e) };
    }
  }
  if (id === "copilot") {
    if (!key) return { ok: false, reason: "invalid", message: "Sign in with `autopilot auth copilot` (GitHub device login)." };
    try {
      const { checkCopilotAccess } = await import("./copilot.js");
      const access = await checkCopilotAccess(key, undefined, fetchImpl ?? fetch);
      return { ok: true, ...(access.plan ? { detail: `(${access.plan} plan)` } : {}) };
    } catch (e) {
      return { ok: false, reason: "invalid", message: e instanceof Error ? e.message : String(e) };
    }
  }
  const base = (baseUrl ?? preset.baseUrl)?.replace(/\/+$/, "");
  if (!base) return { ok: false, reason: "http", message: "No base URL configured." };
  if (!key && preset.keyRequired) return { ok: false, reason: "invalid", message: `A ${preset.name} API key is required.` };
  // The setup path verifies a key with a live GET /models through the same
  // gated helper as the chat path: a public http host is refused before the
  // request carries the key, a non-resolving host is a network error, and the
  // connection is pinned to the checked addresses.
  let res: Response;
  try {
    const auth: Record<string, string> =
      preset.protocol === "anthropic-messages" ? anthropicHeaders(key) : keyHeaders(id, key);
    res = await gatedFetch(
      `${base}/models`,
      { headers: { Accept: "application/json", ...auth }, signal: AbortSignal.timeout(10_000) },
      { hasKey: !!key, ...(warnings ? { warnings } : {}), ...(resolver ? { resolver } : {}), ...(fetchImpl ? { fetchImpl } : {}) },
    );
  } catch (e) {
    if (e instanceof HttpGateRefusalError) return { ok: false, reason: "http", message: e.message };
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      reason: "network",
      message: preset.keyRequired ? `Couldn't reach ${preset.name}: ${msg}` : `Couldn't reach ${preset.name} at ${base} — is it running? (${msg})`,
    };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, reason: "invalid", message: `${preset.name} rejected this key.` };
  if (!res.ok) return { ok: false, reason: "http", message: `${preset.name} returned HTTP ${res.status}.` };
  return { ok: true };
}

async function persistedProviders(): Promise<Partial<Record<ProviderId, ProviderSettings>>> {
  try {
    const raw = JSON.parse(await readFile(configPath(), "utf8")) as Partial<AutopilotConfig>;
    return raw.providers ?? {};
  } catch {
    return {};
  }
}

/** The config patch that stores `key` where provider `id` reads it from. */
export async function keyPatch(id: ProviderId, key: string | undefined): Promise<Partial<AutopilotConfig>> {
  if (id === "openrouter") return { openrouterApiKey: key };
  if (id === "requesty") return { requestyApiKey: key };
  if (id === "custom") return { apiKey: key };
  const providers = await persistedProviders();
  const next: ProviderSettings = { ...providers[id] };
  if (key) next.apiKey = key;
  else delete next.apiKey;
  if (id === "directionally-local" && key?.startsWith("dl_sk_")) {
    delete next.refreshToken;
    delete next.expiresAt;
    delete next.baseUrl;
  }
  return { providers: { ...providers, [id]: next } };
}

/** Merge settings into providers.<id> in config.json. */
export async function patchProviderSettings(id: ProviderId, settings: Partial<ProviderSettings>): Promise<string> {
  const providers = await persistedProviders();
  return patchPersistedConfig({ providers: { ...providers, [id]: { ...providers[id], ...settings } } });
}

/** Save a provider's key (and optional base URL) to config.json. */
export async function saveProviderKey(id: ProviderId, key: string | undefined, baseUrl?: string): Promise<string> {
  const patch = await keyPatch(id, key);
  if (baseUrl) {
    if (id === "custom") patch.baseUrl = baseUrl;
    else if (id !== "openrouter" && id !== "requesty") {
      const providers = patch.providers ?? (await persistedProviders());
      patch.providers = { ...providers, [id]: { ...providers[id], baseUrl } };
    }
  }
  return patchPersistedConfig(patch);
}

/**
 * The free tier's model on (re)choosing it: an explicit pick other than the
 * default, else the free model last used there, else the default. Sign-in
 * passes the default, so choosing Free again keeps a model picked earlier.
 */
function freeTierModel(saved: string | undefined, requested: string | undefined): string {
  const fallback = getPreset("directionally-local").defaultModel!;
  const free = (id: string | undefined) => (id && DL_FREE_MODELS.some((m) => m.id === id) ? id : undefined);
  return (requested !== fallback ? free(requested) : undefined) ?? free(saved) ?? fallback;
}

/**
 * Make `to` the active provider. The outgoing provider's model is kept under
 * providers.<from>.model so switching back restores it; the incoming one's
 * last model (or its preset default) becomes the top-level model.
 */
export async function switchProvider(cfg: AutopilotConfig | null, to: ProviderId, model?: string): Promise<string> {
  const providers = await persistedProviders();
  const from = cfg ? resolveActiveProvider(cfg).id : undefined;
  if (from && cfg?.model) providers[from] = { ...providers[from], model: cfg.model };
  const nextModel = to === "directionally-local" ? freeTierModel(providers[to]?.model, model) : model ?? providers[to]?.model ?? getPreset(to).defaultModel;
  if (nextModel) providers[to] = { ...providers[to], model: nextModel };
  return patchPersistedConfig({ provider: to, providers, model: nextModel });
}

export interface ProviderStatusRow {
  id: ProviderId;
  name: string;
  active: boolean;
  /** "env" (key in the environment), "config", "not needed" (local runtimes), or null (no key). */
  key: "env" | "config" | "not needed" | null;
}

/** One row per provider for `/provider` and `autopilot auth status`. */
export function providerStatus(cfg: AutopilotConfig | null, env: NodeJS.ProcessEnv = process.env): ProviderStatusRow[] {
  const active = resolveActiveProvider(cfg, env).id;
  return PROVIDER_IDS.map((id) => {
    const preset = getPreset(id);
    const fromEnv = preset.apiKeyEnv.some((n) => env[n]?.trim());
    const key = resolveProviderKey(id, cfg, env);
    return {
      id,
      name: preset.name,
      active: id === active,
      key: fromEnv ? "env" : key ? "config" : preset.keyRequired || id === "custom" ? null : "not needed",
    };
  });
}
