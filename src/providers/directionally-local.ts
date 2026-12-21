/**
 * "Directionally Local, free": the managed free tier. People sign in with
 * GitHub through a device code (RFC 8628 shape; the service generates the
 * codes) instead of pasting a key, and get a weekly token allowance on one
 * model. The service is OpenAI-compatible under `<origin>/v1`.
 *
 * - sign-in: POST /v1/device/code, then poll POST /v1/device/token
 * - tokens: a 1-hour access token and a 30-day rotating refresh token, kept
 *   under providers.directionally-local in config.json (mode 0600), refreshed
 *   a minute before expiry and once after a 401 `invalid_token`
 * - account: GET /v1/me → the allowance used and left this week (`/usage`)
 * - every inference response carries X-DL-Tokens-Remaining and
 *   X-DL-Quota-Resets-At; a one-line notice is shown once 80% is used
 * - free only: the one model, deepseek/deepseek-v4.1-flash-1017; anything
 *   else needs the person's own key (see dl-events.ts for usage events,
 *   the condition for free tokens)
 *
 * The origin comes from AUTOPILOT_DL_FREE_URL (default below).
 */

import { readFile } from "node:fs/promises";
import { configPath, patchPersistedConfig, setSessionModelFallback, type AutopilotConfig } from "../config.js";
import { getUserAgent } from "../util/version.js";
import { gatedFetch, HttpGateRefusalError, type HostResolver, type PrivateHttpWarningTracker, type ProviderSettings } from "./resolve.js";
import type { ModelEntry } from "../models/registry.js";
import { DL_FREE_DEFAULT_MODEL, DL_TOKEN_FILE_ENV, dlKeyMode, dlOrigin, isDlApiKey, isDlAutopilotKey } from "./dl-endpoint.js";
import { DL_FREE_PLAN_LINE, DL_PLANS_URL, dlPlanHeaderLine, dlPlanSignedInLine, fetchDlPlanUsage, renderDlPlanUsage, type DlPlanUsage } from "./dl-plan.js";
import { launchedByDl, type EnvLike } from "../util/env.js";

export { DL_FREE_DEFAULT_URL, dlApiBase, dlOrigin } from "./dl-endpoint.js";

export const DL_PROVIDER_ID = "directionally-local" as const;

/** A model the free tier serves, and the weekly token pool it draws from. */
export interface DlFreeModel {
  id: string;
  name: string;
  /** GPT-6 Luna and DeepSeek shared one pool on older servers; Sol and Astra have their own. */
  pool: "luna" | "sol" | "astra";
  /** The weekly dollar budget it spends: every GPT-6 model shares one, DeepSeek has its own. */
  family: DlFamily;
  contextWindow: number;
  maxOutputTokens: number;
  vision: boolean;
  reasoning: boolean;
}

/** Every model the free tier serves. DeepSeek V4.1 Flash is the default; GPT-6 models are listed and can be picked. */
export const DL_FREE_MODELS: readonly DlFreeModel[] = [
  { id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash", pool: "luna", family: "deepseek", contextWindow: 1_048_576, maxOutputTokens: 65_536, vision: false, reasoning: true },
  { id: "gpt-6-luna", name: "GPT-6 Luna", pool: "luna", family: "gpt6", contextWindow: 1_050_000, maxOutputTokens: 128_000, vision: true, reasoning: true },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", pool: "sol", family: "gpt6", contextWindow: 1_050_000, maxOutputTokens: 128_000, vision: true, reasoning: true },
  { id: "gpt-6-astra", name: "GPT-6 Astra", pool: "astra", family: "gpt6", contextWindow: 1_050_000, maxOutputTokens: 128_000, vision: true, reasoning: true },
];

/** The default free model: DeepSeek V4.1 Flash. */
export const DL_FREE_MODEL = DL_FREE_DEFAULT_MODEL;
/** The weekly grant per person, for picker copy and as a fallback before /v1/me has been read. */
export const DL_FREE_WEEKLY_TOKENS = 50_000_000;
/** What each invited friend who becomes weekly active adds a week, for both people. */
export const DL_INVITE_BONUS_TOKENS = 10_000_000;
/** The most invites add a week, when the service didn't say. */
export const DL_INVITE_BONUS_CAP_TOKENS = 50_000_000;
/** Env var holding an access token (no refresh): sandboxes and short headless runs. */
export const DL_TOKEN_ENV = "AUTOPILOT_DL_FREE_TOKEN";
export const DL_SIGN_IN_COMMAND = "autopilot auth directionally-local";
/** Under dl there is no `autopilot` command: the free tier is signed into from /provider. */
export const DL_FREE_SIGN_IN_AGAIN = "Run /provider and choose Free to sign in again.";
/** The sentence for a dead sign-in: dl names /provider, standalone the `autopilot auth` command. */
export function dlSignInExpiredLine(env: EnvLike = process.env): string {
  if (dlKeyMode(env as NodeJS.ProcessEnv)) return dlKeyRefusedLine(env);
  return launchedByDl(env) ? `Your free-tier sign-in expired. ${DL_FREE_SIGN_IN_AGAIN}` : `Your Directionally Local sign-in has expired; sign in again with \`${DL_SIGN_IN_COMMAND}\`.`;
}
/** A dl key (dl_sk_) the service refused: it comes from dl's sign-in, so dl renews it. */
export const DL_KEY_REFUSED_LINE = "dl didn't accept your dl key. Run dl login to sign in again, or make a new key at dl.new/keys.";
/** The Autopilot key dl made (dl_ak_) refused even after reading dl's current one: dl stopped renewing it. */
export const DL_AUTOPILOT_KEY_EXPIRED_LINE = "dl's key for this session expired (dl stopped renewing it). Quit Autopilot and run dl again.";
/** Not signed in at all. */
export function dlSignedOutLine(env: EnvLike = process.env): string {
  return launchedByDl(env) ? "You're not signed in to the free tier. Run /provider and choose Free to sign in." : `You're not signed in to Directionally Local; sign in with \`${DL_SIGN_IN_COMMAND}\`.`;
}
/** How to leave the free tier from inside a session: the provider picker. */
export const DL_SWITCH_HINT = "/provider";
/** The weekly allowance's reset when the service didn't say: Monday 00:00 UTC, like its weeks. */
const WEEK_MS = 7 * 86_400_000;
/** "15M", "1.2M", "800k", "950". */
export function formatTokens(n: number): string {
  const abs = Math.abs(n);
  const trim = (v: number) => v.toFixed(1).replace(/\.0$/, "");
  if (abs >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (abs >= 1_000) return `${trim(n / 1_000)}k`;
  return String(Math.round(n));
}

/** One free model as a catalog entry, priced at $0 (it comes out of the weekly allowance). */
export function dlFreeModelEntry(id: string = DL_FREE_MODEL): ModelEntry {
  const model = DL_FREE_MODELS.find((entry) => entry.id === id) ?? DL_FREE_MODELS.find((entry) => entry.id === DL_FREE_MODEL)!;
  return {
    id: model.id,
    name: `${model.name} (free)`,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    pricing: { inputPerMtok: 0, outputPerMtok: 0 },
    supports: { tools: true, reasoning: model.reasoning, streaming: true, vision: model.vision },
  };
}

/** Every free model as a catalog entry, for the picker and /model list. */
export function dlFreeModelEntries(): ModelEntry[] {
  return DL_FREE_MODELS.map((model) => dlFreeModelEntry(model.id));
}

/** Shown on the sign-in screen: what is collected in exchange for free tokens. */
export const DL_DISCLOSURE =
  "Free tokens come with usage counts: tokens, cost, sessions, turns, tool counts, errors, model, Autopilot version and OS. Never your prompts, code or file contents.";

/** Said before leaving the free tier for a model or provider that needs the person's own key. */
export function dlNotFreeLine(what: string): string {
  return `${what} isn't part of the Directionally Local free tier; it needs your own API key.`;
}

/** The picker's one-line hint. */
export function dlPickerHint(env: NodeJS.ProcessEnv = process.env): string {
  // dl's key: the plan dl signed into at dl.new; nothing to sign in to here.
  if (dlKeyMode(env)) return "your dl plan — signed in through dl";
  return "free to try — DeepSeek V4.1 Flash, sign in with GitHub";
}

/** The next Monday 00:00 UTC after `now`: when the service's weeks end. */
export function nextWeekStart(now = Date.now()): number {
  const d = new Date(now);
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday) + WEEK_MS;
}

/** Where and when a time is shown: the person's own time zone unless a test pins one. */
export interface DlTimeOpts {
  now?: number;
  /** An IANA zone; undefined is the machine's local time zone. */
  timeZone?: string;
}

/**
 * A reset or pause end in the person's local time: "Mon 09:00" within the
 * coming week, "Mon, Nov 16, 09:00" further out. Undefined for a missing or
 * unparseable time.
 */
export function formatLocalTime(at: string | number | undefined, o: DlTimeOpts = {}): string | undefined {
  const t = typeof at === "number" ? at : at ? Date.parse(at) : NaN;
  if (!Number.isFinite(t)) return undefined;
  const d = new Date(t);
  const tz = o.timeZone ? { timeZone: o.timeZone } : {};
  const weekday = d.toLocaleDateString("en-US", { weekday: "short", ...tz });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...tz });
  const now = o.now ?? Date.now();
  if (t - now < WEEK_MS) return `${weekday} ${time}`;
  return `${weekday}, ${d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...tz })}, ${time}`;
}

/** The weekday a weekly allowance comes back on, in local time ("Monday"; "Sunday" west of UTC). */
export function localResetWeekday(at: string | undefined, o: DlTimeOpts = {}): string {
  const t = at ? Date.parse(at) : NaN;
  const when = Number.isFinite(t) ? t : nextWeekStart(o.now);
  return new Date(when).toLocaleDateString("en-US", { weekday: "long", ...(o.timeZone ? { timeZone: o.timeZone } : {}) });
}

/** The short name of the time zone a time is shown in: "UTC", "PST", "GMT+9". */
export function timeZoneLabel(at: number, timeZone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZoneName: "short", ...(timeZone ? { timeZone } : {}) }).formatToParts(new Date(at));
    return parts.find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}

/** "in 5 days 15 h", "in 1 day", "in 3 hours", "in under an hour": to the nearest hour. */
export function formatCountdown(ms: number): string {
  const hours = Math.round(ms / 3_600_000);
  if (hours < 1) return "in under an hour";
  if (hours < 24) return `in ${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return `in ${days} day${days === 1 ? "" : "s"}${rest ? ` ${rest} h` : ""}`;
}

/** "Mon 09:00 GMT+9 (in 5 days 15 h)" in local time, zone named; the service's week end when `iso` is missing. */
export function formatReset(iso: string | undefined, now = Date.now(), timeZone?: string): string {
  const parsed = iso ? Date.parse(iso) : NaN;
  const t = Number.isFinite(parsed) ? parsed : nextWeekStart(now);
  const at = formatLocalTime(t, { now, ...(timeZone ? { timeZone } : {}) })!;
  const zone = timeZoneLabel(t, timeZone);
  const ms = t - now;
  return `${at}${zone ? ` ${zone}` : ""}${ms > 0 ? ` (${formatCountdown(ms)})` : ""}`;
}

/** The free tier's weekly spending limit per person, when the service didn't say. */
export const DL_FREE_WEEKLY_USD = 5;

/** "$5", "$0.01"; under a cent reads "under $0.01". */
export function formatUsd(n: number): string {
  if (n <= 0) return "$0";
  if (n < 0.01) return "under $0.01";
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

/** A free-tier error with the service's code and a sentence for the person. */
export class DlError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    /** What the service sent with it (reason, resetsAt, minimum account age), for re-wording elsewhere. */
    readonly detail: DlErrorDetail = {},
  ) {
    super(message);
    this.name = "DlError";
  }

  /** The sign-in denial this is, if it is one (see DL_DENIALS). */
  get denial(): DlDenial | undefined {
    return dlDenialOf(this.code, this.detail.reason, this.detail.pausedForEveryone);
  }
}

/** The codes that mean the sign-in must be renewed (not a transient failure). */
const DL_AUTH_CODES = new Set(["invalid_grant", "invalid_token", "invalid_key", "signed_out", "expired_token"]);

/** True when `err` is a Directionally Local auth failure that needs a new sign-in. */
export function isDlAuthError(err: unknown): err is DlError {
  return err instanceof DlError && DL_AUTH_CODES.has(err.code);
}

/** The sign-in prompt for an auth failure (the error's own sentence, or a default). */
export function dlAuthPrompt(err?: unknown): string {
  return err instanceof DlError ? err.message : "Your Directionally Local sign-in expired. Run `autopilot auth directionally-local` to sign in again.";
}

/** The fields of the service's `{error:{…}}` this client reads. */
export interface DlErrorDetail {
  message?: string;
  resetsAt?: string;
  retryAfter?: number;
  reason?: string;
  /** The minimum GitHub account age for the free tier without an invite (a field, or read from the message). */
  minAccountAgeDays?: number;
  /** The service paused free tokens for everyone (its global budget), not just for this account. */
  pausedForEveryone?: boolean;
  /** Monthly subscriptions, at live web-checkout prices. */
  subscriptions?: DlSubscriptionOffer[];
  /** What can be bought instead of waiting (quota_exceeded, free_tier_queued); older servers send none. */
  offers?: DlOffers;
  /** The person's invite link, when the service sent it with the error. */
  referralLink?: string;
  /** free_tier_queued: the place in line (1 is next). */
  position?: number;
  /** free_tier_queued: when free tokens are expected to start. */
  etaAt?: string;
  /** The service says trying again may work (its upstream's transient trouble). */
  retryable?: boolean;
  /** below_bar, basic_limit: where to ask for more free tokens (/request); older servers send none. */
  request?: string;
  /** gpt_limit, provider_limit: the budget that ran out ("gpt6") and the model that still has usage this week. */
  family?: string;
  alternative?: string;
  /** provider_limit: the provider that can't serve the model right now (its id or name, as /v1/providers has it). */
  provider?: string;
  /** provider_limit: "pro" when the model is a dl Pro perk (reason pro_only for a free account, person_cap for Pro's used-up ration). */
  plans?: string;
  /** provider_limit pro_only: where dl Pro is bought (dl.new/account); absent while Pro isn't offered. */
  upgradeUrl?: string;
  /** provider_limit with plans "pro": about how many tokens of the model Pro gets a week. */
  approxTokensPerWeek?: number;
  /** trial_ended: the account's one-time trial, as /v1/me's `trial`. */
  trial?: DlTrial;
  /** model_not_allowed: the models this person can use (the service lists only those). */
  allowed?: string[];
  /**
   * dl Pro's prompt (quota_exceeded, basic_limit, starter_limit): the service sends it when this
   * free week's open models are used up and Pro is offered. `text` is shown as sent, then Upgrade.
   */
  proPrompt?: DlProPrompt;
}

/** dl Pro's prompt as the service sends it; older servers send none. */
export interface DlProPrompt {
  /** "You've hit this week's free limit. dl Pro: $7/month for higher limits and early access to new models." */
  text: string;
  /** Where Upgrade goes outside Autopilot (dl.new/account); Autopilot uses /upgrade instead. */
  upgradeUrl?: string;
}

/** The service's `proPrompt`, when well formed: one line of text, at most 300 characters. */
export function parseDlProPrompt(raw: unknown): DlProPrompt | undefined {
  if (!isRec(raw) || typeof raw.text !== "string") return undefined;
  const text = raw.text.trim();
  if (!text || text.length > 300 || /[\u0000-\u001f\u007f]/.test(text)) return undefined;
  const url = typeof raw.upgradeUrl === "string" && /^https:\/\/\S+$/.test(raw.upgradeUrl) && raw.upgradeUrl.length <= 200 ? raw.upgradeUrl : undefined;
  return { text, ...(url ? { upgradeUrl: url } : {}) };
}

/**
 * dl Pro's prompt as one line, with Upgrade: "You've hit this week's free limit. dl Pro: $7/month
 * for higher limits and early access to new models. Upgrade: /upgrade" (`autopilot upgrade` in
 * the CLI and headless runs).
 */
export function dlProPromptLine(prompt: DlProPrompt, where: DlWhere = "session"): string {
  return `${prompt.text} Upgrade: ${where === "session" ? "/upgrade" : "`autopilot upgrade`"}`;
}

// ── Plans, offers, invites and the queue (all optional: older servers send none) ──

/** Pro: a monthly plan with a bigger weekly allowance. */
export interface DlProOffer {
  priceUsdMonthly: number;
  /** The price exactly as the service wants it shown ("$3.99/month"); newer servers send it. */
  price?: string;
  /** Pro's weekly tokens, when the service says. */
  tokensPerWeek?: number;
  /** Pro's weekly dollar ceiling; null: tokens only. */
  usdPerWeek?: number | null;
  /** One short sentence about what Pro gives, from the service. */
  valueLine?: string;
}

/**
 * A one-time top-up. Newer servers sell usage dollars: `quantity` units of
 * `unitPriceUsd` (from `minQuantity` to `maxQuantity`), each adding
 * `usageMultiplier` times its price. Older servers sold tokens
 * (`priceUsd` for `tokens`).
 */
export interface DlTopupOffer {
  unitPriceUsd?: number;
  minQuantity?: number;
  maxQuantity?: number;
  usageMultiplier?: number;
  priceUsd?: number;
  tokens?: number;
  /** How long a top-up lasts, when the service says. */
  validDays?: number;
}

/** A dollar top-up offer (usage dollars, a quantity of $1 units), as opposed to the old token kind. */
export type DlUsdTopupOffer = DlTopupOffer & { unitPriceUsd: number; minQuantity: number; maxQuantity: number; usageMultiplier: number };

export function isUsdTopup(t: DlTopupOffer | undefined): t is DlUsdTopupOffer {
  return !!t && t.unitPriceUsd !== undefined && t.minQuantity !== undefined && t.maxQuantity !== undefined && t.usageMultiplier !== undefined;
}

/** Pro's price as the service says to show it ("$3.99/month"), never rounded here. */
export function dlProPrice(pro: DlProOffer): string {
  return pro.price ?? `${formatUsd(pro.priceUsdMonthly)}/month`;
}

export interface DlOffers {
  pro?: DlProOffer;
  topup?: DlTopupOffer;
}

/** A live monthly dl.new plan, supplied by the service alongside its top-up. */
export interface DlSubscriptionOffer {
  id: "starter" | "plus" | "max";
  name: string;
  priceUsd: number;
  promoPriceUsd?: number;
  description: string;
  checkoutUrl: string;
}

/** Plans are available to free and legacy-Pro accounts alike; legacy Pro stays at the billing portal. */
export function parseDlSubscriptions(raw: unknown): DlSubscriptionOffer[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const plans: DlSubscriptionOffer[] = [];
  for (const item of raw) {
    if (!isRec(item) || !["starter", "plus", "max"].includes(String(item.id))) continue;
    const price = numOf(item, "priceUsd");
    const first = numOf(item, "promoPriceUsd");
    const url = strOf(item, "checkoutUrl");
    const description = strOf(item, "description");
    if (!url || !/^https:\/\/dl\.new\/\?plan=(starter|plus|max)$/.test(url) || price === undefined || price <= 0 || !description || description.length > 400) continue;
    plans.push({
      id: item.id as DlSubscriptionOffer["id"],
      name: strOf(item, "name") ?? `dl.new ${String(item.id)[0]!.toUpperCase()}${String(item.id).slice(1)}`,
      priceUsd: price,
      ...(first !== undefined && first > 0 && first < price ? { promoPriceUsd: first } : {}),
      description: description.replace(/[\u0000-\u001f\u007f]/g, " "),
      checkoutUrl: url,
    });
  }
  return plans.length ? plans : undefined;
}

/** The person's invite link and what it has earned. */
export interface DlReferral {
  code?: string;
  link: string;
  joined: number;
  activeThisWeek: number;
  /** Bonus tokens a week earned so far. */
  bonusTokensPerWeek: number;
  /** The most bonus tokens a week invites can earn. */
  bonusCapPerWeek?: number;
  /**
   * Whether the bonus is added to this account's allowance (`referral.bonusApplies` in /v1/me).
   * False: it isn't (e.g. Pro, or a smaller free allowance), so `/usage` hides it. Undefined: an
   * older server that doesn't say; shown as before.
   */
  bonusApplies?: boolean;
  /**
   * What inviting earns, worded by the service (`referral.offer` in /v1/me), e.g. a credit on
   * a model. Shown as sent; without it the client shows only the link and the count, never a
   * reward of its own.
   */
  offer?: string;
}

/** A place in line for free tokens. */
export interface DlQueue {
  position: number;
  etaAt?: string;
}

export type DlPlan = "free" | "pro";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const numOf = (o: Rec, ...keys: string[]) => keys.map((k) => o[k]).find((v): v is number => typeof v === "number" && Number.isFinite(v));
const strOf = (o: Rec, ...keys: string[]) => keys.map((k) => o[k]).find((v): v is string => typeof v === "string" && v.trim() !== "");

/** Offers as the service sent them, keeping only complete ones. Undefined when there are none. */
export function parseDlOffers(raw: unknown): DlOffers | undefined {
  if (!isRec(raw)) return undefined;
  const out: DlOffers = {};
  if (isRec(raw.pro)) {
    const price = numOf(raw.pro, "priceUsdMonthly", "price_usd_monthly");
    const label = strOf(raw.pro, "price");
    const tokens = numOf(raw.pro, "tokensPerWeek", "tokens_per_week");
    const usd = numOf(raw.pro, "usdPerWeek", "usd_per_week");
    const valueLine = strOf(raw.pro, "valueLine", "value_line");
    if (price !== undefined && price > 0) {
      out.pro = {
        priceUsdMonthly: price,
        ...(label && label.length <= 40 ? { price: label.trim() } : {}),
        ...(tokens !== undefined && tokens > 0 ? { tokensPerWeek: tokens } : {}),
        ...(usd !== undefined && usd > 0 ? { usdPerWeek: usd } : raw.pro.usdPerWeek === null ? { usdPerWeek: null } : {}),
        ...(valueLine && valueLine.length <= 120 ? { valueLine: valueLine.trim() } : {}),
      };
    }
  }
  if (isRec(raw.topup)) {
    const days = numOf(raw.topup, "validDays", "valid_days");
    const valid = days !== undefined && days > 0 ? { validDays: days } : {};
    const unit = numOf(raw.topup, "unitPriceUsd", "unit_price_usd");
    const min = numOf(raw.topup, "minQuantity", "min_quantity");
    const max = numOf(raw.topup, "maxQuantity", "max_quantity");
    const multiplier = numOf(raw.topup, "usageMultiplier", "usage_multiplier");
    const price = numOf(raw.topup, "priceUsd", "price_usd");
    const tokens = numOf(raw.topup, "tokens");
    if (unit !== undefined && unit > 0 && min !== undefined && max !== undefined && Number.isInteger(min) && Number.isInteger(max) && min >= 1 && max >= min && multiplier !== undefined && multiplier > 0) {
      out.topup = { unitPriceUsd: unit, minQuantity: min, maxQuantity: max, usageMultiplier: multiplier, ...valid };
    } else if (price !== undefined && price > 0 && tokens !== undefined && tokens > 0) {
      out.topup = { priceUsd: price, tokens, ...valid };
    }
  }
  return out.pro || out.topup ? out : undefined;
}

/** The referral block of /v1/me, when it has a link. */
export function parseDlReferral(raw: unknown): DlReferral | undefined {
  if (!isRec(raw)) return undefined;
  const link = strOf(raw, "link", "url");
  if (!link) return undefined;
  const code = strOf(raw, "code");
  const cap = numOf(raw, "bonusCapPerWeek", "bonus_cap_per_week");
  // Plain text only (no control characters reach the terminal), and short enough for one line.
  const offer = strOf(raw, "offer")?.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return {
    ...(code ? { code } : {}),
    link,
    joined: Math.max(0, numOf(raw, "joined") ?? 0),
    activeThisWeek: Math.max(0, numOf(raw, "activeThisWeek", "active_this_week") ?? 0),
    bonusTokensPerWeek: Math.max(0, numOf(raw, "bonusTokensPerWeek", "bonus_tokens_per_week") ?? 0),
    ...(cap !== undefined && cap > 0 ? { bonusCapPerWeek: cap } : {}),
    ...(typeof raw.bonusApplies === "boolean" ? { bonusApplies: raw.bonusApplies } : {}),
    ...(offer && offer.length <= 80 ? { offer } : {}),
  };
}

/** The pools block of /v1/me, keeping only well-formed entries. Undefined when there are none. */
export function parseDlPools(raw: unknown): Record<string, DlPool> | undefined {
  if (!isRec(raw)) return undefined;
  const out: Record<string, DlPool> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!isRec(value)) continue;
    const tokensPerWeek = numOf(value, "tokensPerWeek", "tokens_per_week");
    const remaining = numOf(value, "remaining");
    if (tokensPerWeek === undefined || remaining === undefined) continue;
    const used = numOf(value, "usedThisWeek", "used_this_week") ?? Math.max(0, tokensPerWeek - remaining);
    const resetsAt = strOf(value, "resetsAt", "resets_at");
    const models = Array.isArray(value.models) ? value.models.filter((id): id is string => typeof id === "string") : [];
    const family = value.family === "gpt6" || value.family === "deepseek" ? value.family : undefined;
    const realTokensPerWeek = numOf(value, "realTokensPerWeek", "real_tokens_per_week");
    const realUsedThisWeek = numOf(value, "realUsedThisWeek", "real_used_this_week");
    out[name] = {
      tokensPerWeek,
      usedThisWeek: used,
      remaining,
      ...(resetsAt ? { resetsAt } : {}),
      models,
      ...(family ? { family } : {}),
      ...(realTokensPerWeek !== undefined && realTokensPerWeek >= 0 ? { realTokensPerWeek } : {}),
      ...(realUsedThisWeek !== undefined && realUsedThisWeek >= 0 ? { realUsedThisWeek } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The queue block of /v1/me: null or missing means not queued. */
export function parseDlQueue(raw: unknown): DlQueue | undefined {
  if (!isRec(raw)) return undefined;
  const position = numOf(raw, "position");
  if (position === undefined || position < 1) return undefined;
  const etaAt = strOf(raw, "etaAt", "eta_at");
  return { position: Math.round(position), ...(etaAt ? { etaAt } : {}) };
}

interface DlErrorBody {
  error?: Record<string, unknown>;
}

/** Where a message is shown: the sign-in (first run, /provider), `autopilot auth`, or a running session. */
export type DlWhere = "signin" | "cli" | "session";

/** What the service adds, for errors where it changes what to say. */
export interface DlErrorExtra extends DlErrorDetail, DlTimeOpts {
  /** Default "session". */
  where?: DlWhere;
  /** Picks dl's wording when dl started this process; default process.env. */
  env?: EnvLike;
}

/** The service's `{error:{code,…}}`, if the body is one. Reads both camelCase and snake_case extras. */
export function parseDlError(body: unknown): ({ code: string } & DlErrorDetail) | null {
  const e = (body as DlErrorBody | null)?.error;
  if (!e || typeof e !== "object" || typeof e.code !== "string") return null;
  const str = (...keys: string[]) => keys.map((k) => e[k]).find((v): v is string => typeof v === "string" && v !== "");
  const num = (...keys: string[]) => keys.map((k) => e[k]).find((v): v is number => typeof v === "number" && Number.isFinite(v));
  const message = str("message");
  const resetsAt = str("resetsAt", "resets_at", "pausedUntil", "paused_until");
  const retryAfter = num("retryAfter", "retry_after");
  const reason = str("reason");
  // The service's own number wins: a field, else "… under 30 days …" in its sentence.
  const fromMessage = message ? /\b(\d{1,4})\s*days?\b/i.exec(message)?.[1] : undefined;
  const minAccountAgeDays = num("minAccountAgeDays", "min_account_age_days", "minGithubAccountAgeDays") ?? (fromMessage ? Number(fromMessage) : undefined);
  const pausedForEveryone = e.pausedForEveryone === true || e.paused_for_everyone === true;
  const offers = parseDlOffers(e.offers);
  const subscriptions = parseDlSubscriptions(e.subscriptions);
  const referralLink = str("referralLink", "referral_link");
  const position = num("position");
  const etaAt = str("etaAt", "eta_at");
  const retryable = e.retryable === true;
  const request = str("request");
  const family = str("family");
  const alternative = str("alternative");
  const provider = str("provider");
  const plans = str("plans");
  const upgradeUrl = str("upgradeUrl", "upgrade_url");
  const approxTokensPerWeek = num("approxTokensPerWeek", "approx_tokens_per_week");
  const trial = parseDlTrial(e.trial);
  const allowed = Array.isArray(e.allowed) ? e.allowed.filter((id): id is string => typeof id === "string" && id !== "") : [];
  const proPrompt = parseDlProPrompt(e.proPrompt ?? e.pro_prompt);
  return {
    code: e.code,
    ...(message ? { message } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    ...(reason ? { reason } : {}),
    ...(minAccountAgeDays !== undefined && minAccountAgeDays > 0 ? { minAccountAgeDays } : {}),
    ...(pausedForEveryone ? { pausedForEveryone } : {}),
    ...(offers ? { offers } : {}),
    ...(subscriptions ? { subscriptions } : {}),
    ...(referralLink ? { referralLink } : {}),
    ...(position !== undefined && position >= 1 ? { position: Math.round(position) } : {}),
    ...(etaAt ? { etaAt } : {}),
    ...(family ? { family } : {}),
    ...(alternative ? { alternative } : {}),
    ...(provider ? { provider } : {}),
    ...(plans ? { plans } : {}),
    ...(upgradeUrl && /^https:\/\//.test(upgradeUrl) ? { upgradeUrl } : {}),
    ...(approxTokensPerWeek !== undefined && approxTokensPerWeek > 0 ? { approxTokensPerWeek } : {}),
    ...(retryable ? { retryable } : {}),
    ...(request ? { request } : {}),
    ...(trial ? { trial } : {}),
    ...(allowed.length > 0 ? { allowed } : {}),
    ...(proPrompt ? { proPrompt } : {}),
  };
}

/** Added to a below_bar or basic_limit refusal in a session when the service says where to ask (`request`). */
export const DL_REQUEST_HINT = "type /request to ask for more free tokens.";

/** The refusal's line, with the /request hint on its own line when the service sent `request` (sessions only). */
function withRequestHint(line: string, extra: DlErrorExtra, where: DlWhere): string {
  return extra.request && where === "session" ? `${line}\n${DL_REQUEST_HINT}` : line;
}

/** The free tier's transient codes: its own rate limit and its upstream's trouble. Retried with the shared policy. */
export const DL_RETRYABLE_CODES: ReadonlySet<string> = new Set(["rate_limited", "upstream_busy", "upstream_unavailable", "upstream_timeout"]);
/** Never retried, whatever the body says: free tokens are paused until the service tops up. */
export const DL_CREDIT_EXHAUSTED = "upstream_credit_exhausted";
/** upstream_busy without a Retry-After: wait this long. */
export const DL_BUSY_RETRY_AFTER_MS = 5_000;

/** Whether a free-tier error is worth trying again: a transient code, or any the service marks `retryable: true`. */
export function dlRetryable(code: string, retryable?: boolean): boolean {
  if (code === DL_CREDIT_EXHAUSTED) return false;
  return DL_RETRYABLE_CODES.has(code) || retryable === true;
}

/**
 * Why the free tier said no to a sign-in (or to a request), whatever the
 * service called it. Keys are service codes or `reason`s, old and new; add a
 * line here when the service grows a new one.
 */
export type DlDenial = "account_too_new" | "not_invited" | "cohort_full" | "too_many_signups" | "paused" | "ended";
export const DL_DENIALS: Readonly<Record<string, DlDenial>> = {
  // Sign-in (POST /v1/device/token, 400, reason = code).
  account_too_new: "account_too_new",
  invite_required: "not_invited",
  cohort_full: "cohort_full",
  too_many_signups: "too_many_signups",
  // Older service responses.
  not_invited: "not_invited",
  needs_invite: "not_invited",
  invalid_invite: "not_invited",
  // Paused for everyone: the kill switch, or the global budget (503, also during sign-in).
  service_paused: "paused",
  paused: "paused",
  global_weekly_budget_reached: "paused",
  weekly_budget: "paused",
  global_total_budget_reached: "paused",
  total_budget: "paused",
  // An older service's "the free tier has ended".
  ended: "ended",
};

/**
 * The denial for a code and reason: the reason is the more specific one, so
 * it wins. A response marked `pausedForEveryone` is a pause whatever its code.
 */
export function dlDenialOf(code: string, reason?: string, pausedForEveryone?: boolean): DlDenial | undefined {
  // access_denied without a known reason is the person declining in the browser.
  return (reason ? DL_DENIALS[reason] : undefined) ?? DL_DENIALS[code] ?? (pausedForEveryone ? "paused" : undefined);
}

/** The free tier's minimum account age, when the service didn't say. */
export const DL_MIN_ACCOUNT_AGE_DAYS = 30;

/** The one next step after leaving the free tier, worded for where it's read. */
function ownKeyNow(where: DlWhere): string {
  if (where === "session") return `Your own key works now: ${DL_SWITCH_HINT}`;
  if (where === "cli") return "Your own key still works: `autopilot connect`.";
  return "Your own key still works.";
}

/** The sentence for a sign-in denial (or the same refusal mid-session), with one next step. */
export function dlDenialLine(denial: DlDenial, extra: DlErrorExtra = {}): string {
  const where = extra.where ?? "signin";
  const again = where === "cli" ? `Run \`${DL_SIGN_IN_COMMAND}\` again and enter it in the browser.` : "Choose Free again and enter it in the browser.";
  const ownKey = where === "cli" ? "Or use your own API key: `autopilot connect`." : "Or use your own API key.";
  switch (denial) {
    case "account_too_new": {
      const days = extra.minAccountAgeDays && extra.minAccountAgeDays > 0 ? Math.round(extra.minAccountAgeDays) : DL_MIN_ACCOUNT_AGE_DAYS;
      if (where === "session") return `New GitHub accounts (under ${days} days) need an invite code for the free tier. ${ownKeyNow(where)}`;
      return `New GitHub accounts (under ${days} days) need an invite code for the free tier. Have one? ${again} ${ownKey}`;
    }
    case "not_invited":
      if (where === "session") return `This GitHub account isn't on the free tier. ${ownKeyNow(where)}`;
      return `This GitHub account was not admitted to the free tier. ${where === "cli" ? "Retry Free with autopilot auth directionally-local" : "Choose Free again to retry"}, or choose dl under Use my own API key to connect an existing dl key${where === "cli" ? " (autopilot connect)" : ""}.`;
    case "cohort_full":
      if (where === "session") return `The free tier is full right now. ${ownKeyNow(where)}`;
      return `The free tier is full right now. Use your own API key meanwhile.${where === "cli" ? " `autopilot connect` sets one up." : ""}`;
    case "too_many_signups":
      if (where === "session") return `Too many new free-tier accounts from this network today. ${ownKeyNow(where)}`;
      return `Too many new free-tier accounts from this network today. Try again tomorrow, or use your own API key.${where === "cli" ? " `autopilot connect` sets one up." : ""}`;
    case "paused": {
      const until = formatLocalTime(extra.resetsAt, extra);
      return `Free tokens are paused for everyone${until ? ` until ${until}` : ""}. ${ownKeyNow(where)}`;
    }
    case "ended":
      return `The free tier has ended. ${ownKeyNow(where)}`;
  }
}

/**
 * "Get dl Pro for $3.99/month: /upgrade" when the service offers Pro and the
 * account isn't on it (`autopilot upgrade` outside a session). Undefined otherwise.
 */
export function dlProLine(offers: DlOffers | undefined, o: { where?: DlWhere; plan?: DlPlan } = {}): string | undefined {
  if (!offers?.pro || o.plan === "pro") return undefined;
  return `Get dl Pro for ${dlProPrice(offers.pro)}: ${o.where === "cli" ? "`autopilot upgrade`" : "/upgrade"}`;
}

/**
 * "You've used this week's free usage. It's back Mon 09:00. To keep going now: /provider to use
 * your own key. Get dl Pro for $3.99/month: /upgrade" (the last sentence only when the service
 * offers Pro and the account isn't on it). On Pro, "this week's Pro usage".
 */
export function dlQuotaLine(resetsAt: string | undefined, o: DlTimeOpts & { where?: DlWhere; offers?: DlOffers; subscriptions?: DlSubscriptionOffer[]; plan?: DlPlan; limit?: string } = {}): string {
  const back = formatLocalTime(resetsAt ?? nextWeekStart(o.now), o);
  const next = o.where === "cli" ? "To keep going now, use your own key: `autopilot connect`." : `To keep going now: ${DL_SWITCH_HINT} to use your own key.`;
  const pro = !!o.subscriptions?.length && o.plan !== "pro" ? `Subscribe at ${o.subscriptions[0]!.checkoutUrl}, then run \`dl\` to link your dl.new key.` : dlProLine(o.offers, { ...(o.where ? { where: o.where } : {}), ...(o.plan ? { plan: o.plan } : {}) });
  const plan = o.plan === "pro" ? "Pro" : "free";
  // `limit` (dlLimitName): which of the week's limits ran out, when the refusal said.
  const lead = o.limit ? `You've hit this week's ${plan} ${o.limit}.` : `You've used this week's ${plan} usage.`;
  return `${lead} It's back ${back}. ${next}${pro ? ` ${pro}` : ""}`;
}

/** "You've used your 10M free trial tokens." ("your free trial tokens" when the size isn't known). */
export function dlTrialEndedTitle(tokens: number | undefined): string {
  return `You've used your ${tokens && tokens > 0 ? `${formatTokens(tokens)} ` : ""}free trial tokens.`;
}

/**
 * The trial is over (402 trial_ended): "You've used your 10M free trial tokens. Keep going with
 * dl Pro for $3.99/month or a top-up: /upgrade. Or use your own key: /provider." Pro is named only
 * when the service offers it; otherwise "Keep going with a top-up".
 */
export function dlTrialEndedLine(tokens: number | undefined, o: { where?: DlWhere; offers?: DlOffers; subscriptions?: DlSubscriptionOffer[] } = {}): string {
  const cli = o.where === "cli";
  const upgrade = cli ? "`autopilot upgrade`" : "/upgrade";
  const way = o.subscriptions?.length ? "a monthly plan" : o.offers?.pro ? `dl Pro for ${dlProPrice(o.offers.pro)} or a top-up` : "a top-up";
  const ownKey = cli ? "Or use your own key: `autopilot connect`." : `Or use your own key: ${DL_SWITCH_HINT}.`;
  return `${dlTrialEndedTitle(tokens)} Keep going with ${way}: ${upgrade}. ${ownKey}`;
}

/**
 * "about 3 days, by Fri": how long until free tokens start, in local time.
 * Undefined for a missing or unparseable time.
 */
export function formatEta(etaAt: string | undefined, o: DlTimeOpts = {}): string | undefined {
  const t = etaAt ? Date.parse(etaAt) : NaN;
  if (!Number.isFinite(t)) return undefined;
  const now = o.now ?? Date.now();
  const tz = o.timeZone ? { timeZone: o.timeZone } : {};
  const ms = t - now;
  if (ms <= 0) return "any time now";
  const hours = Math.max(1, Math.round(ms / 3_600_000));
  if (hours < 24) {
    const at = new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...tz });
    return `about ${hours} hour${hours === 1 ? "" : "s"}, by ${at}`;
  }
  const days = Math.round(hours / 24);
  const by =
    ms < WEEK_MS
      ? new Date(t).toLocaleDateString("en-US", { weekday: "short", ...tz })
      : new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", ...tz });
  return `about ${days} day${days === 1 ? "" : "s"}, by ${by}`;
}

/** "You're #214 in line for free tokens (about 3 days, by Fri)." */
export function dlQueuePlace(position: number | undefined, etaAt: string | undefined, o: DlTimeOpts = {}): string {
  const eta = formatEta(etaAt, o);
  const place = position && position > 0 ? `You're #${position} in line for free tokens` : "You're in line for free tokens";
  return `${place}${eta ? ` (${eta})` : ""}.`;
}

/** The queue said in a session or the CLI: the place in line, and the ways to start sooner. */
export function dlQueueLine(position: number | undefined, etaAt: string | undefined, o: DlTimeOpts & { where?: DlWhere } = {}): string {
  const next = o.where === "cli" ? "`autopilot invite` moves you up; `autopilot connect` uses your own key now." : `/invite moves you up; ${DL_SWITCH_HINT} uses your own key now.`;
  return `${dlQueuePlace(position, etaAt, o)} ${next}`;
}

/**
 * The plain sentence for a service error code. `extra` carries resetsAt /
 * retryAfter / reason from the error body or headers, and where it's shown.
 * Undefined for codes this client doesn't know (the caller shows the
 * service's own message).
 */
export function describeDlError(code: string, extra: DlErrorExtra = {}): string | undefined {
  const where = extra.where ?? "session";
  // Paused until the service tops up its credit: like the global pause, with the own-key way on.
  if (code === DL_CREDIT_EXHAUSTED) {
    const next = where === "session" ? `Your own key still works: ${DL_SWITCH_HINT}` : where === "cli" ? "Your own key still works: `autopilot connect`." : "Your own key still works.";
    return `Free tokens are paused while we top up. ${next}`;
  }
  const denial = dlDenialOf(code, extra.reason, extra.pausedForEveryone);
  if (denial) return dlDenialLine(denial, { ...extra, where });
  switch (code) {
    case "authorization_pending":
      return "Still waiting for you to approve the sign-in in your browser.";
    case "expired_token":
      return `The sign-in code expired before it was approved. ${where === "cli" ? `Run \`${DL_SIGN_IN_COMMAND}\` again` : "Choose Free again"} for a new code.`;
    case "access_denied":
      if (extra.reason === "device_taken") return "This device already has a free allowance under another GitHub account; sign in with that account instead.";
      return "The sign-in was declined in the browser, so nothing was saved.";
    case "invalid_grant":
      return dlSignInExpiredLine(extra.env);
    case "invalid_key":
      return DL_KEY_REFUSED_LINE;
    case "invalid_token":
      if (dlKeyMode((extra.env ?? process.env) as NodeJS.ProcessEnv)) return dlKeyRefusedLine(extra.env ?? process.env);
      return launchedByDl(extra.env ?? process.env)
        ? `The free tier didn't accept your sign-in. ${DL_FREE_SIGN_IN_AGAIN}`
        : `Directionally Local didn't accept your sign-in; sign in again with \`${DL_SIGN_IN_COMMAND}\`.`;
    case "quota_exceeded": {
      // Which limit ran out (the token allowance or the dollar one), named in either line.
      const limit = dlLimitName(extra.reason, extra.family);
      // dl Pro's prompt, when the service sent it (the free week's open models are used up).
      if (extra.proPrompt && lastMe?.plan !== "pro") return dlProPromptLine(dlNamedProPrompt(extra.proPrompt, limit), where);
      return dlQuotaLine(extra.resetsAt, { ...extra, where, ...planOf(lastMe), ...(limit ? { limit } : {}) });
    }
    case "trial_ended":
      // A new account's one-time trial is used up: Pro or a top-up from here (no weekly reset).
      return dlTrialEndedLine(extra.trial?.tokens ?? lastMe?.trial?.tokens, { where, ...(extra.offers ? { offers: extra.offers } : lastMe?.offers ? { offers: lastMe.offers } : {}) });
    case "basic_limit":
    case "starter_limit": {
      // A basic or starter account used its smaller weekly allowance: the same line, and where to ask for more.
      const limit = dlLimitName(extra.reason, extra.family);
      if (extra.proPrompt && lastMe?.plan !== "pro") return withRequestHint(dlProPromptLine(dlNamedProPrompt(extra.proPrompt, limit), where), extra, where);
      return withRequestHint(dlQuotaLine(extra.resetsAt, { ...extra, where, ...planOf(lastMe), ...(limit ? { limit } : {}) }), extra, where);
    }
    case "upstream_busy":
      return "The free tier is busy right now; try again shortly.";
    case "upstream_unavailable":
      return "The free tier's model host is unavailable right now; try again shortly.";
    case "upstream_timeout":
      return "The free tier's model host took too long to answer; try again shortly.";
    case "free_tier_queued":
      return dlQueueLine(extra.position, extra.etaAt, { ...extra, where });
    case "suspended":
      return `This Directionally Local account is suspended, so its requests are refused. ${ownKeyNow(where)}`;
    case "below_bar":
      // The account is below the free tier's bar; the service's sentence says who free tokens
      // are for and how to ask for credits anyway.
      return withRequestHint(
        extra.message ??
          "Free tokens are for established GitHub accounts. Email contact@directionallylocal.com and tell us what you want to build with dl, and we'll give you free credits. Or use your own API key with /provider.",
        extra,
        where,
      );
    case "dl_only":
      // Free tokens were used from another tool; the service's sentence says what to do.
      return extra.message ?? `Free tokens work inside dl only. For any other tool, pick a plan at ${DL_PLANS_URL}.`;
    case "free_plan_limit":
      // The dl.new Free plan's weekly allowance (402 free_plan_limit). The service's sentence names
      // the plan, the reset and where to upgrade, so show it as written; without one, write the
      // same points here. Either way this must not fall through to the presets' generic "out of
      // credit / add credit" wrapper, which is wrong for a weekly limit.
      return extra.message ?? `You've used this week's Free plan allowance. It's back ${formatLocalTime(extra.resetsAt ?? nextWeekStart(extra.now), extra)}. Pick a plan at ${DL_PLANS_URL} to keep going.`;
    case "free_capacity_full":
      // The shared Free weekly pool is full for everyone (402 free_capacity_full): not this
      // person's allowance, so say so and name when it opens again.
      return extra.message ?? `Free capacity is full this week. It opens again ${formatLocalTime(extra.resetsAt ?? nextWeekStart(extra.now), extra)}. Pick a plan at ${DL_PLANS_URL} to keep going.`;
    case "rate_limited": {
      const s = extra.retryAfter && extra.retryAfter > 0 ? Math.ceil(extra.retryAfter) : undefined;
      return `Directionally Local is limiting how fast you send requests; try again${s ? ` in ${s} second${s === 1 ? "" : "s"}` : " shortly"}.`;
    }
    case "provider_limit":
      // Sessions switch to the alternative on their own (dlProviderLimitAutoSwitch); this is the line when they can't.
      return extra.message ?? "This free model's provider is at its limit for now; pick another free model with /model.";
    case "model_not_allowed":
      return `The free tier serves ${dlUsableModels(extra.allowed).join(", ")}; pick one with /model.`;
    default:
      return undefined;
  }
}

/**
 * The free models this person can use, for the unknown-model refusal: the service's own list
 * when it sent one, else DeepSeek, plus GPT-6 only when the last /v1/me showed a GPT-6 budget.
 */
function dlUsableModels(allowed: string[] | undefined): string[] {
  if (allowed && allowed.length > 0) return allowed;
  const gpt6 = lastMe?.budgets?.gpt6?.usdPerWeek;
  const hasGpt6 = gpt6 === null || (typeof gpt6 === "number" && gpt6 > 0);
  return DL_FREE_MODELS.filter((model) => model.family !== "gpt6" || hasGpt6).map((model) => model.id);
}

// ── Device sign-in ───────────────────────────────────────────────────────

export interface DlDeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  intervalSec: number;
  expiresInSec: number;
}

export interface DlTokens {
  access_token: string;
  refresh_token: string;
  token_type?: string;
  expires_in?: number;
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function jsonPost(
  url: string,
  body: unknown,
  fetchImpl: typeof fetch | undefined,
  signal?: AbortSignal,
  opts: { hasKey?: boolean; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker } = {},
): Promise<Response> {
  return gatedFetch(
    url,
    {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": getUserAgent() },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    },
    {
      ...(opts.hasKey ? { hasKey: true } : {}),
      ...(opts.resolver ? { resolver: opts.resolver } : {}),
      ...(opts.warnings ? { warnings: opts.warnings } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    },
  );
}

/** A DlError for a parsed service error, worded for `where`, keeping what the service sent. */
function dlErrorFrom(err: { code: string } & DlErrorDetail, status: number, where: DlWhere, fallback: string): DlError {
  const { code, ...detail } = err;
  return new DlError(code, describeDlError(code, { ...detail, where }) ?? err.message ?? fallback, status, detail);
}

/** An error for a non-2xx response: the code's sentence, else the service's message, else the status. */
async function errorFrom(res: Response, what: string, where: DlWhere = "session"): Promise<DlError> {
  const err = parseDlError(await readJson(res));
  if (err) return dlErrorFrom(err, res.status, where, `${what} failed (HTTP ${res.status}).`);
  return new DlError("http_error", `${what} failed (HTTP ${res.status}).`, res.status);
}

/** Env var with an invite (referral) code to send with the sign-in; dl sets it after installing from dl.new/r/<code>. */
export const DL_REFERRAL_ENV = "DL_REFERRAL";

/** Env var with the install id dl sets when it installs Autopilot. */
export const DL_INSTALL_ID_ENV = "DL_INSTALL_ID";

/** An install id as it may be sent: 32 lowercase hex characters. Undefined otherwise. */
export function cleanInstallId(raw: string | undefined | null): string | undefined {
  const v = raw?.trim();
  return v && /^[0-9a-f]{32}$/.test(v) ? v : undefined;
}

/** A referral code as it may be sent: letters, digits, "-" and "_", or a dl.new/r/<code> link. Undefined otherwise. */
export function cleanReferralCode(raw: string | undefined | null): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  const fromLink = /\/r\/([A-Za-z0-9_-]{1,64})\/?$/.exec(v)?.[1];
  const code = fromLink ?? v;
  return /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : undefined;
}

/**
 * The referral code to send with the next sign-in: an explicit one, else
 * DL_REFERRAL, else the config's `pendingReferral` (written by dl), with
 * where it came from so the config one can be cleared once signed in.
 */
export async function pendingDlReferral(o: { explicit?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: string; from: "explicit" | "env" | "config" } | undefined> {
  const explicit = cleanReferralCode(o.explicit);
  if (explicit) return { code: explicit, from: "explicit" };
  const fromEnv = cleanReferralCode((o.env ?? process.env)[DL_REFERRAL_ENV]);
  if (fromEnv) return { code: fromEnv, from: "env" };
  const cfg = await readPersisted();
  const saved = cleanReferralCode(cfg?.pendingReferral ?? cfg?.providers?.[DL_PROVIDER_ID]?.pendingReferral);
  return saved ? { code: saved, from: "config" } : undefined;
}

/** Forget the config's pending referral (sent with a sign-in that went through). */
export async function clearPendingDlReferral(): Promise<void> {
  const cfg = await readPersisted();
  if (!cfg) return;
  const provider = cfg.providers?.[DL_PROVIDER_ID];
  if (cfg.pendingReferral === undefined && provider?.pendingReferral === undefined) return;
  const patch: Partial<AutopilotConfig> = { pendingReferral: undefined };
  if (provider?.pendingReferral !== undefined) {
    const { pendingReferral: _drop, ...rest } = provider;
    patch.providers = { ...cfg.providers, [DL_PROVIDER_ID]: rest };
  }
  await patchPersistedConfig(patch);
}

export async function startDlDeviceFlow(
  opts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; signal?: AbortSignal; where?: DlWhere; referralCode?: string; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker } = {},
): Promise<DlDeviceCode> {
  const url = `${dlOrigin(opts.env)}/v1/device/code`;
  const post = async (body: Record<string, string>): Promise<Response> => {
    try {
      return await jsonPost(url, body, opts.fetchImpl, opts.signal, { hasKey: true, ...(opts.resolver ? { resolver: opts.resolver } : {}), ...(opts.warnings ? { warnings: opts.warnings } : {}) });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      throw new DlError("network", `Couldn't reach Directionally Local at ${dlOrigin(opts.env)}: ${(e as Error).message}`);
    }
  };
  const referral = cleanReferralCode(opts.referralCode);
  const installId = cleanInstallId((opts.env ?? process.env)[DL_INSTALL_ID_ENV]);
  const body = (withReferral: boolean): Record<string, string> => ({
    ...(withReferral && referral ? { referral_code: referral } : {}),
    ...(installId ? { install_id: installId } : {}),
  });
  let res = await post(body(true));
  // A server that doesn't take this referral code (unknown, used up): sign in without it rather than not at all.
  if (!res.ok && referral && (res.status === 400 || res.status === 422)) {
    const err = parseDlError(await readJson(res.clone()));
    if (!err || !dlDenialOf(err.code, err.reason, err.pausedForEveryone)) res = await post(body(false));
  }
  if (!res.ok) throw await errorFrom(res, "Starting the Directionally Local sign-in", opts.where ?? "signin");
  const d = (await readJson(res)) as Partial<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    interval: number;
    expires_in: number;
  }> | null;
  if (!d?.device_code || !d.user_code || !d.verification_uri) {
    throw new DlError("bad_response", "Directionally Local returned an incomplete sign-in code; try again.");
  }
  return {
    deviceCode: d.device_code,
    userCode: d.user_code,
    verificationUri: d.verification_uri,
    verificationUriComplete: d.verification_uri_complete ?? d.verification_uri,
    intervalSec: d.interval && d.interval > 0 ? d.interval : 5,
    expiresInSec: d.expires_in && d.expires_in > 0 ? d.expires_in : 600,
  };
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Poll until the person approves the code. `authorization_pending` waits
 * another interval, `slow_down` adds five seconds to it (RFC 8628 §3.5);
 * every other error ends the sign-in with a DlError.
 */
export async function pollDlDeviceFlow(
  code: DlDeviceCode,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal; now?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; env?: NodeJS.ProcessEnv; where?: DlWhere; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker } = {},
): Promise<DlTokens> {
  const where = opts.where ?? "signin";
  const now = opts.now ?? Date.now;
  const wait = opts.sleep ?? sleep;
  const deadline = now() + code.expiresInSec * 1000;
  let intervalMs = code.intervalSec * 1000;
  const url = `${dlOrigin(opts.env)}/v1/device/token`;
  while (now() < deadline) {
    await wait(intervalMs, opts.signal);
    let res: Response;
    try {
      res = await jsonPost(url, { device_code: code.deviceCode }, opts.fetchImpl, opts.signal, { hasKey: true, ...(opts.resolver ? { resolver: opts.resolver } : {}), ...(opts.warnings ? { warnings: opts.warnings } : {}) });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      if (e instanceof HttpGateRefusalError) throw e;
      continue; // a dropped poll is retried at the next interval
    }
    const body = await readJson(res);
    if (res.ok) {
      const t = body as Partial<DlTokens> | null;
      if (!t?.access_token || !t.refresh_token) throw new DlError("bad_response", "Directionally Local finished the sign-in without tokens; try again.");
      return t as DlTokens;
    }
    const err = parseDlError(body);
    if (err?.code === "authorization_pending") continue;
    if (err?.code === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (err) throw dlErrorFrom(err, res.status, where, `Sign-in failed (HTTP ${res.status}).`);
    if (res.status >= 500) continue;
    throw new DlError("http_error", `Directionally Local sign-in failed (HTTP ${res.status}).`, res.status);
  }
  throw new DlError("expired_token", describeDlError("expired_token", { where })!);
}

// ── Token storage and refresh ────────────────────────────────────────────

/** Settings stored under providers.directionally-local. */
export function dlSettings(tokens: DlTokens, now = Date.now()): ProviderSettings {
  return {
    apiKey: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: now + (tokens.expires_in ?? 3600) * 1000,
  };
}

async function readPersisted(): Promise<Partial<AutopilotConfig> | null> {
  try {
    return JSON.parse(await readFile(configPath(), "utf8")) as Partial<AutopilotConfig>;
  } catch {
    return null;
  }
}

/** Classify the effective credential without refreshing device tokens or making requests. */
export async function dlEffectiveKeyMode(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const token = env[DL_TOKEN_ENV]?.trim() || (await readPersisted())?.providers?.[DL_PROVIDER_ID]?.apiKey;
  return dlKeyMode(env, token);
}

/** Save tokens under providers.directionally-local (config.json is written 0600), keeping other fields. */
export async function saveDlSettings(settings: ProviderSettings): Promise<void> {
  const cfg = await readPersisted();
  await patchPersistedConfig({
    providers: { ...cfg?.providers, [DL_PROVIDER_ID]: { ...cfg?.providers?.[DL_PROVIDER_ID], ...settings } },
  });
}

let refreshing: Promise<string> | null = null;

/** How long to wait before re-reading config.json once more after a lost refresh race. */
const ROTATED_RECHECK_MS = 750;

/**
 * The pair another process saved after rotating `usedRefreshToken`, if any.
 * Refresh tokens rotate, so with several sessions on one machine the loser of
 * a concurrent refresh gets `invalid_grant` for a token the winner already
 * swapped and saved. Re-read config.json (twice: the winner may still be
 * writing) and take its pair instead of asking to sign in again.
 */
async function rotatedElsewhere(usedRefreshToken: string, sleep: (ms: number) => Promise<void>): Promise<string | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(ROTATED_RECHECK_MS + Math.floor(Math.random() * ROTATED_RECHECK_MS));
    const s = (await readPersisted())?.providers?.[DL_PROVIDER_ID];
    if (s?.apiKey && s.refreshToken && s.refreshToken !== usedRefreshToken) return s.apiKey;
  }
  return undefined;
}

/** Exchange the refresh token for a new pair (the old refresh token stops working) and save it. */
export async function refreshDlTokens(
  refreshToken: string,
  opts: { fetchImpl?: typeof fetch; now?: number; env?: NodeJS.ProcessEnv; sleep?: (ms: number) => Promise<void>; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker } = {},
): Promise<string> {
  const res = await jsonPost(
    `${dlOrigin(opts.env)}/v1/token/refresh`,
    { refresh_token: refreshToken },
    opts.fetchImpl,
    undefined,
    { hasKey: true, ...(opts.resolver ? { resolver: opts.resolver } : {}), ...(opts.warnings ? { warnings: opts.warnings } : {}) },
  );
  if (!res.ok) {
    const err = await errorFrom(res, "Refreshing the Directionally Local sign-in");
    if (err.code === "invalid_grant") {
      const rotated = await rotatedElsewhere(refreshToken, opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
      if (rotated) return rotated;
    }
    throw err;
  }
  const t = (await readJson(res)) as Partial<DlTokens> | null;
  if (!t?.access_token) throw new DlError("bad_response", "Directionally Local returned no access token; sign in again.");
  await saveDlSettings(dlSettings({ access_token: t.access_token, refresh_token: t.refresh_token || refreshToken, ...(t.expires_in ? { expires_in: t.expires_in } : {}) }, opts.now));
  return t.access_token;
}

/** The refusal for key mode: the dl key's, or for the Autopilot key dl made, that dl stopped renewing it. */
function dlKeyRefusedLine(env: EnvLike): string {
  return isDlAutopilotKey(env[DL_TOKEN_ENV]) ? DL_AUTOPILOT_KEY_EXPIRED_LINE : DL_KEY_REFUSED_LINE;
}

/** How long Autopilot waits, after its key was refused, for dl to write a new one to the key file. */
export const DL_TOKEN_FILE_WAIT_MS = 10_000;
const DL_TOKEN_FILE_POLL_MS = 500;

/** The key in dl's key file (AUTOPILOT_DL_FREE_TOKEN_FILE), or undefined when there is none or it can't be read. */
async function readDlTokenFile(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const file = env[DL_TOKEN_FILE_ENV]?.trim();
  if (!file) return undefined;
  try {
    return (await readFile(file, "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The key dl gave this Autopilot. With a key file (the Autopilot key dl refreshes, autopilot-key.ts
 * in dl), the file's current key, else the environment's. With `force` (the key was just refused),
 * dl may be re-minting it (after the computer slept): wait up to DL_TOKEN_FILE_WAIT_MS for the
 * file to change, then go with what is there.
 */
async function dlEnvToken(env: NodeJS.ProcessEnv, fromEnv: string, force: boolean | undefined, sleep: (ms: number) => Promise<void>): Promise<string> {
  const first = (await readDlTokenFile(env)) ?? fromEnv;
  if (!force || !env[DL_TOKEN_FILE_ENV]?.trim() || !isDlAutopilotKey(first)) return first;
  for (let waited = 0; waited < DL_TOKEN_FILE_WAIT_MS; waited += DL_TOKEN_FILE_POLL_MS) {
    await sleep(DL_TOKEN_FILE_POLL_MS);
    const now = await readDlTokenFile(env);
    if (now && now !== first) return now;
  }
  return first;
}

/**
 * The current access token: AUTOPILOT_DL_FREE_TOKEN when set (never
 * refreshed; with AUTOPILOT_DL_FREE_TOKEN_FILE, the key dl keeps in that
 * file, read again after a 401), else the saved one, refreshed when it expires within a minute
 * or when `force` is set (after a 401 `invalid_token`). Undefined when nobody
 * has signed in. A rejected refresh (`invalid_grant`) throws a DlError asking
 * to sign in again; a network failure before expiry returns the saved token.
 */
export async function dlAccessToken(
  opts: { fetchImpl?: typeof fetch; now?: number; force?: boolean; env?: NodeJS.ProcessEnv; sleep?: (ms: number) => Promise<void>; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker } = {},
): Promise<string | undefined> {
  const env = opts.env ?? process.env;
  const fromEnv = env[DL_TOKEN_ENV]?.trim();
  if (fromEnv) return dlEnvToken(env, fromEnv, opts.force, opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))));
  if (refreshing) return refreshing;
  const now = opts.now ?? Date.now();
  const s = (await readPersisted())?.providers?.[DL_PROVIDER_ID];
  if (!s?.apiKey) return undefined;
  // A long-lived key must never refresh stale device credentials.
  if (s.apiKey.startsWith("dl_sk_")) return s.apiKey;
  const fresh = !s.expiresAt || s.expiresAt - now > 60_000;
  if (!opts.force && fresh) return s.apiKey;
  if (!s.refreshToken) {
    if (opts.force || (s.expiresAt && s.expiresAt <= now)) throw new DlError("invalid_grant", describeDlError("invalid_grant", { env })!);
    return s.apiKey;
  }
  refreshing = (async () => {
    try {
      return await refreshDlTokens(s.refreshToken!, { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}), ...(opts.sleep ? { sleep: opts.sleep } : {}), now, env, ...(opts.resolver ? { resolver: opts.resolver } : {}), ...(opts.warnings ? { warnings: opts.warnings } : {}) });
    } catch (e) {
      if (e instanceof DlError && e.status !== undefined && e.status < 500) throw e;
      // The service is unreachable: let the request go out with what we have.
      if (!opts.force && s.expiresAt && s.expiresAt > now) return s.apiKey!;
      throw e instanceof DlError ? e : new DlError("network", `Couldn't reach Directionally Local to refresh your sign-in: ${(e as Error).message}`);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// ── Account and allowance ────────────────────────────────────────────────

export interface DlAllowance {
  tokensPerWeek: number;
  usedThisWeek: number;
  remaining: number;
  resetsAt: string;
  /** The weekly spending allowance and what's spent of it (the service limits both). Null: no spending limit. */
  usdPerWeek?: number | null;
  spentUsdThisWeek?: number;
}

/** A weekly dollar budget: every GPT-6 model shares "gpt6"; DeepSeek has "deepseek". */
export type DlFamily = "gpt6" | "deepseek";

/** The DeepSeek model: where a GPT-6 limit points. */
export const DL_DEEPSEEK_MODEL = "deepseek/deepseek-v4.1-flash-1017";

/**
 * One weekly dollar budget, from /v1/me's `budgets`. `tokensThisWeek` counts every token
 * processed (prompt tokens with cached ones, plus completion tokens), when the server says.
 */
export interface DlBudget {
  /** Null: no dollar cap. */
  usdPerWeek: number | null;
  spentUsd: number;
  tokensThisWeek?: number;
}

/**
 * One weekly token pool: what a model tier has left this week. The service enforces counted
 * tokens (cached input weighted down); `realTokensPerWeek` and `realUsedThisWeek` are the same
 * as real tokens at the plan mix, when the service sends them (newer servers).
 */
export interface DlPool {
  tokensPerWeek: number;
  usedThisWeek: number;
  remaining: number;
  resetsAt?: string;
  /** The model ids that draw from this pool. */
  models: string[];
  /** The dollar budget the pool's models also draw from, when the service says. */
  family?: DlFamily;
  realTokensPerWeek?: number;
  realUsedThisWeek?: number;
}

/** How counted tokens become real ones (/v1/me `mix`): counted per real token, and the mix's label. */
export interface DlMix {
  countedFactor: number;
  label: string;
}

/** The thresholds a Full account must clear, as the service reports them. */
export interface DlThresholds {
  minAccountAgeDays: number;
  minPublicRepos: number;
  minContributions: number;
}

export interface DlMe {
  login: string;
  githubId?: number | string;
  allowance: DlAllowance;
  /** "full" or "starter": what this account may use (older servers don't say). */
  level?: "full" | "starter";
  /** Why the level is what it is, when the service says. */
  levelReason?: string | null;
  /** The thresholds a Full account must clear, when the service says. */
  thresholds?: DlThresholds;
  /** Each model tier's weekly allowance, when the service sends it (older servers don't). */
  pools?: Record<string, DlPool>;
  /** The two weekly dollar budgets, GPT-6 and DeepSeek, when the service sends them (older servers have one). */
  budgets?: Partial<Record<DlFamily, DlBudget>>;
  /** How the pools' counted tokens become real ones, when the service says (newer servers). */
  mix?: DlMix;
  models?: string[];
  /** "pro" once paid; free when the service doesn't say (older servers). */
  plan?: DlPlan;
  /** Bought top-up tokens not used yet (the old token top-ups). */
  topupTokensLeft?: number;
  /** Dollar top-ups: usage dollars left, and when the soonest-expiring one with usage left ends. */
  topupUsdLeft?: number;
  topupUsdExpiresAt?: string;
  /** A place in line for free tokens; undefined when not queued. */
  queue?: DlQueue;
  referral?: DlReferral;
  offers?: DlOffers;
  /** Monthly plans, preferred to a one-off top-up when the service offers them. */
  subscriptions?: DlSubscriptionOffer[];
  /**
   * A new account's one-time free trial (instead of a weekly free allowance), when the service
   * says; undefined for accounts on the weekly free allowance and on older servers.
   */
  trial?: DlTrial;
  /** A dl key's plan and this week's usage (/v1/usage), read with /v1/me in key mode. */
  planUsage?: DlPlanUsage;
}

/** The one-time free trial: tokens counted as prompt (cached included) plus completion, every free model together. */
export interface DlTrial {
  tokens: number;
  used: number;
  remaining: number;
  ended: boolean;
}

/** /v1/me's (or a trial_ended refusal's) `trial`, when well formed; undefined for null (not on trial) or anything else. */
export function parseDlTrial(raw: unknown): DlTrial | undefined {
  if (!isRec(raw)) return undefined;
  const tokens = raw.tokens;
  const used = raw.used;
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0 || typeof used !== "number" || !Number.isFinite(used)) return undefined;
  const remaining = typeof raw.remaining === "number" && Number.isFinite(raw.remaining) ? Math.max(0, raw.remaining) : Math.max(0, tokens - used);
  return { tokens, used: Math.max(0, used), remaining, ended: raw.ended === true || remaining <= 0 };
}

/** The trial that limits this account now: on trial and on the free plan (Pro and top-ups don't use it). */
export function dlActiveTrial(me: Pick<DlMe, "trial" | "plan"> | null | undefined): DlTrial | undefined {
  return me?.trial && me.plan !== "pro" ? me.trial : undefined;
}

/** "6.2M of 10M left", or "used up" once it's over. */
export function dlTrialLeftText(t: DlTrial): string {
  return t.ended ? "used up" : `${formatTokens(t.remaining)} of ${formatTokens(t.tokens)} left`;
}

/** One budget of /v1/me's `budgets`, kept only when well formed. */
function parseDlBudget(raw: unknown): DlBudget | undefined {
  if (!isRec(raw)) return undefined;
  const usd = raw.usdPerWeek;
  const spent = raw.spentUsd;
  if (!(usd === null || (typeof usd === "number" && Number.isFinite(usd) && usd >= 0)) || typeof spent !== "number" || !Number.isFinite(spent)) return undefined;
  const tokens = raw.tokensThisWeek;
  return { usdPerWeek: usd, spentUsd: Math.max(0, spent), ...(typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0 ? { tokensThisWeek: tokens } : {}) };
}

/** /v1/me's `budgets` (or `allowance.budgets`): both kept when well formed; undefined with neither. */
export function parseDlBudgets(raw: unknown): Partial<Record<DlFamily, DlBudget>> | undefined {
  if (!isRec(raw)) return undefined;
  const gpt6 = parseDlBudget(raw.gpt6);
  const deepseek = parseDlBudget(raw.deepseek);
  if (!gpt6 && !deepseek) return undefined;
  return { ...(gpt6 ? { gpt6 } : {}), ...(deepseek ? { deepseek } : {}) };
}

/** /v1/me's `mix`, when well formed: a counted-per-real factor in (0, 1] and a short label. */
function parseDlMix(raw: unknown): DlMix | undefined {
  if (!isRec(raw)) return undefined;
  const factor = raw.countedFactor;
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (typeof factor !== "number" || !Number.isFinite(factor) || factor <= 0 || factor > 1) return undefined;
  if (!label || label.length > 60 || /[\u0000-\u001f\u007f]/.test(label)) return undefined;
  return { countedFactor: factor, label };
}

/** The thresholds block of /v1/me, keeping only well-formed numbers. */
function parseDlThresholds(raw: unknown): DlThresholds | undefined {
  if (!isRec(raw)) return undefined;
  const age = raw.minAccountAgeDays;
  const repos = raw.minPublicRepos;
  const contributions = raw.minContributions;
  if (typeof age !== "number" || typeof repos !== "number" || typeof contributions !== "number") return undefined;
  return { minAccountAgeDays: age, minPublicRepos: repos, minContributions: contributions };
}

/**
 * /v1/me read defensively: the newer fields are kept only when well formed.
 * A queued account may have no allowance yet: it reads as an empty one.
 * Null when the body is neither.
 */
export function normalizeDlMe(raw: unknown): DlMe | null {
  if (!isRec(raw)) return null;
  const queue = parseDlQueue(raw.queue);
  const a = isRec(raw.allowance) && typeof raw.allowance.remaining === "number" ? (raw.allowance as unknown as DlAllowance) : undefined;
  if (!a && !queue) return null;
  const allowance: DlAllowance = a ?? { tokensPerWeek: 0, usedThisWeek: 0, remaining: 0, resetsAt: "" };
  const plan = raw.plan === "pro" || raw.plan === "free" ? raw.plan : undefined;
  const topup = numOf(raw, "topupTokensLeft", "topup_tokens_left");
  const topupUsd = numOf(raw, "topupUsdLeft", "topup_usd_left");
  const topupUsdExpiresAt = strOf(raw, "topupUsdExpiresAt", "topup_usd_expires_at");
  const referral = parseDlReferral(raw.referral);
  const offers = parseDlOffers(raw.offers);
  const subscriptions = parseDlSubscriptions(raw.subscriptions);
  const pools = parseDlPools(raw.pools);
  const level = raw.level === "full" || raw.level === "starter" ? raw.level : undefined;
  const levelReason = typeof raw.levelReason === "string" ? raw.levelReason : undefined;
  const thresholds = parseDlThresholds(raw.thresholds);
  const budgets = parseDlBudgets(raw.budgets) ?? (a ? parseDlBudgets((a as unknown as Record<string, unknown>).budgets) : undefined);
  const trial = parseDlTrial(raw.trial);
  const mix = parseDlMix(raw.mix);
  const { trial: _rawTrial, mix: _rawMix, ...rest } = raw;
  return {
    ...(rest as unknown as DlMe),
    login: typeof raw.login === "string" ? raw.login : "",
    allowance,
    ...(level ? { level } : {}),
    ...(levelReason !== undefined ? { levelReason } : {}),
    ...(thresholds ? { thresholds } : {}),
    ...(pools ? { pools } : {}),
    ...(budgets ? { budgets } : {}),
    ...(mix ? { mix } : {}),
    plan,
    topupTokensLeft: topup !== undefined ? Math.max(0, topup) : undefined,
    topupUsdLeft: topupUsd !== undefined ? Math.max(0, topupUsd) : undefined,
    topupUsdExpiresAt: topupUsdExpiresAt && Number.isFinite(Date.parse(topupUsdExpiresAt)) ? topupUsdExpiresAt : undefined,
    queue,
    referral,
    offers,
    ...(subscriptions ? { subscriptions } : {}),
    ...(trial ? { trial } : {}),
  };
}

/** The account last read from /v1/me in this process (for the invite and limit screens). */
let lastMe: DlMe | null = null;

/** `{plan}` from an account read, for the limit lines (nothing when unknown). */
function planOf(me: Pick<DlMe, "plan"> | null | undefined): { plan?: DlPlan } {
  return me?.plan ? { plan: me.plan } : {};
}
export function lastKnownDlMe(): DlMe | null {
  return lastMe;
}

/** Test hook: pretend /v1/me said this. */
export function setLastKnownDlMe(me: DlMe | null): void {
  lastMe = me;
}

/** The weekly grant last read from /v1/me in this process (for the 80% notice). */
let knownWeeklyTokens: number | undefined;

/** GET /v1/me with the access token (refreshed once on a 401 `invalid_token`). */
export async function fetchDlMe(
  opts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; token?: string; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker } = {},
): Promise<DlMe> {
  const call = (token: string) =>
    gatedFetch(
      `${dlOrigin(opts.env, token)}/v1/me`,
      {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "User-Agent": getUserAgent() },
        signal: AbortSignal.timeout(10_000),
      },
      { hasKey: true, ...(opts.warnings ? { warnings: opts.warnings } : {}), ...(opts.resolver ? { resolver: opts.resolver } : {}), ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
    );
  const authOpts = {
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.resolver ? { resolver: opts.resolver } : {}),
    ...(opts.warnings ? { warnings: opts.warnings } : {}),
  };
  let token = opts.token ?? (await dlAccessToken(authOpts));
  if (!token) throw new DlError("signed_out", dlSignedOutLine(opts.env));
  // A dl key (dl_sk_): its plan's usage too, read alongside (never fails the account read).
  const planUsage = isDlApiKey(token) ? fetchDlPlanUsage(token, authOpts) : undefined;
  let res = await call(token);
  if (res.status === 401 && !opts.token) {
    const err = parseDlError(await readJson(res.clone()));
    if (err?.code === "invalid_token") {
      token = await dlAccessToken({ ...authOpts, force: true });
      if (token) res = await call(token);
    }
  }
  if (!res.ok) throw await errorFrom(res, "Reading your Directionally Local allowance");
  const me = normalizeDlMe(await readJson(res));
  if (!me) throw new DlError("bad_response", "Directionally Local returned an unexpected account response.");
  const plan = await planUsage;
  if (plan) me.planUsage = plan;
  if (me.allowance.tokensPerWeek > 0) knownWeeklyTokens = me.allowance.tokensPerWeek;
  lastMe = me;
  return me;
}

/** The last 402 quota_exceeded this process saw, so /usage can say which limit was hit. */
let lastQuota: { reason?: string; resetsAt?: string } | null = null;
export function noteDlQuotaExceeded(info: { reason?: string; resetsAt?: string }): void {
  lastQuota = { ...(info.reason ? { reason: info.reason } : {}), ...(info.resetsAt ? { resetsAt: info.resetsAt } : {}) };
}

/** "Pro" or "Free": a missing plan (an older server) is the free tier. */
export function dlPlanName(me: Pick<DlMe, "plan">): "Pro" | "Free" {
  return me.plan === "pro" ? "Pro" : "Free";
}

/** "+30M a week of +50M" (or "+30M a week" with no cap). */
export function referralBonusText(r: Pick<DlReferral, "bonusTokensPerWeek" | "bonusCapPerWeek">): string {
  return `+${formatTokens(r.bonusTokensPerWeek)} a week${r.bonusCapPerWeek ? ` of +${formatTokens(r.bonusCapPerWeek)}` : ""}`;
}

/**
 * True when inviting still adds tokens: the free tier (not Pro), an invite
 * link, and the invite bonus below its cap.
 */
export function dlInviteCanAdd(me: DlMe | null | undefined): me is DlMe & { referral: DlReferral } {
  if (!me || me.plan === "pro" || !me.referral?.link) return false;
  return me.referral.bonusTokensPerWeek < (me.referral.bonusCapPerWeek ?? DL_INVITE_BONUS_CAP_TOKENS);
}

/** The weekly dollar cap when the service sends one (a positive number); undefined otherwise. */
function dollarCap(a: DlAllowance | undefined): number | undefined {
  return a && typeof a.usdPerWeek === "number" && a.usdPerWeek > 0 ? a.usdPerWeek : undefined;
}

/**
 * True when this week's allowance is used up: its dollar cap is spent, its tokens are gone, or
 * a 402 this week (same reset) said so.
 */
function weekUsedUp(a: DlAllowance): boolean {
  const cap = dollarCap(a);
  const seen = lastQuota && (!lastQuota.resetsAt || lastQuota.resetsAt === a.resetsAt) ? lastQuota : null;
  return a.remaining <= 0 || (cap !== undefined && (a.spentUsdThisWeek ?? 0) >= cap) || seen?.reason === "spend";
}

/** "this week: $1.20 of $3 free usage", or "limit reached, resets Mon 09:00" once it is used up. */
export function dlWeekUsageText(me: Pick<DlMe, "allowance" | "plan">, o: DlTimeOpts = {}): string | undefined {
  const a = me.allowance;
  const cap = dollarCap(a);
  if (weekUsedUp(a)) return `limit reached, resets ${formatLocalTime(a.resetsAt || nextWeekStart(o.now), o)}`;
  if (cap === undefined) return undefined;
  return `this week: ${formatUsd(a.spentUsdThisWeek ?? 0)} of ${formatUsd(cap)} ${me.plan === "pro" ? "Pro" : "free"} usage`;
}

/** /usage's hint while GPT-6's week is used up and DeepSeek's isn't. */
export const DL_GPT_LIMIT_HINT = "GPT-6 is used up this week; DeepSeek V4.1 Flash still has free usage: switch with /model.";

/** The budget's name as /usage and the header show it. */
export function dlFamilyLabel(family: DlFamily): string {
  return family === "gpt6" ? "gpt-6" : "deepseek";
}

/** True when a budget's dollars are spent this week. */
export function dlBudgetUsedUp(b: DlBudget): boolean {
  return typeof b.usdPerWeek === "number" && b.spentUsd >= b.usdPerWeek;
}

/** The plan mix when the service doesn't send one: 95.5% cached input (at 0.02), 3.8% fresh, 0.7% output. */
export const DL_DEFAULT_MIX: DlMix = { countedFactor: 0.955 * 0.02 + 0.038 + 0.007, label: "95.5% caching applied" };

/**
 * A family's weekly token limit (a smaller free level has one on DeepSeek besides its dollar
 * budget). `limit` and `used` are counted tokens, what the service enforces; `realLimit` and
 * `realUsed` the same as real tokens at the plan mix (`label`), what a person is shown.
 */
export interface DlTokenLimit {
  limit: number;
  used: number;
  realLimit: number;
  realUsed: number;
  label: string;
  usedUp: boolean;
  /** Used of the limit, 0 to 1. */
  share: number;
}

/** The pool's dollar budget: the service's `family`, else by name (older servers). */
function poolFamily(name: string, pool: DlPool): DlFamily | undefined {
  if (pool.family) return pool.family;
  return name === "deepseek" ? "deepseek" : undefined;
}

/**
 * The family's weekly token limit from /v1/me's pools: DeepSeek's one pool, when it has a token
 * cap (a smaller level; Full has none). GPT-6's models each have their own pool, so no one token
 * limit stands for the family: undefined, and its dollar budget is what /usage shows.
 */
export function dlTokenLimit(me: Pick<DlMe, "pools" | "mix">, family: DlFamily): DlTokenLimit | undefined {
  if (family !== "deepseek") return undefined;
  const pools = Object.entries(me.pools ?? {}).filter(([name, pool]) => poolFamily(name, pool) === family && pool.tokensPerWeek > 0);
  if (pools.length !== 1) return undefined;
  const pool = pools[0]![1];
  const mix = me.mix ?? DL_DEFAULT_MIX;
  const real = (counted: number) => Math.round(counted / mix.countedFactor);
  return {
    limit: pool.tokensPerWeek,
    used: pool.usedThisWeek,
    realLimit: pool.realTokensPerWeek ?? real(pool.tokensPerWeek),
    realUsed: pool.realUsedThisWeek ?? real(pool.usedThisWeek),
    label: mix.label,
    usedUp: pool.remaining <= 0,
    share: Math.min(1, Math.max(0, pool.usedThisWeek / pool.tokensPerWeek)),
  };
}

/**
 * The limit that binds a family this week: "tokens" when its token limit is used up or more of
 * it is used than of its dollars (or there is no dollar cap), else "spend".
 */
export function dlBindingLimit(b: DlBudget, tokens: DlTokenLimit | undefined): "tokens" | "spend" {
  if (!tokens) return "spend";
  if (tokens.usedUp) return "tokens";
  if (dlBudgetUsedUp(b)) return "spend";
  if (b.usdPerWeek === null) return "tokens";
  const usdShare = b.usdPerWeek > 0 ? b.spentUsd / b.usdPerWeek : 0;
  return tokens.share > usdShare ? "tokens" : "spend";
}

/** True when a family's week is over: its dollars are spent or its token limit is used up. */
export function dlFamilyUsedUp(me: Pick<DlMe, "budgets" | "pools" | "mix">, family: DlFamily): boolean {
  const b = me.budgets?.[family];
  return (b !== undefined && dlBudgetUsedUp(b)) || dlTokenLimit(me, family)?.usedUp === true;
}

/** Used of the binding limit, 0 to 100. */
function bindingPct(b: DlBudget, tokens: DlTokenLimit | undefined): number {
  if (dlBindingLimit(b, tokens) === "tokens" && tokens) return Math.min(100, Math.round(tokens.share * 100));
  return typeof b.usdPerWeek === "number" && b.usdPerWeek > 0 ? Math.min(100, Math.round((b.spentUsd / b.usdPerWeek) * 100)) : 0;
}

/** "~18.7M of ~18.7M tokens (95.5% caching applied)". */
function tokenLimitAmount(t: DlTokenLimit): string {
  return `~${formatTokens(t.realUsed)} of ~${formatTokens(t.realLimit)} tokens (${t.label})`;
}

/** "~11.2M left" (real tokens at the plan mix). */
function tokenLimitLeft(t: DlTokenLimit): string {
  return `~${formatTokens(Math.max(0, t.realLimit - t.realUsed))} left`;
}

/**
 * One budget's week, the limit that binds first:
 *
 *   $1.20 of $8 this week · 58M tokens                                  (dollars bind; tokens counted the normal way)
 *   ~7.5M of ~18.7M tokens (95.5% caching applied) this week            (a token limit binds)
 *   token limit reached: ~18.7M of ~18.7M tokens (95.5% caching applied), resets Mon 09:00
 *   spending limit reached: $8 of $8, resets Mon 09:00                  (dollars spent, a token limit too)
 *   limit reached, resets Mon 09:00                                     (dollars spent, the only limit)
 */
export function dlBudgetText(b: DlBudget, resetsAt: string | undefined, o: DlTimeOpts = {}, tokens?: DlTokenLimit): string {
  const back = formatLocalTime(resetsAt || nextWeekStart(o.now), o);
  if (tokens && dlBindingLimit(b, tokens) === "tokens") {
    return tokens.usedUp ? `token limit reached: ${tokenLimitAmount(tokens)}, resets ${back}` : `${tokenLimitAmount(tokens)} this week`;
  }
  if (dlBudgetUsedUp(b)) return tokens ? `spending limit reached: ${formatUsd(b.spentUsd)} of ${formatUsd(b.usdPerWeek ?? 0)}, resets ${back}` : `limit reached, resets ${back}`;
  const dollars = b.usdPerWeek === null ? `${formatUsd(b.spentUsd)} this week, no cap` : `${formatUsd(b.spentUsd)} of ${formatUsd(b.usdPerWeek)} this week`;
  return b.tokensThisWeek === undefined ? dollars : `${dollars} · ${formatTokens(b.tokensThisWeek)} tokens`;
}

/**
 * /usage's second line for a budget with a token limit: the limit that doesn't bind. Under a
 * binding token limit, "$0.22 of $8 spending limit · 21.4M tokens processed"; under binding
 * dollars, "token limit: ~2.1M of ~18.7M tokens (95.5% caching applied)". Undefined without one.
 */
export function dlBudgetDetail(b: DlBudget, tokens: DlTokenLimit | undefined): string | undefined {
  if (!tokens) return undefined;
  if (dlBindingLimit(b, tokens) === "spend") return `token limit: ${tokenLimitAmount(tokens)}`;
  const dollars = b.usdPerWeek === null ? `${formatUsd(b.spentUsd)} spent, no spending limit` : `${formatUsd(b.spentUsd)} of ${formatUsd(b.usdPerWeek)} spending limit`;
  return b.tokensThisWeek === undefined ? dollars : `${dollars} · ${formatTokens(b.tokensThisWeek)} tokens processed`;
}

/**
 * Which weekly limit a refusal hit, by name: "token limit on DeepSeek V4.1 Flash (~18.7M
 * tokens, 95.5% caching applied)" or "$8 spending limit on DeepSeek V4.1 Flash". `reason` is
 * the refusal's ("tokens" or "spend"); `family` the refusal's, else the one /v1/me shows used
 * up. Undefined without a known reason.
 */
export function dlLimitName(reason: string | undefined, family: string | undefined, me: DlMe | null = lastMe): string | undefined {
  if (reason !== "tokens" && reason !== "spend") return undefined;
  const families: DlFamily[] = ["deepseek", "gpt6"];
  const fam: DlFamily | undefined =
    family === "gpt6" || family === "deepseek"
      ? family
      : me
        ? families.find((f) => (reason === "tokens" ? dlTokenLimit(me, f)?.usedUp === true : me.budgets?.[f] !== undefined && dlBudgetUsedUp(me.budgets[f]!)))
        : undefined;
  const on = fam === "gpt6" ? " on GPT-6" : fam === "deepseek" ? " on DeepSeek V4.1 Flash" : "";
  if (reason === "tokens") {
    const t = fam && me ? dlTokenLimit(me, fam) : undefined;
    return `token limit${on}${t ? ` (~${formatTokens(t.realLimit)} tokens, ${t.label})` : ""}`;
  }
  const usd = fam ? me?.budgets?.[fam]?.usdPerWeek : undefined;
  return `${typeof usd === "number" && usd > 0 ? `${formatUsd(usd)} ` : ""}spending limit${on}`;
}

/**
 * dl Pro's prompt naming the limit: the service's generic "You've hit this week's free limit."
 * (older servers) becomes "You've hit this week's free token limit on …". A prompt that names
 * it already, or no known limit: as sent.
 */
export function dlNamedProPrompt(prompt: DlProPrompt, limit: string | undefined): DlProPrompt {
  if (!limit) return prompt;
  const text = prompt.text.replace(/^You've hit this week's free limit\./, `You've hit this week's free ${limit}.`);
  return text === prompt.text ? prompt : { ...prompt, text };
}

/** What a family has left, its binding limit's: "limit reached", "no cap", "$7.78 left" or "~11.2M left". */
function dlBudgetLeft(me: Pick<DlMe, "budgets" | "pools" | "mix">, family: DlFamily, b: DlBudget): string {
  if (dlFamilyUsedUp(me, family)) return "limit reached";
  const tokens = dlTokenLimit(me, family);
  if (tokens && dlBindingLimit(b, tokens) === "tokens") return tokenLimitLeft(tokens);
  return b.usdPerWeek === null ? "no cap" : `${formatUsd(Math.max(0, b.usdPerWeek - b.spentUsd))} left`;
}

/** Both budgets, GPT-6 first, when the service sent both (newer servers); undefined otherwise. */
function bothBudgets(me: Pick<DlMe, "budgets">): { gpt6: DlBudget; deepseek: DlBudget } | undefined {
  const b = me.budgets;
  return b?.gpt6 && b.deepseek ? { gpt6: b.gpt6, deepseek: b.deepseek } : undefined;
}

/** "$6.25 left · until Feb 10" for dollar top-ups; undefined with none left. */
export function dlTopupUsdText(me: Pick<DlMe, "topupUsdLeft" | "topupUsdExpiresAt">, o: DlTimeOpts = {}): string | undefined {
  const left = me.topupUsdLeft ?? 0;
  if (left <= 0) return undefined;
  const t = me.topupUsdExpiresAt ? Date.parse(me.topupUsdExpiresAt) : NaN;
  const until = Number.isFinite(t) ? ` · until ${new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(o.timeZone ? { timeZone: o.timeZone } : {}) })}` : "";
  return `${formatUsd(left)} left${until}`;
}

/** `/usage`: plan, this week's usage against the limit that binds, top-ups, invite bonus, queue, and when it resets (in local time). */
export function renderDlUsage(me: DlMe, now = Date.now(), timeZone?: string): string {
  if (me.planUsage) return renderDlPlanUsage(me.planUsage, timeZone ? { timeZone } : {});
  const a = me.allowance;
  const tz = timeZone ? { timeZone } : {};
  const t: DlTimeOpts = { now, ...tz };
  const pro = me.plan === "pro";
  const lines = [
    `Directionally Local ${pro ? "Pro" : "free tier"}${me.login ? ` · signed in as @${me.login}` : ""}`,
    `  plan            ${dlPlanName(me)}`,
  ];
  // A new account's one-time trial (free plan): what's left of it, never "back Monday".
  const trial = dlActiveTrial(me);
  if (trial) lines.push(`  trial           ${dlTrialLeftText(trial)}`);
  const topupUsd = dlTopupUsdText(me, t);
  if (me.queue) {
    lines.push(`  queue           ${dlQueuePlace(me.queue.position, me.queue.etaAt, t).replace(/^You're /, "").replace(/\.$/, "")}`);
    if (topupUsd) lines.push(`  top-up          ${topupUsd}`);
    if (me.topupTokensLeft && me.topupTokensLeft > 0) lines.push(`  top-up left     ${formatTokens(me.topupTokensLeft)} tokens`);
    if (me.referral) lines.push(`  invites         ${me.referral.joined} joined · /invite moves you up`);
    return lines.join("\n");
  }
  const budgets = bothBudgets(me);
  const cap = dollarCap(a);
  // With two budgets the week is over only when both are; the percentage is DeepSeek's (the larger one).
  // A family's week is over when its dollars are spent or its token limit (smaller levels' DeepSeek) is used up.
  const usedUp = budgets ? dlFamilyUsedUp(me, "gpt6") && dlFamilyUsedUp(me, "deepseek") : weekUsedUp(a);
  // With two budgets the percentage is DeepSeek's binding limit's (the larger budget).
  const pct = budgets
    ? bindingPct(budgets.deepseek, dlTokenLimit(me, "deepseek"))
    : cap !== undefined
      ? Math.min(100, Math.round(((a.spentUsdThisWeek ?? 0) / cap) * 100))
      : a.tokensPerWeek > 0
        ? Math.min(100, Math.round((a.usedThisWeek / a.tokensPerWeek) * 100))
        : 0;
  if (budgets) {
    // Two weekly budgets: each family's binding limit first (dollars, or a token limit when it
    // binds), and the other one on a second line when the family has both.
    const resets = a.resetsAt || undefined;
    for (const family of ["gpt6", "deepseek"] as const) {
      const tokens = dlTokenLimit(me, family);
      lines.push(`  ${dlFamilyLabel(family).padEnd(16)}${dlBudgetText(budgets[family], resets, t, tokens)}`);
      const detail = dlBudgetDetail(budgets[family], tokens);
      if (detail) lines.push(`${" ".repeat(18)}${detail}`);
    }
    if (dlFamilyUsedUp(me, "gpt6") && !dlFamilyUsedUp(me, "deepseek")) lines.push(`  ${DL_GPT_LIMIT_HINT}`);
  } else if (cap !== undefined) {
    // The dollar cap is what binds: show it first, and tokens only as what was used.
    lines.push(
      usedUp
        ? `  this week       ${dlWeekUsageText(me, t)}`
        : `  this week       ${formatUsd(a.spentUsdThisWeek ?? 0)} of ${formatUsd(cap)} ${pro ? "Pro" : "free"} usage (${pct}%)`,
      `  tokens          ${formatTokens(a.usedThisWeek)} used`,
    );
  } else {
    lines.push(`  used this week  ${formatTokens(a.usedThisWeek)} of ${formatTokens(a.tokensPerWeek)} tokens (${pct}%)`);
    lines.push(usedUp ? `  left            limit reached, resets ${formatLocalTime(a.resetsAt || nextWeekStart(now), t)}` : `  left            ${formatTokens(Math.max(0, a.remaining))} tokens`);
    // An older server that doesn't send the dollar cap: the free tier's usual one ($5); null means none.
    const limit = a.usdPerWeek === undefined && !pro ? DL_FREE_WEEKLY_USD : undefined;
    if (limit !== undefined) {
      const spent = typeof a.spentUsdThisWeek === "number" ? a.spentUsdThisWeek : undefined;
      lines.push(`  spending limit  ${spent === undefined ? `${formatUsd(limit)} a week` : `spent ${formatUsd(spent)} of ${formatUsd(limit)}`}`);
    }
  }
  if (topupUsd) lines.push(`  top-up          ${topupUsd}`);
  if (me.topupTokensLeft !== undefined && me.topupTokensLeft > 0) lines.push(`  top-up left     ${formatTokens(me.topupTokensLeft)} tokens`);
  // Only when the bonus is added to this allowance (an older server doesn't say: shown as before).
  if (me.referral && me.referral.bonusApplies !== false && (me.referral.bonusTokensPerWeek > 0 || me.referral.joined > 0)) {
    lines.push(`  invite bonus    ${referralBonusText(me.referral)} (${me.referral.joined} joined, ${me.referral.activeThisWeek} active this week)`);
  }
  lines.push(`  resets          ${formatReset(a.resetsAt || undefined, now, timeZone)}`);
  const topupLeft = (me.topupTokensLeft ?? 0) > 0 || (me.topupUsdLeft ?? 0) > 0;
  if (trial?.ended) {
    if (!topupLeft) lines.push(`  ${dlTrialEndedLine(trial.tokens, { ...(me.offers ? { offers: me.offers } : {}), ...(me.subscriptions ? { subscriptions: me.subscriptions } : {}) })}`);
    return lines.join("\n");
  }
  if (usedUp && !topupLeft) lines.push(`  ${dlQuotaLine(a.resetsAt || undefined, { ...t, ...(me.offers ? { offers: me.offers } : {}), ...(me.subscriptions ? { subscriptions: me.subscriptions } : {}), ...planOf(me) })}`);
  else if (pct >= 80 && !usedUp && !topupLeft) lines.push(`  You've used ${pct}% of this week's ${pro ? "Pro" : "free"} usage.`);
  else if (!usedUp && !pro) {
    const proLine = dlProLine(me.offers, planOf(me));
    if (proLine && pct >= 50) lines.push(`  ${proLine}`);
  }
  return lines.join("\n");
}

/**
 * The sign-in success line, from /v1/me:
 *
 *   ✓ Signed in as @octo · 10M free tokens to try dl                          (a new account's trial)
 *   ✓ Signed in as @octo · Free: DeepSeek V4.1 Flash, 10M tokens a week (95.5% caching applied) · back every Monday
 *   ✓ Signed in as @octo · dl Pro: $2 GPT-6 + $8 DeepSeek each week · back every Monday
 *   ✓ Signed in with your dl key · Starter: DeepSeek V4.1 Flash 62M tokens a week (95.5% caching applied)   (a dl key)
 *
 * Free accounts get DeepSeek only: no GPT-6 on the free line.
 *
 * An older server without both budgets: its weekly tokens. No account read: just "✓ Signed in".
 */
export function dlSignedInLine(me: DlMe | null, o: DlTimeOpts = {}): string {
  if (me?.planUsage) return dlPlanSignedInLine(me.planUsage);
  if (dlKeyMode()) return dlPlanSignedInLine(undefined);
  const who = `✓ Signed in${me?.login ? ` as @${me.login}` : ""}`;
  if (!me) return who;
  const trial = dlActiveTrial(me);
  if (trial) return trial.ended ? `${who} · your free trial is used up: /upgrade` : `${who} · ${formatTokens(trial.tokens)} free tokens to try dl`;
  const back = `back every ${localResetWeekday(me.allowance.resetsAt, o)}`;
  const pro = me.plan === "pro";
  const budgets = bothBudgets(me);
  if (budgets) {
    const part = (b: DlBudget, name: string) => (b.usdPerWeek === null ? `${name} uncapped` : `${formatUsd(b.usdPerWeek)} ${name}`);
    if (!pro && budgets.gpt6.usdPerWeek === 0 && budgets.deepseek.usdPerWeek === 0) return `${who} · no free usage on this account yet: /request`;
    if (pro) return `${who} · dl Pro: ${part(budgets.gpt6, "GPT-6")} + ${part(budgets.deepseek, "DeepSeek")} each week · ${back}`;
    const tokens = dlTokenLimit(me, "deepseek");
    const free = tokens ? `Free: DeepSeek V4.1 Flash, ~${formatTokens(tokens.realLimit)} tokens a week (${tokens.label})` : DL_FREE_PLAN_LINE;
    return `${who} · ${free} · ${back}`;
  }
  if (me.allowance.tokensPerWeek > 0) return `${who} · ${formatTokens(me.allowance.tokensPerWeek)} ${pro ? "Pro" : "free"} tokens a week · ${back}`;
  return who;
}

/**
 * Under the sign-in line on the free tier: "Your invite link: <link>
 * (/invite)". Undefined on Pro, without a link, or once invites can't add more.
 */
export function dlSignedInInviteLine(me: DlMe | null, where: DlWhere = "signin"): string | undefined {
  if (me?.planUsage || !dlInviteCanAdd(me)) return undefined;
  return `Your invite link: ${me.referral.link} (${where === "cli" ? "`autopilot invite`" : "/invite"})`;
}

/** The tip after a new free-tier sign-in: dl's other commands use the same free tokens. */
export const DL_OTHER_AGENTS_LINE = "Already use Claude Code or OpenCode? Run dl claude or dl opencode to use your free dl tokens there.";

/**
 * DL_OTHER_AGENTS_LINE, for the end of a new GitHub sign-in (not a saved one reused). Only
 * when dl started this process (it names dl's commands), and not on Pro or on an account
 * with nothing free to use (a used-up trial, or no free usage yet).
 */
export function dlSignedInAgentsLine(me: DlMe | null, env: EnvLike = process.env): string | undefined {
  // With a dl key, dl itself is what opened this: it already offers the other agents.
  if (!launchedByDl(env) || dlKeyMode(env as NodeJS.ProcessEnv) || me?.planUsage) return undefined;
  if (me) {
    if (me.plan === "pro") return undefined;
    if (dlActiveTrial(me)?.ended) return undefined;
    const budgets = bothBudgets(me);
    if (budgets && budgets.gpt6.usdPerWeek === 0 && budgets.deepseek.usdPerWeek === 0) return undefined;
  }
  return DL_OTHER_AGENTS_LINE;
}

/**
 * The session header's free-tier line: "free · 49.9M left · /invite for
 * more" (the hint only while invites can add more). Undefined without an
 * account read, on Pro, or in the queue.
 */
export function dlHeaderLine(me: DlMe | null): string | undefined {
  if (me?.planUsage) return dlPlanHeaderLine(me.planUsage);
  if (!me || me.plan === "pro" || me.queue) return undefined;
  const trial = dlActiveTrial(me);
  if (trial) return `free · trial: ${dlTrialLeftText(trial)}`;
  const a = me.allowance;
  const budgets = bothBudgets(me);
  if (budgets) {
    const part = (family: DlFamily, b: DlBudget) => `${dlFamilyLabel(family)} ${dlBudgetLeft(me, family, b)}`;
    // No GPT-6 budget (free accounts now): DeepSeek alone, never "GPT-6 $0 left".
    if (budgets.gpt6.usdPerWeek === 0) return dlFamilyUsedUp(me, "deepseek") ? `free · limit reached` : `free · ${part("deepseek", budgets.deepseek)}`;
    if (dlFamilyUsedUp(me, "gpt6") && dlFamilyUsedUp(me, "deepseek")) return `free · limit reached`;
    return `free · ${part("gpt6", budgets.gpt6)} · ${part("deepseek", budgets.deepseek)}`;
  }
  const cap = dollarCap(a);
  if (weekUsedUp(a)) return `free · limit reached`;
  if (cap !== undefined) return `free · ${formatUsd(Math.max(0, cap - (a.spentUsdThisWeek ?? 0)))} of ${formatUsd(cap)} left`;
  return `free · ${formatTokens(Math.max(0, a.remaining))} left`;
}

/**
 * The session header's free-tier line at startup: what's left this week for the session's
 * model, then the invite link and how many joined, and the service's own offer wording when
 * it sends one (`referral.offer`), e.g.
 *
 *   free · DeepSeek 850M left this week · invite friends: dl.new/r/abc (2 joined)
 *
 * Undefined without an account read, on Pro, or in the queue: nothing rather than a placeholder.
 */
export function dlStartLine(me: DlMe | null | undefined, modelId?: string): string | undefined {
  if (me?.planUsage) return dlPlanHeaderLine(me.planUsage, modelId);
  if (!me || me.plan === "pro" || me.queue) return undefined;
  // A new account's one-time trial: what's left of it (it never comes back Monday).
  const trial = dlActiveTrial(me);
  const parts = ["free", trial ? `trial: ${dlTrialLeftText(trial)}${trial.ended ? " · /upgrade" : ""}` : dlLeftThisWeek(me, modelId)];
  const r = me.referral;
  if (r?.link) {
    parts.push(`invite friends: ${r.link.replace(/^https?:\/\//, "")} (${r.joined} joined)`);
    if (r.offer) parts.push(r.offer);
  }
  return parts.join(" · ");
}

/** "DeepSeek 850M left this week", "$1.80 of $3 left this week" or "limit reached this week". */
function dlLeftThisWeek(me: DlMe, modelId?: string): string {
  const a = me.allowance;
  const model = DL_FREE_MODELS.find((entry) => entry.id === modelId);
  const label = model ? (model.family === "deepseek" ? "DeepSeek" : model.name) : undefined;
  const named = (text: string) => (label ? `${label} ${text}` : text);
  const budgets = bothBudgets(me);
  if (budgets) {
    const b = model ? budgets[model.family] : undefined;
    if (model && b) return named(`${dlBudgetLeft(me, model.family, b)} this week`);
    if (dlFamilyUsedUp(me, "gpt6") && dlFamilyUsedUp(me, "deepseek")) return "limit reached this week";
  }
  const pool = model ? me.pools?.[model.pool] : undefined;
  if (weekUsedUp(a) || (pool && pool.remaining <= 0)) return named("limit reached this week");
  const cap = dollarCap(a);
  if (cap !== undefined) return `${formatUsd(Math.max(0, cap - (a.spentUsdThisWeek ?? 0)))} of ${formatUsd(cap)} left this week`;
  return named(`${formatTokens(Math.max(0, pool ? pool.remaining : a.remaining))} left this week`);
}

/**
 * "49.9M of 50M left this week" for one free model, from /v1/me's pools. Undefined when the
 * service didn't send pools (an older server) or the model isn't one the free tier serves.
 */
export function dlModelAllowanceLine(modelId: string, me: DlMe | null = lastKnownDlMe()): string | undefined {
  const model = DL_FREE_MODELS.find((entry) => entry.id === modelId);
  // Two budgets (newer servers): the model's own budget, dollars and tokens counted the normal way.
  const budget = model && me?.budgets?.[model.family];
  if (me && budget && bothBudgets(me)) return dlBudgetText(budget, me.allowance.resetsAt || undefined, {}, dlTokenLimit(me, model.family));
  const pool = model && me?.pools?.[model.pool];
  if (!me || !pool) return undefined;
  // The limit that binds: the week's dollar cap when there is one, never "36M of 50M left" once it is spent.
  if (weekUsedUp(me.allowance) || pool.remaining <= 0) return `limit reached, resets ${formatLocalTime(pool.resetsAt || me.allowance.resetsAt || nextWeekStart())}`;
  const dollars = dlWeekUsageText(me);
  if (dollars) return dollars;
  return `${formatTokens(Math.max(0, pool.remaining))} of ${formatTokens(pool.tokensPerWeek)} left this week`;
}

/** Said once when GPT-6 is paused on the free tier and the session moves to DeepSeek V4.1 Flash. */
export const DL_GPT6_PAUSED_LINE = "GPT-6 isn't available on the free tier right now; switched to DeepSeek V4.1 Flash.";

/** True when /v1/me says GPT-6's weekly budget is $0: GPT-6 is paused on the free tier. */
export function dlGpt6Paused(me: Pick<DlMe, "budgets"> | null | undefined): boolean {
  return me?.budgets?.gpt6?.usdPerWeek === 0;
}

/** True for a free-tier GPT-6 model id. */
export function isDlGpt6Model(id: string | undefined): boolean {
  return !!id && DL_FREE_MODELS.some((entry) => entry.id === id && entry.family === "gpt6");
}

/** Said once when a gpt_limit with reason "security" moves the session to DeepSeek V4.1 Flash. */
export const DL_GPT6_SECURITY_LINE = "GPT-6 isn't available for security work on the free tier; switched to DeepSeek V4.1 Flash.";

const gpt6LinesShown = new Set<string>();
/** The GPT-6 switch line the first time it is asked for in this process; undefined after. */
export function takeDlGpt6PausedLine(line: string = DL_GPT6_PAUSED_LINE): string | undefined {
  if (gpt6LinesShown.has(line)) return undefined;
  gpt6LinesShown.add(line);
  return line;
}

/**
 * The free model to run this session on when the saved one can't run: GPT-6
 * is paused on the free tier (/v1/me gives GPT-6 a $0 budget) and the saved
 * model is a GPT-6 one, or its pool is empty this week (or the service no
 * longer offers it) while the default's isn't. Returns the config for this
 * session and a one-line notice (none when the paused line was already said),
 * and records the fallback so saving the config keeps the saved model for
 * later sessions. Null when the saved model is fine, isn't a free model, or
 * /v1/me didn't say enough to tell.
 */
export function freeModelFallback<T extends { model?: string }>(
  cfg: T,
  me: Pick<DlMe, "pools" | "models" | "topupTokensLeft" | "budgets"> | null,
): { cfg: T; notice?: string } | null {
  const saved = cfg.model;
  const model = DL_FREE_MODELS.find((entry) => entry.id === saved);
  const fallback = DL_FREE_MODELS.find((entry) => entry.id === DL_FREE_MODEL)!;
  if (!me || !saved || !model || model.id === fallback.id) return null;
  if (model.family === "gpt6" && dlGpt6Paused(me)) {
    setSessionModelFallback({ provider: DL_PROVIDER_ID, saved, used: fallback.id });
    const notice = takeDlGpt6PausedLine();
    return { cfg: { ...cfg, model: fallback.id }, ...(notice ? { notice } : {}) };
  }
  if (model.pool === fallback.pool) return null;
  // Bought tokens cover an empty pool.
  if ((me.topupTokensLeft ?? 0) > 0) return null;
  const pool = me.pools?.[model.pool];
  const notOffered = Array.isArray(me.models) && me.models.length > 0 && !me.models.includes(saved);
  const empty = !!pool && pool.remaining <= 0;
  if (!notOffered && !empty) return null;
  // Nothing gained when the default has nothing left either: the service's own limit message says why.
  const fallbackPool = me.pools?.[fallback.pool];
  if (fallbackPool && fallbackPool.remaining <= 0) return null;
  setSessionModelFallback({ provider: DL_PROVIDER_ID, saved, used: fallback.id });
  const why = empty ? `has no free tokens left this week` : `isn't available on your account`;
  return {
    cfg: { ...cfg, model: fallback.id },
    notice: `${model.name} ${why}, so this session runs on ${fallback.name}. ${model.name} stays your saved model for later sessions.`,
  };
}

/**
 * The GPT-6 limit (402 gpt_limit) on a free-tier GPT-6 model: switch the
 * session to the service's alternative and send the blocked turn again, once.
 * Returns the model to switch to and the line to show (only the first time
 * in this process), or null when the turn should get the usual limit screen:
 * not the free tier (own-key providers never get here), not a GPT-6 model,
 * already on the alternative, or this turn was itself the retry (no loop).
 * The same applies whatever the reason (a $0 GPT-6 budget, or "security").
 */
export function dlGptLimitAutoSwitch(o: {
  provider: string | undefined;
  model: string | undefined;
  code: string | undefined;
  alternative: string | undefined;
  /** The service's reason for the limit ("security": GPT-6 isn't offered for security work). */
  reason?: string | undefined;
  retried: boolean;
}): { model: string; notice?: string } | null {
  if (o.provider !== DL_PROVIDER_ID || o.code !== "gpt_limit" || o.retried) return null;
  const alternative = o.alternative && DL_FREE_MODELS.some((entry) => entry.id === o.alternative) ? o.alternative : DL_DEEPSEEK_MODEL;
  if (!isDlGpt6Model(o.model) || o.model === alternative) return null;
  const notice = takeDlGpt6PausedLine(o.reason === "security" ? DL_GPT6_SECURITY_LINE : DL_GPT6_PAUSED_LINE);
  return { model: alternative, ...(notice ? { notice } : {}) };
}

/**
 * The notice when an OpenAI model failed over to DeepSeek: short and honest, from the response's
 * `x-dl-fallback` header. Undefined when nothing fell back.
 */
let fallbackShown = false;
export function dlFallbackNotice(fallback: string | null | undefined, me: DlMe | null = lastKnownDlMe()): string | undefined {
  if (!fallback || fallbackShown) return undefined;
  fallbackShown = true;
  // A Starter account asked for GPT-6 and DeepSeek served it: say why, once, honestly.
  if (fallback === "starter") return dlStarterNotice(me);
  const model = DL_FREE_MODELS.find((entry) => entry.id === fallback);
  return `OpenAI didn't answer, so this turn ran on ${model?.name ?? fallback}.`;
}

/**
 * The honest Starter line, once per process: what it gets, why, and the ways up. The thresholds
 * and the allowance come from /v1/me, so the numbers are the service's, not hard-coded.
 */
export function dlStarterNotice(me: DlMe | null = lastKnownDlMe()): string {
  const t = me?.thresholds;
  const age = t?.minAccountAgeDays ?? 90;
  const repos = t?.minPublicRepos ?? 3;
  const contributions = t?.minContributions ?? 50;
  const tokens = me?.pools?.luna?.tokensPerWeek;
  const allowance = tokens ? `${formatTokens(tokens)} tokens a week` : "a small weekly allowance";
  return `Your account is on Starter: DeepSeek only, ${allowance}. GPT-6 unlocks when your GitHub account is ${age}+ days old with ${repos} public repos or ${contributions} contributions this year (turn on "show private contributions" on GitHub to count private work). Got an invite code? Run /logout, sign in to Free again and enter it on the sign-in page. Or bring your own key.`;
}

let noticeShownFor: string | null = null;

/**
 * The one-line notice once 80% of the week is used, from an inference
 * response's headers; shown once per week per process. Undefined otherwise.
 */
export function quotaNoticeFromHeaders(headers: Headers, opts: { weeklyTokens?: number; now?: number; timeZone?: string } = {}): string | undefined {
  const raw = headers.get("x-dl-tokens-remaining");
  if (raw === null) return undefined;
  const remaining = Number(raw);
  if (!Number.isFinite(remaining)) return undefined;
  const total = opts.weeklyTokens ?? knownWeeklyTokens ?? DL_FREE_WEEKLY_TOKENS;
  if (total <= 0 || remaining > total * 0.2) return undefined;
  const resetsAt = headers.get("x-dl-quota-resets-at") ?? "";
  if (noticeShownFor === resetsAt) return undefined;
  noticeShownFor = resetsAt;
  const used = Math.min(100, Math.max(80, Math.floor(((total - remaining) / total) * 100)));
  const pro = dlProLine(lastMe?.offers, planOf(lastMe));
  return `You've used ${used}% of this week's free Directionally Local tokens (${formatTokens(Math.max(0, remaining))} left, resets ${formatReset(resetsAt || undefined, opts.now, opts.timeZone)}); /usage has details.${pro ? ` ${pro}` : ""}`;
}

/** Test hook: forget the shown notice and the cached weekly grant. */
export function resetDlNoticeState(): void {
  noticeShownFor = null;
  fallbackShown = false;
  gpt6LinesShown.clear();
  lastMe = null;
  lastQuota = null;
  knownWeeklyTokens = undefined;
}

/** Device sign-in end to end: show the code, poll, save the tokens. Returns the access token. */
export async function dlSignIn(
  onCode: (code: DlDeviceCode) => void,
  opts: {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    env?: NodeJS.ProcessEnv;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    where?: DlWhere;
    /** `--referral <code>`: wins over DL_REFERRAL and the config's pending referral. */
    referralCode?: string;
  } = {},
): Promise<string> {
  const referral = await pendingDlReferral({ ...(opts.referralCode ? { explicit: opts.referralCode } : {}), ...(opts.env ? { env: opts.env } : {}) }).catch(() => undefined);
  const code = await startDlDeviceFlow({ ...opts, ...(referral ? { referralCode: referral.code } : {}) });
  onCode(code);
  const tokens = await pollDlDeviceFlow(code, opts);
  await saveDlSettings(dlSettings(tokens));
  // Signed in: the referral has been used (or the account already had one); don't send it again.
  if (referral) await clearPendingDlReferral().catch(() => undefined);
  // Approved in the browser: bring the terminal back (macOS; silent otherwise).
  void import("../util/refocus-terminal.js").then((m) => m.refocusTerminal(opts.env ? { env: opts.env } : {})).catch(() => {});
  return tokens.access_token;
}

// ── Billing ──────────────────────────────────────────────────────────────

export type DlProduct = "pro" | "topup";

/** An authorized call to the service, refreshing the access token once after a 401 `invalid_token`. */
async function dlAuthedPost(
  path: string,
  body: unknown,
  opts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker },
  what: string,
): Promise<unknown> {
  const env = {
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.resolver ? { resolver: opts.resolver } : {}),
    ...(opts.warnings ? { warnings: opts.warnings } : {}),
  };
  const call = (token: string) =>
    gatedFetch(
      `${dlOrigin(opts.env)}${path}`,
      {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}`, "User-Agent": getUserAgent() },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
      { hasKey: true, ...(opts.warnings ? { warnings: opts.warnings } : {}), ...(opts.resolver ? { resolver: opts.resolver } : {}), ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
    );
  let token = await dlAccessToken(env);
  if (!token) throw new DlError("signed_out", dlSignedOutLine(opts.env));
  let res: Response;
  try {
    res = await call(token);
    if (res.status === 401) {
      const err = parseDlError(await readJson(res.clone()));
      if (err?.code === "invalid_token") {
        token = await dlAccessToken({ ...env, force: true });
        if (token) res = await call(token);
      }
    }
  } catch (e) {
    if (e instanceof DlError) throw e;
    if (e instanceof HttpGateRefusalError) throw new DlError("network", e.message);
    throw new DlError("network", `Couldn't reach Directionally Local: ${(e as Error).message}`);
  }
  if (res.status === 404 || res.status === 405) throw new DlError("unsupported", "Paid plans aren't available from this Directionally Local server yet.", res.status);
  if (!res.ok) throw await errorFrom(res, what);
  return readJson(res);
}

function urlFrom(body: unknown, what: string): string {
  const url = isRec(body) ? strOf(body, "url") : undefined;
  if (!url || !/^https:\/\//i.test(url)) throw new DlError("bad_response", `Directionally Local returned no link for ${what}; try again.`);
  return url;
}

/** POST /v1/billing/checkout: the payment page for Pro or a top-up (`quantity`: a dollar top-up's $1 units). */
export async function dlCheckout(
  product: DlProduct,
  opts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; quantity?: number; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker } = {},
): Promise<string> {
  const body = product === "topup" && opts.quantity !== undefined ? { product, quantity: opts.quantity } : { product };
  return urlFrom(await dlAuthedPost("/v1/billing/checkout", body, opts, "Starting the checkout"), "the checkout");
}

/** POST /v1/billing/portal: where a Pro plan is managed or cancelled. */
export async function dlBillingPortal(opts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker } = {}): Promise<string> {
  return urlFrom(await dlAuthedPost("/v1/billing/portal", {}, opts, "Opening the billing page"), "the billing page");
}

// ── Sign-out ─────────────────────────────────────────────────────────────

/** What signing out did on the service: revoked, not offered there yet (404), unreachable, or nothing to revoke. */
export type DlRevokeResult = "revoked" | "unsupported" | "unreachable" | "nothing";

/**
 * Ask the service to revoke a sign-in: POST /v1/token/revoke with the refresh
 * token (and the access token as Bearer). A 404 counts as already signed
 * out on the service; local tokens are cleared either way.
 */
export async function revokeDlTokens(
  tokens: { accessToken?: string; refreshToken?: string },
  opts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; resolver?: HostResolver; warnings?: PrivateHttpWarningTracker } = {},
): Promise<DlRevokeResult> {
  if (!tokens.accessToken && !tokens.refreshToken) return "nothing";
  try {
    const res = await gatedFetch(
      `${dlOrigin(opts.env)}/v1/token/revoke`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": getUserAgent(),
          ...(tokens.accessToken ? { Authorization: `Bearer ${tokens.accessToken}` } : {}),
        },
        body: JSON.stringify(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
        signal: AbortSignal.timeout(5_000),
      },
      { hasKey: true, ...(opts.warnings ? { warnings: opts.warnings } : {}), ...(opts.resolver ? { resolver: opts.resolver } : {}), ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
    );
    if (res.status === 404 || res.status === 405) return "unsupported";
    // An already-invalid token is as good as revoked.
    if (res.ok || res.status === 400 || res.status === 401) return "revoked";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}

/** The free-tier fields kept under providers.directionally-local that are credentials. */
export const DL_CREDENTIAL_FIELDS = ["apiKey", "refreshToken", "expiresAt"] as const;

/** Drop the free tier's credentials from its saved settings, keeping anything else (base URL, model). */
export function withoutDlCredentials(settings: ProviderSettings | undefined): ProviderSettings {
  const next: ProviderSettings = { ...settings };
  for (const k of DL_CREDENTIAL_FIELDS) delete next[k];
  return next;
}

/** One line saying exactly what signing out removed, and what the service did. */
export function dlSignOutLine(r: { removedAccess: boolean; removedRefresh: boolean; revoke: DlRevokeResult; path: string; envToken?: boolean }): string {
  const removed = [r.removedAccess ? "access token" : "", r.removedRefresh ? "refresh token" : ""].filter(Boolean);
  const parts: string[] = [];
  if (removed.length === 0) parts.push(`No Directionally Local free-tier sign-in was saved in ${r.path}; nothing was removed.`);
  else parts.push(`Removed the Directionally Local free-tier ${removed.join(" and ")} from ${r.path}.`);
  if (r.revoke === "revoked") parts.push("The service revoked the sign-in.");
  else if (r.revoke === "unsupported") parts.push("The service had nothing to revoke.");
  else if (r.revoke === "unreachable") parts.push("Couldn't reach the service to revoke it; the refresh token stops working on its own within 30 days.");
  if (r.envToken) parts.push(`${DL_TOKEN_ENV} is still set in your environment.`);
  return parts.join(" ");
}

/**
 * `autopilot auth logout directionally-local`: revoke on the service (best
 * effort), then remove the access and refresh tokens from config.json.
 */
export async function dlSignOut(opts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const cfg = await readPersisted();
  const s = cfg?.providers?.[DL_PROVIDER_ID];
  const tokens = { ...(s?.apiKey ? { accessToken: s.apiKey } : {}), ...(s?.refreshToken ? { refreshToken: s.refreshToken } : {}) };
  const revoke = await revokeDlTokens(tokens, opts);
  if (s && (s.apiKey || s.refreshToken || s.expiresAt)) {
    await patchPersistedConfig({ providers: { ...cfg?.providers, [DL_PROVIDER_ID]: withoutDlCredentials(s) } });
  }
  return dlSignOutLine({
    removedAccess: !!s?.apiKey,
    removedRefresh: !!s?.refreshToken,
    revoke,
    path: configPath(),
    envToken: !!(opts.env ?? process.env)[DL_TOKEN_ENV]?.trim(),
  });
}
