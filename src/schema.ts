import { is } from 'drizzle-orm/entity';
import { PgSchema, PgSequence, pgSequence, pgView, QueryBuilder, ViewBuilder } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm/sql';
import { FirebirdDialect } from './dialect.js';

/** A view whose `.as((qb) => …)` query is built the Firebird way (`FIRST`/`SKIP`, …). */
function withFirebirdQueryBuilder<T>(builder: T): T {
	if (is(builder, ViewBuilder)) {
		const as = builder.as.bind(builder);
		builder.as = ((qb: unknown) =>
			as(typeof qb === 'function' ? (qb as (qb: QueryBuilder) => any)(new QueryBuilder(new FirebirdDialect())) : (qb as any))) as typeof builder.as;
	}
	return builder;
}

/**
 * A Firebird 6 SQL schema. Tables, views and sequences declared on it are
 * rendered qualified, `"SALES"."ORDERS"`:
 *
 * ```ts
 * const sales = firebirdSchema('sales');
 * export const orders = sales.table('orders', { id: integer('id').primaryKey() });
 * ```
 *
 * Tables declared with `firebirdTable()` stay unqualified and resolve through
 * the connection's search path (node-firebird's `searchPath` / `defaultSchema`
 * options; `PUBLIC` by default). Firebird 3–5 have no schemas.
 */
export function firebirdSchema<TName extends string>(name: TName): PgSchema<TName> {
	// pgSchema() refuses 'public'; in Firebird PUBLIC is an ordinary, named schema
	const schema = new PgSchema(name);
	const view = schema.view;
	schema.view = ((viewName: string, columns?: any) => withFirebirdQueryBuilder(view(viewName, columns))) as typeof schema.view;
	return schema;
}

/**
 * A view. Declare it with a query builder or with SQL and its columns:
 *
 * ```ts
 * export const activeUsers = firebirdView('active_users').as((qb) => qb.select().from(users).where(eq(users.active, true)));
 * export const totals = firebirdView('totals', { total: integer('total') }).as(sql`select count(*) as "TOTAL" from "ORDERS"`);
 * ```
 *
 * Select from it like a table. Firebird has no materialized views.
 */
export const firebirdView: typeof pgView = ((name: string, columns?: any) =>
	withFirebirdQueryBuilder(columns ? pgView(name, columns) : pgView(name))) as typeof pgView;

/**
 * A sequence (Firebird generator). Firebird sequences have `startWith` and
 * `increment` only. Use its next value with `nextValue()`.
 */
export const firebirdSequence: typeof pgSequence = pgSequence;

/**
 * `NEXT VALUE FOR` a sequence:
 *
 * ```ts
 * await db.insert(orders).values({ id: nextValue(orderIds), … });
 * ```
 */
export function nextValue(sequence: PgSequence): SQL<number> {
	if (!is(sequence, PgSequence)) throw new TypeError('drizzle-firebird: nextValue() takes a sequence from firebirdSequence()');
	const name = sequence.schema ? sql`${sql.identifier(sequence.schema)}.${sql.identifier(sequence.seqName!)}` : sql.identifier(sequence.seqName!);
	return sql<number>`next value for ${name}`.mapWith(Number);
}
