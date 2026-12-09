import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as Firebird from 'node-firebird';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { drizzle, firebirdTable, integer, migrate, timestamp, varchar, type FirebirdDatabaseWithClient } from '../src/index.js';
import { attachOrCreate, connection } from './setup.js';

const fixtures = join(import.meta.dirname, 'fixtures');
const users = firebirdTable('users', {
	id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
	name: varchar('name', { length: 50 }).notNull(),
	createdAt: timestamp('created_at'),
});

let attachment: Firebird.Database | undefined;
let db: FirebirdDatabaseWithClient<Firebird.Database>;
const temp: string[] = [];
let counter = 0;

/** A fresh, empty database per test. */
beforeEach(async () => {
	await attachment?.dropAsync().catch(() => attachment?.detachAsync());
	attachment = await attachOrCreate({ ...connection, database: connection.database!.replace(/\.fdb$/, `-migrate-${++counter}.fdb`) });
	db = drizzle(attachment);
});

afterAll(async () => {
	await attachment?.dropAsync().catch(() => attachment?.detachAsync());
	for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});

const copyFixture = (name: string) => {
	const dir = mkdtempSync(join(tmpdir(), 'drizzle-firebird-'));
	temp.push(dir);
	cpSync(join(fixtures, name), dir, { recursive: true });
	return dir;
};

const tableExists = async (name: string) =>
	(await db.execute(sql`select 1 from rdb$relations where rdb$relation_name = ${name}`)).rows.length > 0;

describe('migrate()', () => {
	it('applies plain SQL files in numeric order, once', async () => {
		const applied = await migrate(db, { migrationsFolder: join(fixtures, 'migrations-plain') });
		expect(applied.map((m) => m.name)).toEqual(['1_users', '2_trigger', '10_posts']);
		expect(await tableExists('POSTS')).toBe(true);

		// seed row from 1_users, trigger from 2_trigger
		const [row] = await db.insert(users).values({ name: 'bob' }).returning();
		expect(row!.createdAt).toBeInstanceOf(Date);
		expect((await db.select({ name: users.name }).from(users).orderBy(users.id)).map((u) => u.name)).toEqual(['admin', 'bob']);

		expect(await migrate(db, { migrationsFolder: join(fixtures, 'migrations-plain') })).toEqual([]);
		const recorded = await db.execute(sql`select ${sql.identifier('name')} from ${sql.identifier('__drizzle_migrations')} order by 1`);
		expect(recorded.rows.map((r) => Object.values(r)[0])).toEqual(['10_posts', '1_users', '2_trigger']);
	});

	it('applies only new migrations on later runs', async () => {
		const dir = copyFixture('migrations-plain');
		rmSync(join(dir, '10_posts.sql'));
		expect((await migrate(db, { migrationsFolder: dir })).map((m) => m.name)).toEqual(['1_users', '2_trigger']);
		cpSync(join(fixtures, 'migrations-plain', '10_posts.sql'), join(dir, '10_posts.sql'));
		expect((await migrate(db, { migrationsFolder: dir })).map((m) => m.name)).toEqual(['10_posts']);
	});

	it('refuses to run when an applied migration was edited', async () => {
		const dir = copyFixture('migrations-plain');
		await migrate(db, { migrationsFolder: dir });
		writeFileSync(join(dir, '10_posts.sql'), 'create table posts2 (id integer);');
		writeFileSync(join(dir, '11_new.sql'), 'create table never (id integer);');
		await expect(migrate(db, { migrationsFolder: dir })).rejects.toThrow(/"10_posts" was changed/);
		expect(await tableExists('NEVER')).toBe(false);
	});

	it('reads drizzle-kit output (journal + statement breakpoints)', async () => {
		const applied = await migrate(db, { migrationsFolder: join(fixtures, 'migrations-kit') });
		expect(applied.map((m) => m.name)).toEqual(['0000_init', '0001_tags']);
		await db.execute(sql`insert into "kit_items" ("id", "name", "tag") values (1, 'a', 'x')`);
	});

	it('reports the failing migration and statement; earlier statements stay applied by default', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'drizzle-firebird-'));
		temp.push(dir);
		writeFileSync(join(dir, '1_bad.sql'), 'create table first_ok (id integer);\ncreate table broken (;\n');
		await expect(migrate(db, { migrationsFolder: dir })).rejects.toThrow(/migration "1_bad" failed at statement 2/);
		expect(await tableExists('FIRST_OK')).toBe(true);
		// not recorded, so a fixed file runs again
		writeFileSync(join(dir, '1_bad.sql'), 'create table broken (id integer);\n');
		expect((await migrate(db, { migrationsFolder: dir })).map((m) => m.name)).toEqual(['1_bad']);
	});

	it("rolls back the whole migration with transaction: 'migration'", async () => {
		const dir = mkdtempSync(join(tmpdir(), 'drizzle-firebird-'));
		temp.push(dir);
		writeFileSync(join(dir, '1_bad.sql'), 'create table first_ok (id integer);\ncreate table broken (;\n');
		await expect(migrate(db, { migrationsFolder: dir, transaction: 'migration' })).rejects.toThrow(/statement 2/);
		expect(await tableExists('FIRST_OK')).toBe(false);
	});

	it('uses a custom migrations table', async () => {
		await migrate(db, { migrationsFolder: join(fixtures, 'migrations-kit'), migrationsTable: 'schema_history' });
		expect(await tableExists('SCHEMA_HISTORY')).toBe(true);
		expect(await tableExists('__DRIZZLE_MIGRATIONS')).toBe(false);
	});
});
