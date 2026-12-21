import test from "node:test";
import assert from "node:assert/strict";
import { parseCookieInput } from "../src/cookies.mjs";

test("header, bare value and JSON cookie parsing", () => {
  assert.equal(parseCookieInput("hatch_sess=abc; other=1"), "hatch_sess=abc; other=1");
  assert.equal(parseCookieInput("abc123"), "hatch_sess=abc123");
  assert.equal(parseCookieInput('{"cookies":{"hatch_sess":"jsonval","x":"y"}}'), "hatch_sess=jsonval; x=y");
  assert.equal(parseCookieInput('{"hatch_sess":"flat"}'), "hatch_sess=flat");
  assert.equal(parseCookieInput("Cookie: hatch_sess=hdr\n other=v"), "hatch_sess=hdr; other=v");
});

test("Netscape jar parsing keeps muse.ai rows and strips #HttpOnly_", () => {
  const jar = [
    "# Netscape HTTP Cookie File",
    "#HttpOnly_.muse.ai\tTRUE\t/\tTRUE\t0\thatch_sess\tjarval",
    ".muse.ai\tTRUE\t/\tTRUE\t0\tother\tv1",
    "evil.example\tTRUE\t/\tTRUE\t0\thatch_sess\tbad",
    ".muse.ai\tTRUE\t/\tTRUE\t0\tsubdomain_only\tignored",
  ].join("\n");
  assert.equal(parseCookieInput(jar), "hatch_sess=jarval; other=v1; subdomain_only=ignored");
});

test("missing hatch_sess and malformed JSON are rejected", () => {
  assert.throws(() => parseCookieInput("foo=bar"), /hatch_sess/);
  assert.throws(() => parseCookieInput("{bad json"), /JSON/);
  assert.throws(() => parseCookieInput(""), /No Muse cookie/);
});
