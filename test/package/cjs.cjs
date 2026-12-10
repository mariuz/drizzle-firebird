// Loads the built package through its "require" export condition.
const assert = require('node:assert');
const { eq } = require('drizzle-orm');
const { drizzle, firebirdTable, integer, varchar, excluded } = require('drizzle-firebird');

const users = firebirdTable('users', { id: integer('id').primaryKey(), name: varchar('name', { length: 20 }) });
const db = drizzle.mock();

assert.strictEqual(
	db.select().from(users).where(eq(users.id, 1)).limit(1).toSQL().sql,
	'select "ID", "NAME" from "USERS" where "USERS"."ID" = ? fetch next ? rows only',
);
assert.match(
	db.insert(users).values({ id: 1, name: 'a' }).onConflictDoUpdate({ target: users.id, set: { name: excluded(users.name) } }).toSQL().sql,
	/^merge into "USERS"/,
);
assert.strictEqual(typeof require('drizzle-firebird/package.json').version, 'string');
const wasm = require('drizzle-firebird/wasm');
assert.strictEqual(typeof wasm.drizzle, 'function');
assert.strictEqual(typeof wasm.FirebirdWasmClient, 'function');
console.log('cjs ok');
