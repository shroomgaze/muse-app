// OpenCode V2 server plugin. Registers the muse-app provider with OpenCode's
// built-in openai-compatible provider package and backs it with an in-process
// authenticated loopback bridge over the shared muse-app engine.

import { createEngine } from "../../src/engine.mjs";
import {
  PROVIDER_ID, buildV2Models, buildV2ProviderInfo,
} from "./models.mjs";
import { BRIDGE_TOKEN_HEADER, startMuseV2Bridge } from "./v2-bridge.mjs";
import { checkOpenCodeUpdate } from "./update-notice.mjs";

export const OPENCODE_V2_PLUGIN_ID = "opencode-muse-app";
export { BRIDGE_TOKEN_HEADER, startMuseV2Bridge };

export function createMuseAppOpenCodeV2Plugin(deps = {}) {
  return {
    id: OPENCODE_V2_PLUGIN_ID,
    async setup(ctx) {
      const updateLatest = await checkOpenCodeUpdate({ deps });
      const engine = deps.engine ?? createEngine({ clientName: "OpenCode" });
      const bridge = await startMuseV2Bridge({
        engine,
        clientName: deps.clientName ?? "OpenCode",
        ...(deps.maxBodyBytes !== undefined ? { maxBodyBytes: deps.maxBodyBytes } : {}),
      });
      let registration;
      try {
        registration = await ctx.provider.transform((editor) => {
          editor.add({
            info: buildV2ProviderInfo(bridge.baseUrl, bridge.token, BRIDGE_TOKEN_HEADER),
            models: buildV2Models({ providerID: PROVIDER_ID, updateLatest }),
          });
        });
      } catch (error) {
        await bridge.close();
        try { await engine.dispose?.(); } catch { /* ignore */ }
        throw error;
      }
      let disposed = false;
      return async () => {
        if (disposed) return;
        disposed = true;
        try { await registration?.dispose?.(); } catch { /* ignore */ }
        await bridge.close();
        try { await engine.dispose?.(); } catch { /* ignore */ }
      };
    },
  };
}

export const MuseAppOpenCodeV2Plugin = createMuseAppOpenCodeV2Plugin();
export default MuseAppOpenCodeV2Plugin;
