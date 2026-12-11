import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emptySnapshot, normalizeSnapshot, type FirebirdSnapshot } from './snapshot.js';

/*
 * The migrations folder, in drizzle-kit's layout, which migrate() reads:
 *   <out>/0000_init.sql                SQL, statements split by `--> statement-breakpoint`
 *   <out>/meta/_journal.json           the migrations in order
 *   <out>/meta/0000_snapshot.json      the schema after each migration
 */

export interface FirebirdJournalEntry {
	idx: number;
	version: string;
	when: number;
	tag: string;
	breakpoints: boolean;
}

export interface FirebirdJournal {
	version: string;
	dialect: 'firebird';
	entries: FirebirdJournalEntry[];
}

export const BREAKPOINT = '\n--> statement-breakpoint\n';

export function journalPath(out: string): string {
	return join(out, 'meta', '_journal.json');
}

export function snapshotPath(out: string, idx: number): string {
	return join(out, 'meta', `${String(idx).padStart(4, '0')}_snapshot.json`);
}

export function readJournal(out: string): FirebirdJournal {
	const path = journalPath(out);
	if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as FirebirdJournal;
	if (existsSync(out) && readdirSync(out).some((f) => f.toLowerCase().endsWith('.sql'))) {
		throw new Error(
			`drizzle-firebird kit: ${out} holds SQL migrations without meta/_journal.json. ` +
				'generate keeps a journal, and migrate() would then run only the journaled files: use another folder (`out`).',
		);
	}
	return { version: '7', dialect: 'firebird', entries: [] };
}

/** The snapshot after the last migration (empty before the first). */
export function readLatestSnapshot(out: string): FirebirdSnapshot {
	const last = readJournal(out).entries.at(-1);
	if (!last) return emptySnapshot();
	const path = snapshotPath(out, last.idx);
	if (!existsSync(path)) throw new Error(`drizzle-firebird kit: ${path} is missing; it holds the schema after migration ${last.tag}`);
	return normalizeSnapshot(JSON.parse(readFileSync(path, 'utf8')), path);
}

export interface WrittenMigration {
	tag: string;
	/** Path of the .sql file. */
	file: string;
	snapshot: FirebirdSnapshot;
}

/** Write a migration (SQL, snapshot, journal entry) after the current last one. */
export function writeMigration(
	out: string,
	statements: string[],
	next: FirebirdSnapshot,
	options: { name?: string; prevId?: string; breakpoints?: boolean } = {},
): WrittenMigration {
	const journal = readJournal(out);
	const idx = journal.entries.length ? journal.entries.at(-1)!.idx + 1 : 0;
	const name = (options.name ?? (idx === 0 ? 'init' : 'migration')).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'migration';
	const tag = `${String(idx).padStart(4, '0')}_${name}`;
	const snapshot: FirebirdSnapshot = { ...next, id: randomUUID(), prevId: options.prevId ?? emptySnapshot().id };

	mkdirSync(join(out, 'meta'), { recursive: true });
	const file = join(out, `${tag}.sql`);
	const breakpoints = options.breakpoints ?? true;
	writeFileSync(file, `${statements.join(breakpoints ? BREAKPOINT : '\n\n')}\n`);
	writeFileSync(snapshotPath(out, idx), `${JSON.stringify(snapshot, null, 2)}\n`);
	journal.entries.push({ idx, version: '1', when: Date.now(), tag, breakpoints });
	writeFileSync(journalPath(out), `${JSON.stringify(journal, null, 2)}\n`);
	return { tag, file, snapshot };
}
