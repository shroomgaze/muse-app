import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGateway } from "../src/gateway.mjs";
import { KeyStore } from "../src/keystore.mjs";
import { RequestLog } from "../src/request-log.mjs";
import { openDb, recordUsage, upsertDbAccount } from "../src/db.mjs";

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
      assert.deepEqual([...body.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((m) => m[0]), ["https://github.com/shroomgaze/muse-app/tree/main/extensions/pi", "https://github.com/shroomgaze/muse-app/tree/main/extensions/opencode", "https://github.com/shroomgaze/muse-app/tree/main/extensions/antigravity", "https://github.com/shroomgaze/muse-app", "https://github.com/sponsors/shroomgaze", "https://github.com/shroomgaze/muse-app/tree/main/extensions/pi", "https://github.com/shroomgaze/muse-app/tree/main/extensions/opencode", "https://github.com/shroomgaze/muse-app/tree/main/extensions/antigravity"], "only external dashboard links are the extension folders, Star and Sponsor; gateway URL stays runtime-provided");
      assert.match(body, /<span>☆<\/span>Star on GitHub/);
      assert.match(body, /<span>♥<\/span>Sponsor/);
      assert.match(body, /data-setup-step="welcome"/);
      assert.match(body, /Connect your Muse account/);
      assert.match(body, /Connect an agent/);
      assert.equal(body.includes('href="/admin/setup"'), false, "no Setup guide button in the dashboard header");
      assert.equal(body.includes("setup-entry"), false);
      assert.match(body, /async function loadRequests\(\)/);
      assert.match(body, /api\("\/admin\/requests\?limit="\+requestLimit\)/);
      assert.match(body, /Install to /);
      assert.equal(body.includes("Or install manually in your terminal"), false);
      assert.match(body, /Manual install guide/);
      assert.equal(body.includes("extension on GitHub"), false);
      assert.match(body, /\/admin\/assets\/pi-logo\.svg/);
      assert.match(body, /data-agent-install="opencode"/);
      assert.match(body, /data-agent-badge="opencode"/);
      assert.match(body, /data-agent-badge="pi"/);
      assert.match(body, /data-agent-badge="antigravity"/);
      assert.match(body, /agent-uninstall-btn/);
      assert.equal(body.includes("agent-menu"), false);
      assert.match(body, /data-agent-uninstall="pi"/);
      assert.match(body, /Uninstall from Pi/);
      assert.match(body, /data-agent-status="antigravity"/);
      assert.match(body, /\/admin\/api\/integrations\/.*\/uninstall/);
      assert.match(body, /setup-agent/);
      assert.match(body, /setup-key-hint\{max-width:none;font-size:13px\}/);
      assert.match(body, /setup-import-card/);
      assert.match(body, /Import from browser/);
      assert.match(body, /Reads your signed-in muse\.ai session/);
      assert.equal(body.includes("account-import-2"), false, "duplicate browser import is not offered after the first account");
      assert.match(body, /main\{max-width:1440px/);
      assert.match(body, /id="settings-subnav"/);
      assert.match(body, /data-settings-section="behavior"/);
      assert.match(body, /data-settings-panel="backup"/);
      assert.match(body, /data-settings-section="update"/);
      assert.match(body, /data-settings-panel="update"/);
      assert.match(body, /overflowThresholdChars/);
      assert.match(body, /overflowKeepRecentChars/);
      assert.match(body, /modelContextWindow/);
      assert.match(body, /id="settings-revert"/);
      assert.match(body, /id="settings-toggle"/);
      assert.match(body, /id="update-notice"/);
      assert.match(body, /id="update-card"/);
      assert.match(body, /id="update-install"/);
      assert.match(body, /id="update-recheck"/);
      assert.match(body, /switchSettingsSection\("update"/);
      assert.match(body, /const button=e\.currentTarget, info=updateInfo/);
      assert.match(body, /function confirmUpdateAction/);
      assert.match(body, /function fetchReleaseNotes/);
      assert.match(body, /\/admin\/api\/changelog\?version=/);
      assert.match(body, /\/admin\/api\/update/);
      assert.match(body, /id="view-connect"/);
      assert.match(body, /data-view="connect"/);
      assert.match(body, /id="connect-agents"/);
      assert.match(body, /id="connect-openai"/);
      assert.match(body, /id="connect-base-url"/);
      assert.match(body, /id="connect-model"/);
      assert.equal(body.includes("id=\"view-keys\""), false, "API key management lives inside Connect OpenAI API");
      assert.equal(body.includes("settings-jump"), false, "settings uses the sidebar submenu");
      assert.ok(body.indexOf("id=\"default-password-warning\"") > body.indexOf("id=\"password-card\""), "default-password warning lives in Admin access");
      assert.equal(body.includes("goto-settings"), false);
    }
    const connectPage = await fetch(`${url}/admin/connect`, { headers: { Accept: "text/html" } });
    assert.equal(connectPage.status, 200);
    assert.match(await connectPage.text(), /id="view-connect"/);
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

test("Admin changelog endpoint loads target release notes on demand", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-changelog-"));
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return {
      ok: true, status: 200,
      async text() { return "## 9.9.6 — 2026-12-25\n\n### Fixes\n\n- Preview fix"; },
    };
  };
  await withServer({ adminKey: "super-secret-admin", db: openDb(dir), fetchImpl }, async ({ url }) => {
    const headers = { Authorization: "Bearer super-secret-admin" };
    const ok = await fetch(`${url}/admin/changelog?version=9.9.6`, { headers });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.entry.version, "9.9.6");
    assert.equal(data.entry.notes[0], "Preview fix");
    assert.match(seen[0], /\/v9\.9\.6\/CHANGELOG\.md$/);
    const bad = await fetch(`${url}/admin/changelog?version=..%2F9.9.6`, { headers });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, "changelog_invalid_version");
    assert.equal(seen.length, 1, "invalid versions never reach the network");
  });
  await withServer({
    adminKey: "super-secret-admin", db: openDb(dir),
    fetchImpl: async () => ({ ok: false, status: 503 }),
  }, async ({ url }) => {
    const res = await fetch(`${url}/admin/changelog?version=9.9.5`, { headers: { Authorization: "Bearer super-secret-admin" } });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, "changelog_unavailable");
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

test("Phase 3 admin: real pages, API namespace, account/key management, usage analytics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-dashboard-"));
  const db = openDb(dir);
  upsertDbAccount({ id: "main", label: "Main", cookie: "hatch_sess=test" }, db);
  recordUsage({ method: "POST", path: "/v1/chat/completions", status: 200, ms: 100, model: "muse-spark-1.3", account: "main", apiKeyName: "laptop", promptTokens: 10, completionTokens: 5, cached: true }, db);
  const keyStore = new KeyStore({ db });
  await withServer({ adminKey: "secret-admin", keyStore, db }, async ({ url }) => {
    const page = await fetch(`${url}/admin/accounts`, { headers: { Accept: "text/html" } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Accounts/);
    const headers = { Authorization: "Bearer secret-admin", "Content-Type": "application/json" };
    const accounts = await (await fetch(`${url}/admin/api/accounts`, { headers })).json();
    assert.equal(accounts.data[0].id, "main");
    const patched = await fetch(`${url}/admin/api/accounts/main`, { method: "PATCH", headers, body: JSON.stringify({ label: "Renamed", enabled: false }) });
    assert.equal(patched.status, 200);
    assert.equal((await patched.json()).label, "Renamed");
    const createdRes = await fetch(`${url}/admin/api/keys`, { method: "POST", headers, body: JSON.stringify({ name: "laptop", expiresInDays: 30 }) });
    assert.equal(createdRes.status, 201);
    const created = await createdRes.json();
    assert.ok(created.expiresAt);
    const duplicate = await fetch(`${url}/admin/api/keys`, { method: "POST", headers, body: JSON.stringify({ name: "laptop" }) });
    assert.equal(duplicate.status, 409);
    const disabled = await fetch(`${url}/admin/api/keys/${created.id}`, { method: "PATCH", headers, body: JSON.stringify({ enabled: false }) });
    assert.equal((await disabled.json()).enabled, false);
    assert.equal(keyStore.verify(created.key), undefined);
    const rotatedRes = await fetch(`${url}/admin/api/keys/${created.id}/rotate`, { method: "POST", headers });
    const rotated = await rotatedRes.json();
    assert.notEqual(rotated.key, created.key);
    assert.equal(keyStore.verify(rotated.key).name, "laptop");
    const usage = await (await fetch(`${url}/admin/api/usage?days=7`, { headers })).json();
    assert.equal(usage.days, 7);
    assert.equal(usage.daily.length, 7);
    assert.equal(usage.totals.p95Ms, 100);
    assert.equal(usage.totals.cacheRate, 1);
    const diagnostics = await (await fetch(`${url}/admin/api/diagnostics`, { headers })).json();
    assert.equal(diagnostics.counts.accounts, 1);
    assert.match(diagnostics.database.file, /muse-app\.db$/);
  });
});
