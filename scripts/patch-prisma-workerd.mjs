// Runs after `prisma generate` (postinstall, db:generate). Two patches to the workerd Prisma client:
//
// 1. The client loads its query compiler with `import("./query_compiler_fast_bg.wasm?module")`.
//    Turbopack compiles that into its Node wasm loader, whose dynamic path pattern drags every .wasm
//    under node_modules (Prisma CLI's PGlite, schema engine, other databases' compilers: ~20 MiB) into
//    the Worker. Instead, worker.ts imports the one .wasm natively (wrangler makes it a
//    WebAssembly.Module) and hands it over through a global, which this patch makes the client read.
//
// 2. server/db.ts creates a PrismaClient per request on Workers (sockets can't cross requests), and
//    every client builds its own QueryCompiler, which parses the whole datamodel in WebAssembly:
//    ~30 ms of CPU per request, three times the Workers Free limit (Error 1102). The compiler is
//    stateless apart from the datamodel, so one instance per isolate is shared by all clients (keyed
//    by provider + connection info) and its free() is a no-op.
//
// Idempotent; fails loudly if Prisma changes shape.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const WASM_GLOBAL = "__CAPITAL_PRISMA_QUERY_COMPILER_WASM__";
export const SHARED_COMPILER_MARKER = "__capitalSharedQueryCompiler";

const file = path.resolve(import.meta.dirname, "../generated/prisma-workerd/internal/class.ts");
if (!existsSync(file)) {
  console.log("patch-prisma-workerd: no workerd client generated, nothing to patch");
  process.exit(0);
}
let source = readFileSync(file, "utf8");

function fail() {
  console.error(`patch-prisma-workerd: unexpected generated code in ${file}; update this script.`);
  process.exit(1);
}

const wasmImport =
  /const \{ default: module \} = await import\("\.\/query_compiler_(fast|small)_bg\.wasm\?module"\)/;
const wasmFromGlobal = `const module = (globalThis as Record<string, unknown>)["${WASM_GLOBAL}"] as WebAssembly.Module | undefined
    if (!module) throw new Error("Prisma query compiler wasm not provided (see worker.ts)")`;

if (source.includes(WASM_GLOBAL)) {
  console.log("patch-prisma-workerd: wasm module already patched");
} else if (wasmImport.test(source)) {
  source = source.replace(wasmImport, wasmFromGlobal);
  console.log("patch-prisma-workerd: query compiler wasm now comes from worker.ts");
} else {
  fail();
}

const runtimeImport =
  /getRuntime: async \(\) => await import\("\.\/(query_compiler_(?:fast|small)_bg\.js)"\),/;
if (source.includes(SHARED_COMPILER_MARKER)) {
  console.log("patch-prisma-workerd: shared query compiler already patched");
} else if (runtimeImport.test(source)) {
  source = source.replace(
    runtimeImport,
    (_m, js) => `getRuntime: async () => {
    // ${SHARED_COMPILER_MARKER}: one QueryCompiler per isolate (scripts/patch-prisma-workerd.mjs).
    const runtime = await import("./${js}")
    const g = globalThis as Record<string, unknown>
    const shared = (g.${SHARED_COMPILER_MARKER} ??= new Map()) as Map<string, unknown>
    const Original = runtime.QueryCompiler as new (options: Record<string, unknown>) => object
    function QueryCompiler(options: Record<string, unknown>) {
      const key = String(options.provider) + JSON.stringify(options.connectionInfo ?? null)
      let compiler = shared.get(key) as object | undefined
      if (!compiler) {
        const real = new Original(options)
        compiler = new Proxy(real, {
          get(target, prop) {
            if (prop === "free") return () => undefined
            const value = Reflect.get(target, prop, target)
            return typeof value === "function" ? value.bind(target) : value
          },
        })
        shared.set(key, compiler)
      }
      return compiler
    }
    return { ...runtime, QueryCompiler }
  },`,
  );
  console.log("patch-prisma-workerd: query compiler shared per isolate");
} else {
  fail();
}

writeFileSync(file, source);
