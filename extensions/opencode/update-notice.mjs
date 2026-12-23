// OpenCode has no toast API for server plugins, so surface an available
// update in the model display name (visible in the model picker) and on
// stderr (visible in `opencode run` and the OpenCode log). The check reuses
// the shared muse-app database cache and never blocks plugin loading for
// more than the registry timeout; failures stay silent.
import { getUpdateStatus } from "../../src/update.mjs";

export async function checkOpenCodeUpdate({ deps = {}, write = (line) => process.stderr.write(line) } = {}) {
  try {
    const status = await (deps.getUpdateStatus ?? getUpdateStatus)();
    if (!status?.updateAvailable || !status.latest) return null;
    write(`muse-app update available: v${status.current} -> v${status.latest}. Update the opencode-muse-app plugin to upgrade.\n`);
    return status.latest;
  } catch {
    return null;
  }
}
