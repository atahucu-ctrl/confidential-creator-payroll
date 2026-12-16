import { createHash } from "node:crypto";

/** Canonical JSON: sorted keys, no whitespace. Deterministic across runtimes. */
export function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(value[k])).join(",") + "}";
}

export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Selective-disclosure proof bundle: a creator proves "brand X paid me
 * amount Y for campaign Z" to one verifier without revealing other payments.
 * The bundle hash is anchored by the on-chain commitment; the amount itself
 * is only inside the bundle the creator chooses to share, and the verifier
 * cross-checks the decrypted FHE handle (ACL-granted) against it.
 */
export function buildProofBundle({ paymentId, brand, creator, amountMicroUsd, memo, chainId, contract, commitment, txHash }) {
  const bundle = {
    type: "confidential-creator-payroll/proof-bundle",
    version: 1,
    chainId,
    contract: contract.toLowerCase(),
    paymentId,
    brand: brand.toLowerCase(),
    creator: creator.toLowerCase(),
    amountMicroUsd: String(amountMicroUsd),
    amountUsd: formatMicroUsd(amountMicroUsd),
    memo,
    commitment: commitment.toLowerCase(),
    txHash: txHash ? txHash.toLowerCase() : null,
    disclosure:
      "Amount shared by the creator with one verifier. On-chain amount stays FHE-encrypted; " +
      "verifier confirms via ACL-granted decryption of this payment handle only.",
  };
  bundle.bundleHash = sha256Hex(canonicalize(bundle));
  return bundle;
}

export function verifyProofBundle(bundle) {
  if (!bundle || typeof bundle !== "object") return { ok: false, reason: "not an object" };
  const { bundleHash, ...rest } = bundle;
  if (!bundleHash) return { ok: false, reason: "missing bundleHash" };
  const expected = sha256Hex(canonicalize(rest));
  if (expected !== bundleHash) return { ok: false, reason: "hash mismatch — bundle was modified" };
  if (rest.type !== "confidential-creator-payroll/proof-bundle") return { ok: false, reason: "unknown bundle type" };
  if (!/^\d+$/.test(String(rest.amountMicroUsd))) return { ok: false, reason: "amount not an integer micro-USD value" };
  if (formatMicroUsd(rest.amountMicroUsd) !== rest.amountUsd) return { ok: false, reason: "amountUsd does not match amountMicroUsd" };
  return { ok: true, reason: "bundle intact; cross-check commitment + ACL decryption on-chain" };
}

/** BigInt-safe micro-USD (6dp) formatting. Never floats for money. */
export function formatMicroUsd(micro) {
  const v = BigInt(micro);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / 1000000n;
  const frac = (abs % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}

export function parseUsdToMicro(text) {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(text).trim());
  if (!m) throw new Error("invalid USD amount: " + text);
  return BigInt(m[1]) * 1000000n + BigInt((m[2] || "").padEnd(6, "0") || "0");
}

/** Privacy score for a payroll setup, 0-100, explainable. */
export function privacyScore({ amountsEncrypted, batchUsed, selectiveDisclosure, publicTotals, memoHashed }) {
  let score = 0;
  const notes = [];
  if (amountsEncrypted) { score += 40; notes.push("+40 amounts FHE-encrypted on-chain"); }
  if (batchUsed) { score += 15; notes.push("+15 batch payroll hides per-creator ranking"); }
  if (selectiveDisclosure) { score += 25; notes.push("+25 per-payment selective disclosure (ACL)"); }
  if (memoHashed) { score += 10; notes.push("+10 memo stored as hash only"); }
  if (!publicTotals) { score += 10; notes.push("+10 lifetime totals stay encrypted"); }
  else notes.push("+0 lifetime total public (creator opt-in rate-card proof)");
  return { score, notes };
}

/**
 * Embeddable rate-card proof (v2): what a creator pastes into a media kit.
 * It carries ONLY the disclosed payment — never the rest of the history —
 * plus everything a sponsor needs to verify it against the chain:
 * contract, paymentId, commitment, settlement tx. The widget re-checks
 * the commitment live via /api/rate-card before showing a green badge.
 */
export function buildRateCard({ bundle, creatorName, settled, settlementToken }) {
  const check = verifyProofBundle(bundle);
  if (!check.ok) throw new Error("cannot build rate card from invalid bundle: " + check.reason);
  const card = {
    type: "confidential-creator-payroll/rate-card",
    version: 2,
    creatorName: creatorName || "Creator",
    creator: bundle.creator,
    brand: bundle.brand,
    amountUsd: bundle.amountUsd,
    amountMicroUsd: bundle.amountMicroUsd,
    memo: bundle.memo,
    chainId: bundle.chainId,
    contract: bundle.contract,
    paymentId: bundle.paymentId,
    commitment: bundle.commitment,
    txHash: bundle.txHash,
    settled: Boolean(settled),
    settlementToken: settlementToken ? settlementToken.toLowerCase() : null,
    bundleHash: bundle.bundleHash,
    claim: `Paid $${bundle.amountUsd} for "${bundle.memo}" — amount FHE-encrypted on-chain, ` +
      `disclosed by the creator for this proof only. Other payments stay sealed.`,
  };
  card.cardHash = sha256Hex(canonicalize(card));
  return card;
}

export function verifyRateCard(card) {
  if (!card || typeof card !== "object") return { ok: false, reason: "not an object" };
  const { cardHash, ...rest } = card;
  if (!cardHash) return { ok: false, reason: "missing cardHash" };
  if (sha256Hex(canonicalize(rest)) !== cardHash) return { ok: false, reason: "hash mismatch — card was modified" };
  if (rest.type !== "confidential-creator-payroll/rate-card") return { ok: false, reason: "unknown card type" };
  if (formatMicroUsd(rest.amountMicroUsd) !== rest.amountUsd) return { ok: false, reason: "amountUsd does not match amountMicroUsd" };
  return { ok: true, reason: "card intact; verify commitment live on-chain before trusting" };
}

/** One-line iframe embed a creator drops into any media-kit page. */
export function rateCardEmbedSnippet(baseUrl, creator) {
  const src = `${String(baseUrl).replace(/\/$/, "")}/widget?creator=${encodeURIComponent(creator)}`;
  return `<iframe src="${src}" width="360" height="220" style="border:0;border-radius:14px" loading="lazy" title="Verified rate-card proof"></iframe>`;
}
