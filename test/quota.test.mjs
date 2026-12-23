import assert from "node:assert/strict";
import test from "node:test";
import { decodeQuota, formatQuota, parseTopupPercentUsed, parseTopupTokensLeft } from "../src/core/quota.mjs";

test("topup token label parses Indonesian and English magnitudes", () => {
  assert.equal(parseTopupTokensLeft("0% digunakan (sisa 3 M token)"), 3_000_000_000);
  assert.equal(parseTopupTokensLeft("0% used (3B tokens left)"), 3_000_000_000);
  assert.equal(parseTopupTokensLeft("10% used (250M tokens left)"), 250_000_000);
  assert.equal(parseTopupTokensLeft(""), null);
  assert.equal(parseTopupPercentUsed("2% used (2.9B tokens left)"), 2);
  assert.equal(parseTopupPercentUsed("100% digunakan (sisa 0 token)"), 100);
  assert.equal(parseTopupPercentUsed("Never expires"), null);
});

test("quota decode + format are English with additional tokens", () => {
  const q = decodeQuota({
    tier: { name: "Muse Gratis", tier_code: "HATCH_FREE", is_paid: false },
    usage: { percent_used: 83, resets_at: 1798348193, state: "METERED" },
    topup_balance: 120000000, topup_total: 120000000,
    topup_row_value_label: "2% used (2.9B tokens left)",
  });
  assert.equal(q.topupTokensLeft, 2_900_000_000);
  assert.equal(q.topupPercentUsed, 2);
  const text = formatQuota(q);
  assert.match(text, /Plan: Free plan/);
  assert.match(text, /Additional tokens: 2% used \(2,900,000,000 tokens left\), never expires/);
  assert.doesNotMatch(text, /digunakan|Gratis/);
});
