import { entityKind, is } from 'drizzle-orm/entity';
import { customType, PgSchema, type PgTableExtraConfigValue, PgSequence, pgSequence, PgTable, pgView, QueryBuilder, ViewBuilder } from 'drizzle-orm/pg-core';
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

/* ------------------------------------------------------------------ */
/*  Triggers, procedures and functions                                 */
/* ------------------------------------------------------------------ */

export type FirebirdTriggerEvent = 'insert' | 'update' | 'delete';

/**
 * `SQL SECURITY` (Firebird 4+): whose privileges the PSQL runs with: its
 * owner's (`'definer'`) or the caller's (`'invoker'`). Left out, the
 * database's default applies (invoker, unless changed).
 */
export type FirebirdSqlSecurity = 'definer' | 'invoker';

/** A table's SQL SECURITY: see sqlSecurity(). */
export class FirebirdTableSqlSecurity {
	static readonly [entityKind]: string = 'FirebirdTableSqlSecurity';
	constructor(readonly value: FirebirdSqlSecurity) {}
}

/**
 * A table's `SQL SECURITY` (Firebird 4+): whose privileges its computed
 * columns and checks run with. Put it with the table's indexes and keys:
 *
 * ```ts
 * export const orders = firebirdTable('orders', { … }, () => [sqlSecurity('definer')]);
 * ```
 *
 * Only the kit reads it; queries are unchanged.
 */
export function sqlSecurity(value: FirebirdSqlSecurity): PgTableExtraConfigValue {
	return new FirebirdTableSqlSecurity(value) as unknown as PgTableExtraConfigValue;
}

export interface FirebirdTriggerConfig {
	/** The table the trigger is on (its schema is the trigger's). */
	table: PgTable;
	timing: 'before' | 'after';
	/** One event, or several (`['insert', 'update']`): a multi-action trigger. */
	events: FirebirdTriggerEvent | FirebirdTriggerEvent[];
	/** POSITION: the order among the table's triggers of the same timing. Default 0. */
	position?: number;
	/** INACTIVE when false. Default true. */
	active?: boolean;
	/** SQL SECURITY (Firebird 4+). */
	sqlSecurity?: FirebirdSqlSecurity;
	/** The PSQL after `AS`: optional declarations, then `begin … end`. */
	body: string | SQL;
}

/** A table trigger: see firebirdTrigger(). */
export class FirebirdTrigger {
	static readonly [entityKind]: string = 'FirebirdTrigger';
	constructor(
		readonly name: string,
		readonly config: FirebirdTriggerConfig,
	) {}
}

/**
 * A table trigger, created and kept up to date by the kit (`generate`, `push`):
 *
 * ```ts
 * export const usersBiu = firebirdTrigger('users_biu', {
 *   table: users, timing: 'before', events: ['insert', 'update'],
 *   body: 'begin new.email = lower(new.email); end',
 * });
 * ```
 */
export function firebirdTrigger(name: string, config: FirebirdTriggerConfig): FirebirdTrigger {
	return new FirebirdTrigger(name, config);
}

/** A parameter: its type (`'integer'`, `'varchar(20)'`, …), or the type with `notNull` and a default. */
export type FirebirdParameter = string | { type: string; notNull?: boolean; default?: string | number | boolean | null | SQL };

interface FirebirdRoutineConfig {
	/** Firebird 6 schema: a firebirdSchema() or its name. */
	schema?: PgSchema | string;
	/** Input parameters, in order. */
	input?: Record<string, FirebirdParameter>;
	/** SQL SECURITY (Firebird 4+). */
	sqlSecurity?: FirebirdSqlSecurity;
	/** The PSQL after `AS`: optional declarations, then `begin … end`. */
	body: string | SQL;
}

export interface FirebirdProcedureConfig extends FirebirdRoutineConfig {
	/** Output parameters (RETURNS), in order. */
	output?: Record<string, FirebirdParameter>;
}

export interface FirebirdFunctionConfig extends FirebirdRoutineConfig {
	/** The return type. */
	returns: string;
	deterministic?: boolean;
}

/** A stored procedure: see firebirdProcedure(), or a package's procedure(). */
export class FirebirdProcedure {
	static readonly [entityKind]: string = 'FirebirdProcedure';
	constructor(
		readonly name: string,
		readonly config: FirebirdProcedureConfig,
		/** The package it is declared in: then the kit leaves it to the package. */
		readonly inPackage?: FirebirdPackage,
	) {}
}

/** A PSQL function (Firebird 3+): see firebirdFunction(), or a package's function(). */
export class FirebirdFunction {
	static readonly [entityKind]: string = 'FirebirdFunction';
	constructor(
		readonly name: string,
		readonly config: FirebirdFunctionConfig,
		/** The package it is declared in: then the kit leaves it to the package. */
		readonly inPackage?: FirebirdPackage,
	) {}
}

export interface FirebirdPackageConfig {
	/** Firebird 6 schema: a firebirdSchema() or its name. */
	schema?: PgSchema | string;
	/** The package header, the PSQL after `AS`: `begin` and the declarations of its public procedures and functions, then `end`. */
	header: string | SQL;
	/** SQL SECURITY (Firebird 4+), for all the package's routines. */
	sqlSecurity?: FirebirdSqlSecurity;
	/** The package body, the PSQL after `AS`: `begin` and the routines' implementations (and private ones), then `end`. */
	body?: string | SQL;
}

/** A package (Firebird 3+): see firebirdPackage(). */
export class FirebirdPackage {
	static readonly [entityKind]: string = 'FirebirdPackage';
	constructor(
		readonly name: string,
		readonly config: FirebirdPackageConfig,
	) {}

	/** One of the package's procedures, for executeProcedure() and selectProcedure(). */
	procedure(name: string): FirebirdProcedure {
		return new FirebirdProcedure(name, { schema: this.config.schema, body: '' }, this);
	}

	/** One of the package's functions, for callFunction(). */
	function(name: string): FirebirdFunction {
		return new FirebirdFunction(name, { schema: this.config.schema, returns: '', body: '' }, this);
	}
}

/**
 * A package (Firebird 3+), created and kept up to date by the kit. `header`
 * declares the public routines, `body` implements them; both are the PSQL
 * after `AS`, as Firebird stores them:
 *
 * ```ts
 * export const util = firebirdPackage('util', {
 *   header: `begin
 *     procedure add_one(x integer) returns (y integer);
 *     function twice(x integer) returns bigint;
 *   end`,
 *   body: `begin
 *     procedure add_one(x integer) returns (y integer) as begin y = x + 1; suspend; end
 *     function twice(x integer) returns bigint as begin return x * 2; end
 *   end`,
 * });
 * await db.execute(selectProcedure(util.procedure('add_one'), 41)); // [{ Y: 42 }]
 * await db.select({ doubled: callFunction(util.function('twice'), users.id) }).from(users);
 * ```
 */
export function firebirdPackage(name: string, config: FirebirdPackageConfig): FirebirdPackage {
	return new FirebirdPackage(name, config);
}

/**
 * A stored procedure, created and kept up to date by the kit. Run it with
 * executeProcedure(), or select from it (one with `suspend`) with selectProcedure():
 *
 * ```ts
 * export const addOne = firebirdProcedure('add_one', {
 *   input: { x: 'integer' }, output: { y: 'integer' },
 *   body: 'begin y = x + 1; suspend; end',
 * });
 * const rows = await db.execute(selectProcedure(addOne, 41)); // [{ Y: 42 }]
 * ```
 */
export function firebirdProcedure(name: string, config: FirebirdProcedureConfig): FirebirdProcedure {
	return new FirebirdProcedure(name, config);
}

/**
 * A PSQL function (Firebird 3+), created and kept up to date by the kit.
 * Call it in queries with callFunction():
 *
 * ```ts
 * export const twice = firebirdFunction('twice', { input: { x: 'integer' }, returns: 'bigint', body: 'begin return x * 2; end' });
 * await db.select({ doubled: callFunction(twice, users.id) }).from(users);
 * ```
 */
export function firebirdFunction(name: string, config: FirebirdFunctionConfig): FirebirdFunction {
	return new FirebirdFunction(name, config);
}

function routineName(routine: FirebirdProcedure | FirebirdFunction): SQL {
	const schema = routine.config.schema;
	const schemaName = schema === undefined ? undefined : typeof schema === 'string' ? schema : schema.schemaName;
	const parts = [schemaName, routine.inPackage?.name, routine.name].filter((p): p is string => !!p);
	return sql.join(parts.map((p) => sql.identifier(p)), sql`.`);
}

function argumentList(args: unknown[]): SQL {
	return args.length ? sql`(${sql.join(args.map((a) => sql`${a}`), sql`, `)})` : sql``;
}

/** `EXECUTE PROCEDURE p(…)`: run with db.execute(); the result holds the output parameters. */
export function executeProcedure(procedure: FirebirdProcedure, ...args: unknown[]): SQL {
	if (!is(procedure, FirebirdProcedure)) throw new TypeError('drizzle-firebird: executeProcedure() takes a procedure from firebirdProcedure()');
	return sql`execute procedure ${routineName(procedure)}${argumentList(args)}`;
}

/** `SELECT * FROM p(…)`, for a selectable procedure (one with `suspend`): run with db.execute(). */
export function selectProcedure(procedure: FirebirdProcedure, ...args: unknown[]): SQL {
	if (!is(procedure, FirebirdProcedure)) throw new TypeError('drizzle-firebird: selectProcedure() takes a procedure from firebirdProcedure()');
	return sql`select * from ${routineName(procedure)}${argumentList(args)}`;
}

/** A call of a PSQL function, for use in queries: `callFunction(twice, users.id)`. */
export function callFunction<T = unknown>(fn: FirebirdFunction, ...args: unknown[]): SQL<T> {
	if (!is(fn, FirebirdFunction)) throw new TypeError('drizzle-firebird: callFunction() takes a function from firebirdFunction()');
	return sql<T>`${routineName(fn)}(${sql.join(args.map((a) => sql`${a}`), sql`, `)})`;
}

/* ------------------------------------------------------------------ */
/*  Domains                                                            */
/* ------------------------------------------------------------------ */

const DOMAIN = Symbol.for('drizzle-firebird:domain');

export interface FirebirdDomainConfig {
	/** The base type: `'integer'`, `'varchar(20)'`, `'numeric(10, 2)'`, … */
	type: string;
	notNull?: boolean;
	default?: string | number | boolean | null | SQL;
	/** The check, on `value`: `sql\`value > 0\`` or `'value > 0'`. */
	check?: string | SQL;
	/** Firebird 6 schema: a firebirdSchema() or its name. */
	schema?: PgSchema | string;
}

/** A domain: call it to declare a column of that domain, `positiveInt('qty')`. */
export interface FirebirdDomain<TData = unknown> {
	(name: string): ReturnType<ReturnType<typeof customType<{ data: TData; driverData: unknown; config: { domain: FirebirdDomain<TData> } }>>>;
	readonly domainName: string;
	readonly config: FirebirdDomainConfig;
	readonly [DOMAIN]: true;
}

export function isFirebirdDomain(value: unknown): value is FirebirdDomain {
	return typeof value === 'function' && (value as { [DOMAIN]?: boolean })[DOMAIN] === true;
}

/**
 * A domain (a named type with its default, NOT NULL and check), created and
 * kept up to date by the kit. Columns of the domain are declared by calling it:
 *
 * ```ts
 * export const positiveInt = firebirdDomain<number>('positive_int', { type: 'integer', check: sql`value > 0` });
 * export const items = firebirdTable('items', { qty: positiveInt('qty').notNull() });
 * ```
 *
 * `TData` is the column's TypeScript type (what node-firebird returns for the base type).
 */
export function firebirdDomain<TData = unknown>(name: string, config: FirebirdDomainConfig): FirebirdDomain<TData> {
	const column = customType<{ data: TData; driverData: unknown; config: { domain: FirebirdDomain<TData> } }>({
		// queries cast to the base type; the kit writes the domain
		dataType: () => config.type,
	});
	const domain = ((columnName: string) => column(columnName, { domain })) as FirebirdDomain<TData>;
	Object.defineProperties(domain, {
		domainName: { value: name, enumerable: true },
		config: { value: config, enumerable: true },
		[DOMAIN]: { value: true },
	});
	return domain;
}
