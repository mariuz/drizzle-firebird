import { is } from 'drizzle-orm/entity';
import {
	getTableConfig,
	getViewConfig,
	PgColumn,
	PgMaterializedView,
	PgSchema,
	PgSequence,
	PgTable,
	PgView,
	type IndexedColumn,
} from 'drizzle-orm/pg-core';
import { SQL } from 'drizzle-orm/sql';
import { FirebirdDialect, type FirebirdIdentifierCase } from '../dialect.js';
import type { Casing } from 'drizzle-orm/utils';
import { FirebirdFunction, FirebirdPackage, FirebirdProcedure, FirebirdTableSqlSecurity, FirebirdTrigger, isFirebirdDomain, type FirebirdDomain, type FirebirdParameter } from '../schema.js';

/*
 * A snapshot is the database structure drizzle-firebird manages, in
 * Firebird's own terms: names as stored in the system tables, types in their
 * canonical spelling, defaults and checks as the SQL text Firebird keeps. The
 * schema side (fromSchema) and the database side (introspect) both produce
 * one, so `generate` diffs two snapshots and `pull` round-trips.
 */

export interface FirebirdColumnSnapshot {
	name: string;
	/** Canonical Firebird type: `INTEGER`, `VARCHAR(50)`, `BLOB SUB_TYPE TEXT`, … */
	type: string;
	notNull: boolean;
	/** The default's SQL text (`'x'`, `CURRENT_TIMESTAMP`, `1`). */
	default?: string;
	identity?: 'always' | 'byDefault';
	/** Identity START WITH, when not the default. */
	identityStart?: number;
	/** Identity INCREMENT BY, when not 1 (Firebird 4+). */
	identityIncrement?: number;
	/** Computed column (`GENERATED ALWAYS AS (…)`): the expression, without the outer parentheses. */
	generated?: string;
}

export interface FirebirdKeySnapshot {
	name: string;
	columns: string[];
}

export type FirebirdReferentialAction = 'no action' | 'cascade' | 'set null' | 'set default';

export interface FirebirdForeignKeySnapshot {
	name: string;
	columns: string[];
	tableTo: string;
	schemaTo?: string;
	columnsTo: string[];
	onDelete: FirebirdReferentialAction;
	onUpdate: FirebirdReferentialAction;
}

export interface FirebirdIndexSnapshot {
	name: string;
	/** Empty for an expression index. */
	columns: string[];
	/** Expression index (`COMPUTED BY (…)`): the expression, without the outer parentheses. */
	expression?: string;
	unique: boolean;
	descending: boolean;
	/** Partial index condition (Firebird 5+). */
	where?: string;
}

export interface FirebirdCheckSnapshot {
	name: string;
	/** The condition, without `CHECK ( )`. */
	value: string;
}

export interface FirebirdTableSnapshot {
	name: string;
	/** Firebird 6 schema; absent for PUBLIC / no schemas. */
	schema?: string;
	columns: Record<string, FirebirdColumnSnapshot>;
	primaryKey?: FirebirdKeySnapshot;
	uniques: Record<string, FirebirdKeySnapshot>;
	foreignKeys: Record<string, FirebirdForeignKeySnapshot>;
	indexes: Record<string, FirebirdIndexSnapshot>;
	checks: Record<string, FirebirdCheckSnapshot>;
	/** SQL SECURITY (Firebird 4+); absent for the database's default. */
	sqlSecurity?: 'definer' | 'invoker';
}

export interface FirebirdSequenceSnapshot {
	name: string;
	schema?: string;
	/** START WITH, when not the default. */
	startWith?: number;
	/** INCREMENT BY, when not 1. */
	increment?: number;
}

export interface FirebirdViewSnapshot {
	name: string;
	schema?: string;
	/** The query, as Firebird keeps it (the text after `AS`). */
	definition: string;
	/** The view's columns as the database reports them (introspection only; `pull` types the view with them). */
	columns?: Record<string, { name: string; type: string }>;
}

export interface FirebirdDomainSnapshot {
	name: string;
	schema?: string;
	type: string;
	notNull?: boolean;
	/** The default, as SQL. */
	default?: string;
	/** The check on VALUE, without `CHECK (…)`. */
	check?: string;
}

/** How a column of a domain spells its type: the domain's quoted name. */
export function domainRef(domain: { name: string; schema?: string }): string {
	const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
	return domain.schema ? `${q(domain.schema)}.${q(domain.name)}` : q(domain.name);
}

/**
 * The snapshot with each column of a domain given the domain's type, NOT NULL
 * and default instead, and no domains: how drizzle-firebird read databases
 * before it knew domains, for comparing with a schema that declares none.
 */
export function inlineDomains(snapshot: FirebirdSnapshot): FirebirdSnapshot {
	const byRef = new Map(Object.values(snapshot.domains ?? {}).map((d) => [domainRef(d), d]));
	if (!byRef.size) return snapshot;
	const tables = Object.fromEntries(
		Object.entries(snapshot.tables).map(([key, table]) => [
			key,
			{
				...table,
				columns: Object.fromEntries(
					Object.entries(table.columns).map(([name, column]) => {
						const d = byRef.get(column.type);
						if (!d) return [name, column];
						const def = column.default ?? (column.identity ? undefined : d.default);
						return [name, { ...column, type: d.type, notNull: column.notNull || !!d.notNull, ...(def !== undefined ? { default: def } : {}) }];
					}),
				),
			},
		]),
	);
	return { ...snapshot, tables, domains: {} };
}

export type FirebirdTriggerEvent = 'insert' | 'update' | 'delete';

export interface FirebirdTriggerSnapshot {
	name: string;
	/** Firebird 6: the schema of the trigger and its table. */
	schema?: string;
	table: string;
	timing: 'before' | 'after';
	/** In the order insert, update, delete. */
	events: FirebirdTriggerEvent[];
	position: number;
	active: boolean;
	/** SQL SECURITY (Firebird 4+); absent for the database's default. */
	sqlSecurity?: 'definer' | 'invoker';
	/** The PSQL after `AS`. */
	body: string;
}

export interface FirebirdParameterSnapshot {
	name: string;
	type: string;
	notNull?: boolean;
	/** The default, as SQL. */
	default?: string;
}

export interface FirebirdProcedureSnapshot {
	name: string;
	schema?: string;
	input: FirebirdParameterSnapshot[];
	output: FirebirdParameterSnapshot[];
	sqlSecurity?: 'definer' | 'invoker';
	/** The PSQL after `AS`. */
	body: string;
}

export interface FirebirdFunctionSnapshot {
	name: string;
	schema?: string;
	input: FirebirdParameterSnapshot[];
	returns: string;
	deterministic?: boolean;
	sqlSecurity?: 'definer' | 'invoker';
	/** The PSQL after `AS`. */
	body: string;
}

export interface FirebirdPackageSnapshot {
	name: string;
	schema?: string;
	/** The header, the PSQL after `AS` (`begin … end`). */
	header: string;
	sqlSecurity?: 'definer' | 'invoker';
	/** The body, the PSQL after `AS`; absent for a package without one. */
	body?: string;
}

export interface FirebirdSnapshot {
	version: '1';
	dialect: 'firebird';
	id: string;
	prevId: string;
	/** Firebird 6 schemas created by migrations (not PUBLIC). */
	schemas: string[];
	tables: Record<string, FirebirdTableSnapshot>;
	/** Absent in snapshots written before drizzle-firebird 0.11. */
	sequences?: Record<string, FirebirdSequenceSnapshot>;
	/** Absent in snapshots written before drizzle-firebird 0.11. */
	views?: Record<string, FirebirdViewSnapshot>;
	/** Absent in snapshots written before drizzle-firebird 0.12. Columns of a domain have its domainRef() as their type. */
	domains?: Record<string, FirebirdDomainSnapshot>;
	/** Absent in snapshots written before drizzle-firebird 0.12. */
	triggers?: Record<string, FirebirdTriggerSnapshot>;
	/** Absent in snapshots written before drizzle-firebird 0.12. */
	procedures?: Record<string, FirebirdProcedureSnapshot>;
	/** Absent in snapshots written before drizzle-firebird 0.12. */
	functions?: Record<string, FirebirdFunctionSnapshot>;
	/** Absent in snapshots written before drizzle-firebird 0.12. */
	packages?: Record<string, FirebirdPackageSnapshot>;
}

const EVENTS: FirebirdTriggerEvent[] = ['insert', 'update', 'delete'];

/** Trigger events in their canonical order, without repeats. */
export function triggerEvents(events: readonly string[]): FirebirdTriggerEvent[] {
	for (const e of events) if (!EVENTS.includes(e as FirebirdTriggerEvent)) throw new Error(`drizzle-firebird kit: unknown trigger event ${e}`);
	return EVENTS.filter((e) => events.includes(e));
}

/** PSQL as compared and stored: line endings normalized, trimmed, no final `;`. */
export function psql(body: string): string {
	// Firebird keeps the source without a final `;`
	return body.replace(/\r\n?/g, '\n').trim().replace(/;\s*$/, '').trimEnd();
}

export const EMPTY_SNAPSHOT_ID = '00000000-0000-0000-0000-000000000000';

/** The snapshot format this drizzle-firebird writes. */
export const SNAPSHOT_VERSION = '1';

/**
 * A snapshot as read from a migrations folder, in the current shape: fields
 * added since it was written get their empty values. A snapshot from a newer
 * drizzle-firebird is refused rather than misread.
 */
export function normalizeSnapshot(raw: unknown, where = 'snapshot'): FirebirdSnapshot {
	const s = raw as Partial<FirebirdSnapshot> | null;
	if (!s || typeof s !== 'object' || s.dialect !== 'firebird') throw new Error(`drizzle-firebird kit: ${where} is not a drizzle-firebird snapshot`);
	if (Number(s.version) > Number(SNAPSHOT_VERSION)) {
		throw new Error(`drizzle-firebird kit: ${where} has format ${s.version}, newer than this drizzle-firebird reads (${SNAPSHOT_VERSION}): upgrade drizzle-firebird`);
	}
	return { ...s, version: SNAPSHOT_VERSION, schemas: s.schemas ?? [], tables: s.tables ?? {}, sequences: s.sequences ?? {}, views: s.views ?? {}, domains: s.domains ?? {}, triggers: s.triggers ?? {}, procedures: s.procedures ?? {}, functions: s.functions ?? {}, packages: s.packages ?? {} } as FirebirdSnapshot;
}

export function emptySnapshot(): FirebirdSnapshot {
	return { version: SNAPSHOT_VERSION, dialect: 'firebird', id: EMPTY_SNAPSHOT_ID, prevId: '', schemas: [], tables: {}, sequences: {}, views: {}, domains: {}, triggers: {}, procedures: {}, functions: {}, packages: {} };
}

export function tableKey(table: { name: string; schema?: string }): string {
	return table.schema ? `${table.schema}.${table.name}` : table.name;
}

/* ------------------------------------------------------------------ */
/*  Names                                                              */
/* ------------------------------------------------------------------ */

/** Firebird 3 allows 31 characters in a name: longer generated names get a hash suffix. */
const MAX_NAME = 31;

function fnv1a(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, '0');
}

/** A constraint or index name that fits Firebird 3 (31 characters), stable for the same input. */
export function shortName(name: string): string {
	return name.length <= MAX_NAME ? name : `${name.slice(0, MAX_NAME - 9)}_${fnv1a(name)}`;
}

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

const PG_ONLY = /^(serial|bigserial|smallserial|uuid|inet|cidr|macaddr8?|interval|point|line|geometry|vector|halfvec|sparsevec|bit|tsvector)\b|\[\]$/;

/** A drizzle column's SQL type in Firebird's canonical spelling. */
export function canonicalType(sqlType: string, column?: string): string {
	const t = sqlType.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\s*\(\s*/g, '(').replace(/\s*,\s*/g, ', ').replace(/\s*\)/g, ')');
	const where = column ? ` (column "${column}")` : '';
	if (PG_ONLY.test(t)) {
		throw new Error(`drizzle-firebird kit: "${sqlType}"${where} is a PostgreSQL type with no Firebird equivalent; use a drizzle-firebird column type`);
	}
	switch (t) {
		case 'integer':
		case 'int':
		case 'int4':
			return 'INTEGER';
		case 'smallint':
		case 'int2':
			return 'SMALLINT';
		case 'bigint':
		case 'int8':
			return 'BIGINT';
		case 'int128':
			return 'INT128';
		case 'boolean':
			return 'BOOLEAN';
		case 'real':
		case 'float':
		case 'float4':
			return 'FLOAT';
		case 'double precision':
		case 'float8':
			return 'DOUBLE PRECISION';
		case 'text':
		case 'json':
		case 'jsonb':
		case 'blob sub_type text':
		case 'blob sub_type 1':
			return 'BLOB SUB_TYPE TEXT';
		case 'blob':
		case 'blob sub_type binary':
		case 'blob sub_type 0':
			return 'BLOB SUB_TYPE BINARY';
		case 'date':
			return 'DATE';
		case 'time':
		case 'time without time zone':
			return 'TIME';
		case 'time with time zone':
			return 'TIME WITH TIME ZONE';
		case 'timestamp':
		case 'timestamp without time zone':
			return 'TIMESTAMP';
		case 'timestamp with time zone':
			return 'TIMESTAMP WITH TIME ZONE';
		case 'decfloat':
		case 'decfloat(34)':
			return 'DECFLOAT(34)';
		case 'decfloat(16)':
			return 'DECFLOAT(16)';
		case 'numeric':
			return 'NUMERIC(18, 0)';
		case 'decimal':
			return 'DECIMAL(18, 0)';
		case 'char':
		case 'character':
			return 'CHAR(1)';
		case 'varchar':
		case 'character varying':
			throw new Error(`drizzle-firebird kit: varchar${where} needs a length on Firebird: varchar(name, { length: n })`);
	}
	let m = /^(numeric|decimal)\((\d+)(?:, (\d+))?\)$/.exec(t);
	if (m) return `${m[1]!.toUpperCase()}(${m[2]}, ${m[3] ?? 0})`;
	m = /^(char|character|varchar|character varying)\((\d+)\)(?: character set (\w+))?$/.exec(t);
	if (m) {
		const base = m[1]!.startsWith('char') && !m[1]!.includes('varying') ? 'CHAR' : 'VARCHAR';
		return `${base}(${m[2]})${m[3] ? ` CHARACTER SET ${m[3].toUpperCase()}` : ''}`;
	}
	return sqlType.trim().replace(/\s+/g, ' ').toUpperCase();
}

/* ------------------------------------------------------------------ */
/*  Values                                                             */
/* ------------------------------------------------------------------ */

function pad(n: number, width = 2): string {
	return String(n).padStart(width, '0');
}

/** A JS default value as a Firebird literal. */
export function literal(value: unknown): string {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
	if (typeof value === 'number' || typeof value === 'bigint') return String(value);
	if (value instanceof Date) {
		const d = value;
		return `'${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}'`;
	}
	if (value instanceof Uint8Array) return `x'${Array.from(value, (b) => b.toString(16).padStart(2, '0')).join('')}'`;
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	return `'${text.replace(/'/g, "''")}'`;
}

/* ------------------------------------------------------------------ */
/*  From a drizzle schema                                              */
/* ------------------------------------------------------------------ */

export interface FirebirdSchemaOptions {
	/** As in drizzle(): `'upper'` (default) or `'preserve'`. */
	identifierCase?: FirebirdIdentifierCase;
	/** As in drizzle(): `'snake_case'` / `'camelCase'` column keys. */
	casing?: Casing;
}

const ACTIONS: Record<string, FirebirdReferentialAction> = {
	cascade: 'cascade',
	'set null': 'set null',
	'set default': 'set default',
	restrict: 'no action',
	'no action': 'no action',
};

/**
 * The snapshot of the tables (and Firebird 6 schemas) exported by schema
 * modules, as `drizzle(…, { identifierCase, casing })` would name them.
 */
/** The sqlSecurity() entries of a table's extra config, read as getTableConfig() reads the rest. */
function tableSqlSecurity(table: PgTable): FirebirdTableSqlSecurity[] {
	const t = table as unknown as Record<symbol, unknown>;
	const builder = t[Symbol.for('drizzle:ExtraConfigBuilder')] as ((columns: unknown) => unknown) | undefined;
	if (!builder) return [];
	const extra = builder(t[Symbol.for('drizzle:ExtraConfigColumns')]);
	const values = Array.isArray(extra) ? extra.flat(1) : Object.values(extra as object);
	return values.filter((v): v is FirebirdTableSqlSecurity => is(v, FirebirdTableSqlSecurity));
}

export function fromSchema(modules: Record<string, unknown> | Array<Record<string, unknown>>, options: FirebirdSchemaOptions = {}): FirebirdSnapshot {
	const dialect = new FirebirdDialect({ identifierCase: options.identifierCase, casing: options.casing });
	const casing = (dialect as unknown as { casing: { getColumnCasing(column: PgColumn): string } }).casing;
	/** The name as Firebird stores it (what the dialect's quoting yields). */
	const stored = (name: string) => dialect.escapeName(name).slice(1, -1).replace(/""/g, '"');
	const render = (value: SQL) => {
		const copy = new SQL(value.queryChunks).inlineParams();
		return dialect.sqlToQuery(copy, 'indexes').sql;
	};
	/** An explicit name as stored; a name drizzle derived, shortened to fit Firebird 3. */
	const named = (explicit: string | undefined, derived: string) => (explicit ? stored(explicit) : shortName(stored(derived)));
	const storedSchema = (schema: string | undefined) => {
		const s = schema === undefined ? undefined : stored(schema);
		return s === 'PUBLIC' ? undefined : s;
	};

	const snapshot = emptySnapshot();
	const sequences = snapshot.sequences!;
	const views = snapshot.views!;
	const triggers: FirebirdTrigger[] = [];
	const body = (value: string | SQL) => psql(is(value, SQL) ? dialect.sqlToQuery(new SQL(value.queryChunks).inlineParams()).sql : value);
	const parameters = (params: Record<string, FirebirdParameter> | undefined, where: string): FirebirdParameterSnapshot[] =>
		Object.entries(params ?? {}).map(([key, p]) => {
			const { type, notNull, default: def } = typeof p === 'string' ? { type: p, notNull: false, default: undefined } : p;
			return {
				name: stored(key),
				type: canonicalType(type, `${where}.${key}`),
				...(notNull ? { notNull: true } : {}),
				...(def !== undefined ? { default: is(def, SQL) ? render(def) : literal(def) } : {}),
			};
		});
	const domains = snapshot.domains!;
	const declared = new Map<string, FirebirdDomain>();
	/** A domain's snapshot, once per domain (exported, or reached through a column). */
	const addDomain = (domain: FirebirdDomain): FirebirdDomainSnapshot => {
		const { type, notNull, default: def, check, schema: schemaOption } = domain.config;
		const schema = storedSchema(typeof schemaOption === 'string' || schemaOption === undefined ? schemaOption : schemaOption.schemaName);
		const name = stored(domain.domainName);
		const key = tableKey({ name, schema });
		const seenDomain = declared.get(key);
		if (seenDomain && seenDomain !== domain) throw new Error(`drizzle-firebird kit: domain ${key} is defined twice`);
		if (seenDomain) return domains[key]!;
		declared.set(key, domain);
		addSchema(schema);
		domains[key] = {
			name,
			...(schema ? { schema } : {}),
			type: canonicalType(type, `domain ${key}`),
			...(notNull ? { notNull: true } : {}),
			...(def !== undefined ? { default: is(def, SQL) ? render(def) : literal(def) } : {}),
			...(check !== undefined ? { check: is(check, SQL) ? render(check) : check.trim() } : {}),
		};
		return domains[key]!;
	};
	const routine = (kind: string, value: FirebirdProcedure | FirebirdFunction) => {
		const schemaOption = value.config.schema;
		const schema = storedSchema(typeof schemaOption === 'string' || schemaOption === undefined ? schemaOption : schemaOption.schemaName);
		addSchema(schema);
		const name = stored(value.name);
		const where = `${kind} ${schema ? `${schema}.` : ''}${name}`;
		return {
			name,
			schema,
			where,
			input: parameters(value.config.input, where),
			security: sqlSecurity(value.config.sqlSecurity, where),
			body: body(value.config.body),
		};
	};
	/** `{ sqlSecurity }`, or nothing for the default. */
	const sqlSecurity = (value: unknown, where: string): { sqlSecurity?: 'definer' | 'invoker' } => {
		if (value === undefined) return {};
		if (value !== 'definer' && value !== 'invoker') throw new Error(`drizzle-firebird kit: ${where}: sqlSecurity must be 'definer' or 'invoker'`);
		return { sqlSecurity: value };
	};
	const addSchema = (schema: string | undefined) => {
		if (schema && !snapshot.schemas.includes(schema)) snapshot.schemas.push(schema);
	};
	const seen = new Set<unknown>();
	for (const mod of Array.isArray(modules) ? modules : [modules]) {
		for (const value of Object.values(mod)) {
			if (seen.has(value)) continue;
			seen.add(value);
			if (is(value, PgSchema)) {
				const name = storedSchema(value.schemaName);
				if (name && !snapshot.schemas.includes(name)) snapshot.schemas.push(name);
				continue;
			}
			if (isFirebirdDomain(value)) {
				addDomain(value);
				continue;
			}
			if (is(value, FirebirdTrigger)) {
				triggers.push(value); // after the tables, whose names it needs
				continue;
			}
			if (is(value, FirebirdPackage)) {
				const schemaOption = value.config.schema;
				const schema = storedSchema(typeof schemaOption === 'string' || schemaOption === undefined ? schemaOption : schemaOption.schemaName);
				addSchema(schema);
				const name = stored(value.name);
				const where = `package ${schema ? `${schema}.` : ''}${name}`;
				const pkg: FirebirdPackageSnapshot = {
					name,
					...(schema ? { schema } : {}),
					header: body(value.config.header),
					...sqlSecurity(value.config.sqlSecurity, where),
					...(value.config.body !== undefined ? { body: body(value.config.body) } : {}),
				};
				if (snapshot.packages![tableKey(pkg)]) throw new Error(`drizzle-firebird kit: ${where} is defined twice`);
				snapshot.packages![tableKey(pkg)] = pkg;
				continue;
			}
			// a package's routines are the package's
			if ((is(value, FirebirdProcedure) || is(value, FirebirdFunction)) && value.inPackage) continue;
			if (is(value, FirebirdProcedure)) {
				const { where, ...r } = routine('procedure', value);
				const procedure: FirebirdProcedureSnapshot = {
					name: r.name,
					...(r.schema ? { schema: r.schema } : {}),
					input: r.input,
					output: parameters(value.config.output, where),
					...r.security,
					body: r.body,
				};
				if (snapshot.procedures![tableKey(procedure)]) throw new Error(`drizzle-firebird kit: ${where} is defined twice`);
				snapshot.procedures![tableKey(procedure)] = procedure;
				continue;
			}
			if (is(value, FirebirdFunction)) {
				const { where, ...r } = routine('function', value);
				const fn: FirebirdFunctionSnapshot = {
					name: r.name,
					...(r.schema ? { schema: r.schema } : {}),
					input: r.input,
					returns: canonicalType(value.config.returns, `${where} returns`),
					...(value.config.deterministic ? { deterministic: true } : {}),
					...r.security,
					body: r.body,
				};
				if (snapshot.functions![tableKey(fn)]) throw new Error(`drizzle-firebird kit: ${where} is defined twice`);
				snapshot.functions![tableKey(fn)] = fn;
				continue;
			}
			if (is(value, PgSequence)) {
				const name = stored(value.seqName!);
				const schema = storedSchema(value.schema);
				addSchema(schema);
				const where = `${schema ? `${schema}.` : ''}${name}`;
				const { startWith, increment, minValue, maxValue, cache, cycle } = value.seqOptions ?? {};
				if (minValue !== undefined || maxValue !== undefined || cache !== undefined || cycle) {
					throw new Error(`drizzle-firebird kit: sequence ${where}: Firebird sequences have no minValue, maxValue, cache or cycle`);
				}
				const sequence: FirebirdSequenceSnapshot = { name, ...(schema ? { schema } : {}) };
				const start = Number(startWith ?? 1);
				const step = Number(increment ?? 1);
				if (start !== 0 && start !== 1) sequence.startWith = start;
				if (step !== 1) sequence.increment = step;
				if (sequences[tableKey(sequence)]) throw new Error(`drizzle-firebird kit: sequence ${where} is defined twice`);
				sequences[tableKey(sequence)] = sequence;
				continue;
			}
			if (is(value, PgMaterializedView)) {
				throw new Error('drizzle-firebird kit: Firebird has no materialized views; use firebirdView()');
			}
			if (is(value, PgView)) {
				const config = getViewConfig(value);
				if (config.isExisting) continue;
				const name = stored(config.name);
				const schema = storedSchema(config.schema);
				addSchema(schema);
				const where = `${schema ? `${schema}.` : ''}${name}`;
				if (!config.query) throw new Error(`drizzle-firebird kit: view ${where} has no query`);
				const view: FirebirdViewSnapshot = { name, ...(schema ? { schema } : {}), definition: dialect.sqlToQuery(config.query).sql.trim() };
				if (views[tableKey(view)]) throw new Error(`drizzle-firebird kit: view ${where} is defined twice`);
				views[tableKey(view)] = view;
				continue;
			}
			if (!is(value, PgTable)) continue;
			const config = getTableConfig(value);
			const tableName = stored(config.name);
			const schema = storedSchema(config.schema);
			if (schema && !snapshot.schemas.includes(schema)) snapshot.schemas.push(schema);
			const table: FirebirdTableSnapshot = { name: tableName, schema, columns: {}, uniques: {}, foreignKeys: {}, indexes: {}, checks: {} };
			const where = `${schema ? `${schema}.` : ''}${tableName}`;
			const colName = (column: PgColumn) => stored(casing.getColumnCasing(column));
			const security = tableSqlSecurity(value);
			if (security.length > 1) throw new Error(`drizzle-firebird kit: table ${where} has more than one sqlSecurity()`);
			if (security[0]) Object.assign(table, sqlSecurity(security[0].value, `table ${where}`));

			for (const column of config.columns) {
				const name = colName(column);
				const domain = (column as unknown as { config?: { fieldConfig?: { domain?: unknown } } }).config?.fieldConfig?.domain;
				const col: FirebirdColumnSnapshot = {
					name,
					type: isFirebirdDomain(domain) ? domainRef(addDomain(domain)) : canonicalType(column.getSQLType(), `${where}.${name}`),
					notNull: column.notNull || column.primary,
				};
				const identity = (column as unknown as {
					generatedIdentity?: { type: 'always' | 'byDefault'; sequenceOptions?: { startWith?: number | string; increment?: number | string } };
				}).generatedIdentity;
				const generated = (column as unknown as { generated?: { as: unknown } }).generated;
				if (generated) {
					const as = typeof generated.as === 'function' ? (generated.as as () => unknown)() : generated.as;
					col.generated = is(as, SQL) ? render(as) : literal(as);
					col.notNull = false;
				} else if (identity) {
					col.identity = identity.type;
					const start = Number(identity.sequenceOptions?.startWith ?? 1);
					const increment = Number(identity.sequenceOptions?.increment ?? 1);
					if (start !== 0 && start !== 1) col.identityStart = start;
					if (increment !== 1) col.identityIncrement = increment;
				} else if (column.default !== undefined) {
					col.default = is(column.default, SQL) ? render(column.default) : literal(column.mapToDriverValue(column.default));
				}
				table.columns[name] = col;
				if (column.primary) table.primaryKey = { name: shortName(stored(`${config.name}_pkey`)), columns: [name] };
				if (column.isUnique) {
					const derived = `${config.name}_${column.name}_unique`;
					const uname = named(column.uniqueName === derived ? undefined : column.uniqueName, derived);
					table.uniques[uname] = { name: uname, columns: [name] };
				}
			}
			for (const pk of config.primaryKeys) {
				table.primaryKey = { name: named(pk.name, pk.getName()), columns: pk.columns.map(colName) };
			}
			for (const unique of config.uniqueConstraints) {
				const derived = `${config.name}_${unique.columns.map((c) => c.name).join('_')}_unique`;
				const name = named(unique.getName() === derived ? undefined : unique.getName(), derived);
				table.uniques[name] = { name, columns: unique.columns.map(colName) };
			}
			for (const fk of config.foreignKeys) {
				const ref = fk.reference();
				const target = getTableConfig(ref.foreignTable);
				const name = named(ref.name, fk.getName());
				table.foreignKeys[name] = {
					name,
					columns: ref.columns.map(colName),
					tableTo: stored(target.name),
					...(storedSchema(target.schema) ? { schemaTo: storedSchema(target.schema) } : {}),
					columnsTo: ref.foreignColumns.map(colName),
					onDelete: ACTIONS[fk.onDelete ?? 'no action'] ?? 'no action',
					onUpdate: ACTIONS[fk.onUpdate ?? 'no action'] ?? 'no action',
				};
			}
			for (const index of config.indexes) {
				const ic = index.config;
				const expressions = ic.columns.filter((c) => is(c, SQL)) as SQL[];
				if (expressions.length) {
					if (ic.columns.length > 1) {
						throw new Error(`drizzle-firebird kit: index ${ic.name ?? ''} on ${where}: a Firebird expression index has exactly one expression and no columns`);
					}
					if (!ic.name) throw new Error(`drizzle-firebird kit: expression index on ${where} needs a name: index('name').on(sql\`…\`)`);
					const name = stored(ic.name);
					// sql`upper(${t.name}) desc`: Firebird puts the direction on the index
					const text = render(expressions[0]!);
					const desc = /\s+desc$/i.test(text);
					table.indexes[name] = {
						name,
						columns: [],
						expression: desc ? text.replace(/\s+desc$/i, '') : text.replace(/\s+asc$/i, ''),
						unique: ic.unique,
						descending: desc,
						...(ic.where ? { where: render(ic.where) } : {}),
					};
					continue;
				}
				const columns = ic.columns as IndexedColumn[];
				const orders = new Set(columns.map((c) => c.indexConfig?.order ?? 'asc'));
				if (orders.size > 1) throw new Error(`drizzle-firebird kit: index ${ic.name ?? ''} on ${where} mixes asc and desc; Firebird indexes have one direction`);
				const columnNames = columns.map((c) => stored(casing.getColumnCasing(c as unknown as PgColumn)));
				const name = named(ic.name, `${config.name}_${columnNames.join('_').toLowerCase()}_index`);
				table.indexes[name] = {
					name,
					columns: columnNames,
					unique: ic.unique,
					descending: orders.has('desc'),
					...(ic.where ? { where: render(ic.where) } : {}),
				};
			}
			for (const check of config.checks) {
				const name = stored(check.name);
				table.checks[name] = { name, value: render(check.value) };
			}
			const key = tableKey(table);
			if (snapshot.tables[key]) throw new Error(`drizzle-firebird kit: table ${key} is defined twice`);
			snapshot.tables[key] = table;
		}
	}
	for (const trigger of triggers) {
		const { table, timing, events, position, active, sqlSecurity: security, body: text } = trigger.config;
		if (!is(table, PgTable)) throw new Error(`drizzle-firebird kit: trigger ${trigger.name}: table must be a table from firebirdTable()`);
		const config = getTableConfig(table);
		const schema = storedSchema(config.schema);
		const name = stored(trigger.name);
		const where = `trigger ${schema ? `${schema}.` : ''}${name}`;
		if (timing !== 'before' && timing !== 'after') throw new Error(`drizzle-firebird kit: ${where}: timing must be 'before' or 'after'`);
		const list = triggerEvents(Array.isArray(events) ? events : [events]);
		if (!list.length) throw new Error(`drizzle-firebird kit: ${where} has no events`);
		const snap: FirebirdTriggerSnapshot = {
			name,
			...(schema ? { schema } : {}),
			table: stored(config.name),
			timing,
			events: list,
			position: position ?? 0,
			active: active ?? true,
			...sqlSecurity(security, where),
			body: body(text),
		};
		if (snapshot.triggers![tableKey(snap)]) throw new Error(`drizzle-firebird kit: ${where} is defined twice`);
		snapshot.triggers![tableKey(snap)] = snap;
	}
	return snapshot;
}
