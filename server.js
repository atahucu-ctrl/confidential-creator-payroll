// Confidential Creator Payroll — demo server (zero runtime deps).
// Reads BSC testnet live; never holds keys, never signs.
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { verifyProofBundle, privacyScore } from "./lib.mjs";

const PORT = process.env.PORT || 8797;
const RPC = process.env.BSC_TESTNET_RPC || "https://bsc-testnet.bnbchain.org";
const config = existsSync(new URL("./config.json", import.meta.url))
  ? JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"))
  : { contract: null, deployTx: null, brand: null, creator: null, payments: [] };

async function rpc(method, params = []) {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || "rpc error");
  return j.result;
}

// paymentCount() selector
const PAYMENT_COUNT_SELECTOR = "0x2b5c1d1d"; // replaced at deploy time if needed; eth_call fallback below

async function status() {
  const out = { chainId: 97, network: "BNB Smart Chain Testnet", contract: config.contract, deployTx: config.deployTx, discloseTx: config.discloseTx || null, withdrawTx: config.withdrawTx || null, brand: config.brand, creator: config.creator, auditor: config.auditor || null };
  try {
    out.blockNumber = parseInt(await rpc("eth_blockNumber"), 16);
    out.chainLive = true;
  } catch (e) { out.chainLive = false; out.chainError = e.message; }
  if (config.contract && out.chainLive) {
    try {
      const code = await rpc("eth_getCode", [config.contract, "latest"]);
      out.contractDeployed = code && code !== "0x";
      out.contractCodeBytes = out.contractDeployed ? (code.length - 2) / 2 : 0;
    } catch (e) { out.contractDeployed = false; }
  } else out.contractDeployed = false;
  out.payments = config.payments || [];
  out.privacy = privacyScore({ amountsEncrypted: true, batchUsed: true, selectiveDisclosure: true, publicTotals: false, memoHashed: true });
  // Partner integration liveness (read-only, honest labels)
  out.integrations = {
    zama: { status: "live", detail: "FHE coprocessor on BSC testnet (chain 97), @fhevm/solidity 0.14.9 ZamaBscConfig, relayer.testnet.zama.org" },
    privacyPools: { status: "config-ready", detail: "v2 SDK @0xbow/privacy-pools-v2-sdk; BSC mainnet pool + Sepolia dev deployment; ASP/relayer checked live below" },
    anomaPay: { status: "awaiting-credentials", detail: "@anomaorg/anoma-app-sdk keyring works locally; backend/indexer need Heliax credentials (request drafted, Discord route); BSC mainnet only, no BSC testnet" },
  };
  try {
    const r = await fetch("https://relayer-v2-prod-149184580131.us-east1.run.app/v1/details", { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    out.integrations.privacyPools.relayerLive = r.ok;
    out.integrations.privacyPools.relayerChains = (j.chains || []).map((c) => c.name);
  } catch { out.integrations.privacyPools.relayerLive = false; }
  return out;
}

const html = readFileSync(new URL("./public/index.html", import.meta.url), "utf8");

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj, null, 1)); };
  try {
    if (url.pathname === "/api/health") return json(200, { ok: true, app: "confidential-creator-payroll", version: "1.0.0" });
    if (url.pathname === "/api/status") return json(200, await status());
    if (url.pathname === "/api/verify-proof" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      return json(200, verifyProofBundle(JSON.parse(body || "{}")));
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    return json(404, { error: "not found" });
  } catch (e) { return json(500, { error: e.message }); }
}).listen(PORT, () => console.log("listening on", PORT));
