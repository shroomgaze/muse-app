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

/**
 * The top-up balance is in internal units; the human token count only
 * appears in the localized value label ("0% digunakan (sisa 3 M token)"
 * in Indonesian, where M = miliar = 1e9; "0% used (3B tokens left)" in
 * English). Parse it so displays match the official usage card.
 */
export function parseTopupPercentUsed(label) {
  if (typeof label !== "string") return null;
  const match = /(?:^|\()\s*(\d+(?:[.,]\d+)?)\s*%\s*(?:used|digunakan)/i.exec(label);
  if (!match) return null;
  return Math.max(0, Math.min(100, Number(match[1].replace(",", "."))));
}

export function parseTopupTokensLeft(label) {
  if (typeof label !== "string") return null;
  const m = /(\d+(?:[.,]\d+)?)\s*(rb|jt|[KMBT])\b/i.exec(label);
  if (!m) return null;
  const indonesian = /digunakan|sisa|token tambahan/i.test(label);
  const suffix = m[2].toLowerCase();
  const mult = indonesian
    ? { rb: 1e3, jt: 1e6, m: 1e9, t: 1e12 }[suffix]
    : { k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[suffix];
  if (!mult) return null;
  return Math.round(Number(m[1].replace(",", ".")) * mult);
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
    topupTokensLeft: parseTopupTokensLeft(pick("topup_row_value_label", "topupRowValueLabel")),
    topupPercentUsed: parseTopupPercentUsed(pick("topup_row_value_label", "topupRowValueLabel")),
  };
}

export function formatQuota(q) {
  const pct = (n) => `${n.toFixed(1)}%`;
  const compactTokens = (value) => {
    if (value >= 1e9) return `${(value / 1e9).toFixed(value % 1e9 === 0 ? 0 : 1)}B`;
    if (value >= 1e6) return `${(value / 1e6).toFixed(value % 1e6 === 0 ? 0 : 1)}M`;
    if (value >= 1e3) return `${(value / 1e3).toFixed(value % 1e3 === 0 ? 0 : 1)}K`;
    return value.toLocaleString("en-US");
  };
  const plan = q.isPaid === false ? "Free plan" : q.isPaid === true ? "Paid plan" : (q.tierName || q.planLabel);
  const lines = [
    plan ? `Plan: ${plan}` : "",
    `Used: ${pct(q.percentUsed)}`,
    `Remaining: ${pct(q.remainingPercent)}`,
    q.quotaStatus || q.state ? `Status: ${[q.quotaStatus, q.state].filter(Boolean).join(" / ")}` : "",
    q.resetsAt ? `Weekly limit resets: ${q.resetsAt.slice(0, 10)}` : "",
    q.topupBalance !== null
      ? `Additional tokens: ${q.topupPercentUsed ?? (q.topupTotal ? Math.round((1 - q.topupBalance / q.topupTotal) * 100) : 0)}% used${q.topupTokensLeft !== null && q.topupTokensLeft !== undefined ? ` (${compactTokens(q.topupTokensLeft)} tokens left)` : ""}, never expires`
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
