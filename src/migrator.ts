import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm/sql';
import type { FirebirdDatabase } from './driver.js';
import { splitStatements } from './sql-splitter.js';

export interface FirebirdMigrationConfig {
	/** Folder with drizzle-kit output (meta/_journal.json) or plain `*.sql` files. */
	migrationsFolder: string;
	/** Table that records applied migrations. Default `__drizzle_migrations`. */
	migrationsTable?: string;
	/**
	 * - `'statement'` (default): every statement commits on its own, like isql.
	 *   Needed when a migration creates a table and then writes to it: Firebird
	 *   cannot use an object in the transaction that created it.
	 * - `'migration'`: each migration runs in one transaction and is rolled back
	 *   as a whole on error.
	 */
	transaction?: 'statement' | 'migration';
}

export interface FirebirdMigration {
	/** journal tag, or the file name without `.sql` */
	name: string;
	hash: string;
	statements: string[];
}

/** Read migrations in the order they must run. */
export function readMigrations(folder: string): FirebirdMigration[] {
	const journalPath = join(folder, 'meta', '_journal.json');
	const names = existsSync(journalPath)
		? (JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] }).entries.map((e) => e.tag)
		: readdirSync(folder)
				.filter((f) => f.toLowerCase().endsWith('.sql'))
				.map((f) => f.slice(0, -4))
				.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

	return names.map((name) => {
		const file = join(folder, `${name}.sql`);
		if (!existsSync(file)) throw new Error(`drizzle-firebird: migration file ${file} not found`);
		const script = readFileSync(file, 'utf8');
		return { name, hash: createHash('sha256').update(script).digest('hex'), statements: splitStatements(script) };
	});
}

/**
 * Apply the migrations in `migrationsFolder` that have not run yet.
 *
 * ```ts
 * import { migrate } from 'drizzle-firebird';
 * await migrate(db, { migrationsFolder: './migrations' });
 * ```
 *
 * Applied migrations are recorded by name with a SHA-256 of their file; if
 * an applied file changes, migrate() throws instead of running anything.
 * Run one migrator at a time: there is no lock against concurrent runs.
 */
export async function migrate(db: FirebirdDatabase<any, any>, config: FirebirdMigrationConfig): Promise<FirebirdMigration[]> {
	const migrations = readMigrations(config.migrationsFolder);
	const tableName = config.migrationsTable ?? '__drizzle_migrations';
	const table = sql.identifier(tableName);
	const mode = config.transaction ?? 'statement';

	await ensureMigrationsTable(db, tableName);
	const appliedRows = (await db.execute(sql`select ${sql.identifier('name')}, ${sql.identifier('hash')} from ${table}`)).rows;
	const applied = new Map(appliedRows.map((row) => {
		const values = Object.values(row) as string[];
		return [values[0]!, values[1]!] as const;
	}));

	for (const migration of migrations) {
		const hash = applied.get(migration.name);
		if (hash !== undefined && hash !== migration.hash) {
			throw new Error(`drizzle-firebird: migration "${migration.name}" was changed after it was applied`);
		}
	}

	const pending = migrations.filter((m) => !applied.has(m.name));
	for (const migration of pending) {
		const record = sql`insert into ${table} (${sql.identifier('name')}, ${sql.identifier('hash')}, ${sql.identifier('created_at')}) values (${migration.name}, ${migration.hash}, ${Date.now()})`;
		const fail = (index: number, error: unknown): never => {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`drizzle-firebird: migration "${migration.name}" failed at statement ${index + 1}: ${message}`, { cause: error });
		};
		if (mode === 'migration') {
			await db.transaction(async (tx) => {
				for (const [index, statement] of migration.statements.entries()) {
					await tx.execute(sql.raw(statement)).catch((error) => fail(index, error));
				}
				await tx.execute(record);
			});
		} else {
			for (const [index, statement] of migration.statements.entries()) {
				await db.execute(sql.raw(statement)).catch((error) => fail(index, error));
			}
			await db.execute(record);
		}
	}
	return pending;
}

async function ensureMigrationsTable(db: FirebirdDatabase<any, any>, tableName: string): Promise<void> {
	// Firebird has no CREATE TABLE IF NOT EXISTS; look the table up under the
	// name the dialect will actually use (upper-cased by default).
	const quoted = (db as unknown as { dialect: { escapeName(name: string): string } }).dialect.escapeName(tableName);
	const storedName = quoted.slice(1, -1).replace(/""/g, '"');
	const { rows } = await db.execute(
		sql`select 1 from rdb$relations where rdb$relation_name = ${storedName}`,
	);
	if (rows.length > 0) return;
	await db.execute(sql`create table ${sql.identifier(tableName)} (
		${sql.identifier('id')} integer generated by default as identity primary key,
		${sql.identifier('name')} varchar(255) not null unique,
		${sql.identifier('hash')} varchar(64) not null,
		${sql.identifier('created_at')} bigint not null
	)`);
}
