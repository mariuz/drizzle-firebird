import * as Firebird from 'node-firebird';
import { entityKind } from 'drizzle-orm/entity';
import { DefaultLogger, type Logger } from 'drizzle-orm/logger';
import { PgDatabase, type PgInsertBuilder, type PgTable } from 'drizzle-orm/pg-core';
import { FirebirdInsertBuilder } from './insert.js';
import type { Casing } from 'drizzle-orm/utils';
import { FirebirdDialect, type FirebirdIdentifierCase } from './dialect.js';
import {
	FirebirdSession,
	type FirebirdClient,
	type FirebirdQueryResultHKT,
	type FirebirdTransaction,
	type FirebirdTransactionConfig,
} from './session.js';

export interface FirebirdDrizzleConfig {
	logger?: boolean | Logger;
	casing?: Casing;
	/** See {@link FirebirdIdentifierCase}. Default `'upper'`. */
	identifierCase?: FirebirdIdentifierCase;
}

export class FirebirdDatabase extends PgDatabase<FirebirdQueryResultHKT> {
	static override readonly [entityKind]: string = 'FirebirdDatabase';

	/**
	 * Run `transaction` in a Firebird transaction: committed when it resolves, rolled back when it throws.
	 * `config` takes drizzle's isolationLevel/accessMode plus node-firebird's TransactionOptions (wait, waitTimeout, …).
	 */
	override insert<TTable extends PgTable>(table: TTable): PgInsertBuilder<TTable, FirebirdQueryResultHKT> {
		const self = this as unknown as { session: unknown; dialect: unknown };
		return new FirebirdInsertBuilder(table, self.session as any, self.dialect as any) as any;
	}

	override transaction<T>(
		transaction: (tx: FirebirdTransaction<Record<string, never>, Record<string, never>>) => Promise<T>,
		config?: FirebirdTransactionConfig,
	): Promise<T> {
		return super.transaction(transaction as (tx: unknown) => Promise<T>, config);
	}
}

export type FirebirdDatabaseWithClient<TClient extends FirebirdClient = FirebirdClient> = FirebirdDatabase & {
	$client: TClient;
};

function construct<TClient extends FirebirdClient>(client: TClient, config: FirebirdDrizzleConfig = {}): FirebirdDatabaseWithClient<TClient> {
	const dialect = new FirebirdDialect({ casing: config.casing, identifierCase: config.identifierCase });
	const logger = config.logger === true ? new DefaultLogger() : config.logger === false ? undefined : config.logger;
	const session = new FirebirdSession(client, dialect, undefined, { logger });
	const db = new FirebirdDatabase(dialect, session as any, undefined) as FirebirdDatabaseWithClient<TClient>;
	db.$client = client;
	return db;
}

/**
 * Create a drizzle database on top of node-firebird.
 *
 * ```ts
 * // an existing attachment or pool
 * const db = drizzle(attachment);
 * const db = drizzle(Firebird.pool(10, options));
 *
 * // or let drizzle-firebird create a pool (blobAsText defaults to true)
 * const db = drizzle({ connection: { host, port, database, user, password }, poolSize: 10 });
 * const db = drizzle('firebird://SYSDBA:masterkey@localhost:3050//var/lib/firebird/data/app.fdb');
 * ```
 */
export function drizzle<TClient extends FirebirdClient>(client: TClient, config?: FirebirdDrizzleConfig): FirebirdDatabaseWithClient<TClient>;
export function drizzle<TClient extends FirebirdClient>(config: FirebirdDrizzleConfig & { client: TClient }): FirebirdDatabaseWithClient<TClient>;
export function drizzle(
	config: FirebirdDrizzleConfig & { connection: Firebird.Options | string; poolSize?: number },
): FirebirdDatabaseWithClient<Firebird.ConnectionPool>;
export function drizzle(connection: string, config?: FirebirdDrizzleConfig & { poolSize?: number }): FirebirdDatabaseWithClient<Firebird.ConnectionPool>;
export function drizzle(...params: any[]): FirebirdDatabaseWithClient<any> {
	const [first, second] = params;
	if (isClient(first)) return construct(first, second);
	if (typeof first === 'string') {
		const { poolSize = 10, ...config } = second ?? {};
		return construct(Firebird.pool(poolSize, withDefaults(first)), config);
	}
	if (first && typeof first === 'object' && 'client' in first) {
		const { client, ...config } = first;
		return construct(client, config);
	}
	if (first && typeof first === 'object' && 'connection' in first) {
		const { connection, poolSize = 10, ...config } = first;
		return construct(Firebird.pool(poolSize, withDefaults(connection)), config);
	}
	throw new TypeError('drizzle-firebird: expected a node-firebird Database or pool, a connection string, or a config object');
}

/** Options for pools created here: text BLOBs (text(), json()) must come back as strings. */
function withDefaults(connection: Firebird.Options | string): Firebird.Options | string {
	if (typeof connection !== 'string') return { blobAsText: true, ...connection };
	// URI forms can be parsed into options; other connection-string forms are passed through as-is.
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(connection) ? { blobAsText: true, ...Firebird.parseConnectionUri(connection) } : connection;
}

function isClient(value: unknown): value is FirebirdClient {
	if (!value || typeof value !== 'object') return false;
	const v = value as Record<string, unknown>;
	return typeof v.executeAsync === 'function' || typeof v.getAsync === 'function';
}

export namespace drizzle {
	/** A database that only builds SQL (`.toSQL()`); executing a query throws. */
	export function mock(config?: FirebirdDrizzleConfig): FirebirdDatabaseWithClient<never> {
		const unavailable = () => Promise.reject(new Error('drizzle-firebird: this is a mock database'));
		return construct({ executeAsync: unavailable, queryAsync: unavailable } as any, config) as any;
	}
}
