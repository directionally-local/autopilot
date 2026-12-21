/**
 * Model/provider fit (ENG-829): a model id that clearly belongs to another provider than the
 * active one. Headless runs inherit AUTOPILOT_PROVIDER from a parent environment (e.g. openai),
 * so `-m deepseek/deepseek-v4.1-flash-1017` went to OpenAI and came back as a bare
 * "Invalid model ID."; we check first and name the mismatch and the fix before any request.
 */

import { MODELS_DEV_SNAPSHOT } from "../models/models-dev-snapshot.js";
import { DL_FREE_MODELS } from "./directionally-local.js";
import { getPreset, PROVIDER_PRESETS, type ProviderId, type ProviderPreset } from "./presets.js";

export interface ModelProviderMismatch {
  /** The provider the request would go to. */
  provider: ProviderId;
  /** The provider that serves this model id, when it is known. */
  owner?: { provider: ProviderId; name: string };
}

/**
 * Whether `providerId`'s own model ids are vendor-prefixed ("vendor/model"), from the bundled
 * models.dev data. Undefined when the provider has no fixed id style (gateways, local servers,
 * OpenRouter, Requesty, dl.new): those are never judged here.
 */
function slashedIdStyle(providerId: ProviderId): boolean | undefined {
  const preset = PROVIDER_PRESETS[providerId];
  const models = preset.modelsDevId ? MODELS_DEV_SNAPSHOT[preset.modelsDevId]?.models : undefined;
  if (!models) return undefined;
  return Object.keys(models).some((id) => id.includes("/"));
}

/** The provider that serves `model`: a dl.new id, or one listed by a non-gateway provider's catalog. */
function ownerOf(model: string): { provider: ProviderId; name: string } | undefined {
  if (DL_FREE_MODELS.some((entry) => entry.id === model)) return { provider: "directionally-local", name: "dl.new (directionally-local)" };
  for (const [id, preset] of Object.entries(PROVIDER_PRESETS) as Array<[ProviderId, ProviderPreset]>) {
    if (slashedIdStyle(id) !== false) continue;
    const models = preset.modelsDevId ? MODELS_DEV_SNAPSHOT[preset.modelsDevId]?.models : undefined;
    if (models && models[model]) return { provider: id, name: preset.name };
  }
  return undefined;
}

/**
 * A clear model/provider mismatch for `model` on `providerId`, or undefined when the id could be
 * valid there: ids without "/" are never flagged, and neither are providers with no fixed id
 * style or providers whose own ids are vendor-prefixed.
 */
export function modelProviderMismatch(providerId: ProviderId, model: string | undefined): ModelProviderMismatch | undefined {
  if (!model || !model.includes("/")) return undefined;
  if (slashedIdStyle(providerId) !== false) return undefined;
  const owner = ownerOf(model);
  return { provider: providerId, ...(owner ? { owner } : {}) };
}

/** The actionable diagnosis for a mismatch: what is active, where the id belongs, and the fix. */
export function modelProviderMismatchMessage(mismatch: ModelProviderMismatch, model: string, env: NodeJS.ProcessEnv = process.env): string {
  const preset = getPreset(mismatch.provider);
  const example = preset.defaultModel ?? preset.plumbingModel ?? "<model-id>";
  const fromEnv = env.AUTOPILOT_PROVIDER?.trim().toLowerCase() === mismatch.provider;
  const source = fromEnv ? ` (from AUTOPILOT_PROVIDER=${mismatch.provider} in the environment)` : "";
  const owner = mismatch.owner;
  if (owner) {
    const how =
      owner.provider === "directionally-local"
        ? fromEnv
          ? "unset AUTOPILOT_PROVIDER (or set AUTOPILOT_PROVIDER=directionally-local)"
          : "run with AUTOPILOT_PROVIDER=directionally-local"
        : fromEnv
          ? `unset AUTOPILOT_PROVIDER (or set AUTOPILOT_PROVIDER=${owner.provider})`
          : `switch to ${owner.provider}`;
    return `autopilot: model "${model}" is a ${owner.name} model id, but ${preset.name} is the active provider${source}. Fix: ${how} to use ${owner.name}, or pass a model ${preset.name} serves, e.g. -m ${example}.`;
  }
  const other = fromEnv ? "unset AUTOPILOT_PROVIDER and choose another provider with autopilot auth" : "choose another provider with autopilot auth";
  return `autopilot: model "${model}" looks like a vendor/model id from another provider, but ${preset.name} is the active provider${source}. Fix: pass a model ${preset.name} serves, e.g. -m ${example}, or ${other}.`;
}
