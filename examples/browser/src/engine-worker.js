// The engine's Worker. Order matters: the prelude sets the engine up, then
// firebird-wasm's Worker entry starts answering the page.
import './engine-prelude.js';
import 'firebird-wasm/browser/worker-entry';
