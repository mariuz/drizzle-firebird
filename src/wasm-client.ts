import { toBytes } from './bytes.js';

/*
 * Runs drizzle-firebird directly on a firebird-wasm engine (`FirebirdBrowser`),
 * without node-firebird, so it also works in a browser. The session talks to
 * node-firebird's Database / Transaction API; FirebirdWasmClient provides the
 * part of it the session uses, and gives values the shapes node-firebird's own
 * `{ wasm: true }` backend gives them, so both paths behave the same.
 */

/** A column of a firebird-wasm result. */
export interface FirebirdWasmField {
	name: string;
	type?: number;
	typeName?: string;
	subType?: number;
	scale?: number;
	length?: number;
	nullable?: boolean;
}

interface WasmResult {
	rows: unknown[];
	fields: FirebirdWasmField[];
	affectedRows?: number;
}

/** What drizzle-firebird uses of a firebird-wasm transaction. */
export interface FirebirdWasmTransactionHandle {
	query(sql: string, params: any[] | undefined, options: { rowMode: 'array' }): Promise<WasmResult>;
	exec(sql: string, params?: any[]): Promise<unknown>;
	execBatch(sql: string, rows: any[][]): Promise<unknown>;
}

/**
 * What drizzle-firebird uses of a firebird-wasm engine: `FirebirdBrowser`
 * (from `firebird-wasm/browser` or `firebird-wasm`). Create it with
 * `types: { binary: true }`.
 */
export interface FirebirdWasmEngine {
	query(sql: string, params: any[] | undefined, options: { rowMode: 'array' }): Promise<WasmResult>;
	describeQuery(sql: string): Promise<{ params?: { type?: number }[] }>;
	transaction<T>(fn: (tx: any) => Promise<T>, options?: { isolationLevel?: any; readOnly?: boolean }): Promise<T>;
	close(): Promise<void>;
}

export interface FirebirdWasmClientOptions {
	/**
	 * How long (ms) a writer waits for its turn before failing with a lock
	 * conflict. Default 10000. See {@link FirebirdWasmClient}.
	 */
	lockTimeout?: number;
	/**
	 * BIGINT, INT128 and the NUMERIC / DECIMAL backed by them, as node-firebird's
	 * option of the same name: `'safe'` (default) gives a number when it is exact
	 * and an exact string otherwise; `'string'` always a string; `'lossy'` a
	 * number (an INT128 beyond 2^53 stays a string).
	 */
	numericMode?: FirebirdNumericMode;
}

export type FirebirdNumericMode = 'lossy' | 'safe' | 'string';

/* Firebird SQL type codes, as firebird-wasm reports them. */
const SQL_SHORT = 500;
const SQL_LONG = 496;
const SQL_INT64 = 580;
const SQL_INT128 = 32752;
const SQL_TIMESTAMP = 510;
const SQL_TYPE_TIME = 560;
const SQL_TYPE_DATE = 570;
const SQL_BLOB = 520;
const SQL_TIMESTAMP_TZ_EX = 32748;
const SQL_TIME_TZ_EX = 32750;
const SQL_TIMESTAMP_TZ = 32754;
const SQL_TIME_TZ = 32756;

/* node-firebird TPB codes found in transaction options. */
const isc_tpb_consistency = 1;
const isc_tpb_concurrency = 2;
const isc_tpb_nowait = 7;
const isc_tpb_read = 8;
const isc_tpb_read_committed = 15;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const DEFAULT_LOCK_TIMEOUT = 10000;

/* ------------------------------------------------------------------ */
/*  Values                                                             */
/* ------------------------------------------------------------------ */

function pad(n: number, width = 2): string {
	return String(n).padStart(width, '0');
}

function isZoned(type: number | undefined): boolean {
	return type === SQL_TIMESTAMP_TZ || type === SQL_TIMESTAMP_TZ_EX || type === SQL_TIME_TZ || type === SQL_TIME_TZ_EX;
}

/** A Date parameter as a Firebird literal of the parameter's type. */
function formatDateParam(d: Date, type: number | undefined): string {
	if (isZoned(type)) {
		// the instant itself, whatever the session time zone
		const iso = d.toISOString();
		const t = iso.indexOf('T');
		const time = iso.slice(t + 1, -1) + ' UTC';
		return type === SQL_TIME_TZ || type === SQL_TIME_TZ_EX ? time : iso.slice(0, t) + ' ' + time;
	}
	const date = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
	const time = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);
	if (type === SQL_TYPE_DATE) return date;
	if (type === SQL_TYPE_TIME) return time;
	return date + ' ' + time;
}

/** 'YYYY-MM-DD', 'HH:MM:SS.ffff' or 'YYYY-MM-DDTHH:MM:SS.ffff' as a local-time Date. */
function parseDateParts(text: string): Date | string {
	const m = /^(?:(-?\d{4,})-(\d{2})-(\d{2}))?[T ]?(?:(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,4}))?)?$/.exec(text);
	if (!m) return text;
	const [, y, mo, d, h, mi, s, frac] = m;
	const ms = frac ? Math.floor(Number(frac.padEnd(4, '0')) / 10) : 0;
	if (y === undefined) return new Date(1970, 0, 1, Number(h), Number(mi), Number(s), ms);
	const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h || 0), Number(mi || 0), Number(s || 0), ms);
	if (Number(y) < 100) date.setFullYear(Number(y));
	return date;
}

const zoneFormats = new Map<string, Intl.DateTimeFormat | null>();

function zoneFormat(zone: string): Intl.DateTimeFormat | null {
	let fmt = zoneFormats.get(zone);
	if (fmt === undefined) {
		try {
			fmt = new Intl.DateTimeFormat('en-US', {
				timeZone: zone,
				hourCycle: 'h23',
				year: 'numeric',
				month: 'numeric',
				day: 'numeric',
				hour: 'numeric',
				minute: 'numeric',
				second: 'numeric',
			});
		} catch {
			fmt = null;
		}
		zoneFormats.set(zone, fmt);
	}
	return fmt;
}

/** Offset in ms of `zone` (a region or ±HH:MM) at the UTC instant `ms`. */
function zoneOffset(zone: string, ms: number): number | null {
	const m = /^([+-])(\d{1,2}):?(\d{2})$/.exec(zone);
	if (m) {
		const off = (Number(m[2]) * 60 + Number(m[3])) * 60000;
		return m[1] === '-' ? -off : off;
	}
	if (zone === 'UTC' || zone === 'GMT') return 0;
	const fmt = zoneFormat(zone);
	if (!fmt) return null;
	const p: Record<string, number> = {};
	for (const part of fmt.formatToParts(new Date(ms))) {
		if (part.type !== 'literal' && part.type !== 'era') p[part.type] = Number(part.value);
	}
	const wall = new Date(0);
	wall.setUTCFullYear(p.year!, p.month! - 1, p.day!);
	wall.setUTCHours(p.hour!, p.minute!, p.second!, 0);
	return wall.getTime() - (ms - (((ms % 1000) + 1000) % 1000));
}

function wallToInstant(wall: number, zone: string): number | null {
	const first = zoneOffset(zone, wall);
	if (first === null) return null;
	const guess = wall - first;
	const second = zoneOffset(zone, guess);
	return second === null || second === first ? guess : wall - second;
}

/**
 * TIMESTAMP / TIME WITH TIME ZONE text ('2024-03-10T12:34:56.7890 +02:00')
 * as the Date of its UTC instant (a TIME on 1970-01-01 UTC), as node-firebird
 * gives it. A region uses its offset (on 2020-01-01 for a TIME, as Firebird
 * does), unless the engine has no time zone data: then it reads every region
 * as UTC, and so must we to agree with it.
 */
function parseZoned(text: string, zoneRegions: boolean): Date | string {
	const m = /^(?:(-?\d{4,})-(\d{2})-(\d{2})[T ])?(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,4}))? (\S+)$/.exec(text);
	if (!m) return text;
	const [, y, mo, d, h, mi, s, frac, zone] = m;
	const ms = frac ? Math.floor(Number(frac.padEnd(4, '0')) / 10) : 0;
	const wall = new Date(0);
	if (y === undefined) wall.setUTCFullYear(2020, 0, 1);
	else wall.setUTCFullYear(Number(y), Number(mo) - 1, Number(d));
	wall.setUTCHours(Number(h), Number(mi), Number(s), ms);
	const instant = zoneRegions || /^[+-]/.test(zone!) ? wallToInstant(wall.getTime(), zone!) : wall.getTime();
	if (instant === null) return text;
	if (y !== undefined) return new Date(instant);
	const day = 86400000;
	return new Date((((instant - Date.UTC(2020, 0, 1)) % day) + day) % day);
}

/** Whether a decimal's digits (its integer coefficient) are within 2^53, so a number holds it. */
function safeCoefficient(text: string): boolean {
	try {
		return BigInt(text.replace(/[-.]/g, '')) <= MAX_SAFE;
	} catch {
		return false; // not a plain decimal: keep the string
	}
}

/**
 * An integer or fixed-point value as node-firebird's numericMode gives it.
 * firebird-wasm sends a number when it is exact and a string otherwise.
 */
function convertNumeric(value: unknown, type: number, mode: FirebirdNumericMode): unknown {
	if (mode === 'string') return String(value);
	if (typeof value === 'number') return value;
	const text = String(value);
	if (mode === 'lossy' && type !== SQL_INT128) return Number(text);
	return safeCoefficient(text) ? Number(text) : text;
}

type Converter = (value: any) => unknown;

function converters(fields: FirebirdWasmField[], zoneRegions: boolean, mode: FirebirdNumericMode): Array<Converter | null> {
	return fields.map((f) => {
		switch (f.type) {
			case SQL_SHORT:
			case SQL_LONG:
			case SQL_INT64:
			case SQL_INT128: {
				const type = f.type;
				return (v) => convertNumeric(v, type, mode);
			}
			case SQL_TYPE_DATE:
			case SQL_TYPE_TIME:
			case SQL_TIMESTAMP:
				return (v) => (typeof v === 'string' ? parseDateParts(v) : v);
			case SQL_TIMESTAMP_TZ:
			case SQL_TIMESTAMP_TZ_EX:
			case SQL_TIME_TZ:
			case SQL_TIME_TZ_EX:
				return (v) => (typeof v === 'string' ? parseZoned(v, zoneRegions) : v);
			case SQL_BLOB:
				return f.subType === 1 ? null : (v) => (v instanceof Uint8Array ? toBytes(v) : v);
			default:
				// CHAR / VARCHAR CHARACTER SET OCTETS arrive as bytes too
				return (v) => (v instanceof Uint8Array ? toBytes(v) : v);
		}
	});
}

function shapeRows(result: WasmResult, asObject: boolean, zoneRegions: boolean, mode: FirebirdNumericMode): unknown[] {
	const fields = result.fields ?? [];
	const convert = converters(fields, zoneRegions, mode);
	return (result.rows ?? []).map((raw) => {
		const values = raw as unknown[];
		const row: Record<string, unknown> | unknown[] = asObject ? {} : [];
		for (let i = 0; i < fields.length; i++) {
			let v = values[i];
			if (v === null || v === undefined) v = null;
			else if (convert[i]) v = convert[i]!(v);
			if (asObject) (row as Record<string, unknown>)[fields[i]!.name] = v;
			else (row as unknown[])[i] = v;
		}
		return row;
	});
}

function describeFields(fields: FirebirdWasmField[]) {
	return fields.map((f) => ({
		alias: f.name,
		field: f.name,
		type: f.type,
		typeName: f.typeName,
		subType: f.subType,
		scale: f.scale,
		length: f.length,
		nullable: f.nullable,
	}));
}

/* ------------------------------------------------------------------ */
/*  Statements                                                         */
/* ------------------------------------------------------------------ */

type StatementClass = 'select' | 'dml' | 'procedure' | 'block' | 'other';

function classify(sql: string): StatementClass {
	const head = sql.replace(/^(?:\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/, '').slice(0, 32).toUpperCase();
	if (/^(SELECT|WITH)\b/.test(head)) return 'select';
	if (/^(INSERT|UPDATE|DELETE|MERGE)\b/.test(head)) return 'dml';
	if (/^EXECUTE\s+PROCEDURE\b/.test(head)) return 'procedure';
	if (/^EXECUTE\s+BLOCK\b/.test(head)) return 'block';
	return 'other';
}

function hasReturning(sql: string): boolean {
	return /\bRETURNING\b/i.test(sql);
}

/** Whether an autocommitted statement may write, and so must take its turn. */
function mayWrite(sql: string): boolean {
	return classify(sql) !== 'select' || /\bWITH\s+LOCK\b|\bFOR\s+UPDATE\b/i.test(sql);
}

/** firebird-wasm messages repeat the SQL: "Firebird exec failed for: <sql> (code 6): fb_x: <message>". */
function cleanError(err: unknown, sql: string): Error {
	const e = err instanceof Error ? err : new Error(String(err));
	const head = /^Firebird \w+ failed for: /.exec(e.message);
	if (head && e.message.startsWith(head[0] + sql)) {
		const rest = e.message.slice(head[0].length + sql.length);
		const tail = /^(?: \(code \d+\))?: (?:fb_\w+: )?(?:prepare failed: )?/.exec(rest);
		if (tail) e.message = rest.slice(tail[0].length);
	}
	return e;
}

/* ------------------------------------------------------------------ */
/*  Writers take turns                                                 */
/* ------------------------------------------------------------------ */

/*
 * firebird-wasm starts transactions in WAIT mode and runs the engine on the
 * calling thread: a statement waiting for a row lock that another transaction
 * of the same page holds would never return. So, as in SQLite and as in
 * node-firebird's wasm backend, one read-write transaction (or autocommitted
 * write) runs at a time per engine; the others queue, and fail with a lock
 * conflict after `lockTimeout` ms. Readers never queue.
 */
interface WriteLock {
	held: boolean;
	waiters: Array<() => void>;
}

const writeLocks = new WeakMap<object, WriteLock>();

function lockConflict(timeout: number): Error {
	const err = new Error(
		`lock conflict on no wait transaction: another read-write transaction on this firebird-wasm database is still open after ${timeout} ms. ` +
			'Writers take turns: finish the open transaction, or do this write inside it.',
	) as Error & { gdscode: number; code: string };
	err.gdscode = 335544345; // isc_lock_conflict
	err.code = 'ELOCKED';
	return err;
}

function acquireWriteLock(engine: object, timeout: number): Promise<() => void> {
	let lock = writeLocks.get(engine);
	if (!lock) writeLocks.set(engine, (lock = { held: false, waiters: [] }));
	const state = lock;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		const next = state.waiters.shift();
		if (next) next();
		else state.held = false;
	};
	if (!state.held) {
		state.held = true;
		return Promise.resolve(release);
	}
	if (timeout <= 0) return Promise.reject(lockConflict(0));
	return new Promise((resolve, reject) => {
		const grant = () => {
			clearTimeout(timer);
			resolve(release);
		};
		const timer = setTimeout(() => {
			const i = state.waiters.indexOf(grant);
			if (i >= 0) state.waiters.splice(i, 1);
			reject(lockConflict(timeout));
		}, timeout);
		state.waiters.push(grant);
	});
}

/* ------------------------------------------------------------------ */
/*  Client                                                             */
/* ------------------------------------------------------------------ */

interface QueryMeta {
	rows: unknown[];
	fields: ReturnType<typeof describeFields>;
	affectedRows: number;
	warnings: never[];
}

type Params = unknown[] | undefined;
type RunOptions = { withMeta?: boolean } | undefined;

/** A started transaction: firebird-wasm scopes one to a callback, kept open on a gate. */
class OpenTransaction {
	private constructor(
		readonly handle: FirebirdWasmTransactionHandle,
		private release: (commit: boolean) => void,
		private done: Promise<unknown>,
	) {}

	static async start(engine: FirebirdWasmEngine, options: { isolationLevel?: string; readOnly?: boolean }): Promise<OpenTransaction> {
		const ROLLBACK = Symbol('rollback');
		let release!: (commit: boolean) => void;
		const gate = new Promise<void>((resolve, reject) => {
			release = (commit) => (commit ? resolve() : reject(ROLLBACK));
		});
		let started!: (tx: FirebirdWasmTransactionHandle) => void;
		const ready = new Promise<FirebirdWasmTransactionHandle>((resolve) => (started = resolve));
		const done = engine
			.transaction(async (tx) => {
				started(tx);
				await gate;
			}, options)
			.catch((err) => {
				if (err !== ROLLBACK) throw err;
			});
		const handle = await Promise.race([
			ready,
			done.then(() => {
				throw new Error('drizzle-firebird: the firebird-wasm transaction ended before it started');
			}),
		]);
		return new OpenTransaction(handle, release, done);
	}

	async finish(commit: boolean): Promise<void> {
		this.release(commit);
		await this.done;
	}
}

/**
 * node-firebird's Database API (the part drizzle-firebird uses) over a
 * firebird-wasm engine. `drizzle()` from `drizzle-firebird/wasm` creates one;
 * use it directly only to share an engine between drizzle instances.
 */
export class FirebirdWasmClient {
	private paramTypes = new Map<string, Array<number | undefined>>();
	private checked?: Promise<{ zoneRegions: boolean }>;
	private readonly lockTimeout: number;
	private readonly numericMode: FirebirdNumericMode;

	constructor(
		/** The firebird-wasm engine. */
		readonly engine: FirebirdWasmEngine,
		options: FirebirdWasmClientOptions = {},
	) {
		this.lockTimeout = options.lockTimeout ?? DEFAULT_LOCK_TIMEOUT;
		this.numericMode = options.numericMode ?? 'safe';
	}

	/** One-time checks of the engine: binary values as bytes, time zone data. */
	private check(): Promise<{ zoneRegions: boolean }> {
		return (this.checked ??= (async () => {
			const probe = await this.engine.query(
				"SELECT CAST('A' AS VARCHAR(1) CHARACTER SET OCTETS) FROM RDB$DATABASE",
				[],
				{ rowMode: 'array' },
			);
			if (!((probe.rows[0] as unknown[])[0] instanceof Uint8Array)) {
				throw new Error(
					'drizzle-firebird: create the firebird-wasm engine with `types: { binary: true }`, ' +
						"so binary values arrive as bytes: new FirebirdBrowser(name, { types: { binary: true } })",
				);
			}
			let zoneRegions = true;
			try {
				// fails when the engine was built without ICU time zone data
				await this.engine.query('SELECT RDB$TIME_ZONE_UTIL.DATABASE_VERSION() FROM RDB$DATABASE', [], { rowMode: 'array' });
			} catch {
				zoneRegions = false;
			}
			return { zoneRegions };
		})());
	}

	/** Parameters firebird-wasm cannot bind as they are: undefined, and Dates (formatted by type). */
	private async prepareParams(sql: string, params: Params): Promise<unknown[]> {
		const values = (params ?? []).map((v) => (v === undefined ? null : v));
		if (!values.some((v) => v instanceof Date)) return values;
		let types = this.paramTypes.get(sql);
		if (!types) {
			try {
				types = ((await this.engine.describeQuery(sql)).params ?? []).map((p) => p.type);
			} catch {
				types = [];
			}
			if (this.paramTypes.size >= 256) this.paramTypes.delete(this.paramTypes.keys().next().value!);
			this.paramTypes.set(sql, types);
		}
		return values.map((v, i) => (v instanceof Date ? formatDateParam(v, types![i]) : v));
	}

	/** @internal Parameters of every row of a batch, as firebird-wasm binds them. */
	async batchParams(sql: string, rows: unknown[][]): Promise<unknown[][]> {
		await this.check();
		return Promise.all(rows.map((row) => this.prepareParams(sql, row)));
	}

	/** @internal Run one statement on the engine (autocommit) or in a transaction. */
	async run(sql: string, params: Params, asObject: boolean, options: RunOptions, tx?: FirebirdWasmTransactionHandle): Promise<any> {
		const { zoneRegions } = await this.check();
		const values = await this.prepareParams(sql, params);
		const kind = classify(sql);
		let meta: QueryMeta;
		try {
			if ((kind === 'dml' && !hasReturning(sql)) || kind === 'other') {
				// a transaction's exec() runs its text as one statement (the
				// engine-level one splits scripts at ';', cutting PSQL bodies)
				const res = tx ? await tx.exec(sql, values) : await this.engine.transaction((t) => t.exec(sql, values));
				const results = (Array.isArray(res) ? res : [res]) as Array<{ affectedRows?: number } | undefined>;
				const affected = results.reduce((n, r) => n + (r?.affectedRows ?? 0), 0);
				if (kind === 'other') this.paramTypes.clear(); // DDL may change parameter types
				meta = { rows: [], fields: [], affectedRows: affected, warnings: [] };
			} else {
				const result = await (tx ?? this.engine).query(sql, values, { rowMode: 'array' });
				const rows = shapeRows(result, asObject, zoneRegions, this.numericMode);
				const isSelect = kind === 'select' || kind === 'block';
				meta = {
					rows,
					fields: describeFields(result.fields ?? []),
					affectedRows: isSelect ? rows.length : (result.affectedRows ?? rows.length),
					warnings: [],
				};
			}
		} catch (err) {
			throw cleanError(err, sql);
		}
		if (options?.withMeta) return meta;
		return meta.rows.length || meta.fields.length ? meta.rows : undefined;
	}

	private async autocommit(sql: string, params: Params, asObject: boolean, options: RunOptions): Promise<any> {
		const release = mayWrite(sql) ? await acquireWriteLock(this.engine, this.lockTimeout) : undefined;
		try {
			return await this.run(sql, params, asObject, options);
		} finally {
			release?.();
		}
	}

	/** Rows as objects keyed by column name. */
	queryAsync(sql: string, params?: Params, options?: RunOptions): Promise<any> {
		return this.autocommit(sql, params, true, options);
	}

	/** Rows as arrays, in column order. */
	executeAsync(sql: string, params?: Params, options?: RunOptions): Promise<any> {
		return this.autocommit(sql, params, false, options);
	}

	/** Start a transaction; `options` are node-firebird TransactionOptions (isolation TPB, readOnly). */
	async transactionAsync(options?: { isolation?: number[]; readOnly?: boolean }): Promise<FirebirdWasmTransaction> {
		await this.check();
		const iso = options?.isolation;
		const wasmOptions: { isolationLevel?: string; readOnly?: boolean } = {};
		if (options?.readOnly || iso?.includes(isc_tpb_read)) wasmOptions.readOnly = true;
		if (iso?.includes(isc_tpb_consistency)) wasmOptions.isolationLevel = 'SNAPSHOT_TABLE_STABILITY';
		else if (iso?.includes(isc_tpb_concurrency)) wasmOptions.isolationLevel = 'SNAPSHOT';
		else if (iso?.includes(isc_tpb_read_committed)) wasmOptions.isolationLevel = 'READ_COMMITTED';
		const release = wasmOptions.readOnly
			? undefined
			: await acquireWriteLock(this.engine, iso?.includes(isc_tpb_nowait) ? 0 : this.lockTimeout);
		try {
			return new FirebirdWasmTransaction(this, await OpenTransaction.start(this.engine, wasmOptions), release);
		} catch (err) {
			release?.();
			throw err;
		}
	}

	/** Close the engine. */
	async detachAsync(): Promise<void> {
		await this.engine.close();
	}

	/** Close the engine; a `memory://` database is gone with it. Stored databases are removed through firebird-wasm. */
	dropAsync(): Promise<void> {
		return this.detachAsync();
	}
}

/** node-firebird's Transaction API (the part drizzle-firebird uses) over a firebird-wasm transaction. */
export class FirebirdWasmTransaction {
	private finished = false;

	constructor(
		private client: FirebirdWasmClient,
		private open: OpenTransaction,
		private release: (() => void) | undefined,
	) {}

	private assertOpen(): void {
		if (this.finished) throw new Error('drizzle-firebird: the transaction is already finished');
	}

	queryAsync(sql: string, params?: Params, options?: RunOptions): Promise<any> {
		this.assertOpen();
		return this.client.run(sql, params, true, options, this.open.handle);
	}

	executeAsync(sql: string, params?: Params, options?: RunOptions): Promise<any> {
		this.assertOpen();
		return this.client.run(sql, params, false, options, this.open.handle);
	}

	/** Run one statement for each row of parameters (firebird-wasm execBatch). */
	async executeBatchAsync(sql: string, rows: unknown[][]): Promise<{
		recordCount: number;
		updateCounts: number[];
		errors: never[];
		errorRecordNumbers: never[];
		success: true;
	}> {
		this.assertOpen();
		if (rows.length > 0) {
			const values = await this.client.batchParams(sql, rows);
			try {
				await this.open.handle.execBatch(sql, values as any[][]);
			} catch (err) {
				throw cleanError(err, sql);
			}
		}
		// firebird-wasm reports no per-row counts: one row each, as node-firebird's wasm backend
		return { recordCount: rows.length, updateCounts: rows.map(() => 1), errors: [], errorRecordNumbers: [], success: true };
	}

	private async end(commit: boolean): Promise<void> {
		this.assertOpen();
		this.finished = true;
		try {
			await this.open.finish(commit);
		} finally {
			this.release?.();
			this.release = undefined;
		}
	}

	commitAsync(): Promise<void> {
		return this.end(true);
	}

	rollbackAsync(): Promise<void> {
		return this.end(false);
	}
}
