import { customType } from 'drizzle-orm/pg-core';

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

/** TIMESTAMP. `mode: 'date'` (default) maps to `Date`, `mode: 'string'` to `'YYYY-MM-DD HH:MM:SS[.fff]'`. */
export function timestamp(name?: string, config?: { mode?: 'date' }): ReturnType<typeof timestampAsDate>;
export function timestamp(name: string | undefined, config: { mode: 'string' }): ReturnType<typeof timestampAsString>;
export function timestamp(name?: string, config?: { mode?: TemporalMode }): any {
	const builder: (...args: ColumnArgs) => unknown = config?.mode === 'string' ? timestampAsString : timestampAsDate;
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

/** TIME, as `'HH:MM:SS[.fff]'`. */
export function time(name?: string) {
	return name === undefined ? timeAsString() : timeAsString(name);
}

const blobBinary = customType<{ data: Buffer; driverData: Buffer }>({
	dataType: () => 'blob sub_type binary',
	toDriver: (value) => value,
	fromDriver: (value) => (Buffer.isBuffer(value) ? value : Buffer.from(value as any)),
});

/** BLOB SUB_TYPE BINARY, as a `Buffer`. Use `text()` for BLOB SUB_TYPE TEXT. */
export function blob(name?: string) {
	return name === undefined ? blobBinary() : blobBinary(name);
}
