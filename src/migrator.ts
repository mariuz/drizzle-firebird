import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FirebirdDatabase } from './database.js';
import { applyMigrations, type FirebirdMigrateOptions, type FirebirdMigration } from './migrate-core.js';
import { splitStatements } from './sql-splitter.js';

export type { FirebirdMigrateOptions, FirebirdMigration } from './migrate-core.js';

export interface FirebirdMigrationConfig extends FirebirdMigrateOptions {
	/** Folder with drizzle-kit output (meta/_journal.json) or plain `*.sql` files. */
	migrationsFolder: string;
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
	return applyMigrations(db, readMigrations(config.migrationsFolder), config);
}
