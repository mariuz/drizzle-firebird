import { PgSchema } from 'drizzle-orm/pg-core';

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
	return new PgSchema(name);
}
