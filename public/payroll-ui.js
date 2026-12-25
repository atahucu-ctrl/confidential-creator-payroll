// Live browser payroll panel for Confidential Creator Payroll v2.
// - CSV amounts are parsed locally with BigInt and encrypted in this browser
//   with the vendored official Zama relayer SDK before any wallet transaction.
// - Live reads use BSC-testnet JSON-RPC directly (no snapshot, no server).
// - Decryption uses an ephemeral relayer keypair + wallet EIP-712 signature;
//   the ACL on-chain decides whether this wallet may decrypt the handle.
// This module never sees a private key and never sends a transaction by
// itself: encrypt+send and decrypt both require explicit button clicks.
import {
  parsePayrollCsv,
  encodePayBatchSettled,
  decodeGetPayment,
  decodeGetRun,
  formatMicroUsd,
  PAYMENT_COUNT_SELECTOR,
  GET_PAYMENT_SELECTOR,
  GET_RUN_SELECTOR,
} from "./fhe-payroll.js";

const PAYROLL_V2 = "0xBeD1f39e042E2b5038F2439D2F089aaA344Ef371";
const RPC_URL = "https://bsc-testnet.bnbchain.org";
const CHAIN_ID_HEX = "0x61"; // 97
const RELAYER_CONFIG = {
  aclContractAddress: "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36",
  kmsContractAddress: "0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB",
  inputVerifierContractAddress: "0xDd378841F0125656b97818d9d371e1027Df4c424",
  verifyingContractAddressDecryption: "0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478",
  verifyingContractAddressInputVerification: "0x483b9dE06E4E4C7D35CCf5837A1668487406D955",
  gatewayChainId: 10901,
  relayerUrl: "https://relayer.testnet.zama.org",
  relayerRouteVersion: 2,
  network: RPC_URL,
  chainId: 97,
};

const $ = (id) => document.getElementById(id);
const short = (a) => (a ? a.slice(0, 10) + "…" + a.slice(-6) : "—");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const toHex = (bytes) => "0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const uintWord = (n) => BigInt(n).toString(16).padStart(64, "0");

let account = null;
let fhePromise = null;

async function rpc(method, params = []) {
  const r = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || "RPC error");
  return j.result;
}

async function ethCall(data) {
  return rpc("eth_call", [{ to: PAYROLL_V2, data }, "latest"]);
}

async function readLiveState() {
  const paymentId = BigInt($("livePaymentId").value || "0");
  const runId = BigInt($("liveRunId").value || "0");
  const [countRaw, paymentRaw, runRaw, blockRaw] = await Promise.all([
    ethCall(PAYMENT_COUNT_SELECTOR),
    ethCall(GET_PAYMENT_SELECTOR + uintWord(paymentId)),
    ethCall(GET_RUN_SELECTOR + uintWord(runId)),
    rpc("eth_blockNumber"),
  ]);
  const count = BigInt(countRaw).toString();
  const p = decodeGetPayment(paymentRaw);
  const run = decodeGetRun(runRaw);
  $("liveReadOut").innerHTML =
    `<span class="live">● LIVE RPC</span> block <b>${BigInt(blockRaw).toString()}</b> · ` +
    `paymentCount <b>${count}</b><br>` +
    `Payment #${paymentId}: <code>${short(p.brand)}</code> → <code>${short(p.creator)}</code> · ` +
    `settled <b>${p.settled}</b> · run <b>${p.runId}</b><br>` +
    `amount handle <code>${esc(p.amountHandle)}</code><br>` +
    `commitment <code>${esc(p.commitment)}</code><br>` +
    `Run #${runId}: brand <code>${short(run.brand)}</code> · first payment <b>${run.firstPaymentId}</b> · ` +
    `count <b>${run.count}</b> · settled <b>${run.settled}</b><br>` +
    `run-total handle <code>${esc(run.totalHandle)}</code>`;
  return { count, payment: p, run };
}

async function ensureWallet() {
  if (!window.ethereum) throw new Error("No injected wallet found — install MetaMask or open in a wallet browser.");
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_ID_HEX }] });
  } catch (e) {
    if (e.code === 4902) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [{
          chainId: CHAIN_ID_HEX,
          chainName: "BNB Smart Chain Testnet",
          nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
          rpcUrls: [RPC_URL],
          blockExplorerUrls: ["https://testnet.bscscan.com"],
        }],
      });
    } else throw e;
  }
  const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
  account = accounts[0];
  $("payrollWalletOut").innerHTML = `connected <code>${esc(account)}</code> on BSC testnet`;
  return account;
}

async function getFhe() {
  if (!fhePromise) {
    fhePromise = (async () => {
      const sdk = await import("./vendor/relayer/relayer-sdk-js.js");
      await sdk.initSDK({
        tfheParams: new URL("./vendor/relayer/tfhe_bg.wasm", import.meta.url),
        kmsParams: new URL("./vendor/relayer/kms_lib_bg.wasm", import.meta.url),
        // GitHub Pages cannot send COOP/COEP, so threaded wasm is unavailable
        // there; single-thread encryption/decryption still works.
        thread: 0,
      });
      return sdk.createInstance(RELAYER_CONFIG);
    })();
    fhePromise.catch(() => { fhePromise = null; });
  }
  return fhePromise;
}

function parseCsvOrShow() {
  const parsed = parsePayrollCsv($("payrollCsv").value);
  $("csvOut").innerHTML =
    `<span class="live">✓ CSV valid</span> — ${parsed.rows.length} creator(s), ` +
    `total <b>$${esc(parsed.totalUsd)}</b> (${parsed.totalMicro.toString()} micro-USD, BigInt). ` +
    `Amounts have not left this browser.`;
  return parsed;
}

async function encryptAndSend() {
  const out = $("encryptOut");
  const parsed = parseCsvOrShow();
  const from = await ensureWallet();
  const ok = window.confirm(
    `Send ONE payBatchSettled transaction on BSC TESTNET?\n\n` +
    `${parsed.rows.length} creator(s), total $${parsed.totalUsd} in confidential cUSDCMock.\n` +
    `Your wallet must already hold wrapped cUSDCMock and have authorized the payroll contract as operator (steps 1-4 above).\n\n` +
    `This is a new payroll run. It does not re-run the settled 10-creator proof batch.`
  );
  if (!ok) { out.textContent = "Cancelled — nothing encrypted or sent."; return; }

  out.textContent = "Loading Zama relayer SDK + wasm in your browser…";
  const fhe = await getFhe();
  out.textContent = "Encrypting amounts in your browser (FHE)…";
  const input = fhe.createEncryptedInput(PAYROLL_V2, from);
  for (const row of parsed.rows) input.add64(row.amountMicro);
  const enc = await input.encrypt();
  const handles = enc.handles.map((h) => (typeof h === "string" ? h : toHex(h)));
  const inputProof = typeof enc.inputProof === "string" ? enc.inputProof : toHex(enc.inputProof);
  // Random memo hash: hashing the CSV itself would let observers brute-force
  // small payroll amounts from the on-chain hash.
  const memoHash = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const data = encodePayBatchSettled({
    creators: parsed.rows.map((r) => r.address),
    handles,
    inputProof,
    memoHash,
  });
  out.textContent = "Encrypted. Waiting for your wallet to sign payBatchSettled…";
  const hash = await window.ethereum.request({
    method: "eth_sendTransaction",
    params: [{ from, to: PAYROLL_V2, data }],
  });
  out.innerHTML = `payBatchSettled tx: <a target="_blank" rel="noopener" href="https://testnet.bscscan.com/tx/${hash}">${hash}</a> — waiting for receipt…`;
  for (let i = 0; i < 60; i++) {
    const receipt = await rpc("eth_getTransactionReceipt", [hash]);
    if (receipt) {
      out.innerHTML =
        `payBatchSettled tx: <a target="_blank" rel="noopener" href="https://testnet.bscscan.com/tx/${hash}">${hash}</a> · ` +
        `status <b>${receipt.status === "0x1" ? "success" : "reverted"}</b> · gas ${BigInt(receipt.gasUsed).toString()}`;
      await readLiveState().catch(() => {});
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  out.innerHTML += " Receipt not seen yet — check the explorer link.";
}

const jsonSafe = (v) => {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
};

async function decryptSelected() {
  const out = $("decryptOut");
  const kind = $("decryptKind").value;
  const id = BigInt($("decryptId").value || "0");
  const from = await ensureWallet();

  out.textContent = "Reading the encrypted handle live from BSC testnet…";
  let handle;
  if (kind === "run") {
    handle = decodeGetRun(await ethCall(GET_RUN_SELECTOR + uintWord(id))).totalHandle;
  } else {
    handle = decodeGetPayment(await ethCall(GET_PAYMENT_SELECTOR + uintWord(id))).amountHandle;
  }

  out.textContent = "Loading Zama relayer SDK + wasm in your browser…";
  const fhe = await getFhe();
  const kp = fhe.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const durationDays = 1;
  const eip712 = fhe.createEIP712(kp.publicKey, [PAYROLL_V2], start, durationDays);
  out.textContent = "Sign the EIP-712 decryption request in your wallet…";
  const signature = await window.ethereum.request({
    method: "eth_signTypedData_v4",
    params: [from, JSON.stringify(jsonSafe({
      types: eip712.types,
      primaryType: "UserDecryptRequestVerification",
      domain: eip712.domain,
      message: eip712.message,
    }))],
  });
  out.textContent = "Asking the Zama relayer to userDecrypt (ACL-gated)…";
  const res = await fhe.userDecrypt(
    [{ handle, contractAddress: PAYROLL_V2 }],
    kp.privateKey,
    kp.publicKey,
    signature.replace(/^0x/, ""),
    [PAYROLL_V2],
    from,
    start,
    durationDays,
  );
  const value = res[handle] ?? Object.values(res)[0];
  const micro = BigInt(value);
  out.innerHTML =
    `<span class="live">✓ Decrypted in your browser</span> — ${kind} #${id}: ` +
    `<b>$${esc(formatMicroUsd(micro))}</b> (${micro.toString()} micro-USD). ` +
    `Handle <code>${short(handle)}</code>.`;
}

function wire(id, fn, outId) {
  const el = $(id);
  if (!el) return;
  el.addEventListener("click", async () => {
    el.disabled = true;
    try { await fn(); }
    catch (e) {
      const out = $(outId);
      if (out) out.innerHTML = `<span class="warn">✗ ${esc(e.shortMessage || e.message || String(e))}</span>`;
    } finally { el.disabled = false; }
  });
}

wire("liveReadBtn", readLiveState, "liveReadOut");
wire("payrollConnectBtn", ensureWallet, "payrollWalletOut");
wire("parseCsvBtn", async () => { parseCsvOrShow(); }, "csvOut");
wire("encryptSendBtn", encryptAndSend, "encryptOut");
wire("decryptBtn", decryptSelected, "decryptOut");

// Prove the panel is wired to the chain, not the snapshot, on page load.
readLiveState().catch((e) => {
  const out = $("liveReadOut");
  if (out) out.innerHTML = `<span class="warn">Live RPC read failed: ${esc(e.message || String(e))}</span>`;
});
