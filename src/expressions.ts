import { sql, type SQL, type SQLWrapper } from 'drizzle-orm/sql';

/*
 * Firebird has no ILIKE; drizzle's `ilike()` emits it verbatim. Use these instead.
 */

/** Case-insensitive LIKE: `lower(column) like lower(value)`. */
export function ilike(column: SQLWrapper, value: string | SQLWrapper): SQL {
	return sql`lower(${column}) like lower(${value})`;
}

/** Case-insensitive NOT LIKE. */
export function notIlike(column: SQLWrapper, value: string | SQLWrapper): SQL {
	return sql`lower(${column}) not like lower(${value})`;
}

/** Firebird `CONTAINING`: case-insensitive substring match. */
export function containing(column: SQLWrapper, value: string | SQLWrapper): SQL {
	return sql`${column} containing ${value}`;
}

/** Firebird `STARTING WITH`: case-sensitive prefix match that can use an index. */
export function startingWith(column: SQLWrapper, value: string | SQLWrapper): SQL {
	return sql`${column} starting with ${value}`;
}
