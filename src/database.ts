import { entityKind } from 'drizzle-orm/entity';
import { DefaultLogger, type Logger } from 'drizzle-orm/logger';
import { PgDatabase, type PgInsertBuilder, type PgTable } from 'drizzle-orm/pg-core';
import {
	createTableRelationsHelpers,
	extractTablesRelationalConfig,
	type ExtractTablesWithRelations,
	type RelationalSchemaConfig,
	type TablesRelationalConfig,
} from 'drizzle-orm/relations';
import type { Casing } from 'drizzle-orm/utils';
import { FirebirdDialect, type FirebirdIdentifierCase } from './dialect.js';
import { FirebirdInsertBuilder } from './insert.js';
import { installRelationalQueries } from './relational.js';
import {
	FirebirdSession,
	type FirebirdClient,
	type FirebirdExecutor,
	type FirebirdQueryResultHKT,
	type FirebirdTransaction,
	type FirebirdTransactionConfig,
} from './session.js';

// The database class and its factory, shared by the node-firebird entry
// (driver.ts) and the browser entry (wasm.ts): no runtime node-firebird here.

export interface FirebirdDrizzleConfig<TSchema extends Record<string, unknown> = Record<string, never>> {
	logger?: boolean | Logger;
	casing?: Casing;
	/** See {@link FirebirdIdentifierCase}. Default `'upper'`. */
	identifierCase?: FirebirdIdentifierCase;
	/** Tables and relations, to enable `db.query.<table>.findMany()` / `findFirst()`. */
	schema?: TSchema;
}

export class FirebirdDatabase<
	TFullSchema extends Record<string, unknown> = Record<string, never>,
	TSchema extends TablesRelationalConfig = ExtractTablesWithRelations<TFullSchema>,
> extends PgDatabase<FirebirdQueryResultHKT, TFullSchema, TSchema> {
	static override readonly [entityKind]: string = 'FirebirdDatabase';

	constructor(...args: ConstructorParameters<typeof PgDatabase<FirebirdQueryResultHKT, TFullSchema, TSchema>>) {
		super(...args);
		installRelationalQueries(this);
	}

	override insert<TTable extends PgTable>(table: TTable): PgInsertBuilder<TTable, FirebirdQueryResultHKT> {
		const self = this as unknown as { session: unknown; dialect: unknown };
		return new FirebirdInsertBuilder(table, self.session as any, self.dialect as any) as any;
	}

	/**
	 * Run `transaction` in a Firebird transaction: committed when it resolves, rolled back when it throws.
	 * `config` takes drizzle's isolationLevel/accessMode plus node-firebird's TransactionOptions (wait, waitTimeout, …).
	 */
	override transaction<T>(
		transaction: (tx: FirebirdTransaction<TFullSchema, TSchema>) => Promise<T>,
		config?: FirebirdTransactionConfig,
	): Promise<T> {
		return super.transaction(transaction as (tx: unknown) => Promise<T>, config);
	}
}

export type FirebirdDatabaseWithClient<
	TClient extends FirebirdClient | FirebirdExecutor = FirebirdClient,
	TSchema extends Record<string, unknown> = Record<string, never>,
> = FirebirdDatabase<TSchema> & {
	$client: TClient;
};

export function construct<TClient extends FirebirdClient | FirebirdExecutor, TSchema extends Record<string, unknown>>(
	client: TClient,
	config: FirebirdDrizzleConfig<TSchema> = {},
): FirebirdDatabaseWithClient<TClient, TSchema> {
	const dialect = new FirebirdDialect({ casing: config.casing, identifierCase: config.identifierCase });
	const logger = config.logger === true ? new DefaultLogger() : config.logger === false ? undefined : config.logger;
	let schema: RelationalSchemaConfig<TablesRelationalConfig> | undefined;
	if (config.schema) {
		const tables = extractTablesRelationalConfig(config.schema, createTableRelationsHelpers);
		schema = { fullSchema: config.schema, schema: tables.tables, tableNamesMap: tables.tableNamesMap };
	}
	const session = new FirebirdSession(client, dialect, schema, { logger });
	const db = new FirebirdDatabase(dialect, session as any, schema as any) as FirebirdDatabaseWithClient<TClient, TSchema>;
	db.$client = client;
	return db;
}
