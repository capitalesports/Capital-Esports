/** wrangler bundles `.wasm` imports as compiled WebAssembly modules (worker.ts). */
declare module "*.wasm" {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}
