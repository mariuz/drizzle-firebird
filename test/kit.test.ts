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
} from '../src/index.js';
import { generateSchemaSource } from '../src/kit/codegen.js';
import { diffSnapshots } from '../src/kit/diff.js';
import { check as checkMigrations, drop, exportSql, generate, losesData, push, readLatestSnapshot, up } from '../src/kit/index.js';
import { filterSnapshot, matcher } from '../src/kit/filter.js';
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
const structure = (s: FirebirdSnapshot) => ({
	schemas: [...s.schemas].sort(),
	tables: s.tables,
	sequences: s.sequences ?? {},
	// the columns introspection reports are for pull, not compared
	views: Object.fromEntries(Object.entries(s.views ?? {}).map(([k, { columns: _, ...v }]) => [k, v])),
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
	}, (t) => [
		uniqueIndex('books_title_uq').on(t.authorId, t.title),
		index('books_pub_idx').on(t.published.desc()),
		index('books_upper_title_idx').on(sql`upper(${t.title}) desc`),
	]);
	const tags = firebirdTable('book_tags', {
		bookId: integer('book_id').notNull(),
		tag: varchar('tag', { length: 30 }).notNull(),
	}, (t) => [
		primaryKey({ columns: [t.bookId, t.tag] }),
		foreignKey({ columns: [t.bookId], foreignColumns: [books.id] }).onDelete('cascade'),
		unique('book_tags_tag_uq').on(t.tag),
	]);
	const bookIds = firebirdSequence('book_ids', { startWith: 1000, increment: 10 });
	const { authorNames, bookCounts, prolific } = views(authors, authors.bio);
	return { authors, books, tags, bookIds, authorNames, bookCounts, prolific };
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
		const next = fromSchema({ authors: authors2, books, bookIds, ...views(authors2, authors2.biography) });
		const { statements, warnings } = diffSnapshots(prev.snapshot, next, { renames: [{ table: 'AUTHORS', from: 'BIO', to: 'BIOGRAPHY' }] });
		expect(warnings.join('\n')).toMatch(/Drops tables BOOK_TAGS/);
		// views on AUTHORS are rebuilt around the rename, readers first; BOOK_COUNTS is left alone
		expect(statements.filter((x) => x.startsWith('DROP VIEW'))).toEqual(['DROP VIEW "PROLIFIC_AUTHORS";', 'DROP VIEW "AUTHOR_NAMES";']);
		expect(statements.filter((x) => x.startsWith('CREATE VIEW')).map((x) => x.split(' ')[2])).toEqual(['"AUTHOR_NAMES"', '"PROLIFIC_AUTHORS"']);
		expect(statements).toContain('ALTER SEQUENCE "BOOK_IDS" INCREMENT BY 20;');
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
		await apply(diffSnapshots({ ...base.snapshot, tables: {} }, before).statements);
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
		const only = (s: FirebirdSnapshot) => ({ ...s, tables: { COUNTERS: s.tables.COUNTERS! } });
		const steps = [
			counters((c) => c.generatedByDefaultAsIdentity({ increment: 5 })),
			counters((c) => c.generatedAlwaysAsIdentity({ increment: 2 })),
			counters((c) => c.notNull()),
		];
		let prev: FirebirdSnapshot = { ...base.snapshot, tables: {} };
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
		const base = await introspect(query);
		const next = fromSchema({ sales, customers, orders, orderIds, bigOrders });
		// keep the objects from the earlier tests out of this diff
		const prev = { ...base.snapshot, tables: {}, sequences: {}, views: {} };
		const { statements } = diffSnapshots(prev, next);
		await apply(statements);
		const after = await introspect(query);
		expect(after.snapshot.schemas).toContain('SALES');
		expect(after.snapshot.tables['SALES.ORDERS']).toEqual(next.tables['SALES.ORDERS']);
		expect(after.snapshot.tables['SALES.CUSTOMERS']).toEqual(next.tables['SALES.CUSTOMERS']);
		expect(after.snapshot.sequences!['SALES.ORDER_IDS']).toEqual({ name: 'ORDER_IDS', schema: 'SALES', increment: 5 });
		expect(after.snapshot.views!['SALES.BIG_ORDERS']).toMatchObject(next.views!['SALES.BIG_ORDERS']!);
		const db = drizzle(attachment);
		await db.insert(orders).values({ id: 1, total: '250' });
		expect(await db.select({ id: bigOrders.id }).from(bigOrders)).toEqual([{ id: 1 }]);
		const [row] = (await db.execute(sql`select ${nextValue(orderIds)} as v from rdb$database`)).rows as { V: number }[];
		expect(row!.V).toBe(1);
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
		} finally {
			await db.dropAsync();
		}
	});
});
