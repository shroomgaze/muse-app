import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadonlyTools, READONLY_TOOL_DEFS } from "../src/local-tools.mjs";

test("readonly local tools read/list/find/grep inside workspace and block escapes", async () => {
  const root = mkdtempSync(join(tmpdir(), "muse-app-tools-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "README.md"), "hello world\nsecond line\n");
  writeFileSync(join(root, "src", "app.js"), "export const x = 1;\n// hello from app\n");
  writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
  const tools = createReadonlyTools(root);
  assert.deepEqual(READONLY_TOOL_DEFS.map((t) => t.function.name), ["read", "ls", "find", "grep"]);

  const read = await tools.execute("read", { path: "README.md", limit: 1 });
  assert.match(read, /File: README\.md \(2 lines\)/);
  assert.match(read, /1: hello world/);
  assert.match(read, /more lines/);

  const ls = await tools.execute("ls", {});
  assert.match(ls, /README\.md/);
  assert.match(ls, /src\//);

  const found = await tools.execute("find", { pattern: "*.js" });
  assert.match(found, /src\/app\.js/);

  const grep = await tools.execute("grep", { pattern: "hello", ignore_case: true });
  assert.match(grep, /README\.md:1:hello world/);
  assert.match(grep, /src\/app\.js:2:.*hello from app/);

  await assert.rejects(() => tools.execute("read", { path: "../outside.txt" }), /outside the workspace/);
  await assert.rejects(() => tools.execute("read", { path: "bin.dat" }), /binary/);
  await assert.rejects(() => tools.execute("grep", { pattern: "[" }), /invalid regular expression/);
  await assert.rejects(() => tools.execute("write", { path: "x" }), /unknown tool/);
});
