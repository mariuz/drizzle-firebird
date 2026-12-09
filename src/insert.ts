import { entityKind, is } from 'drizzle-orm/entity';
import { Param, SQL, sql } from 'drizzle-orm/sql';
import { getTableColumns } from 'drizzle-orm/utils';
import * as drizzleUtils from 'drizzle-orm/utils';
import { PgInsertBase, PgInsertBuilder, type PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import type { IndexColumn, PgInsertOnConflictDoUpdateConfig } from 'drizzle-orm/pg-core';

// Runtime export of drizzle-orm marked @internal (absent from its .d.ts).
const mapUpdateSet = (drizzleUtils as any).mapUpdateSet as (table: PgTable, values: Record<string, unknown>) => Record<string, unknown>;

/** Structured ON CONFLICT config, kept so the dialect can turn it into a Firebird MERGE. */
export interface FirebirdUpsertConfig {
	action: 'nothing' | 'update';
	/** Conflict columns; defaults to the primary key. */
	target?: IndexColumn[];
	/** Narrows the rows that count as a conflict (ANDed into MERGE ... ON). */
	targetWhere?: SQL;
	/** Column values for WHEN MATCHED THEN UPDATE SET (already mapped to Params / SQL). */
	set?: Record<string, unknown>;
	/** Only update matched rows that satisfy this (WHEN MATCHED AND ...). */
	setWhere?: SQL;
}

/** Alias of the MERGE source holding the proposed row, as in PostgreSQL's `excluded`. */
export const EXCLUDED_ALIAS = 'excluded';

/**
 * Refer to the value proposed for insertion in an upsert's `set` / `setWhere`,
 * like PostgreSQL's `excluded.column`:
 *
 * ```ts
 * db.insert(users).values(row).onConflictDoUpdate({
 *   target: users.id,
 *   set: { name: excluded(users.name), visits: sql`${users.visits} + 1` },
 * });
 * ```
 */
export function excluded(column: PgColumn): SQL {
	return sql`${sql.identifier(EXCLUDED_ALIAS)}.${sql.identifier(column.name)}`;
}

const toArray = <T>(value: T | T[] | undefined): T[] | undefined =>
	value === undefined ? undefined : Array.isArray(value) ? value : [value];

/**
 * Insert query whose onConflictDoNothing / onConflictDoUpdate keep their
 * configuration instead of pre-rendering PostgreSQL `ON CONFLICT` SQL.
 */
export class FirebirdInsertBase extends PgInsertBase<any, any, any, any, any, any> {
	static override readonly [entityKind]: string = 'FirebirdInsert';

	// Same as PgInsertBase.getSQL at runtime; its declaration is not visible to TypeScript.
	getSQL(): SQL {
		return (this as any).dialect.buildInsertQuery((this as any).config);
	}

	private get insertConfig(): { table: PgTable; firebirdUpsert?: FirebirdUpsertConfig } {
		return (this as any).config;
	}

	override onConflictDoNothing(config: { target?: IndexColumn | IndexColumn[]; where?: SQL } = {}): any {
		this.insertConfig.firebirdUpsert = {
			action: 'nothing',
			target: toArray(config.target),
			targetWhere: config.where,
		};
		return this;
	}

	override onConflictDoUpdate(config: PgInsertOnConflictDoUpdateConfig<any>): any {
		if (config.where && (config.targetWhere || config.setWhere)) {
			throw new Error(
				'You cannot use both "where" and "targetWhere"/"setWhere" at the same time - "where" is deprecated, use "targetWhere" or "setWhere" instead.',
			);
		}
		this.insertConfig.firebirdUpsert = {
			action: 'update',
			target: toArray(config.target),
			targetWhere: config.targetWhere,
			set: mapUpdateSet(this.insertConfig.table, config.set as Record<string, unknown>),
			setWhere: config.setWhere ?? config.where,
		};
		return this;
	}
}

/** `db.insert(table)` for Firebird: same API as pg-core, with Firebird upserts. */
export class FirebirdInsertBuilder extends PgInsertBuilder<any, any, any> {
	static override readonly [entityKind]: string = 'FirebirdInsertBuilder';

	override values(values: Record<string, unknown> | Record<string, unknown>[]): any {
		const self = this as any;
		const rows = Array.isArray(values) ? values : [values];
		if (rows.length === 0) {
			throw new Error('values() must be called with at least one value');
		}
		const columns = getTableColumns(self.table) as Record<string, PgColumn>;
		const mapped = rows.map((entry) => {
			const result: Record<string, unknown> = {};
			for (const key of Object.keys(entry)) {
				const value = entry[key];
				result[key] = is(value, SQL) ? value : new Param(value, columns[key]);
			}
			return result;
		});
		const insert = new FirebirdInsertBase(
			self.table,
			mapped as any,
			self.session,
			self.dialect,
			self.withList,
			false,
			self.overridingSystemValue_,
		) as any;
		return insert.setToken(self.authToken);
	}
}
