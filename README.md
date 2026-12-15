# Confidential Creator Payroll

Private payroll for creators on **BNB Smart Chain** — amounts stay **FHE-encrypted on-chain**
(Zama Protocol), while creators can selectively disclose a single payment as a rate-card proof.

Built for the **BNB Privacy Hackathon** (HackQuest) — Zama, Privacy Pools, and AnomaPay tracks.
Builder: **Vmousjr (vinonimous)**.

- **Live demo:** https://changed-graduated-collections-backing.trycloudflare.com
  (quick-tunnel URL can rotate; recheck `tunnel.log` on the VPS before submitting)
- **Network:** BNB Smart Chain Testnet (chain 97) — testnet only, no mainnet funds.

## The problem

Sponsor payments on-chain are public: every brand can read exactly what a creator earned
from every other brand. Rate cards leak, negotiations collapse, and payroll tables are
reconstructable from explorers.

## How it works

1. **Encrypted pay** — `pay(creator, encryptedAmount, inputProof, memoHash)` and
   `payBatch(...)` (up to 10 creators) take `euint64` micro-USD amounts via Zama FHE
   (`@fhevm/solidity` 0.14.9, `ZamaBscConfig`). The chain sees parties + a commitment
   hash; never the amount, never who earned more.
2. **Encrypted ledger** — claimable balance, lifetime earned, and lifetime spent all
   update under encryption. Handles rotate per update; ACL grants are per-handle.
3. **Selective disclosure** — `disclosePayment(id, auditor)` lets one verifier decrypt
   exactly one payment. `makeLifetimeEarnedPublic()` publishes only the lifetime total
   as a rate-card proof. Off-chain **proof bundles** (canonical JSON + SHA-256) bind the
   disclosed amount to the on-chain commitment and verify in the demo UI.
4. **Branchless withdrawal** — `withdraw()` debits via `FHE.select(enough, amount, 0)`;
   observers cannot distinguish success from insufficient balance.

## Partner integrations (honest status)

| Partner | Status |
|---|---|
| **Zama FHE** | Live on BSC testnet: coprocessor config chain 97, relayer `relayer.testnet.zama.org`, client encryption verified end-to-end. |
| **Privacy Pools v2** | `@0xbow/privacy-pools-v2-sdk` installed; ASP + relayer verified live (BSC mainnet pool, Sepolia dev deployment in SDK defaults). Deposit/withdraw demo pending testnet gas + ASP approval window. |
| **AnomaPay** | `@anomaorg/anoma-app-sdk` keyring + Pay Address verified locally. Backend/indexer need Heliax credentials (docs: "contact Heliax for credentials"); request drafted for the official Anoma Discord route. BSC mainnet only — no BSC testnet deployment exists. |

## Run it

```bash
npm install
npm test            # 6/6 unit tests (proof bundles, BigInt money math, privacy score)
npm run compile     # solc 0.8.28, cancun, optimizer 200
npm start           # demo server on :8797 (read-only, holds no keys)
npm run demo        # BSC testnet flow: deploy -> pay -> batch -> disclose -> withdraw
                    # requires tBNB in the brand wallet (faucet) + keys in ../.keys
```

## Layout

- `contracts/ConfidentialCreatorPayroll.sol` — FHE payroll ledger + selective disclosure
- `lib.mjs` — proof bundles, canonical JSON, BigInt micro-USD, privacy score
- `server.js` + `public/index.html` — live demo (chain status, payments, bundle verifier)
- `scripts/demo-flow.mjs` — scripted testnet demo; refuses non-97 chains
- `test.mjs` — unit tests

## Security notes

- Amounts are integer micro-USD (`euint64`); money math is BigInt-only, never floats.
- Memos are stored as hashes only.
- FHE ACL grants are additive per handle, so disclosure is per-payment-snapshot by design:
  granting payment #7 never exposes payment #8 or the live balance.
- Demo keys are testnet-only, stored mode 600 outside the repo, never committed.
