// OpenCode provider/model definitions for the shared muse-app core.
// OpenCode V2 registers the provider through its plugin API; V1 receives the
// equivalent config from the plugin config hook.

import {
  DEFAULT_MODEL, MODEL_CONTEXT_WINDOW, MODEL_INPUT_MODALITIES,
  MODEL_MAX_OUTPUT_TOKENS, MODEL_NAME, MODEL_REASONING_EFFORTS,
} from "../../src/config.mjs";

export const PROVIDER_ID = "muse-app";
export const PROVIDER_NAME = "Muse App (Muse Web)";
export const VIRTUAL_BASE_URL = "http://muse-app.local/v1";
export const OPENCODE_PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible";

const REASONING_VARIANTS = Object.fromEntries(
  MODEL_REASONING_EFFORTS.map((effort) => [effort, { reasoningEffort: effort }]),
);

export function modelDisplayName(updateLatest = null) {
  return updateLatest ? `${MODEL_NAME} (update v${updateLatest} available)` : MODEL_NAME;
}

export function buildV1Model(updateLatest = null) {
  return {
    [DEFAULT_MODEL]: {
      id: DEFAULT_MODEL,
      name: modelDisplayName(updateLatest),
      attachment: true,
      reasoning: MODEL_REASONING_EFFORTS.length > 0,
      tool_call: true,
      temperature: false,
      modalities: { input: [...MODEL_INPUT_MODALITIES], output: ["text"] },
      cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      limit: { context: MODEL_CONTEXT_WINDOW, output: MODEL_MAX_OUTPUT_TOKENS },
      ...(MODEL_REASONING_EFFORTS.length > 0
        ? { variants: Object.fromEntries(Object.entries(REASONING_VARIANTS).map(([id, settings]) => [id, { ...settings }])) }
        : {}),
    },
  };
}

export function buildV1ProviderConfig(updateLatest = null) {
  return {
    npm: "@ai-sdk/openai-compatible",
    name: PROVIDER_NAME,
    api: VIRTUAL_BASE_URL,
    options: { baseURL: VIRTUAL_BASE_URL },
    models: buildV1Model(updateLatest),
  };
}

export function mergeOpenCodeConfig(cfg, updateLatest = null) {
  if (!cfg || typeof cfg !== "object") return cfg;
  cfg.provider = cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {};
  const existing = cfg.provider[PROVIDER_ID] && typeof cfg.provider[PROVIDER_ID] === "object"
    ? cfg.provider[PROVIDER_ID]
    : {};
  const defaults = buildV1ProviderConfig(updateLatest);
  const existingModels = existing.models && typeof existing.models === "object" ? existing.models : {};
  const existingCanonical = existingModels[DEFAULT_MODEL] && typeof existingModels[DEFAULT_MODEL] === "object"
    ? existingModels[DEFAULT_MODEL]
    : {};
  cfg.provider[PROVIDER_ID] = {
    ...defaults,
    ...existing,
    options: {
      ...defaults.options,
      ...(existing.options && typeof existing.options === "object" ? existing.options : {}),
    },
    models: {
      ...existingModels,
      // Capability fields (including the advertised context/output budget)
      // come from muse-app so a stale persisted limit cannot override the
      // current budget; extra user keys and other models are preserved.
      [DEFAULT_MODEL]: { ...existingCanonical, ...defaults.models[DEFAULT_MODEL] },
    },
  };
  return cfg;
}

export function buildV2Models({ providerID = PROVIDER_ID, updateLatest = null } = {}) {
  return [{
    id: DEFAULT_MODEL,
    modelID: DEFAULT_MODEL,
    providerID,
    name: modelDisplayName(updateLatest),
    capabilities: {
      tools: true,
      input: [...MODEL_INPUT_MODALITIES],
      output: ["text"],
      temperature: false,
    },
    variants: MODEL_REASONING_EFFORTS.map((effort) => ({
      id: effort,
      settings: { ...REASONING_VARIANTS[effort] },
    })),
    time: { released: 0 },
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    status: "active",
    enabled: true,
    limit: { context: MODEL_CONTEXT_WINDOW, output: MODEL_MAX_OUTPUT_TOKENS },
  }];
}

export function buildV2ProviderInfo(baseUrl, token, bridgeTokenHeader) {
  return {
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    activation: "enabled",
    package: OPENCODE_PROVIDER_PACKAGE,
    headers: { [bridgeTokenHeader]: token },
    settings: {
      baseURL: baseUrl,
      apiKey: false,
      timeout: 300_000,
      headerTimeout: false,
      chunkTimeout: false,
    },
  };
}
