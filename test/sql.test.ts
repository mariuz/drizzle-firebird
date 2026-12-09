import { describe, expect, it } from 'vitest';
import { and, eq, gt, sql } from 'drizzle-orm';
import { drizzle, firebirdTable, integer, varchar, timestamp } from '../src/index.js';

const users = firebirdTable('users', {
	id: integer('id').primaryKey(),
	name: varchar('name', { length: 50 }).notNull(),
	city: varchar('city', { length: 50 }).default('Iasi'),
	createdAt: timestamp('created_at'),
});

// No connection is made until a query is executed.
const db = drizzle.mock();

describe('SQL generation', () => {
	it('uses ? params and upper-cased quoted identifiers', () => {
		const q = db.select().from(users).where(and(eq(users.id, 1), gt(users.name, 'a'))).toSQL();
		expect(q.sql).toBe(
			'select "ID", "NAME", "CITY", "CREATED_AT" from "USERS" where ("USERS"."ID" = ? and "USERS"."NAME" > ?)',
		);
		expect(q.params).toEqual([1, 'a']);
	});

	it('preserves case when asked', () => {
		const q = drizzle.mock({ identifierCase: 'preserve' }).select({ id: users.id }).from(users).toSQL();
		expect(q.sql).toBe('select "id" from "users"');
	});

	it('quotes non-simple identifiers verbatim', () => {
		const t = firebirdTable('Order Lines', { qty: integer('Qty x') });
		expect(db.select().from(t).toSQL().sql).toBe('select "Qty x" from "Order Lines"');
	});

	it('emits OFFSET/FETCH instead of LIMIT/OFFSET', () => {
		const q = db.select({ id: users.id }).from(users).orderBy(users.id).limit(10).offset(20).toSQL();
		expect(q.sql).toBe('select "ID" from "USERS" order by "USERS"."ID" offset ? rows fetch next ? rows only');
		expect(q.params).toEqual([20, 10]);
		expect(db.select({ id: users.id }).from(users).limit(1).toSQL().sql).toBe(
			'select "ID" from "USERS" fetch next ? rows only',
		);
	});

	it('emits FOR UPDATE WITH LOCK', () => {
		expect(db.select({ id: users.id }).from(users).for('update').toSQL().sql).toBe(
			'select "ID" from "USERS" for update with lock',
		);
		expect(db.select({ id: users.id }).from(users).for('update', { skipLocked: true }).toSQL().sql).toBe(
			'select "ID" from "USERS" for update with lock skip locked',
		);
		expect(() => db.select().from(users).for('share').toSQL()).toThrow(/not supported/);
	});

	it('builds un-parenthesised UNION and rejects INTERSECT', () => {
		const a = db.select({ id: users.id }).from(users);
		const q = a.union(db.select({ id: users.id }).from(users)).orderBy(users.id).limit(5).toSQL();
		expect(q.sql).toBe('select "ID" from "USERS" union select "ID" from "USERS" order by 1 fetch next ? rows only');
		expect(() => a.intersect(db.select({ id: users.id }).from(users)).toSQL()).toThrow(/INTERSECT/);
	});

	it('omits columns that should take their database default', () => {
		const q = db.insert(users).values({ id: 1, name: 'Ann' }).returning({ id: users.id }).toSQL();
		expect(q.sql).toBe('insert into "USERS" ("ID", "NAME") values (?, ?) returning "ID"');
	});

	it('splits multi-row inserts into one statement per row', () => {
		const q = db.insert(users).values([{ id: 1, name: 'A' }, { id: 2, name: 'B', city: 'Cluj' }]).toSQL();
		expect(q.sql).toBe(
			'insert into "USERS" ("ID", "NAME") values (?, ?);\ninsert into "USERS" ("ID", "NAME", "CITY") values (?, ?, ?)',
		);
		expect(q.params).toEqual([1, 'A', 2, 'B', 'Cluj']);
	});

	it('rejects unsupported statements', () => {
		expect(() => db.insert(users).values({ id: 1, name: 'A' }).onConflictDoNothing().toSQL()).toThrow(/ON CONFLICT/);
		expect(() => db.update(users).set({ name: 'x' }).from(users).toSQL()).toThrow(/FROM/);
	});

	it('quotes sql.identifier and aliases', () => {
		const q = db.select({ n: sql<number>`count(*)`.as('total') }).from(users).toSQL();
		expect(q.sql).toBe('select count(*) as "TOTAL" from "USERS"');
	});
});
