// Loads the built package through its "import" export condition.
import assert from 'node:assert';
import { eq } from 'drizzle-orm';
import { drizzle, firebirdTable, integer, varchar } from 'drizzle-firebird';

const users = firebirdTable('users', { id: integer('id').primaryKey(), name: varchar('name', { length: 20 }) });
assert.strictEqual(
	drizzle.mock().select().from(users).where(eq(users.id, 1)).toSQL().sql,
	'select "ID", "NAME" from "USERS" where "USERS"."ID" = ?',
);
console.log('esm ok');

// drizzle-firebird/wasm on a real engine, without node-firebird
const wasm = await import('drizzle-firebird/wasm');
const { FirebirdBrowser } = await import('firebird-wasm');
const engine = new FirebirdBrowser('memory://package-test', { types: { binary: true } });
const wdb = wasm.drizzle(engine);
await wasm.migrate(wdb, { migrations: [{ name: '1_users', sql: 'create table users (id integer primary key, name varchar(20));' }] });
await wdb.insert(users).values({ id: 1, name: 'ann' });
assert.deepStrictEqual(await wdb.select().from(users), [{ id: 1, name: 'ann' }]);
await engine.close();
console.log('esm wasm ok');

// drizzle-firebird/kit: schema → DDL
const kit = await import('drizzle-firebird/kit');
const { statements } = kit.diffSnapshots(kit.emptySnapshot(), kit.fromSchema({ users }));
assert.match(statements[0], /^CREATE TABLE "USERS" \(\n\t"ID" INTEGER NOT NULL,/);
console.log('esm kit ok');
