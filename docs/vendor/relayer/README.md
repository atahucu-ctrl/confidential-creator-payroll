# Vendored Zama relayer SDK bundle

Official `@zama-fhe/relayer-sdk` **0.4.5** browser bundle files copied from
`node_modules/@zama-fhe/relayer-sdk/bundle/` so the static GitHub Pages demo
can encrypt/decrypt in the browser without a build step or CDN dependency:

- `relayer-sdk-js.js` (ES module: `initSDK`, `createInstance`)
- `workerHelpers.js`
- `tfhe_bg.wasm`
- `kms_lib_bg.wasm`
- `LICENSE` (BSD-3-Clause-Clear, Copyright © 2025 ZAMA)

Only path strings were patched: the upstream bundle loads
`/tfhe_bg.wasm`, `/kms_lib_bg.wasm`, and `/workerHelpers.js` from the domain
root, which 404s under a GitHub Pages project subpath. The vendored copies
use module-relative filenames instead. One compatibility patch copies fetched public-key/CRS bytes into a canonical `Uint8Array` (some Firefox builds return `Response.bytes()` values that fail the SDK validator's `instanceof` check); no cryptographic or protocol logic was changed.
