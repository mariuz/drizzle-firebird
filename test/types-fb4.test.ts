import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Firebird from 'node-firebird';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
	decfloat,
	drizzle,
	excluded,
	firebirdTable,
	int128,
	integer,
	time,
	timestamp,
	uuid,
	varchar,
	type FirebirdDatabaseWithClient,
} from '../src/index.js';
import { attachOrCreate, connection } from './setup.js';

const tokens = firebirdTable('tokens', {
	id: uuid('id').primaryKey().$defaultFn(() => randomUUID()),
	label: varchar('label', { length: 20 }),
});

const wide = firebirdTable('wide', {
	id: integer('id').primaryKey(),
	big: int128('big'),
	bigText: int128('big_text', { mode: 'string' }),
	d16: decfloat('d16', { precision: 16 }),
	d34: decfloat('d34'),
	at: timestamp('at', { withTimezone: true }),
	atText: timestamp('at_text', { withTimezone: true, mode: 'string' }),
	clock: time('clock', { withTimezone: true }),
});

let attachment: Firebird.Database;
let db: FirebirdDatabaseWithClient<Firebird.Database>;
let major = 0;
/** node-firebird before the OCTETS fix cannot pass binary values on Firebird 6 ("Malformed string"). */
let octetsBroken = false;

beforeAll(async () => {
	attachment = await attachOrCreate({ ...connection, database: connection.database!.replace(/\.fdb$/, '-types.fdb') });
	db = drizzle(attachment);
	const rows = (await attachment.executeAsync(
		"select rdb$get_context('SYSTEM', 'ENGINE_VERSION') from rdb$database",
	)) as unknown as string[][];
	major = Number(String(rows[0]![0]).split('.')[0]);
	await attachment.queryAsync('recreate table tokens (id char(16) character set octets primary key, label varchar(20))');
	try {
		await attachment.queryAsync('select cast(? as char(2) character set octets) from rdb$database', [Buffer.from([0xff, 0x80])]);
	} catch (error) {
		if (!/Malformed string/.test((error as Error).message)) throw error;
		octetsBroken = true;
		console.warn('Skipping uuid tests: this node-firebird version sends OCTETS values as connection-charset text, which Firebird 6 rejects');
	}
	if (major >= 4) {
		await attachment.queryAsync(`recreate table wide (
			id integer primary key, big int128, big_text int128, d16 decfloat(16), d34 decfloat(34),
			"AT" timestamp with time zone, at_text timestamp with time zone, clock time with time zone
		)`);
	}
});

afterAll(async () => {
	await attachment?.dropAsync().catch(() => attachment.detachAsync());
});

describe('uuid (all versions)', () => {
	it('stores UUIDs as CHAR(16) OCTETS and reads them back as strings', async (ctx) => {
		if (octetsBroken) ctx.skip();
		const [row] = await db.insert(tokens).values({ label: 'a' }).returning();
		expect(row!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

		const [{ text }] = (await db.execute<{ TEXT: string }>(sql`select uuid_to_char(id) as text from tokens`)).rows.map(
			(r) => ({ text: r.TEXT }),
		) as [{ text: string }];
		expect(text.toLowerCase()).toBe(row!.id);

		const found = await db.select().from(tokens).where(sql`${tokens.id} = ${sql.param(row!.id, tokens.id)}`);
		expect(found).toEqual([row]);
	});

	it('works as an upsert key and with gen_uuid()', async (ctx) => {
		if (octetsBroken) ctx.skip();
		const id = randomUUID();
		await db.insert(tokens).values({ id, label: 'first' }).onConflictDoUpdate({ target: tokens.id, set: { label: excluded(tokens.label) } });
		await db.insert(tokens).values({ id, label: 'second' }).onConflictDoUpdate({ target: tokens.id, set: { label: excluded(tokens.label) } });
		const rows = await db.select().from(tokens).where(sql`${tokens.id} = ${sql.param(id, tokens.id)}`);
		expect(rows).toEqual([{ id, label: 'second' }]);

		const [generated] = await db.insert(tokens).values({ id: sql`gen_uuid()` as any, label: 'srv' }).returning();
		expect(generated!.id).toMatch(/^[0-9a-f-]{36}$/);
	});

	it('rejects malformed UUIDs', async () => {
		await expect(db.insert(tokens).values({ id: 'not-a-uuid', label: 'x' })).rejects.toThrow(/invalid UUID/);
	});
});

describe('Firebird 4+ types', () => {
	it('round-trips INT128, DECFLOAT and time-zone types', async (ctx) => {
		if (major < 4) ctx.skip();
		const at = new Date('2026-01-02T03:04:05.678Z');
		const value = {
			id: 1,
			big: 170141183460469231731687303715884105727n,
			bigText: '-170141183460469231731687303715884105728',
			d16: '1234567890.123456',
			d34: '1234567890123456789012345.123456789',
			at,
			atText: '2026-06-01 12:00:00 Europe/Bucharest',
			clock: '10:30:00 +02:00',
		};
		await db.insert(wide).values(value);
		const [row] = await db.select().from(wide);
		expect(row).toEqual({
			...value,
			atText: '2026-06-01 09:00:00 UTC', // the zone is normalised to UTC when read back
			clock: '08:30:00 UTC',
		});
		expect(row!.at!.getTime()).toBe(at.getTime());

		const small = await db.insert(wide).values({ id: 2, big: 5n, bigText: '7' }).returning({ big: wide.big, bigText: wide.bigText });
		expect(small).toEqual([{ big: 5n, bigText: '7' }]);
	});

	it('casts the new types in upserts', async (ctx) => {
		if (major < 4) ctx.skip();
		const row = { id: 3, big: 10n ** 30n, d34: '0.1', at: new Date(0), clock: '00:00:01 UTC' };
		for (const d34 of ['0.1', '0.2']) {
			await db.insert(wide).values({ ...row, d34 }).onConflictDoUpdate({ target: wide.id, set: { d34: excluded(wide.d34) } });
		}
		const [saved] = await db.select({ big: wide.big, d34: wide.d34 }).from(wide).where(sql`${wide.id} = 3`);
		expect(saved).toEqual({ big: 10n ** 30n, d34: '0.2' });
	});
});
