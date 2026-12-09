// Type-checks the package as a CommonJS TypeScript consumer would see it.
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
