// Zero-dependency ESM import scanner and runtime closure tracer used by the
// extension package builders. It intentionally supports only the subset of
// syntax the project uses: static imports, re-exports, and literal dynamic
// imports. Non-literal dynamic imports are rejected so a published package
// cannot silently pull files that were not traced into the closure.

import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "new", "in",
  "instanceof", "of", "yield", "await", "else", "do",
]);

const isIdentStart = (ch) => ch !== undefined && /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch) => ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

function skipLineComment(src, i) {
  while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i++;
  return i;
}

function skipBlockComment(src, i, label) {
  const end = src.indexOf("*/", i + 2);
  if (end === -1) throw new Error(`Unterminated block comment in ${label}`);
  return end + 2;
}

function readStringLiteral(src, start, label) {
  const quote = src[start];
  let i = start + 1;
  let value = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === quote) return { value, next: i + 1 };
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) break;
      if (next === "\r" || next === "\n") {
        i += next === "\r" && src[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      const escapes = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };
      value += escapes[next] ?? next;
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") throw new Error(`Unterminated string literal in ${label}`);
    value += ch;
    i++;
  }
  throw new Error(`Unterminated string literal in ${label}`);
}

function skipTemplateLiteral(src, start, label) {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && src[i + 1] === "{") {
      i = skipTemplateExpression(src, i + 2, label);
      continue;
    }
    i++;
  }
  throw new Error(`Unterminated template literal in ${label}`);
}

function skipTemplateExpression(src, start, label) {
  let i = start;
  let depth = 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      i = readStringLiteral(src, i, label).next;
      continue;
    }
    if (ch === "`") {
      i = skipTemplateLiteral(src, i, label);
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i = skipLineComment(src, i + 2);
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = skipBlockComment(src, i + 2, label);
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  throw new Error(`Unterminated template expression in ${label}`);
}

function skipRegexLiteral(src, start, label) {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") throw new Error(`Unterminated regular expression in ${label}`);
    if (inClass) {
      if (ch === "]") inClass = false;
    } else if (ch === "[") {
      inClass = true;
    } else if (ch === "/") {
      i++;
      while (isIdentPart(src[i])) i++;
      return i;
    }
    i++;
  }
  throw new Error(`Unterminated regular expression in ${label}`);
}

function skipSpaceAndComments(src, start, label) {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i = skipLineComment(src, i + 2);
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = skipBlockComment(src, i + 2, label);
      continue;
    }
    break;
  }
  return i;
}

function readIdentifier(src, start) {
  if (!isIdentStart(src[start])) return null;
  let i = start + 1;
  while (isIdentPart(src[i])) i++;
  return { word: src.slice(start, i), next: i };
}

function scanAfterImport(src, start, label) {
  const i = skipSpaceAndComments(src, start, label);
  const ch = src[i];
  if (ch === undefined) return { next: start, specifier: null };
  if (ch === ".") return { next: i + 1, specifier: null };
  if (ch === "(") {
    const j = skipSpaceAndComments(src, i + 1, label);
    if (src[j] === "'" || src[j] === '"') {
      const literal = readStringLiteral(src, j, label);
      const k = skipSpaceAndComments(src, literal.next, label);
      if (src[k] === ")") return { next: k + 1, specifier: literal.value };
    }
    return { next: i + 1, specifier: null, nonLiteralDynamicImport: true };
  }
  if (ch === "'" || ch === '"') {
    const literal = readStringLiteral(src, i, label);
    return { next: literal.next, specifier: literal.value };
  }
  // import <bindings> from "<specifier>"
  let cursor = i;
  while (cursor < src.length) {
    const skipped = skipSpaceAndComments(src, cursor, label);
    if (skipped >= src.length) break;
    if (src[skipped] === ";") break;
    if (src[skipped] === "'" || src[skipped] === '"') {
      // A random string in a malformed import clause is not a valid module.
      break;
    }
    const ident = readIdentifier(src, skipped);
    if (!ident) {
      cursor = skipped + 1;
      continue;
    }
    if (ident.word === "from") {
      const quoteAt = skipSpaceAndComments(src, ident.next, label);
      if (src[quoteAt] === "'" || src[quoteAt] === '"') {
        const literal = readStringLiteral(src, quoteAt, label);
        return { next: literal.next, specifier: literal.value };
      }
    }
    cursor = ident.next;
  }
  return { next: i, specifier: null };
}

function scanAfterExport(src, start, label) {
  const i = skipSpaceAndComments(src, start, label);
  if (src[i] !== "*" && src[i] !== "{") return { next: start, specifier: null };
  let cursor = i + 1;
  while (cursor < src.length) {
    const skipped = skipSpaceAndComments(src, cursor, label);
    if (skipped >= src.length) break;
    if (src[skipped] === ";") break;
    if (src[skipped] === "}" || src[skipped] === "*") {
      cursor = skipped + 1;
      continue;
    }
    const ident = readIdentifier(src, skipped);
    if (!ident) {
      cursor = skipped + 1;
      continue;
    }
    if (ident.word === "from") {
      const quoteAt = skipSpaceAndComments(src, ident.next, label);
      if (src[quoteAt] === "'" || src[quoteAt] === '"') {
        const literal = readStringLiteral(src, quoteAt, label);
        return { next: literal.next, specifier: literal.value };
      }
    }
    cursor = ident.next;
  }
  return { next: start, specifier: null };
}

/**
 * Scan one ES module for literal import/re-export/dynamic-import specifiers.
 * Returns `{ specifiers, nonLiteralDynamicImports }`.
 */
export function scanModule(source, label = "<module>") {
  const src = String(source);
  const specifiers = [];
  let nonLiteralDynamicImports = 0;
  let canStartRegex = true;
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i = skipLineComment(src, i + 2);
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = skipBlockComment(src, i + 2, label);
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = readStringLiteral(src, i, label).next;
      canStartRegex = false;
      continue;
    }
    if (ch === "`") {
      i = skipTemplateLiteral(src, i, label);
      canStartRegex = false;
      continue;
    }
    if (ch === "/" && canStartRegex) {
      i = skipRegexLiteral(src, i, label);
      canStartRegex = false;
      continue;
    }
    if (isIdentStart(ch)) {
      const ident = readIdentifier(src, i);
      if (ident.word === "import") {
        const result = scanAfterImport(src, ident.next, label);
        if (result.specifier) specifiers.push(result.specifier);
        if (result.nonLiteralDynamicImport) nonLiteralDynamicImports++;
        i = result.next;
        canStartRegex = true;
        continue;
      }
      if (ident.word === "export") {
        const result = scanAfterExport(src, ident.next, label);
        if (result.specifier) specifiers.push(result.specifier);
        i = result.next;
        canStartRegex = true;
        continue;
      }
      i = ident.next;
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(ident.word);
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_.]/.test(src[j])) j++;
      i = j;
      canStartRegex = false;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      i++;
      canStartRegex = false;
      continue;
    }
    if (ch === "+" && src[i + 1] === "+") {
      i += 2;
      canStartRegex = false;
      continue;
    }
    if (ch === "-" && src[i + 1] === "-") {
      i += 2;
      canStartRegex = false;
      continue;
    }
    // Punctuators and operators: after them a slash starts a regex literal.
    i++;
    canStartRegex = true;
  }

  return { specifiers, nonLiteralDynamicImports };
}

export function extractModuleSpecifiers(source, label = "<module>") {
  return [...new Set(scanModule(source, label).specifiers)];
}

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function normalizeRelPosix(value, label) {
  const normalized = path.posix.normalize(value);
  if (!normalized || normalized.startsWith("../") || normalized === ".." || path.posix.isAbsolute(normalized)) {
    throw new Error(`Unsafe relative path in ${label}: ${value}`);
  }
  return normalized;
}

function assertRegularFile(baseRoot, relPosix, label) {
  const full = path.join(baseRoot, ...relPosix.split("/"));
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat) throw new Error(`Missing runtime file in ${label}: ${relPosix}`);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Runtime file must be a regular file in ${label}: ${relPosix}`);
  }
  const relative = toPosix(path.relative(baseRoot, full));
  if (relative.startsWith("../") || relative === ".." || path.isAbsolute(relative)) {
    throw new Error(`Runtime file escapes package root in ${label}: ${relPosix}`);
  }
  return full;
}

/**
 * Trace the transitive relative-import closure of one entry file.
 *
 * - `allowedExternal`: bare specifiers permitted (plus any `node:` builtin).
 * - `allowedRoots`: optional top-level directory prefixes allowed for files in
 *   the closure, e.g. `["src/", "extensions/pi/"]`.
 */
export function traceRuntimeClosure({
  baseRoot,
  entry,
  allowedExternal = [],
  allowedRoots = [],
  label = "package",
} = {}) {
  if (!baseRoot) throw new Error("traceRuntimeClosure requires baseRoot");
  if (!entry) throw new Error("traceRuntimeClosure requires entry");
  const root = path.resolve(baseRoot);
  const entryPath = normalizeRelPosix(entry, `${label} entry`);
  const externalSet = new Set(allowedExternal);
  const roots = allowedRoots.map((prefix) => prefix.replace(/\/?$/, "/"));
  const visited = new Set();

  function isAllowedPath(relPosix) {
    if (relPosix === entryPath) return true;
    if (roots.length === 0) return true;
    return roots.some((prefix) => relPosix.startsWith(prefix));
  }

  function visit(relPosix, chain) {
    if (visited.has(relPosix)) return;
    if (!isAllowedPath(relPosix)) {
      throw new Error(`Unapproved runtime file in ${label}: ${relPosix} (chain: ${chain.join(" -> ")})`);
    }
    const full = assertRegularFile(root, relPosix, label);
    visited.add(relPosix);

    const code = readFileSync(full, "utf8");
    const scanned = scanModule(code, relPosix);
    if (scanned.nonLiteralDynamicImports > 0) {
      throw new Error(`Non-literal dynamic import is not allowed in ${label}: ${relPosix}`);
    }
    for (const specifier of scanned.specifiers) {
      if (specifier.startsWith("node:")) continue;
      if (specifier.startsWith(".")) {
        if (!specifier.endsWith(".mjs") && !specifier.endsWith(".js")) {
          throw new Error(`Relative import must name a file in ${label}: ${relPosix} -> ${specifier}`);
        }
        const resolved = normalizeRelPosix(
          path.posix.join(path.posix.dirname(relPosix), specifier),
          label,
        );
        visit(resolved, [...chain, relPosix]);
        continue;
      }
      if (specifier.startsWith("/") || /^[A-Za-z]:/.test(specifier)) {
        throw new Error(`Absolute import is not allowed in ${label}: ${relPosix} -> ${specifier}`);
      }
      if (!externalSet.has(specifier)) {
        throw new Error(`Undeclared external dependency in ${label}: ${relPosix} -> ${specifier}`);
      }
    }
  }

  visit(entryPath, []);
  return [...visited].sort();
}
