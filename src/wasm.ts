/**
 * drizzle-firebird on a firebird-wasm engine, without node-firebird: runs in
 * a browser (or a Worker), and in Node.
 *
 * ```ts
 * import { FirebirdBrowser } from 'firebird-wasm/browser';
 * import { drizzle, migrate } from 'drizzle-firebird/wasm';
 *
 * const engine = new FirebirdBrowser('app', { types: { binary: true } });
 * const db = drizzle(engine, { schema });
 * ```
 */
import { construct, type FirebirdDatabaseWithClient, type FirebirdDrizzleConfig } from './database.js';
import { applyMigrations, type FirebirdMigrateOptions, type FirebirdMigration } from './migrate-core.js';
import { splitStatements } from './sql-splitter.js';
import { FirebirdWasmClient, type FirebirdWasmClientOptions, type FirebirdWasmEngine } from './wasm-client.js';
import type { FirebirdDatabase } from './database.js';

export { FirebirdDatabase } from './database.js';
export type { FirebirdDatabaseWithClient, FirebirdDrizzleConfig } from './database.js';
export type { FirebirdMigrateOptions, FirebirdMigration } from './migrate-core.js';
export { FirebirdWasmClient, FirebirdWasmTransaction } from './wasm-client.js';
export type { FirebirdNumericMode, FirebirdWasmClientOptions, FirebirdWasmEngine, FirebirdWasmField, FirebirdWasmTransactionHandle } from './wasm-client.js';
export { FirebirdDialect, FirebirdStatementList } from './dialect.js';
export type { FirebirdDialectConfig, FirebirdIdentifierCase, FirebirdQuery } from './dialect.js';
export { FirebirdPreparedQuery, FirebirdSession, FirebirdTransaction } from './session.js';
export type {
	FirebirdClient,
	FirebirdExecutor,
	FirebirdQueryResult,
	FirebirdQueryResultHKT,
	FirebirdTransactionConfig,
} from './session.js';
export { blob, date, decfloat, int128, time, timestamp, uuid } from './columns.js';
export { containing, ilike, notIlike, startingWith } from './expressions.js';
export { excluded, FirebirdInsertBase, FirebirdInsertBuilder } from './insert.js';
export type { FirebirdUpsertConfig } from './insert.js';
export { firebirdCastType } from './dialect.js';
export {
	callFunction,
	executeProcedure,
	firebirdDomain,
	firebirdFunction,
	firebirdPackage,
	firebirdProcedure,
	firebirdSchema,
	firebirdSequence,
	firebirdTrigger,
	firebirdView,
	FirebirdFunction,
	FirebirdPackage,
	FirebirdProcedure,
	FirebirdTrigger,
	nextValue,
	selectProcedure,
	sqlSecurity,
} from './schema.js';
export type {
	FirebirdDomain,
	FirebirdDomainConfig,
	FirebirdFunctionConfig,
	FirebirdPackageConfig,
	FirebirdSqlSecurity,
	FirebirdParameter,
	FirebirdProcedureConfig,
	FirebirdTriggerConfig,
	FirebirdTriggerEvent,
} from './schema.js';

// Schema building blocks that work unchanged on Firebird.
export {
	pgTable as firebirdTable,
	alias,
	bigint,
	boolean,
	char,
	check,
	customType,
	decimal,
	doublePrecision,
	foreignKey,
	index,
	integer,
	json,
	numeric,
	primaryKey,
	real,
	smallint,
	text,
	unique,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/pg-core';
export { splitStatements } from './sql-splitter.js';
export { iterate } from './iterate.js';
export { FirebirdRelationalQuery, FirebirdRelationalQueryBuilder } from './relational.js';

export type FirebirdWasmDrizzleConfig<TSchema extends Record<string, unknown> = Record<string, never>> = FirebirdDrizzleConfig<TSchema> &
	FirebirdWasmClientOptions;

/**
 * Create a drizzle database on a firebird-wasm engine (`FirebirdBrowser`),
 * created with `types: { binary: true }`. `db.$client` is the
 * {@link FirebirdWasmClient}; `db.$client.engine` the engine.
 */
export function drizzle<TSchema extends Record<string, unknown> = Record<string, never>>(
	engine: FirebirdWasmEngine | FirebirdWasmClient,
	config?: FirebirdWasmDrizzleConfig<TSchema>,
): FirebirdDatabaseWithClient<FirebirdWasmClient, TSchema>;
export function drizzle<TSchema extends Record<string, unknown> = Record<string, never>>(
	config: FirebirdWasmDrizzleConfig<TSchema> & { client: FirebirdWasmEngine | FirebirdWasmClient },
): FirebirdDatabaseWithClient<FirebirdWasmClient, TSchema>;
export function drizzle(first: any, second?: any): FirebirdDatabaseWithClient<FirebirdWasmClient, any> {
	const { client: engine, ...config } = first && typeof first === 'object' && 'client' in first ? first : { ...second, client: first };
	if (!engine || (typeof engine.query !== 'function' && !(engine instanceof FirebirdWasmClient))) {
		throw new TypeError('drizzle-firebird/wasm: expected a firebird-wasm engine (FirebirdBrowser)');
	}
	const { lockTimeout, numericMode, ...drizzleConfig } = config as FirebirdWasmDrizzleConfig<any>;
	const client = engine instanceof FirebirdWasmClient ? engine : new FirebirdWasmClient(engine, { lockTimeout, numericMode });
	return construct(client as any, drizzleConfig) as any;
}

/** Migrations as SQL text: `[{ name, sql }]`, or a `{ path: sql }` map such as Vite's `import.meta.glob`. */
export type FirebirdMigrationSources = Array<{ name: string; sql: string }> | Record<string, string>;

export interface FirebirdWasmMigrationConfig extends FirebirdMigrateOptions {
	/**
	 * The migrations, in order. A map is sorted by file name, and each name is
	 * the file name without folders and `.sql`, as the Node migrator records it:
	 *
	 * ```ts
	 * migrations: import.meta.glob('./migrations/*.sql', { query: '?raw', import: 'default', eager: true })
	 * ```
	 */
	migrations: FirebirdMigrationSources;
}

async function sha256(text: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Apply the migrations that have not run yet. Same table and hashes as
 * `migrate()` from `drizzle-firebird`, so a database can move between them.
 */
export async function migrate(db: FirebirdDatabase<any, any>, config: FirebirdWasmMigrationConfig): Promise<FirebirdMigration[]> {
	const sources = Array.isArray(config.migrations)
		? config.migrations
		: Object.entries(config.migrations)
				.map(([path, sql]) => ({ name: path.replace(/^.*[\\/]/, '').replace(/\.sql$/i, ''), sql }))
				.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
	const migrations = await Promise.all(
		sources.map(async ({ name, sql }) => ({ name, hash: await sha256(sql), statements: splitStatements(sql) })),
	);
	return applyMigrations(db, migrations, config);
}
