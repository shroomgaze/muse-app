import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  extractModuleSpecifiers,
  scanModule,
  traceRuntimeClosure,
} from "../scripts/lib/module-closure.mjs";
import {
  buildExtensionPackage,
  buildExtensionPackages,
} from "../scripts/lib/extension-package.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("module scanner extracts static, side-effect, re-export and literal dynamic imports", () => {
  const source = `
    // import "not-a-comment.mjs";
    /* export * from "not-a-block-comment.mjs"; */
    import a from "./a.mjs";
    import { b, c as d } from "../b.mjs";
    import "side-effect.mjs";
    export { e } from "./e.mjs";
    export * from "./star.mjs";
    const text = "import 'not-a-string.mjs'";
    const tpl = \`import "not-a-template.mjs" \${"import 'nested-string.mjs'"}\`;
    const re = /import "not-a-regex.mjs"/;
    const lazy = import("./lazy.mjs");
    // import "comment-only.mjs";
  `;
  assert.deepEqual(extractModuleSpecifiers(source), [
    "./a.mjs",
    "../b.mjs",
    "side-effect.mjs",
    "./e.mjs",
    "./star.mjs",
    "./lazy.mjs",
  ]);
});

test("module scanner flags non-literal dynamic imports", () => {
  const scanned = scanModule(`const name = "x"; await import(name);`);
  assert.equal(scanned.nonLiteralDynamicImports, 1);
  assert.deepEqual(scanned.specifiers, []);
});

test("module scanner ignores import.meta and handles regex after operators", () => {
  const source = `
    const here = import.meta.url;
    const re = /[/]import "bad.mjs"/;
    const ratio = a / b;
    import x from "./x.mjs";
  `;
  assert.deepEqual(extractModuleSpecifiers(source), ["./x.mjs"]);
});

test("runtime closure traces only reachable files within allowed roots", () => {
  const piFiles = traceRuntimeClosure({
    baseRoot: ROOT,
    entry: "extensions/pi/index.mjs",
    allowedRoots: ["extensions/pi/", "src/"],
    allowedExternal: ["@earendil-works/pi-ai"],
    label: "pi-muse-app",
  });
  assert.ok(piFiles.includes("extensions/pi/index.mjs"));
  assert.ok(piFiles.includes("src/engine.mjs"));
  assert.ok(piFiles.includes("src/core/complete-chat.mjs"));
  assert.ok(!piFiles.includes("src/mcp.mjs"));
  assert.ok(!piFiles.includes("src/gateway.mjs"));
  assert.ok(piFiles.every((file) => file === "extensions/pi/index.mjs" || file.startsWith("src/")));

  const opencodeFiles = traceRuntimeClosure({
    baseRoot: ROOT,
    entry: "extensions/opencode/index.mjs",
    allowedRoots: ["extensions/opencode/", "src/"],
    label: "opencode-muse-app",
  });
  assert.ok(opencodeFiles.includes("extensions/opencode/index.mjs"));
  assert.ok(opencodeFiles.includes("src/engine.mjs"));
  assert.ok(opencodeFiles.every((file) => file.startsWith("extensions/opencode/") || file.startsWith("src/")));
});

test("runtime closure rejects undeclared externals and unapproved roots", () => {
  assert.throws(
    () => traceRuntimeClosure({
      baseRoot: ROOT,
      entry: "extensions/pi/index.mjs",
      allowedRoots: ["extensions/pi/", "src/"],
      label: "pi-muse-app",
    }),
    /Undeclared external dependency.*@earendil-works\/pi-ai/,
  );
  assert.throws(
    () => traceRuntimeClosure({
      baseRoot: ROOT,
      entry: "extensions/opencode/index.mjs",
      allowedRoots: ["extensions/opencode/"],
      label: "opencode-muse-app",
    }),
    /Unapproved runtime file.*src\/engine\.mjs/,
  );
});

test("standalone extension packages contain only their traced closure and remapped entries", () => {
  const outRoot = mkdtempSync(join(ROOT, ".packages-test-"));
  try {
    const built = buildExtensionPackages({ baseRoot: ROOT, outRoot });
    const byTarget = Object.fromEntries(built.map((pkg) => [pkg.targetName, pkg]));
    assert.deepEqual(Object.keys(byTarget), ["pi", "opencode", "mcp"]);

    const piPkg = JSON.parse(readFileSync(join(byTarget.pi.outDir, "package.json"), "utf8"));
    assert.equal(piPkg.name, "pi-muse-app");
    assert.deepEqual(piPkg.pi.extensions, ["./extensions/pi/index.mjs"]);
    assert.ok(!piPkg.files.includes("src/gateway.mjs"));
    assert.ok(!piPkg.files.includes("src/dashboard.html"));

    const opencodePkg = JSON.parse(readFileSync(join(byTarget.opencode.outDir, "package.json"), "utf8"));
    assert.equal(opencodePkg.name, "opencode-muse-app");
    assert.equal(opencodePkg.main, "./extensions/opencode/index.mjs");
    assert.deepEqual(opencodePkg.exports, {
      ".": "./extensions/opencode/index.mjs",
      "./server": "./extensions/opencode/server.mjs",
    });
    assert.ok(byTarget.opencode.runtimeFiles.includes("extensions/opencode/v2.mjs"));
    assert.ok(byTarget.opencode.runtimeFiles.includes("extensions/opencode/v2-bridge.mjs"));

    const mcpPkg = JSON.parse(readFileSync(join(byTarget.mcp.outDir, "package.json"), "utf8"));
    assert.equal(mcpPkg.name, "mcp-muse-app");
    assert.equal(mcpPkg.bin["mcp-muse-app"], "./extensions/mcp/index.mjs");

    for (const pkg of built) {
      assert.ok(existsSync(join(pkg.outDir, "README.md")));
      assert.ok(existsSync(join(pkg.outDir, "LICENSE")));
      assert.ok(existsSync(join(pkg.outDir, "DISCLAIMER.md")));
      assert.ok(existsSync(join(pkg.outDir, ".muse-package-build")));
      assert.ok(!pkg.manifest.files.includes(".muse-package-build"));
      for (const file of pkg.manifest.files) {
        assert.ok(existsSync(join(pkg.outDir, ...file.split("/"))), `missing ${file} in ${pkg.name}`);
      }
    }
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("built standalone packages import and run from their own output directory", async () => {
  const outRoot = mkdtempSync(join(ROOT, ".packages-test-"));
  try {
    const built = Object.fromEntries(
      buildExtensionPackages({ baseRoot: ROOT, outRoot }).map((pkg) => [pkg.targetName, pkg]),
    );

    const mcp = await import(pathToFileURL(join(built.mcp.outDir, "extensions/mcp/index.mjs")).href);
    const handler = mcp.createMcpHandler({ quota: async () => "quota-left" });
    const initialize = await handler.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(initialize.result.serverInfo.name, "muse-app");
    const tools = await handler.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(tools.result.tools.map((tool) => tool.name), ["ask_muse", "muse_quota"]);
    const quota = await handler.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "muse_quota" } });
    assert.equal(quota.result.content[0].text, "quota-left");
    await handler.dispose();

    const opencode = await import(pathToFileURL(join(built.opencode.outDir, "extensions/opencode/index.mjs")).href);
    assert.equal(typeof opencode.default, "function");
    const server = await import(pathToFileURL(join(built.opencode.outDir, "extensions/opencode/server.mjs")).href);
    assert.equal(server.default.id, "opencode-muse-app");
    assert.equal(typeof server.default.setup, "function");

    const pi = await import(pathToFileURL(join(built.pi.outDir, "extensions/pi/index.mjs")).href);
    assert.equal(typeof pi.default, "function");
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("package builder refuses unmanaged overwrite and supports target filtering", () => {
  const outRoot = mkdtempSync(join(ROOT, ".packages-test-"));
  try {
    const built = buildExtensionPackages({ baseRoot: ROOT, outRoot, only: "opencode" });
    assert.equal(built.length, 1);
    assert.equal(built[0].name, "opencode-muse-app");
    assert.throws(
      () => buildExtensionPackage({ targetName: "opencode", baseRoot: ROOT, outRoot }),
      /already exists/,
    );
    rmSync(join(built[0].outDir, ".muse-package-build"));
    assert.throws(
      () => buildExtensionPackage({ targetName: "opencode", baseRoot: ROOT, outRoot, clean: true }),
      /unmanaged existing directory/,
    );
    assert.throws(
      () => buildExtensionPackage({ targetName: "nope", baseRoot: ROOT, outRoot }),
      /Unknown extension target/,
    );
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});
