import { entityKind, is } from 'drizzle-orm/entity';
import { Param, Placeholder, SQL, sql, type Query } from 'drizzle-orm/sql';
import * as drizzleUtils from 'drizzle-orm/utils';

const { getTableColumns } = drizzleUtils;
// Runtime export of drizzle-orm marked @internal (absent from its .d.ts).
const orderSelectedFields = (drizzleUtils as any).orderSelectedFields as (fields: Record<string, unknown>) => { path: string[]; field: unknown }[];
import { PgColumn, PgDialect, getTableConfig, type PgDialectConfig, type PgTable } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm/table';
import { EXCLUDED_ALIAS, type FirebirdUpsertConfig } from './insert.js';
import { rewriteOperators } from './operators.js';
import { castField } from './params.js';
import type { PgInsertConfig, PgSelectConfig, PgUpdateConfig } from 'drizzle-orm/pg-core';

/**
 * How table / column / alias names are written into SQL.
 *
 * - `'upper'` (default): simple identifiers (`[A-Za-z_][A-Za-z0-9_$]*`) are
 *   upper-cased before quoting, so `firebirdTable('users', { id: integer('id') })`
 *   matches a table created with plain `CREATE TABLE users (id INTEGER)`
 *   (Firebird stores unquoted identifiers in upper case). Anything else
 *   (mixed punctuation, spaces, …) is quoted verbatim.
 * - `'preserve'`: always quote the name exactly as written (use this when the
 *   schema was created with quoted, case-sensitive identifiers).
 */
export type FirebirdIdentifierCase = 'upper' | 'preserve';

export interface FirebirdDialectConfig extends PgDialectConfig {
	identifierCase?: FirebirdIdentifierCase;
}

/** One SQL statement per row, produced for multi-row inserts. */
export class FirebirdStatementList extends SQL {
	static override readonly [entityKind]: string = 'FirebirdStatementList';

	constructor(readonly statements: SQL[]) {
		super(sql.join(statements, sql.raw(';\n')).queryChunks);
	}
}

/** A query that has to be executed as several statements, in order, atomically. */
export interface FirebirdQuery extends Query {
	statements?: Query[];
}

/** Primary-key columns: column-level .primaryKey() or a table-level primaryKey(). */
function primaryKeyColumns(table: PgTable): PgColumn[] {
	const config = getTableConfig(table);
	const single = config.columns.filter((col) => col.primary);
	return single.length > 0 ? single : (config.primaryKeys[0]?.columns ?? []);
}

/**
 * Firebird type for CAST(? AS ...) in an upsert's source row. Firebird cannot
 * infer the type of a parameter in a bare select list, so each value is cast
 * to its column's type.
 */
export function firebirdCastType(column: PgColumn): string {
	const type = column.getSQLType().toLowerCase().trim();
	if (/^(text|json|jsonb)$/.test(type)) return 'blob sub_type text';
	if (type === 'varchar' || type === 'character varying') return 'varchar(8191)';
	if (type === 'char' || type === 'character') return 'char(1)';
	if (type === 'real') return 'float';
	if (type === 'numeric' || type === 'decimal') return 'numeric(18, 6)';
	if (/^(numeric|decimal)\(\d+\)$/.test(type)) return type.replace(')', ', 0)');
	if (type === 'serial' || type === 'smallserial') return 'integer';
	if (type === 'bigserial') return 'bigint';
	return type.replace(/^character varying/, 'varchar').replace(/^character/, 'char');
}

const SIMPLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/**
 * SQL dialect for Firebird 3+.
 *
 * It reuses drizzle's pg-core query builders (schema definitions, operators,
 * select/insert/update/delete builders) and rewrites the parts of the
 * generated SQL where Firebird differs from PostgreSQL:
 *
 * - `?` positional parameters,
 * - identifier case folding (see {@link FirebirdIdentifierCase}),
 * - `OFFSET n ROWS FETCH NEXT m ROWS ONLY` instead of `LIMIT/OFFSET`,
 * - `FOR UPDATE WITH LOCK [SKIP LOCKED]` row locking,
 * - un-parenthesised `UNION [ALL]` (Firebird has no INTERSECT/EXCEPT),
 * - one `INSERT` statement per row, omitting columns that should take their
 *   database default (Firebird < 5 has neither multi-row `VALUES` nor
 *   `DEFAULT` in a values list).
 */
/** Columns and values of each row of a multi-row insert, for {@link FirebirdDialect.sqlToQuery}. */
const insertRows = new WeakMap<SQL, { shape: PgColumn[]; values: (Param | SQL)[] }>();

function sameColumns(a: PgColumn[], b: PgColumn[]): boolean {
	return a.length === b.length && a.every((col, i) => col === b[i]);
}

/** Driver values of a row, or undefined when it holds anything but plain values (SQL, placeholders). */
function plainParams(values: (Param | SQL)[]): unknown[] | undefined {
	const params: unknown[] = [];
	for (const value of values) {
		// instanceof rather than is(): this runs for every value of every row
		if (!(value instanceof Param) || value.value instanceof Placeholder) return undefined;
		const mapped = value.value === null ? null : value.encoder.mapToDriverValue(value.value);
		if (mapped instanceof SQL) return undefined;
		params.push(mapped);
	}
	return params;
}

export class FirebirdDialect extends PgDialect {
	static override readonly [entityKind]: string = 'FirebirdDialect';

	readonly identifierCase: FirebirdIdentifierCase;

	constructor(config: FirebirdDialectConfig = {}) {
		const { identifierCase = 'upper', ...pgConfig } = config;
		super(pgConfig);
		this.identifierCase = identifierCase;
		// drizzle passes these around unbound (sql.toQuery({ escapeName: this.escapeName }))
		this.escapeName = this.escapeName.bind(this);
		this.escapeParam = this.escapeParam.bind(this);
	}

	override escapeName(name: string): string {
		const folded = this.identifierCase === 'upper' && SIMPLE_IDENTIFIER.test(name) ? name.toUpperCase() : name;
		return `"${folded.replace(/"/g, '""')}"`;
	}

	override escapeParam(_num: number): string {
		return '?';
	}

	override async migrate(): Promise<void> {
		throw new Error('drizzle-firebird: migrations are not supported (drizzle-kit has no Firebird dialect). Manage DDL yourself.');
	}

	private buildPagination(limit: PgSelectConfig['limit'], offset: PgSelectConfig['offset']): SQL | undefined {
		const hasLimit = typeof limit === 'object' || (typeof limit === 'number' && limit >= 0);
		const chunks: SQL[] = [];
		if (offset) chunks.push(sql` offset ${offset} rows`);
		if (hasLimit) chunks.push(sql` fetch next ${limit} rows only`);
		return chunks.length ? sql.join(chunks) : undefined;
	}

	override buildSelectQuery(config: PgSelectConfig): SQL {
		const { limit, offset, lockingClause, setOperators, distinct } = config;
		if (distinct && distinct !== true) {
			throw new Error('drizzle-firebird: SELECT DISTINCT ON is not supported by Firebird');
		}

		// Firebird can't type a bare parameter in a select list: values in sql`…` are cast there
		const fields = (config.fieldsFlat ?? orderSelectedFields(config.fields)) as NonNullable<PgSelectConfig['fieldsFlat']>;
		const fieldsFlat = fields.map((f) => {
			const field = castField(f.field);
			return field === f.field ? f : { ...f, field };
		});
		const base = super.buildSelectQuery({
			...config,
			fieldsFlat,
			limit: undefined,
			offset: undefined,
			lockingClause: undefined,
			setOperators: [],
		});

		const parts: SQL[] = [base];
		const pagination = this.buildPagination(limit, offset);
		if (pagination) parts.push(pagination);

		if (lockingClause) {
			if (lockingClause.strength !== 'update') {
				throw new Error(`drizzle-firebird: FOR ${lockingClause.strength.toUpperCase()} is not supported, use .for('update')`);
			}
			if (lockingClause.config.noWait) {
				throw new Error('drizzle-firebird: NOWAIT is a transaction option in Firebird; start the transaction with { wait: false } instead');
			}
			const of = lockingClause.config.of;
			const ofSql = of
				? sql` of ${sql.join((Array.isArray(of) ? of : [of]).map((t) => sql`${t}`), sql`, `)}`
				: undefined;
			parts.push(sql` for update${ofSql} with lock`);
			if (lockingClause.config.skipLocked) parts.push(sql` skip locked`);
		}

		// nested selects (subqueries, CTEs, views) are built here: their operators are rewritten here too
		const query = rewriteOperators(sql.join(parts));
		return setOperators.length > 0 ? this.buildSetOperations(query, setOperators) : query;
	}

	override buildSetOperationQuery({
		leftSelect,
		setOperator: { type, isAll, rightSelect, limit, orderBy, offset },
	}: {
		leftSelect: SQL;
		setOperator: PgSelectConfig['setOperators'][number];
	}): SQL {
		if (type !== 'union') {
			throw new Error(`drizzle-firebird: ${type.toUpperCase()} is not supported by Firebird (only UNION / UNION ALL)`);
		}
		const leftChunk = sql`${leftSelect.getSQL()} `;
		const rightChunk = sql`${rightSelect.getSQL()}`;
		let orderBySql: SQL | undefined;
		if (orderBy && orderBy.length > 0) {
			// Firebird only accepts result-column positions in the ORDER BY of a UNION.
			const selected = orderSelectedFields((rightSelect as any).getSelectedFields?.() ?? {});
			const toPosition = (column: PgColumn) => {
				const index = selected.findIndex(({ field }) => field === column || (is(field, PgColumn) && field.name === column.name));
				return index >= 0 ? sql.raw(String(index + 1)) : sql.identifier(column.name);
			};
			const orderByValues = orderBy.map((item) => {
				if (is(item, PgColumn)) return toPosition(item);
				if (is(item, SQL)) {
					return new SQL(item.queryChunks.map((chunk) => (is(chunk, PgColumn) ? toPosition(chunk) : chunk)));
				}
				return sql`${item}`;
			});
			orderBySql = sql` order by ${sql.join(orderByValues, sql`, `)}`;
		}
		const operatorChunk = sql.raw(`${type} ${isAll ? 'all ' : ''}`);
		const pagination = this.buildPagination(limit, offset);
		return sql`${leftChunk}${operatorChunk}${rightChunk}${orderBySql}${pagination}`;
	}

	override buildUpdateQuery(config: PgUpdateConfig): SQL {
		if (config.from || (config.joins && config.joins.length > 0)) {
			throw new Error('drizzle-firebird: UPDATE ... FROM / JOIN is not supported by Firebird; use a subquery in WHERE or MERGE');
		}
		return super.buildUpdateQuery(config);
	}

	override buildInsertQuery(config: PgInsertConfig): SQL {
		const { table, values: valuesOrSelect, onConflict, returning, select, overridingSystemValue_ } = config;
		const upsert = (config as PgInsertConfig & { firebirdUpsert?: FirebirdUpsertConfig }).firebirdUpsert;
		if (onConflict) {
			// only reachable through a builder drizzle-firebird did not create (e.g. insert ... select)
			throw new Error('drizzle-firebird: onConflictDoNothing / onConflictDoUpdate are only supported with .values()');
		}
		if (config.withList && config.withList.length > 0) {
			throw new Error('drizzle-firebird: WITH ... INSERT is not supported by Firebird');
		}
		if (select) return super.buildInsertQuery(config);

		const columns = getTableColumns(table);
		const casing = (this as any).casing as { getColumnCasing(col: unknown): string };
		const colEntries = Object.entries(columns).filter(([, col]) => !(col as any).shouldDisableInsert());
		const returningSql = returning
			? sql` returning ${(this as any).buildSelection(returning, { isSingleTable: true })}`
			: undefined;
		const overridingSql = overridingSystemValue_ === true ? sql` overriding system value` : undefined;

		const rows = valuesOrSelect as Record<string, Param | SQL>[];
		const statements = rows.map((row) => {
			const names: SQL[] = [];
			const values: (Param | SQL)[] = [];
			const valueColumns: PgColumn[] = [];
			for (const [fieldName, col] of colEntries) {
				const colValue = row[fieldName];
				let value: Param | SQL | undefined;
				if (colValue === undefined || (is(colValue, Param) && colValue.value === undefined)) {
					if (col.defaultFn !== undefined) {
						const r = col.defaultFn();
						value = is(r, SQL) ? r : sql.param(r, col);
					} else if (!col.default && col.onUpdateFn !== undefined) {
						const r = col.onUpdateFn();
						value = is(r, SQL) ? r : sql.param(r, col);
					}
					// otherwise: leave the column out so the database default applies
				} else {
					value = colValue;
				}
				if (value !== undefined) {
					names.push(sql`${sql.identifier(casing.getColumnCasing(col))}`);
					values.push(value);
					valueColumns.push(col);
				}
			}
			if (upsert) return this.buildMerge(table, upsert, valueColumns, values, returning);
			const body = names.length
				? sql` (${sql.join(names, sql`, `)})${overridingSql} values (${sql.join(values, sql`, `)})`
				: sql` default values`;
			const statement = sql`insert into ${table}${body}${returningSql}`;
			if (rows.length > 1) insertRows.set(statement, { shape: valueColumns, values });
			return statement;
		});

		return statements.length === 1 ? statements[0]! : new FirebirdStatementList(statements);
	}

	/**
	 * One upserted row as a Firebird MERGE. The proposed row is the `excluded`
	 * source, so `excluded(col)` / `excluded.col` work as in PostgreSQL:
	 *
	 *   merge into T
	 *   using (select cast(? as type) as "C", ... from rdb$database) as "EXCLUDED"
	 *   on (T."K" = "EXCLUDED"."K" [and targetWhere])
	 *   [when matched [and setWhere] then update set ...]
	 *   when not matched then insert (...) values ("EXCLUDED"."C", ...)
	 *   [returning T."C", ...]
	 */
	private buildMerge(
		table: PgTable,
		upsert: FirebirdUpsertConfig,
		columns: PgColumn[],
		values: (Param | SQL)[],
		returning: PgInsertConfig['returning'],
	): SQL {
		const casing = (this as any).casing as { getColumnCasing(col: unknown): string };
		const nameOf = (col: { name: string }) => (is(col, PgColumn) ? casing.getColumnCasing(col) : col.name);
		const source = sql.identifier(EXCLUDED_ALIAS);

		const target = upsert.target ?? primaryKeyColumns(table);
		if (target.length === 0) {
			throw new Error(`drizzle-firebird: upsert on "${getTableName(table)}" needs a target: the table has no primary key`);
		}
		const provided = new Set(columns.map(nameOf));
		for (const col of target) {
			if (!provided.has(nameOf(col))) {
				throw new Error(`drizzle-firebird: upsert target column "${nameOf(col)}" must have a value in every row`);
			}
		}

		const sourceColumns = columns.map(
			(col, i) => sql`cast(${values[i]} as ${sql.raw(firebirdCastType(col))}) as ${sql.identifier(nameOf(col))}`,
		);
		const on = target.map((col) => sql`${table}.${sql.identifier(nameOf(col))} = ${source}.${sql.identifier(nameOf(col))}`);
		if (upsert.targetWhere) on.push(sql`(${upsert.targetWhere})`);

		const matched =
			upsert.action === 'update'
				? sql` when matched${upsert.setWhere ? sql` and (${upsert.setWhere})` : undefined} then update set ${this.buildUpdateSet(table, upsert.set as any)}`
				: undefined;
		const insertNames = columns.map((col) => sql.identifier(nameOf(col)));
		const insertValues = columns.map((col) => sql`${source}.${sql.identifier(nameOf(col))}`);
		const returningSql = returning
			? sql` returning ${(this as any).buildSelection(returning, { isSingleTable: false })}`
			: undefined;

		return sql`merge into ${table} using (select ${sql.join(sourceColumns, sql`, `)} from rdb$database) as ${source} on (${sql.join(on, sql` and `)})${matched} when not matched then insert (${sql.join(insertNames, sql`, `)}) values (${sql.join(insertValues, sql`, `)})${returningSql}`;
	}

	override sqlToQuery(sqlObj: SQL, invokeSource?: 'indexes' | undefined): FirebirdQuery {
		if (is(sqlObj, FirebirdStatementList)) {
			// Multi-row inserts: rows with the same columns share the SQL text; only their values are mapped.
			const templates: { shape: PgColumn[]; query: Query }[] = [];
			const statements = sqlObj.statements.map((s) => {
				const row = insertRows.get(s);
				const params = row && plainParams(row.values);
				if (row && params) {
					const template = templates.find((t) => sameColumns(t.shape, row.shape));
					if (template) return { sql: template.query.sql, params };
				}
				const query = super.sqlToQuery(rewriteOperators(s), invokeSource);
				if (row && params && query.params.length === params.length) templates.push({ shape: row.shape, query });
				return query;
			});
			return {
				sql: statements.map((s) => s.sql).join(';\n'),
				params: statements.flatMap((s) => s.params),
				statements,
			};
		}
		// drizzle-orm's PostgreSQL operators (ilike, …) in Firebird SQL
		return super.sqlToQuery(rewriteOperators(sqlObj), invokeSource);
	}
}
