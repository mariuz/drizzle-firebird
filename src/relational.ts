import { Column } from 'drizzle-orm/column';
import { bytesToHex, isBytes } from './bytes.js';
import { entityKind, is } from 'drizzle-orm/entity';
import { and, eq, gte, inArray, lte, or } from 'drizzle-orm/sql/expressions';
import { QueryPromise } from 'drizzle-orm/query-promise';
import {
	getOperators,
	getOrderByOperators,
	normalizeRelation,
	One,
	type Relation,
	type TableRelationalConfig,
	type TablesRelationalConfig,
} from 'drizzle-orm/relations';
import { SQL, sql, type Query } from 'drizzle-orm/sql';
import { getTableUniqueName } from 'drizzle-orm/table';
import type { PgTable } from 'drizzle-orm/pg-core';

/*
 * Relational queries (db.query.<table>.findMany / findFirst) for Firebird.
 *
 * drizzle's pg-core implementation builds one statement with PostgreSQL JSON
 * functions and LATERAL joins, neither of which Firebird has. Here every
 * relation level is its own SELECT built with the core query builder:
 *
 *   root rows                      select ... from users where ... order by ... fetch next ?
 *   with: { posts: true }          select ... from posts where user_id in (?, ?, ...)
 *   with: { posts: { limit: 3 } }  select ... from (select ..., row_number() over
 *                                    (partition by user_id order by ...) as rn
 *                                    from posts where user_id in (...)) where rn between ? and ?
 *
 * and the rows are attached to their parents in JS. That is one query per
 * relation level (chunked for very large key lists), never one per parent row.
 */

/** Config of findMany / findFirst and of each entry in `with` (drizzle's RQB v1 shape). */
interface RelationalQueryConfig {
	columns?: Record<string, boolean | undefined>;
	with?: Record<string, true | RelationalQueryConfig | undefined | false>;
	extras?: Record<string, SQL.Aliased> | ((fields: Record<string, Column>, ops: { sql: typeof sql }) => Record<string, SQL.Aliased>);
	where?: SQL | ((fields: Record<string, Column>, ops: ReturnType<typeof getOperators>) => SQL | undefined);
	orderBy?:
		| SQL
		| Column
		| (SQL | Column)[]
		| ((fields: Record<string, Column>, ops: ReturnType<typeof getOrderByOperators>) => SQL | Column | (SQL | Column)[]);
	limit?: number | ReturnType<typeof sql.placeholder>;
	offset?: number | ReturnType<typeof sql.placeholder>;
}

/** Minimal surface of a FirebirdDatabase / FirebirdTransaction used here. */
interface QueryRunner {
	select(fields: Record<string, unknown>): any;
}

interface RelationalSchema {
	schema: TablesRelationalConfig;
	tableNamesMap: Record<string, string>;
}

/** Keys and values are compared as strings when grouping children under parents. */
function keyOf(values: unknown[]): string {
	return JSON.stringify(values, (_k, v) =>
		typeof v === 'bigint' ? `${v}n` : v instanceof Date ? v.getTime() : isBytes(v) ? bytesToHex(v) : v,
	);
}

/** Largest number of parent keys sent in one child query. */
const KEY_CHUNK = 500;
const HIDDEN = '__fb_';

interface ParentFilter {
	/** Child columns that reference the parent. */
	columns: Column[];
	/** Distinct parent key tuples. */
	keys: unknown[][];
}

async function loadRows(
	runner: QueryRunner,
	rs: RelationalSchema,
	tableConfig: TableRelationalConfig,
	rawConfig: true | RelationalQueryConfig,
	placeholders: Record<string, unknown>,
	parent?: ParentFilter,
): Promise<Record<string, unknown>[]> {
	const config: RelationalQueryConfig = rawConfig === true ? {} : rawConfig;
	const table = tableConfigTable(tableConfig);
	const columns = tableConfig.columns as Record<string, Column>;

	// columns: include mode if any `true`, exclude mode otherwise (same as drizzle)
	let selectedKeys = Object.keys(columns);
	if (config.columns) {
		const listed = Object.entries(config.columns).filter(([k, v]) => v !== undefined && k in columns);
		if (listed.length > 0) {
			const include = listed.some(([, v]) => v === true);
			selectedKeys = include
				? listed.filter(([, v]) => v === true).map(([k]) => k)
				: selectedKeys.filter((k) => !listed.some(([l]) => l === k));
		}
	}
	const selection: Record<string, unknown> = {};
	for (const key of selectedKeys) selection[key] = columns[key];

	if (config.extras) {
		const extras = typeof config.extras === 'function' ? config.extras(columns, { sql }) : config.extras;
		for (const [key, value] of Object.entries(extras)) selection[key] = value;
	}

	// relations to load, and the columns they need from this level
	const relations = Object.entries(config.with ?? {})
		.filter((entry): entry is [string, true | RelationalQueryConfig] => !!entry[1])
		.map(([tsKey, relationConfig]) => {
			const relation = tableConfig.relations[tsKey] as Relation | undefined;
			if (!relation) throw new Error(`drizzle-firebird: "${tableConfig.tsName}" has no relation "${tsKey}"`);
			const normalized = normalizeRelation(rs.schema, rs.tableNamesMap, relation);
			const target = rs.schema[rs.tableNamesMap[getTableUniqueName(relation.referencedTable)]!]!;
			return { tsKey, relation, relationConfig, normalized, target };
		});

	const hidden: string[] = [];
	const hide = (column: Column): string => {
		const name = `${HIDDEN}${hidden.length}`;
		hidden.push(name);
		selection[name] = column;
		return name;
	};
	const relationKeyNames = relations.map((r) => r.normalized.fields.map((f) => hide(f as Column)));
	const parentKeyNames = parent ? parent.columns.map((c) => hide(c)) : [];

	// where: user condition AND (for child levels) the parent keys
	const userWhere = typeof config.where === 'function' ? config.where(columns, getOperators()) : config.where;
	let orderBy = typeof config.orderBy === 'function' ? config.orderBy(columns, getOrderByOperators()) : config.orderBy ?? [];
	if (!Array.isArray(orderBy)) orderBy = [orderBy];

	const rows: Record<string, unknown>[] = [];
	const keyChunks = parent ? chunk(parent.keys, KEY_CHUNK) : [undefined];
	for (const keys of keyChunks) {
		const parentWhere = keys && parentCondition(parent!.columns, keys);
		const where = and(userWhere, parentWhere);
		let query;
		if (parent && (config.limit !== undefined || config.offset !== undefined)) {
			query = partitioned(runner, table, selection, where, orderBy, parent.columns, config.limit, config.offset);
		} else {
			query = runner.select(selection).from(table).where(where);
			if (orderBy.length) query = query.orderBy(...orderBy);
			if (!parent && config.limit !== undefined) query = query.limit(config.limit);
			if (!parent && config.offset !== undefined) query = query.offset(config.offset);
		}
		rows.push(...((await query.execute(placeholders)) as Record<string, unknown>[]));
	}

	// load each relation for all rows of this level at once, then attach
	for (const [index, { tsKey, relation, relationConfig, normalized, target }] of relations.entries()) {
		const names = relationKeyNames[index]!;
		const keys = new Map<string, unknown[]>();
		for (const row of rows) {
			const values = names.map((n) => row[n]);
			if (values.every((v) => v !== null && v !== undefined)) keys.set(keyOf(values), values);
		}
		const children = keys.size
			? await loadRows(runner, rs, target, relationConfig, placeholders, {
				columns: normalized.references as Column[],
				keys: [...keys.values()],
			})
			: [];
		const byParent = new Map<string, Record<string, unknown>[]>();
		for (const child of children) {
			const key = parentKeys.get(child)!;
			let list = byParent.get(key);
			if (!list) byParent.set(key, (list = []));
			list.push(child);
		}
		const isOne = is(relation, One);
		for (const row of rows) {
			const matches = byParent.get(keyOf(names.map((n) => row[n]))) ?? [];
			row[tsKey] = isOne ? (matches[0] ?? null) : matches;
		}
	}

	for (const row of rows) {
		if (parent) parentKeys.set(row, keyOf(parentKeyNames.map((n) => row[n])));
		for (const name of hidden) delete row[name];
	}
	return rows;
}

/** Which parent a child row belongs to, kept off the row itself so results stay plain objects. */
const parentKeys = new WeakMap<object, string>();

function tableConfigTable(tableConfig: TableRelationalConfig): PgTable {
	// TableRelationalConfig has no table reference; find it through any column
	const anyColumn = Object.values(tableConfig.columns)[0] as Column | undefined;
	if (!anyColumn) throw new Error(`drizzle-firebird: table "${tableConfig.tsName}" has no columns`);
	return anyColumn.table as PgTable;
}

function chunk<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

function parentCondition(columns: Column[], keys: unknown[][]): SQL | undefined {
	if (columns.length === 1) return inArray(columns[0]!, keys.map((k) => k[0]));
	return or(...keys.map((k) => and(...columns.map((c, i) => eq(c, k[i])))));
}

/** Per-parent limit/offset: ROW_NUMBER() over each parent's children. */
function partitioned(
	runner: QueryRunner,
	table: PgTable,
	selection: Record<string, unknown>,
	where: SQL | undefined,
	orderBy: (SQL | Column)[],
	partitionBy: Column[],
	limit: RelationalQueryConfig['limit'],
	offset: RelationalQueryConfig['offset'],
) {
	const order = orderBy.length ? orderBy : partitionBy;
	const rowNumber = sql<number>`row_number() over (partition by ${sql.join(partitionBy, sql`, `)} order by ${sql.join(order, sql`, `)})`.as(`${HIDDEN}rn`);
	// Every field gets its own alias: a column the user selected can also be a
	// hidden join key, and a derived table cannot name a column twice.
	const innerSelection: Record<string, unknown> = { [`${HIDDEN}rn`]: rowNumber };
	for (const [index, [key, value]] of Object.entries(selection).entries()) {
		innerSelection[key] = is(value, Column) ? sql`${value}`.mapWith(value).as(`${HIDDEN}c${index}`) : value;
	}
	const inner = runner.select(innerSelection).from(table).where(where).as(`${HIDDEN}q`);
	const outerSelection: Record<string, unknown> = {};
	for (const key of Object.keys(selection)) outerSelection[key] = inner[key];
	const rn = inner[`${HIDDEN}rn`];
	const first = sql`${offset ?? 0} + 1`;
	const conditions = [gte(rn, first)];
	if (limit !== undefined) conditions.push(lte(rn, sql`${offset ?? 0} + ${limit}`));
	return runner.select(outerSelection).from(inner).where(and(...conditions)).orderBy(rn);
}

/** Result of findMany() / findFirst(): awaitable, with execute(), prepare() and toSQL(). */
export class FirebirdRelationalQuery<TResult> extends QueryPromise<TResult> {
	static override readonly [entityKind]: string = 'FirebirdRelationalQuery';

	constructor(
		private runner: QueryRunner,
		private rs: RelationalSchema,
		private tableConfig: TableRelationalConfig,
		private config: RelationalQueryConfig,
		private mode: 'many' | 'first',
	) {
		super();
	}

	override async execute(placeholderValues: Record<string, unknown> = {}): Promise<TResult> {
		const rows = await loadRows(this.runner, this.rs, this.tableConfig, this.config, placeholderValues);
		return (this.mode === 'first' ? rows[0] : rows) as TResult;
	}

	/** Prepared form; each relation level is still a separate statement. */
	prepare(_name?: string): { execute: (placeholderValues?: Record<string, unknown>) => Promise<TResult> } {
		return { execute: (placeholderValues) => this.execute(placeholderValues) };
	}

	/** SQL of the root query only; relations run as separate queries. */
	toSQL(): Query {
		const columns = this.tableConfig.columns as Record<string, Column>;
		const table = tableConfigTable(this.tableConfig);
		return this.runner.select(columns).from(table).toSQL();
	}
}

export class FirebirdRelationalQueryBuilder {
	static readonly [entityKind]: string = 'FirebirdRelationalQueryBuilder';

	constructor(
		private runner: QueryRunner,
		private rs: RelationalSchema,
		private tableConfig: TableRelationalConfig,
	) {}

	findMany(config?: RelationalQueryConfig): FirebirdRelationalQuery<unknown[]> {
		return new FirebirdRelationalQuery(this.runner, this.rs, this.tableConfig, config ?? {}, 'many');
	}

	findFirst(config?: Omit<RelationalQueryConfig, 'limit'>): FirebirdRelationalQuery<unknown> {
		return new FirebirdRelationalQuery(this.runner, this.rs, this.tableConfig, { ...config, limit: 1 }, 'first');
	}
}

/**
 * Replace the pg-core relational query builders PgDatabase created in its
 * constructor (they need PostgreSQL JSON functions) with Firebird ones.
 */
export function installRelationalQueries(db: object): void {
	const internal = db as unknown as {
		_: { schema?: TablesRelationalConfig; tableNamesMap: Record<string, string> };
		query: Record<string, unknown>;
	};
	const schema = internal._.schema;
	if (!schema) return;
	const rs: RelationalSchema = { schema, tableNamesMap: internal._.tableNamesMap };
	for (const [tsName, tableConfig] of Object.entries(schema)) {
		internal.query[tsName] = new FirebirdRelationalQueryBuilder(db as unknown as QueryRunner, rs, tableConfig);
	}
}
