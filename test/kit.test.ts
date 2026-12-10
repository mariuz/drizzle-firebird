import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Firebird from 'node-firebird';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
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
} from '../src/index.js';
import { generateSchemaSource } from '../src/kit/codegen.js';
import { diffSnapshots } from '../src/kit/diff.js';
import { generate } from '../src/kit/index.js';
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
	for (const statement of statements) await attachment.queryAsync(statement);
}

/** Snapshots without the ids, for comparison. */
const structure = (s: FirebirdSnapshot) => ({ schemas: [...s.schemas].sort(), tables: s.tables });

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
	}, (t) => [index('authors_email_idx').on(t.email), check('authors_score_chk', sql`${t.score} >= 0`)]);
	const books = firebirdTable('books', {
		id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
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
	}, (t) => [uniqueIndex('books_title_uq').on(t.authorId, t.title), index('books_pub_idx').on(t.published.desc())]);
	const tags = firebirdTable('book_tags', {
		bookId: integer('book_id').notNull(),
		tag: varchar('tag', { length: 30 }).notNull(),
	}, (t) => [
		primaryKey({ columns: [t.bookId, t.tag] }),
		foreignKey({ columns: [t.bookId], foreignColumns: [books.id] }).onDelete('cascade'),
		unique('book_tags_tag_uq').on(t.tag),
	]);
	return { authors, books, tags };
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
		expect(Object.keys(authors.columns)).toEqual(['ID', 'NAME', 'EMAIL', 'ACTIVE', 'SCORE', 'BIO', 'META', 'CREATED_AT']);
		expect(authors.columns.ID).toEqual({ name: 'ID', type: 'INTEGER', notNull: true, identity: 'byDefault' });
		expect(authors.columns.ACTIVE!.default).toBe('TRUE');
		expect(authors.columns.CREATED_AT!.default).toBe('current_timestamp');
		expect(authors.primaryKey).toEqual({ name: 'AUTHORS_PKEY', columns: ['ID'] });
		expect(authors.checks.AUTHORS_SCORE_CHK!.value).toBe('"SCORE" >= 0');
		expect(tables.BOOKS!.indexes.BOOKS_PUB_IDX).toEqual({ name: 'BOOKS_PUB_IDX', columns: ['PUBLISHED'], unique: false, descending: true });
		expect(Object.values(tables.BOOK_TAGS!.foreignKeys)[0]).toMatchObject({ columns: ['BOOK_ID'], tableTo: 'BOOKS', columnsTo: ['ID'], onDelete: 'cascade' });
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
	});

	it('pulls the database into a schema module that reads back the same', async (ctx) => {
		if (browser) ctx.skip();
		const { snapshot } = await introspect(query);
		const { source, warnings } = generateSchemaSource(snapshot);
		expect(warnings).toEqual([]);
		expect(source).toContain("export const authors = firebirdTable('authors', {");
		expect(source).toContain("id: integer('id').primaryKey().generatedByDefaultAsIdentity(),");
		expect(source).toContain("active: boolean('active').notNull().default(true),");
		expect(source).toContain("foreignKey({ name: 'books_author_id_authors_id_fk', columns: [t.authorId], foreignColumns: [authors.id] }).onDelete('cascade')");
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
			bio: text('bio'),
			meta: json('meta'),
			createdAt: timestamp('created_at').notNull().default(sql`current_timestamp`),
			country: char('country', { length: 2 }), // added
		}, (t) => [index('authors_country_idx').on(t.country), check('authors_score_chk', sql`${t.score} >= 1`)]);
		const prev = await introspect(query);
		const next = fromSchema({ authors: authors2, books });
		const { statements, warnings } = diffSnapshots(prev.snapshot, next);
		expect(warnings.join('\n')).toMatch(/Drops tables BOOK_TAGS/);
		await apply(statements);
		const after = await introspect(query);
		expect(structure(after.snapshot)).toEqual(structure(next));
		void authors;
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
		const base = await introspect(query);
		const next = fromSchema({ ...Object.fromEntries(Object.entries(base.snapshot.tables).map(() => [])), sales, customers, orders });
		// keep the tables from the earlier tests out of this diff
		const prev = { ...base.snapshot, tables: {} };
		const { statements } = diffSnapshots(prev, next);
		await apply(statements);
		const after = await introspect(query);
		expect(after.snapshot.schemas).toContain('SALES');
		expect(after.snapshot.tables['SALES.ORDERS']).toEqual(next.tables['SALES.ORDERS']);
		expect(after.snapshot.tables['SALES.CUSTOMERS']).toEqual(next.tables['SALES.CUSTOMERS']);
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
	});
});
