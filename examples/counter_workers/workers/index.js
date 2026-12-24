import wasmModule from "../counter_workers.wasm";
import { createWorker } from "./glue.js";

// Wrangler bundles `.wasm` imports as a WebAssembly.Module; instantiate and run the ctors once
// per isolate.
const worker = createWorker(wasmModule);

export default {
  async fetch(request, env, ctx) {
    return worker.fetch(request, env, ctx);
  },
};
