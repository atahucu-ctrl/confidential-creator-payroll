import solc from "solc";
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "fs";
function findImports(path) {
  try {
    const p = (path.startsWith("@fhevm/solidity/") || path.startsWith("encrypted-types/")) ? "node_modules/" + path : path;
    return { contents: readFileSync(p, "utf8") };
  } catch { return { error: "not found: " + path }; }
}
mkdirSync("build", { recursive: true });
for (const file of readdirSync("contracts").filter((f) => f.endsWith(".sol"))) {
  const name = file.replace(/\.sol$/, "");
  const input = {
    language: "Solidity",
    sources: { [file]: { content: readFileSync("contracts/" + file, "utf8") } },
    settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
  const errs = (out.errors || []).filter((e) => e.severity === "error");
  if (errs.length) { console.error(errs.map((e) => e.formattedMessage).join("\n")); process.exit(1); }
  const c = out.contracts[file][name];
  writeFileSync(`build/${name}.json`, JSON.stringify({ abi: c.abi, bytecode: "0x" + c.evm.bytecode.object }, null, 1));
  console.log(name, "compiled OK, bytecode bytes:", c.evm.bytecode.object.length / 2, "abi entries:", c.abi.length);
}
