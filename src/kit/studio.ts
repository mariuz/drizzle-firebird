import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type * as Firebird from 'node-firebird';
import { STUDIO_PAGE } from './studio-page.js';
import { tableKey, type FirebirdSnapshot } from './snapshot.js';

/*
 * drizzle-firebird studio: a small web UI over one attachment, served on
 * 127.0.0.1. Browse tables and views, edit rows of tables with a primary key,
 * run SQL. Every API call needs the per-run token, and the Host and Origin
 * headers must name this server, so other web pages can't use it.
 */

export interface FirebirdStudioOptions {
	/** Default 4983, as drizzle-kit studio. 0 picks a free port. */
	port?: number;
	/** Default 127.0.0.1. */
	host?: string;
	/** Reads the structure (tables, views, columns, keys) shown in the sidebar. */
	introspect: () => Promise<FirebirdSnapshot>;
}

export interface FirebirdStudio {
	url: string;
	server: Server;
	close(): Promise<void>;
}

type Row = Record<string, unknown>;

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const qt = (t: { name: string; schema?: string }) => (t.schema ? `${q(t.schema)}.${q(t.name)}` : q(t.name));

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/**
 * A date as Firebird writes it, in local time (node-firebird reads and sends
 * dates as local times), so it reads the same as in isql and saves back as is.
 */
function firebirdDate(d: Date, type?: string): string {
	const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
	const ms = d.getMilliseconds();
	const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${ms ? `.${pad(ms, 3)}` : ''}`;
	if (type === 'DATE') return date;
	if (type?.startsWith('TIME') && !type.startsWith('TIMESTAMP')) return time;
	return `${date} ${time}`;
}

/** JSON for what node-firebird returns: dates as Firebird literals, bigints and buffers as strings. */
function jsonValue(value: unknown, type?: string): unknown {
	if (value instanceof Date) return firebirdDate(value, type);
	if (typeof value === 'bigint') return value.toString();
	if (Buffer.isBuffer(value)) return `\\x${value.toString('hex')}`;
	if (typeof value === 'function') return '(blob)';
	return value;
}

function jsonRows(rows: Row[], types: Record<string, string> = {}): Row[] {
	return rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, jsonValue(v, types[k])])));
}

interface Relation {
	key: string;
	name: string;
	schema?: string;
	kind: 'table' | 'view';
	columns: Array<{ name: string; type: string; notNull: boolean; generated: boolean; identity: boolean; binary: boolean }>;
	primaryKey: string[];
}

function relations(snapshot: FirebirdSnapshot): Relation[] {
	const list: Relation[] = [];
	for (const table of Object.values(snapshot.tables)) {
		list.push({
			key: tableKey(table),
			name: table.name,
			...(table.schema ? { schema: table.schema } : {}),
			kind: 'table',
			columns: Object.values(table.columns).map((c) => ({
				name: c.name,
				type: c.type,
				notNull: c.notNull,
				generated: c.generated !== undefined,
				identity: c.identity === 'always',
				binary: c.type === 'BLOB SUB_TYPE BINARY',
			})),
			primaryKey: table.primaryKey?.columns ?? [],
		});
	}
	for (const view of Object.values(snapshot.views ?? {})) {
		list.push({
			key: tableKey(view),
			name: view.name,
			...(view.schema ? { schema: view.schema } : {}),
			kind: 'view',
			columns: Object.values(view.columns ?? {}).map((c) => ({
				name: c.name,
				type: c.type,
				notNull: false,
				generated: false,
				identity: false,
				binary: c.type === 'BLOB SUB_TYPE BINARY',
			})),
			primaryKey: [],
		});
	}
	return list.sort((a, b) => a.key.localeCompare(b.key));
}

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > 10 * 1024 * 1024) throw new HttpError(413, 'request too large');
		chunks.push(chunk as Buffer);
	}
	const text = Buffer.concat(chunks).toString('utf8');
	try {
		return text ? (JSON.parse(text) as Record<string, unknown>) : {};
	} catch {
		throw new HttpError(400, 'invalid JSON');
	}
}

/** Start the studio on an attachment (which the caller detaches after close()). */
export async function startStudio(db: Firebird.Database, options: FirebirdStudioOptions): Promise<FirebirdStudio> {
	const host = options.host ?? '127.0.0.1';
	const token = randomBytes(24).toString('hex');
	const run = (text: string, params: unknown[] = []) => db.queryAsync(text, params) as Promise<Row[]>;
	let cache: Relation[] | undefined;
	const structure = async (refresh = false) => (cache && !refresh ? cache : (cache = relations(await options.introspect())));
	const relation = async (key: unknown) => {
		const found = (await structure()).find((r) => r.key === key);
		if (!found) throw new HttpError(404, `no table or view ${String(key)}`);
		return found;
	};
	const column = (rel: Relation, name: unknown) => {
		const found = rel.columns.find((c) => c.name === name);
		if (!found) throw new HttpError(400, `${rel.key} has no column ${String(name)}`);
		return found;
	};
	/** `WHERE pk1 = ? AND …` for a row of a table with a primary key. */
	const keyCondition = (rel: Relation, key: unknown): { sql: string; params: unknown[] } => {
		if (rel.kind !== 'table' || !rel.primaryKey.length) throw new HttpError(400, `${rel.key} has no primary key: its rows can't be edited here`);
		const values = (key ?? {}) as Row;
		for (const c of rel.primaryKey) if (!(c in values)) throw new HttpError(400, `the row's key misses ${c}`);
		return { sql: rel.primaryKey.map((c) => `${q(c)} = ?`).join(' and '), params: rel.primaryKey.map((c) => values[c]) };
	};
	const editable = (rel: Relation, values: unknown) => {
		const entries = Object.entries((values ?? {}) as Row);
		for (const [name] of entries) {
			const c = column(rel, name);
			if (c.generated || c.identity || c.binary) throw new HttpError(400, `${rel.key}.${name} can't be set here`);
		}
		return entries;
	};

	const api: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
		'/api/structure': async (body) => ({ relations: await structure(body.refresh === true) }),
		'/api/rows': async (body) => {
			const rel = await relation(body.relation);
			const limit = Math.min(Math.max(Number(body.limit) || 50, 1), 1000);
			const offset = Math.max(Number(body.offset) || 0, 0);
			const order = body.orderBy === undefined ? undefined : column(rel, body.orderBy);
			const select = rel.columns.map((c) => (c.binary ? `octet_length(${q(c.name)}) as ${q(c.name)}` : q(c.name))).join(', ');
			const orderBy = order
				? ` order by ${q(order.name)} ${body.desc ? 'desc' : 'asc'}`
				: rel.primaryKey.length
					? ` order by ${rel.primaryKey.map(q).join(', ')}`
					: '';
			const rows = await run(`select ${select || '*'} from ${qt(rel)}${orderBy} offset ${offset} rows fetch next ${limit} rows only`);
			const [count] = await run(`select count(*) as N from ${qt(rel)}`);
			return { rows: jsonRows(rows, Object.fromEntries(rel.columns.map((c) => [c.name, c.type]))), total: Number(count?.N ?? 0) };
		},
		'/api/insert': async (body) => {
			const rel = await relation(body.relation);
			if (rel.kind !== 'table') throw new HttpError(400, `${rel.key} is a view`);
			const entries = editable(rel, body.values);
			const text = entries.length
				? `insert into ${qt(rel)} (${entries.map(([k]) => q(k)).join(', ')}) values (${entries.map(() => '?').join(', ')})`
				: `insert into ${qt(rel)} default values`;
			await run(text, entries.map(([, v]) => v));
			return { ok: true };
		},
		'/api/update': async (body) => {
			const rel = await relation(body.relation);
			const where = keyCondition(rel, body.key);
			const entries = editable(rel, body.values);
			if (!entries.length) return { ok: true };
			await run(`update ${qt(rel)} set ${entries.map(([k]) => `${q(k)} = ?`).join(', ')} where ${where.sql}`, [
				...entries.map(([, v]) => v),
				...where.params,
			]);
			return { ok: true };
		},
		'/api/delete': async (body) => {
			const rel = await relation(body.relation);
			const where = keyCondition(rel, body.key);
			await run(`delete from ${qt(rel)} where ${where.sql}`, where.params);
			return { ok: true };
		},
		'/api/sql': async (body) => {
			const text = String(body.sql ?? '').trim();
			if (!text) throw new HttpError(400, 'no SQL');
			const started = Date.now();
			const result = (await run(text)) as Row[] | Row | undefined;
			const rows = Array.isArray(result) ? result : result ? [result] : [];
			// DDL may have changed the structure
			if (/^\s*(create|alter|drop|recreate)\b/i.test(text)) cache = undefined;
			return { rows: jsonRows(rows.slice(0, 1000)), truncated: rows.length > 1000, ms: Date.now() - started };
		},
	};

	let origin = '';
	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? '/', origin);
		// a page on another site, or a DNS name pointed at 127.0.0.1, has another Host / Origin
		if (req.headers.host !== new URL(origin).host) throw new HttpError(403, 'wrong host');
		if (req.method === 'GET' && url.pathname === '/') {
			if (url.searchParams.get('token') !== token) throw new HttpError(403, 'open the URL printed by drizzle-firebird studio');
			res.writeHead(200, {
				'content-type': 'text/html; charset=utf-8',
				'cache-control': 'no-store',
				'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
				'referrer-policy': 'no-referrer',
			});
			res.end(STUDIO_PAGE);
			return;
		}
		const endpoint = api[url.pathname];
		if (!endpoint) throw new HttpError(404, 'not found');
		if (req.method !== 'POST') throw new HttpError(405, 'POST only');
		if (req.headers['x-studio-token'] !== token) throw new HttpError(403, 'bad token');
		if (req.headers.origin !== undefined && req.headers.origin !== origin) throw new HttpError(403, 'wrong origin');
		if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'JSON only');
		const result = await endpoint(await readJson(req));
		res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
		res.end(JSON.stringify(result));
	};

	const server = createServer((req, res) => {
		handle(req, res).catch((error: unknown) => {
			const status = error instanceof HttpError ? error.status : 400;
			if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: (error as Error).message }));
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(options.port ?? 4983, host, () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	origin = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
	return {
		url: `${origin}/?token=${token}`,
		server,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
