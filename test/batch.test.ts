import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as Firebird from 'node-firebird';
import { asc, sql } from 'drizzle-orm';
import type { Logger } from 'drizzle-orm/logger';
import { drizzle, firebirdTable, integer, json, text, varchar, type FirebirdDatabaseWithClient } from '../src/index.js';
import { attachOrCreate, connection } from './setup.js';

const items = firebirdTable('items', {
	id: integer('id').primaryKey(),
	name: varchar('name', { length: 30 }).notNull(),
	note: text('note'),
	meta: json('meta').$type<{ n: number }>(),
});

class CapturingLogger implements Logger {
	queries: string[] = [];
	logQuery(query: string): void {
		this.queries.push(query);
	}
}

let attachment: Firebird.Database;
let db: FirebirdDatabaseWithClient<Firebird.Database>;
const logger = new CapturingLogger();
let supportsBatch = false;

beforeAll(async () => {
	attachment = await attachOrCreate({ ...connection, database: connection.database!.replace(/\.fdb$/, '-batch.fdb') });
	db = drizzle(attachment, { logger });
	const rows = (await attachment.executeAsync(
		"select rdb$get_context('SYSTEM', 'ENGINE_VERSION') from rdb$database",
	)) as unknown as string[][];
	supportsBatch = Number(String(rows[0]![0]).split('.')[0]) >= 4;
	await attachment.queryAsync(
		"recreate table items (id integer primary key, name varchar(30) not null, note blob sub_type text, meta blob sub_type text)",
	);
});

afterAll(async () => {
	await attachment?.dropAsync().catch(() => attachment.detachAsync());
});

beforeEach(async () => {
	await db.delete(items);
	logger.queries = [];
});

const make = (n: number, from = 1) =>
	Array.from({ length: n }, (_, i) => ({ id: from + i, name: `item ${from + i}`, note: 'ț'.repeat(i % 50), meta: { n: from + i } }));

const batches = () => logger.queries.filter((q) => q.includes('-- batch of'));

describe('multi-row inserts', () => {
	it('inserts many rows (as one batch on Firebird 4+)', async () => {
		const result = await db.insert(items).values(make(1500));
		expect(result.rowCount).toBe(1500);
		expect(await db.$count(items)).toBe(1500);
		const [last] = await db.select().from(items).orderBy(sql`${items.id} desc`).limit(1);
		expect(last).toEqual(make(1500)[1499]);
		// 1500 rows x 3 string values stay under 1000 possible BLOBs per batch: 5 chunks
		expect(batches()).toHaveLength(supportsBatch ? 5 : 0);
	});

	it('batches each run of rows with the same columns', async () => {
		await db.insert(items).values([
			{ id: 1, name: 'a' },
			{ id: 2, name: 'b' },
			{ id: 3, name: 'c', note: 'x' },
			{ id: 4, name: 'd', note: 'y' },
			{ id: 5, name: 'e' },
		]);
		expect((await db.select({ id: items.id, note: items.note }).from(items).orderBy(asc(items.id))).map((r) => r.note)).toEqual([
			null, null, 'x', 'y', null,
		]);
		expect(batches()).toHaveLength(supportsBatch ? 2 : 0);
	});

	it('keeps per-row statements when RETURNING is requested', async () => {
		const rows = await db.insert(items).values(make(3)).returning({ id: items.id });
		expect(rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		expect(batches()).toHaveLength(0);
	});

	it('is all-or-nothing outside a transaction', async () => {
		await expect(db.insert(items).values([...make(10), { id: 5, name: 'duplicate' }])).rejects.toThrow(/PRIMARY or UNIQUE KEY/);
		expect(await db.$count(items)).toBe(0);
	});

	it('is all-or-nothing inside a transaction, which stays usable', async () => {
		await db.transaction(async (tx) => {
			await tx.insert(items).values({ id: 100, name: 'kept' });
			await expect(tx.insert(items).values([...make(10), { id: 5, name: 'duplicate' }])).rejects.toThrow(/PRIMARY or UNIQUE KEY/);
			await expect(tx.insert(items).values([{ id: 1, name: 'a' }, { id: 1, name: 'dup' }]).returning()).rejects.toThrow();
			await tx.insert(items).values(make(2, 200));
		});
		expect((await db.select({ id: items.id }).from(items).orderBy(asc(items.id))).map((r) => r.id)).toEqual([100, 200, 201]);
	});

	it('batches upserts without RETURNING', async () => {
		await db.insert(items).values(make(3));
		logger.queries = [];
		const result = await db
			.insert(items)
			.values(make(6).map((r) => ({ ...r, name: `new ${r.id}` })))
			.onConflictDoUpdate({ target: items.id, set: { name: sql`'updated'` } });
		expect(result.rowCount).toBe(6);
		const names = (await db.select({ name: items.name }).from(items).orderBy(asc(items.id))).map((r) => r.name);
		expect(names).toEqual(['updated', 'updated', 'updated', 'new 4', 'new 5', 'new 6']);
		expect(batches()).toHaveLength(supportsBatch ? 1 : 0);
	});
});
