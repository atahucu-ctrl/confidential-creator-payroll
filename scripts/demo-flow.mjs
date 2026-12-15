// End-to-end demo on BSC testnet (chain 97). Testnet only — refuses mainnet.
// Prereq: brand wallet funded with tBNB (faucet). Keys in ../../.keys (0600).
import { createPublicClient, createWalletClient, http, keccak256, toHex, formatEther, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync, writeFileSync } from "node:fs";
import { createInstance } from "@zama-fhe/relayer-sdk/node";
import { bscTestnet } from "@zama-fhe/sdk/chains";
import { buildProofBundle, parseUsdToMicro } from "../lib.mjs";

const RPC = process.env.BSC_TESTNET_RPC || "https://bsc-testnet.bnbchain.org";
const chain = { id: 97, name: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
if ((await pub.getChainId()) !== 97) throw new Error("refusing: not BSC testnet");

const key = (name) => readFileSync(new URL(`../../.keys/${name}.key`, import.meta.url), "utf8").trim();
const brand = privateKeyToAccount(key("brand"));
const creator = privateKeyToAccount(key("creator"));
const auditor = privateKeyToAccount(key("auditor"));
const brandWallet = createWalletClient({ account: brand, chain, transport: http(RPC) });
const creatorWallet = createWalletClient({ account: creator, chain, transport: http(RPC) });

const bal = await pub.getBalance({ address: brand.address });
console.log("brand", brand.address, formatEther(bal), "tBNB");
if (bal === 0n) { console.error("BLOCKED: brand wallet has 0 tBNB — claim faucet first: https://testnet.bnbchain.org/faucet-smart"); process.exit(2); }

const artifact = JSON.parse(readFileSync(new URL("../build/ConfidentialCreatorPayroll.json", import.meta.url), "utf8"));

// 1. Deploy (or reuse an existing deployment via CONTRACT_ADDRESS + DEPLOY_TX env,
// so a mid-flow failure never forces a wasteful redeploy).
// NOTE: relayer-sdk createEncryptedInput rejects lowercase addresses — always checksum.
let deployHash = process.env.DEPLOY_TX || null;
let contract = process.env.CONTRACT_ADDRESS ? getAddress(process.env.CONTRACT_ADDRESS) : null;
if (!contract) {
  deployHash = await brandWallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode });
  const deployReceipt = await pub.waitForTransactionReceipt({ hash: deployHash });
  contract = getAddress(deployReceipt.contractAddress);
}
console.log("contract", contract, "deploy tx", deployHash);

// fund creator for withdraw/disclose gas (only if needed)
const creatorBal = await pub.getBalance({ address: creator.address });
if (creatorBal < 1000000000000000n) { // < 0.001 tBNB
  const fundHash = await brandWallet.sendTransaction({ to: creator.address, value: 2000000000000000n }); // 0.002 tBNB
  await pub.waitForTransactionReceipt({ hash: fundHash });
  console.log("funded creator 0.002 tBNB, tx", fundHash);
}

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

async function encrypt64(amountMicro, user) {
  const input = fhe.createEncryptedInput(contract, user);
  input.add64(amountMicro);
  const enc = await input.encrypt();
  return { handle: toHex(enc.handles[0]), proof: toHex(enc.inputProof) };
}

const payments = [];

// 2. Single encrypted payment: $1,250 clip campaign
{
  const amount = parseUsdToMicro("1250");
  const { handle, proof } = await encrypt64(amount, brand.address);
  const memoHash = keccak256(toHex("Clip campaign #1"));
  const hash = await brandWallet.writeContract({ address: contract, abi: artifact.abi, functionName: "pay", args: [creator.address, handle, proof, memoHash] });
  await pub.waitForTransactionReceipt({ hash });
  const p = await pub.readContract({ address: contract, abi: artifact.abi, functionName: "getPayment", args: [0n] });
  console.log("pay #0 tx", hash, "commitment", p[3]);
  payments.push({ paymentId: 0, brand: brand.address, creator: creator.address, commitment: p[3], txHash: hash, memo: "Clip campaign #1", amountUsd: "1250" });
}

// 3. Batch payroll: 3 creators, amounts hidden from each other
{
  const amounts = [parseUsdToMicro("800"), parseUsdToMicro("1500"), parseUsdToMicro("450")];
  const input = fhe.createEncryptedInput(contract, brand.address);
  amounts.forEach((a) => input.add64(a));
  const enc = await input.encrypt();
  const hash = await brandWallet.writeContract({
    address: contract, abi: artifact.abi, functionName: "payBatch",
    args: [[creator.address, auditor.address, brand.address], enc.handles.map((h) => toHex(h)), toHex(enc.inputProof), keccak256(toHex("December payroll"))],
  });
  await pub.waitForTransactionReceipt({ hash });
  console.log("payBatch tx", hash);
  for (let i = 1; i <= 3; i++) {
    const p = await pub.readContract({ address: contract, abi: artifact.abi, functionName: "getPayment", args: [BigInt(i)] });
    payments.push({ paymentId: i, brand: brand.address, creator: p[1], commitment: p[3], txHash: hash, memo: "December payroll (batch)" });
  }
}

// 4. Selective disclosure: creator lets auditor decrypt payment #0 only
let discloseTx;
{
  const hash = await creatorWallet.writeContract({ address: contract, abi: artifact.abi, functionName: "disclosePayment", args: [0n, auditor.address] });
  await pub.waitForTransactionReceipt({ hash });
  discloseTx = hash;
  console.log("disclosePayment #0 -> auditor tx", hash);
}

// 5. Creator withdraws $500 (branchless debit)
let withdrawTx;
{
  const { handle, proof } = await encrypt64(parseUsdToMicro("500"), creator.address);
  const hash = await creatorWallet.writeContract({ address: contract, abi: artifact.abi, functionName: "withdraw", args: [handle, proof] });
  await pub.waitForTransactionReceipt({ hash });
  withdrawTx = hash;
  console.log("withdraw tx", hash);
}

// 6. Proof bundle for payment #0
const bundle = buildProofBundle({
  paymentId: 0, brand: brand.address, creator: creator.address,
  amountMicroUsd: parseUsdToMicro("1250"), memo: "Clip campaign #1",
  chainId: 97, contract, commitment: payments[0].commitment, txHash: payments[0].txHash,
});
writeFileSync(new URL("../proof-bundle-demo.json", import.meta.url), JSON.stringify(bundle, null, 1));
writeFileSync(new URL("../config.json", import.meta.url), JSON.stringify({
  contract, deployTx: deployHash, discloseTx, withdrawTx, brand: brand.address, creator: creator.address, auditor: auditor.address, payments,
}, null, 1));
console.log("config.json + proof-bundle-demo.json written");
console.log("DONE — explorer: https://testnet.bscscan.com/address/" + contract);
