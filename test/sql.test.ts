import { describe, expect, it } from 'vitest';
import { and, eq, gt, sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm';
import {
	callFunction,
	executeProcedure,
	firebirdFunction,
	firebirdPackage,
	firebirdProcedure,
	firebirdSchema,
	selectProcedure,
	decfloat,
	drizzle,
	excluded,
	firebirdCastType,
	firebirdTable,
	int128,
	integer,
	json,
	numeric,
	primaryKey,
	real,
	text,
	time,
	timestamp,
	uuid,
	varchar,
} from '../src/index.js';
import { FirebirdDialect } from '../src/dialect.js';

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

	it('reuses the SQL of rows with the same columns, mapping only their values', () => {
		const at = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
		const rows = [
			{ id: 1, name: 'A', createdAt: at },
			{ id: 2, name: 'B', city: 'Cluj' },
			{ id: 3, name: sql`upper(${'c'})`, createdAt: null },
			{ id: 4, name: 'D', createdAt: at },
			{ id: sql.placeholder('id'), name: 'E', city: 'Iasi' },
			{ id: 6, name: 'F', city: 'Arad' },
		];
		const q = db.insert(users).values(rows as any).toSQL() as { statements?: { sql: string; params: unknown[] }[] };
		// each row built on its own gives the same statements
		const separately = rows.map((row) => db.insert(users).values(row as any).toSQL());
		expect(q.statements!.map((s) => s.sql)).toEqual(separately.map((s) => s.sql));
		expect(q.statements!.map((s) => s.params)).toEqual(separately.map((s) => s.params));
		expect(q.statements![3]!.sql).toBe(q.statements![0]!.sql);
		expect(q.statements![3]!.params).toEqual([4, 'D', separately[3]!.params[2]]);
		expect(q.statements![2]!.sql).toContain('upper(?)');
	});

	it('rejects unsupported statements', () => {
		expect(() => db.update(users).set({ name: 'x' }).from(users).toSQL()).toThrow(/FROM/);
	});

	it('quotes sql.identifier and aliases', () => {
		const q = db.select({ n: sql<number>`count(*)`.as('total') }).from(users).toSQL();
		expect(q.sql).toBe('select count(*) as "TOTAL" from "USERS"');
	});
});

describe('upserts (MERGE)', () => {
	it('builds MERGE for onConflictDoUpdate with excluded and returning', () => {
		const q = db
			.insert(users)
			.values({ id: 1, name: 'Ann' })
			.onConflictDoUpdate({ target: users.id, set: { name: excluded(users.name) } })
			.returning({ id: users.id })
			.toSQL();
		expect(q.sql).toBe(
			'merge into "USERS" using (select cast(? as integer) as "ID", cast(? as varchar(50)) as "NAME" from rdb$database) as "EXCLUDED"'
				+ ' on ("USERS"."ID" = "EXCLUDED"."ID")'
				+ ' when matched then update set "NAME" = "EXCLUDED"."NAME"'
				+ ' when not matched then insert ("ID", "NAME") values ("EXCLUDED"."ID", "EXCLUDED"."NAME")'
				+ ' returning "USERS"."ID"',
		);
		expect(q.params).toEqual([1, 'Ann']);
	});

	it('defaults the target to the primary key and adds setWhere / targetWhere', () => {
		const q = db
			.insert(users)
			.values({ id: 1, name: 'Ann' })
			.onConflictDoUpdate({
				target: users.id,
				set: { city: 'Cluj' },
				setWhere: sql`${users.city} is null`,
				targetWhere: sql`${users.id} > 0`,
			})
			.toSQL().sql;
		expect(q).toContain('on ("USERS"."ID" = "EXCLUDED"."ID" and ("USERS"."ID" > 0))');
		expect(q).toContain('when matched and ("USERS"."CITY" is null) then update set "CITY" = ?');

		expect(db.insert(users).values({ id: 1, name: 'Ann' }).onConflictDoNothing().toSQL().sql).toBe(
			'merge into "USERS" using (select cast(? as integer) as "ID", cast(? as varchar(50)) as "NAME" from rdb$database) as "EXCLUDED"'
				+ ' on ("USERS"."ID" = "EXCLUDED"."ID")'
				+ ' when not matched then insert ("ID", "NAME") values ("EXCLUDED"."ID", "EXCLUDED"."NAME")',
		);
	});

	it('uses a table-level composite primary key', () => {
		const members = firebirdTable('members', { a: integer('a'), b: integer('b') }, (t) => [primaryKey({ columns: [t.a, t.b] })]);
		expect(db.insert(members).values({ a: 1, b: 2 }).onConflictDoNothing().toSQL().sql).toContain(
			'on ("MEMBERS"."A" = "EXCLUDED"."A" and "MEMBERS"."B" = "EXCLUDED"."B")',
		);
	});

	it('splits multi-row upserts into one MERGE per row', () => {
		const q = db.insert(users).values([{ id: 1, name: 'A' }, { id: 2, name: 'B' }]).onConflictDoNothing().toSQL();
		expect(q.sql.split(';\n')).toHaveLength(2);
		expect(q.params).toEqual([1, 'A', 2, 'B']);
	});

	it('reports missing targets clearly', () => {
		const logs = firebirdTable('logs', { msg: varchar('msg', { length: 10 }) });
		expect(() => db.insert(logs).values({ msg: 'x' }).onConflictDoNothing().toSQL()).toThrow(/no primary key/);
		expect(() =>
			db.insert(users).values({ name: 'no id' } as any).onConflictDoUpdate({ target: users.id, set: { name: 'x' } }).toSQL(),
		).toThrow(/"id" must have a value/);
	});

	it('maps column types to Firebird CAST types', () => {
		const t = firebirdTable('t', {
			a: text('a'),
			b: json('b'),
			c: varchar('c'),
			d: real('d'),
			e: numeric('e'),
			f: numeric('f', { precision: 10, scale: 2 }),
			g: timestamp('g'),
			h: uuid('h'),
			i: int128('i'),
			j: decfloat('j', { precision: 16 }),
			k: timestamp('k', { withTimezone: true }),
			l: time('l', { withTimezone: true }),
		});
		expect([t.a, t.b, t.c, t.d, t.e, t.f, t.g, t.h, t.i, t.j, t.k, t.l].map(firebirdCastType)).toEqual([
			'blob sub_type text',
			'blob sub_type text',
			'varchar(8191)',
			'float',
			'numeric(18, 6)',
			'numeric(10, 2)',
			'timestamp',
			'char(16) character set octets',
			'int128',
			'decfloat(16)',
			'timestamp with time zone',
			'time with time zone',
		]);
	});
});

describe('procedures and functions', () => {
	const addOne = firebirdProcedure('add_one', { input: { x: 'integer' }, output: { y: 'integer' }, body: 'begin y = x + 1; suspend; end' });
	const noArgs = firebirdProcedure('cleanup', { body: 'begin end' });
	const twice = firebirdFunction('twice', { schema: firebirdSchema('math'), input: { x: 'integer' }, returns: 'bigint', body: 'begin return x * 2; end' });
	const render = (q: ReturnType<typeof sql>) => new FirebirdDialect().sqlToQuery(q);

	it('runs, selects from and calls them', () => {
		expect(render(executeProcedure(addOne, 41))).toMatchObject({ sql: 'execute procedure "ADD_ONE"(?)', params: [41] });
		expect(render(executeProcedure(noArgs)).sql).toBe('execute procedure "CLEANUP"');
		expect(render(selectProcedure(addOne, 1)).sql).toBe('select * from "ADD_ONE"(?)');
		const q = db.select({ doubled: callFunction<number>(twice, users.id) }).from(users).toSQL();
		expect(q.sql).toBe('select "MATH"."TWICE"("USERS"."ID") from "USERS"');
	});

	it('runs and calls the routines of a package', () => {
		const util = firebirdPackage('util', { header: 'begin end' });
		const sales = firebirdPackage('util', { schema: 'sales', header: 'begin end' });
		expect(render(selectProcedure(util.procedure('add_one'), 1)).sql).toBe('select * from "UTIL"."ADD_ONE"(?)');
		expect(render(executeProcedure(sales.procedure('cleanup'))).sql).toBe('execute procedure "SALES"."UTIL"."CLEANUP"');
		const q = db.select({ doubled: callFunction<number>(util.function('twice'), users.id) }).from(users).toSQL();
		expect(q.sql).toBe('select "UTIL"."TWICE"("USERS"."ID") from "USERS"');
	});

	it('refuses other objects', () => {
		expect(() => executeProcedure(twice as never)).toThrow(/takes a procedure/);
		expect(() => callFunction(addOne as never)).toThrow(/takes a function/);
	});
});

describe("drizzle-orm's PostgreSQL operators", () => {
	const render = (q: ReturnType<typeof sql>) => new FirebirdDialect().sqlToQuery(q);

	it('rewrites ilike and notIlike to lower() like lower()', () => {
		expect(db.select({ id: users.id }).from(users).where(pg.ilike(users.name, 'a%')).toSQL()).toEqual({
			sql: 'select "ID" from "USERS" where lower("USERS"."NAME") like lower(?)',
			params: ['a%'],
		});
		const both = db.select({ id: users.id }).from(users).where(and(pg.notIlike(users.name, 'x%'), pg.ilike(users.name, users.name))).toSQL();
		expect(both.sql).toBe('select "ID" from "USERS" where (lower("USERS"."NAME") not like lower(?) and lower("USERS"."NAME") like lower("USERS"."NAME"))');
	});

	it('rewrites them in subqueries, select lists, updates, deletes and raw SQL', () => {
		const sub = db.select({ id: users.id }).from(users).where(pg.ilike(users.name, 'a%'));
		expect(db.select().from(users).where(pg.inArray(users.id, sub)).toSQL().sql).toContain('where lower("USERS"."NAME") like lower(?))');
		const aliased = db.select().from(sub.as('s')).toSQL().sql;
		expect(aliased).toContain('lower("USERS"."NAME") like lower(?)');
		expect(db.select({ m: sql<boolean>`${pg.ilike(users.name, 'a%')}`.as('m') }).from(users).toSQL().sql).toBe(
			'select lower("USERS"."NAME") like lower(cast(? as varchar(2) character set utf8)) as "M" from "USERS"',
		);
		expect(db.update(users).set({ name: 'x' }).where(pg.ilike(users.name, 'a%')).toSQL().sql).toBe(
			'update "USERS" set "NAME" = ? where lower("USERS"."NAME") like lower(?)',
		);
		expect(db.delete(users).where(pg.notIlike(users.name, 'a%')).toSQL().sql).toBe('delete from "USERS" where lower("USERS"."NAME") not like lower(?)');
		expect(render(sql`select 1 from rdb$database where ${'Ann'} ilike ${'a%'}`).sql).toBe('select 1 from rdb$database where lower(?) like lower(?)');
	});

	it('leaves other SQL alone', () => {
		const q = sql`select ${users.name} from ${users} where ${users.name} like ${'a%'}`;
		expect(render(q).sql).toBe('select "USERS"."NAME" from "USERS" where "USERS"."NAME" like ?');
	});

	it('refuses the array operators with a clear error', () => {
		const tags = sql.identifier('tags');
		expect(() => render(sql`select 1 from rdb$database where ${pg.arrayContains(tags as never, [1])}`)).toThrow(/arrayContains\(\) \(@>\) is not supported: Firebird has no array operators/);
		expect(() => db.select().from(users).where(pg.arrayOverlaps(users.id as never, [1])).toSQL()).toThrow(/arrayOverlaps/);
	});
});

describe('values in select lists', () => {
	it('casts values written in sql`…` to their types', () => {
		const q = db
			.select({
				greeting: sql<string>`${'hi '} || ${users.name}`,
				next: sql<number>`${users.id} + ${1}`.as('next'),
				big: sql`${2 ** 40}`,
				ratio: sql`${0.5}`,
				flag: sql`${true}`,
				at: sql`${new Date(0)}`,
				huge: sql`${2n ** 70n}`,
				bytes: sql`${new Uint8Array([1, 2])}`,
				long: sql`${'x'.repeat(9000)}`,
			})
			.from(users)
			.toSQL();
		expect(q.sql).toBe(
			'select cast(? as varchar(3) character set utf8) || "NAME", "ID" + cast(? as integer) as "NEXT", cast(? as bigint), ' +
				'cast(? as double precision), cast(? as boolean), cast(? as timestamp), cast(? as int128), cast(? as varchar(2) character set octets), ' +
				'cast(? as blob sub_type text character set utf8) from "USERS"',
		);
		expect(q.params.slice(0, 2)).toEqual(['hi ', 1]);
	});

	it('counts characters, not bytes, and keeps an empty string castable', () => {
		const q = db.select({ a: sql`${'ăîș'}`, b: sql`${''}` }).from(users).toSQL();
		expect(q.sql).toBe('select cast(? as varchar(3) character set utf8), cast(? as varchar(1) character set utf8) from "USERS"');
	});

	it('leaves column-bound values, placeholders, nulls and the rest of the query alone', () => {
		const q = db
			.select({ p: sql`${sql.placeholder('x')}`, n: sql`coalesce(${users.name}, ${null})`, id: users.id })
			.from(users)
			.where(and(eq(users.name, 'ann'), sql`${users.id} > ${1}`))
			.limit(5)
			.toSQL();
		expect(q.sql).toBe('select ?, coalesce("NAME", ?), "ID" from "USERS" where ("USERS"."NAME" = ? and "USERS"."ID" > ?) fetch next ? rows only');
	});

	it('casts in subqueries and unions too', () => {
		const sub = db.select({ tag: sql`${'t'}`.as('tag') }).from(users).as('s');
		expect(db.select().from(sub).toSQL().sql).toBe('select "TAG" from (select cast(? as varchar(1) character set utf8) as "TAG" from "USERS") "S"');
		const union = db.select({ v: sql`${1}` }).from(users).union(db.select({ v: sql`${2}` }).from(users)).toSQL().sql;
		expect(union).toBe('select cast(? as integer) from "USERS" union select cast(? as integer) from "USERS"');
	});
});
