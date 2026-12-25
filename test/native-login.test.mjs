import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "muse-app-native-login-"));
process.env.MUSE_APP_DATA_DIR = dataDir;
process.env.MUSE_APP_NO_ENV_FILE = "1";
delete process.env.MUSE_COOKIE;
delete process.env.MUSE_APP_NO_BROWSER_COOKIE;

const { detectMuseLogin, ensureMuseLogin, parseCookieInput } = await import("../src/cookies.mjs");
const { createMuseAuth, museAuth } = await import("../extensions/pi/index.mjs");
const { createEngine } = await import("../src/engine.mjs");
const { createMcpHandler } = await import("../src/mcp.mjs");

test.after(() => { rmSync(dataDir, { recursive: true, force: true }); });

class FakeGateway {
  constructor(replies) {
    this.replies = [...replies];
    this.sent = [];
    this.events = [];
    this.seq = 0;
    this.deleted = [];
    this.closed = false;
    this.pending = null;
  }
  async sendChat({ text, items, sessionId }) {
    this.sent.push({ text, items, sessionId });
    (this.pending ??= []).push(this.replies.shift());
    return { messageId: `u-${this.sent.length}`, sessionId };
  }
  async history() {
    while (this.pending?.length) {
      const reply = this.pending.shift();
      this.seq += 2;
      this.events.push({ seq: this.seq - 1, event_name: "message.user", payload: { display_text: "p", content: "p", message_id: `u-${this.seq - 1}` } });
      this.events.push({ seq: this.seq + 0, event_name: "message.assistant", payload: { display_text: reply, content: reply, status: "completed", message_id: `a-${this.seq}`, metadata: { message_kind: "message" } } });
    }
    return this.events;
  }
  async deleteSession(sessionId) { this.deleted.push(sessionId); return true; }
  close() { this.closed = true; }
}

test("ensureMuseLogin uses an existing login without touching the browser", async () => {
  let browserCalls = 0;
  let validateCalls = 0;
  let saveCalls = 0;
  const result = await ensureMuseLogin({
    find: () => "hatch_sess=saved",
    readBrowser: () => { browserCalls++; return { cookie: "hatch_sess=browser" }; },
    validate: async () => { validateCalls++; },
    save: () => { saveCalls++; },
  });
  assert.deepEqual(result, { cookie: "hatch_sess=saved", source: "saved", imported: false });
  assert.equal(browserCalls, 0);
  assert.equal(validateCalls, 0);
  assert.equal(saveCalls, 0);
});

test("ensureMuseLogin validates and saves a browser login only when missing", async () => {
  const validated = [];
  const saved = [];
  const result = await ensureMuseLogin({
    find: () => undefined,
    readBrowser: () => ({ cookie: "hatch_sess=browser-value", source: "Chrome" }),
    validate: async (cookie, options) => { validated.push({ cookie, options }); },
    save: (cookie) => { saved.push(cookie); return cookie; },
  });
  assert.deepEqual(result, {
    cookie: "hatch_sess=browser-value",
    source: "Chrome",
    imported: true,
  });
  assert.deepEqual(validated, [{ cookie: "hatch_sess=browser-value", options: { signal: undefined, force: true } }]);
  assert.deepEqual(saved, ["hatch_sess=browser-value"]);
});

test("ensureMuseLogin rejects missing, invalid, and disabled browser logins without saving", async () => {
  let saved = 0;
  await assert.rejects(
    () => ensureMuseLogin({
      find: () => undefined,
      readBrowser: () => undefined,
      validate: async () => {},
      save: () => { saved++; },
    }),
    (error) => /No Muse login found/.test(error.message) && /\/login/.test(error.message) && /muse-app login/.test(error.message),
  );
  await assert.rejects(
    () => ensureMuseLogin({
      find: () => undefined,
      readBrowser: () => ({ cookie: "hatch_sess=bad", source: "Chrome" }),
      validate: async () => { throw new Error("Muse refused the login (HTTP 401)."); },
      save: () => { saved++; },
    }),
    /Muse refused the login/,
  );
  assert.equal(saved, 0);

  const previous = process.env.MUSE_APP_NO_BROWSER_COOKIE;
  process.env.MUSE_APP_NO_BROWSER_COOKIE = "1";
  try {
    await assert.rejects(
      () => ensureMuseLogin({
        find: () => undefined,
        validate: async () => {},
        save: () => { saved++; },
      }),
      /No Muse login found/,
    );
  } finally {
    if (previous === undefined) delete process.env.MUSE_APP_NO_BROWSER_COOKIE;
    else process.env.MUSE_APP_NO_BROWSER_COOKIE = previous;
  }
  assert.equal(saved, 0);
});

test("ensureMuseLogin propagates abort without saving", async () => {
  const controller = new AbortController();
  let saved = 0;
  await assert.rejects(
    () => ensureMuseLogin({
      signal: controller.signal,
      find: () => undefined,
      readBrowser: () => ({ cookie: "hatch_sess=browser" }),
      validate: async (_cookie, options) => {
        assert.equal(options.signal, controller.signal);
        controller.abort();
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      },
      save: () => { saved++; },
    }),
    (error) => error.name === "AbortError",
  );
  assert.equal(saved, 0);
});

test("detectMuseLogin checks saved/env login without network or database writes", () => {
  const previous = process.env.MUSE_COOKIE;
  process.env.MUSE_COOKIE = "hatch_sess=env-value";
  try {
    assert.deepEqual(detectMuseLogin(), { source: "saved" });
    assert.equal(parseCookieInput(process.env.MUSE_COOKIE), "hatch_sess=env-value");
  } finally {
    if (previous === undefined) delete process.env.MUSE_COOKIE;
    else process.env.MUSE_COOKIE = previous;
  }
});

test("Pi auth check and resolve expose availability without making login side effects", async () => {
  const missing = createMuseAuth({ detectLogin: () => undefined });
  assert.equal(await missing.apiKey.check({}), undefined);
  assert.equal(await missing.apiKey.resolve({}), undefined);

  const available = createMuseAuth({ detectLogin: () => ({ source: "Chrome" }) });
  assert.deepEqual(await available.apiKey.check({}), { type: "api_key", source: "Chrome" });
  assert.deepEqual(await available.apiKey.resolve({}), { auth: { apiKey: "cookie" }, source: "Chrome" });
  assert.equal(typeof museAuth.apiKey.login, "function");
});

test("Pi /login imports a validated browser login without prompting or leaking secrets", async () => {
  const events = [];
  let prompted = 0;
  const saved = [];
  const auth = createMuseAuth({
    readBrowserCookie: () => ({ cookie: "hatch_sess=browser-secret", source: "Chrome" }),
    validateCookie: async (cookie, options) => {
      assert.equal(cookie, "hatch_sess=browser-secret");
      assert.equal(options.force, true);
    },
    saveCookie: (cookie) => { saved.push(cookie); return cookie; },
  });
  const result = await auth.apiKey.login({
    notify: (event) => events.push(event),
    prompt: async () => { prompted++; return "hatch_sess=unused"; },
  });
  assert.deepEqual(result, { type: "api_key", key: "cookie" });
  assert.equal(prompted, 0);
  assert.deepEqual(saved, ["hatch_sess=browser-secret"]);
  assert.ok(events.some((event) => event.type === "info"));
  assert.ok(events.every((event) => !JSON.stringify(event).includes("hatch_sess=browser-secret")));
});

test("Pi /login falls back to a secret paste prompt when browser login fails", async () => {
  const events = [];
  const saved = [];
  const validated = [];
  let promptOptions;
  const auth = createMuseAuth({
    readBrowserCookie: () => ({ cookie: "hatch_sess=bad-browser", source: "Chrome" }),
    validateCookie: async (cookie, options) => {
      validated.push({ cookie, options });
      if (cookie === "hatch_sess=bad-browser") throw new Error("Muse refused the login (HTTP 401).");
    },
    saveCookie: (cookie) => { saved.push(cookie); return cookie; },
  });
  const result = await auth.apiKey.login({
    notify: (event) => events.push(event),
    prompt: async (options) => {
      promptOptions = options;
      return "hatch_sess=pasted-secret";
    },
  });
  assert.deepEqual(result, { type: "api_key", key: "cookie" });
  assert.equal(promptOptions.type, "secret");
  assert.equal(validated.length, 2);
  assert.equal(validated[0].cookie, "hatch_sess=bad-browser");
  assert.equal(validated[1].cookie, "hatch_sess=pasted-secret");
  assert.equal(validated[1].options.force, true);
  assert.deepEqual(saved, ["hatch_sess=pasted-secret"]);
  assert.ok(events.some((event) => event.links?.some((link) => link.url === "https://muse.ai/")));
  assert.ok(events.every((event) => !JSON.stringify(event).includes("pasted-secret") && !JSON.stringify(event).includes("bad-browser")));
});

test("Pi /login honors cancellation and never saves an invalid pasted cookie", async () => {
  const saved = [];
  const controller = new AbortController();
  controller.abort();
  const cancelled = createMuseAuth({
    readBrowserCookie: () => { throw new Error("must not read browser after abort"); },
    saveCookie: () => { saved.push("called"); },
  });
  await assert.rejects(
    () => cancelled.apiKey.login({ signal: controller.signal, notify: () => {}, prompt: async () => "" }),
    (error) => error.name === "AbortError",
  );
  assert.deepEqual(saved, []);

  const invalid = createMuseAuth({
    readBrowserCookie: () => undefined,
    validateCookie: async () => {},
    saveCookie: (cookie) => { saved.push(cookie); },
  });
  await assert.rejects(
    () => invalid.apiKey.login({ notify: () => {}, prompt: async () => "foo=bar" }),
    /hatch_sess/,
  );
  assert.deepEqual(saved, []);
});

test("MCP muse_quota resolves and imports a browser login before requesting quota", async () => {
  let resolved = 0;
  let accessedCookie;
  let tokenSeen;
  const handler = createMcpHandler({
    engine: { complete: async () => ({ text: "" }), dispose: async () => {} },
    ensureLogin: async () => {
      resolved++;
      return { cookie: "hatch_sess=mcp-login" };
    },
    accessTokenFor: async (cookie) => {
      accessedCookie = cookie;
      return "access-token";
    },
    fetchQuota: async (access) => {
      tokenSeen = access;
      return { isPaid: false, percentUsed: 12.5, remainingPercent: 87.5, topupBalance: null };
    },
  });
  const response = await handler.handle({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "muse_quota", arguments: {} },
  });
  assert.equal(resolved, 1);
  assert.equal(accessedCookie, "hatch_sess=mcp-login");
  assert.equal(tokenSeen, "access-token");
  assert.match(response.result.content[0].text, /Used: 12\.5%/);
  assert.equal(response.result.isError, false);
});

test("engine resolves login lazily and retries after a missing-login failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-app-engine-login-"));
  const gw = new FakeGateway(['{"type":"final","text":"hello"}']);
  let attempts = 0;
  let cookieSeen;
  const engine = createEngine({
    dataDir: dir,
    loadAccounts: () => ({ accounts: [] }),
    resolveLogin: async () => {
      attempts++;
      if (attempts === 1) throw new Error("No Muse login found.");
      return { cookie: "hatch_sess=engine-login" };
    },
    connectGateway: async ({ cookie }) => {
      cookieSeen = cookie;
      return gw;
    },
  });
  try {
    assert.equal(attempts, 0, "login is lazy, not resolved at engine creation");
    await assert.rejects(
      () => engine.complete({ messages: [{ role: "user", content: "hi" }] }, { sessionKey: "s" }),
      /No Muse login found/,
    );
    assert.equal(attempts, 1);
    const result = await engine.complete({ messages: [{ role: "user", content: "hi" }] }, { sessionKey: "s" });
    assert.equal(result.text, "hello");
    assert.equal(attempts, 2);
    assert.equal(cookieSeen, "hatch_sess=engine-login");
  } finally {
    await engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
