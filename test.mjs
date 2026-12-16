import assert from "node:assert";
import { buildProofBundle, verifyProofBundle, formatMicroUsd, parseUsdToMicro, privacyScore, canonicalize, buildRateCard, verifyRateCard, rateCardEmbedSnippet } from "./lib.mjs";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log("ok", name); };

t("micro-usd format/parse roundtrip (BigInt, no floats)", () => {
  assert.equal(formatMicroUsd(1250000000n), "1250");
  assert.equal(formatMicroUsd(1234567n), "1.234567");
  assert.equal(formatMicroUsd(1n), "0.000001");
  assert.equal(parseUsdToMicro("1250.50"), 1250500000n);
  assert.equal(parseUsdToMicro("0.000001"), 1n);
  assert.throws(() => parseUsdToMicro("1.1234567"));
  assert.throws(() => parseUsdToMicro("-5"));
});

t("canonicalize is key-order independent", () => {
  assert.equal(canonicalize({ b: 1, a: { d: 2, c: 3 } }), canonicalize({ a: { c: 3, d: 2 }, b: 1 }));
});

const bundle = buildProofBundle({
  paymentId: 0,
  brand: "0xbE2FE6Da3B2E1EA23bDA88f69F1a3cCe2e438E79",
  creator: "0x578b357984EFB9F35aDa88B861db59615a4D8925",
  amountMicroUsd: 1250000000n,
  memo: "Clip campaign #1",
  chainId: 97,
  contract: "0x0000000000000000000000000000000000000001",
  commitment: "0x" + "ab".repeat(32),
  txHash: "0x" + "cd".repeat(32),
});

t("proof bundle verifies intact", () => {
  assert.equal(verifyProofBundle(bundle).ok, true);
  assert.equal(bundle.amountUsd, "1250");
});

t("tampered amount fails verification", () => {
  const bad = { ...bundle, amountMicroUsd: "9999000000" };
  assert.equal(verifyProofBundle(bad).ok, false);
});

t("tampered creator fails verification", () => {
  const bad = { ...bundle, creator: "0x0000000000000000000000000000000000000002" };
  assert.equal(verifyProofBundle(bad).ok, false);
});

t("privacy score explainable + bounded", () => {
  const full = privacyScore({ amountsEncrypted: true, batchUsed: true, selectiveDisclosure: true, publicTotals: false, memoHashed: true });
  assert.equal(full.score, 100);
  const pub = privacyScore({ amountsEncrypted: true, batchUsed: false, selectiveDisclosure: true, publicTotals: true, memoHashed: true });
  assert.equal(pub.score, 75);
  assert.ok(pub.notes.length >= 4);
});


t("rate card builds from valid bundle and verifies", () => {
  const card = buildRateCard({ bundle, creatorName: "Vmousjr", settled: true, settlementToken: "0xbD875FBC6048461f703691793049Da082CeF9e78" });
  assert.equal(verifyRateCard(card).ok, true);
  assert.equal(card.amountUsd, "1250");
  assert.equal(card.settled, true);
});

t("tampered rate card fails; invalid bundle refused", () => {
  const card = buildRateCard({ bundle, creatorName: "Vmousjr", settled: true });
  assert.equal(verifyRateCard({ ...card, amountUsd: "9999" }).ok, false);
  assert.throws(() => buildRateCard({ bundle: { ...bundle, amountMicroUsd: "1" } }));
});

t("embed snippet is a single iframe pointing at /widget", () => {
  const html = rateCardEmbedSnippet("https://demo.example/", "0xabc");
  assert.ok(html.startsWith("<iframe"));
  assert.ok(html.includes("https://demo.example/widget?creator=0xabc"));
});

console.log(`\n${n}/${n} tests passed`);

