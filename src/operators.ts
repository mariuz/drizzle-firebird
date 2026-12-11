import { is } from 'drizzle-orm/entity';
import { SQL, StringChunk } from 'drizzle-orm/sql';

/*
 * drizzle-orm's PostgreSQL operators, in Firebird SQL. They build
 * sql`${column} ilike ${value}`: an operand, the operator as a string chunk,
 * an operand. The dialect rewrites that shape wherever it appears (in a
 * where, a join, a select list, a raw sql`` written the same way):
 *
 *   ilike(a, b)    → lower(a) like lower(b)
 *   notIlike(a, b) → lower(a) not like lower(b)
 *
 * The array operators (arrayContains, arrayContained, arrayOverlaps: `@>`,
 * `<@`, `&&`) have no Firebird equivalent: Firebird arrays can't be read,
 * written or compared in SQL. They fail here with an error that says so,
 * rather than with a syntax error from the server.
 */

const LIKE: Record<string, string> = { ilike: 'like', 'not ilike': 'not like' };
const ARRAY: Record<string, string> = { '@>': 'arrayContains()', '<@': 'arrayContained()', '&&': 'arrayOverlaps()' };

function operatorOf(chunk: unknown): string | undefined {
	if (!is(chunk, StringChunk)) return undefined;
	const text = chunk.value.join('');
	// drizzle's operators put exactly one space on each side
	if (!/^ \S.* $/.test(text)) return undefined;
	return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function rewriteChunks(chunks: unknown[]): unknown[] {
	let out: unknown[] | undefined;
	for (let i = 0; i < chunks.length; i++) {
		const chunk = chunks[i];
		const op = operatorOf(chunk);
		const between = op !== undefined && i > 0 && i < chunks.length - 1 && !is(chunks[i - 1], StringChunk) && !is(chunks[i + 1], StringChunk);
		if (between && op in ARRAY) {
			throw new Error(`drizzle-firebird: ${ARRAY[op]} (${op}) is not supported: Firebird has no array operators`);
		}
		if (between && op in LIKE) {
			// the left operand is already out (rewritten) when an earlier chunk changed
			const left = out ? out.pop() : rewriteChunk(chunks[i - 1]);
			out ??= chunks.slice(0, i - 1);
			const right = rewriteChunk(chunks[i + 1]);
			out.push(new StringChunk('lower('), left, new StringChunk(`) ${LIKE[op]} lower(`), right, new StringChunk(')'));
			i++; // the right operand is in
			continue;
		}
		const next = rewriteChunk(chunk);
		if (next !== chunk) out ??= chunks.slice(0, i);
		out?.push(next);
	}
	return out ?? chunks;
}

/** A copy of a drizzle object with some fields replaced: keeps its class and the rest (a decoder, inlined params, …). */
function withFields<T extends object>(value: T, fields: Partial<T>): T {
	return Object.assign(Object.create(Object.getPrototypeOf(value)) as T, value, fields);
}

function rewriteChunk(chunk: unknown): unknown {
	if (is(chunk, SQL)) return rewriteOperators(chunk);
	if (is(chunk, SQL.Aliased)) {
		const inner = rewriteOperators(chunk.sql);
		return inner === chunk.sql ? chunk : withFields(chunk, { sql: inner });
	}
	if (Array.isArray(chunk)) return rewriteChunks(chunk);
	return chunk;
}

/** The SQL with drizzle-orm's PostgreSQL operators in Firebird SQL: the same object when there are none. */
export function rewriteOperators(query: SQL): SQL {
	const chunks = rewriteChunks(query.queryChunks);
	return chunks === query.queryChunks ? query : withFields(query, { queryChunks: chunks as SQL['queryChunks'] });
}
