/*
 * drizzle-firebird/kit: what the `drizzle-firebird` CLI does, as functions.
 *
 *   generate  schema → snapshot → diff against the last snapshot → migration
 *   pull      database → snapshot → TypeScript schema
 *   migrate   apply the migrations folder (same as migrate() from drizzle-firebird)
 *   push      schema → database directly, without migration files
 *   check     migrations folder consistent, and nothing left to generate
 *   export    the whole schema as SQL
 *   drop      remove the latest migration
 *   up        rewrite older snapshots in the current format
 *   studio    a web UI to browse and edit the database
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as Firebird from 'node-firebird';
import { FirebirdDialect } from '../dialect.js';
import { drizzle } from '../driver.js';
import { migrate as migrateFolder } from '../migrator.js';
import { generateSchemaSource } from './codegen.js';
import { importModules, schemaFiles, type FirebirdKitConfig } from './config.js';
import { diffSnapshots, losesData, renameCandidates, type FirebirdColumnRename } from './diff.js';
import { filterSnapshot, hasFilter } from './filter.js';
import { journalPath, readJournal, readLatestSnapshot, snapshotPath, writeMigration } from './files.js';
import { introspect } from './introspect.js';
import { startStudio, type FirebirdStudio } from './studio.js';
import { EMPTY_SNAPSHOT_ID, emptySnapshot, fromSchema, inlineDomains, normalizeSnapshot, SNAPSHOT_VERSION, type FirebirdSnapshot } from './snapshot.js';

export { defineConfig, loadConfig, type FirebirdKitConfig } from './config.js';
export { generateSchemaSource, type FirebirdCodegenOptions } from './codegen.js';
export {
	columnDefinition,
	diffSnapshots,
	losesData,
	renameCandidates,
	type FirebirdColumnRename,
	type FirebirdDiff,
	type FirebirdDiffOptions,
} from './diff.js';
export { readJournal, readLatestSnapshot, writeMigration, type FirebirdJournal } from './files.js';
export { filterSnapshot, matcher, type FirebirdObjectFilter } from './filter.js';
export { introspect, type FirebirdIntrospectionQuery, type FirebirdIntrospection } from './introspect.js';
export { startStudio, type FirebirdStudio, type FirebirdStudioOptions } from './studio.js';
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

/**
 * Decides which dropped + added columns are renames. Gets, per table, the
 * columns only in the old and only in the new snapshot; returns the renames.
 * The CLI asks; without one, there are no renames.
 */
export type FirebirdRenameResolver = (
	candidates: Array<{ table: string; removed: string[]; added: string[] }>,
) => FirebirdColumnRename[] | Promise<FirebirdColumnRename[]>;

export interface FirebirdDiffRequest {
	/** Renames known in advance (`--rename`). */
	renames?: FirebirdColumnRename[];
	/** Asked about the dropped + added columns that `renames` does not cover. */
	resolveRenames?: FirebirdRenameResolver;
}

async function resolveRenames(prev: FirebirdSnapshot, next: FirebirdSnapshot, request: FirebirdDiffRequest): Promise<FirebirdColumnRename[]> {
	const given = (request.renames ?? []).map((r) => matchRename(prev, next, r));
	const covered = new Set(given.flatMap((r) => [`${r.table}\0-${r.from}`, `${r.table}\0+${r.to}`]));
	const open = renameCandidates(prev, next)
		.map((c) => ({
			table: c.table,
			removed: c.removed.filter((n) => !covered.has(`${c.table}\0-${n}`)),
			added: c.added.filter((n) => !covered.has(`${c.table}\0+${n}`)),
		}))
		.filter((c) => c.removed.length && c.added.length);
	const asked = open.length && request.resolveRenames ? await request.resolveRenames(open) : [];
	return [...given, ...asked];
}

/** A `--rename` as the user wrote it (any case, schema name or stored name) → snapshot names. */
function matchRename(prev: FirebirdSnapshot, next: FirebirdSnapshot, rename: FirebirdColumnRename): FirebirdColumnRename {
	const find = (names: string[], wanted: string, what: string) => {
		const hit = names.find((n) => n === wanted) ?? names.find((n) => n.toUpperCase() === wanted.toUpperCase());
		if (!hit) throw new Error(`drizzle-firebird kit: --rename: ${what} ${wanted} not found`);
		return hit;
	};
	const table = find(Object.keys(next.tables).filter((k) => k in prev.tables), rename.table, 'table');
	return {
		table,
		from: find(Object.keys(prev.tables[table]!.columns), rename.from, `column ${table}.`),
		to: find(Object.keys(next.tables[table]!.columns), rename.to, `column ${table}.`),
	};
}

export interface GenerateResult {
	/** Undefined when the schema matches the last snapshot. */
	file?: string;
	statements: string[];
	warnings: string[];
}

/** Write a migration for what changed in the schema since the last one. */
export async function generate(
	config: FirebirdKitConfig,
	options: { base?: string; name?: string; custom?: boolean } & FirebirdDiffRequest = {},
): Promise<GenerateResult> {
	const base = options.base ?? process.cwd();
	const out = outDir(config, base);
	const prev = readLatestSnapshot(out);
	if (options.custom) {
		const written = writeMigration(out, ['-- your SQL here'], prev, { name: options.name, prevId: prev.id });
		return { file: written.file, statements: [], warnings: [] };
	}
	const next = await schemaSnapshot(config, base);
	const renames = await resolveRenames(prev, next, options);
	const { statements, warnings } = diffSnapshots(prev, next, { renames });
	if (!statements.length) return { statements, warnings };
	const written = writeMigration(out, statements, next, { name: options.name, prevId: prev.id });
	return { file: written.file, statements, warnings };
}

function connectionOptions(config: FirebirdKitConfig): Firebird.Options {
	const c = config.dbCredentials;
	if (!c) throw new Error('drizzle-firebird kit: dbCredentials is missing from the config');
	const options = typeof c === 'string' ? Firebird.parseConnectionUri(c) : (c as Firebird.Options);
	// studio shows BIGINT / NUMERIC beyond 2^53 exactly
	return { blobAsText: true, numericMode: 'safe', ...options };
}

/** The database's structure, only the objects the config's filters select. */
async function introspectDatabase(config: FirebirdKitConfig, db: Firebird.Database) {
	const result = await introspect((text) => db.queryAsync(text) as Promise<Array<Record<string, unknown>>>, {
		exclude: [storedMigrationsTable(config)],
	});
	return { ...result, snapshot: filterSnapshot(result.snapshot, config) };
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
	const { snapshot, warnings, externalFunctions } = await withAttachment(config, (db) => introspectDatabase(config, db));
	const code = generateSchemaSource(snapshot, { identifierCase: config.identifierCase, externalFunctions });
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

export interface PushResult {
	statements: string[];
	warnings: string[];
	/** False when nothing was run: no changes, or `confirm` said no. */
	applied: boolean;
}

/**
 * Change the database to match the schema directly, without migration files:
 * for prototyping and local databases. Each statement commits on its own.
 * `confirm` sees the statements and warnings first; without it, they run.
 */
export async function push(
	config: FirebirdKitConfig,
	options: {
		base?: string;
		/** `dataLoss`: the statements that drop a table, column or sequence. */
		confirm?: (statements: string[], warnings: string[], info: { dataLoss: string[] }) => boolean | Promise<boolean>;
	} & FirebirdDiffRequest = {},
): Promise<PushResult> {
	// objects the filters leave out are neither created nor dropped
	const next = filterSnapshot(await schemaSnapshot(config, options.base ?? process.cwd()), config);
	return withAttachment(config, async (db) => {
		const { snapshot: read, major, warnings: readWarnings } = await introspectDatabase(config, db);
		// triggers, procedures, functions and packages are managed once the schema declares one of the kind:
		// until then push leaves the ones in the database (made by hand or by --custom migrations) alone
		// the same for domains: without any in the schema, their columns compare by their base types
		const current = Object.keys(next.domains ?? {}).length ? { ...read } : inlineDomains(read);
		for (const kind of ['triggers', 'procedures', 'functions', 'packages'] as const) {
			if (!Object.keys(next[kind] ?? {}).length) current[kind] = {};
		}
		const renames = await resolveRenames(current, next, options);
		const { statements, warnings } = diffSnapshots(current, next, { renames });
		const all = [
			...readWarnings,
			// the server is known here: version notes that apply are kept, the others dropped
			...warnings.filter((w) => !(major >= 4 && /needs Firebird 4 or later/.test(w))),
		];
		const dropped = statements.filter((x) => /^DROP (TABLE|VIEW|SEQUENCE|TRIGGER|PROCEDURE|FUNCTION|PACKAGE) (?!BODY )/.test(x)).map((x) => x.split(' ')[2]!.replace(/;$/, ''));
		if (dropped.length && !hasFilter(config)) {
			all.push(`push drops ${dropped.join(', ')}: the schema does not define them. To leave them alone, exclude them with tablesFilter (or schemaFilter) in the config.`);
		}
		const dataLoss = statements.filter(losesData);
		if (!statements.length || (options.confirm && !(await options.confirm(statements, all, { dataLoss })))) {
			return { statements, warnings: all, applied: false };
		}
		for (const statement of statements) await db.queryAsync(statement);
		return { statements, warnings: all, applied: true };
	});
}

export interface CheckResult {
	/** Inconsistencies in the migrations folder. */
	problems: string[];
	/** Statements `generate` would write now (the schema has changes not in a migration). */
	pending: string[];
}

/** Check the migrations folder (journal, files, snapshot chain) and that the schema has no ungenerated changes. */
export async function check(config: FirebirdKitConfig, options: { base?: string } = {}): Promise<CheckResult> {
	const base = options.base ?? process.cwd();
	const out = outDir(config, base);
	const problems: string[] = [];
	const journal = readJournal(out);
	let prevId = EMPTY_SNAPSHOT_ID;
	const tags = new Set<string>();
	journal.entries.forEach((entry, i) => {
		if (entry.idx !== i) problems.push(`journal entry ${entry.tag}: idx ${entry.idx}, expected ${i}`);
		if (tags.has(entry.tag)) problems.push(`journal entry ${entry.tag} appears twice`);
		tags.add(entry.tag);
		if (!existsSync(join(out, `${entry.tag}.sql`))) problems.push(`${entry.tag}.sql is missing`);
		const snapshotFile = join(out, 'meta', `${String(entry.idx).padStart(4, '0')}_snapshot.json`);
		if (!existsSync(snapshotFile)) {
			problems.push(`meta/${String(entry.idx).padStart(4, '0')}_snapshot.json is missing`);
			return;
		}
		const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8')) as FirebirdSnapshot;
		if (snapshot.dialect !== 'firebird') problems.push(`${entry.tag}: snapshot is not a drizzle-firebird snapshot`);
		else if (Number(snapshot.version) > Number(SNAPSHOT_VERSION)) {
			problems.push(`${entry.tag}: snapshot format ${snapshot.version} is newer than this drizzle-firebird reads (${SNAPSHOT_VERSION})`);
		}
		if (snapshot.prevId !== prevId) {
			problems.push(`${entry.tag}: snapshot follows ${snapshot.prevId}, not the previous migration's ${prevId} (migrations generated in parallel branches?)`);
		}
		prevId = snapshot.id;
	});
	let pending: string[] = [];
	if (!problems.length) {
		pending = diffSnapshots(readLatestSnapshot(out), await schemaSnapshot(config, base)).statements;
	}
	return { problems, pending };
}

export interface ExportResult {
	statements: string[];
	warnings: string[];
}

/** The whole schema as SQL: what a first migration would hold. */
export async function exportSql(config: FirebirdKitConfig, options: { base?: string } = {}): Promise<ExportResult> {
	return diffSnapshots(emptySnapshot(), await schemaSnapshot(config, options.base ?? process.cwd()));
}

export interface DropResult {
	/** The migration removed; undefined when there was none. */
	tag?: string;
	files: string[];
}

/**
 * Remove the latest migration: its SQL, its snapshot and its journal entry.
 * Only the latest, so the snapshot chain stays whole. A database it was
 * applied to keeps the changes and the row in the migrations table.
 */
export function drop(config: FirebirdKitConfig, options: { base?: string } = {}): DropResult {
	const out = outDir(config, options.base ?? process.cwd());
	const journal = readJournal(out);
	const last = journal.entries.pop();
	if (!last) return { files: [] };
	const files = [join(out, `${last.tag}.sql`), snapshotPath(out, last.idx)].filter((f) => existsSync(f));
	writeFileSync(journalPath(out), `${JSON.stringify(journal, null, 2)}\n`);
	for (const f of files) unlinkSync(f);
	return { tag: last.tag, files };
}

export interface UpResult {
	/** Snapshot files rewritten. */
	upgraded: string[];
}

/**
 * Rewrite the migrations folder's snapshots in the current format, so tools
 * that read them (and diffs in code review) see one shape. Snapshots already
 * current are left untouched; the SQL files never change.
 */
export function up(config: FirebirdKitConfig, options: { base?: string } = {}): UpResult {
	const out = outDir(config, options.base ?? process.cwd());
	const upgraded: string[] = [];
	for (const entry of readJournal(out).entries) {
		const file = snapshotPath(out, entry.idx);
		if (!existsSync(file)) continue;
		const text = readFileSync(file, 'utf8');
		const raw = JSON.parse(text) as Record<string, unknown>;
		const current = normalizeSnapshot(raw, file);
		// keep the key order of the file, with the new keys after it
		const updated = `${JSON.stringify({ ...raw, ...current }, null, 2)}\n`;
		if (updated !== text) {
			writeFileSync(file, updated);
			upgraded.push(file);
		}
	}
	return { upgraded };
}

/**
 * Serve drizzle-firebird studio for the config's database on 127.0.0.1 (port
 * 4983 unless given): browse tables and views, edit rows, run SQL. Open the
 * returned `url`, which carries the run's token; close() stops it.
 */
export async function studio(config: FirebirdKitConfig, options: { port?: number; host?: string } = {}): Promise<FirebirdStudio> {
	const db = await Firebird.attachAsync(connectionOptions(config));
	try {
		const running = await startStudio(db, { ...options, introspect: async () => (await introspectDatabase(config, db)).snapshot });
		return {
			...running,
			close: async () => {
				await running.close();
				await db.detachAsync();
			},
		};
	} catch (error) {
		await db.detachAsync();
		throw error;
	}
}
