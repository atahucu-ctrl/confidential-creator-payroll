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

import { parsePayrollCsv, encodePayBatchSettled, decodeGetPayment, decodeGetRun } from "./public/fhe-payroll.js";
import { encodeFunctionData, parseAbi } from "viem";

t("payroll CSV parses header, amounts, BigInt total; rejects bad rows", () => {
  const csv = "address,amount,memo\n0x578b357984EFB9F35aDa88B861db59615a4D8925,120,clip A\n0x4F7D525A2d1BD63D6CEE5Bd5802c67EAc7cF2FaE,95.50,clip B";
  const parsed = parsePayrollCsv(csv);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.totalMicro, 215500000n);
  assert.equal(parsed.totalUsd, "215.5");
  assert.throws(() => parsePayrollCsv("0x123,10"));
  assert.throws(() => parsePayrollCsv("0x578b357984EFB9F35aDa88B861db59615a4D8925,0"));
  assert.throws(() => parsePayrollCsv(Array(11).fill("0x578b357984EFB9F35aDa88B861db59615a4D8925,1").join("\n")));
});

t("payBatchSettled calldata matches viem encoder exactly", () => {
  const creators = ["0x578b357984EFB9F35aDa88B861db59615a4D8925", "0x4F7D525A2d1BD63D6CEE5Bd5802c67EAc7cF2FaE"];
  const handles = ["0x" + "11".repeat(32), "0x" + "22".repeat(32)];
  const inputProof = "0x" + "ab".repeat(100);
  const memoHash = "0x" + "cd".repeat(32);
  const mine = encodePayBatchSettled({ creators, handles, inputProof, memoHash });
  const ref = encodeFunctionData({
    abi: parseAbi(["function payBatchSettled(address[],bytes32[],bytes,bytes32) returns (uint256)"]),
    functionName: "payBatchSettled", args: [creators, handles, inputProof, memoHash],
  });
  assert.equal(mine.toLowerCase(), ref.toLowerCase());
});

t("getPayment/getRun decoders read eth_call words", () => {
  const w = (h) => h.replace(/^0x/, "").padStart(64, "0");
  const raw = "0x" + w("bE2FE6Da3B2E1EA23bDA88f69F1a3cCe2e438E79") + w("578b357984EFB9F35aDa88B861db59615a4D8925")
    + "11".repeat(32) + "22".repeat(32) + w("5") + w("0") + w("1") + w("3");
  const p = decodeGetPayment(raw);
  assert.equal(p.creator.toLowerCase(), "0x578b357984efb9f35ada88b861db59615a4d8925");
  assert.equal(p.settled, true);
  assert.equal(p.runId, "3");
  const runRaw = "0x" + w("bE2FE6Da3B2E1EA23bDA88f69F1a3cCe2e438E79") + "33".repeat(32) + w("4") + w("a") + w("5") + w("1");
  const r = decodeGetRun(runRaw);
  assert.equal(r.count, "10");
  assert.equal(r.firstPaymentId, "4");
  assert.equal(r.settled, true);
});

console.log(`\n${n}/${n} tests passed`);

