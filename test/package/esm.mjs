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
