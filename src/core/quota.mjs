import { QUOTA_URL } from "./constants.mjs";

export class MuseQuotaError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function resetIso(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (Number.isFinite(n) && n > 0) {
    const d = new Date(n >= 1e11 ? n : n * 1000);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const d = new Date(value.trim());
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function numberOrNull(v) {
  if (typeof v === "boolean" || v === null || v === undefined) return null;
  if (typeof v !== "number" && typeof v !== "string") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function decodeQuota(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new MuseQuotaError("Muse returned an unexpected quota response.");
  const sources = [data, data.subscription, data.data, data.result];
  const source = sources.find((s) => s && typeof s === "object" && !Array.isArray(s) && s.usage && typeof s.usage === "object") ?? data;
  const usage = source.usage && typeof source.usage === "object" ? source.usage : {};
  const used = numberOrNull(usage.percent_used ?? usage.percentUsed);
  if (used === null) throw new MuseQuotaError("Muse did not return a valid weekly usage percentage.");
  const tier = data.tier && typeof data.tier === "object" ? data.tier : {};
  const pick = (...keys) => {
    for (const key of keys) {
      if (source[key] !== undefined && source[key] !== null) return source[key];
      if (data[key] !== undefined && data[key] !== null) return data[key];
    }
    return undefined;
  };
  return {
    tierName: typeof tier.name === "string" ? tier.name.trim() : "",
    tierCode: typeof (tier.tier_code ?? tier.tierCode) === "string" ? (tier.tier_code ?? tier.tierCode).trim() : "",
    isPaid: typeof (tier.is_paid ?? tier.isPaid) === "boolean" ? (tier.is_paid ?? tier.isPaid) : null,
    subscriptionType: typeof (data.subscription_type ?? data.subscriptionType) === "string" ? (data.subscription_type ?? data.subscriptionType) : "",
    planLabel: typeof pick("usage_row_label", "usageRowLabel") === "string" ? pick("usage_row_label", "usageRowLabel").trim() : "",
    state: typeof (usage.state ?? source.state) === "string" ? (usage.state ?? source.state) : "",
    percentUsed: used,
    remainingPercent: Math.max(0, Math.min(100, 100 - used)),
    resetsAt: resetIso(usage.resets_at ?? usage.resetsAt),
    quotaStatus: typeof (usage.quota_status ?? usage.quotaStatus) === "string" ? (usage.quota_status ?? usage.quotaStatus) : "",
    statusSubtitle: typeof pick("status_subtitle", "statusSubtitle") === "string" ? pick("status_subtitle", "statusSubtitle").trim() : "",
    topupBalance: numberOrNull(pick("topup_balance", "topupBalance")),
    topupTotal: numberOrNull(pick("topup_total", "topupTotal")),
    topupValueLabel: typeof pick("topup_row_value_label", "topupRowValueLabel") === "string" ? pick("topup_row_value_label", "topupRowValueLabel").trim() : "",
  };
}

export function formatQuota(q) {
  const pct = (n) => `${n.toFixed(1)}%`;
  const plan = [q.tierName || q.planLabel, q.tierCode, q.isPaid === true ? "paid" : q.isPaid === false ? "free" : ""].filter(Boolean).join(", ");
  const lines = [
    plan ? `Plan: ${plan}` : "",
    `Used: ${pct(q.percentUsed)}`,
    `Remaining: ${pct(q.remainingPercent)}`,
    q.quotaStatus || q.state ? `Status: ${[q.quotaStatus, q.state].filter(Boolean).join(" / ")}` : "",
    q.resetsAt ? `Resets: ${q.resetsAt}${q.statusSubtitle ? ` (${q.statusSubtitle})` : ""}` : q.statusSubtitle ? `Reset info: ${q.statusSubtitle}` : "",
    q.topupBalance !== null
      ? `Additional tokens: ${q.topupBalance.toLocaleString("en-US")}${q.topupTotal !== null ? ` / ${q.topupTotal.toLocaleString("en-US")}` : ""}${q.topupValueLabel ? ` (${q.topupValueLabel})` : ""}`
      : "",
  ].filter(Boolean);
  return ["Muse Quota", "", ...lines].join("\n");
}

export async function fetchQuota(access, { signal } = {}) {
  if (!access || /[\r\n]/.test(access)) throw new MuseQuotaError("Muse access token is invalid.");
  let res;
  try {
    res = await fetch(QUOTA_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${access}`,
        "X-API-Version": "1.0.0",
        Accept: "application/json",
        Origin: "https://muse.ai",
        Referer: "https://muse.ai/",
      },
      signal,
    });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw new MuseQuotaError("Could not reach Muse's quota service; check your network.");
  }
  if (res.status === 429) throw new MuseQuotaError("Muse quota checks are rate-limited; try again in a bit.", 429);
  if (res.status === 401 || res.status === 403) throw new MuseQuotaError("Muse rejected the login for the quota check; run `muse-app login`.", res.status);
  if (res.status !== 200) throw new MuseQuotaError(`Muse quota service is unavailable (HTTP ${res.status}).`, res.status);
  let data;
  try { data = await res.json(); } catch { throw new MuseQuotaError("Muse returned an unreadable quota response."); }
  return decodeQuota(data);
}
