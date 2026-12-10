import * as Firebird from 'node-firebird';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { FirebirdWasmClient } from '../src/wasm-client.js';

/**
 * Run the integration tests in-process on the firebird-wasm engine instead of
 * a server:
 * - FIREBIRD_WASM=1: through node-firebird (`wasm: true`);
 * - FIREBIRD_WASM=browser: through drizzle-firebird/wasm's FirebirdWasmClient
 *   on a FirebirdBrowser engine, without node-firebird (the browser path).
 */
export const wasm = !!process.env.FIREBIRD_WASM;
export const browser = process.env.FIREBIRD_WASM === 'browser';
/** node-firebird's wasm backend (FIREBIRD_WASM=1), not the browser path. */
export const nodeWasm = wasm && !browser;

/** Connection used by the integration tests. Override with FIREBIRD_* env variables. */
export const connection: Firebird.Options = wasm
	? {
		wasm: true,
		database: join(mkdtempSync(join(tmpdir(), 'drizzle-wasm-')), `drizzle-test-${process.pid}.fdb`),
		blobAsText: true,
	}
	: {
		host: process.env.FIREBIRD_HOST ?? '127.0.0.1',
		port: Number(process.env.FIREBIRD_PORT ?? 3050),
		database: process.env.FIREBIRD_DATABASE ?? `/var/lib/firebird/data/drizzle-test-${process.pid}.fdb`,
		user: process.env.FIREBIRD_USER ?? 'SYSDBA',
		password: process.env.FIREBIRD_PASSWORD ?? 'masterkey',
		blobAsText: true,
	};

export async function attachOrCreate(options: Firebird.Options = connection): Promise<Firebird.Database> {
	if (browser) {
		// one in-memory engine per test database
		const { FirebirdBrowser } = await import('firebird-wasm');
		const name = `memory://${basename(options.database!, '.fdb')}`;
		return new FirebirdWasmClient(new FirebirdBrowser(name, { types: { binary: true } })) as unknown as Firebird.Database;
	}
	return new Promise((resolve, reject) =>
		Firebird.attachOrCreate(options, (err, db) => (err ? reject(err) : resolve(db))),
	);
}
