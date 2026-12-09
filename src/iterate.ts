import { is } from 'drizzle-orm/entity';
import { FirebirdPreparedQuery } from './session.js';

/** A query builder or prepared query, as returned by db.select()... or .prepare(). */
type Executable = { execute(placeholderValues?: Record<string, unknown>): Promise<unknown> };

type RowOf<T extends Executable> = Awaited<ReturnType<T['execute']>> extends (infer R)[] ? R : never;

/**
 * Stream a select's rows instead of loading them all:
 *
 * ```ts
 * for await (const user of iterate(db.select().from(users).where(gt(users.id, 100)))) {
 *   ...
 * }
 * ```
 *
 * Rows are fetched in chunks (node-firebird `fetchSize`, default 200) with
 * backpressure, and mapped exactly like `await query` results. Works inside
 * transactions; with a pool, one connection is held until the loop ends.
 * Breaking out of the loop early closes the cursor.
 */
export function iterate<T extends Executable>(query: T, placeholderValues: Record<string, unknown> = {}): AsyncGenerator<RowOf<T>> {
	const candidate = query as unknown as { _prepare?: () => unknown };
	const prepared = typeof candidate._prepare === 'function' ? candidate._prepare() : query;
	if (!is(prepared, FirebirdPreparedQuery)) {
		throw new TypeError('drizzle-firebird: iterate() needs a query built from a drizzle-firebird database');
	}
	return prepared.iterator(placeholderValues);
}
