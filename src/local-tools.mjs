// Read-only local tools for `muse-app ask --tools readonly`.
// Confined to the current working directory; no writes, no shell execution.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".next", ".cache"]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_READ_LINES = 400;
const MAX_OUTPUT = 30_000;

export const READONLY_TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a text file inside the workspace. Returns numbered lines.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to the workspace root" },
          offset: { type: "integer", minimum: 1, description: "First line (1-based), default 1" },
          limit: { type: "integer", minimum: 1, maximum: MAX_READ_LINES, description: "Number of lines, default 200" },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ls",
      description: "List files and directories inside the workspace.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Directory path relative to workspace, default ." } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find",
      description: "Find files by name glob inside the workspace, newest first.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory to search, default ." },
          pattern: { type: "string", description: "Glob for file names, e.g. *.ts or *test*; default *" },
          max_results: { type: "integer", minimum: 1, maximum: 200, description: "Default 100" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search text files inside the workspace with a regular expression.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression to search for" },
          path: { type: "string", description: "Directory or file to search, default ." },
          glob: { type: "string", description: "Glob filter for file names, default *" },
          ignore_case: { type: "boolean", description: "Case-insensitive search" },
          max_results: { type: "integer", minimum: 1, maximum: 100, description: "Default 50" },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
];

function clip(text, cap = MAX_OUTPUT) {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n[truncated: showing ${cap} of ${text.length} chars — narrow the path/pattern or use offset/limit]`;
}

function globToRegex(glob) {
  const escaped = String(glob || "*").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function createReadonlyTools(rootDir) {
  const root = resolve(rootDir);
  let realRootPromise;
  const realRoot = async () => (realRootPromise ??= realpath(root));

  async function resolveInside(pathArg) {
    if (typeof pathArg !== "string" || !pathArg.trim()) throw new Error("path is required");
    const base = await realRoot();
    const candidate = resolve(base, pathArg.replace(/^~(?=$|\/)/, ""));
    const rel = relative(base, candidate);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${pathArg} is outside the workspace`);
    let real;
    try { real = await realpath(candidate); }
    catch { real = candidate; }
    const realRel = relative(base, real);
    if (realRel.startsWith("..") || isAbsolute(realRel)) throw new Error(`${pathArg} resolves outside the workspace`);
    return { abs: real, rel: rel || ".", base };
  }

  async function walk(dir, out, max = 1000) {
    if (out.length >= max) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= max) return;
      if (entry.name.startsWith(".") && entry.name !== ".") {
        if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      }
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) await walk(full, out, max);
      else if (entry.isFile()) out.push(full);
    }
  }

  const handlers = {
    async read(args) {
      const { abs, rel } = await resolveInside(args.path);
      const info = await stat(abs);
      if (!info.isFile()) throw new Error(`${args.path} is not a file`);
      if (info.size > MAX_FILE_BYTES) throw new Error(`${args.path} is too large (${info.size} bytes; max ${MAX_FILE_BYTES})`);
      const text = await readFile(abs, "utf8");
      if (text.includes("\u0000")) throw new Error(`${args.path} looks like a binary file`);
      const rawLines = text.split(/\r?\n/);
      const lines = rawLines.length > 1 && rawLines[rawLines.length - 1] === "" ? rawLines.slice(0, -1) : rawLines;
      const offset = Math.max(1, Number(args.offset ?? 1));
      const limit = Math.min(MAX_READ_LINES, Math.max(1, Number(args.limit ?? 200)));
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      const numbered = slice.map((line, i) => `${offset + i}: ${line}`).join("\n");
      const suffix = offset - 1 + slice.length < lines.length ? `\n[${lines.length - (offset - 1 + slice.length)} more lines; use offset=${offset + slice.length}]` : "";
      return clip(`File: ${rel} (${lines.length} lines)\n${numbered}${suffix}`);
    },
    async ls(args) {
      const { abs, rel, base } = await resolveInside(args.path ?? ".");
      const entries = await readdir(abs, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const lines = entries.slice(0, 300).map((e) => `${e.isDirectory() ? "d" : "f"} ${relative(base, resolve(abs, e.name)).split(sep).join("/")}${e.isDirectory() ? "/" : ""}`);
      return clip(`${rel}:\n${lines.join("\n") || "(empty)"}${entries.length > 300 ? `\n[truncated: showing 300 of ${entries.length} entries]` : ""}`);
    },
    async find(args) {
      const { abs, base } = await resolveInside(args.path ?? ".");
      const re = globToRegex(args.pattern ?? "*");
      const files = [];
      await walk(abs, files, 2000);
      const matched = [];
      for (const file of files) {
        if (!re.test(file.split(sep).pop())) continue;
        const info = await stat(file).catch(() => null);
        if (info) matched.push({ file, mtime: info.mtimeMs });
      }
      matched.sort((a, b) => b.mtime - a.mtime);
      const max = Math.min(200, Math.max(1, Number(args.max_results ?? 100)));
      const shown = matched.slice(0, max).map((m) => relative(base, m.file).split(sep).join("/"));
      return clip(shown.join("\n") || "(no matches)") + (matched.length > max ? `\n[truncated: showing ${max} of ${matched.length} matches]` : "");
    },
    async grep(args) {
      if (typeof args.pattern !== "string" || !args.pattern) throw new Error("pattern is required");
      let re;
      try { re = new RegExp(args.pattern, args.ignore_case ? "i" : ""); } catch (e) { throw new Error(`invalid regular expression: ${e.message}`); }
      const { abs, base } = await resolveInside(args.path ?? ".");
      const info = await stat(abs);
      let files = [];
      if (info.isFile()) files = [abs];
      else {
        const all = [];
        await walk(abs, all, 1000);
        const globRe = globToRegex(args.glob ?? "*");
        files = all.filter((f) => globRe.test(f.split(sep).pop())).slice(0, 400);
      }
      const max = Math.min(100, Math.max(1, Number(args.max_results ?? 50)));
      const out = [];
      for (const file of files) {
        const st = await stat(file).catch(() => null);
        if (!st || st.size > MAX_FILE_BYTES) continue;
        let text;
        try { text = await readFile(file, "utf8"); } catch { continue; }
        if (text.includes("\u0000")) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (!re.test(lines[i])) continue;
          out.push(`${relative(base, file).split(sep).join("/")}:${i + 1}:${lines[i].slice(0, 300)}`);
          if (out.length >= max) break;
        }
        if (out.length >= max) break;
      }
      return clip(out.join("\n") || "(no matches)");
    },
  };

  return {
    definitions: READONLY_TOOL_DEFS,
    async execute(name, args) {
      const handler = handlers[name];
      if (!handler) throw new Error(`unknown tool ${name}`);
      return handler(args ?? {});
    },
  };
}
