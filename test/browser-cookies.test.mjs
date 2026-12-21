import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import {
  decryptChromeValue,
  deriveChromeKey,
  parseSafariBinaryCookies,
  readBrowserCookie,
} from "../src/browser-cookies.mjs";

function encryptChromeValue(value, hostKey, key, { prefixHost = true } = {}) {
  const body = prefixHost
    ? Buffer.concat([createHash("sha256").update(hostKey).digest(), Buffer.from(value, "utf8")])
    : Buffer.from(value, "utf8");
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.from(" ".repeat(16), "ascii"));
  return Buffer.concat([Buffer.from("v10", "ascii"), cipher.update(body), cipher.final()]);
}

test("Chromium v10 cookie decryption handles host-prefixed and legacy values", () => {
  const key = deriveChromeKey("test-password", 1003);
  const prefixed = encryptChromeValue("cookie-value-1", ".muse.ai", key);
  assert.equal(decryptChromeValue(prefixed, ".muse.ai", key), "cookie-value-1");
  const legacy = encryptChromeValue("cookie-value-2", ".muse.ai", key, { prefixHost: false });
  assert.equal(decryptChromeValue(legacy, ".muse.ai", key), "cookie-value-2");
  assert.equal(decryptChromeValue(prefixed, ".muse.ai", deriveChromeKey("wrong", 1003)), undefined);
  assert.equal(decryptChromeValue(Buffer.from("v20not-supported"), ".muse.ai", key), undefined);
});

test("Safari binarycookies parser extracts matching cookies", () => {
  const strings = Buffer.from(".muse.ai\0hatch_sess\0/\0safari-value\0", "utf8");
  const cookie = Buffer.alloc(24);
  cookie.writeUInt32LE(24 + strings.length, 0);
  cookie.writeUInt32LE(0, 4);
  cookie.writeUInt32LE(24, 8);
  cookie.writeUInt32LE(24 + ".muse.ai".length + 1, 12);
  cookie.writeUInt32LE(24 + ".muse.ai".length + 1 + "hatch_sess".length + 1, 16);
  cookie.writeUInt32LE(24 + ".muse.ai".length + 1 + "hatch_sess".length + 1 + 2, 20);
  const record = Buffer.concat([cookie, strings]);
  const page = Buffer.alloc(12);
  page.writeUInt32LE(0x100, 0);
  page.writeUInt32LE(1, 4);
  page.writeUInt32LE(12, 8);
  const file = Buffer.alloc(8);
  file.write("cook", 0, 4, "ascii");
  file.writeUInt32BE(1, 4);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(page.length + record.length, 0);
  const parsed = parseSafariBinaryCookies(Buffer.concat([file, size, page, record]));
  assert.deepEqual(parsed, [{ host: ".muse.ai", name: "hatch_sess", value: "safari-value" }]);
});

test("browser cookie import can be disabled with an environment variable", () => {
  const previous = process.env.MUSE_APP_NO_BROWSER_COOKIE;
  process.env.MUSE_APP_NO_BROWSER_COOKIE = "1";
  try {
    assert.equal(readBrowserCookie({ refresh: true }), undefined);
  } finally {
    if (previous === undefined) delete process.env.MUSE_APP_NO_BROWSER_COOKIE;
    else process.env.MUSE_APP_NO_BROWSER_COOKIE = previous;
  }
});
