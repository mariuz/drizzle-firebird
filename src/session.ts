import type * as Firebird from 'node-firebird';
import { entityKind } from 'drizzle-orm/entity';
import { NoopLogger, type Logger } from 'drizzle-orm/logger';
import { PgPreparedQuery, PgSession, PgTransaction, type PgInsertBuilder, type PgTable } from 'drizzle-orm/pg-core';
import { FirebirdInsertBuilder } from './insert.js';
import { installRelationalQueries } from './relational.js';
import type {
	PgQueryResultHKT,
	PgTransactionConfig,
	PreparedQueryConfig,
	SelectedFieldsOrdered,
} from 'drizzle-orm/pg-core';
import type { RelationalSchemaConfig, TablesRelationalConfig } from 'drizzle-orm/relations';
import { fillPlaceholders, sql, type Query, type SQL } from 'drizzle-orm/sql';
import * as drizzleUtils from 'drizzle-orm/utils';
import type { Assume } from 'drizzle-orm/utils';

// Runtime export of drizzle-orm marked @internal (absent from its .d.ts).
const mapResultRow = (drizzleUtils as any).mapResultRow as (
	columns: SelectedFieldsOrdered,
	row: unknown[],
	joinsNotNullableMap: Record<string, boolean> | undefined,
) => unknown;
import type { FirebirdDialect, FirebirdQuery } from './dialect.js';

/** Anything that can run a statement: an attachment or a started transaction. */
export type FirebirdExecutor = Pick<Firebird.Database | Firebird.Transaction, 'executeAsync' | 'queryAsync'>;

/** What `drizzle()` accepts: a single attachment or a connection pool. */
export type FirebirdClient = Firebird.Database | Firebird.ConnectionPool;

/** Result of `db.execute(sql\`...\`)`. */
export interface FirebirdQueryResult<T = Record<string, unknown>> {
	rows: T[];
	/** DML: rows changed; SELECT: rows returned. */
	rowCount: number;
	fields: Firebird.FieldMetadata[];
}

export interface FirebirdQueryResultHKT extends PgQueryResultHKT {
	type: FirebirdQueryResult<Assume<this['row'], Record<string, unknown>>>;
}

export interface FirebirdSessionOptions {
	logger?: Logger;
}

function isPool(client: unknown): client is Firebird.ConnectionPool {
	return !!client && typeof (client as Firebird.ConnectionPool).getAsync === 'function' && typeof (client as Firebird.Database).executeAsync !== 'function';
}

/**
 * Normalise what node-firebird returns with `withMeta: true` into a list of rows.
 *
 * On Firebird < 5, `INSERT/UPDATE/DELETE ... RETURNING` is a singleton: the
 * driver hands back the row itself (not a list) and, when nothing matched, a
 * row full of NULLs together with `affectedRows === 0`.
 */
function normalizeRows(result: Firebird.QueryResult<any>, arrayMode: boolean): any[] {
	const { rows } = result;
	if (rows === undefined || rows === null) return [];
	// A singleton (Firebird 3/4 RETURNING, or a MERGE ... RETURNING) arrives as the
	// row itself instead of a list of rows; when nothing changed it is all NULLs.
	const isSingleton = arrayMode ? !Array.isArray(rows) || (rows.length > 0 && !Array.isArray(rows[0])) : !Array.isArray(rows);
	if (!isSingleton) return rows as any[];
	return result.affectedRows === 0 ? [] : [rows];
}

/** Lazily runs `work` on a connection: the pool is asked for one only when needed. */
async function withExecutor<T>(client: FirebirdClient | FirebirdExecutor, work: (executor: FirebirdExecutor) => Promise<T>): Promise<T> {
	if (!isPool(client)) return work(client as FirebirdExecutor);
	const db = await client.getAsync();
	try {
		return await work(db);
	} finally {
		await db.detachAsync();
	}
}

/** Binary BLOBs arrive as lazy reader functions; read them into Buffers while the statement's transaction is alive. */
function readBlob(reader: (...args: any[]) => void, transaction: FirebirdExecutor | undefined): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const done = (err: Error | null, _name: string, emitter: NodeJS.EventEmitter) => {
			if (err) return reject(err);
			const chunks: Buffer[] = [];
			emitter.on('data', (chunk: Buffer) => chunks.push(chunk));
			emitter.on('end', () => resolve(Buffer.concat(chunks)));
			emitter.on('error', reject);
		};
		if (transaction) reader(transaction, done);
		else reader(done);
	});
}

async function resolveBlobs(rows: any[], transaction: FirebirdExecutor | undefined): Promise<void> {
	for (const row of rows) {
		if (!row || typeof row !== 'object') continue;
		for (const key of Object.keys(row)) {
			if (typeof row[key] === 'function') row[key] = await readBlob(row[key], transaction);
		}
	}
}

function isTransaction(executor: FirebirdExecutor): boolean {
	return typeof (executor as Firebird.Transaction).commitAsync === 'function';
}

const MULTI_ROW_SAVEPOINT = 'DRIZZLE_MULTI_ROW';

/**
 * Run identical statements through the Firebird 4+ batch API (one round trip per chunk).
 * Returns the number of affected rows, or undefined when the server does not
 * support batches (Firebird 3), in which case nothing was sent.
 */
async function runBatch(
	executor: FirebirdExecutor,
	statements: Query[],
	placeholderValues: Record<string, unknown>,
	logger: Logger,
): Promise<number | undefined> {
	const batch = (executor as Partial<Firebird.Transaction>).executeBatchAsync;
	if (typeof batch !== 'function') return undefined;
	const sqlText = statements[0]!.sql;
	const rows = statements.map((s) => fillPlaceholders(s.params, placeholderValues) as Firebird.QueryParams);
	let affected = 0;
	for (const [index, chunk] of chunkBatchRows(rows).entries()) {
		let result: Firebird.BatchResult;
		try {
			result = await batch.call(executor, sqlText, chunk, { multiError: false });
		} catch (error) {
			// Firebird 3: refused client-side before anything is sent.
			if (index === 0 && error instanceof Error && /requires protocol 16/.test(error.message)) return undefined;
			throw error;
		}
		logger.logQuery(`${sqlText} -- batch of ${chunk.length} rows`, chunk.flat());
		if (!result.success) {
			throw result.errors[0]?.error ?? new Error(`drizzle-firebird: batch failed at record ${result.errorRecordNumbers[0]}`);
		}
		affected += result.updateCounts.reduce((sum, n) => sum + Math.max(n, 0), 0);
	}
	return affected;
}

/** Firebird accepts at most 1000 temporary BLOBs per batch. */
const MAX_BATCH_BLOBS = 1000;
const MAX_BATCH_ROWS = 1000;

/**
 * Split batch rows so no chunk can exceed the server's BLOB limit. Parameter
 * types are not known here, so every string / Buffer / object value counts
 * as a possible BLOB; NULLs and numbers don't.
 */
function chunkBatchRows(rows: Firebird.QueryParams[]): Firebird.QueryParams[][] {
	const chunks: Firebird.QueryParams[][] = [];
	let current: Firebird.QueryParams[] = [];
	let blobs = 0;
	for (const row of rows) {
		const values = Array.isArray(row) ? row : Object.values(row);
		const rowBlobs = values.filter((v) => typeof v === 'string' || (typeof v === 'object' && v !== null && !(v instanceof Date))).length;
		if (current.length > 0 && (blobs + rowBlobs > MAX_BATCH_BLOBS || current.length >= MAX_BATCH_ROWS)) {
			chunks.push(current);
			current = [];
			blobs = 0;
		}
		current.push(row);
		blobs += rowBlobs;
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

async function runQuery(
	executor: FirebirdExecutor,
	query: Query,
	params: unknown[],
	arrayMode: boolean,
): Promise<{ rows: any[]; result: Firebird.QueryResult<any> }> {
	const run = arrayMode ? executor.executeAsync.bind(executor) : executor.queryAsync.bind(executor);
	const result = await run(query.sql, params as Firebird.QueryParams, { withMeta: true });
	const rows = normalizeRows(result, arrayMode);
	await resolveBlobs(rows, isTransaction(executor) ? executor : undefined);
	return { rows, result };
}

export class FirebirdPreparedQuery<T extends PreparedQueryConfig> extends PgPreparedQuery<T> {
	static override readonly [entityKind]: string = 'FirebirdPreparedQuery';

	constructor(
		private client: FirebirdClient | FirebirdExecutor,
		private session: FirebirdSession<any, any>,
		private firebirdQuery: FirebirdQuery,
		private logger: Logger,
		private fields: SelectedFieldsOrdered | undefined,
		private _isResponseInArrayMode: boolean,
		private customResultMapper?: (rows: unknown[][]) => T['execute'],
	) {
		super({ sql: firebirdQuery.sql, params: firebirdQuery.params }, undefined, undefined);
	}

	/** Runs the statement(s) and returns the raw rows plus metadata of the last statement. */
	private async run(placeholderValues: Record<string, unknown>, arrayMode: boolean) {
		const statements = this.firebirdQuery.statements;
		if (!statements) {
			const params = fillPlaceholders(this.firebirdQuery.params, placeholderValues);
			this.logger.logQuery(this.firebirdQuery.sql, params);
			return withExecutor(this.client, (ex) => runQuery(ex, this.firebirdQuery, params, arrayMode));
		}

		// Multi-row insert / upsert: one statement per row, all-or-nothing.
		// Without RETURNING, consecutive rows with the same SQL go through the
		// Firebird 4+ batch API in one round trip.
		const useBatch = !this.fields && !this.customResultMapper;
		const runAll = async (ex: FirebirdExecutor) => {
			const rows: any[] = [];
			let affected = 0;
			let last: Firebird.QueryResult<any> | undefined;
			for (let i = 0; i < statements.length; ) {
				let end = i + 1;
				while (useBatch && end < statements.length && statements[end]!.sql === statements[i]!.sql) end++;
				const group = statements.slice(i, end);
				i = end;
				if (group.length > 1) {
					const batched = await runBatch(ex, group, placeholderValues, this.logger);
					if (batched !== undefined) {
						affected += batched;
						continue;
					}
				}
				for (const statement of group) {
					const params = fillPlaceholders(statement.params, placeholderValues);
					this.logger.logQuery(statement.sql, params);
					const r = await runQuery(ex, statement, params, arrayMode);
					rows.push(...r.rows);
					affected += r.result.affectedRows ?? 0;
					last = r.result;
				}
			}
			const result = { rows, fields: last?.fields ?? [], warnings: [], ...last, affectedRows: affected };
			return { rows, result: result as Firebird.QueryResult<any> };
		};
		if (this.session.isInTransaction()) {
			// Inside the caller's transaction: a savepoint makes the statement list atomic.
			const tx = this.client as FirebirdExecutor;
			await tx.executeAsync(`savepoint ${MULTI_ROW_SAVEPOINT}`);
			try {
				const out = await runAll(tx);
				await tx.executeAsync(`release savepoint ${MULTI_ROW_SAVEPOINT} only`);
				return out;
			} catch (error) {
				await tx.executeAsync(`rollback to savepoint ${MULTI_ROW_SAVEPOINT}`);
				throw error;
			}
		}
		return this.session.transaction(async (tx) => runAll((tx as any).session.client), undefined);
	}

	async execute(placeholderValues: Record<string, unknown> = {}): Promise<T['execute']> {
		const { fields, customResultMapper } = this;
		if (!fields && !customResultMapper) {
			const { rows, result } = await this.run(placeholderValues, false);
			const out: FirebirdQueryResult = { rows, rowCount: result.affectedRows ?? rows.length, fields: result.fields ?? [] };
			return out as T['execute'];
		}
		const { rows } = await this.run(placeholderValues, true);
		if (customResultMapper) return customResultMapper(rows);
		return rows.map((row: unknown[]) => mapResultRow(fields!, row, (this as any).joinsNotNullableMap));
	}

	/**
	 * Stream the result row by row (node-firebird queryStream, with
	 * backpressure). Rows are mapped like execute() results. Breaking out of
	 * the loop closes the cursor; a pooled connection is held until then.
	 */
	async *iterator(placeholderValues: Record<string, unknown> = {}): AsyncGenerator<any> {
		if (this.firebirdQuery.statements) {
			throw new Error('drizzle-firebird: iterate() supports single statements (selects), not multi-row inserts');
		}
		const params = fillPlaceholders(this.firebirdQuery.params, placeholderValues);
		const pooled = isPool(this.client) ? await this.client.getAsync() : undefined;
		const executor = (pooled ?? this.client) as Firebird.Database | Firebird.Transaction;
		if (typeof executor.queryStream !== 'function') {
			// Backends without cursors streaming (firebird-wasm): read the result
			// whole, then hand it out row by row.
			await pooled?.detachAsync();
			const rows = (await this.execute(placeholderValues)) as unknown[];
			yield* rows;
			return;
		}
		this.logger.logQuery(this.firebirdQuery.sql, params);
		try {
			const arrayMode = !!this.fields || !!this.customResultMapper;
			const stream = executor.queryStream(this.firebirdQuery.sql, params as Firebird.QueryParams, { asObject: !arrayMode });
			for await (const row of stream) {
				if (this.customResultMapper) yield (this.customResultMapper([row]) as unknown[])[0];
				else if (this.fields) yield mapResultRow(this.fields, row, (this as any).joinsNotNullableMap);
				else yield row;
			}
		} finally {
			await pooled?.detachAsync();
		}
	}

	async all(placeholderValues: Record<string, unknown> = {}): Promise<T['all']> {
		const { rows } = await this.run(placeholderValues, false);
		return rows;
	}

	/** @internal */
	isResponseInArrayMode(): boolean {
		return this._isResponseInArrayMode;
	}
}

// node-firebird's ISOLATION_* TPBs, inlined so this module needs node-firebird
// for its types only (the browser entry runs without it).
const isc_tpb_consistency = 1;
const isc_tpb_concurrency = 2;
const isc_tpb_read_committed = 15;
const isc_tpb_rec_version = 17;
const isc_tpb_no_rec_version = 18;
const ISOLATION_LEVELS: Record<NonNullable<PgTransactionConfig['isolationLevel']>, number[]> = {
	'read uncommitted': [isc_tpb_read_committed, isc_tpb_rec_version],
	'read committed': [isc_tpb_read_committed, isc_tpb_no_rec_version],
	'repeatable read': [isc_tpb_concurrency],
	serializable: [isc_tpb_consistency],
};

/** Transaction options: drizzle's pg-style config plus node-firebird's own options. */
export interface FirebirdTransactionConfig extends PgTransactionConfig, Omit<Firebird.TransactionOptions, 'isolation'> {
	isolation?: Firebird.Isolation;
}

export class FirebirdSession<
	TFullSchema extends Record<string, unknown>,
	TSchema extends TablesRelationalConfig,
> extends PgSession<FirebirdQueryResultHKT, TFullSchema, TSchema> {
	static override readonly [entityKind]: string = 'FirebirdSession';

	private logger: Logger;

	constructor(
		/** @internal */ readonly client: FirebirdClient | FirebirdExecutor,
		dialect: FirebirdDialect,
		private schema: RelationalSchemaConfig<TSchema> | undefined,
		private options: FirebirdSessionOptions = {},
		private inTransaction = false,
	) {
		super(dialect);
		this.logger = options.logger ?? new NoopLogger();
	}

	isInTransaction(): boolean {
		return this.inTransaction;
	}

	prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
		query: Query,
		fields: SelectedFieldsOrdered | undefined,
		_name: string | undefined,
		isResponseInArrayMode: boolean,
		customResultMapper?: (rows: unknown[][]) => T['execute'],
	): PgPreparedQuery<T> {
		return new FirebirdPreparedQuery<T>(
			this.client,
			this,
			query as FirebirdQuery,
			this.logger,
			fields,
			isResponseInArrayMode,
			customResultMapper,
		);
	}

	private toTransactionOptions(config?: FirebirdTransactionConfig): Firebird.TransactionOptions | undefined {
		if (!config) return undefined;
		const { isolationLevel, accessMode, deferrable: _deferrable, isolation, ...rest } = config;
		const options: Firebird.TransactionOptions = { ...rest };
		if (isolation) options.isolation = isolation;
		else if (isolationLevel) options.isolation = [...ISOLATION_LEVELS[isolationLevel]] as Firebird.Isolation;
		if (accessMode) options.readOnly = accessMode === 'read only';
		return options;
	}

	override async transaction<T>(
		transaction: (tx: FirebirdTransaction<TFullSchema, TSchema>) => Promise<T>,
		config?: FirebirdTransactionConfig,
	): Promise<T> {
		if (this.inTransaction) {
			throw new Error('drizzle-firebird: use tx.transaction() for nested transactions');
		}
		const options = this.toTransactionOptions(config);
		return withExecutor(this.client, async (executor) => {
			const fbTx = await (executor as Firebird.Database).transactionAsync(options);
			const session = new FirebirdSession<TFullSchema, TSchema>(
				fbTx,
				this.dialect as FirebirdDialect,
				this.schema,
				this.options,
				true,
			);
			const tx = new FirebirdTransaction<TFullSchema, TSchema>(this.dialect, session, this.schema);
			try {
				const result = await transaction(tx);
				await fbTx.commitAsync();
				return result;
			} catch (error) {
				await fbTx.rollbackAsync();
				throw error;
			}
		});
	}

	override async count(countSql: SQL): Promise<number> {
		// pg's count builder ends the statement with ';' and aliases the column as
		// `count`, a reserved word in Firebird; just take the first column.
		const query = this.dialect.sqlToQuery(countSql);
		const text = query.sql.replace(/\s+as\s+count(\s+from\s)/i, '$1').replace(/;\s*$/, '');
		this.logger.logQuery(text, query.params);
		const { rows } = await withExecutor(this.client, (ex) => runQuery(ex, { sql: text, params: query.params }, query.params, true));
		return Number(rows[0]?.[0] ?? 0);
	}
}

export class FirebirdTransaction<
	TFullSchema extends Record<string, unknown>,
	TSchema extends TablesRelationalConfig,
> extends PgTransaction<FirebirdQueryResultHKT, TFullSchema, TSchema> {
	static override readonly [entityKind]: string = 'FirebirdTransaction';

	constructor(...args: ConstructorParameters<typeof PgTransaction<FirebirdQueryResultHKT, TFullSchema, TSchema>>) {
		super(...args);
		installRelationalQueries(this);
	}

	override insert<TTable extends PgTable>(table: TTable): PgInsertBuilder<TTable, FirebirdQueryResultHKT> {
		const self = this as unknown as { session: unknown; dialect: unknown };
		return new FirebirdInsertBuilder(table, self.session as any, self.dialect as any) as any;
	}

	override async setTransaction(): Promise<void> {
		throw new Error('drizzle-firebird: pass isolation options to db.transaction(fn, config) instead of setTransaction()');
	}

	override async transaction<T>(transaction: (tx: FirebirdTransaction<TFullSchema, TSchema>) => Promise<T>): Promise<T> {
		const savepointName = `DRIZZLE_SP${this.nestedIndex + 1}`;
		const self = this as unknown as { dialect: FirebirdDialect; session: FirebirdSession<TFullSchema, TSchema> };
		const tx = new FirebirdTransaction<TFullSchema, TSchema>(
			self.dialect,
			self.session,
			this.schema,
			this.nestedIndex + 1,
		);
		await tx.execute(sql.raw(`savepoint ${savepointName}`));
		try {
			const result = await transaction(tx);
			await tx.execute(sql.raw(`release savepoint ${savepointName} only`));
			return result;
		} catch (err) {
			await tx.execute(sql.raw(`rollback to savepoint ${savepointName}`));
			throw err;
		}
	}
}
