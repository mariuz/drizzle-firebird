import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as Firebird from 'node-firebird';
import { relations, sql } from 'drizzle-orm';
import type { Logger } from 'drizzle-orm/logger';
import { drizzle, firebirdTable, foreignKey, integer, primaryKey, timestamp, varchar, type FirebirdDatabaseWithClient } from '../src/index.js';
import { attachOrCreate, connection } from './setup.js';

const users = firebirdTable('users', {
	id: integer('id').primaryKey(),
	name: varchar('name', { length: 20 }).notNull(),
	managerId: integer('manager_id'),
});
const profiles = firebirdTable('profiles', {
	userId: integer('user_id').primaryKey(),
	bio: varchar('bio', { length: 50 }),
});
const posts = firebirdTable('posts', {
	id: integer('id').primaryKey(),
	authorId: integer('author_id').notNull(),
	title: varchar('title', { length: 40 }).notNull(),
	createdAt: timestamp('created_at').notNull(),
});
const comments = firebirdTable('comments', {
	id: integer('id').primaryKey(),
	postId: integer('post_id').notNull(),
	body: varchar('body', { length: 40 }).notNull(),
});
// composite key: an order line belongs to (orderNo, region)
const orders = firebirdTable('orders', { orderNo: integer('order_no'), region: varchar('region', { length: 2 }), customer: varchar('customer', { length: 20 }) }, (t) => [
	primaryKey({ columns: [t.orderNo, t.region] }),
]);
const orderLines = firebirdTable('order_lines', { id: integer('id').primaryKey(), orderNo: integer('order_no'), region: varchar('region', { length: 2 }), sku: varchar('sku', { length: 10 }) }, (t) => [
	foreignKey({ columns: [t.orderNo, t.region], foreignColumns: [orders.orderNo, orders.region] }),
]);

const usersRelations = relations(users, ({ one, many }) => ({
	profile: one(profiles, { fields: [users.id], references: [profiles.userId] }),
	posts: many(posts),
	manager: one(users, { fields: [users.managerId], references: [users.id], relationName: 'manager' }),
	reports: many(users, { relationName: 'manager' }),
}));
const postsRelations = relations(posts, ({ one, many }) => ({
	author: one(users, { fields: [posts.authorId], references: [users.id] }),
	comments: many(comments),
}));
const commentsRelations = relations(comments, ({ one }) => ({ post: one(posts, { fields: [comments.postId], references: [posts.id] }) }));
const ordersRelations = relations(orders, ({ many }) => ({ lines: many(orderLines) }));
const orderLinesRelations = relations(orderLines, ({ one }) => ({
	order: one(orders, { fields: [orderLines.orderNo, orderLines.region], references: [orders.orderNo, orders.region] }),
}));

const schema = { users, profiles, posts, comments, orders, orderLines, usersRelations, postsRelations, commentsRelations, ordersRelations, orderLinesRelations };

class CountingLogger implements Logger {
	count = 0;
	logQuery(): void {
		this.count++;
	}
}

const logger = new CountingLogger();
let attachment: Firebird.Database;
let db: FirebirdDatabaseWithClient<Firebird.Database, typeof schema>;
const at = (day: number) => new Date(2026, 0, day, 12);

beforeAll(async () => {
	attachment = await attachOrCreate({ ...connection, database: connection.database!.replace(/\.fdb$/, '-rqb.fdb') });
	db = drizzle(attachment, { schema, logger });
	for (const ddl of [
		'recreate table users (id integer primary key, name varchar(20) not null, manager_id integer)',
		'recreate table profiles (user_id integer primary key, bio varchar(50))',
		'recreate table posts (id integer primary key, author_id integer not null, title varchar(40) not null, created_at timestamp not null)',
		'recreate table comments (id integer primary key, post_id integer not null, body varchar(40) not null)',
		'recreate table orders (order_no integer not null, region varchar(2) not null, customer varchar(20), primary key (order_no, region))',
		'recreate table order_lines (id integer primary key, order_no integer, region varchar(2), sku varchar(10))',
	]) await attachment.queryAsync(ddl);

	await db.insert(users).values([
		{ id: 1, name: 'Ann' },
		{ id: 2, name: 'Bob', managerId: 1 },
		{ id: 3, name: 'Cid', managerId: 1 },
	]);
	await db.insert(profiles).values({ userId: 1, bio: 'boss' });
	await db.insert(posts).values([
		{ id: 10, authorId: 1, title: 'A1', createdAt: at(1) },
		{ id: 11, authorId: 1, title: 'A2', createdAt: at(2) },
		{ id: 12, authorId: 1, title: 'A3', createdAt: at(3) },
		{ id: 20, authorId: 2, title: 'B1', createdAt: at(4) },
	]);
	await db.insert(comments).values([
		{ id: 100, postId: 10, body: 'nice' },
		{ id: 101, postId: 10, body: 'meh' },
		{ id: 102, postId: 20, body: 'first' },
	]);
	await db.insert(orders).values([{ orderNo: 1, region: 'RO', customer: 'x' }, { orderNo: 1, region: 'MD', customer: 'y' }]);
	await db.insert(orderLines).values([
		{ id: 1, orderNo: 1, region: 'RO', sku: 'ro-a' },
		{ id: 2, orderNo: 1, region: 'RO', sku: 'ro-b' },
		{ id: 3, orderNo: 1, region: 'MD', sku: 'md-a' },
	]);
});

afterAll(async () => {
	await attachment?.dropAsync().catch(() => attachment.detachAsync());
});

beforeEach(() => {
	logger.count = 0;
});

describe('db.query', () => {
	it('loads nested relations with one query per level', async () => {
		const result = await db.query.users.findMany({
			orderBy: (u, { asc }) => asc(u.id),
			with: {
				profile: true,
				posts: { orderBy: (p, { asc }) => asc(p.id), with: { comments: { columns: { body: true } } } },
			},
		});
		expect(logger.count).toBe(4); // users, profiles, posts, comments
		expect(result).toEqual([
			{
				id: 1, name: 'Ann', managerId: null,
				profile: { userId: 1, bio: 'boss' },
				posts: [
					{ id: 10, authorId: 1, title: 'A1', createdAt: at(1), comments: [{ body: 'nice' }, { body: 'meh' }] },
					{ id: 11, authorId: 1, title: 'A2', createdAt: at(2), comments: [] },
					{ id: 12, authorId: 1, title: 'A3', createdAt: at(3), comments: [] },
				],
			},
			{ id: 2, name: 'Bob', managerId: 1, profile: null, posts: [{ id: 20, authorId: 2, title: 'B1', createdAt: at(4), comments: [{ body: 'first' }] }] },
			{ id: 3, name: 'Cid', managerId: 1, profile: null, posts: [] },
		]);

		// the result is typed from the schema
		const title: string = result[0]!.posts[0]!.title;
		const bio: string | null | undefined = result[0]!.profile?.bio;
		expect([title, bio]).toEqual(['A1', 'boss']);
	});

	it('supports columns, extras, where, orderBy, limit and offset', async () => {
		const result = await db.query.users.findMany({
			columns: { id: true },
			extras: { upper: sql<string>`upper(${users.name})`.as('upper') },
			where: (u, { gt }) => gt(u.id, 1),
			orderBy: (u, { desc }) => desc(u.id),
			limit: 1,
			offset: 1,
		});
		expect(result).toEqual([{ id: 2, upper: 'BOB' }]);

		const excluded = await db.query.users.findFirst({ columns: { managerId: false }, where: (u, { eq }) => eq(u.id, 1) });
		expect(excluded).toEqual({ id: 1, name: 'Ann' });
	});

	it('applies limit and offset per parent', async () => {
		const result = await db.query.users.findMany({
			columns: { name: true },
			orderBy: (u, { asc }) => asc(u.id),
			with: { posts: { columns: { title: true }, orderBy: (p, { desc }) => desc(p.createdAt), limit: 2 } },
		});
		expect(result).toEqual([
			{ name: 'Ann', posts: [{ title: 'A3' }, { title: 'A2' }] },
			{ name: 'Bob', posts: [{ title: 'B1' }] },
			{ name: 'Cid', posts: [] },
		]);

		const skipped = await db.query.users.findFirst({
			where: (u, { eq }) => eq(u.id, 1),
			with: { posts: { columns: { title: true }, orderBy: (p, { asc }) => asc(p.id), limit: 1, offset: 1 } },
		});
		expect(skipped!.posts).toEqual([{ title: 'A2' }]);

		// all columns, including the join key the relation also needs
		const latest = await db.query.users.findFirst({
			where: (u, { eq }) => eq(u.id, 1),
			with: { posts: { orderBy: (p, { desc }) => desc(p.id), limit: 1 } },
		});
		expect(latest!.posts).toEqual([{ id: 12, authorId: 1, title: 'A3', createdAt: at(3) }]);
	});

	it('follows one relations and self references', async () => {
		const post = await db.query.posts.findFirst({
			where: (p, { eq }) => eq(p.id, 20),
			with: { author: { with: { manager: { columns: { name: true } } } } },
		});
		expect(post!.author).toEqual({ id: 2, name: 'Bob', managerId: 1, manager: { name: 'Ann' } });

		const ann = await db.query.users.findFirst({
			where: (u, { eq }) => eq(u.id, 1),
			columns: { name: true },
			with: { reports: { columns: { name: true }, orderBy: (u, { asc }) => asc(u.name) }, manager: true },
		});
		expect(ann).toEqual({ name: 'Ann', reports: [{ name: 'Bob' }, { name: 'Cid' }], manager: null });
	});

	it('matches composite keys', async () => {
		const result = await db.query.orders.findMany({
			orderBy: (o, { asc }) => asc(o.region),
			columns: { region: true },
			with: { lines: { columns: { sku: true }, orderBy: (l, { asc }) => asc(l.id) } },
		});
		expect(result).toEqual([
			{ region: 'MD', lines: [{ sku: 'md-a' }] },
			{ region: 'RO', lines: [{ sku: 'ro-a' }, { sku: 'ro-b' }] },
		]);
	});

	it('returns undefined from findFirst when nothing matches', async () => {
		expect(await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, 999) })).toBeUndefined();
	});

	it('works inside transactions', async () => {
		await expect(
			db.transaction(async (tx) => {
				await tx.insert(posts).values({ id: 30, authorId: 3, title: 'C1', createdAt: at(5) });
				const cid = await tx.query.users.findFirst({ where: (u, { eq }) => eq(u.id, 3), with: { posts: true } });
				expect(cid!.posts.map((p) => p.title)).toEqual(['C1']);
				tx.rollback();
			}),
		).rejects.toThrow();
		expect((await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, 3), with: { posts: true } }))!.posts).toEqual([]);
	});

	it('chunks large parent key lists', async () => {
		await db.transaction(async (tx) => {
			await tx.insert(users).values(Array.from({ length: 1200 }, (_, i) => ({ id: 1000 + i, name: `u${i}` })));
			await tx.insert(posts).values(Array.from({ length: 1200 }, (_, i) => ({ id: 5000 + i, authorId: 1000 + i, title: `p${i}`, createdAt: at(1) })));
			logger.count = 0;
			const many = await tx.query.users.findMany({ where: (u, { gte }) => gte(u.id, 1000), with: { posts: { columns: { title: true } } } });
			expect(many).toHaveLength(1200);
			expect(many.every((u) => u.posts.length === 1 && u.posts[0]!.title === `p${u.id - 1000}`)).toBe(true);
			expect(logger.count).toBe(1 + 3); // root + 3 chunks of up to 500 keys
			tx.rollback();
		}).catch(() => {});
	});

	it('supports prepare() with placeholders and toSQL() of the root query', async () => {
		const byId = db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, sql.placeholder('id')), columns: { name: true } }).prepare('byId');
		expect(await byId.execute({ id: 2 })).toEqual({ name: 'Bob' });
		expect(db.query.users.findMany().toSQL().sql).toBe('select "ID", "NAME", "MANAGER_ID" from "USERS"');
	});
});
