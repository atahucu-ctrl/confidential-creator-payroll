# Security & confidentiality design

## What is encrypted, what is public

| Data | Visibility |
|---|---|
| Payment amounts, balances, lifetime totals, run totals | FHE-encrypted (`euint64` micro-USD); decryptable only by ACL grantees |
| Brand / creator / auditor addresses, timestamps, payment count | Public (Zama hides amounts, not parties — same as every ERC-7984 app) |
| Memo (campaign name) | Hash only on-chain; plaintext lives in the creator's proof bundle |
| Commitment `keccak256(creator, brand, paymentId, memoHash)` | Public; binds a disclosed bundle to exactly one on-chain payment |

## ACL model (the core design decision)

Zama FHE ACL grants are **additive and irrevocable per handle**, so the
contract is built around handle rotation:

- Every payment amount is its own handle. `disclosePayment(id, auditor)`
  grants that one handle — never the creator's balance, never other
  payments. Proven live: the auditor decrypts disclosed payment #0 and
  the run total, and is **denied** by the relayer on undisclosed payment #1.
- Balance / lifetime handles rotate on every update; a grant on an old
  snapshot does not follow the money.
- Run totals are separate handles: finance can verify a payroll sum
  (`discloseRunTotal`) without any individual amount becoming decryptable.
- Public disclosure (`makePaymentPublic`, `makeLifetimeEarnedPublic`) is
  creator opt-in only, per payment or lifetime-total-only.

## Settlement safety

- Settlement token is Zama's official BSC-testnet cUSDCMock ERC-7984
  wrapper. Decimals (6) and rate (1) are verified on-chain in the demo
  script before any amount math; ledger unit == token unit, so there is
  no decimal conversion anywhere. All money math is BigInt, never floats.
- The recorded payment amount is the amount the token **actually**
  transferred. ERC-7984 transfers are branchless: insufficient brand
  balance moves zero instead of reverting, so observers cannot
  distinguish success from shortfall — and the ledger can never claim a
  payment larger than what settled.
- The brand authorizes the payroll contract as operator with an expiry
  (`setOperator(contract, until)`); it can be allowed to lapse.
- Settled payments never touch the claimable ledger balance (the creator
  already holds the tokens) — no double-spend path between the two rails.

## Keys & demo server

- Demo server is read-only: it holds no keys, signs nothing, and only
  reads chain state + verifies proof bundles / rate cards.
- Demo wallet keys are testnet-only, stored mode 600 outside the repo,
  never committed. The settlement script refuses any chain other than
  BSC testnet (97).
- The wallet try-it panel builds raw calldata in the browser; users sign
  in their own wallet. No key material ever touches the page or server.

## Known limits (honest)

- Not audited. Testnet mock stablecoin; mainnet needs the production
  cUSDT wrapper + a real audit before handling real payroll.
- Parties and timing are public; a determined observer can correlate
  payment timing with campaigns. Amounts and rankings stay sealed.
- ACL grants cannot be revoked for a handle already disclosed — by
  design, disclosure is per-payment-snapshot, so the blast radius is one
  amount the creator chose to share.
- Privacy Pools / AnomaPay legs are not live (see README partner table):
  Privacy Pools has no BSC-testnet pool, AnomaPay is mainnet-only and
  credential-gated. We do not claim integrations we cannot prove with txs.
