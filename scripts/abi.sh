#!/bin/sh
# Copies the compiled ABIs into the web app. Run after changing a contract.
set -e
cd "$(dirname "$0")/.."
(cd contracts && npx hardhat build)
node -e '
const fs=require("fs");
for (const n of ["Stillwater","MockUSD"]) {
  const a=require(`./contracts/artifacts/contracts/${n}.sol/${n}.json`);
  fs.writeFileSync(`app/src/lib/${n.toLowerCase()}.abi.ts`, `// Generated from the compiled contract by scripts/abi.sh. Do not edit.\nexport const ${n[0].toLowerCase()+n.slice(1)}Abi = ${JSON.stringify(a.abi)} as const;\n`);
}'
