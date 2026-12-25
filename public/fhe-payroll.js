// Browser-safe pure helpers for encrypt/decrypt-in-browser payroll.
// No keys, no network here: CSV parsing (BigInt money math), ABI encoding
// for payBatchSettled, and getPayment decoding. Unit-tested in test.mjs
// against viem's encoder so the hand-rolled calldata cannot drift.

export const PAY_BATCH_SETTLED_SELECTOR = "0x7a2eeece"; // payBatchSettled(address[],bytes32[],bytes,bytes32)
export const GET_PAYMENT_SELECTOR = "0x3280a836"; // getPayment(uint256)
export const GET_RUN_SELECTOR = "0x236d50b2"; // getRun(uint256)
export const PAYMENT_COUNT_SELECTOR = "0x0937e68a"; // paymentCount()
export const MAX_BATCH = 10;

export function parseUsdToMicro(text) {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(text).trim());
  if (!m) throw new Error("invalid USD amount: " + text);
  return BigInt(m[1]) * 1000000n + BigInt((m[2] || "").padEnd(6, "0") || "0");
}

export function formatMicroUsd(micro) {
  const v = BigInt(micro);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / 1000000n;
  const frac = (abs % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}

/**
 * Parse a brand's payroll CSV: one `address,amountUsd[,memo]` per line.
 * Optional header row. Max MAX_BATCH rows (contract limit), amounts must
 * be > 0, addresses validated. Returns rows + BigInt total. Amounts stay
 * in the browser until FHE-encrypted; nothing here sends them anywhere.
 */
export function parsePayrollCsv(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    if (/^address\s*,/i.test(line)) continue; // header
    const parts = line.split(",").map((p) => p.trim());
    if (parts.length < 2) throw new Error("CSV line needs address,amount: " + line);
    const [address, amountUsd, ...memoParts] = parts;
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("invalid address: " + address);
    const amountMicro = parseUsdToMicro(amountUsd);
    if (amountMicro <= 0n) throw new Error("amount must be > 0: " + line);
    rows.push({ address, amountUsd, amountMicro, memo: memoParts.join(",") });
  }
  if (rows.length === 0) throw new Error("CSV is empty");
  if (rows.length > MAX_BATCH) throw new Error(`batch too large: ${rows.length} rows, contract MAX_BATCH is ${MAX_BATCH} — split the run`);
  const totalMicro = rows.reduce((a, r) => a + r.amountMicro, 0n);
  return { rows, totalMicro, totalUsd: formatMicroUsd(totalMicro) };
}

const word = (hex) => hex.replace(/^0x/, "").padStart(64, "0");
const uintWord = (n) => word(BigInt(n).toString(16));
const addrWord = (a) => word(a.toLowerCase());
const bytes32Word = (h) => {
  const clean = h.replace(/^0x/, "");
  if (clean.length !== 64) throw new Error("expected bytes32, got " + h);
  return clean;
};

/** ABI-encode payBatchSettled(address[],bytes32[],bytes,bytes32). */
export function encodePayBatchSettled({ creators, handles, inputProof, memoHash }) {
  if (creators.length !== handles.length) throw new Error("creators/handles length mismatch");
  if (creators.length === 0 || creators.length > MAX_BATCH) throw new Error("batch size out of range");
  const proofHex = inputProof.replace(/^0x/, "");
  const proofBytes = proofHex.length / 2;
  const proofPadded = proofHex.padEnd(Math.ceil(proofBytes / 32) * 64, "0");
  const addrTail = uintWord(creators.length) + creators.map(addrWord).join("");
  const handleTail = uintWord(handles.length) + handles.map(bytes32Word).join("");
  const proofTail = uintWord(proofBytes) + proofPadded;
  const headSize = 4 * 32;
  const offAddr = headSize;
  const offHandles = offAddr + addrTail.length / 2;
  const offProof = offHandles + handleTail.length / 2;
  return PAY_BATCH_SETTLED_SELECTOR
    + uintWord(offAddr) + uintWord(offHandles) + uintWord(offProof) + bytes32Word(memoHash)
    + addrTail + handleTail + proofTail;
}

/** Decode getPayment(uint256) eth_call result words. */
export function decodeGetPayment(rawHex) {
  const words = rawHex.replace(/^0x/, "").match(/.{64}/g) || [];
  if (words.length < 8) throw new Error("getPayment result too short");
  return {
    brand: "0x" + words[0].slice(24),
    creator: "0x" + words[1].slice(24),
    amountHandle: "0x" + words[2],
    commitment: "0x" + words[3],
    timestamp: Number(BigInt("0x" + words[4])),
    disclosedPublic: BigInt("0x" + words[5]) === 1n,
    settled: BigInt("0x" + words[6]) === 1n,
    runId: BigInt("0x" + words[7]).toString(),
  };
}

/** Decode getRun(uint256): brand,totalHandle,firstPaymentId,count,timestamp,settled */
export function decodeGetRun(rawHex) {
  const words = rawHex.replace(/^0x/, "").match(/.{64}/g) || [];
  if (words.length < 6) throw new Error("getRun result too short");
  return {
    brand: "0x" + words[0].slice(24),
    totalHandle: "0x" + words[1],
    firstPaymentId: BigInt("0x" + words[2]).toString(),
    count: BigInt("0x" + words[3]).toString(),
    timestamp: Number(BigInt("0x" + words[4])),
    settled: BigInt("0x" + words[5]) === 1n,
  };
}
