#!/usr/bin/env node
// mcp-muse-app: standalone MCP stdio server over the shared muse-app core.
// Run directly or via `npx -y mcp-muse-app`.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { serveMcp } from "../../src/mcp.mjs";

export { createMcpHandler, serveMcp } from "../../src/mcp.mjs";

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const executable = realpathSync(process.argv[1]);
    return pathToFileURL(executable).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) await serveMcp();
