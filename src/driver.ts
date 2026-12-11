import * as Firebird from 'node-firebird';
import { construct, type FirebirdDatabaseWithClient, type FirebirdDrizzleConfig } from './database.js';
import type { FirebirdClient } from './session.js';

export { FirebirdDatabase, type FirebirdDatabaseWithClient, type FirebirdDrizzleConfig } from './database.js';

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
export function drizzle<TClient extends FirebirdClient, TSchema extends Record<string, unknown> = Record<string, never>>(
	client: TClient,
	config?: FirebirdDrizzleConfig<TSchema>,
): FirebirdDatabaseWithClient<TClient, TSchema>;
export function drizzle<TClient extends FirebirdClient, TSchema extends Record<string, unknown> = Record<string, never>>(
	config: FirebirdDrizzleConfig<TSchema> & { client: TClient },
): FirebirdDatabaseWithClient<TClient, TSchema>;
export function drizzle<TSchema extends Record<string, unknown> = Record<string, never>>(
	config: FirebirdDrizzleConfig<TSchema> & { connection: Firebird.Options | string; poolSize?: number },
): FirebirdDatabaseWithClient<Firebird.ConnectionPool, TSchema>;
export function drizzle<TSchema extends Record<string, unknown> = Record<string, never>>(
	connection: string,
	config?: FirebirdDrizzleConfig<TSchema> & { poolSize?: number },
): FirebirdDatabaseWithClient<Firebird.ConnectionPool, TSchema>;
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

/**
 * Options for pools created here: text BLOBs (text(), json()) come back as
 * strings, and BIGINT / NUMERIC values beyond 2^53 as exact strings
 * (numericMode 'safe') rather than rounded numbers, so bigint({ mode: 'bigint' })
 * and numeric() columns read them exactly. Options given win.
 */
export function withDefaults(connection: Firebird.Options | string): Firebird.Options | string {
	const defaults = { blobAsText: true, numericMode: 'safe' } as const;
	if (typeof connection !== 'string') return { ...defaults, ...connection };
	// URI forms can be parsed into options; other connection-string forms are passed through as-is.
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(connection) ? { ...defaults, ...Firebird.parseConnectionUri(connection) } : connection;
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
