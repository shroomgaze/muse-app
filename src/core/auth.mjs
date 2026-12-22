import { MUSE_API, MUSE_WEB, NOISE_HOST } from "./constants.mjs";
import { MuseAuthError } from "./errors.mjs";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";
export const NOISE_HOST_ADDR = NOISE_HOST;
const TOKEN_TTL_MS = 15 * 60_000;

export class MuseHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function browserHeaders(cookie) {
  return {
    "User-Agent": USER_AGENT,
    Referer: "https://muse.ai/",
    Origin: "https://muse.ai",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    Accept: "application/json",
    "Content-Type": "application/json",
    Cookie: cookie,
  };
}

export async function fetchAccessToken(cookie, { signal } = {}) {
  let res;
  try {
    res = await fetch(`${MUSE_WEB}/api/auth/check`, {
      method: "POST",
      headers: browserHeaders(cookie),
      body: "",
      signal,
    });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw new Error(`Could not reach muse.ai: ${e?.message ?? e}`);
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) {
    throw new MuseAuthError(`Muse refused the login (HTTP ${res.status}). Sign in at muse.ai again and use a fresh hatch_sess cookie.`);
  }
  if (!res.ok) throw new MuseHttpError(res.status, `Muse auth check failed: HTTP ${res.status} ${text.slice(0, 160)}`);
  let data;
  try { data = JSON.parse(text); } catch { /* handled below */ }
  if (typeof data?.access_token !== "string" || !data.access_token) {
    throw new MuseAuthError("Muse auth check returned no access token.");
  }
  return data.access_token;
}

export async function fetchVms(access, { signal } = {}) {
  let res;
  try {
    res = await fetch(`${MUSE_API}/fetch_vms`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${access}`,
        "X-API-Version": "1.0.0",
        "User-Agent": USER_AGENT,
        Accept: "application/json",
      },
      signal,
    });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw new Error(`Could not reach api.muse.ai: ${e?.message ?? e}`);
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw new MuseAuthError("Muse rejected the access token.");
  if (!res.ok) throw new MuseHttpError(res.status, `Muse VM lookup failed: HTTP ${res.status} ${text.slice(0, 160)}`);
  let data;
  try { data = JSON.parse(text); } catch { throw new Error("Muse VM lookup returned invalid JSON."); }
  if (data?.error_title || data?.backend_error_code) {
    throw new Error(`Muse VM lookup: ${data.error_title ?? ""} ${data.backend_error_code ?? ""}`.trim());
  }
  const list = Array.isArray(data?.vm_list) ? data.vm_list : [];
  return list
    .filter((v) => v && (v.vm_ws_url || v.vm_url) && v.vm_auth_token)
    .map((v) => ({
      vmId: v.vm_id ?? "",
      vmName: v.vm_name ?? "",
      vmUrl: v.vm_ws_url || v.vm_url,
      vmToken: v.vm_auth_token,
      isDefault: Boolean(v.default),
      state: String(v.vm_state ?? ""),
    }));
}

export async function wakeVm(cookie, access, vmId, retryCount = 0, { signal } = {}) {
  let res;
  try {
    res = await fetch(`${MUSE_WEB}/api/hatch/vm/wake`, {
      method: "POST",
      headers: { ...browserHeaders(cookie), Authorization: `Bearer ${access}` },
      body: JSON.stringify({ vm_id: vmId, retry_count: retryCount }),
      signal,
    });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw new Error(`Muse wake failed: ${e?.message ?? e}`);
  }
  if (!res.ok) throw new MuseHttpError(res.status, `Muse wake failed: HTTP ${res.status}`);
}

const tokenCache = new Map(); // cookie -> { access, at, pending }

export async function accessTokenFor(cookie, { signal, force = false } = {}) {
  const hit = tokenCache.get(cookie);
  if (!force && hit?.access && Date.now() - hit.at < TOKEN_TTL_MS) return hit.access;
  if (!force && hit?.pending) return hit.pending;
  const pending = fetchAccessToken(cookie, { signal })
    .then((access) => { tokenCache.set(cookie, { access, at: Date.now(), pending: null }); return access; })
    .catch((e) => { if (tokenCache.get(cookie)?.pending === pending) tokenCache.delete(cookie); throw e; });
  tokenCache.set(cookie, { access: hit?.access ?? "", at: hit?.at ?? 0, pending });
  return pending;
}

export function clearTokenCache() {
  tokenCache.clear();
}
