import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Firebird from 'node-firebird';
import { asc, eq, gt, sql } from 'drizzle-orm';
import { blob, drizzle, firebirdTable, integer, iterate, varchar, type FirebirdDatabaseWithClient } from '../src/index.js';
import { attachOrCreate, browser, connection } from './setup.js';

const authors = firebirdTable('authors', { id: integer('id').primaryKey(), name: varchar('name', { length: 20 }).notNull() });
const books = firebirdTable('books', {
	id: integer('id').primaryKey(),
	authorId: integer('author_id'),
	title: varchar('title', { length: 40 }).notNull(),
	cover: blob('cover'),
});

const database = connection.database!.replace(/\.fdb$/, '-iterate.fdb');
let attachment: Firebird.Database;
let db: FirebirdDatabaseWithClient<Firebird.Database>;
const N = 3000;

beforeAll(async () => {
	attachment = await attachOrCreate({ ...connection, database });
	db = drizzle(attachment);
	await attachment.queryAsync('recreate table books (id integer primary key, author_id integer, title varchar(40) not null, cover blob sub_type binary)');
	await attachment.queryAsync('recreate table authors (id integer primary key, name varchar(20) not null)');
	await db.insert(authors).values([{ id: 1, name: 'Ann' }, { id: 2, name: 'Bob' }]);
	await db.insert(books).values(
		Array.from({ length: N }, (_, i) => ({ id: i + 1, authorId: i % 3 === 0 ? null : (i % 2) + 1, title: `book ${i + 1}`, cover: i < 5 ? Buffer.from([i]) : null })),
	);
});

afterAll(async () => {
	await attachment?.dropAsync().catch(() => attachment.detachAsync());
});

const query = () =>
	db
		.select({ id: books.id, title: books.title, cover: books.cover, author: authors })
		.from(books)
		.leftJoin(authors, eq(authors.id, books.authorId))
		.orderBy(asc(books.id));

describe('iterate()', () => {
	it('yields the same rows as awaiting the query', async () => {
		const streamed = [];
		for await (const row of iterate(query())) streamed.push(row);
		expect(streamed).toHaveLength(N);
		expect(streamed).toEqual(await query());
		expect(streamed[0]).toEqual({ id: 1, title: 'book 1', cover: Buffer.from([0]), author: null });
		expect(streamed[1]!.author).toEqual({ id: 2, name: 'Bob' });

		// static type of the rows follows the query
		const typed: { id: number; author: { name: string } | null } = streamed[0]!;
		expect(typed.id).toBe(1);
	});

	it('closes the cursor when the loop ends early', async () => {
		let seen = 0;
		for await (const row of iterate(db.select().from(books).orderBy(books.id))) {
			seen = row.id;
			if (seen === 10) break;
		}
		expect(seen).toBe(10);
		expect(await db.$count(books)).toBe(N); // attachment still usable
	});

	it('runs inside a transaction and sees its uncommitted rows', async () => {
		await expect(
			db.transaction(async (tx) => {
				await tx.insert(authors).values({ id: 3, name: 'Cid' });
				const names: string[] = [];
				for await (const a of iterate(tx.select().from(authors).orderBy(authors.id))) names.push(a.name);
				expect(names).toEqual(['Ann', 'Bob', 'Cid']);
				tx.rollback();
			}),
		).rejects.toThrow();
		expect(await db.$count(authors)).toBe(2);
	});

	it('streams prepared statements with placeholders', async () => {
		const prepared = db.select({ id: books.id }).from(books).where(gt(books.id, sql.placeholder('from'))).orderBy(books.id).prepare('after');
		const ids: number[] = [];
		for await (const row of iterate(prepared, { from: N - 3 })) ids.push(row.id);
		expect(ids).toEqual([N - 2, N - 1, N]);
	});

	it('returns pooled connections, also after an early break', async (ctx) => {
		if (browser) ctx.skip(); // drizzle-firebird/wasm takes one engine, not a pool
		const pooled = drizzle({ connection: { ...connection, database }, poolSize: 2 });
		try {
			for (let round = 0; round < 3; round++) {
				for await (const _ of iterate(pooled.select().from(books))) break;
			}
			let count = 0;
			for await (const _ of iterate(pooled.select({ id: books.id }).from(books))) count++;
			expect(count).toBe(N);
			expect(pooled.$client.activeCount).toBe(0);
		} finally {
			await new Promise<void>((resolve) => pooled.$client.destroy(() => resolve()));
		}
	});

	it('rejects queries from other drivers', () => {
		expect(() => iterate({ execute: async () => [] })).toThrow(/drizzle-firebird database/);
	});
});
