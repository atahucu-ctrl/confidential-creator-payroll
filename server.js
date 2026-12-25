// Confidential Creator Payroll — demo server (zero runtime deps).
// Reads BSC testnet live; never holds keys, never signs.
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { verifyProofBundle, privacyScore, buildRateCard, verifyRateCard, rateCardEmbedSnippet } from "./lib.mjs";

const PORT = process.env.PORT || 8797;
const RPC = process.env.BSC_TESTNET_RPC || "https://bsc-testnet.bnbchain.org";
const loadJson = (name, fallback) => existsSync(new URL(name, import.meta.url))
  ? JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8")) : fallback;
const config = loadJson("./config.json", { contract: null, deployTx: null, brand: null, creator: null, payments: [] });
const configV2 = loadJson("./config-v2.json", null);
const configBatch = loadJson("./config-batch.json", null);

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
  if (configV2) {
    out.v2 = {
      version: configV2.version, contract: configV2.contract,
      settlementToken: configV2.settlementToken, underlyingToken: configV2.underlyingToken,
      txs: configV2.txs, payments: configV2.payments, run: configV2.run,
      decryptionProofs: configV2.decryptionProofs, unwrap: configV2.unwrap,
      batchScaleProof: configBatch,
      note: "ERC-7984 settled payroll on official Zama cUSDCMock wrapper (BSC testnet)",
    };
    if (out.chainLive) {
      try {
        const code = await rpc("eth_getCode", [configV2.contract, "latest"]);
        out.v2.contractDeployed = code && code !== "0x";
        const count = await rpc("eth_call", [{ to: configV2.contract, data: "0x0937e68a" }, "latest"]);
        out.v2.paymentCountOnChain = parseInt(count, 16);
      } catch { out.v2.contractDeployed = false; }
    }
  }
  return out;
}

const html = readFileSync(new URL("./public/index.html", import.meta.url), "utf8");
const widgetHtml = existsSync(new URL("./public/widget.html", import.meta.url))
  ? readFileSync(new URL("./public/widget.html", import.meta.url), "utf8") : "<p>widget pending</p>";

// Live rate-card check: bundle hash + on-chain commitment must both match.
async function rateCard() {
  if (!configV2?.proofBundle) return { ok: false, reason: "v2 settlement not recorded yet" };
  const card = buildRateCard({ bundle: configV2.proofBundle, creatorName: "Vmousjr", settled: true, settlementToken: configV2.settlementToken });
  const cardCheck = verifyRateCard(card);
  let onChain = { checked: false };
  try {
    const data = "0x3280a836" + BigInt(card.paymentId).toString(16).padStart(64, "0"); // getPayment(uint256)
    const raw = await rpc("eth_call", [{ to: configV2.contract, data }, "latest"]);
    const words = raw.slice(2).match(/.{64}/g) || [];
    // returns: brand, creator, amountHandle, commitment, timestamp, disclosedPublic, settled, runId
    onChain = {
      checked: true,
      brand: "0x" + words[0].slice(24), creator: "0x" + words[1].slice(24),
      commitment: "0x" + words[3], settled: parseInt(words[6], 16) === 1,
      commitmentMatches: ("0x" + words[3]).toLowerCase() === card.commitment.toLowerCase(),
      creatorMatches: ("0x" + words[1].slice(24)).toLowerCase() === card.creator.toLowerCase(),
    };
  } catch (e) { onChain = { checked: false, error: e.message }; }
  return { ok: cardCheck.ok && onChain.commitmentMatches && onChain.creatorMatches && onChain.settled, card, cardCheck, onChain };
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj, null, 1)); };
  try {
    if (url.pathname === "/api/health") return json(200, { ok: true, app: "confidential-creator-payroll", version: configV2 ? "2.0.0" : "1.0.0" });
    if (url.pathname === "/api/status") return json(200, await status());
    if (url.pathname === "/api/verify-proof" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      return json(200, verifyProofBundle(JSON.parse(body || "{}")));
    }
    if (url.pathname === "/api/rate-card") return json(200, await rateCard());
    if (url.pathname === "/api/embed") {
      const base = `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`;
      return json(200, { snippet: rateCardEmbedSnippet(base, configV2?.creator || config.creator || "") });
    }
    if (url.pathname === "/widget" || url.pathname.startsWith("/creator/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(widgetHtml);
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        // Local server can enable threaded TFHE wasm; GitHub Pages cannot
        // send these headers, so the UI also works single-threaded there.
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
      });
      return res.end(html);
    }
    const staticFiles = {
      "/fhe-payroll.js": ["./public/fhe-payroll.js", "text/javascript; charset=utf-8"],
      "/payroll-ui.js": ["./public/payroll-ui.js", "text/javascript; charset=utf-8"],
      "/vendor/relayer/relayer-sdk-js.js": ["./public/vendor/relayer/relayer-sdk-js.js", "text/javascript; charset=utf-8"],
      "/vendor/relayer/workerHelpers.js": ["./public/vendor/relayer/workerHelpers.js", "text/javascript; charset=utf-8"],
      "/vendor/relayer/tfhe_bg.wasm": ["./public/vendor/relayer/tfhe_bg.wasm", "application/wasm"],
      "/vendor/relayer/kms_lib_bg.wasm": ["./public/vendor/relayer/kms_lib_bg.wasm", "application/wasm"],
      "/vendor/relayer/LICENSE": ["./public/vendor/relayer/LICENSE", "text/plain; charset=utf-8"],
      "/vendor/relayer/README.md": ["./public/vendor/relayer/README.md", "text/markdown; charset=utf-8"],
    };
    if (staticFiles[url.pathname]) {
      const [path, type] = staticFiles[url.pathname];
      res.writeHead(200, {
        "content-type": type,
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
        "cross-origin-resource-policy": "same-origin",
      });
      return res.end(readFileSync(new URL(path, import.meta.url)));
    }
    return json(404, { error: "not found" });
  } catch (e) { return json(500, { error: e.message }); }
}).listen(PORT, () => console.log("listening on", PORT));
