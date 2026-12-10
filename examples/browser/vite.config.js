import { defineConfig } from 'vite';

// As in firebird-wasm's own Vite example (electric-firebird/examples/vite):
// - the threaded engine needs a cross-origin isolated page; without these
//   headers the page runs the build without threads (engine-prelude.js);
// - firebird-wasm's Node branch require()s the Emscripten glue, which a
//   browser never loads: keep it out of both bundles (the Worker is its own).
const GLUE = [/firebird-embedded(-st)?\.js$/];
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: { headers: isolation },
  preview: { headers: isolation },
  build: { rolldownOptions: { external: GLUE } },
  worker: { rolldownOptions: { external: GLUE } },
});
