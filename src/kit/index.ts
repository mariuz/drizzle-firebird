/*
 * drizzle-firebird/kit: what the `drizzle-firebird` CLI does, as functions.
 *
 *   generate  schema → snapshot → diff against the last snapshot → migration
 *   pull      database → snapshot → TypeScript schema
 *   migrate   apply the migrations folder (same as migrate() from drizzle-firebird)
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as Firebird from 'node-firebird';
import { FirebirdDialect } from '../dialect.js';
import { drizzle } from '../driver.js';
import { migrate as migrateFolder } from '../migrator.js';
import { generateSchemaSource } from './codegen.js';
import { importModules, schemaFiles, type FirebirdKitConfig } from './config.js';
import { diffSnapshots } from './diff.js';
import { readJournal, readLatestSnapshot, writeMigration } from './files.js';
import { introspect } from './introspect.js';
import { fromSchema, type FirebirdSnapshot } from './snapshot.js';

export { defineConfig, loadConfig, type FirebirdKitConfig } from './config.js';
export { generateSchemaSource, type FirebirdCodegenOptions } from './codegen.js';
export { columnDefinition, diffSnapshots, type FirebirdDiff } from './diff.js';
export { readJournal, readLatestSnapshot, writeMigration, type FirebirdJournal } from './files.js';
export { introspect, type FirebirdIntrospectionQuery, type FirebirdIntrospection } from './introspect.js';
export * from './snapshot.js';

const DEFAULT_OUT = './drizzle';

function outDir(config: FirebirdKitConfig, base: string) {
	return resolve(base, config.out ?? DEFAULT_OUT);
}

/** The snapshot of the schema files a config names. */
export async function schemaSnapshot(config: FirebirdKitConfig, base = process.cwd()): Promise<FirebirdSnapshot> {
	const modules = await importModules(schemaFiles(config.schema, base));
	return fromSchema(modules, { identifierCase: config.identifierCase, casing: config.casing });
}

export interface GenerateResult {
	/** Undefined when the schema matches the last snapshot. */
	file?: string;
	statements: string[];
	warnings: string[];
}

/** Write a migration for what changed in the schema since the last one. */
export async function generate(config: FirebirdKitConfig, options: { base?: string; name?: string; custom?: boolean } = {}): Promise<GenerateResult> {
	const base = options.base ?? process.cwd();
	const out = outDir(config, base);
	const prev = readLatestSnapshot(out);
	if (options.custom) {
		const written = writeMigration(out, ['-- your SQL here'], prev, { name: options.name, prevId: prev.id });
		return { file: written.file, statements: [], warnings: [] };
	}
	const next = await schemaSnapshot(config, base);
	const { statements, warnings } = diffSnapshots(prev, next);
	if (!statements.length) return { statements, warnings };
	const written = writeMigration(out, statements, next, { name: options.name, prevId: prev.id });
	return { file: written.file, statements, warnings };
}

function connectionOptions(config: FirebirdKitConfig): Firebird.Options {
	const c = config.dbCredentials;
	if (!c) throw new Error('drizzle-firebird kit: dbCredentials is missing from the config');
	const options = typeof c === 'string' ? Firebird.parseConnectionUri(c) : (c as Firebird.Options);
	return { blobAsText: true, ...options };
}

async function withAttachment<T>(config: FirebirdKitConfig, work: (db: Firebird.Database) => Promise<T>): Promise<T> {
	const db = await Firebird.attachAsync(connectionOptions(config));
	try {
		return await work(db);
	} finally {
		await db.detachAsync();
	}
}

/** The migrations table as stored, so introspection leaves it out. */
function storedMigrationsTable(config: FirebirdKitConfig): string {
	const quoted = new FirebirdDialect({ identifierCase: config.identifierCase }).escapeName(config.migrationsTable ?? '__drizzle_migrations');
	return quoted.slice(1, -1).replace(/""/g, '"');
}

export interface PullResult {
	file: string;
	snapshot: FirebirdSnapshot;
	warnings: string[];
}

/**
 * Write the database's structure as a schema module (the first `schema` file
 * of the config, or `<out>/schema.ts`). With an empty migrations folder, a
 * baseline snapshot is written too, so `generate` diffs against the database.
 */
export async function pull(config: FirebirdKitConfig, options: { base?: string; file?: string } = {}): Promise<PullResult> {
	const base = options.base ?? process.cwd();
	const { snapshot, warnings } = await withAttachment(config, (db) =>
		introspect((text) => db.queryAsync(text) as Promise<Array<Record<string, unknown>>>, { exclude: [storedMigrationsTable(config)] }),
	);
	const code = generateSchemaSource(snapshot, { identifierCase: config.identifierCase });
	const schema = Array.isArray(config.schema) ? config.schema[0] : config.schema;
	const target = options.file
		? resolve(base, options.file)
		: schema && /\.[cm]?[tj]s$/.test(schema)
			? resolve(base, schema)
			: join(outDir(config, base), 'schema.ts');
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, code.source);

	const out = outDir(config, base);
	if (!existsSync(join(out, 'meta', '_journal.json')) || readJournal(out).entries.length === 0) {
		// The database already has these tables: an empty baseline migration
		// records that, and the next generate starts from here.
		writeMigration(out, ['-- baseline: the database as pulled; nothing to run'], snapshot, { name: 'pulled' });
	}
	return { file: target, snapshot, warnings: [...warnings, ...code.warnings] };
}

/** Apply the migrations folder to the database. */
export async function migrate(config: FirebirdKitConfig, options: { base?: string } = {}): Promise<string[]> {
	const out = outDir(config, options.base ?? process.cwd());
	return withAttachment(config, async (attachment) => {
		const db = drizzle(attachment, { identifierCase: config.identifierCase, casing: config.casing });
		const applied = await migrateFolder(db, { migrationsFolder: out, migrationsTable: config.migrationsTable });
		return applied.map((m) => m.name);
	});
}
