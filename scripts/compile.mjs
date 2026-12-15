import solc from "solc";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
const input = {
  language: "Solidity",
  sources: { "ConfidentialCreatorPayroll.sol": { content: readFileSync("contracts/ConfidentialCreatorPayroll.sol","utf8") } },
  settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 },
    outputSelection: { "*": { "*": ["abi","evm.bytecode.object"] } } }
};
function findImports(path) {
  try {
    const p = (path.startsWith("@fhevm/solidity/") || path.startsWith("encrypted-types/")) ? "node_modules/" + path : path;
    return { contents: readFileSync(p, "utf8") };
  } catch { return { error: "not found: " + path }; }
}
const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
const errs = (out.errors||[]).filter(e=>e.severity==="error");
if (errs.length) { console.error(errs.map(e=>e.formattedMessage).join("\n")); process.exit(1); }
const c = out.contracts["ConfidentialCreatorPayroll.sol"]["ConfidentialCreatorPayroll"];
mkdirSync("build",{recursive:true});
writeFileSync("build/ConfidentialCreatorPayroll.json", JSON.stringify({abi:c.abi, bytecode:"0x"+c.evm.bytecode.object},null,1));
console.log("compiled OK, bytecode bytes:", c.evm.bytecode.object.length/2, "abi entries:", c.abi.length);
