import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractModuleSpecifiers,
  scanModule,
  traceRuntimeClosure,
} from "../scripts/lib/module-closure.mjs";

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
  assert.ok(opencodeFiles.every((file) => file === "extensions/opencode/index.mjs" || file.startsWith("src/")));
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
