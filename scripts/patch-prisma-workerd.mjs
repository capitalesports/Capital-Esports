// Runs after `prisma generate` (postinstall, db:generate). The workerd Prisma client loads its query
// compiler with `import("./query_compiler_fast_bg.wasm?module")`. Turbopack compiles that into its
// Node wasm loader, whose dynamic path pattern drags every .wasm under node_modules (Prisma CLI's
// PGlite, schema engine, other databases' compilers: ~20 MiB) into the Worker. Instead, worker.ts
// imports the one .wasm natively (wrangler makes it a WebAssembly.Module) and hands it over through
// a global, which this patch makes the client read. Idempotent; fails loudly if Prisma changes shape.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const WASM_GLOBAL = "__CAPITAL_PRISMA_QUERY_COMPILER_WASM__";

const file = path.resolve(import.meta.dirname, "../generated/prisma-workerd/internal/class.ts");
if (!existsSync(file)) {
  console.log("patch-prisma-workerd: no workerd client generated, nothing to patch");
  process.exit(0);
}
const source = readFileSync(file, "utf8");
const original = /const \{ default: module \} = await import\("\.\/query_compiler_(fast|small)_bg\.wasm\?module"\)/;
const patched = `const module = (globalThis as Record<string, unknown>)["${WASM_GLOBAL}"] as WebAssembly.Module | undefined
    if (!module) throw new Error("Prisma query compiler wasm not provided (see worker.ts)")`;

if (source.includes(WASM_GLOBAL)) {
  console.log("patch-prisma-workerd: already patched");
} else if (original.test(source)) {
  writeFileSync(file, source.replace(original, patched));
  console.log("patch-prisma-workerd: query compiler now comes from worker.ts");
} else {
  console.error(`patch-prisma-workerd: unexpected generated code in ${file}; update this script.`);
  process.exit(1);
}
