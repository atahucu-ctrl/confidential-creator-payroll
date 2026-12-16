// v2 end-to-end on BSC testnet (chain 97): ERC-7984 settlement leg.
// mint USDCMock -> approve -> wrap into cUSDCMock (official Zama wrapper)
// -> deploy ConfidentialCreatorPayrollV2 -> setOperator -> paySettled
// -> payBatchSettled (encrypted run total) -> disclose run total + one
// payment to auditor -> ACL decryption proofs (creator yes, auditor
// total-only, auditor denied on undisclosed payment) -> creator unwrap.
// Testnet only, refuses other chains. Keys in ../../.keys (0600).
import { createPublicClient, createWalletClient, http, keccak256, toHex, formatEther, getAddress, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync, writeFileSync } from "node:fs";
import { createInstance } from "@zama-fhe/relayer-sdk/node";
import { bscTestnet } from "@zama-fhe/sdk/chains";
import { buildProofBundle, parseUsdToMicro } from "../lib.mjs";

const RPC = process.env.BSC_TESTNET_RPC || "https://bsc-testnet.bnbchain.org";
const chain = { id: 97, name: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
if ((await pub.getChainId()) !== 97) throw new Error("refusing: not BSC testnet");

// Official Zama BSC-testnet confidential-token addresses (Zama Season 6 post).
const USDCMock = getAddress("0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC");
const cUSDCMock = getAddress("0xbD875FBC6048461f703691793049Da082CeF9e78");

const erc20Abi = parseAbi([
  "function mint(address,uint256)", "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function allowance(address,address) view returns (uint256)",
]);
const cTokenAbi = parseAbi([
  "function wrap(address,uint256) returns (bytes32)",
  "function unwrap(address,address,bytes32,bytes) returns (bytes32)",
  "function finalizeUnwrap(bytes32,uint64,bytes)",
  "function setOperator(address,uint48)",
  "function isOperator(address,address) view returns (bool)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
  "function underlying() view returns (address)", "function rate() view returns (uint256)",
  "event UnwrapRequested(address indexed receiver, bytes32 unwrapRequestId, bytes32 amount)",
]);

const key = (name) => readFileSync(new URL(`../../.keys/${name}.key`, import.meta.url), "utf8").trim();
const brand = privateKeyToAccount(key("brand"));
const creator = privateKeyToAccount(key("creator"));
const auditor = privateKeyToAccount(key("auditor"));
const wallet = (account) => createWalletClient({ account, chain, transport: http(RPC) });
const brandWallet = wallet(brand), creatorWallet = wallet(creator);

console.log("brand", brand.address, formatEther(await pub.getBalance({ address: brand.address })), "tBNB");
console.log("creator", creator.address, formatEther(await pub.getBalance({ address: creator.address })), "tBNB");
// Decimal safety: verify token decimals on-chain before any amount math.
const [uDec, rate, underlying] = await Promise.all([
  pub.readContract({ address: USDCMock, abi: erc20Abi, functionName: "decimals" }),
  pub.readContract({ address: cUSDCMock, abi: cTokenAbi, functionName: "rate" }),
  pub.readContract({ address: cUSDCMock, abi: cTokenAbi, functionName: "underlying" }),
]);
console.log("USDCMock decimals", uDec, "cUSDCMock rate", String(rate), "underlying match", getAddress(underlying) === USDCMock);
if (uDec !== 6 || rate !== 1n) throw new Error("unexpected token decimals/rate — aborting");

const txs = {};
async function send(label, walletClient, req) {
  const hash = await walletClient.writeContract(req);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(label + " reverted " + hash);
  console.log(label, hash, "gasUsed", String(receipt.gasUsed));
  txs[label] = hash;
  return receipt;
}

// 1. Fund brand with mock stablecoin and wrap into confidential token.
const fundUsd = parseUsdToMicro("10000"); // 10,000 USDCMock, 6dp
const balBefore = await pub.readContract({ address: USDCMock, abi: erc20Abi, functionName: "balanceOf", args: [brand.address] });
if (balBefore < fundUsd) await send("mint", brandWallet, { address: USDCMock, abi: erc20Abi, functionName: "mint", args: [brand.address, fundUsd - balBefore] });
const allowBefore = await pub.readContract({ address: USDCMock, abi: erc20Abi, functionName: "allowance", args: [brand.address, cUSDCMock] });
if (allowBefore < fundUsd) await send("approve", brandWallet, { address: USDCMock, abi: erc20Abi, functionName: "approve", args: [cUSDCMock, fundUsd] });
await send("wrap", brandWallet, { address: cUSDCMock, abi: cTokenAbi, functionName: "wrap", args: [brand.address, fundUsd] });

// 2. Deploy payroll v2 bound to the official cUSDCMock wrapper.
const artifact = JSON.parse(readFileSync(new URL("../build/ConfidentialCreatorPayrollV2.json", import.meta.url), "utf8"));
const deployHash = await brandWallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: [cUSDCMock] });
const deployReceipt = await pub.waitForTransactionReceipt({ hash: deployHash });
const contract = getAddress(deployReceipt.contractAddress);
txs.deploy = deployHash;
console.log("payrollV2", contract, "deploy tx", deployHash);

// 3. Brand authorizes payroll contract as ERC-7984 operator (7 days).
const until = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
await send("setOperator", brandWallet, { address: cUSDCMock, abi: cTokenAbi, functionName: "setOperator", args: [contract, until] });

// 4. FHE client encryption bound to payroll contract + brand.
const fhe = await createInstance({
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
async function encryptFor(contractAddr, user, amountsMicro) {
  const input = fhe.createEncryptedInput(getAddress(contractAddr), user);
  amountsMicro.forEach((a) => input.add64(a));
  const enc = await input.encrypt();
  return { handles: enc.handles.map((h) => toHex(h)), proof: toHex(enc.inputProof) };
}

// 5. Settled single payment: $1,250 clip campaign, tokens actually move.
{
  const { handles, proof } = await encryptFor(contract, brand.address, [parseUsdToMicro("1250")]);
  await send("paySettled", brandWallet, {
    address: contract, abi: artifact.abi, functionName: "paySettled",
    args: [creator.address, handles[0], proof, keccak256(toHex("Clip campaign #1 (settled)"))],
  });
}

// 6. Settled batch run: 3 creators, encrypted run total ($2,750).
{
  const amounts = ["800", "1500", "450"].map(parseUsdToMicro);
  const { handles, proof } = await encryptFor(contract, brand.address, amounts);
  await send("payBatchSettled", brandWallet, {
    address: contract, abi: artifact.abi, functionName: "payBatchSettled",
    args: [[creator.address, auditor.address, brand.address], handles, proof, keccak256(toHex("December payroll (settled)"))],
  });
}

// 7. Selective disclosure: auditor gets run total + payment #0 only.
await send("discloseRunTotal", brandWallet, { address: contract, abi: artifact.abi, functionName: "discloseRunTotal", args: [1n, auditor.address] });
await send("disclosePayment", creatorWallet, { address: contract, abi: artifact.abi, functionName: "disclosePayment", args: [0n, auditor.address] });

// 8. ACL decryption proofs via relayer userDecrypt (EIP-712 signed).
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
  const v = res[handle] ?? Object.values(res)[0];
  return BigInt(v);
}

const payments = [];
for (let i = 0; i < 4; i++) {
  const p = await pub.readContract({ address: contract, abi: artifact.abi, functionName: "getPayment", args: [BigInt(i)] });
  payments.push({ paymentId: i, brand: p[0], creator: p[1], amountHandle: p[2], commitment: p[3], settled: p[6], runId: String(p[7]) });
  console.log("payment", i, "creator", p[1], "settled", p[6], "run", String(p[7]), "commitment", p[3]);
}
const run = await pub.readContract({ address: contract, abi: artifact.abi, functionName: "getRun", args: [1n] });
console.log("run1 count", String(run[3]), "settled", run[5]);

const proofs = {};
proofs.creatorPayment0MicroUsd = String(await userDecrypt(creator, payments[0].amountHandle, contract));
console.log("PROOF creator decrypts payment#0 =", proofs.creatorPayment0MicroUsd, "microUSD (expect 1250000000)");
proofs.auditorRunTotalMicroUsd = String(await userDecrypt(auditor, run[1], contract));
console.log("PROOF auditor decrypts run total only =", proofs.auditorRunTotalMicroUsd, "microUSD (expect 2750000000)");
proofs.auditorPayment0MicroUsd = String(await userDecrypt(auditor, payments[0].amountHandle, contract));
console.log("PROOF auditor decrypts disclosed payment#0 =", proofs.auditorPayment0MicroUsd);
try {
  const v = await userDecrypt(auditor, payments[1].amountHandle, contract);
  proofs.auditorUndisclosedPayment1 = "UNEXPECTEDLY DECRYPTED " + String(v);
} catch (e) {
  proofs.auditorUndisclosedPayment1 = "denied: " + (e.message || String(e)).slice(0, 160);
}
console.log("PROOF auditor on undisclosed payment#1:", proofs.auditorUndisclosedPayment1);

const creatorBalHandle = await pub.readContract({ address: cUSDCMock, abi: cTokenAbi, functionName: "confidentialBalanceOf", args: [creator.address] });
proofs.creatorCUsdcBalanceMicroUsd = String(await userDecrypt(creator, creatorBalHandle, cUSDCMock));
console.log("PROOF creator cUSDCMock balance =", proofs.creatorCUsdcBalanceMicroUsd, "microUSD (expect 2050000000 = 1250+800)");

// 9. Creator unwraps $500 cUSDCMock back to USDCMock (exit leg).
let unwrap = { attempted: true };
try {
  const { handles, proof } = await encryptFor(cUSDCMock, creator.address, [parseUsdToMicro("500")]);
  const receipt = await send("unwrap", creatorWallet, {
    address: cUSDCMock, abi: cTokenAbi, functionName: "unwrap",
    args: [creator.address, creator.address, handles[0], proof],
  });
  unwrap.tx = txs.unwrap;
  // UnwrapRequested(receiver, unwrapRequestId, amountHandle)
  const topic = keccak256(toHex("UnwrapRequested(address,bytes32,bytes32)"));
  const log = receipt.logs.find((l) => l.topics[0] === topic);
  if (log) {
    const requestId = log.topics[2];
    const amountHandle = "0x" + log.data.slice(2, 66);
    unwrap.requestId = requestId;
    const pubRes = await fhe.publicDecrypt([amountHandle]);
    const clear = pubRes.clearValues[amountHandle] ?? Object.values(pubRes.clearValues)[0];
    unwrap.clearMicroUsd = String(clear);
    const finReceipt = await send("finalizeUnwrap", creatorWallet, {
      address: cUSDCMock, abi: cTokenAbi, functionName: "finalizeUnwrap",
      args: [requestId, BigInt(clear), pubRes.decryptionProof],
    });
    unwrap.finalizeTx = txs.finalizeUnwrap;
    unwrap.creatorUsdcMockBalance = String(await pub.readContract({ address: USDCMock, abi: erc20Abi, functionName: "balanceOf", args: [creator.address] }));
    console.log("PROOF unwrap finalized, creator USDCMock balance =", unwrap.creatorUsdcMockBalance);
  } else unwrap.note = "UnwrapRequested log not found";
} catch (e) {
  unwrap.error = (e.shortMessage || e.message || String(e)).slice(0, 300);
  console.log("unwrap leg failed (recorded honestly):", unwrap.error);
}

const bundle = buildProofBundle({
  paymentId: 0, brand: brand.address, creator: creator.address,
  amountMicroUsd: parseUsdToMicro("1250"), memo: "Clip campaign #1 (settled)",
  chainId: 97, contract, commitment: payments[0].commitment, txHash: txs.paySettled,
});
const config = {
  version: "2.0.0", chainId: 97, contract, settlementToken: cUSDCMock, underlyingToken: USDCMock,
  brand: brand.address, creator: creator.address, auditor: auditor.address,
  txs, payments, run: { runId: 1, totalHandle: run[1], count: String(run[3]), settled: run[5] },
  decryptionProofs: proofs, unwrap, proofBundle: bundle,
};
writeFileSync(new URL("../config-v2.json", import.meta.url), JSON.stringify(config, null, 1));
writeFileSync(new URL("../proof-bundle-v2.json", import.meta.url), JSON.stringify(bundle, null, 1));
console.log("config-v2.json written. Explorer: https://testnet.bscscan.com/address/" + contract);
console.log("brand tBNB left", formatEther(await pub.getBalance({ address: brand.address })));
