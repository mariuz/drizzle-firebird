import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Firebird from 'node-firebird';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import {
	bigint,
	blob,
	boolean,
	char,
	check,
	date,
	decfloat,
	doublePrecision,
	firebirdSchema,
	firebirdTable,
	foreignKey,
	index,
	int128,
	integer,
	json,
	numeric,
	primaryKey,
	real,
	smallint,
	text,
	time,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
	varchar,
	drizzle,
	firebirdSequence,
	firebirdView,
	nextValue,
	firebirdTrigger,
	firebirdDomain,
	firebirdProcedure,
	firebirdFunction,
	firebirdPackage,
	callFunction,
	selectProcedure,
	sqlSecurity,
} from '../src/index.js';
import { generateSchemaSource } from '../src/kit/codegen.js';
import { diffSnapshots } from '../src/kit/diff.js';
import { check as checkMigrations, drop, exportSql, generate, losesData, push, readLatestSnapshot, up } from '../src/kit/index.js';
import { filterSnapshot, matcher } from '../src/kit/filter.js';
import { startStudio } from '../src/kit/studio.js';
import { request } from 'node:http';
import { readMigrations } from '../src/migrator.js';
import { introspect } from '../src/kit/introspect.js';
import { canonicalType, fromSchema, shortName, type FirebirdSnapshot } from '../src/kit/snapshot.js';
import { attachOrCreate, browser, connection } from './setup.js';

let attachment: Firebird.Database;
let major = 0;

beforeAll(async () => {
	attachment = await attachOrCreate({ ...connection, database: connection.database!.replace(/\.fdb$/, '-kit.fdb') });
	const [row] = (await attachment.queryAsync(`select rdb$get_context('SYSTEM', 'ENGINE_VERSION') as v from rdb$database`)) as { V: string }[];
	major = Number(row!.V.split('.')[0]);
});

const tmp = join(import.meta.dirname, '.tmp-kit');

afterAll(async () => {
	await attachment?.dropAsync().catch(() => attachment.detachAsync());
	rmSync(tmp, { recursive: true, force: true });
});

let modules = 0;
/** Write a generated schema module and import it (against the sources, not the build). */
async function load(source: string): Promise<Record<string, unknown>> {
	mkdirSync(tmp, { recursive: true });
	const file = join(tmp, `schema-${++modules}.ts`);
	writeFileSync(file, source.replace("from 'drizzle-firebird'", `from ${JSON.stringify(join(import.meta.dirname, '../src/index.js'))}`));
	return import(file);
}

const query = (text: string) => attachment.queryAsync(text) as Promise<Array<Record<string, unknown>>>;

async function apply(statements: string[]) {
	for (const statement of statements) {
		await attachment.queryAsync(statement).catch((error: Error) => {
			throw new Error(`${error.message}\n${statement}`);
		});
	}
}

/** The database's schemas without its objects: what a test's own objects are created from. */
const none = (s: FirebirdSnapshot): FirebirdSnapshot => ({ ...s, tables: {}, sequences: {}, views: {}, triggers: {}, procedures: {}, functions: {}, packages: {}, domains: {} });

/** Snapshots without the ids, for comparison. */
const structure = (s: FirebirdSnapshot) => ({
	schemas: [...s.schemas].sort(),
	tables: s.tables,
	sequences: s.sequences ?? {},
	// the columns introspection reports are for pull, not compared
	views: Object.fromEntries(Object.entries(s.views ?? {}).map(([k, { columns: _, ...v }]) => [k, v])),
	triggers: s.triggers ?? {},
	procedures: s.procedures ?? {},
	functions: s.functions ?? {},
	packages: s.packages ?? {},
	domains: s.domains ?? {},
});

function v1() {
	const authors = firebirdTable('authors', {
		id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
		name: varchar('name', { length: 50 }).notNull().unique(),
		email: varchar('email', { length: 120 }),
		active: boolean('active').notNull().default(true),
		score: numeric('score', { precision: 10, scale: 2 }).default('0.00'),
		bio: text('bio'),
		meta: json('meta'),
		createdAt: timestamp('created_at').notNull().default(sql`current_timestamp`),
		nameUpper: varchar('name_upper', { length: 50 }).generatedAlwaysAs(sql`upper("NAME")`),
	}, (t) => [
		index('authors_email_idx').on(t.email),
		index('authors_lower_email_idx').on(sql`lower(${t.email})`),
		check('authors_score_chk', sql`${t.score} >= 0`),
	]);
	const stars = firebirdDomain<string>('stars', { type: 'numeric(3, 1)', notNull: true, default: 5, check: sql`value between 0 and 10` });
	const tagText = firebirdDomain<string>('tag_text', { type: 'varchar(30)' });
	const books = firebirdTable('books', {
		id: integer('id').primaryKey().generatedByDefaultAsIdentity({ startWith: 100 }),
		authorId: integer('author_id').notNull().references(() => authors.id, { onDelete: 'cascade' }),
		title: varchar('title', { length: 200 }).notNull().default('untitled'),
		pages: smallint('pages'),
		sold: bigint('sold', { mode: 'number' }),
		price: real('price'),
		rating: doublePrecision('rating'),
		published: date('published'),
		readAt: time('read_at'),
		code: char('code', { length: 4 }),
		cover: blob('cover'),
		isbn: uuid('isbn'),
		stars: stars('stars'),
	}, (t) => [
		uniqueIndex('books_title_uq').on(t.authorId, t.title),
		index('books_pub_idx').on(t.published.desc()),
		index('books_upper_title_idx').on(sql`upper(${t.title}) desc`),
	]);
	const tags = firebirdTable('book_tags', {
		bookId: integer('book_id').notNull(),
		tag: tagText('tag').notNull(),
	}, (t) => [
		primaryKey({ columns: [t.bookId, t.tag] }),
		foreignKey({ columns: [t.bookId], foreignColumns: [books.id] }).onDelete('cascade'),
		unique('book_tags_tag_uq').on(t.tag),
	]);
	const bookIds = firebirdSequence('book_ids', { startWith: 1000, increment: 10 });
	const { authorNames, bookCounts, prolific } = views(authors, authors.bio);
	return { authors, books, tags, bookIds, authorNames, bookCounts, prolific, ...psqlObjects(authors, 'bio') };
}

/** A trigger and a procedure that use the column `bio` (renamed by the alter test), a function, and a view on the procedure. */
function psqlObjects(authors: any, bio: string) {
	const authorsBiu = firebirdTrigger('authors_biu', {
		table: authors,
		timing: 'before',
		events: ['update', 'insert'],
		position: 5,
		body: `begin\n  new.email = lower(new.email);\n  if (new.${bio} = '') then new.${bio} = null;\nend`,
	});
	const authorBios = firebirdProcedure('author_bios', {
		input: { min_id: { type: 'integer', default: 0 } },
		output: { id: 'integer', bio: 'blob sub_type text' },
		body: `begin\n  for select id, ${bio} from authors where id >= :min_id into :id, :bio do suspend;\nend;`,
	});
	const twice = firebirdFunction('twice', {
		input: { x: { type: 'integer', notNull: true } },
		returns: 'bigint',
		deterministic: true,
		body: 'begin return x * 2; end',
	});
	const bioIds = firebirdView('bio_ids', { id: integer('id') }).as(sql`select id from author_bios(0)`);
	return { authorsBiu, authorBios, twice, bioIds };
}

/** Views over authors (and over each other); `bio` is the column the alter test renames. */
function views(authors: any, bio: any) {
	const authorNames = firebirdView('author_names').as((qb) =>
		qb.select({ id: authors.id, name: authors.name, bio }).from(authors).where(eq(authors.active, true)),
	);
	const bookCounts = firebirdView('book_counts', { authorId: integer('author_id'), books: integer('books') }).as(
		sql`select author_id, count(*) as books from books group by author_id`,
	);
	const prolific = firebirdView('prolific_authors').as((qb) =>
		qb.select({ id: authorNames.id, name: authorNames.name }).from(authorNames).where(sql`${authorNames.id} > 0`),
	);
	return { authorNames, bookCounts, prolific };
}

describe('kit: snapshot from a schema', () => {
	it('spells types the way Firebird stores them', () => {
		expect(canonicalType('integer')).toBe('INTEGER');
		expect(canonicalType('numeric(10, 2)')).toBe('NUMERIC(10, 2)');
		expect(canonicalType('text')).toBe('BLOB SUB_TYPE TEXT');
		expect(canonicalType('char(16) character set octets')).toBe('CHAR(16) CHARACTER SET OCTETS');
		expect(canonicalType('timestamp with time zone')).toBe('TIMESTAMP WITH TIME ZONE');
		expect(() => canonicalType('varchar')).toThrow(/needs a length/);
		expect(() => canonicalType('uuid')).toThrow(/PostgreSQL type/);
		expect(() => canonicalType('integer[]')).toThrow(/PostgreSQL type/);
	});

	it('keeps generated names within 31 characters, stably', () => {
		expect(shortName('SHORT_NAME')).toBe('SHORT_NAME');
		const long = shortName('BOOK_TAGS_BOOK_ID_BOOKS_ID_FK_WITH_A_LONG_TAIL');
		expect(long).toHaveLength(31);
		expect(shortName('BOOK_TAGS_BOOK_ID_BOOKS_ID_FK_WITH_A_LONG_TAIL')).toBe(long);
	});

	it('names everything as the dialect quotes it', () => {
		const { tables } = fromSchema(v1());
		const authors = tables.AUTHORS!;
		expect(Object.keys(authors.columns)).toEqual(['ID', 'NAME', 'EMAIL', 'ACTIVE', 'SCORE', 'BIO', 'META', 'CREATED_AT', 'NAME_UPPER']);
		expect(authors.columns.ID).toEqual({ name: 'ID', type: 'INTEGER', notNull: true, identity: 'byDefault' });
		expect(authors.columns.ACTIVE!.default).toBe('TRUE');
		expect(authors.columns.CREATED_AT!.default).toBe('current_timestamp');
		expect(authors.primaryKey).toEqual({ name: 'AUTHORS_PKEY', columns: ['ID'] });
		expect(authors.checks.AUTHORS_SCORE_CHK!.value).toBe('"SCORE" >= 0');
		expect(tables.BOOKS!.indexes.BOOKS_PUB_IDX).toEqual({ name: 'BOOKS_PUB_IDX', columns: ['PUBLISHED'], unique: false, descending: true });
		expect(authors.columns.NAME_UPPER).toEqual({ name: 'NAME_UPPER', type: 'VARCHAR(50)', notNull: false, generated: 'upper("NAME")' });
		expect(authors.indexes.AUTHORS_LOWER_EMAIL_IDX).toEqual({ name: 'AUTHORS_LOWER_EMAIL_IDX', columns: [], expression: 'lower("EMAIL")', unique: false, descending: false });
		expect(tables.BOOKS!.indexes.BOOKS_UPPER_TITLE_IDX).toMatchObject({ expression: 'upper("TITLE")', descending: true });
		expect(tables.BOOKS!.columns.ID).toMatchObject({ identity: 'byDefault', identityStart: 100 });
		expect(Object.values(tables.BOOK_TAGS!.foreignKeys)[0]).toMatchObject({ columns: ['BOOK_ID'], tableTo: 'BOOKS', columnsTo: ['ID'], onDelete: 'cascade' });
	});
});

describe('kit: statements that lose data', () => {
	it('are the drops of tables, columns and sequences', () => {
		expect(
			[
				'DROP TABLE "USERS";',
				'DROP SEQUENCE "S"."SEQ";',
				'ALTER TABLE "S"."USERS" DROP "EMAIL";',
				'ALTER TABLE "USERS" DROP CONSTRAINT "USERS_EMAIL_UNIQUE";',
				'DROP VIEW "ACTIVE_USERS";',
				'DROP INDEX "USERS_NAME_IDX";',
				'ALTER TABLE "USERS" ALTER COLUMN "NAME" TYPE VARCHAR(60);',
			].filter(losesData),
		).toEqual(['DROP TABLE "USERS";', 'DROP SEQUENCE "S"."SEQ";', 'ALTER TABLE "S"."USERS" DROP "EMAIL";']);
	});
});

describe('kit: tablesFilter and schemaFilter', () => {
	it('matches globs case-insensitively, with ! to exclude', () => {
		const m = matcher(['users', 'audit_*', '!audit_tmp?']);
		expect(['USERS', 'AUDIT_LOG', 'audit_tmp1', 'ORDERS'].filter(m)).toEqual(['USERS', 'AUDIT_LOG']);
		expect(['A', 'LEGACY_X'].filter(matcher('!legacy_*'))).toEqual(['A']);
		expect(['A', 'B'].filter(matcher(undefined))).toEqual(['A', 'B']);
	});

	it('keeps the objects selected, and no schema that still holds others', () => {
		const t = (name: string, schema?: string) => ({ name, ...(schema ? { schema } : {}), columns: {}, uniques: {}, foreignKeys: {}, indexes: {}, checks: {} });
		const snapshot: FirebirdSnapshot = {
			version: '1',
			dialect: 'firebird',
			id: 'x',
			prevId: '',
			schemas: ['SALES', 'OLD', 'EMPTY'],
			tables: { USERS: t('USERS'), LEGACY: t('LEGACY'), 'SALES.ORDERS': t('ORDERS', 'SALES'), 'OLD.LEGACY_ORDERS': t('LEGACY_ORDERS', 'OLD') },
			views: { LEGACY_VIEW: { name: 'LEGACY_VIEW', definition: 'select 1 from rdb$database' } },
			sequences: { SEQ: { name: 'SEQ' } },
		};
		const byName = filterSnapshot(snapshot, { tablesFilter: '!legacy*' });
		expect(Object.keys(byName.tables)).toEqual(['USERS', 'SALES.ORDERS']);
		expect(byName.views).toEqual({});
		expect(byName.sequences).toEqual({ SEQ: { name: 'SEQ' } });
		expect(byName.schemas).toEqual(['SALES', 'EMPTY']);
		const bySchema = filterSnapshot(snapshot, { schemaFilter: ['sales'] });
		expect(Object.keys(bySchema.tables)).toEqual(['SALES.ORDERS']);
		expect(bySchema.schemas).toEqual(['SALES']);
		expect(filterSnapshot(snapshot, {})).toBe(snapshot);
	});
});

describe('kit: generate, apply, introspect', () => {
	it('round-trips a schema through the database', async (ctx) => {
		if (browser) ctx.skip(); // DDL in the browser adapter works too, but the suite runs on servers and node-firebird wasm
		const next = fromSchema(v1());
		const { statements } = diffSnapshots(fromSchema({}), next);
		await apply(statements);
		const { snapshot, warnings } = await introspect(query, { exclude: [] });
		expect(warnings).toEqual([]);
		expect(structure(snapshot)).toEqual(structure(next));
		// nothing left to do
		expect(diffSnapshots(snapshot, next).statements).toEqual([]);

		// the views and the sequence at run time
		const { authors, authorNames, prolific, bookIds } = v1();
		const db = drizzle(attachment);
		await db.insert(authors).values([{ name: 'ann', active: true }, { name: 'bob', active: false }]);
		expect(await db.select().from(authorNames)).toEqual([{ id: 1, name: 'ann', bio: null }]);
		expect(await db.select({ name: prolific.name }).from(prolific)).toEqual([{ name: 'ann' }]);
		const first = (await db.execute(sql`select ${nextValue(bookIds)} as v from rdb$database`)).rows[0] as { V: number };
		expect(first.V).toBe(major >= 4 ? 1000 : 1010); // Firebird 3 starts after START WITH

		// the trigger, procedure and function at run time
		const { authorBios, twice, bioIds } = v1();
		await db.update(authors).set({ email: 'ANN@X.ORG', bio: '' });
		expect(await db.select({ email: authors.email, bio: authors.bio }).from(authors).where(eq(authors.name, 'ann'))).toEqual([{ email: 'ann@x.org', bio: null }]);
		expect((await db.execute(selectProcedure(authorBios, 0))).rows.map((r) => (r as { ID: number }).ID).sort()).toEqual([1, 2]);
		expect(await db.select().from(bioIds)).toHaveLength(2);
		expect((await db.execute(sql`select ${callFunction(twice, 21)} as d from rdb$database`)).rows).toEqual([{ D: 42 }]);
		await db.delete(authors);
	});

	it('pulls the database into a schema module that reads back the same', async (ctx) => {
		if (browser) ctx.skip();
		const { snapshot } = await introspect(query);
		const { source, warnings } = generateSchemaSource(snapshot);
		expect(warnings).toEqual([]);
		expect(source).toContain("export const authors = firebirdTable('authors', {");
		expect(source).toContain("id: integer('id').primaryKey().generatedByDefaultAsIdentity(),");
		expect(source).toContain("active: boolean('active').notNull().default(true),");
		expect(source).toContain("nameUpper: varchar('name_upper', { length: 50 }).generatedAlwaysAs(sql`upper(\"NAME\")`),");
		expect(source).toContain("index('books_upper_title_idx').on(sql`UPPER(\"TITLE\") desc`)".replace('UPPER', 'upper'));
		expect(source).toContain('generatedByDefaultAsIdentity({ startWith: 100 })');
		expect(source).toContain("foreignKey({ name: 'books_author_id_authors_id_fk', columns: [t.authorId], foreignColumns: [authors.id] }).onDelete('cascade')");
		expect(source).toContain(
			"export const authorsBiu = firebirdTrigger('authors_biu', {\n\ttable: authors,\n\ttiming: 'before',\n\tevents: ['insert', 'update'],\n\tposition: 5,",
		);
		expect(source).toContain("input: { minId: { type: 'integer', default: 0 } },".replace('minId', 'min_id'));
		expect(source).toContain("output: { id: 'integer', bio: 'blob sub_type text' },");
		expect(source).toContain("export const stars = firebirdDomain('stars', { type: 'numeric(3, 1)', notNull: true, default: 5, check: sql`value between 0 and 10` });");
		expect(source).toContain("\tstars: stars('stars'),");
		expect(source).toContain("\ttag: tagText('tag').notNull(),");
		expect(source).toContain("input: { x: { type: 'integer', notNull: true } },\n\treturns: 'bigint',\n\tdeterministic: true,\n\tbody: `begin return x * 2; end`,");
		const pulled = fromSchema(await load(source));
		expect(structure(pulled)).toEqual(structure(snapshot));
	});

	it('alters columns, constraints and indexes to match a changed schema', async (ctx) => {
		if (browser) ctx.skip();
		const { authors, books } = v1();
		const authors2 = firebirdTable('authors', {
			id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
			name: varchar('name', { length: 80 }).notNull().unique(), // longer
			email: varchar('email', { length: 120 }).notNull().default(''), // not null + default
			active: boolean('active').notNull().default(false), // other default
			score: numeric('score', { precision: 10, scale: 2 }), // default dropped
			biography: text('biography'), // renamed from bio
			meta: json('meta'),
			createdAt: timestamp('created_at').notNull().default(sql`current_timestamp`),
			nameUpper: varchar('name_upper', { length: 80 }).generatedAlwaysAs(sql`upper(trim("NAME"))`), // type + expression
			country: char('country', { length: 2 }), // added
			initials: varchar('initials', { length: 2 }).generatedAlwaysAs(sql`substring("NAME" from 1 for 2)`), // added, computed
		}, (t) => [
			index('authors_country_idx').on(t.country),
			index('authors_lower_email_idx').on(sql`upper(${t.email})`), // other expression
			check('authors_score_chk', sql`${t.score} >= 1`),
		]);
		await attachment.queryAsync(`insert into authors (name, email, bio) values ('ann', 'ann@example.com', 'kept across the rename')`);
		const prev = await introspect(query);
		const bookIds = firebirdSequence('book_ids', { startWith: 1000, increment: 20 }); // other increment
		const next = fromSchema({ authors: authors2, books, bookIds, ...views(authors2, authors2.biography), ...psqlObjects(authors2, 'biography') });
		const { statements, warnings } = diffSnapshots(prev.snapshot, next, { renames: [{ table: 'AUTHORS', from: 'BIO', to: 'BIOGRAPHY' }] });
		expect(warnings.join('\n')).toMatch(/Drops tables BOOK_TAGS/);
		// views on AUTHORS are rebuilt around the rename, readers first; BOOK_COUNTS is left alone
		expect(statements.filter((x) => x.startsWith('DROP VIEW'))).toEqual(['DROP VIEW "PROLIFIC_AUTHORS";', 'DROP VIEW "AUTHOR_NAMES";']);
		expect(statements.filter((x) => x.startsWith('CREATE VIEW')).map((x) => x.split(' ')[2])).toEqual(['"AUTHOR_NAMES"', '"PROLIFIC_AUTHORS"']);
		expect(statements).toContain('ALTER SEQUENCE "BOOK_IDS" INCREMENT BY 20;');
		// TAG_TEXT goes once BOOK_TAGS, its only user, is dropped
		expect(statements.indexOf('DROP DOMAIN "TAG_TEXT";')).toBeGreaterThan(statements.indexOf('DROP TABLE "BOOK_TAGS";'));
		// the trigger and the procedure use BIO: dropped / emptied before the rename, rebuilt after it
		const at = (prefix: string) => statements.findIndex((x) => x.startsWith(prefix));
		const rename = at('ALTER TABLE "AUTHORS" ALTER COLUMN "BIO"');
		expect(at('DROP TRIGGER "AUTHORS_BIU"')).toBeLessThan(rename);
		expect(statements[at('CREATE OR ALTER PROCEDURE "AUTHOR_BIOS"')]).toMatch(/AS\nBEGIN\n {2}SUSPEND;\nEND;$/);
		expect(at('CREATE OR ALTER PROCEDURE "AUTHOR_BIOS"')).toBeLessThan(rename);
		expect(statements.map((x) => x.startsWith('CREATE OR ALTER PROCEDURE "AUTHOR_BIOS"')).lastIndexOf(true)).toBeGreaterThan(rename);
		expect(at('CREATE TRIGGER "AUTHORS_BIU"')).toBeGreaterThan(rename);
		expect(statements.some((x) => /FUNCTION "TWICE"/.test(x))).toBe(false);
		expect(warnings.join('\n')).not.toMatch(/drop \+ add/);
		expect(statements).toContain('ALTER TABLE "AUTHORS" ALTER COLUMN "BIO" TO "BIOGRAPHY";');
		expect(statements).toContain('ALTER TABLE "AUTHORS" ALTER COLUMN "NAME_UPPER" TYPE VARCHAR(80) COMPUTED BY (upper(trim("NAME")));');
		await apply(statements);
		const [row] = await query(`select biography, initials from authors`);
		expect(row).toEqual({ BIOGRAPHY: 'kept across the rename', INITIALS: 'an' });
		const after = await introspect(query);
		expect(structure(after.snapshot)).toEqual(structure(next));
		void authors;
	});

	it('creates, alters and drops domains, and moves columns onto and off them', async (ctx) => {
		if (browser) ctx.skip();
		const amount1 = firebirdDomain('dm_amount', { type: 'numeric(9, 2)', default: 0, check: sql`value >= 0` });
		const amount2 = firebirdDomain('dm_amount', { type: 'numeric(12, 2)', notNull: true, check: sql`value >= -1` }); // wider, no default, NOT NULL, other check
		const code = firebirdDomain('dm_code', { type: 'varchar(8)' });
		const items1 = firebirdTable('dm_items', {
			id: integer('id').primaryKey(),
			amount: amount1('amount'),
			code: varchar('code', { length: 8 }),
			note: code('note').default('n/a'),
		}, (t) => [index('dm_items_amount_idx').on(t.amount)]);
		const items2 = firebirdTable('dm_items', {
			id: integer('id').primaryKey(),
			amount: amount2('amount'),
			code: code('code').notNull(), // onto the domain
			note: varchar('note', { length: 8 }).default('n/a'), // off it
		}, (t) => [index('dm_items_amount_idx').on(t.amount)]);
		const base = (await introspect(query)).snapshot;
		const merge = (e: FirebirdSnapshot): FirebirdSnapshot => ({ ...base, tables: { ...base.tables, ...e.tables }, domains: { ...base.domains, ...e.domains } });
		const only = (s: FirebirdSnapshot) => ({ table: s.tables.DM_ITEMS, amount: s.domains!.DM_AMOUNT, code: s.domains!.DM_CODE });

		const first = fromSchema({ items1 });
		const created = diffSnapshots(base, merge(first)).statements;
		expect(created[0]).toBe('CREATE DOMAIN "DM_AMOUNT" AS NUMERIC(9, 2) DEFAULT 0 CHECK (value >= 0);');
		expect(created).toContain('CREATE TABLE "DM_ITEMS" (\n\t"ID" INTEGER NOT NULL,\n\t"AMOUNT" "DM_AMOUNT",\n\t"CODE" VARCHAR(8),\n\t"NOTE" "DM_CODE" DEFAULT \'n/a\',\n\tCONSTRAINT "DM_ITEMS_PKEY" PRIMARY KEY ("ID")\n);');
		await apply(created);
		expect(only((await introspect(query)).snapshot)).toEqual(only(first));
		await query(`insert into dm_items (id, code) values (1, 'abc')`);
		expect(await query('select amount, note from dm_items')).toEqual([{ AMOUNT: 0, NOTE: 'n/a' }]);

		const second = fromSchema({ items2 });
		const { statements } = diffSnapshots((await introspect(query)).snapshot, merge(second));
		expect(statements).toEqual(
			expect.arrayContaining([
				'ALTER DOMAIN "DM_AMOUNT" TYPE NUMERIC(12, 2);',
				'ALTER DOMAIN "DM_AMOUNT" DROP DEFAULT;',
				'ALTER DOMAIN "DM_AMOUNT" SET NOT NULL;',
				'ALTER DOMAIN "DM_AMOUNT" DROP CONSTRAINT;',
				'ALTER DOMAIN "DM_AMOUNT" ADD CHECK (value >= -1);',
				'ALTER TABLE "DM_ITEMS" ALTER COLUMN "CODE" TYPE "DM_CODE";',
				'ALTER TABLE "DM_ITEMS" ALTER COLUMN "NOTE" TYPE VARCHAR(8);',
			]),
		);
		// the index on AMOUNT is rebuilt around the domain's type change
		expect(statements.indexOf('DROP INDEX "DM_ITEMS_AMOUNT_IDX";')).toBeLessThan(statements.indexOf('ALTER DOMAIN "DM_AMOUNT" TYPE NUMERIC(12, 2);'));
		await apply(statements);
		expect(only((await introspect(query)).snapshot)).toEqual(only(second));
		expect(await query('select amount, code, note from dm_items')).toEqual([{ AMOUNT: 0, CODE: 'abc', NOTE: 'n/a' }]);

		await apply(diffSnapshots((await introspect(query)).snapshot, base).statements);
		const after = (await introspect(query)).snapshot;
		expect([after.tables.DM_ITEMS, after.domains!.DM_AMOUNT, after.domains!.DM_CODE]).toEqual([undefined, undefined, undefined]);
	});

	it('drops triggers, procedures, functions and views that use each other', async (ctx) => {
		if (browser) ctx.skip();
		const items = firebirdTable('psql_items', { id: integer('id').primaryKey(), qty: integer('qty') });
		const fn = firebirdFunction('psql_double', { input: { x: 'integer' }, returns: 'integer', body: 'begin return x * 2; end' });
		const base = firebirdProcedure('psql_base', { output: { id: 'integer' }, body: 'begin for select id from psql_items into :id do suspend; end' });
		const caller = firebirdProcedure('psql_caller', { output: { id: 'integer' }, body: 'begin for select id from psql_base into :id do suspend; end' });
		const view = firebirdView('psql_view', { id: integer('id') }).as(sql`select id from psql_base`);
		const trigger = firebirdTrigger('psql_items_bi', { table: items, timing: 'before', events: 'insert', body: 'begin new.qty = psql_double(new.qty); end' });
		const before = await introspect(query);
		const extra = fromSchema({ items, fn, base, caller, view, trigger });
		const merge = (s: FirebirdSnapshot, e: FirebirdSnapshot): FirebirdSnapshot => ({
			...s,
			tables: { ...s.tables, ...e.tables },
			views: { ...s.views, ...e.views },
			triggers: { ...s.triggers, ...e.triggers },
			procedures: { ...s.procedures, ...e.procedures },
			functions: { ...s.functions, ...e.functions },
		});
		const created = diffSnapshots(before.snapshot, merge(before.snapshot, extra)).statements;
		// PSQL_CALLER and the view read PSQL_BASE: it is declared (empty) first, its body comes after the view
		expect(created.filter((x) => /PSQL_BASE"\n/.test(x)).map((x) => x.split('\n')[0])).toEqual([
			'CREATE PROCEDURE "PSQL_BASE"',
			'CREATE OR ALTER PROCEDURE "PSQL_BASE"',
		]);
		await apply(created);
		await query('insert into psql_items (id, qty) values (1, 21)');
		expect(await query('select qty from psql_items')).toEqual([{ QTY: 42 }]);

		const { statements, warnings } = diffSnapshots((await introspect(query)).snapshot, before.snapshot);
		expect(warnings.join('\n')).toMatch(/Drops procedure PSQL_BASE, procedure PSQL_CALLER, function PSQL_DOUBLE|Drops .*PSQL_DOUBLE/);
		await apply(statements);
		const after = await introspect(query);
		expect(Object.keys(after.snapshot.procedures!).filter((k) => k.startsWith('PSQL'))).toEqual([]);
		expect(Object.keys(after.snapshot.functions!).filter((k) => k.startsWith('PSQL'))).toEqual([]);
		expect(after.snapshot.tables.PSQL_ITEMS).toBeUndefined();
	});

	it('creates, changes and drops packages, and the PSQL around them', async (ctx) => {
		if (browser) ctx.skip();
		const items = (columns: 'qty' | 'amount') =>
			firebirdTable('pkg_items', { id: integer('id').primaryKey(), ...(columns === 'qty' ? { qty: integer('qty') } : { amount: integer('amount') }) });
		const header = (extra = '') => `begin\n  procedure total returns (n integer);\n  function twice(x integer) returns integer;${extra}\nend`;
		const body = (column: string, factor = 2, extra = '') =>
			`begin\n  procedure total returns (n integer) as begin select sum(${column}) from pkg_items into n; suspend; end\n  function twice(x integer) returns integer as begin return x * ${factor}; end${extra}\nend`;
		const util = (h: string, b?: string) => firebirdPackage('pkg_util', { header: h, ...(b !== undefined ? { body: b } : {}) });
		const caller = firebirdProcedure('pkg_caller', { output: { n: 'integer' }, body: 'begin select n from pkg_util.total into n; suspend; end' });
		const view = firebirdView('pkg_view', { d: integer('d') }).as(sql`select pkg_util.twice(id) as d from pkg_items`);
		const before = await introspect(query);
		const merge = (e: FirebirdSnapshot): FirebirdSnapshot => ({
			...before.snapshot,
			tables: { ...before.snapshot.tables, ...e.tables },
			views: { ...before.snapshot.views, ...e.views },
			procedures: { ...before.snapshot.procedures, ...e.procedures },
			packages: { ...before.snapshot.packages, ...e.packages },
		});
		const step = async (schema: Record<string, unknown>) => {
			const next = merge(fromSchema(schema));
			const { statements } = diffSnapshots((await introspect(query)).snapshot, next);
			await apply(statements);
			const read = await introspect(query);
			expect(structure(read.snapshot)).toEqual(structure(next));
			expect(diffSnapshots(read.snapshot, next).statements).toEqual([]);
			return statements;
		};

		// created: the header before the view, the body before the procedure that calls it
		// (a procedure compiled while the package has no body fails later with "Statement format outdated")
		const created = await step({ items: items('qty'), pkg: util(header(), body('qty')), caller, view });
		const first = (x: string) => x.split('\n')[0]!;
		expect(created.map(first).filter((x) => /PKG_UTIL|PKG_VIEW|PKG_CALLER/.test(x))).toEqual([
			'CREATE PACKAGE "PKG_UTIL"',
			'CREATE VIEW "PKG_VIEW" AS',
			'CREATE PACKAGE BODY "PKG_UTIL"',
			'CREATE PROCEDURE "PKG_CALLER"',
		]);
		expect((await query('select * from pkg_caller')).length).toBe(1);
		await query('insert into pkg_items (id, qty) values (1, 20)');
		await query('insert into pkg_items (id, qty) values (2, 22)');
		const db = drizzle(attachment);
		const pkg = util(header());
		expect((await db.execute(selectProcedure(pkg.procedure('total')))).rows).toEqual([{ N: 42 }]);
		expect((await db.execute(sql`select ${callFunction(pkg.function('twice'), 21)} as d from rdb$database`)).rows).toEqual([{ D: 42 }]);

		// a new body
		const recreated = await step({ items: items('qty'), pkg: util(header(), body('qty', 3)), caller, view });
		expect(recreated.map(first)).toEqual(['RECREATE PACKAGE BODY "PKG_UTIL"']);
		// a new header: altered, then its body again
		const extra = '\n  function three returns integer as begin return 3; end';
		const altered = await step({ items: items('qty'), pkg: util(header('\n  function three returns integer;'), body('qty', 3, extra)), caller, view });
		expect(altered.map(first)).toEqual(['ALTER PACKAGE "PKG_UTIL"', 'RECREATE PACKAGE BODY "PKG_UTIL"']);
		expect((await db.execute(sql`select ${callFunction(pkg.function('three'))} as t from rdb$database`)).rows).toEqual([{ T: 3 }]);
		// the body uses a column that is renamed: dropped first, created last
		const renamed = diffSnapshots((await introspect(query)).snapshot, merge(fromSchema({ items: items('amount'), pkg: util(header(), body('amount')), caller, view })), {
			renames: [{ table: 'PKG_ITEMS', from: 'QTY', to: 'AMOUNT' }],
		}).statements;
		// (the view reads PKG_ITEMS: rebuilt too)
		expect(renamed.map(first)).toEqual([
			'DROP PACKAGE BODY "PKG_UTIL";',
			'DROP VIEW "PKG_VIEW";',
			'ALTER TABLE "PKG_ITEMS" ALTER COLUMN "QTY" TO "AMOUNT";',
			'ALTER PACKAGE "PKG_UTIL"',
			'CREATE VIEW "PKG_VIEW" AS',
			'CREATE PACKAGE BODY "PKG_UTIL"',
		]);
		await apply(renamed);
		expect((await db.execute(selectProcedure(caller))).rows).toEqual([{ N: 42 }]);

		// pulled back as firebirdPackage()
		const { source } = generateSchemaSource((await introspect(query)).snapshot);
		expect(source).toContain("export const pkgUtil = firebirdPackage('pkg_util', {");
		const pulled = await load(source);
		expect(fromSchema(pulled).packages!.PKG_UTIL).toEqual((await introspect(query)).snapshot.packages!.PKG_UTIL);

		// dropped with the view and the procedure that use it
		const { statements, warnings } = diffSnapshots((await introspect(query)).snapshot, before.snapshot);
		expect(warnings.join('\n')).toMatch(/Drops package PKG_UTIL/);
		await apply(statements);
		const after = await introspect(query);
		expect(after.snapshot.packages!.PKG_UTIL).toBeUndefined();
		expect(after.snapshot.tables.PKG_ITEMS).toBeUndefined();
	});

	it('sets, changes and clears SQL SECURITY on tables, routines, packages and triggers (Firebird 4+)', async (ctx) => {
		if (browser || major < 4) ctx.skip();
		type Security = 'definer' | 'invoker' | undefined;
		const schema = (security: Security) => {
			const o = security ? { sqlSecurity: security } : {};
			const items = firebirdTable('sec_items', { id: integer('id').primaryKey(), qty: integer('qty') }, () => (security ? [sqlSecurity(security)] : []));
			return {
				items,
				proc: firebirdProcedure('sec_proc', { output: { n: 'integer' }, ...o, body: 'begin n = 1; suspend; end' }),
				fn: firebirdFunction('sec_fn', { input: { x: 'integer' }, returns: 'integer', deterministic: true, ...o, body: 'begin return x; end' }),
				pkg: firebirdPackage('sec_pkg', {
					...o,
					header: 'begin\n  function one returns integer;\nend',
					body: 'begin\n  function one returns integer as begin return 1; end\nend',
				}),
				trigger: firebirdTrigger('sec_items_bi', { table: items, timing: 'before', events: 'insert', ...o, body: 'begin new.qty = coalesce(new.qty, 0); end' }),
			};
		};
		const before = await introspect(query);
		const merge = (e: FirebirdSnapshot): FirebirdSnapshot => ({
			...before.snapshot,
			tables: { ...before.snapshot.tables, ...e.tables },
			triggers: { ...before.snapshot.triggers, ...e.triggers },
			procedures: { ...before.snapshot.procedures, ...e.procedures },
			functions: { ...before.snapshot.functions, ...e.functions },
			packages: { ...before.snapshot.packages, ...e.packages },
		});
		const read = async () => {
			const { snapshot } = await introspect(query);
			return [snapshot.tables.SEC_ITEMS, snapshot.procedures!.SEC_PROC, snapshot.functions!.SEC_FN, snapshot.packages!.SEC_PKG, snapshot.triggers!.SEC_ITEMS_BI].map(
				(o) => o?.sqlSecurity,
			);
		};
		const step = async (security: Security) => {
			const next = merge(fromSchema(schema(security)));
			const { statements } = diffSnapshots((await introspect(query)).snapshot, next);
			await apply(statements);
			expect(await read()).toEqual([security, security, security, security, security]);
			expect(diffSnapshots((await introspect(query)).snapshot, next).statements).toEqual([]);
			return statements;
		};

		const created = await step('definer');
		expect(created.filter((x) => x.includes('\nSQL SECURITY DEFINER\nAS\n')).map((x) => x.split('\n')[0]).sort()).toEqual([
			'CREATE FUNCTION "SEC_FN" ("X" INTEGER)',
			'CREATE PACKAGE "SEC_PKG"',
			'CREATE PROCEDURE "SEC_PROC"',
			'CREATE TRIGGER "SEC_ITEMS_BI" FOR "SEC_ITEMS"',
		]);
		expect(created.find((x) => x.startsWith('CREATE TABLE "SEC_ITEMS"'))).toMatch(/\n\) SQL SECURITY DEFINER;$/);
		const db = drizzle(attachment);
		expect((await db.execute(sql`select ${callFunction(firebirdPackage('sec_pkg', { header: '' }).function('one'))} as d from rdb$database`)).rows).toEqual([{ D: 1 }]);
		expect(await step('invoker')).toContain('ALTER TABLE "SEC_ITEMS" ALTER SQL SECURITY INVOKER;');
		// cleared: CREATE OR ALTER resets routines and packages, a trigger needs DROP SQL SECURITY
		const cleared = await step(undefined);
		expect(cleared).toContain('ALTER TRIGGER "SEC_ITEMS_BI" DROP SQL SECURITY;');
		expect(cleared).toContain('ALTER TABLE "SEC_ITEMS" DROP SQL SECURITY;');
		await step('definer');

		// pulled back
		const { source } = generateSchemaSource((await introspect(query)).snapshot);
		expect(source.match(/sqlSecurity: 'definer'/g)?.length).toBeGreaterThanOrEqual(4);
		expect(source).toContain("sqlSecurity('definer')");
		const pulled = fromSchema(await load(source));
		const now = (await introspect(query)).snapshot;
		expect(pulled.tables.SEC_ITEMS!.sqlSecurity).toBe('definer');
		expect([pulled.procedures!.SEC_PROC, pulled.functions!.SEC_FN, pulled.packages!.SEC_PKG, pulled.triggers!.SEC_ITEMS_BI]).toEqual([
			now.procedures!.SEC_PROC,
			now.functions!.SEC_FN,
			now.packages!.SEC_PKG,
			now.triggers!.SEC_ITEMS_BI,
		]);

		await apply(diffSnapshots(now, before.snapshot).statements);
		expect((await introspect(query)).snapshot.tables.SEC_ITEMS).toBeUndefined();
	});

	it('rejects an unknown sqlSecurity, and two on one table', () => {
		expect(() => fromSchema({ p: firebirdProcedure('p', { sqlSecurity: 'owner' as never, body: 'begin end' }) })).toThrow(/sqlSecurity must be 'definer' or 'invoker'/);
		const twice = firebirdTable('t', { id: integer('id') }, () => [sqlSecurity('definer'), sqlSecurity('invoker')]);
		expect(() => fromSchema({ twice })).toThrow(/more than one sqlSecurity/);
	});

	it('reads legacy UDFs as declarations, and pull writes them as a comment', async (ctx) => {
		if (browser) ctx.skip();
		const declared = [
			`declare external function udf_abs double precision returns double precision by value entry_point 'IB_UDF_abs' module_name 'ib_udf'`,
			`declare external function udf_substr cstring(255), smallint, smallint returns cstring(255) free_it entry_point 'IB_UDF_substr' module_name 'ib_udf'`,
			`declare external function udf_right varchar(100) by descriptor, smallint, varchar(100) returns parameter 3 entry_point 'right' module_name 'fbudf'`,
			`declare external function udf_nvl integer null, integer returns integer by descriptor entry_point 'iNvl' module_name 'fbudf'`,
		];
		const names = ['UDF_ABS', 'UDF_NVL', 'UDF_RIGHT', 'UDF_SUBSTR'];
		const dropAll = () => apply(names.map((n) => `DROP EXTERNAL FUNCTION "${n}";`));
		const read = async () => {
			const { externalFunctions, warnings, snapshot } = await introspect(query);
			expect(Object.keys(snapshot.functions!).filter((k) => k.startsWith('UDF_'))).toEqual([]); // not managed
			return { mine: externalFunctions.filter((d) => /"UDF_/.test(d)), warnings: warnings.filter((w) => w.includes('UDF_')) };
		};
		await apply(declared);
		try {
			const first = await read();
			expect(first.mine.map((d) => d.split('\n')[0])).toEqual(names.map((n) => `DECLARE EXTERNAL FUNCTION "${n}"`));
			const byName = (n: string) => first.mine.find((d) => d.includes(`"${n}"`))!;
			expect(byName('UDF_ABS')).toMatch(/\n  DOUBLE PRECISION\n  RETURNS DOUBLE PRECISION BY VALUE\n  ENTRY_POINT 'IB_UDF_abs' MODULE_NAME 'ib_udf';$/);
			expect(byName('UDF_SUBSTR')).toMatch(/CSTRING\(255\)[^\n]*,\n  SMALLINT,\n  SMALLINT\n  RETURNS CSTRING\(255\)[^\n]* FREE_IT\n/);
			expect(byName('UDF_RIGHT')).toMatch(/VARCHAR\(100\)[^\n]* BY DESCRIPTOR,\n  SMALLINT,\n  VARCHAR\(100\)[^\n]*\n  RETURNS PARAMETER 3\n/);
			expect(byName('UDF_NVL')).toMatch(/\n  INTEGER NULL,\n  INTEGER\n  RETURNS INTEGER BY DESCRIPTOR\n/);
			expect(first.warnings).toHaveLength(4);
			// the declarations read back declare the same functions
			await dropAll();
			await apply(first.mine);
			expect((await read()).mine).toEqual(first.mine);
			// pull writes them as a comment; the module still loads
			const { snapshot, externalFunctions } = await introspect(query);
			const { source } = generateSchemaSource(snapshot, { externalFunctions });
			expect(source).toContain(' * Legacy UDFs in the database.');
			expect(source).toContain(` * DECLARE EXTERNAL FUNCTION "UDF_ABS"\n *   DOUBLE PRECISION\n *   RETURNS DOUBLE PRECISION BY VALUE\n`);
			await load(source);
		} finally {
			await dropAll().catch(() => undefined);
		}
	});

	it('renames columns used by keys, foreign keys, checks and computed columns', async (ctx) => {
		if (browser) ctx.skip();
		const tables = (names: { id: string; code: string; k: string; parentId: string }) => {
			const parent = firebirdTable('rn_parent', {
				id: integer(names.id).primaryKey(),
				code: varchar(names.code, { length: 10 }).unique('rn_parent_code_uq'),
				k: integer(names.k),
				label: varchar('label', { length: 10 }).generatedAlwaysAs(sql.raw(`upper("${names.code.toUpperCase()}")`)),
			}, (t) => [check('rn_parent_k_chk', sql`${t.k} > 0`), index('rn_parent_code_idx').on(t.code)]);
			const child = firebirdTable('rn_child', {
				id: integer('id').primaryKey(),
				parentId: integer(names.parentId),
			}, (t) => [foreignKey({ name: 'rn_child_parent_fk', columns: [t.parentId], foreignColumns: [parent.id] })]);
			return fromSchema({ parent, child });
		};
		const only = (snap: FirebirdSnapshot) => ({ RN_PARENT: snap.tables.RN_PARENT, RN_CHILD: snap.tables.RN_CHILD });
		const before = tables({ id: 'id', code: 'code', k: 'k', parentId: 'parent_id' });
		const after = tables({ id: 'pid', code: 'ref', k: 'k2', parentId: 'parent_ref' });
		const base = await introspect(query);
		await apply(diffSnapshots(none(base.snapshot), before).statements);
		await apply([`insert into rn_parent (id, code, k) values (1, 'abc', 5)`, `insert into rn_child (id, parent_id) values (10, 1)`]);
		const renames = [
			{ table: 'RN_PARENT', from: 'ID', to: 'PID' },
			{ table: 'RN_PARENT', from: 'CODE', to: 'REF' },
			{ table: 'RN_PARENT', from: 'K', to: 'K2' },
			{ table: 'RN_CHILD', from: 'PARENT_ID', to: 'PARENT_REF' },
		];
		const { statements, warnings } = diffSnapshots(before, after, { renames });
		expect(warnings).toEqual([]);
		expect(statements.filter((x) => /DROP "|ADD "/.test(x))).toEqual([
			'ALTER TABLE "RN_PARENT" DROP "LABEL";',
			'ALTER TABLE "RN_PARENT" ADD "LABEL" VARCHAR(10) GENERATED ALWAYS AS (upper("REF"));',
		]);
		await apply(statements);
		expect(only((await introspect(query)).snapshot)).toEqual(only(after));
		expect(await query('select r.pid, r.ref, r.k2, r.label, c.parent_ref from rn_parent r join rn_child c on c.parent_ref = r.pid')).toEqual([
			{ PID: 1, REF: 'abc', K2: 5, LABEL: 'ABC', PARENT_REF: 1 },
		]);
		await apply(['DROP TABLE "RN_CHILD";', 'DROP TABLE "RN_PARENT";']);
	});

	it('changes identity columns (Firebird 4+)', async (ctx) => {
		if (browser || major < 4) ctx.skip();
		const counters = (identity: (c: any) => any) => fromSchema({ t: firebirdTable('counters', { id: identity(integer('id')), n: integer('n') }) });
		const base = await introspect(query);
		const only = (s: FirebirdSnapshot) => ({ ...none(s), tables: { COUNTERS: s.tables.COUNTERS! } });
		const steps = [
			counters((c) => c.generatedByDefaultAsIdentity({ increment: 5 })),
			counters((c) => c.generatedAlwaysAsIdentity({ increment: 2 })),
			counters((c) => c.notNull()),
		];
		let prev: FirebirdSnapshot = none(base.snapshot);
		for (const next of steps) {
			const { statements } = diffSnapshots(prev, next);
			await apply(statements);
			const after = only((await introspect(query)).snapshot);
			expect(after.tables).toEqual(next.tables);
			prev = after;
		}
		expect(diffSnapshots(steps[0]!, steps[1]!).statements).toEqual([
			'ALTER TABLE "COUNTERS" ALTER COLUMN "ID" SET GENERATED ALWAYS;',
			'ALTER TABLE "COUNTERS" ALTER COLUMN "ID" SET INCREMENT BY 2;',
		]);
		await apply(['DROP TABLE "COUNTERS";']);
	});

	it('creates and reads tables in Firebird 6 schemas', async (ctx) => {
		if (browser || major < 6) ctx.skip();
		const sales = firebirdSchema('sales');
		const customers = sales.table('customers', { id: integer('id').primaryKey(), name: varchar('name', { length: 40 }).notNull() });
		const orders = sales.table('orders', {
			id: integer('id').primaryKey(),
			customerId: integer('customer_id').references(() => customers.id),
			total: decfloat('total'),
			big: int128('big'),
			at: timestamp('at', { withTimezone: true }),
		}, (t) => [index('orders_customer_idx').on(t.customerId)]);
		const orderIds = sales.sequence('order_ids', { increment: 5 });
		const bigOrders = sales.view('big_orders').as((qb) => qb.select({ id: orders.id, total: orders.total }).from(orders).where(sql`${orders.total} > 100`));
		const ordersBi = firebirdTrigger('orders_bi', { table: orders, timing: 'before', events: 'insert', body: 'begin if (new.total is null) then new.total = 0; end' });
		const orderCount = firebirdProcedure('order_count', {
			schema: sales,
			input: { min_total: 'integer' },
			output: { n: 'integer' },
			body: 'begin select count(*) from sales.orders where total >= :min_total into :n; suspend; end',
		});
		const half = firebirdFunction('half', { schema: 'sales', input: { x: 'integer' }, returns: 'integer', body: 'begin return x / 2; end' });
		const region = firebirdDomain('region', { schema: sales, type: 'char(2)', default: 'eu' });
		const regions = sales.table('regions', { code: region('code').notNull().primaryKey() });
		const base = await introspect(query);
		const next = fromSchema({ sales, customers, orders, orderIds, bigOrders, ordersBi, orderCount, half, regions });
		// keep the objects from the earlier tests out of this diff
		const prev = none(base.snapshot);
		const { statements } = diffSnapshots(prev, next);
		await apply(statements);
		const after = await introspect(query);
		expect(after.snapshot.schemas).toContain('SALES');
		expect(after.snapshot.tables['SALES.ORDERS']).toEqual(next.tables['SALES.ORDERS']);
		expect(after.snapshot.tables['SALES.CUSTOMERS']).toEqual(next.tables['SALES.CUSTOMERS']);
		expect(after.snapshot.sequences!['SALES.ORDER_IDS']).toEqual({ name: 'ORDER_IDS', schema: 'SALES', increment: 5 });
		expect(after.snapshot.views!['SALES.BIG_ORDERS']).toMatchObject(next.views!['SALES.BIG_ORDERS']!);
		expect(after.snapshot.triggers!['SALES.ORDERS_BI']).toEqual(next.triggers!['SALES.ORDERS_BI']);
		expect(after.snapshot.procedures!['SALES.ORDER_COUNT']).toEqual(next.procedures!['SALES.ORDER_COUNT']);
		expect(after.snapshot.functions!['SALES.HALF']).toEqual(next.functions!['SALES.HALF']);
		expect(after.snapshot.domains!['SALES.REGION']).toEqual({ name: 'REGION', schema: 'SALES', type: 'CHAR(2)', default: "'eu'" });
		expect(after.snapshot.tables['SALES.REGIONS']!.columns.CODE!.type).toBe('"SALES"."REGION"');
		const { source } = generateSchemaSource({ ...none(after.snapshot), schemas: ['SALES'], domains: { 'SALES.REGION': after.snapshot.domains!['SALES.REGION']! } });
		expect(source).toContain("export const region = firebirdDomain('region', { schema: salesSchema, type: 'char(2)', default: 'eu' });");
		const db = drizzle(attachment);
		await db.insert(orders).values({ id: 1, total: '250' });
		expect(await db.select({ id: bigOrders.id }).from(bigOrders)).toEqual([{ id: 1 }]);
		const [row] = (await db.execute(sql`select ${nextValue(orderIds)} as v from rdb$database`)).rows as { V: number }[];
		expect(row!.V).toBe(1);
		await db.insert(orders).values({ id: 2 }); // the trigger sets total to 0
		expect((await db.execute(selectProcedure(orderCount, 0))).rows).toEqual([{ N: 2 }]);
		expect((await db.execute(sql`select ${callFunction(half, 10)} as h from rdb$database`)).rows).toEqual([{ H: 5 }]);
	});
});

describe('kit: generate writes the drizzle-kit layout', () => {
	it('writes SQL, snapshots and journal that migrate() reads', async () => {
		const dir = join(tmp, 'project');
		mkdirSync(dir, { recursive: true });
		const src = JSON.stringify(join(import.meta.dirname, '../src/index.js'));
		const write = (extra: string) =>
			writeFileSync(
				join(dir, 'schema.ts'),
				`import { firebirdTable, integer, varchar } from ${src};\nexport const users = firebirdTable('users', { id: integer('id').primaryKey(), name: varchar('name', { length: 20 })${extra} });\n`,
			);
		const config = { schema: './schema.ts', out: './drizzle' };
		write('');
		const first = await generate(config, { base: dir });
		expect(first.file).toMatch(/0000_init\.sql$/);
		expect((await generate(config, { base: dir })).file).toBeUndefined();
		write(", email: varchar('email', { length: 50 })");
		const second = await generate(config, { base: dir, name: 'Add email' });
		expect(second.file).toMatch(/0001_add_email\.sql$/);
		expect(second.statements).toEqual(['ALTER TABLE "USERS" ADD "EMAIL" VARCHAR(50);']);
		const migrations = readMigrations(join(dir, 'drizzle'));
		expect(migrations.map((m) => m.name)).toEqual(['0000_init', '0001_add_email']);
		expect(migrations[0]!.statements).toHaveLength(1);

		// check: consistent and up to date…
		expect(await checkMigrations(config, { base: dir })).toEqual({ problems: [], pending: [] });
		// …then a schema change not generated yet…
		write(", email: varchar('email', { length: 60 })");
		expect((await checkMigrations(config, { base: dir })).pending).toEqual(['ALTER TABLE "USERS" ALTER COLUMN "EMAIL" TYPE VARCHAR(60);']);
		// …and a broken snapshot chain
		const meta = join(dir, 'drizzle', 'meta', '0001_snapshot.json');
		writeFileSync(meta, readFileSync(meta, 'utf8').replace(/"prevId": "[^"]+"/, '"prevId": "elsewhere"'));
		expect((await checkMigrations(config, { base: dir })).problems).toEqual([expect.stringMatching(/0001_add_email: snapshot follows elsewhere/)]);

		// export: the whole schema, as a first migration would hold it
		expect((await exportSql(config, { base: dir })).statements).toEqual([
			'CREATE TABLE "USERS" (\n\t"ID" INTEGER NOT NULL,\n\t"NAME" VARCHAR(20),\n\t"EMAIL" VARCHAR(60),\n\tCONSTRAINT "USERS_PKEY" PRIMARY KEY ("ID")\n);',
		]);
		// drop: removes the latest migration, and generate writes it again
		writeFileSync(meta, readFileSync(meta, 'utf8').replace('"prevId": "elsewhere"', `"prevId": "${JSON.parse(readFileSync(join(dir, 'drizzle', 'meta', '0000_snapshot.json'), 'utf8')).id}"`));
		const dropped = drop(config, { base: dir });
		expect(dropped.tag).toBe('0001_add_email');
		expect(dropped.files).toHaveLength(2);
		expect(readMigrations(join(dir, 'drizzle')).map((m) => m.name)).toEqual(['0000_init']);
		expect((await generate(config, { base: dir })).statements).toEqual(['ALTER TABLE "USERS" ADD "EMAIL" VARCHAR(60);']);
		expect(await checkMigrations(config, { base: dir })).toEqual({ problems: [], pending: [] });

		// up: a snapshot written before views and sequences gains them; current ones stay as they are
		const initial = join(dir, 'drizzle', 'meta', '0000_snapshot.json');
		const { sequences: _s, views: _v, ...old } = JSON.parse(readFileSync(initial, 'utf8'));
		writeFileSync(initial, JSON.stringify(old));
		expect(up(config, { base: dir }).upgraded).toEqual([initial]);
		expect(JSON.parse(readFileSync(initial, 'utf8'))).toMatchObject({ sequences: {}, views: {}, tables: old.tables });
		expect(up(config, { base: dir }).upgraded).toEqual([]);
		// a snapshot from a newer drizzle-firebird is refused, not misread
		const latest = join(dir, 'drizzle', 'meta', '0001_snapshot.json');
		const saved = readFileSync(latest, 'utf8');
		writeFileSync(latest, saved.replace('"version": "1"', '"version": "99"'));
		expect(() => readLatestSnapshot(join(dir, 'drizzle'))).toThrow(/format 99, newer than/);
		expect((await checkMigrations(config, { base: dir })).problems).toEqual([expect.stringMatching(/0001_migration: snapshot format 99 is newer/)]);
		writeFileSync(latest, saved);

		drop(config, { base: dir });
		drop(config, { base: dir });
		expect(drop(config, { base: dir })).toEqual({ files: [] });
	});

	it('generates a rename from --rename / a resolver instead of drop + add', async () => {
		const dir = join(tmp, 'renames');
		mkdirSync(dir, { recursive: true });
		const src = JSON.stringify(join(import.meta.dirname, '../src/index.js'));
		const write = (column: string) =>
			writeFileSync(
				join(dir, 'schema.ts'),
				`import { firebirdTable, integer, varchar } from ${src};\nexport const users = firebirdTable('users', { id: integer('id').primaryKey(), ${column}: varchar('${column}', { length: 20 }) });\n`,
			);
		const config = { schema: './schema.ts', out: './drizzle' };
		write('name');
		await generate(config, { base: dir });
		write('full_name');
		const asked: unknown[] = [];
		const result = await generate(config, {
			base: dir,
			resolveRenames: (candidates) => {
				asked.push(...candidates);
				return [{ table: 'USERS', from: 'NAME', to: 'FULL_NAME' }];
			},
		});
		expect(asked).toEqual([{ table: 'USERS', removed: ['NAME'], added: ['FULL_NAME'] }]);
		expect(result.statements).toEqual(['ALTER TABLE "USERS" ALTER COLUMN "NAME" TO "FULL_NAME";']);
		write('display_name');
		const flagged = await generate(config, { base: dir, renames: [{ table: 'users', from: 'full_name', to: 'display_name' }] });
		expect(flagged.statements).toEqual(['ALTER TABLE "USERS" ALTER COLUMN "FULL_NAME" TO "DISPLAY_NAME";']);
	});
});

describe('kit: push', () => {
	it('changes the database to match the schema, renames included', async (ctx) => {
		if (browser) ctx.skip();
		const database = connection.database!.replace(/\.fdb$/, '-push.fdb');
		const created = await attachOrCreate({ ...connection, database });
		await created.detachAsync();
		const dir = join(tmp, 'push');
		mkdirSync(dir, { recursive: true });
		const src = JSON.stringify(join(import.meta.dirname, '../src/index.js'));
		const write = (column: string) =>
			writeFileSync(
				join(dir, 'schema.ts'),
				`import { firebirdTable, integer, varchar } from ${src};\nexport const notes = firebirdTable('notes', { id: integer('id').primaryKey(), ${column}: varchar('${column}', { length: 20 }) });\n`,
			);
		const config = { schema: './schema.ts', dbCredentials: { ...connection, database } as Record<string, unknown> };
		write('body');
		const shown: string[][] = [];
		const first = await push(config, { base: dir, confirm: (statements) => (shown.push(statements), true) });
		expect(first.applied).toBe(true);
		expect(shown[0]![0]).toMatch(/^CREATE TABLE "NOTES"/);
		expect((await push(config, { base: dir })).statements).toEqual([]);

		const db = await attachOrCreate({ ...connection, database });
		try {
			await db.queryAsync(`insert into notes (id, body) values (1, 'hello')`);
			write('text_body');
			const declined = await push(config, { base: dir, confirm: () => false });
			expect(declined.applied).toBe(false);
			const renamed = await push(config, { base: dir, renames: [{ table: 'notes', from: 'body', to: 'text_body' }] });
			expect(renamed.statements).toEqual(['ALTER TABLE "NOTES" ALTER COLUMN "BODY" TO "TEXT_BODY";']);
			expect(await db.queryAsync('select text_body from notes')).toEqual([{ TEXT_BODY: 'hello' }]);

			// a table the schema does not know: push would drop it…
			await db.queryAsync('create table legacy_log (id integer)');
			let loss: string[] = [];
			const unfiltered = await push(config, { base: dir, confirm: (_s, _w, info) => ((loss = info.dataLoss), false) });
			expect(loss).toEqual(['DROP TABLE "LEGACY_LOG";']);
			expect(unfiltered.statements).toEqual(['DROP TABLE "LEGACY_LOG";']);
			expect(unfiltered.warnings).toContainEqual(expect.stringMatching(/^push drops "LEGACY_LOG".*tablesFilter/));
			// …unless the filters leave it out
			for (const filter of [{ tablesFilter: '!legacy_*' }, { tablesFilter: ['notes'] }]) {
				expect((await push({ ...config, ...filter }, { base: dir })).statements).toEqual([]);
			}
			expect(await db.queryAsync('select count(*) as N from legacy_log')).toEqual([{ N: 0 }]);

			// a trigger made by hand: push leaves triggers alone while the schema declares none
			await db.queryAsync(`create trigger notes_bi for notes before insert as begin new.text_body = trim(new.text_body); end`);
			expect((await push({ ...config, tablesFilter: '!legacy_*' }, { base: dir })).statements).toEqual([]);
			// and a domain made by hand: while the schema declares none, its columns compare by their base type
			await db.queryAsync('create domain d_body as varchar(20)');
			await db.queryAsync('alter table notes alter column text_body type d_body');
			expect((await push({ ...config, tablesFilter: '!legacy_*' }, { base: dir })).statements).toEqual([]);
		} finally {
			await db.dropAsync();
		}
	});
});

describe('kit: studio', () => {
	it('browses, edits and queries over a token-guarded local API', async (ctx) => {
		if (browser) ctx.skip();
		await apply([
			'CREATE TABLE "ST_ITEMS" ("ID" INTEGER NOT NULL PRIMARY KEY, "NAME" VARCHAR(20), "FLAG" BOOLEAN, "AT" TIMESTAMP, "DATA" BLOB SUB_TYPE BINARY);',
			'CREATE TABLE "ST_LOG" ("MSG" VARCHAR(20));',
		]);
		const studio = await startStudio(attachment, { port: 0, introspect: async () => (await introspect(query)).snapshot });
		try {
			const token = new URL(studio.url).searchParams.get('token')!;
			const origin = new URL(studio.url).origin;
			const call = async (path: string, body: unknown, headers: Record<string, string> = { 'x-studio-token': token }) => {
				const res = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
				return { status: res.status, body: (await res.json()) as any };
			};

			expect((await fetch(studio.url)).status).toBe(200);
			expect(await (await fetch(studio.url)).text()).toContain('drizzle-firebird studio');
			expect((await fetch(origin + '/')).status).toBe(403);
			expect((await call('/api/structure', {}, {})).status).toBe(403);
			expect((await call('/api/structure', {}, { 'x-studio-token': token, origin: 'https://evil.example' })).status).toBe(403);
			// a page reaching 127.0.0.1 through another host name (DNS rebinding) sends that name as Host
			const rebound = await new Promise<number>((resolve, reject) => {
				const req = request(origin + '/api/structure', { method: 'POST', headers: { host: 'evil.example', 'x-studio-token': token, 'content-type': 'application/json' } }, (res) => {
					res.resume();
					resolve(res.statusCode!);
				});
				req.on('error', reject);
				req.end('{}');
			});
			expect(rebound).toBe(403);

			const { relations } = (await call('/api/structure', {})).body;
			const items = relations.find((r: any) => r.key === 'ST_ITEMS');
			expect(items).toMatchObject({ kind: 'table', primaryKey: ['ID'] });
			expect(items.columns.find((c: any) => c.name === 'DATA')).toMatchObject({ binary: true });

			expect((await call('/api/insert', { relation: 'ST_ITEMS', values: { ID: '1', NAME: 'one', FLAG: true, AT: '2026-01-02 03:04:05' } })).status).toBe(200);
			expect((await call('/api/insert', { relation: 'ST_ITEMS', values: { ID: 2, NAME: 'two' } })).status).toBe(200);
			await query(`update st_items set data = x'0102' where id = 1`);
			const page = (await call('/api/rows', { relation: 'ST_ITEMS', orderBy: 'ID', desc: true, limit: 1 })).body;
			expect(page.total).toBe(2);
			expect(page.rows).toEqual([{ ID: 2, NAME: 'two', FLAG: null, AT: null, DATA: null }]);
			const first = (await call('/api/rows', { relation: 'ST_ITEMS', offset: 0, limit: 10 })).body.rows[0];
			expect(first).toMatchObject({ ID: 1, NAME: 'one', FLAG: true, DATA: 2 }); // binary blobs as their size
			expect(first.AT).toBe('2026-01-02 03:04:05'); // as Firebird writes it, so it saves back as shown

			expect((await call('/api/update', { relation: 'ST_ITEMS', key: { ID: 2 }, values: { NAME: null, FLAG: false } })).status).toBe(200);
			expect(await query('select name, flag from st_items where id = 2')).toEqual([{ NAME: null, FLAG: false }]);
			expect((await call('/api/update', { relation: 'ST_ITEMS', key: { ID: 2 }, values: { DATA: 'x' } })).body.error).toMatch(/can't be set/);
			expect((await call('/api/update', { relation: 'ST_ITEMS', key: { ID: 2 }, values: { NOPE: 1 } })).body.error).toMatch(/has no column NOPE/);
			expect((await call('/api/update', { relation: 'ST_LOG', key: {}, values: { MSG: 'x' } })).body.error).toMatch(/no primary key/);
			expect((await call('/api/delete', { relation: 'ST_ITEMS', key: { ID: 2 } })).status).toBe(200);
			expect((await call('/api/rows', { relation: 'NOPE' })).status).toBe(404);

			const sqlResult = (await call('/api/sql', { sql: 'select id, name from st_items' })).body;
			expect(sqlResult.rows).toEqual([{ ID: 1, NAME: 'one' }]);
			expect((await call('/api/sql', { sql: 'select nope from st_items' })).body.error).toMatch(/NOPE/);
			// DDL refreshes the structure
			await call('/api/sql', { sql: 'create table st_more (id integer)' });
			expect((await call('/api/structure', {})).body.relations.map((r: any) => r.key)).toContain('ST_MORE');
		} finally {
			await studio.close();
			await apply(['DROP TABLE "ST_ITEMS";', 'DROP TABLE "ST_LOG";', 'DROP TABLE "ST_MORE";']);
		}
	});
});
