/**
 * Load the model catalog of the active provider (cache-first; public
 * endpoints, no key needed for hosted catalogs). One entry point for the CLI,
 * SDK and server so the picker, capabilities and pricing always describe the
 * provider in use.
 */

import { providerIdOf, type LlmAuth } from "../agent/llm-auth.js";
import { isDlAutopilotKey } from "../providers/dl-endpoint.js";
import { registerProviderModels } from "./registry.js";

export async function ensureCatalogForProvider(auth: LlmAuth, fetchImpl: typeof fetch = fetch): Promise<void> {
  const id = providerIdOf(auth);
  switch (id) {
    case "openrouter": {
      registerProviderModels(id, []);
      const { ensureOpenRouterCatalog } = await import("./openrouter-catalog.js");
      await ensureOpenRouterCatalog({ fetchImpl });
      return;
    }
    case "requesty": {
      registerProviderModels(id, []);
      const { ensureRequestyCatalog } = await import("./requesty-catalog.js");
      await ensureRequestyCatalog({ fetchImpl });
      return;
    }
    default: {
      const { ensureProviderCatalog } = await import("./provider-catalog.js");
      let endpoint: { baseUrl?: string; apiKey?: string } = auth.customEndpoint ?? {};
      if (id === "directionally-local" && isDlAutopilotKey(endpoint.apiKey)) {
        const { dlAccessToken } = await import("../providers/directionally-local.js");
        const fresh = await dlAccessToken().catch(() => undefined);
        if (fresh) endpoint = { ...endpoint, apiKey: fresh };
      }
      await ensureProviderCatalog(id, endpoint, fetchImpl);
    }
  }
}
