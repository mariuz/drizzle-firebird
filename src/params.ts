import { Column } from 'drizzle-orm/column';
import { is } from 'drizzle-orm/entity';
import { Param, Placeholder, SQL, sql, StringChunk } from 'drizzle-orm/sql';

/*
 * Firebird can't infer the type of a parameter in a select list:
 * `select ?`, `select name || ?`, `select id + ?`, `select lower(?)` fail
 * with "Data type unknown" (SQL error -804). So in select lists, values
 * written in sql`…` are cast to a type read from the JavaScript value:
 *
 *   db.select({ greeting: sql`${'hi '} || ${users.name}` })
 *   → select cast(? as varchar(3) character set utf8) || "USERS"."NAME"
 *
 * Values drizzle binds to a column (eq(col, v), inserts, updates) are typed
 * by that column already, and placeholders are only known at run time: both
 * stay as they are. Outside select lists, Firebird takes a parameter's type
 * from what it is compared with, so nothing is cast there.
 */

const INT32 = 2 ** 31;
const INT64 = 2n ** 63n;
/** The longest UTF8 VARCHAR, in characters (32765 bytes / 4). */
const MAX_UTF8_CHARS = 8191;
const MAX_OCTETS = 32765;

/** The Firebird type to cast a value to, or undefined when the value says nothing (null, objects). */
export function valueCastType(value: unknown): string | undefined {
	switch (typeof value) {
		case 'string': {
			const length = [...value].length;
			return length > MAX_UTF8_CHARS ? 'blob sub_type text character set utf8' : `varchar(${Math.max(1, length)}) character set utf8`;
		}
		case 'number':
			if (!Number.isInteger(value)) return 'double precision';
			return value >= -INT32 && value < INT32 ? 'integer' : 'bigint';
		case 'bigint':
			return value >= -INT64 && value < INT64 ? 'bigint' : 'int128';
		case 'boolean':
			return 'boolean';
		case 'object':
			if (value instanceof Date) return 'timestamp';
			if (value instanceof Uint8Array) {
				return value.length > MAX_OCTETS ? 'blob sub_type binary' : `varchar(${Math.max(1, value.length)}) character set octets`;
			}
			return undefined;
		default:
			return undefined;
	}
}

/** A value of sql`…` not tied to a column: a raw value, or sql.param() without a column encoder. */
function unboundValue(chunk: unknown): { value: unknown } | undefined {
	if (is(chunk, Param)) {
		if (is(chunk.encoder, Column) || is(chunk.value, Placeholder)) return undefined;
		return { value: chunk.value };
	}
	if (chunk === null || chunk === undefined || typeof chunk === 'function') return undefined;
	if (typeof chunk === 'object' && !(chunk instanceof Date) && !(chunk instanceof Uint8Array)) return undefined;
	return { value: chunk };
}

function castChunk(chunk: unknown): unknown {
	if (is(chunk, StringChunk)) return chunk;
	if (is(chunk, SQL)) return castParams(chunk);
	if (is(chunk, SQL.Aliased)) {
		const inner = castParams(chunk.sql);
		return inner === chunk.sql ? chunk : withFields(chunk, { sql: inner });
	}
	if (Array.isArray(chunk)) {
		let changed = false;
		const next = chunk.map((c) => {
			const n = castChunk(c);
			if (n !== c) changed = true;
			return n;
		});
		return changed ? next : chunk;
	}
	const unbound = unboundValue(chunk);
	const type = unbound && valueCastType(unbound.value);
	return type ? sql`cast(${chunk} as ${sql.raw(type)})` : chunk;
}

/** A copy of a drizzle object with some fields replaced: keeps its class and the rest (a decoder, an alias, …). */
function withFields<T extends object>(value: T, fields: Partial<T>): T {
	return Object.assign(Object.create(Object.getPrototypeOf(value)) as T, value, fields);
}

/** The SQL with its unbound values cast to their types: the same object when there are none. */
export function castParams(query: SQL): SQL {
	let out: unknown[] | undefined;
	query.queryChunks.forEach((chunk, i) => {
		const next = castChunk(chunk);
		if (next !== chunk) out ??= query.queryChunks.slice(0, i);
		out?.push(next);
	});
	return out ? withFields(query, { queryChunks: out as SQL['queryChunks'] }) : query;
}

/** A select-list field with its unbound values cast (columns and other fields as they are). */
export function castField<T>(field: T): T {
	if (is(field, SQL)) return castParams(field) as T;
	if (is(field, SQL.Aliased)) return castChunk(field) as T;
	return field;
}
