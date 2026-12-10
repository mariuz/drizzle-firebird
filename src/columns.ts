import { customType } from 'drizzle-orm/pg-core';
import { bytesToHex, hexToBytes, isBytes, latin1ToBytes, valueToBytes } from './bytes.js';

/*
 * Firebird-aware column types.
 *
 * node-firebird encodes JavaScript `Date` parameters and decodes DATE /
 * TIME / TIMESTAMP values as local wall time, and returns them as `Date`
 * objects (or strings when the connection uses `dateStrings`). The pg-core
 * temporal columns assume PostgreSQL's text protocol, so these replacements
 * pass `Date` objects straight through and format strings in local time.
 *
 * Everything else (integer, varchar, boolean, numeric, json, ...) is taken
 * as-is from drizzle-orm/pg-core and re-exported from the package index.
 */

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

function formatDate(d: Date): string {
	return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatTime(d: Date): string {
	const ms = d.getMilliseconds();
	return trimFraction(`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(ms, 3)}`);
}

function formatUtcDate(d: Date): string {
	return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function formatUtcTime(d: Date): string {
	return trimFraction(`${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`);
}

/** Parse a Firebird wall-time string ('YYYY-MM-DD[ HH:MM:SS[.ffff]]') as local time. */
function parseLocal(value: string): Date {
	const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$/.exec(value.trim());
	if (!m) return new Date(value);
	const [, y, mo, d, h = '0', mi = '0', s = '0', frac = '0'] = m;
	return new Date(+y!, +mo! - 1, +d!, +h, +mi, +s, Math.floor(+`0.${frac}` * 1000));
}

function toDate(value: Date | string): Date {
	return value instanceof Date ? value : parseLocal(value);
}

function trimFraction(value: string): string {
	// node-firebird dateStrings use 4 fractional digits: 'HH:MM:SS.1230' -> 'HH:MM:SS.123'
	return value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

type TemporalMode = 'date' | 'string';
type ColumnArgs = [name?: string];

const timestampAsDate = customType<{ data: Date; driverData: Date | string }>({
	dataType: () => 'timestamp',
	toDriver: (value) => value,
	fromDriver: toDate,
});

const timestampAsString = customType<{ data: string; driverData: Date | string }>({
	dataType: () => 'timestamp',
	toDriver: (value) => value,
	fromDriver: (value) => (typeof value === 'string' ? trimFraction(value) : `${formatDate(value)} ${formatTime(value)}`),
});

const timestampTzAsDate = customType<{ data: Date; driverData: Date | string }>({
	dataType: () => 'timestamp with time zone',
	toDriver: (value) => value,
	fromDriver: (value) => (value instanceof Date ? value : new Date(value)),
});

const timestampTzAsString = customType<{ data: string; driverData: Date | string }>({
	dataType: () => 'timestamp with time zone',
	toDriver: (value) => value,
	fromDriver: (value) => (typeof value === 'string' ? value : `${formatUtcDate(value)} ${formatUtcTime(value)} UTC`),
});

interface TimestampConfig<TMode extends TemporalMode> {
	mode?: TMode;
	/** TIMESTAMP WITH TIME ZONE (Firebird 4+). */
	withTimezone?: boolean;
}

/**
 * TIMESTAMP. `mode: 'date'` (default) maps to `Date`, `mode: 'string'` to
 * `'YYYY-MM-DD HH:MM:SS[.fff]'` (local wall time).
 *
 * With `withTimezone: true` (Firebird 4+) the column is TIMESTAMP WITH TIME
 * ZONE: `Date` values are exact instants, string mode reads
 * `'YYYY-MM-DD HH:MM:SS[.fff] UTC'` and accepts any Firebird zone literal
 * such as `'2026-01-02 03:04:05 Europe/Bucharest'` or `'… +02:00'`.
 */
export function timestamp(name?: string, config?: TimestampConfig<'date'>): ReturnType<typeof timestampAsDate>;
export function timestamp(name: string | undefined, config: TimestampConfig<'string'> & { mode: 'string' }): ReturnType<typeof timestampAsString>;
export function timestamp(name?: string, config?: TimestampConfig<TemporalMode>): any {
	const asString = config?.mode === 'string';
	const builder: (...args: ColumnArgs) => unknown = config?.withTimezone
		? asString ? timestampTzAsString : timestampTzAsDate
		: asString ? timestampAsString : timestampAsDate;
	return name === undefined ? builder() : builder(name);
}

const dateAsDate = customType<{ data: Date; driverData: Date | string }>({
	dataType: () => 'date',
	toDriver: (value) => value,
	fromDriver: toDate,
});

const dateAsString = customType<{ data: string; driverData: Date | string }>({
	dataType: () => 'date',
	toDriver: (value) => value,
	fromDriver: (value) => (typeof value === 'string' ? value.slice(0, 10) : formatDate(value)),
});

/** DATE. `mode: 'string'` (default, like pg-core) maps to `'YYYY-MM-DD'`, `mode: 'date'` to `Date`. */
export function date(name?: string, config?: { mode?: 'string' }): ReturnType<typeof dateAsString>;
export function date(name: string | undefined, config: { mode: 'date' }): ReturnType<typeof dateAsDate>;
export function date(name?: string, config?: { mode?: TemporalMode }): any {
	const builder: (...args: ColumnArgs) => unknown = config?.mode === 'date' ? dateAsDate : dateAsString;
	return name === undefined ? builder() : builder(name);
}

const timeAsString = customType<{ data: string; driverData: Date | string }>({
	dataType: () => 'time',
	toDriver: (value) => value,
	fromDriver: (value) => (typeof value === 'string' ? trimFraction(value) : formatTime(value)),
});

const timeTzAsString = customType<{ data: string; driverData: Date | string }>({
	dataType: () => 'time with time zone',
	toDriver: (value) => value,
	fromDriver: (value) => (typeof value === 'string' ? value : `${formatUtcTime(value)} UTC`),
});

/**
 * TIME, as `'HH:MM:SS[.fff]'`. With `withTimezone: true` (Firebird 4+) it is
 * TIME WITH TIME ZONE, read as `'HH:MM:SS[.fff] UTC'`; write any Firebird
 * zone literal (`'10:00 +02:00'`, `'10:00 Europe/Bucharest'`).
 */
export function time(name?: string, config?: { withTimezone?: boolean }) {
	const builder = config?.withTimezone ? timeTzAsString : timeAsString;
	return name === undefined ? builder() : builder(name);
}

const blobBinary = customType<{ data: Buffer; driverData: Buffer }>({
	dataType: () => 'blob sub_type binary',
	toDriver: (value) => value,
	// a Buffer under Node; a Uint8Array in the browser (drizzle-firebird/wasm)
	fromDriver: (value) => valueToBytes(value) as Buffer,
});

/** BLOB SUB_TYPE BINARY, as a `Buffer`. Use `text()` for BLOB SUB_TYPE TEXT. */
export function blob(name?: string) {
	return name === undefined ? blobBinary() : blobBinary(name);
}

const int128AsBigint = customType<{ data: bigint; driverData: number | string | bigint }>({
	dataType: () => 'int128',
	toDriver: (value) => value,
	fromDriver: (value) => BigInt(value),
});

const int128AsString = customType<{ data: string; driverData: number | string | bigint }>({
	dataType: () => 'int128',
	toDriver: (value) => value,
	fromDriver: (value) => String(value),
});

/** INT128 (Firebird 4+), exact: `bigint` (default) or a decimal `string`. */
export function int128(name?: string, config?: { mode?: 'bigint' }): ReturnType<typeof int128AsBigint>;
export function int128(name: string | undefined, config: { mode: 'string' }): ReturnType<typeof int128AsString>;
export function int128(name?: string, config?: { mode?: 'bigint' | 'string' }): any {
	const builder: (...args: ColumnArgs) => unknown = config?.mode === 'string' ? int128AsString : int128AsBigint;
	return name === undefined ? builder() : builder(name);
}

const decfloat16 = customType<{ data: string; driverData: number | string }>({
	dataType: () => 'decfloat(16)',
	toDriver: (value) => value,
	fromDriver: (value) => String(value),
});

const decfloat34 = customType<{ data: string; driverData: number | string }>({
	dataType: () => 'decfloat(34)',
	toDriver: (value) => value,
	fromDriver: (value) => String(value),
});

/** DECFLOAT(16 | 34) (Firebird 4+), as an exact decimal `string`. Default precision 34. */
export function decfloat(name?: string, config?: { precision?: 16 | 34 }) {
	const builder = config?.precision === 16 ? decfloat16 : decfloat34;
	return name === undefined ? builder() : builder(name);
}

const UUID_PATTERN = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

function uuidToBuffer(value: string): Buffer {
	if (!UUID_PATTERN.test(value)) throw new TypeError(`drizzle-firebird: invalid UUID "${value}"`);
	return hexToBytes(value.replace(/-/g, '')) as Buffer;
}

function bufferToUuid(value: Buffer | Uint8Array | string): string {
	const hex = bytesToHex(isBytes(value) ? value : latin1ToBytes(value));
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const uuidBinary = customType<{ data: string; driverData: Buffer | string }>({
	dataType: () => 'char(16) character set octets',
	toDriver: uuidToBuffer,
	fromDriver: bufferToUuid,
});

/**
 * UUID stored the Firebird way, as CHAR(16) CHARACTER SET OCTETS (works with
 * GEN_UUID(), UUID_TO_CHAR() and CHAR_TO_UUID()), used in JS as the usual
 * lower-case string. Generate values with `.$defaultFn(() => crypto.randomUUID())`
 * or `.default(sql\`gen_uuid()\`)`.
 */
export function uuid(name?: string) {
	return name === undefined ? uuidBinary() : uuidBinary(name);
}
