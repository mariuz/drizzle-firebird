// Runs first in the engine's Worker (engine-worker.js imports it before the
// library's Worker entry): load the Emscripten glue and say where the .wasm
// is. copy-engine.mjs copies the four engine files to the site root.
// wasmGlueFile(true) is the threaded build, which needs a cross-origin
// isolated page; wasmGlueFile() alone runs anywhere.
import { wasmGlueFile } from 'firebird-wasm/browser';

const base = new URL('/', self.location.href).href;
importScripts(base + wasmGlueFile(self.crossOriginIsolated));
self.FIREBIRD_WORKER_OPTIONS = { locateFile: (file) => base + file };
