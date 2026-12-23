// opencode-muse-app: parent package entry for OpenCode V1 plugins.
// OpenCode V2 uses ./server (see server.mjs and v2.mjs).
import { createEngine } from "../../src/engine.mjs";
import { createOpenAiFetch } from "./openai-fetch.mjs";
import { checkOpenCodeUpdate } from "./update-notice.mjs";
import {
  PROVIDER_ID, VIRTUAL_BASE_URL, buildV1Model, mergeOpenCodeConfig,
} from "./models.mjs";

let sharedEngine;

export function createMuseAppOpenCodePlugin(deps = {}) {
  const resolveEngine = () => {
    if (deps.engine) return deps.engine;
    sharedEngine ??= createEngine({ clientName: "OpenCode" });
    return sharedEngine;
  };
  return async function MuseAppOpenCodePlugin() {
    const updateLatest = await checkOpenCodeUpdate({ deps });
    return {
      async config(cfg) {
        mergeOpenCodeConfig(cfg, updateLatest);
      },
      auth: {
        provider: PROVIDER_ID,
        loader: async () => ({
          baseURL: VIRTUAL_BASE_URL,
          apiKey: "muse-shared-database",
          fetch: createOpenAiFetch({ engine: resolveEngine(), clientName: "OpenCode" }),
        }),
      },
      provider: {
        id: PROVIDER_ID,
        async models() {
          return buildV1Model(updateLatest);
        },
      },
    };
  };
}

export const MuseAppOpenCodePlugin = createMuseAppOpenCodePlugin();
export default MuseAppOpenCodePlugin;
