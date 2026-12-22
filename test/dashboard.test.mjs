import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGateway } from "../src/gateway.mjs";
import { KeyStore } from "../src/keystore.mjs";
import { RequestLog } from "../src/request-log.mjs";
import { openDb } from "../src/db.mjs";

const fakeGateway = () => ({
  closed: false, accountId: "default",
  async sendChat() { return { sessionId: "s1", messageId: "m1" }; },
  async history() { return []; },
  async deleteSession() { return true; },
  close() {},
});

async function withServer(options, fn) {
  const serverInfo = await startGateway({
    port: 0, host: "127.0.0.1", apiKey: "", threadCache: null,
    getGateway: async () => fakeGateway(), ...options,
  });
  try { return await fn(serverInfo); }
  finally { await new Promise((resolve) => serverInfo.server.close(resolve)); }
}

test("Dashboard HTML is served at /admin and /admin/ with safe headers and no secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-dashboard-"));
  const requestLog = new RequestLog();
  const keyStore = new KeyStore({ file: join(dir, "keys.json") });
  await withServer({ adminKey: "super-secret-admin", keyStore, requestLog, db: openDb(dir) }, async ({ url }) => {
    for (const path of ["/admin", "/admin/"]) {
      const res = await fetch(`${url}${path}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /text\/html/);
      assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
      assert.match(res.headers.get("content-security-policy"), /connect-src 'self'/);
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = await res.text();
      assert.match(body, /<title>muse-app · Admin<\/title>/);
      assert.match(body, /Sign in to the muse-app admin dashboard/);
      assert.match(body, /default password is/);
      assert.equal(body.includes("Username"), false, "password-only login");
      assert.match(body, /Usage/); assert.match(body, /data:image\/webp/);
      assert.match(body, /API keys/);
      assert.equal(body.includes("super-secret-admin"), false);
      assert.equal(/https?:\/\//.test(body), false, "dashboard has no external resources");
    }
    assert.equal(requestLog.size, 0, "dashboard/admin requests are not added to the request log");

    const unauth = await fetch(`${url}/admin/status`);
    assert.equal(unauth.status, 401);
    assert.equal((await unauth.json()).error.code, "admin_login_required");
    const auth = await fetch(`${url}/admin/status`, { headers: { Authorization: "Bearer super-secret-admin" } });
    assert.equal(auth.status, 200);
    const status = await auth.json();
    assert.equal(status.service, undefined);
    assert.equal(status.ok, true);
    assert.equal(typeof status.version, "string");
    assert.equal(requestLog.size, 0);
  });
});

test("Password-only login; default password warns but does not block", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-dashboard-"));
  await withServer({ adminKey: "", db: openDb(dir) }, async ({ url }) => {
    const page = await fetch(`${url}/admin`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /default password is/);
    const bad = await fetch(`${url}/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "wrong" }) });
    assert.equal(bad.status, 401);
    const login = await fetch(`${url}/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "admin" }) });
    assert.equal(login.status, 200);
    assert.equal((await login.json()).mustChangePassword, true);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.match(login.headers.get("set-cookie"), /HttpOnly/);
    const allowed = await fetch(`${url}/admin/status`, { headers: { Cookie: cookie } });
    assert.equal(allowed.status, 200, "default password does not block");
    const me = await (await fetch(`${url}/admin/me`, { headers: { Cookie: cookie } })).json();
    assert.equal(me.mustChangePassword, true, "dashboard warning flag");
    const weak = await fetch(`${url}/admin/change-password`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword: "admin", newPassword: "short" }) });
    assert.equal(weak.status, 400);
    const changed = await fetch(`${url}/admin/change-password`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword: "admin", newPassword: "correct-horse-9" }) });
    assert.equal(changed.status, 200);
    const cookie2 = changed.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(`${url}/admin/status`, { headers: { Cookie: cookie2 } })).status, 200);
    const settings = await fetch(`${url}/admin/settings`, { method: "PUT", headers: { Cookie: cookie2, "Content-Type": "application/json" }, body: JSON.stringify({ settings: { threadCacheMax: 7, evil: 1 } }) });
    assert.deepEqual((await settings.json()).settings, { threadCacheMax: 7 });
    const sessions = await (await fetch(`${url}/admin/sessions`, { headers: { Cookie: cookie2 } })).json();
    assert.deepEqual(sessions.data, []);
  });
});

test("Admin hardening: settings validation, CSRF origin, login throttle, request order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-dashboard-"));
  const requestLog = new RequestLog();
  requestLog.add({ method: "GET", path: "/v1/models", status: 200 });
  requestLog.add({ method: "POST", path: "/v1/chat/completions", status: 500 });
  assert.equal(requestLog.list(2)[0].status, 500, "newest request first");
  await withServer({ adminKey: "", db: openDb(dir), requestLog }, async ({ url }) => {
    for (let i = 0; i < 5; i++) {
      const bad = await fetch(`${url}/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "wrong" }) });
      assert.equal(bad.status, 401);
    }
    const blocked = await fetch(`${url}/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "admin" }) });
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).error.code, "login_rate_limited");
  });
  const dir2 = mkdtempSync(join(tmpdir(), "muse-dashboard-"));
  await withServer({ adminKey: "", db: openDb(dir2) }, async ({ url }) => {
    const login = await fetch(`${url}/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "admin" }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const invalid = await fetch(`${url}/admin/settings`, { method: "PUT", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ settings: { threadCacheMax: -1 } }) });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, "settings_invalid");
    const csrf = await fetch(`${url}/admin/settings`, { method: "PUT", headers: { Cookie: cookie, "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ settings: { threadCacheMax: 7 } }) });
    assert.equal(csrf.status, 403);
    assert.equal((await csrf.json()).error.code, "csrf_rejected");
  });
});

test("Default password must be changed for remote binds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-dashboard-"));
  await withServer({ host: "0.0.0.0", adminKey: "", db: openDb(dir) }, async ({ port }) => {
    const url = `http://127.0.0.1:${port}`;
    const login = await fetch(`${url}/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "admin" }) });
    assert.equal((await login.clone().json()).passwordChangeRequired, true);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const blocked = await fetch(`${url}/admin/status`, { headers: { Cookie: cookie } });
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).error.code, "password_change_required");
    const changed = await fetch(`${url}/admin/change-password`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword: "admin", newPassword: "correct-horse-9" }) });
    assert.equal(changed.status, 200);
    const cookie2 = changed.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(`${url}/admin/status`, { headers: { Cookie: cookie2 } })).status, 200);
  });
});
