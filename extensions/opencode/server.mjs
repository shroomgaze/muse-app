// OpenCode V2 server entrypoint. Host.resolve() tries ./server before the
// package root, so OpenCode V2 loads this plugin definition. The parent
// entrypoint keeps OpenCode V1 compatibility.

import { MuseAppOpenCodePlugin } from "./index.mjs";
import { MuseAppOpenCodeV2Plugin, OPENCODE_V2_PLUGIN_ID } from "./v2.mjs";

export const MuseAppOpenCodeServerPlugin = {
  id: OPENCODE_V2_PLUGIN_ID,
  server: MuseAppOpenCodePlugin,
  setup: MuseAppOpenCodeV2Plugin.setup,
};
export default MuseAppOpenCodeServerPlugin;
