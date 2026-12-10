/**
 * What does drizzle-firebird cost on top of node-firebird?
 *
 *   FIREBIRD_PORT=3050 npx tsx bench/run.ts [--iterations 300] [--markdown]
 *
 * Every case does the same work twice on the same attachment: once with
 * plain node-firebird calls (hand-written SQL), once through drizzle. Runs
 * alternate between the two so server caches and GC hit both equally.
 * Reported: the median time of each side, and the overhead as the median of
 * paired differences (each drizzle run minus the raw run next to it), which
 * cancels most of the network and scheduling noise both sides share.
 */
import * as Firebird from 'node-firebird';
import { asc, eq, relations } from 'drizzle-orm';
import { drizzle, firebirdTable, integer, timestamp, varchar } from '../src/index.js';
import { attachOrCreate, connection } from '../test/setup.js';

const args = process.argv.slice(2);
const iterations = Number(args[args.indexOf('--iterations') + 1]) || 300;
const markdown = args.includes('--markdown');

const users = firebirdTable('bench_users', {
	id: integer('id').primaryKey(),
	name: varchar('name', { length: 40 }).notNull(),
	email: varchar('email', { length: 80 }).notNull(),
	createdAt: timestamp('created_at').notNull(),
});
const posts = firebirdTable('bench_posts', {
	id: integer('id').primaryKey(),
	authorId: integer('author_id').notNull(),
	title: varchar('title', { length: 80 }).notNull(),
});
const scratch = firebirdTable('bench_scratch', {
	id: integer('id').primaryKey(),
	name: varchar('name', { length: 40 }).notNull(),
	score: integer('score'),
});
const usersRelations = relations(users, ({ many }) => ({ posts: many(posts) }));
const postsRelations = relations(posts, ({ one }) => ({ author: one(users, { fields: [posts.authorId], references: [users.id] }) }));
const schema = { users, posts, usersRelations, postsRelations };

const USERS = 1000;
const POSTS_PER_USER = 5;
const BULK = 1000;

interface Case {
	name: string;
	/** Operations per call, for bulk cases. */
	reps?: number;
	raw: () => Promise<unknown>;
	drizzle: () => Promise<unknown>;
	/** Run once before each timed call, untimed. */
	reset?: () => Promise<unknown>;
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

async function time(fn: () => Promise<unknown>): Promise<number> {
	const start = process.hrtime.bigint();
	await fn();
	return Number(process.hrtime.bigint() - start) / 1e6;
}

async function main() {
	const attachment = await attachOrCreate({ ...connection, database: connection.database!.replace(/\.fdb$/, '-bench.fdb') });
	const db = drizzle(attachment, { schema });
	try {
		for (const ddl of [
			'recreate table bench_users (id integer primary key, name varchar(40) not null, email varchar(80) not null, created_at timestamp not null)',
			'recreate table bench_posts (id integer primary key, author_id integer not null, title varchar(80) not null)',
			'recreate table bench_scratch (id integer primary key, name varchar(40) not null, score integer)',
		]) await attachment.queryAsync(ddl);
		await attachment.queryAsync('create index bench_posts_author on bench_posts (author_id)');
		await db.insert(users).values(Array.from({ length: USERS }, (_, i) => ({ id: i + 1, name: `user ${i}`, email: `u${i}@example.com`, createdAt: new Date(2026, 0, 1 + (i % 28)) })));
		await db.insert(posts).values(Array.from({ length: USERS * POSTS_PER_USER }, (_, i) => ({ id: i + 1, authorId: (i % USERS) + 1, title: `post ${i}` })));

		const version = (await attachment.queryAsync(`select rdb$get_context('SYSTEM', 'ENGINE_VERSION') as v from rdb$database`)) as { V: string }[];

		// drizzle returns rowCount for insert/update/delete; node-firebird fetches it
		// with one extra round trip ({ withMeta: true }), so the raw side asks too
		const write = (sqlText: string, params: unknown[], executor: Firebird.Database | Firebird.Transaction = attachment) =>
			executor.queryAsync(sqlText, params as Firebird.QueryParams, { withMeta: true });
		let nextId = 1;
		const clearScratch = () => attachment.queryAsync('delete from bench_scratch');
		const bulkRows = () => Array.from({ length: BULK }, (_, i) => ({ id: i + 1, name: `row ${i}`, score: i }));
		const canBatch = Number(version[0]!.V.split('.')[0]) >= 4;

		const cases: Case[] = [
			{
				name: 'select one row by primary key',
				raw: () => attachment.queryAsync('select id, name, email, created_at from bench_users where id = ?', [(nextId++ % USERS) + 1]),
				drizzle: () => db.select().from(users).where(eq(users.id, (nextId++ % USERS) + 1)),
			},
			{
				name: 'select 100 rows',
				raw: () => attachment.queryAsync('select id, name, email, created_at from bench_users order by id offset 0 rows fetch next 100 rows only'),
				drizzle: () => db.select().from(users).orderBy(asc(users.id)).limit(100),
			},
			{
				name: 'select 1000 rows',
				raw: () => attachment.queryAsync('select id, name, email, created_at from bench_users'),
				drizzle: () => db.select().from(users),
			},
			{
				name: 'join, 100 rows',
				raw: () =>
					attachment.queryAsync(
						'select p.id, p.title, u.id, u.name from bench_posts p join bench_users u on u.id = p.author_id order by p.id offset 0 rows fetch next 100 rows only',
					),
				drizzle: () =>
					db
						.select({ id: posts.id, title: posts.title, author: { id: users.id, name: users.name } })
						.from(posts)
						.innerJoin(users, eq(users.id, posts.authorId))
						.orderBy(asc(posts.id))
						.limit(100),
			},
			{
				name: '20 users with their posts',
				// hand-written equivalent of what the relational query does
				raw: async () => {
					const us = (await attachment.queryAsync('select id, name from bench_users order by id offset 0 rows fetch next 20 rows only')) as { ID: number }[];
					const ids = us.map((u) => u.ID);
					const ps = (await attachment.queryAsync(
						`select id, author_id, title from bench_posts where author_id in (${ids.map(() => '?').join(', ')})`,
						ids,
					)) as { AUTHOR_ID: number }[];
					return us.map((u) => ({ ...u, posts: ps.filter((p) => p.AUTHOR_ID === u.ID) }));
				},
				drizzle: () => db.query.users.findMany({ columns: { id: true, name: true }, orderBy: (u, { asc }) => asc(u.id), limit: 20, with: { posts: true } }),
			},
			{
				name: 'insert one row',
				reset: clearScratch,
				raw: () => write('insert into bench_scratch (id, name, score) values (?, ?, ?)', [1, 'one', 1]),
				drizzle: () => db.insert(scratch).values({ id: 1, name: 'one', score: 1 }),
			},
			{
				name: 'insert one row, returning',
				reset: clearScratch,
				raw: () => write('insert into bench_scratch (id, name, score) values (?, ?, ?) returning id, name, score', [1, 'one', 1]),
				drizzle: () => db.insert(scratch).values({ id: 1, name: 'one', score: 1 }).returning(),
			},
			{
				name: `insert ${BULK} rows`,
				reps: BULK,
				reset: clearScratch,
				raw: async () => {
					const tx = await attachment.transactionAsync();
					const rows = bulkRows().map((r) => [r.id, r.name, r.score]);
					if (canBatch) await tx.executeBatchAsync('insert into bench_scratch (id, name, score) values (?, ?, ?)', rows);
					else for (const r of rows) await tx.queryAsync('insert into bench_scratch (id, name, score) values (?, ?, ?)', r);
					await tx.commitAsync();
				},
				drizzle: () => db.insert(scratch).values(bulkRows()),
			},
			{
				name: 'update one row',
				raw: () => write('update bench_users set name = ? where id = ?', ['renamed', (nextId++ % USERS) + 1]),
				drizzle: () => db.update(users).set({ name: 'renamed' }).where(eq(users.id, (nextId++ % USERS) + 1)),
			},
			{
				name: 'transaction: select + update',
				raw: async () => {
					const id = (nextId++ % USERS) + 1;
					const tx = await attachment.transactionAsync();
					try {
						const [row] = (await tx.queryAsync('select id, name, email, created_at from bench_users where id = ?', [id])) as { NAME: string }[];
						await write('update bench_users set name = ? where id = ?', [row!.NAME, id], tx);
						await tx.commitAsync();
					} catch (error) {
						await tx.rollbackAsync();
						throw error;
					}
				},
				drizzle: () =>
					db.transaction(async (tx) => {
						const id = (nextId++ % USERS) + 1;
						const [row] = await tx.select().from(users).where(eq(users.id, id));
						await tx.update(users).set({ name: row!.name }).where(eq(users.id, id));
					}),
			},
		];

		const results: { name: string; raw: number; drizzle: number; overhead: number }[] = [];
		for (const c of cases) {
			const n = c.reps ? Math.max(10, Math.round(iterations / 20)) : iterations;
			const raw: number[] = [];
			const orm: number[] = [];
			for (let i = 0; i < Math.min(20, n); i++) {
				await c.reset?.(); await c.raw();
				await c.reset?.(); await c.drizzle();
			}
			const diffs: number[] = [];
			for (let i = 0; i < n; i++) {
				// alternate which side goes first
				for (const side of i % 2 ? (['drizzle', 'raw'] as const) : (['raw', 'drizzle'] as const)) {
					await c.reset?.();
					(side === 'raw' ? raw : orm).push(await time(c[side]));
				}
				diffs.push(orm[i]! - raw[i]!);
			}
			const per = c.reps ?? 1;
			results.push({ name: c.name, raw: median(raw) / per, drizzle: median(orm) / per, overhead: median(diffs) / per });
			if (!markdown) process.stderr.write('.');
		}

		const signed = (ms: number) => (ms >= 0 ? '+' : '−') + fmt(Math.abs(ms));
		const pct = (r: { raw: number; overhead: number }) => `${r.overhead >= 0 ? '+' : '−'}${Math.abs((r.overhead / r.raw) * 100).toFixed(0)}%`;
		const fmt = (ms: number) => (ms < 0.1 ? `${(ms * 1000).toFixed(1)} µs` : `${ms.toFixed(2)} ms`);
		const header = `Firebird ${version[0]!.V}, Node ${process.version}, node-firebird ${(await import('node-firebird/package.json', { with: { type: 'json' } })).default.version}, median of ${iterations} runs (bulk: per row)`;
		if (markdown) {
			console.log(header + '\n');
			console.log('| operation | node-firebird | drizzle-firebird | overhead |');
			console.log('|---|---:|---:|---:|');
			for (const r of results) console.log(`| ${r.name} | ${fmt(r.raw)} | ${fmt(r.drizzle)} | ${signed(r.overhead)} (${pct(r)}) |`);
		} else {
			console.log('\n' + header);
			console.table(
				results.map((r) => ({ operation: r.name, 'node-firebird': fmt(r.raw), drizzle: fmt(r.drizzle), overhead: `${signed(r.overhead)} (${pct(r)})` })),
			);
		}
	} finally {
		await attachment.dropAsync().catch(() => attachment.detachAsync());
	}
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
