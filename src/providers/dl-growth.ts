/**
 * The free tier's ways on when it runs out: the live dl.new monthly plans first,
 * then a one-off top-up (or legacy Pro on an older server), asking
 * for more free usage, your own key, or your own GPUs. What each screen and command says, the checkout (open the
 * payment page, then watch /v1/me until the plan or top-up shows), and the
 * one-time invite tip after a first win. Renderer-free so it can be tested:
 * the Camouflage view and the CLI supply the prompts, the browser and the
 * clock.
 *
 * Every field the service adds for this is optional: an older server sends
 * no offers (Pro and top-up are hidden) and no referral (invites are hidden).
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentCallbacks } from "../agent/loop.js";
import { statePath } from "../util/app-dirs.js";
import { createsGhPr } from "../util/pr-footer.js";
import {
  DL_DEEPSEEK_MODEL,
  DL_INVITE_BONUS_TOKENS,
  DL_SWITCH_HINT,
  dlCheckout,
  dlEffectiveKeyMode,
  dlProPrice,
  dlProPromptLine,
  dlLimitName,
  dlNamedProPrompt,
  dlQueuePlace,
  dlTrialEndedLine,
  dlTrialEndedTitle,
  isUsdTopup,
  lastKnownDlMe,
  fetchDlMe,
  formatLocalTime,
  formatTokens,
  formatUsd,
  nextWeekStart,
  referralBonusText,
  type DlErrorDetail,
  type DlMe,
  type DlOffers,
  type DlPlan,
  type DlProduct,
  type DlProOffer,
  type DlSubscriptionOffer,
  type DlTimeOpts,
  type DlTopupOffer,
  type DlUsdTopupOffer,
  type DlWhere,
} from "./directionally-local.js";
import { DL_PLANS_URL } from "./dl-plan.js";

export const DL_UPGRADE_CONNECT_LINE = "After you subscribe, run `dl` to link your dl.new key to this computer.";

/** What each friend who starts using dl adds a week, for both of you. */
export const DL_REFERRAL_BONUS_TOKENS = DL_INVITE_BONUS_TOKENS;
export const DL_UPGRADE_COMMAND = "autopilot upgrade";
export const DL_INVITE_COMMAND = "autopilot invite";
/** How often and how long the checkout watches /v1/me for the payment. */
export const DL_CHECKOUT_POLL_MS = 5_000;
export const DL_CHECKOUT_TIMEOUT_MS = 10 * 60_000;

// ── Copy ─────────────────────────────────────────────────────────────────

/**
 * The GPT-6 limit (402 gpt_limit): GPT-6's week is used up, DeepSeek's isn't. One line, with the
 * way on; it resets with the week.
 */
export function dlGptLimitTitle(resetsAt: string | undefined, o: DlTimeOpts & { plan?: DlPlan } = {}): string {
  const free = o.plan === "pro" ? "" : " free";
  return `You've used this week's GPT-6 allowance (back ${formatLocalTime(resetsAt ?? nextWeekStart(o.now), o)}). DeepSeek V4.1 Flash still has${free} usage this week.`;
}

/** The GPT-6 limit's first choice: one keypress to DeepSeek and the blocked request goes again. */
export const DL_SWITCH_DEEPSEEK_LABEL = "Switch to DeepSeek V4.1 Flash and continue";

/** "You've used this week's free usage. It's back Mon 09:00." ("Pro usage" on Pro.) */
export function dlLimitTitle(resetsAt: string | undefined, o: DlTimeOpts & { plan?: DlPlan; limit?: string } = {}): string {
  const plan = o.plan === "pro" ? "Pro" : "free";
  // `limit` (dlLimitName): which of the week's limits ran out, when the refusal said.
  const lead = o.limit ? `You've hit this week's ${plan} ${o.limit}.` : `You've used this week's ${plan} usage.`;
  return `${lead} It's back ${formatLocalTime(resetsAt ?? nextWeekStart(o.now), o)}.`;
}

/** "You're #214 in line for free tokens (about 3 days, by Fri). Each friend who starts using dl moves you up." */
export function dlQueueTitle(position: number | undefined, etaAt: string | undefined, o: DlTimeOpts = {}): string {
  return `${dlQueuePlace(position, etaAt, o)} Each friend who starts using dl moves you up.`;
}

/** The queue's invite choice: a friend who starts using dl moves you up the line. */
export function inviteLabel(): string {
  return "Invite a friend (moves you up the line)";
}

/** dl Pro's prompt's one action (phase 1): Checkout for Pro. */
export const DL_UPGRADE_LABEL = "Upgrade";

/** "Get dl Pro: $3.99/month" (the price exactly as the service sends it). */
export function proLabel(pro: DlProOffer, lead = "Get dl Pro"): string {
  return `${lead}: ${dlProPrice(pro)}`;
}

/** "Top up from $2" for dollar top-ups; the old token kind: "Top up 50M tokens — $3, one time". */
export function topupLabel(t: DlTopupOffer): string {
  if (isUsdTopup(t)) return `Top up from ${formatUsd(t.unitPriceUsd * t.minQuantity)}`;
  return `Top up ${formatTokens(t.tokens ?? 0)} tokens — ${formatUsd(t.priceUsd ?? 0)}, one time`;
}

/** "each $1 adds $1.25 of usage, lasts 90 days" (dollar top-ups); "lasts 30 days" (the token kind). */
export function topupDescription(t: DlTopupOffer): string | undefined {
  const days = t.validDays ? `lasts ${t.validDays} days` : undefined;
  if (!isUsdTopup(t)) return days;
  const each = `each ${formatUsd(t.unitPriceUsd)} adds ${formatUsd(t.unitPriceUsd * t.usageMultiplier)} of usage`;
  return days ? `${each}, ${days}` : each;
}

/** Said after choosing "Run it on your own GPUs". */
export const DL_GPU_LINE = "Run it on your own GPUs: `dl model up` serves an open model on this machine's Nvidia GPU and points Autopilot at it.";

export type DlChoice = "pro" | "topup" | "plans" | "starter" | "plus" | "max" | "request" | "own-key" | "gpus" | "invite" | "deepseek";
export interface DlChoiceOption {
  value: DlChoice;
  label: string;
  description?: string;
}

/**
 * The choices on a screen, in order. Out of free usage: dl Pro first (when
 * the service offers it and the account isn't on it), a dollar top-up, ask
 * for more free usage, your own key, your own GPUs. Queued: invite (with a
 * link), Pro, your own key. `upgrade` is /upgrade: Pro and the top-up.
 */
/** A current plan choice, ordered by the live catalog (Starter first). */
export function subscriptionChoice(p: DlSubscriptionOffer): DlChoiceOption {
  const first = p.promoPriceUsd;
  return {
    value: p.id,
    label: `Subscribe to ${p.name.replace(/^dl\.new /, "dl.new ")} — ${first !== undefined ? `${formatUsd(first)} first month, then ${formatUsd(p.priceUsd)}/month` : `${formatUsd(p.priceUsd)}/month`}`,
    description: p.description,
  };
}

export function topupSecondaryLabel(t: DlTopupOffer): string {
  return `${topupLabel(t)} · one-time credit for this account`;
}

export function dlScreenChoices(kind: DlScreen["kind"], o: { offers?: DlOffers; subscriptions?: DlSubscriptionOffer[]; referralLink?: string; plan?: DlPlan; proPrompt?: string }): DlChoiceOption[] {
  const out: DlChoiceOption[] = [];
  const subscriptions = o.plan === "pro" ? [] : o.subscriptions ?? [];
  const pro = o.offers?.pro && o.plan !== "pro" && !subscriptions.length ? o.offers.pro : undefined;
  const proOption = (lead: string): DlChoiceOption | undefined =>
    pro ? { value: "pro", label: proLabel(pro, lead), ...(pro.valueLine ? { description: pro.valueLine } : {}) } : undefined;
  const topup = o.offers?.topup;
  const topupOption = (t: DlTopupOffer): DlChoiceOption => {
    const description = topupDescription(t);
    return { value: "topup", label: subscriptions.length ? topupSecondaryLabel(t) : topupLabel(t), ...(description ? { description } : {}) };
  };
  if (kind === "quota" || kind === "trial") {
    if (subscriptions.length) {
      out.push(...subscriptions.map(subscriptionChoice));
      out.push({ value: "plans", label: "All dl.new plans", description: DL_PLANS_URL });
      if (isUsdTopup(topup)) out.push(topupOption(topup));
    } else {
      // Older server without monthly plan offers: preserve the legacy paid options.
      const p = o.proPrompt && pro ? { value: "pro" as const, label: DL_UPGRADE_LABEL, description: `dl Pro, ${dlProPrice(pro)}` } : proOption("Get dl Pro");
      if (p) out.push(p);
      if (isUsdTopup(topup)) out.push(topupOption(topup));
    }
    if (kind === "quota" && o.plan !== "pro") out.push({ value: "request", label: "Ask for more free usage", description: "/request" });
    out.push({ value: "own-key", label: "Use your own key", description: "/provider" });
    out.push({ value: "gpus", label: "Run it on your own GPUs", description: "dl model up" });
    return out;
  }
  if (kind === "gpt") {
    // GPT-6 used up, DeepSeek not: DeepSeek first (Enter), then the paid ways and your own key.
    out.push({ value: "deepseek", label: DL_SWITCH_DEEPSEEK_LABEL, description: "/model" });
    if (subscriptions.length) out.push(...subscriptions.map(subscriptionChoice));
    const p = proOption("Get dl Pro");
    if (p) out.push(p);
    if (isUsdTopup(topup)) out.push(topupOption(topup));
    out.push({ value: "own-key", label: "Use your own key", description: "/provider" });
    return out;
  }
  if (kind === "queued") {
    if (o.referralLink) out.push({ value: "invite", label: inviteLabel() });
    const p = proOption("Get dl Pro");
    if (p) out.push(p);
    out.push({ value: "own-key", label: "Use my own API key now" });
    return out;
  }
  if (subscriptions.length) {
    out.push(...subscriptions.map(subscriptionChoice));
  } else {
    const p = proOption("dl Pro");
    if (p) out.push(p);
  }
  if (topup) out.push(topupOption(topup));
  return out;
}

/** The amounts /upgrade offers for a dollar top-up ($2, $5, $10, $20 within the range), as quantities. */
export function dlTopupQuantities(t: DlUsdTopupOffer): number[] {
  const out = [2, 5, 10, 20].map((usd) => Math.round(usd / t.unitPriceUsd)).filter((q) => q >= t.minQuantity && q <= t.maxQuantity);
  if (!out.includes(t.minQuantity)) out.unshift(t.minQuantity);
  return [...new Set(out)].sort((a, b) => a - b);
}

/** "$5 — adds $6.25 of usage". */
export function dlTopupAmountLabel(t: DlUsdTopupOffer, quantity: number): string {
  return `${formatUsd(quantity * t.unitPriceUsd)} — adds ${formatUsd(quantity * t.unitPriceUsd * t.usageMultiplier)} of usage`;
}

/** A typed amount in dollars ("7", "$7", "7.00") as a quantity in range; undefined when it isn't one. */
export function parseTopupAmount(t: DlUsdTopupOffer, raw: string): number | undefined {
  const usd = Number(raw.trim().replace(/^\$/, ""));
  if (!Number.isFinite(usd) || usd <= 0) return undefined;
  const quantity = usd / t.unitPriceUsd;
  return Number.isInteger(quantity) && quantity >= t.minQuantity && quantity <= t.maxQuantity ? quantity : undefined;
}

/** "Another amount ($2–$20)". */
export function dlTopupCustomLabel(t: DlUsdTopupOffer): string {
  return `Another amount (${formatUsd(t.minQuantity * t.unitPriceUsd)}–${formatUsd(t.maxQuantity * t.unitPriceUsd)})`;
}

/** Said after choosing to invite: the link, and whether it was copied. */
export function dlInviteShareLine(link: string, copied: boolean): string {
  return `Your invite link${copied ? " (copied)" : ""}: ${link} — each friend who starts using dl moves you up the line.`;
}

/** `/invite` and `autopilot invite`: the link, who joined, and the bonus earned. */
export function dlInviteText(me: DlMe, copied: boolean): string {
  const r = me.referral!;
  return [
    `Your invite link${copied ? " (copied)" : ""}: ${r.link}`,
    `  joined            ${r.joined}`,
    `  active this week  ${r.activeThisWeek}`,
    `  bonus             ${referralBonusText(r)}`,
    me.queue
      ? `Each friend who starts using dl moves you up the line and gives you both +${formatTokens(DL_REFERRAL_BONUS_TOKENS)} a week.`
      : `Each friend who starts using dl gives you both +${formatTokens(DL_REFERRAL_BONUS_TOKENS)} a week.`,
  ].join("\n");
}

/** Why `/invite` can't show a link. Undefined when it can. */
export function dlInviteUnavailable(o: { providerId: string; providerName: string; me?: DlMe | null; where?: DlWhere }): string | undefined {
  const cli = o.where === "cli";
  if (o.providerId !== "directionally-local") {
    return `${cli ? "`autopilot invite`" : "/invite"} is for the Directionally Local free tier; you're on ${o.providerName}. ${cli ? "`autopilot auth directionally-local`" : DL_SWITCH_HINT} switches to it.`;
  }
  if (o.me?.plan === "pro") return `You're on Pro, so invites don't add tokens. ${cli ? `\`${DL_UPGRADE_COMMAND}\`` : "/upgrade"} manages your plan.`;
  if (o.me && !o.me.referral) return "Invites aren't available from this Directionally Local server yet.";
  return undefined;
}

/** The one-time line after a first win on the free tier. */
export function dlWinLine(link: string): string {
  return `Nice. Know someone who'd like this? Share your invite link: ${link}`;
}

/**
 * `-p` and other headless runs: one plain line for running out or being
 * queued, with the invite link and `autopilot upgrade`.
 */
export function dlHeadlessLine(code: string, d: DlErrorDetail, o: DlTimeOpts & { plan?: DlPlan } = {}): string | undefined {
  const link = d.referralLink;
  if (code === "quota_exceeded" || code === "basic_limit" || code === "starter_limit") {
    const limit = dlLimitName(d.reason, d.family);
    if (d.proPrompt && o.plan !== "pro") return `${dlProPromptLine(dlNamedProPrompt(d.proPrompt, limit), "cli")}. Or use your own key: \`autopilot connect\`.`;
    const plans = d.subscriptions?.length && o.plan !== "pro" ? ` Subscribe to ${d.subscriptions[0]!.name} for ${formatUsd(d.subscriptions[0]!.promoPriceUsd ?? d.subscriptions[0]!.priceUsd)}${d.subscriptions[0]!.promoPriceUsd ? " for the first month" : ""}: ${d.subscriptions[0]!.checkoutUrl}` : "";
    const pro = !plans && d.offers?.pro && o.plan !== "pro" ? ` Get dl Pro for ${dlProPrice(d.offers.pro)}: \`${DL_UPGRADE_COMMAND}\`` : "";
    return `${dlLimitTitle(d.resetsAt, { ...o, ...(limit ? { limit } : {}) })} To keep going now, use your own key: \`autopilot connect\`.${plans}${pro}`;
  }
  if (code === "trial_ended") return dlTrialEndedLine(d.trial?.tokens ?? lastKnownDlMe()?.trial?.tokens, { where: "cli", ...(d.offers ? { offers: d.offers } : {}), ...(d.subscriptions ? { subscriptions: d.subscriptions } : {}) });
  if (code === "gpt_limit") {
    // A limit with a reason (e.g. "security"): the service's own sentence; else the allowance line.
    const title = d.reason && typeof d.message === "string" && d.message.trim() ? d.message.trim() : dlGptLimitTitle(d.resetsAt, o);
    return `${title} Run with \`-m ${typeof d.alternative === "string" && d.alternative ? d.alternative : DL_DEEPSEEK_MODEL}\` to use it.`;
  }
  if (code === "provider_limit") {
    const title = typeof d.message === "string" && d.message.trim() ? d.message.trim() : "This free model's provider is at its limit for now.";
    return `${title} Run with \`-m ${typeof d.alternative === "string" && d.alternative ? d.alternative : DL_DEEPSEEK_MODEL}\` to use another free model.`;
  }
  if (code === "free_tier_queued") {
    return `${dlQueuePlace(d.position, d.etaAt, o)} Each friend who starts using dl moves you up${link ? `: ${link}` : ""}. Start now: \`${DL_UPGRADE_COMMAND}\`, or your own key: \`autopilot connect\`.`;
  }
  return undefined;
}

/** The headless line for an error from a request, when it is the free tier running out or queueing. */
export function dlHeadlessMessage(err: unknown, o: DlTimeOpts & { plan?: DlPlan } = {}): string | undefined {
  const e = err as { providerCode?: unknown; providerDetail?: unknown } | null;
  if (typeof e?.providerCode !== "string") return undefined;
  const plan = o.plan ?? lastKnownDlMe()?.plan;
  return dlHeadlessLine(e.providerCode, (e.providerDetail ?? {}) as DlErrorDetail, { ...o, ...(plan ? { plan } : {}) });
}

/** What the checkout says while it waits for the payment. */
export function dlCheckoutWaitingText(url: string, opened: boolean, product: DlProduct, where: DlWhere = "session"): string {
  const what = product === "pro" ? "start Pro" : "buy the top-up";
  const open = opened ? `Opened your browser at ${url} to ${what}.` : `Open ${url} in a browser on any device to ${what}.`;
  return `${open}\nWaiting for the payment (up to 10 minutes)… ${where === "cli" ? "Ctrl+C to stop" : "Esc to cancel"}`;
}

/** "✓ Pro active. Continuing." / "✓ Top-up added: 50M tokens." */
export function dlPurchasedLine(product: DlProduct, me: DlMe, continuing: boolean): string {
  const then = continuing ? " Continuing." : "";
  if (product === "pro") return `✓ Pro active.${then}`;
  if ((me.topupUsdLeft ?? 0) > 0) return `✓ Top-up added: ${formatUsd(me.topupUsdLeft ?? 0)} of usage to use.${then}`;
  return `✓ Top-up added: ${formatTokens(me.topupTokensLeft ?? 0)} tokens to use.${then}`;
}

export const DL_CHECKOUT_TIMEOUT_LINE = "No payment showed up within 10 minutes. If you paid, /usage shows your plan once it's through.";
export const DL_CHECKOUT_CANCELLED_LINE = "Stopped waiting for the payment. If you paid, /usage shows your plan once it's through.";
export const DL_PORTAL_LINE = "Manage or cancel your plan";

// ── Checkout ─────────────────────────────────────────────────────────────

/** True once /v1/me shows what was bought: Pro, or more top-up usage (or tokens) than before. */
export function purchaseShows(product: DlProduct, before: DlMe | null, me: DlMe): boolean {
  if (product === "pro") return me.plan === "pro";
  return (me.topupUsdLeft ?? 0) > (before?.topupUsdLeft ?? 0) || (me.topupTokensLeft ?? 0) > (before?.topupTokensLeft ?? 0);
}

export type PurchaseWait = { kind: "done"; me: DlMe } | { kind: "timeout" } | { kind: "cancelled" };

/**
 * Poll /v1/me every 5 s for up to 10 minutes until the purchase shows. A
 * failed read is retried at the next interval. Esc (the signal) stops it.
 */
export async function waitForPurchase(
  product: DlProduct,
  before: DlMe | null,
  deps: {
    fetchMe: () => Promise<DlMe>;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    now: () => number;
    signal?: AbortSignal;
    intervalMs?: number;
    timeoutMs?: number;
  },
): Promise<PurchaseWait> {
  const deadline = deps.now() + (deps.timeoutMs ?? DL_CHECKOUT_TIMEOUT_MS);
  const interval = deps.intervalMs ?? DL_CHECKOUT_POLL_MS;
  while (deps.now() < deadline) {
    try {
      await deps.sleep(interval, deps.signal);
    } catch {
      return { kind: "cancelled" };
    }
    if (deps.signal?.aborted) return { kind: "cancelled" };
    const me = await deps.fetchMe().catch(() => null);
    if (deps.signal?.aborted) return { kind: "cancelled" };
    if (me && purchaseShows(product, before, me)) return { kind: "done", me };
  }
  return { kind: "timeout" };
}

export interface PurchaseDeps {
  say: (message: string, severity?: "info" | "error") => void;
  /** Start the checkout; `quantity` is a dollar top-up's number of $1 units. */
  checkout: (product: DlProduct, quantity?: number) => Promise<string>;
  fetchMe: () => Promise<DlMe>;
  /** Open the URL in a browser here; false when none can (the link is then printed for another device). */
  openBrowser: (url: string) => boolean;
  /** Show the waiting text until the returned function is called (null: it was said instead). `cancel` is Esc. */
  wait: (text: string, cancel: () => void) => Promise<(() => void) | null>;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  where?: DlWhere;
  intervalMs?: number;
  timeoutMs?: number;
}

function dlPlansLine(opened: boolean): string {
  return opened ? `Opened ${DL_PLANS_URL}: pick or change your plan there.` : `Pick or change your plan at ${DL_PLANS_URL}.`;
}

/**
 * Buy Pro or a top-up: start the checkout, open the payment page (or print
 * it), and wait for /v1/me to show it. True once it does (the line saying so
 * is said); false when it failed, timed out or was cancelled (said too).
 */
export async function purchase(product: DlProduct, deps: PurchaseDeps, o: { continuing: boolean; quantity?: number }): Promise<boolean> {
  // A dl key: plans are bought and changed at dl.new, not through the free tier's checkout.
  if (await dlEffectiveKeyMode()) {
    const opened = deps.openBrowser(DL_PLANS_URL);
    deps.say(dlPlansLine(opened));
    return false;
  }
  const before = await deps.fetchMe().catch(() => null);
  let url: string;
  try {
    url = o.quantity !== undefined ? await deps.checkout(product, o.quantity) : await deps.checkout(product);
  } catch (e) {
    deps.say((e as Error).message || "Couldn't start the checkout; try again.", "error");
    return false;
  }
  const opened = deps.openBrowser(url);
  const ctrl = new AbortController();
  const end = await deps.wait(dlCheckoutWaitingText(url, opened, product, deps.where), () => ctrl.abort());
  let result: PurchaseWait;
  try {
    result = await waitForPurchase(product, before, {
      fetchMe: deps.fetchMe,
      sleep: deps.sleep,
      now: deps.now,
      signal: ctrl.signal,
      ...(deps.intervalMs !== undefined ? { intervalMs: deps.intervalMs } : {}),
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    });
  } finally {
    end?.();
  }
  if (result.kind === "done") {
    deps.say(dlPurchasedLine(product, result.me, o.continuing));
    return true;
  }
  deps.say(result.kind === "timeout" ? DL_CHECKOUT_TIMEOUT_LINE : DL_CHECKOUT_CANCELLED_LINE);
  return false;
}

// ── Screens ──────────────────────────────────────────────────────────────

/** A screen the session shows: out of tokens, queued, or /upgrade. */
export type DlScreen =
  /** `proPrompt`: dl Pro's prompt from the service (the free week's open models are used up), shown as the title. */
  | { kind: "quota"; resetsAt?: string; subscriptions?: DlSubscriptionOffer[]; offers?: DlOffers; referralLink?: string; request?: string; plan?: DlPlan; proPrompt?: string; limit?: string }
  /** `message`: the service's own sentence when the limit has a reason (e.g. "security"), shown instead of the allowance title. */
  | { kind: "gpt"; resetsAt?: string; subscriptions?: DlSubscriptionOffer[]; alternative: string; reason?: string; message?: string; offers?: DlOffers; referralLink?: string; plan?: DlPlan }
  /** A new account's one-time trial is used up (402 trial_ended): Pro or a top-up, no reset. */
  | { kind: "trial"; tokens?: number; subscriptions?: DlSubscriptionOffer[]; offers?: DlOffers; referralLink?: string; plan?: DlPlan }
  | { kind: "queued"; position?: number; etaAt?: string; offers?: DlOffers; referralLink?: string; plan?: DlPlan }
  | { kind: "upgrade"; offers: DlOffers; subscriptions?: DlSubscriptionOffer[]; plan?: DlPlan };

/**
 * How a screen ended: `retry` the blocked request (bought), open the
 * provider picker (`own-key`), start /request (`request`), `dismissed` with
 * Esc (the session then says what it always said), or `handled` (nothing
 * more to do).
 */
export type DlScreenOutcome = "retry" | "own-key" | "request" | "dismissed" | "handled" | "deepseek";

export interface DlScreenDeps extends PurchaseDeps {
  select: (title: string, options: DlChoiceOption[], subtitle?: string) => Promise<string | null>;
  /** Copy to the clipboard (OSC 52); true when sent. */
  copy: (text: string) => boolean;
  /** Ask for one line of text (a top-up's custom amount); null when cancelled. Without it, no custom amount is offered. */
  input?: (title: string, placeholder?: string) => Promise<string | null>;
  timeZone?: string;
}

/** The screen for a free-tier error, when it has one (quota_exceeded or basic_limit, gpt_limit, trial_ended, free_tier_queued). */
export function dlScreenFor(code: string | undefined, d: DlErrorDetail, fallbackLink?: string, plan?: DlPlan): DlScreen | undefined {
  const referralLink = d.referralLink ?? fallbackLink;
  const common = { ...(d.offers ? { offers: d.offers } : {}), ...(d.subscriptions ? { subscriptions: d.subscriptions } : {}), ...(referralLink ? { referralLink } : {}), ...(plan ? { plan } : {}) };
  if (code === "quota_exceeded" || code === "basic_limit" || code === "starter_limit") {
    // Which limit ran out (the token allowance or the dollar one), named in the title.
    const limit = dlLimitName(d.reason, d.family);
    const proPrompt = d.proPrompt && plan !== "pro" ? dlNamedProPrompt(d.proPrompt, limit).text : undefined;
    return { kind: "quota", ...(d.resetsAt ? { resetsAt: d.resetsAt } : {}), ...(d.request ? { request: d.request } : {}), ...(proPrompt ? { proPrompt } : {}), ...(limit ? { limit } : {}), ...common };
  }
  if (code === "trial_ended") {
    const tokens = d.trial?.tokens ?? lastKnownDlMe()?.trial?.tokens;
    return { kind: "trial", ...(tokens ? { tokens } : {}), ...common };
  }
  if (code === "gpt_limit") {
    const alternative = typeof d.alternative === "string" && d.alternative ? d.alternative : DL_DEEPSEEK_MODEL;
    // A limit with a reason (e.g. "security") is the service's to explain: show its sentence.
    const message = d.reason && typeof d.message === "string" && d.message.trim() ? d.message.trim() : undefined;
    return { kind: "gpt", alternative, ...(d.reason ? { reason: d.reason } : {}), ...(message ? { message } : {}), ...(d.resetsAt ? { resetsAt: d.resetsAt } : {}), ...common };
  }
  if (code === "free_tier_queued") return { kind: "queued", ...(d.position ? { position: d.position } : {}), ...(d.etaAt ? { etaAt: d.etaAt } : {}), ...common };
  return undefined;
}

/** Show a screen and act on the choice. */
export async function runDlScreen(screen: DlScreen, deps: DlScreenDeps): Promise<DlScreenOutcome> {
  const t: DlTimeOpts = { now: deps.now(), ...(deps.timeZone ? { timeZone: deps.timeZone } : {}) };
  const link = screen.kind === "upgrade" ? undefined : screen.referralLink;
  const choices = dlScreenChoices(screen.kind, screen);
  const title =
    screen.kind === "quota"
      ? screen.proPrompt ?? dlLimitTitle(screen.resetsAt, { ...t, ...(screen.plan ? { plan: screen.plan } : {}), ...(screen.limit ? { limit: screen.limit } : {}) })
      : screen.kind === "gpt"
        ? screen.message ?? dlGptLimitTitle(screen.resetsAt, { ...t, ...(screen.plan ? { plan: screen.plan } : {}) })
        : screen.kind === "trial"
        ? `${dlTrialEndedTitle(screen.tokens)} Keep going with ${screen.subscriptions?.length ? "a monthly dl.new plan" : screen.offers?.pro && screen.plan !== "pro" ? "dl Pro or a top-up" : "a top-up"}.`
        : screen.kind === "queued"
        ? dlQueueTitle(screen.position, screen.etaAt, t)
        : "Upgrade Directionally Local";
  const hint = "Enter to choose · Esc to close";
  const subtitle = screen.kind === "queued" && link ? `Your invite link: ${link} · ${hint}` : hint;
  const choice = (await deps.select(title, choices, subtitle)) as DlChoice | null;
  if (choice === null) return "dismissed";
  if (choice === "own-key") return "own-key";
  if (choice === "request") return "request";
  if (choice === "deepseek") return "deepseek";
  if (choice === "gpus") {
    deps.say(DL_GPU_LINE);
    return "handled";
  }
  if (choice === "starter" || choice === "plus" || choice === "max") {
    const plan = "subscriptions" in screen ? screen.subscriptions?.find((p) => p.id === choice) : undefined;
    if (plan) {
      const opened = deps.openBrowser(plan.checkoutUrl);
      deps.say(`${opened ? "Opened" : "Open"} ${plan.checkoutUrl} to subscribe. ${DL_UPGRADE_CONNECT_LINE}`);
      return "handled";
    }
  }
  if (choice === "plans") {
    const opened = deps.openBrowser(DL_PLANS_URL);
    deps.say(`${opened ? "Opened" : "Open"} ${DL_PLANS_URL} to compare subscriptions. ${DL_UPGRADE_CONNECT_LINE}`);
    return "handled";
  }
  if (choice === "invite") {
    if (link) deps.say(dlInviteShareLine(link, deps.copy(link)));
    return "handled";
  }
  let quantity: number | undefined;
  const topup = screen.offers?.topup;
  if (choice === "topup" && isUsdTopup(topup)) {
    const picked = await pickTopupQuantity(topup, deps);
    if (picked === null) return "dismissed";
    quantity = picked;
  }
  if (choice !== "pro" && choice !== "topup") return "handled";
  const bought = await purchase(choice, deps, { continuing: screen.kind !== "upgrade", ...(quantity !== undefined ? { quantity } : {}) });
  return bought && screen.kind !== "upgrade" ? "retry" : "handled";
}

/** Choose how much to top up: $2, $5, $10, $20 or another amount in range. Null when cancelled. */
export async function pickTopupQuantity(t: DlUsdTopupOffer, deps: Pick<DlScreenDeps, "select" | "input" | "say">): Promise<number | null> {
  const options = dlTopupQuantities(t).map((q) => ({ value: String(q) as DlChoice, label: dlTopupAmountLabel(t, q) }));
  if (deps.input) options.push({ value: "custom" as DlChoice, label: dlTopupCustomLabel(t) });
  const about = topupDescription(t);
  const picked = await deps.select("How much do you want to top up?", options, `${about ? `${about} · ` : ""}Enter to choose · Esc to close`);
  if (picked === null) return null;
  if (picked !== "custom") return Number(picked);
  const raw = await deps.input!(`Amount in dollars, ${formatUsd(t.minQuantity * t.unitPriceUsd)} to ${formatUsd(t.maxQuantity * t.unitPriceUsd)}`, String(t.minQuantity * t.unitPriceUsd));
  if (raw === null) return null;
  const quantity = parseTopupAmount(t, raw);
  if (quantity === undefined) {
    deps.say(`Choose a whole-dollar amount from ${formatUsd(t.minQuantity * t.unitPriceUsd)} to ${formatUsd(t.maxQuantity * t.unitPriceUsd)}.`, "error");
    return null;
  }
  return quantity;
}

/** What the session does once a screen ends. */
export type DlFollowUp =
  | { kind: "show-error"; text: string }
  | { kind: "provider-picker" }
  | { kind: "command"; command: string }
  | { kind: "retry"; text: string; display: string }
  /** Switch to this model, then send the blocked request again (when there is one). */
  | { kind: "switch-model"; model: string; retry?: { text: string; display: string } }
  | { kind: "none" };

/**
 * After a screen: Esc shows the line the session always showed for the
 * error; "own key" opens the provider picker; a purchase retries the blocked
 * prompt (on the history as it is, without a new user message).
 */
export function dlScreenFollowUp(
  outcome: DlScreenOutcome,
  errorLine: string | null,
  lastPrompt: { text: string; display: string } | null,
): DlFollowUp {
  if (outcome === "dismissed") return errorLine ? { kind: "show-error", text: errorLine } : { kind: "none" };
  if (outcome === "own-key") return { kind: "provider-picker" };
  if (outcome === "request") return { kind: "command", command: "/request" };
  if (outcome === "retry" && lastPrompt) return { kind: "retry", ...lastPrompt };
  if (outcome === "deepseek") return { kind: "switch-model", model: DL_DEEPSEEK_MODEL, ...(lastPrompt ? { retry: lastPrompt } : {}) };
  return { kind: "none" };
}

// ── The invite tip after a first win ─────────────────────────────────────

/** Test runners whose passing run counts as a win. */
const TEST_COMMAND =
  /(^|[\s;&|(])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|npx\s+(?:vitest|jest|mocha|playwright\s+test)\b|vitest\b|jest\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|cargo\s+(?:test|nextest)\b|go\s+test\b|deno\s+test\b|bun\s+test\b|make\s+(?:test|check)\b|mvn\b[^\n;&|]*\btest\b|\.?\/?gradlew?\b[^\n;&|]*\btest\b|rspec\b|mix\s+test\b|dotnet\s+test\b|(?:tsx|node)\s+--test\b|swift\s+test\b|phpunit\b)/;

export function isTestCommand(command: string): boolean {
  return TEST_COMMAND.test(command);
}

/** A line of tool output that is exactly a GitHub pull request URL (what `gh pr create` prints). */
const PR_URL_LINE = /^\s*https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+\s*$/m;

/** What a turn achieved: a PR opened, and how the last test run went. */
export interface WinTracker {
  prOpened: boolean;
  /** The last test command's outcome; undefined when none ran. */
  testsPassed?: boolean;
}

export function won(t: WinTracker): boolean {
  return t.prOpened || t.testsPassed === true;
}

/** The exit code a bash tool result starts with ("exit=0"), if any. */
function bashExit(content: string): number | undefined {
  const m = /^exit=(-?\d+)/.exec(content);
  return m ? Number(m[1]) : undefined;
}

/** Note what one tool call achieved. */
export function noteToolForWin(t: WinTracker, name: string, rawArgs: string | undefined, ok: boolean, content: string): void {
  if (name === "github_create_pr") {
    if (ok && /^Created PR #\d+/.test(content)) t.prOpened = true;
    return;
  }
  if (name !== "bash") return;
  let command = "";
  try {
    command = String((JSON.parse(rawArgs ?? "{}") as { command?: unknown }).command ?? "");
  } catch {
    return;
  }
  const exit = bashExit(content);
  if (createsGhPr(command) && exit === 0 && PR_URL_LINE.test(content)) t.prOpened = true;
  if (isTestCommand(command) && exit !== undefined) t.testsPassed = ok && exit === 0;
}

/** The turn's callbacks, noting opened PRs and test runs in `t`. */
export function withWinTracking(callbacks: AgentCallbacks, t: WinTracker): AgentCallbacks {
  const args = new Map<string, string>();
  return {
    ...callbacks,
    onToolCallFinalized: (call) => {
      args.set(call.id, call.function.arguments);
      callbacks.onToolCallFinalized?.(call);
    },
    onToolResult: (result) => {
      try {
        noteToolForWin(t, result.name, args.get(result.tool_call_id), result.ok, result.content);
      } catch {
        /* never break a turn */
      }
      callbacks.onToolResult?.(result);
    },
  };
}

/** Where "the invite tip was shown" is kept: Autopilot's state directory. */
export function inviteTipStatePath(): string {
  return statePath("dl-invite-tip.json");
}

export function inviteTipShown(path = inviteTipStatePath()): boolean {
  try {
    return !!(JSON.parse(readFileSync(path, "utf8")) as { shownAt?: unknown }).shownAt;
  } catch {
    return false;
  }
}

export function markInviteTipShown(path = inviteTipStatePath(), now = Date.now()): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ shownAt: new Date(now).toISOString() }), "utf8");
  } catch {
    /* best effort: at worst the tip shows once more */
  }
}

/**
 * The invite tip after a win, once per person: only on the free tier (not
 * Pro), with the setting on, never shown before, and when the service has an
 * invite link. Marks it shown. Undefined otherwise.
 */
export async function inviteTipAfterWin(o: {
  providerId: string;
  enabled: boolean;
  fetchMe?: () => Promise<DlMe>;
  statePath?: string;
}): Promise<string | undefined> {
  if (o.providerId !== "directionally-local" || !o.enabled) return undefined;
  const path = o.statePath ?? inviteTipStatePath();
  if (inviteTipShown(path)) return undefined;
  const me = await (o.fetchMe ?? (() => fetchDlMe()))().catch(() => null);
  if (!me || me.plan === "pro" || !me.referral?.link) return undefined;
  markInviteTipShown(path);
  return dlWinLine(me.referral.link);
}

/** The real checkout call, for callers that don't inject one. */
export const realCheckout = (product: DlProduct, quantity?: number): Promise<string> => dlCheckout(product, quantity !== undefined ? { quantity } : {});

// ── /invite and /upgrade (also `autopilot invite` / `autopilot upgrade`) ──

/** `/invite`: the link (copied when the terminal takes it), who joined and the bonus; or why not. */
export async function dlInviteReport(o: {
  providerId: string;
  providerName: string;
  fetchMe?: () => Promise<DlMe>;
  copy: (text: string) => boolean;
  where?: DlWhere;
}): Promise<string> {
  const where = o.where ? { where: o.where } : {};
  const early = dlInviteUnavailable({ providerId: o.providerId, providerName: o.providerName, ...where });
  if (early) return early;
  let me: DlMe;
  try {
    me = await (o.fetchMe ?? (() => fetchDlMe()))();
  } catch (e) {
    return (e as Error).message;
  }
  const why = dlInviteUnavailable({ providerId: o.providerId, providerName: o.providerName, me, ...where });
  if (why) return why;
  return dlInviteText(me, o.copy(me.referral!.link));
}

/** "Manage or cancel your plan: opened … in your browser." */
export function dlPortalLine(url: string, opened: boolean): string {
  return opened ? `${DL_PORTAL_LINE}: opened ${url} in your browser.` : `${DL_PORTAL_LINE}: open ${url} in a browser.`;
}

/**
 * `/upgrade`: on Pro, open the billing portal; on the free tier with offers,
 * the screen of what the service offers (the top-up, and Pro only when the
 * service still offers it); otherwise why not.
 */
export async function dlUpgradeStep(o: {
  providerId: string;
  providerName: string;
  fetchMe?: () => Promise<DlMe>;
  portal: () => Promise<string>;
  openBrowser: (url: string) => boolean;
  where?: DlWhere;
}): Promise<{ kind: "text"; text: string; success?: boolean } | { kind: "screen"; screen: Extract<DlScreen, { kind: "upgrade" }>; me: DlMe }> {
  const cli = o.where === "cli";
  if (o.providerId !== "directionally-local") {
    return {
      kind: "text",
      text: `${cli ? `\`${DL_UPGRADE_COMMAND}\`` : "/upgrade"} is for Directionally Local; you're on ${o.providerName}, billed by that provider. ${cli ? "`autopilot auth directionally-local`" : DL_SWITCH_HINT} switches to it.`,
    };
  }
  if (await dlEffectiveKeyMode()) {
    return { kind: "text", text: dlPlansLine(o.openBrowser(DL_PLANS_URL)), success: true };
  }
  let me: DlMe;
  try {
    me = await (o.fetchMe ?? (() => fetchDlMe()))();
  } catch (e) {
    return { kind: "text", text: (e as Error).message };
  }
  if (me.plan === "pro") {
    try {
      const url = await o.portal();
      return { kind: "text", text: dlPortalLine(url, o.openBrowser(url)) };
    } catch (e) {
      return { kind: "text", text: (e as Error).message };
    }
  }
  // The service leaves Pro out of `offers` when it isn't offered; then /upgrade is the top-up alone.
  if ((!me.offers || (!me.offers.pro && !me.offers.topup)) && !me.subscriptions?.length) return { kind: "text", text: "Monthly plans and top-ups aren't available from this Directionally Local server yet." };
  return { kind: "screen", screen: { kind: "upgrade", offers: me.offers ?? {}, ...(me.subscriptions ? { subscriptions: me.subscriptions } : {}), ...(me.plan ? { plan: me.plan } : {}) }, me };
}
