// Scale proof (24 Dec 2026): one payBatchSettled run with 10 creators
// (contract MAX_BATCH) on the EXISTING v2 payroll contract, ERC-7984
// settled in official cUSDCMock, then auditor run-total disclosure +
// relayer decrypt proofs (auditor total yes, undisclosed payment denied).
// Testnet only, refuses other chains. Keys in ../../.keys (0600), never
// printed. Refuses to re-run if config-batch.json already records a tx
// (no accidental double-pay; contract has no idempotency key).
import { createPublicClient, createWalletClient, http, keccak256, toHex, formatEther, getAddress, parseAbi } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createInstance } from "@zama-fhe/relayer-sdk/node";
import { bscTestnet } from "@zama-fhe/sdk/chains";
import { parseUsdToMicro, formatMicroUsd } from "../lib.mjs";

const outUrl = new URL("../config-batch.json", import.meta.url);
if (existsSync(outUrl)) {
  const prev = JSON.parse(readFileSync(outUrl, "utf8"));
  if (prev.txs?.payBatchSettled) throw new Error("batch already executed: " + prev.txs.payBatchSettled + " — refusing double-pay");
}

const RPC = process.env.BSC_TESTNET_RPC || "https://bsc-testnet.bnbchain.org";
const chain = { id: 97, name: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
if ((await pub.getChainId()) !== 97) throw new Error("refusing: not BSC testnet");

const USDCMock = getAddress("0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC");
const cUSDCMock = getAddress("0xbD875FBC6048461f703691793049Da082CeF9e78");
const configV2 = JSON.parse(readFileSync(new URL("../config-v2.json", import.meta.url), "utf8"));
const contract = getAddress(configV2.contract);
const artifact = JSON.parse(readFileSync(new URL("../build/ConfidentialCreatorPayrollV2.json", import.meta.url), "utf8"));

const erc20Abi = parseAbi([
  "function mint(address,uint256)", "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)",
  "function allowance(address,address) view returns (uint256)",
]);
const cTokenAbi = parseAbi([
  "function wrap(address,uint256) returns (bytes32)", "function setOperator(address,uint48)",
  "function isOperator(address,address) view returns (bool)",
  "function underlying() view returns (address)", "function rate() view returns (uint256)",
]);

const key = (name) => readFileSync(new URL(`../../.keys/${name}.key`, import.meta.url), "utf8").trim();
const brand = privateKeyToAccount(key("brand"));
const creator = privateKeyToAccount(key("creator"));
const auditor = privateKeyToAccount(key("auditor"));
const wallet = (account) => createWalletClient({ account, chain, transport: http(RPC) });
const brandWallet = wallet(brand);

console.log("brand", brand.address, formatEther(await pub.getBalance({ address: brand.address })), "tBNB");
console.log("contract", contract, "payments before", String(await pub.readContract({ address: contract, abi: artifact.abi, functionName: "paymentCount" })));

const [uDec, rate, underlying] = await Promise.all([
  pub.readContract({ address: USDCMock, abi: erc20Abi, functionName: "decimals" }),
  pub.readContract({ address: cUSDCMock, abi: cTokenAbi, functionName: "rate" }),
  pub.readContract({ address: cUSDCMock, abi: cTokenAbi, functionName: "underlying" }),
]);
console.log("USDCMock decimals", uDec, "cUSDCMock rate", String(rate), "underlying match", getAddress(underlying) === USDCMock);
if (uDec !== 6 || rate !== 1n || getAddress(underlying) !== USDCMock) throw new Error("unexpected token decimals/rate/underlying — aborting");

// 10 recipients: known creator/auditor/brand + 7 fresh creator wallets
// (keys backed up mode 600 same day, addresses only in output).
const amountsUsd = ["120", "95.50", "210", "75", "340", "60.25", "180", "99", "150", "420.75"];
const recipients = [creator.address, auditor.address, brand.address];
for (let i = 0; i < 7; i++) {
  const keyUrl = new URL(`../../.keys/batch20261224-${i}.key`, import.meta.url);
  let pk;
  if (existsSync(keyUrl)) pk = readFileSync(keyUrl, "utf8").trim();
  else { pk = generatePrivateKey(); writeFileSync(keyUrl, pk + "\n", { mode: 0o600 }); }
  recipients.push(privateKeyToAccount(pk).address);
}
const amountsMicro = amountsUsd.map(parseUsdToMicro);
const totalMicro = amountsMicro.reduce((a, b) => a + b, 0n);
console.log("batch recipients", recipients.length, "total USD", formatMicroUsd(totalMicro));

const txs = {};
async function send(label, walletClient, req) {
  const hash = await walletClient.writeContract(req);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(label + " reverted " + hash);
  console.log(label, hash, "gasUsed", String(receipt.gasUsed));
  txs[label] = hash;
  return receipt;
}

// Fund + wrap exactly the batch total (once; pending marker prevents a
// second wrap if the relayer times out after wrapping), operator 7 days.
const pendingUrl = new URL("../config-batch-pending.json", import.meta.url);
const pending = existsSync(pendingUrl) ? JSON.parse(readFileSync(pendingUrl, "utf8")) : {};
if (pending.wrappedMicroUsd && BigInt(pending.wrappedMicroUsd) >= totalMicro) {
  console.log("wrap already done in earlier attempt", pending.txs?.wrap || "", "— skipping re-wrap");
  Object.assign(txs, pending.txs || {});
} else {
  const balBefore = await pub.readContract({ address: USDCMock, abi: erc20Abi, functionName: "balanceOf", args: [brand.address] });
  if (balBefore < totalMicro) await send("mint", brandWallet, { address: USDCMock, abi: erc20Abi, functionName: "mint", args: [brand.address, totalMicro - balBefore] });
  const allowBefore = await pub.readContract({ address: USDCMock, abi: erc20Abi, functionName: "allowance", args: [brand.address, cUSDCMock] });
  if (allowBefore < totalMicro) await send("approve", brandWallet, { address: USDCMock, abi: erc20Abi, functionName: "approve", args: [cUSDCMock, totalMicro] });
  await send("wrap", brandWallet, { address: cUSDCMock, abi: cTokenAbi, functionName: "wrap", args: [brand.address, totalMicro] });
  writeFileSync(pendingUrl, JSON.stringify({ wrappedMicroUsd: String(totalMicro), txs, at: new Date().toISOString() }, null, 1));
}
const until = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
await send("setOperator", brandWallet, { address: cUSDCMock, abi: cTokenAbi, functionName: "setOperator", args: [contract, until] });

let fhe = null;
for (let attempt = 1; attempt <= 4 && !fhe; attempt++) {
  try {
    fhe = await createInstance({
      aclContractAddress: bscTestnet.aclContractAddress,
      kmsContractAddress: bscTestnet.kmsContractAddress,
      inputVerifierContractAddress: bscTestnet.inputVerifierContractAddress,
      verifyingContractAddressDecryption: bscTestnet.verifyingContractAddressDecryption,
      verifyingContractAddressInputVerification: bscTestnet.verifyingContractAddressInputVerification,
      gatewayChainId: bscTestnet.gatewayChainId,
      relayerUrl: bscTestnet.relayerUrl,
      network: RPC,
      chainId: 97,
    });
  } catch (e) {
    console.log("relayer createInstance attempt", attempt, "failed:", (e.shortMessage || e.message || String(e)).slice(0, 120));
    if (attempt === 4) throw e;
    await new Promise((r) => setTimeout(r, attempt * 15000));
  }
}
const input = fhe.createEncryptedInput(contract, brand.address);
amountsMicro.forEach((a) => input.add64(a));
const enc = await input.encrypt();
const handles = enc.handles.map((h) => toHex(h));
const proof = toHex(enc.inputProof);

const firstPaymentId = Number(await pub.readContract({ address: contract, abi: artifact.abi, functionName: "paymentCount" }));
const receipt = await send("payBatchSettled", brandWallet, {
  address: contract, abi: artifact.abi, functionName: "payBatchSettled",
  args: [recipients, handles, proof, keccak256(toHex("December creator batch x10 (settled)"))],
});
const runId = Number(await pub.readContract({ address: contract, abi: artifact.abi, functionName: "runCount" })) - 1;
const run = await pub.readContract({ address: contract, abi: artifact.abi, functionName: "getRun", args: [BigInt(runId)] });
console.log("runId", runId, "count", String(run[3]), "firstPaymentId", String(run[2]), "settled", run[5]);
if (Number(run[3]) !== 10 || !run[5]) throw new Error("run mismatch");

await send("discloseRunTotal", brandWallet, { address: contract, abi: artifact.abi, functionName: "discloseRunTotal", args: [BigInt(runId), auditor.address] });

async function userDecrypt(account, handle, contractAddr) {
  const kp = fhe.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const eip712 = fhe.createEIP712(kp.publicKey, [getAddress(contractAddr)], start, 1);
  const signature = await wallet(account).signTypedData({
    account, domain: eip712.domain, types: { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification },
    primaryType: "UserDecryptRequestVerification", message: eip712.message,
  });
  const res = await fhe.userDecrypt(
    [{ handle, contractAddress: getAddress(contractAddr) }],
    kp.privateKey, kp.publicKey, signature.replace(/^0x/, ""), [getAddress(contractAddr)], account.address, start, 1,
  );
  return BigInt(res[handle] ?? Object.values(res)[0]);
}

const payments = [];
for (let i = 0; i < 10; i++) {
  const p = await pub.readContract({ address: contract, abi: artifact.abi, functionName: "getPayment", args: [BigInt(firstPaymentId + i)] });
  payments.push({ paymentId: firstPaymentId + i, brand: p[0], creator: p[1], amountHandle: p[2], commitment: p[3], settled: p[6], runId: String(p[7]) });
}
const proofs = {};
proofs.auditorRunTotalMicroUsd = String(await userDecrypt(auditor, run[1], contract));
console.log("PROOF auditor decrypts batch run total =", proofs.auditorRunTotalMicroUsd, "microUSD (expect", String(totalMicro) + ")");
proofs.creatorFirstPaymentMicroUsd = String(await userDecrypt(creator, payments[0].amountHandle, contract));
console.log("PROOF creator decrypts own batch payment =", proofs.creatorFirstPaymentMicroUsd, "(expect", String(amountsMicro[0]) + ")");
try {
  const v = await userDecrypt(auditor, payments[2].amountHandle, contract);
  proofs.auditorUndisclosedPayment = "UNEXPECTEDLY DECRYPTED " + String(v);
} catch (e) {
  proofs.auditorUndisclosedPayment = "denied: " + (e.message || String(e)).slice(0, 160);
}
console.log("PROOF auditor on undisclosed batch payment:", proofs.auditorUndisclosedPayment);
if (BigInt(proofs.auditorRunTotalMicroUsd) !== totalMicro) throw new Error("run total decrypt mismatch");
if (BigInt(proofs.creatorFirstPaymentMicroUsd) !== amountsMicro[0]) throw new Error("creator decrypt mismatch");

const out = {
  kind: "confidential-creator-payroll/batch-scale-proof",
  executedAt: new Date().toISOString(), chainId: 97, contract,
  settlementToken: cUSDCMock, brand: brand.address, auditor: auditor.address,
  runId, firstPaymentId, recipientCount: 10,
  amountsUsd, totalUsd: formatMicroUsd(totalMicro), totalMicroUsd: String(totalMicro),
  recipients, payments, runTotalHandle: run[1],
  gasUsedPayBatchSettled: String(receipt.gasUsed),
  txs, decryptionProofs: proofs,
  note: "10 creators settled in ONE payBatchSettled tx (contract MAX_BATCH=10). Retry/idempotency is NOT claimed: contract has no idempotency key, re-running would double-pay, so this script refuses to re-run.",
};
writeFileSync(outUrl, JSON.stringify(out, null, 1));
console.log("config-batch.json written. Explorer: https://testnet.bscscan.com/tx/" + txs.payBatchSettled);
console.log("brand tBNB left", formatEther(await pub.getBalance({ address: brand.address })));
