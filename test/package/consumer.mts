// Type-checks the package as a ESM TypeScript consumer would see it.
import { eq } from 'drizzle-orm';
import { drizzle, firebirdTable, int128, integer, uuid, type FirebirdDatabaseWithClient } from 'drizzle-firebird';
import type * as Firebird from 'node-firebird';

const t = firebirdTable('t', { id: integer('id').primaryKey(), big: int128('big'), key: uuid('key') });
declare const attachment: Firebird.Database;
const db: FirebirdDatabaseWithClient<Firebird.Database> = drizzle(attachment);
export async function rows(): Promise<{ id: number; big: bigint | null; key: string | null }[]> {
	return db.select().from(t).where(eq(t.id, 1));
}

// Fail if the package's types resolved to `any` (e.g. a broken .d.ts lookup).
type IsAny<T> = 0 extends 1 & T ? true : false;
type Row = Awaited<ReturnType<typeof rows>>[number];
export const notAny: [IsAny<typeof db>, IsAny<typeof t.$inferSelect>, IsAny<Row['big']>] = [false, false, false];
export const big: bigint | null = null as unknown as (typeof t.$inferSelect)['big'];

// Relational queries, schemas, iterate() and migrate() with a schema-aware db.
import { relations } from 'drizzle-orm';
import { firebirdSchema, iterate, migrate } from 'drizzle-firebird';
const sales = firebirdSchema('sales');
const orders = sales.table('orders', { id: integer('id').primaryKey(), tId: integer('t_id').notNull() });
const ordersRelations = relations(orders, ({ one }) => ({ t: one(t, { fields: [orders.tId], references: [t.id] }) }));
const withSchema = drizzle(attachment, { schema: { t, orders, ordersRelations } });
export async function relational(): Promise<number | undefined> {
	await migrate(withSchema, { migrationsFolder: './migrations' });
	for await (const row of iterate(withSchema.select().from(orders))) return row.tId;
	const first = await withSchema.query.orders.findFirst({ with: { t: true } });
	return first?.t.id;
}

// drizzle-firebird/wasm: a real FirebirdBrowser is accepted, results are typed.
import { FirebirdBrowser } from 'firebird-wasm/browser';
import { drizzle as wasmDrizzle, migrate as wasmMigrate, FirebirdWasmClient, firebirdTable as wasmTable, blob } from 'drizzle-firebird/wasm';
const files = wasmTable('files', { id: integer('id').primaryKey(), data: blob('data') });
const browserDb = wasmDrizzle(new FirebirdBrowser('app', { types: { binary: true } }), { schema: { files }, lockTimeout: 1000 });
export const browserClient: FirebirdWasmClient = browserDb.$client;
export async function browserRows(): Promise<{ id: number; data: Uint8Array | null }[]> {
	await wasmMigrate(browserDb, { migrations: { './migrations/0000_init.sql': 'create table files (id integer primary key, data blob);' } });
	return browserDb.query.files.findMany();
}
export const wasmNotAny: [IsAny<typeof browserDb>, IsAny<Awaited<ReturnType<typeof browserRows>>>] = [false, false];
