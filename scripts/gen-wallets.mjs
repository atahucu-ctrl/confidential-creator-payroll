import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { writeFileSync, existsSync } from "fs";
for (const name of ["brand","creator","auditor"]) {
  const p = new URL(`../../.keys/${name}.key`, import.meta.url).pathname;
  if (existsSync(p)) { console.log(name, "exists"); continue; }
  const pk = generatePrivateKey();
  writeFileSync(p, pk, { mode: 0o600 });
  console.log(name, privateKeyToAccount(pk).address);
}
