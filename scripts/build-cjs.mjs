// CommonJS build in dist/cjs: esbuild compiles each source file to CJS (no
// bundling), and the declarations tsc emitted for the ESM build are copied next
// to them. Inside a "type": "commonjs" folder, TypeScript reads those .d.ts
// files as CJS and resolves drizzle-orm / node-firebird through their
// `require` conditions.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const src = new URL('../src/', import.meta.url).pathname;
const esm = new URL('../dist/', import.meta.url).pathname;
const out = join(esm, 'cjs');

const sources = readdirSync(src).filter((f) => f.endsWith('.ts'));
await build({
	entryPoints: sources.map((f) => join(src, f)),
	outdir: out,
	format: 'cjs',
	platform: 'node',
	target: 'node18',
	bundle: false,
	sourcemap: true,
	logLevel: 'warning',
});

mkdirSync(out, { recursive: true });
for (const file of readdirSync(esm).filter((f) => f.endsWith('.d.ts'))) {
	copyFileSync(join(esm, file), join(out, file));
}
writeFileSync(join(out, 'package.json'), `${JSON.stringify({ type: 'commonjs' })}\n`);
