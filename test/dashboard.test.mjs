import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGateway } from "../src/gateway.mjs";
import { KeyStore } from "../src/keystore.mjs";
import { RequestLog } from "../src/request-log.mjs";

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
  await withServer({ adminKey: "super-secret-admin", keyStore, requestLog }, async ({ url }) => {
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
      assert.match(body, /<title>muse-app dashboard<\/title>/);
      assert.match(body, /MUSE_APP_ADMIN_KEY/);
      assert.match(body, /Recent requests/);
      assert.match(body, /API keys/);
      assert.equal(body.includes("super-secret-admin"), false);
      assert.equal(/https?:\/\//.test(body), false, "dashboard has no external resources");
    }
    assert.equal(requestLog.size, 0, "dashboard/admin requests are not added to the request log");

    const unauth = await fetch(`${url}/admin/status`);
    assert.equal(unauth.status, 401);
    assert.equal((await unauth.json()).error.code, "invalid_admin_key");
    const auth = await fetch(`${url}/admin/status`, { headers: { Authorization: "Bearer super-secret-admin" } });
    assert.equal(auth.status, 200);
    const status = await auth.json();
    assert.equal(status.service, undefined);
    assert.equal(status.ok, true);
    assert.equal(typeof status.version, "string");
    assert.equal(requestLog.size, 0);
  });
});

test("Dashboard shell loads when admin API is disabled and admin API reports admin_disabled", async () => {
  await withServer({ adminKey: "" }, async ({ url }) => {
    const page = await fetch(`${url}/admin`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Admin access/);
    const api = await fetch(`${url}/admin/status`);
    assert.equal(api.status, 403);
    const body = await api.json();
    assert.equal(body.error.code, "admin_disabled");
    const post = await fetch(`${url}/admin`, { method: "POST" });
    assert.equal(post.status, 403);
  });
});
