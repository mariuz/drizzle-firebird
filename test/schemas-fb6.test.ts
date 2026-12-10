import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Firebird from 'node-firebird';
import { eq, relations, sql } from 'drizzle-orm';
import { drizzle, excluded, firebirdSchema, firebirdTable, integer, varchar, type FirebirdDatabaseWithClient } from '../src/index.js';
import { migrate } from '../src/migrator.js';
import { attachOrCreate, connection, wasm } from './setup.js';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sales = firebirdSchema('sales');
const customers = sales.table('customers', { id: integer('id').primaryKey(), name: varchar('name', { length: 20 }).notNull() });
const orders = sales.table('orders', {
	id: integer('id').primaryKey(),
	customerId: integer('customer_id').notNull(),
	total: integer('total').notNull(),
});
// same table name, other schema
const archivedOrders = firebirdSchema('archive').table('orders', { id: integer('id').primaryKey(), total: integer('total') });
// unqualified: resolved through the search path
const plainOrders = firebirdTable('orders', { id: integer('id').primaryKey(), total: integer('total') });

const customersRelations = relations(customers, ({ many }) => ({ orders: many(orders) }));
const ordersRelations = relations(orders, ({ one }) => ({ customer: one(customers, { fields: [orders.customerId], references: [customers.id] }) }));
const schema = { customers, orders, customersRelations, ordersRelations };

let attachment: Firebird.Database;
let db: FirebirdDatabaseWithClient<Firebird.Database, typeof schema>;
let major = 0;
const options = { ...connection, database: connection.database!.replace(/\.fdb$/, '-schemas.fdb') };

beforeAll(async () => {
	attachment = await attachOrCreate(options);
	const [row] = (await attachment.queryAsync(`select rdb$get_context('SYSTEM', 'ENGINE_VERSION') as v from rdb$database`)) as { V: string }[];
	major = Number(row!.V.split('.')[0]);
	if (major < 6) return;
	db = drizzle(attachment, { schema });
	for (const ddl of [
		'create schema sales',
		'create schema archive',
		'create table sales.customers (id integer primary key, name varchar(20) not null)',
		'create table sales.orders (id integer primary key, customer_id integer not null, total integer not null)',
		'create table archive.orders (id integer primary key, total integer)',
		'create table public.orders (id integer primary key, total integer)',
	]) await attachment.queryAsync(ddl);
});

afterAll(async () => {
	await attachment?.dropAsync().catch(() => attachment.detachAsync());
});

describe('Firebird 6 schemas', () => {
	it('qualifies tables with their schema', () => {
		expect(drizzle.mock().select().from(orders).where(eq(orders.id, 1)).toSQL().sql).toBe(
			'select "ID", "CUSTOMER_ID", "TOTAL" from "SALES"."ORDERS" where "SALES"."ORDERS"."ID" = ?',
		);
	});

	it('runs queries against schema-qualified tables', async (ctx) => {
		if (major < 6) ctx.skip();
		await db.insert(customers).values([{ id: 1, name: 'Ann' }, { id: 2, name: 'Bob' }]);
		await db.insert(orders).values([{ id: 10, customerId: 1, total: 5 }, { id: 11, customerId: 1, total: 7 }, { id: 12, customerId: 2, total: 1 }]);
		await db.insert(archivedOrders).values({ id: 10, total: 999 });
		await db.insert(plainOrders).values({ id: 10, total: -1 });

		const joined = await db
			.select({ name: customers.name, total: orders.total })
			.from(orders)
			.innerJoin(customers, eq(customers.id, orders.customerId))
			.where(eq(orders.id, 11));
		expect(joined).toEqual([{ name: 'Ann', total: 7 }]);

		// three tables named ORDERS, one per schema
		expect(await db.select({ total: archivedOrders.total }).from(archivedOrders)).toEqual([{ total: 999 }]);
		expect(await db.select({ total: plainOrders.total }).from(plainOrders)).toEqual([{ total: -1 }]);

		const [updated] = await db.update(orders).set({ total: sql`${orders.total} * 2` }).where(eq(orders.id, 12)).returning({ total: orders.total });
		expect(updated).toEqual({ total: 2 });

		await db
			.insert(orders)
			.values({ id: 12, customerId: 2, total: 3 })
			.onConflictDoUpdate({ target: orders.id, set: { total: sql`${orders.total} + ${excluded(orders.total)}` } });
		expect(await db.select({ total: orders.total }).from(orders).where(eq(orders.id, 12))).toEqual([{ total: 5 }]);

		const deleted = await db.delete(archivedOrders).returning();
		expect(deleted).toEqual([{ id: 10, total: 999 }]);
	});

	it('loads relations across schema-qualified tables', async (ctx) => {
		if (major < 6) ctx.skip();
		const ann = await db.query.customers.findFirst({
			where: (c, { eq }) => eq(c.id, 1),
			with: { orders: { columns: { total: true }, orderBy: (o, { asc }) => asc(o.id) } },
		});
		expect(ann).toEqual({ id: 1, name: 'Ann', orders: [{ total: 5 }, { total: 7 }] });
	});

	it('resolves unqualified tables through the search path', async (ctx) => {
		// node-firebird's wasm backend applies searchPath from hgourvest/node-firebird#469;
		// drizzle-firebird/wasm has no searchPath option
		if (major < 6 || wasm) ctx.skip();
		const scoped = await attachOrCreate({ ...options, searchPath: ['ARCHIVE', 'PUBLIC'] } as Firebird.Options);
		try {
			await scoped.queryAsync('insert into archive.orders (id, total) values (20, 42)');
			expect(await drizzle(scoped).select({ total: plainOrders.total }).from(plainOrders)).toEqual([{ total: 42 }]);
		} finally {
			await scoped.detachAsync();
		}
	});

	it('runs migrations that create schemas and keeps its table in one', async (ctx) => {
		if (major < 6) ctx.skip();
		const folder = mkdtempSync(join(tmpdir(), 'fb6-migrations-'));
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, '0001_hr.sql'), 'create schema hr;\ncreate table hr.staff (id integer primary key, name varchar(20));\n');
		await migrate(db, { migrationsFolder: folder, migrationsTable: 'hr_migrations' });
		const staff = firebirdSchema('hr').table('staff', { id: integer('id').primaryKey(), name: varchar('name', { length: 20 }) });
		await db.insert(staff).values({ id: 1, name: 'Dan' });
		expect(await db.select().from(staff)).toEqual([{ id: 1, name: 'Dan' }]);
	});
});
