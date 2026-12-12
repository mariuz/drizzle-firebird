# drizzle-firebird

A [Drizzle ORM](https://orm.drizzle.team) driver for [Firebird](https://firebirdsql.org) 3, 4 and 5, built on the pure-JavaScript [node-firebird](https://github.com/hgourvest/node-firebird) client.

```ts
import { eq } from 'drizzle-orm';
import { drizzle, firebirdTable, integer, varchar } from 'drizzle-firebird';

const users = firebirdTable('users', {
  id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
  name: varchar('name', { length: 50 }).notNull(),
});

const db = drizzle('firebird://SYSDBA:masterkey@localhost:3050//var/lib/firebird/data/app.fdb');

const [ann] = await db.insert(users).values({ name: 'Ann' }).returning();
const rows = await db.select().from(users).where(eq(users.id, ann.id)).limit(10);
```

> **Status: early (0.x).** The core query builder works and is tested against Firebird 3, 4, 5 and 6 (snapshot), and in-process on [firebird-wasm](#embedded-firebird-in-webassembly-no-server), in Node and [in the browser](#in-the-browser).
> drizzle-kit has no Firebird dialect; the bundled [`drizzle-firebird` CLI](#generating-migrations-the-drizzle-firebird-cli) does schema diffing (`generate`, `push`, `pull`, `check`) and migrations run with [`migrate()`](#migrations). See [Limitations](#limitations).

## Install

```sh
npm install drizzle-firebird drizzle-orm node-firebird
```

`drizzle-orm` and `node-firebird` (2.24.0 or later) are peer dependencies. The package works with both `import` and `require()`. In the browser you need `firebird-wasm` instead of `node-firebird`: see [In the browser](#in-the-browser).

## Connecting

```ts
import * as Firebird from 'node-firebird';
import { drizzle } from 'drizzle-firebird';

// 1. Let drizzle-firebird create a node-firebird pool (blobAsText: true and numericMode: 'safe' by default)
const db = drizzle({
  connection: { host: 'localhost', port: 3050, database: '/data/app.fdb', user: 'SYSDBA', password: 'masterkey' },
  poolSize: 10,
  logger: true,
});

// 2. A firebird:// URI (also creates a pool)
const db = drizzle('firebird://SYSDBA:masterkey@localhost:3050//data/app.fdb');

// 3. Your own attachment or pool
Firebird.attach(options, (err, attachment) => {
  const db = drizzle(attachment);           // or drizzle({ client: attachment })
});
const db = drizzle(Firebird.pool(5, options));
```

When you create the attachment yourself, set **`blobAsText: true`** so `BLOB SUB_TYPE TEXT` columns (including `text()` and `json()`) arrive as strings, and **`numericMode: 'safe'`** so `BIGINT` and `NUMERIC` values beyond 2^53 arrive exact. node-firebird's default, `'lossy'`, rounds them to the nearest JavaScript number, which `bigint({ mode: 'bigint' })` and `numeric()` columns can't undo. Pools drizzle-firebird creates use both by default; options you pass win.

`db.$client` is the underlying node-firebird `Database` or pool (call `db.$client.destroy()` / `detach()` to close it).

### Embedded Firebird in WebAssembly (no server)

[`firebird-wasm`](https://www.npmjs.com/package/firebird-wasm) is the Firebird 6 engine compiled to WebAssembly. Through node-firebird's `wasm: true` it runs inside your Node.js process, the way [PGlite](https://orm.drizzle.team/docs/connect-pglite) runs PostgreSQL. You don't need a server, a client library or a native addon:

```sh
npm install drizzle-firebird drizzle-orm node-firebird firebird-wasm
```

```ts
import { drizzle } from 'drizzle-firebird';

// in memory, gone when the last connection closes
const db = drizzle({ connection: { wasm: true, database: 'memory://app' } });

// or a local .fdb file, created on first use and saved after every commit
const db = drizzle({ connection: { wasm: true, database: './data/app.fdb' } });
```

Everything else is the same API: queries, relational queries, upserts, batches, transactions and savepoints, `migrate()` and `iterate()`. The test suite runs on it in CI. That makes it a good fit for test suites (an in-memory database per test file, no Docker), CLIs, Electron/desktop apps and local caches. `.fdb` files move between it and a Firebird 6 server. See [examples/wasm.ts](examples/wasm.ts) and node-firebird's [WASM guide](https://github.com/hgourvest/node-firebird/blob/master/docs/WASM.md) for persistence modes (`wasmPersist`) and concurrency (one writer at a time per database, like SQLite).

Differences from a server:
- `iterate()` reads the result whole and then yields its rows, because the engine has no cursor streaming.
- firebird-wasm 0.30 has no time zone region data, so the engine treats a region such as `'Europe/Bucharest'` as UTC. Offsets such as `'+02:00'` are exact.

### In the browser

`drizzle-firebird/wasm` runs drizzle-firebird directly on a firebird-wasm engine, without node-firebird, so the same schema and queries work in a web page or a Worker. It is drizzle's [PGlite](https://orm.drizzle.team/docs/connect-pglite) setup for Firebird:

```sh
npm install drizzle-firebird drizzle-orm firebird-wasm
```

```ts
import { FirebirdBrowser } from 'firebird-wasm/browser';
import { drizzle, migrate } from 'drizzle-firebird/wasm';
import * as schema from './schema';

const engine = new FirebirdBrowser('app', {             // stored in IndexedDB as 'app'
  worker: new Worker(new URL('./engine-worker.js', import.meta.url)),
  types: { binary: true },                              // required: binary values as bytes
});
const db = drizzle(engine, { schema });

// migrations bundled as text, e.g. with Vite
await migrate(db, {
  migrations: import.meta.glob('./migrations/*.sql', { query: '?raw', import: 'default', eager: true }),
});

const notes = await db.query.notes.findMany({ with: { author: true } });
```

[examples/browser](examples/browser) is a complete Vite app: a notes list stored in IndexedDB, with the engine in a Worker. CI builds it and runs it in headless Chromium. Setting up the engine's Worker and assets is firebird-wasm's part; its [integration guide](https://github.com/mariuz/electric-firebird/blob/main/docs/integration.md) covers bundlers, the threaded build and persistence.

The API is the one from `drizzle-firebird`, with these differences:
- **`drizzle(engine, config)`** takes a `FirebirdBrowser` (also `memory://` names, and the engine in Node). There are no pools or connection options. `config.lockTimeout` sets how long a writer waits for its turn (below). `config.numericMode` works as node-firebird's option and defaults to `'safe'`. `db.$client.engine` is the engine.
- **`migrate(db, { migrations })`** takes the SQL as text: a `{ path: sql }` map (Vite's `import.meta.glob`), sorted by file name, or a list of `{ name, sql }`. It records the same names and SHA-256 hashes in the same table as the folder-based `migrate()`, so a database can move between them.
- **Writers take turns**, as in SQLite and node-firebird's wasm backend. The engine runs on one thread, so a statement waiting for a row lock would never return. So one read-write transaction (or autocommitted write) runs at a time per engine and the others queue. A writer still waiting after `lockTimeout` (default 10 s) fails with a lock conflict (`code: 'ELOCKED'`). That happens, for example, when you write through `db` instead of `tx` inside a transaction. Reads never wait.
- **Binary values** (`blob()`, binary `uuid()` keys) are `Uint8Array`s instead of `Buffer`s.
- `iterate()` reads the whole result first, and time zone regions are read as UTC, as in Node above.

The integration test suite runs through this entry too, in CI (`FIREBIRD_WASM=browser`).

## Schema

Tables are declared with `firebirdTable`. Column builders are drizzle's pg-core builders, plus Firebird-aware temporal and binary types:

| Builder | Firebird type | JS type |
|---|---|---|
| `smallint`, `integer` | SMALLINT, INTEGER | `number` |
| `bigint(name, { mode: 'number' \| 'bigint' })` | BIGINT | `number` / `bigint` |
| `numeric`, `decimal` | NUMERIC, DECIMAL | `string` |
| `real`, `doublePrecision` | FLOAT, DOUBLE PRECISION | `number` |
| `varchar`, `char` | VARCHAR, CHAR | `string` |
| `text` | BLOB SUB_TYPE TEXT (or a long VARCHAR) | `string` |
| `json` | BLOB SUB_TYPE TEXT / VARCHAR holding JSON | parsed value |
| `boolean` | BOOLEAN | `boolean` |
| `timestamp(name, { mode: 'date' \| 'string' })` | TIMESTAMP | `Date` / `'YYYY-MM-DD HH:MM:SS[.fff]'` |
| `date(name, { mode: 'string' \| 'date' })` | DATE | `'YYYY-MM-DD'` / `Date` |
| `time` | TIME | `'HH:MM:SS[.fff]'` |
| `blob` | BLOB SUB_TYPE BINARY | `Buffer` |
| `uuid` | CHAR(16) CHARACTER SET OCTETS | `string` (`'xxxxxxxx-xxxx-…'`) |
| `int128(name, { mode: 'bigint' \| 'string' })` | INT128 (Firebird 4+) | `bigint` / `string`, exact |
| `decfloat(name, { precision: 16 \| 34 })` | DECFLOAT (Firebird 4+) | `string`, exact |
| `timestamp(name, { withTimezone: true })` | TIMESTAMP WITH TIME ZONE (Firebird 4+) | `Date` / `'… UTC'` string |
| `time(name, { withTimezone: true })` | TIME WITH TIME ZONE (Firebird 4+) | `'HH:MM:SS[.fff] UTC'` |

Import `timestamp`, `date`, `time`, `blob` and `uuid` from `drizzle-firebird`, **not** from `drizzle-orm/pg-core`: the pg-core versions expect PostgreSQL's text format and will mangle Firebird values. Temporal values use the client's local time zone, which is how node-firebird encodes them.

Time-zone columns accept any Firebird zone literal on input (`'2026-06-01 12:00 Europe/Bucharest'`, `'10:30 +02:00'`) and read back in UTC: node-firebird returns them as instants, so the original zone name is not kept. `uuid` values work with Firebird's `GEN_UUID()`, `UUID_TO_CHAR()` and `CHAR_TO_UUID()`; generate them in JS with `.$defaultFn(() => crypto.randomUUID())` or on the server with ``.default(sql`gen_uuid()`)``.

Constraints and modifiers work as usual: `.primaryKey()`, `.notNull()`, `.default()`, `.$defaultFn()`, `.generatedByDefaultAsIdentity()` (Firebird 3+), `.generatedAlwaysAsIdentity()` (Firebird 4+), `index()`, `unique()`, `foreignKey()`.

A table's `SQL SECURITY` (Firebird 4+), which its computed columns and checks run with, goes with its keys and indexes: `firebirdTable('orders', { … }, () => [sqlSecurity('definer')])`. Only the [CLI](#generating-migrations-the-drizzle-firebird-cli) reads it, and a change becomes `ALTER TABLE … ALTER SQL SECURITY` (or `DROP SQL SECURITY`).

### Schemas (Firebird 6)

Firebird 6 adds SQL schemas. Declare tables on a `firebirdSchema()` to have them qualified:

```ts
import { firebirdSchema, firebirdTable, integer, varchar } from 'drizzle-firebird';

const sales = firebirdSchema('sales');
export const orders = sales.table('orders', { id: integer('id').primaryKey(), total: integer('total') });
// select "ID", "TOTAL" from "SALES"."ORDERS" ...

export const settings = firebirdTable('settings', { key: varchar('key', { length: 40 }).primaryKey() });
// unqualified: resolved through the connection's search path
```

Tables declared with `firebirdTable()` stay unqualified. The server resolves them through the connection's search path, `PUBLIC` by default; set it with node-firebird's `searchPath` or `defaultSchema` connection options. Schema names follow [identifier case](#identifier-case) like any other name. Joins, upserts, `RETURNING`, relational queries and migrations work with schema-qualified tables.

### Views and sequences

```ts
import { firebirdSequence, firebirdView, nextValue } from 'drizzle-firebird';

export const activeUsers = firebirdView('active_users').as((qb) =>
  qb.select({ id: users.id, name: users.name }).from(users).where(eq(users.active, true)),
);
export const userCounts = firebirdView('user_counts', { total: integer('total') }).as(
  sql`select count(*) as total from users`,
);
export const invoiceNumbers = firebirdSequence('invoice_numbers', { startWith: 1000, increment: 1 });

await db.select().from(activeUsers);
await db.insert(invoices).values({ number: nextValue(invoiceNumbers), total: '9.99' }); // NEXT VALUE FOR
```

- **Views:** `firebirdView()` builds its query with Firebird's SQL (`FETCH`/`OFFSET`, …). Select from a view like a table. Firebird has no materialized views.
- **Sequences:** Firebird sequences (generators) have only `startWith` and `increment`; `minValue`, `maxValue`, `cache` and `cycle` are rejected. On Firebird 3, `START WITH n` makes the first value n + increment.
- **Firebird 6 schemas:** `firebirdSchema('sales').view(…)` and `.sequence(…)` work too.

### Domains

```ts
import { firebirdDomain } from 'drizzle-firebird';

export const positiveInt = firebirdDomain<number>('positive_int', {
  type: 'integer',
  notNull: true,                 // optional, as are default and check
  default: 1,
  check: sql`value > 0`,
});
export const items = firebirdTable('items', {
  qty: positiveInt('qty'),       // a column of the domain; .notNull() and .default() add column-level ones
});
```

- **Columns of a domain** are declared by calling the domain. `TData` is the column's TypeScript type, what node-firebird returns for the base type. Queries cast to the base type.
- **The kit** creates domains before the tables, alters them with `ALTER DOMAIN` (type, default, `NOT NULL`, check), and drops them once no column uses them. A domain's type change counts as retyping its columns, so keys, indexes, views and PSQL on them are rebuilt around it. A column moving onto or off a domain is a type change (`ALTER COLUMN … TYPE "POSITIVE_INT"`).
- **Firebird 6 schemas:** `schema: firebirdSchema('sales')` (or `'sales'`).
- **push** manages domains once the schema declares one. Until then, it compares domain columns by their base type, as earlier releases did. `tablesFilter` doesn't apply to domains, which are types; `schemaFilter` does.

### Triggers, procedures and functions

PSQL objects can live in the schema too, and the [CLI](#generating-migrations-the-drizzle-firebird-cli) creates and updates them:

```ts
import { callFunction, executeProcedure, firebirdFunction, firebirdProcedure, firebirdTrigger, selectProcedure } from 'drizzle-firebird';

export const usersBiu = firebirdTrigger('users_biu', {
  table: users,
  timing: 'before',                // or 'after'
  events: ['insert', 'update'],    // one event, or several
  position: 0,                     // optional; active: false makes it INACTIVE
  body: `begin new.email = lower(new.email); end`,
});

export const userCount = firebirdProcedure('user_count', {
  input: { min_id: { type: 'integer', default: 0 } },  // a type, or { type, notNull, default }
  output: { n: 'integer' },
  body: `begin select count(*) from users where id >= :min_id into :n; suspend; end`,
});

export const twice = firebirdFunction('twice', {   // Firebird 3+
  input: { x: 'integer' },
  returns: 'bigint',
  deterministic: true,
  body: `begin return x * 2; end`,
});

await db.execute(selectProcedure(userCount, 10));   // select * from "USER_COUNT"(?)
await db.execute(executeProcedure(userCount));      // execute procedure "USER_COUNT"
await db.select({ doubled: callFunction(twice, users.id) }).from(users);
```

- **`body`** is the PSQL after `AS`: optional `declare variable …;` lines, then `begin … end`. It's a string or `` sql`…` ``, and it's compared with what Firebird stores, so keep it as written.
- **`sqlSecurity`** (Firebird 4+): `'definer'` runs the trigger or routine with its owner's privileges, `'invoker'` with the caller's. Left out, the database's default applies. `pull` reads it, and a change becomes `CREATE OR ALTER` (plus `ALTER TRIGGER … DROP SQL SECURITY` when a trigger's is removed).
- **Firebird 6 schemas:** a trigger goes in its table's schema. Procedures and functions take `schema: firebirdSchema('sales')` (or `'sales'`).
- **In migrations**, Firebird won't drop or rename a column that a trigger or routine uses, and won't drop a routine that something still calls. So `generate` and `push` order the statements around that:
  - triggers that use what changes are dropped first and created last;
  - routines that use it get an empty body first (keeping their signature) and their real body last;
  - a routine that a new view or routine needs is declared with an empty body before the views and gets its body after them, as isql's extract does.

  A changed trigger or routine becomes `CREATE OR ALTER`.
- **push** manages each kind (triggers, procedures, functions, packages) once the schema declares one of it. Until then it leaves the ones in the database alone, such as those made by `--custom` migrations.
- **Legacy UDFs** (`DECLARE EXTERNAL FUNCTION`) are read only: `pull` writes their declarations into the schema module as a comment (ready for a `--custom` migration) and says so in a warning; `generate` and `push` leave them alone. Call one with `` sql`udf_name(${x})` ``. Firebird 4+ disables UDFs unless `UdfAccess` is set in `firebird.conf`.

### Packages

A package (Firebird 3+) groups procedures and functions behind a header. Give the header and the body as the PSQL after `AS`, as Firebird stores them:

```ts
import { callFunction, firebirdPackage, selectProcedure } from 'drizzle-firebird';

export const util = firebirdPackage('util', {
  header: `begin
    procedure user_count returns (n integer);
    function twice(x integer) returns bigint;
  end`,
  body: `begin
    procedure user_count returns (n integer) as begin select count(*) from users into :n; suspend; end
    function twice(x integer) returns bigint as begin return x * 2; end
  end`,
});

await db.execute(selectProcedure(util.procedure('user_count')));   // select * from "UTIL"."USER_COUNT"
await db.select({ doubled: callFunction(util.function('twice'), users.id) }).from(users);
```

- **`body`** is optional: without it the package has a header only, and its routines can't run yet. Private routines go in the body alone.
- **`sqlSecurity`** (Firebird 4+): `'definer'` or `'invoker'`, for all of the package's routines (they can't set their own). Changing it alters the package, then recreates its body.
- **Firebird 6 schemas:** `schema: firebirdSchema('sales')` (or `'sales'`); calls become `"SALES"."UTIL"."TWICE"(…)`.
- **In migrations:** a new package's header is created before the views and routines that call it, and its body before the routines' bodies. A changed header becomes `ALTER PACKAGE` followed by `RECREATE PACKAGE BODY`, since Firebird leaves the old body unusable; a changed body alone becomes `RECREATE PACKAGE BODY`. Firebird records what a package uses against its body, so a body that uses a column being dropped or renamed, or a routine being dropped, is dropped first (`DROP PACKAGE BODY`) and created last. A dropped package is dropped after the views, routines and triggers that call it are rebuilt or dropped.

### Identifier case

Firebird stores unquoted identifiers in upper case. By default drizzle-firebird upper-cases every simple name and quotes it, so

```ts
firebirdTable('users', { createdAt: timestamp('created_at') })
```

produces `"USERS"."CREATED_AT"`, which matches a table created with plain `CREATE TABLE users (created_at TIMESTAMP)`. Quoting also lets you use reserved words such as `day`, `position` or `user` as column names.

If your schema was created with quoted, case-sensitive names, pass `identifierCase: 'preserve'`:

```ts
const db = drizzle(attachment, { identifierCase: 'preserve' }); // "users"."createdAt"
```

drizzle's `casing: 'snake_case'` option is supported too and is applied before case folding.

## Queries

Everything in drizzle's SQL-like query builder:

```ts
await db.select().from(users).where(and(eq(users.city, 'Iasi'), gt(users.id, 10)))
  .orderBy(desc(users.id)).limit(20).offset(40);         // OFFSET ? ROWS FETCH NEXT ? ROWS ONLY

await db.select({ user: users.name, post: posts.title })
  .from(users).leftJoin(posts, eq(posts.userId, users.id));

await db.insert(users).values([{ name: 'A' }, { name: 'B' }]).returning();
await db.update(users).set({ name: 'Anna' }).where(eq(users.id, 1)).returning();
await db.delete(users).where(eq(users.id, 1)).returning({ id: users.id });

await db.$count(users, eq(users.city, 'Iasi'));
await db.select({ name: users.name }).from(users).unionAll(db.select({ name: admins.name }).from(admins));
await db.select().from(users).where(eq(users.id, 1)).for('update');   // FOR UPDATE WITH LOCK

const byName = db.select().from(users).where(eq(users.name, sql.placeholder('name'))).prepare('byName');
await byName.execute({ name: 'Ann' });

const { rows, rowCount } = await db.execute(sql`select count(*) as total from ${users}`);
```

Firebird has no `ILIKE`. drizzle-orm's own `ilike()` and `notIlike()` still work: drizzle-firebird writes them as `lower(…) like lower(…)` (and `not like`), in subqueries, views and raw `` sql`${a} ilike ${b}` `` too. The same helpers are exported by this package, along with Firebird's own operators:

```ts
import { ilike, notIlike, containing, startingWith } from 'drizzle-firebird';

ilike(users.name, 'an%')         // lower(name) like lower(?)
containing(users.name, 'AN')     // name containing ?   (case-insensitive substring)
startingWith(users.name, 'An')   // name starting with ? (can use an index)
```

### Bulk inserts

`db.insert(t).values(rows)` is all-or-nothing: on its own it runs in one transaction, inside `db.transaction()` it runs under a savepoint, so a failing row never leaves the earlier rows behind. On Firebird 4+, rows without `returning()` are sent with the wire batch API instead of one statement per row, which is several times faster (1000 rows: 2.6 s → 0.4 s against a local Firebird 5). Batches are split so none carries more than 1000 BLOB values, the server's limit. Upserts without `returning()` are batched the same way.

### Upserts

`onConflictDoUpdate` and `onConflictDoNothing` become a Firebird `MERGE`, one per row, on every supported version:

```ts
import { excluded } from 'drizzle-firebird';

await db.insert(users)
  .values({ id: 1, name: 'Ann' })
  .onConflictDoUpdate({
    target: users.id,                          // conflict columns; defaults to the primary key
    set: { name: excluded(users.name), visits: sql`${users.visits} + 1` },
    setWhere: sql`${users.locked} = false`,    // only update rows matching this
  })
  .returning();

await db.insert(users).values(rows).onConflictDoNothing();   // skip rows whose primary key exists
```

`excluded(column)` is the value proposed for insertion, like PostgreSQL's `excluded.column`; with the default identifier case, raw ``sql`excluded.name` `` works too. Differences from PostgreSQL:

- The target columns are compared explicitly (`MERGE … ON t.k = excluded.k`), so they don't need a unique index, and every row must give them a value. `targetWhere` is ANDed into that condition.
- `excluded` holds only the columns the row provides, not database defaults.
- Each source value is cast to its column type (`cast(? as varchar(50))`); give `varchar` and `numeric` columns a length/precision so the cast matches the table.
- `returning()` returns the rows that were inserted or updated; rows skipped by `onConflictDoNothing` or `setWhere` are left out.

### Relational queries

Pass your tables and `relations()` as `schema` to use drizzle's relational query API:

```ts
import { relations } from 'drizzle-orm';
import * as schema from './schema';   // users, posts, usersRelations, postsRelations, …

const db = drizzle(attachment, { schema });

const authors = await db.query.users.findMany({
  columns: { id: true, name: true },
  where: (u, { gt }) => gt(u.id, 10),
  orderBy: (u, { asc }) => asc(u.name),
  limit: 20,
  with: {
    profile: true,
    posts: {
      orderBy: (p, { desc }) => desc(p.createdAt),
      limit: 3,                                  // the 3 latest posts of each user
      with: { comments: { columns: { body: true } } },
    },
  },
});

const post = await db.query.posts.findFirst({ where: (p, { eq }) => eq(p.id, 1), with: { author: true } });
```

Results and their TypeScript types are the same as drizzle's PostgreSQL drivers. `findMany`/`findFirst` support `columns`, `with` (nested), `where`, `orderBy`, `limit`, `offset` and `extras`, for `one` and `many` relations, self-references and composite keys. They work in transactions (`tx.query…`) and with `.prepare()`.

How it runs differs from PostgreSQL. drizzle builds one statement with JSON functions and `LATERAL` joins, which Firebird lacks; drizzle-firebird runs **one query per relation level** instead and stitches the rows together:

```sql
select … from "USERS" where … order by … fetch next ? rows only
select … from "PROFILES" where "USER_ID" in (?, ?, …)
select … from (select …, row_number() over (partition by "AUTHOR_ID" order by "CREATED_AT" desc) …) where … <= 3
select … from "COMMENTS" where "POST_ID" in (?, ?, …)
```

The query above runs 4 queries however many users it returns, never one per row. Key lists are sent in chunks of 500, and per-relation `limit`/`offset` use `ROW_NUMBER()` (Firebird 3+). The queries are not one snapshot: outside a transaction each level sees the data committed when it runs. Use `db.transaction(..., { isolationLevel: 'repeatable read' })` if the levels must be consistent with each other. `toSQL()` shows only the root query.

### Streaming large results

`iterate()` reads a select row by row instead of loading the whole result into memory:

```ts
import { iterate } from 'drizzle-firebird';

for await (const order of iterate(db.select().from(orders).where(gt(orders.total, 100)))) {
  await exportRow(order);          // the next rows are fetched only when you are ready
}

const byCustomer = db.select().from(orders).where(eq(orders.customerId, sql.placeholder('id'))).prepare('byCustomer');
for await (const order of iterate(byCustomer, { id: 42 })) { … }
```

It uses node-firebird's `queryStream`: rows arrive in chunks of `fetchSize` (default 200) with backpressure and are mapped exactly like `await query` results, including joins and BLOBs. It works inside `db.transaction()`. With a pool, one connection is held until the loop ends. Leaving the loop early (`break`, `return`, an exception) closes the cursor and gives the connection back.

### Transactions

```ts
await db.transaction(async (tx) => {
  await tx.insert(accounts).values({ owner: 'Ann', balance: 100 });

  await tx.transaction(async (inner) => {       // nested: SAVEPOINT / ROLLBACK TO SAVEPOINT
    await inner.update(accounts).set({ balance: 0 });
    inner.rollback();
  }).catch(() => {});
}, {
  isolationLevel: 'read committed',              // or 'repeatable read' (SNAPSHOT), 'serializable', 'read uncommitted'
  accessMode: 'read write',
  wait: true, waitTimeout: 5,                    // node-firebird TransactionOptions also accepted
});
```

Without a transaction every statement runs in its own short transaction (node-firebird's auto-commit behaviour). With a pool, a transaction holds one pooled connection until it finishes.

## Migrations

`migrate()` applies SQL migrations that haven't run yet and records them in a `__drizzle_migrations` table:

```ts
import { migrate } from 'drizzle-firebird';

await migrate(db, { migrationsFolder: './migrations' });
```

The folder holds either plain `*.sql` files, applied in name order with numbers compared numerically (`2_x` before `10_y`), or drizzle-kit's layout (`meta/_journal.json` plus files with `--> statement-breakpoint`). Plain files are split the way isql does, so you can write triggers and procedures with `SET TERM`; isql-only lines such as `SET SQL DIALECT`, `SET NAMES` and `COMMIT` are skipped:

```sql
-- migrations/2_audit.sql
create table audit (id integer generated by default as identity primary key, at timestamp);

SET TERM ^ ;
create trigger audit_bi for audit before insert as
begin
  new.at = current_timestamp;
end^
SET TERM ; ^
```

- **Transactions:** by default every statement commits on its own, like isql. Firebird can't use a table in the transaction that created it, so a migration that creates a table and then inserts into it needs this. If a statement fails, the migration isn't recorded and the error names the file and statement number; the statements before it stay applied. Pass `transaction: 'migration'` to run each migration in one transaction and roll it back as a whole instead. That works for migrations that don't write to objects they create.
- **Edited files:** each applied file's SHA-256 is stored. If an applied file changes, `migrate()` throws before running anything.
- **Options:** `migrationsTable` renames the tracking table. Run one migrator at a time; there is no lock against concurrent runs.
- **In the browser** there is no folder to read: `migrate()` from `drizzle-firebird/wasm` takes the files' text instead. See [In the browser](#in-the-browser).

### Generating migrations: the `drizzle-firebird` CLI

drizzle-kit has no Firebird dialect, so drizzle-firebird ships its own CLI. It covers drizzle-kit's `generate`, `migrate`, `pull`, `push`, `check`, `export`, `drop`, `up` and `studio`:

```ts
// drizzle-firebird.config.ts
import { defineConfig } from 'drizzle-firebird/kit';

export default defineConfig({
  schema: './src/db/schema.ts', // a file, a folder, or a list of them
  out: './drizzle',
  dbCredentials: { host: 'localhost', database: '/data/app.fdb', user: 'SYSDBA', password: 'masterkey' }, // or a firebird:// URI
  // identifierCase, casing and migrationsTable: the same values you pass to drizzle() and migrate()
  // tablesFilter: ['!legacy_*'],  // pull and push manage only these tables, views and sequences
  // schemaFilter: ['sales'],      // …and only these Firebird 6 schemas
  // strict: false,                // push: ask only before dropping a table, column or sequence
  // verbose: false,               // push: print the number of statements, not the statements
});
```

```sh
npx drizzle-firebird generate --name add_email   # drizzle/0001_add_email.sql from what changed in the schema
npx drizzle-firebird migrate                     # apply it (same as migrate() above)
npx drizzle-firebird pull                        # write the database's tables as a schema module
npx drizzle-firebird push                        # change the database to match the schema, no migration files
npx drizzle-firebird check                       # fails if the migrations folder is inconsistent or behind the schema
npx drizzle-firebird export > schema.sql         # the whole schema as SQL
npx drizzle-firebird drop                        # remove the latest migration
npx drizzle-firebird up                          # rewrite older snapshots in the current format
npx drizzle-firebird studio                      # browse and edit the database in a local web UI
```

- **generate** compares your schema with the snapshot of the last migration (`drizzle/meta/*.json`) and writes the DDL in drizzle-kit's layout. It prints warnings for anything that can lose data; read the SQL before you apply it. `--custom` writes an empty migration to fill in by hand (data fixes, anything else). It covers:
  - tables, and Firebird 6 schemas
  - columns: type, `NOT NULL`, default
  - identity columns, with `startWith` / `increment`
  - computed columns (`` .generatedAlwaysAs(sql`…`) ``, which Firebird computes on read)
  - primary keys, unique constraints, foreign keys and checks
  - indexes: descending, partial on Firebird 5, and expression indexes (`` index('users_email_lower').on(sql`lower(${t.email})`) ``, with a trailing `desc` inside the `sql` for a descending one)
  - [views and sequences](#views-and-sequences). A changed view is dropped and recreated, together with the views that read it. Firebird won't drop or rename a column while a view uses it, so views on a table whose columns are dropped, renamed or retyped are recreated around the change. A sequence's increment can be changed; a changed `startWith` is reported, not generated.
  - [domains](#domains)
  - [triggers, procedures, functions](#triggers-procedures-and-functions) and [packages](#packages), ordered around the table and view changes that Firebird would otherwise refuse
- **Renamed columns:** when a table loses some columns and gains others, the CLI asks whether any were renamed. Off a terminal, pass `--rename users.name=full_name` (repeatable). A rename becomes `ALTER COLUMN … TO …`, so the data stays. Firebird won't rename a column that a key, foreign key, check or computed column uses, so those are dropped before the rename and recreated after it. Firebird can't rename tables: a renamed table is generated as a drop and a create, with a warning.
- **Identity changes:** switching between `ALWAYS` and `BY DEFAULT`, changing `INCREMENT BY`, or removing the identity uses Firebird 4 syntax. Turning an existing column into an identity column isn't possible in Firebird, so it's reported, not generated. On Firebird 3, `START WITH n` starts the counter at n + 1.
- **pull** reads the system tables (tables, views, sequences, domains, triggers, procedures, functions and packages) and writes the schema module (the config's `schema` file, or `--out`). When the migrations folder is empty, it also records a baseline, so the next `generate` holds only what you change after that.
- **push** compares the schema with the database itself, shows the statements and asks before running them (`--force` skips the question). Use it for prototypes and local databases; it writes no migration files. drizzle-kit's `strict` and `verbose` options work the other way around here: both are on unless the config turns them off. With `strict: false`, push runs without asking unless a statement drops a table, a column or a sequence. With `verbose: false`, it prints the number of statements and only the ones that lose data. `--strict` and `--verbose` turn them back on for one run. In code, `push`'s `confirm` callback gets those statements as `dataLoss`.
- **tablesFilter / schemaFilter** limit `pull` and `push` to some of the database, as in drizzle-kit. Each takes globs (`*`, `?`), matched without regard to case against the stored name (procedures, functions and packages by their name, triggers by their table's), and a pattern that starts with `!` excludes. With only exclusions, everything else is included. `push` creates, changes and drops only the objects selected, so a database shared with other applications keeps their tables. Without filters, `push` drops every table, view and sequence the schema doesn't define (it shows the statements first). Objects outside any schema count as schema `PUBLIC`; a schema that still holds objects left out by the filters is never dropped.
- **check** verifies the journal, the SQL files and the snapshot chain, which catches migrations generated on two branches. It also fails when the schema has changes that no migration holds yet, which is useful in CI.
- **export** prints the DDL that creates the whole schema (what a first migration would hold) to stdout, for review or for setting up a database without the migrations table.
- **up** rewrites the snapshots in `meta/` in the format this drizzle-firebird writes. Each release reads older snapshots as they are, so this is optional; it gives the files one shape. A snapshot written by a newer drizzle-firebird is refused (by `generate`, `check` and `up`) rather than misread.
- **studio** serves a web UI on `http://127.0.0.1:4983` (`--port`, `--host`). The sidebar lists tables and views; grids page and sort. Rows of tables with a primary key can be added, edited and deleted. A SQL console runs any statement. Dates show as Firebird writes them, in local time, so an edited value saves back as shown. Binary BLOBs show their size. The link printed at start holds a per-run token; the API refuses calls without it and calls from other origins or host names, so web pages can't reach it. It isn't drizzle-kit's Studio, which has no Firebird driver. In code, `studio(config)` (or `startStudio(attachment, …)`) starts it and returns `{ url, close }`.
- **drop** removes the latest migration: its SQL file, its snapshot and its journal entry. Run `generate` again to rewrite it. Only the latest can go, so the snapshot chain stays whole, and a database it already ran on keeps its changes. It asks first; `--force` skips the question.
- Schema files written in TypeScript are loaded with [esbuild](https://esbuild.github.io) (`npm i -D esbuild`). On Node 22.18 and later, files that need no transpiling also load without it.
- Names drizzle derives (`users_email_unique`, foreign key names, …) are shortened to Firebird 3's 31-character limit, with a hash suffix so they stay stable.
- The same steps are functions in `drizzle-firebird/kit` (`generate`, `pull`, `push`, `check`, `migrate`, `exportSql`, `drop`, `up`, `studio`, `filterSnapshot`, `losesData`, `diffSnapshots`, `introspect`, `generateSchemaSource`), for your own tooling.

## How it works

Firebird and PostgreSQL share a lot of SQL, so drizzle-firebird reuses drizzle's pg-core query builders and swaps in a `FirebirdDialect` that rewrites the parts that differ, plus a session on top of node-firebird:

| PostgreSQL output | Firebird output |
|---|---|
| `$1, $2` parameters | `?` |
| `limit $1 offset $2` | `offset ? rows fetch next ? rows only` |
| `for update` / `skip locked` | `for update with lock` / `with lock skip locked` (Firebird 5) |
| `(select …) union (select …) order by "col"` | `select … union select … order by 1` |
| `insert … values (…), (…)` | one `insert` per row, all-or-nothing; on Firebird 4+ rows without `returning()` go through the batch API in one round trip |
| `default` in a values list | the column is left out so the database default applies |
| `insert … on conflict do update / do nothing` | `merge into … using (select cast(? as …) …) as excluded …`, one per row |
| singleton `RETURNING` (Firebird 3/4) | normalised to the same row list as Firebird 5 |

Binary BLOBs are read into `Buffer`s before the rows are returned (`Uint8Array`s in the browser).

## Performance

What drizzle-firebird adds on top of calling node-firebird directly. Each operation was run 300 times through both, alternating, on the same attachment (`npm run bench`, source in [bench/run.ts](bench/run.ts)):

Firebird 5.0.4, Node 26.0.0, node-firebird 2.22.1, local Docker server under WSL2

| operation | node-firebird | drizzle-firebird | overhead |
|---|---:|---:|---:|
| select one row by primary key | 6.06 ms | 6.28 ms | +0.25 ms (+4%) |
| select 100 rows | 4.27 ms | 4.49 ms | +0.25 ms (+6%) |
| select 1000 rows | 12.60 ms | 13.60 ms | +0.84 ms (+7%) |
| join, 100 rows | 4.49 ms | 4.76 ms | +0.31 ms (+7%) |
| 20 users with their posts¹ | 8.27 ms | 9.02 ms | +0.75 ms (+9%) |
| insert one row² | 11.00 ms | 11.27 ms | +0.26 ms (+2%) |
| insert one row, returning² | 12.84 ms | 13.03 ms | +0.27 ms (+2%) |
| insert 1000 rows, per row³ | 24.7 µs | 32.6 µs | +9.3 µs (+38%) |
| update one row² | 16.09 ms | 16.29 ms | +0.24 ms (+1%) |
| transaction: select + update² | 13.89 ms | 13.80 ms | +0.01 ms (0%) |

The overhead column is the median of paired differences (each drizzle run minus the raw run next to it). It is the meaningful part; the absolute times depend on the server and network and vary between runs.

- Queries cost about a quarter of a millisecond more, a few percent of a round trip. Larger results add the cost of mapping rows to objects (about 1 µs per row).
- `.prepare()` skips building the SQL. Building takes about 30 µs per query, the same as drizzle's PostgreSQL dialect.
- ¹ `db.query.users.findMany({ limit: 20, with: { posts: true } })` against the same two queries written by hand.
- ² drizzle returns the affected row count for `insert`/`update`/`delete`. node-firebird fetches it with an extra round trip (`{ withMeta: true }`), and the raw side asks for it too.
- ³ One `executeBatch` in a transaction on both sides (Firebird 4+). The overhead is building and mapping 1000 rows in JavaScript, about 10 µs per row.

## Limitations

- **No drizzle-kit.** drizzle-kit has no Firebird dialect; use the [`drizzle-firebird` CLI](#generating-migrations-the-drizzle-firebird-cli) instead.
- Not supported by Firebird, and rejected with a clear error: upserts on `insert … select`, `UPDATE … FROM`, `INTERSECT`/`EXCEPT`, `DISTINCT ON`, `FOR SHARE`, `WITH … INSERT`. NOWAIT is a transaction option (`{ wait: false }`).
- `RETURNING` on an `UPDATE`/`DELETE` that touches more than one row needs Firebird 5. (Multi-row *inserts* with `returning()` work on every version, since each row is its own statement.)
- Firebird can't type a bare parameter in a select list (`select ?`, `select name || ?`, `select lower(?)`). Values you write in `` sql`…` `` there are cast for you, from their JavaScript type: a string to `varchar(n) character set utf8`, a whole number to `integer` or `bigint`, others to `double precision`, `boolean`, `timestamp` (a `Date`), `int128` (a `bigint` beyond 64 bits), or `varchar(n) character set octets` (bytes). `null` and `sql.placeholder()` values can't be typed this way: wrap them in `cast(… as …)` yourself. Elsewhere (where, joins, inserts, updates) Firebird takes a parameter's type from what it meets, so nothing is cast there; an expression of two parameters alone, such as `where ? = ?`, still needs a cast.
- `bigint({ mode: 'number' })` columns are numbers, so values beyond 2^53 lose precision there; use `mode: 'bigint'`. On an attachment or pool you create yourself, set `numericMode: 'safe'` (see [Connecting](#connecting)).
- drizzle-orm's array operators (`arrayContains`, `arrayContained`, `arrayOverlaps`) are refused with a clear error: Firebird arrays can't be queried in SQL. Other PostgreSQL-only syntax you write in `` sql`…` `` yourself (`::` casts, `jsonb` functions) reaches Firebird unchanged; use `cast(… as …)` and Firebird's functions instead.

## Development

```sh
npm install
docker compose up -d                 # Firebird 3, 4, 5 and 6 on ports 33053, 33054, 33055, 33056
FIREBIRD_PORT=33055 npm test         # unit + integration tests
FIREBIRD_WASM=1 npm test             # the same tests in-process on firebird-wasm, no server
FIREBIRD_WASM=browser npm test       # …through drizzle-firebird/wasm, without node-firebird
npm run test:unit                    # SQL generation only, no server needed
npm run typecheck && npm run build
FIREBIRD_PORT=33055 npm run bench -- --markdown   # benchmark against plain node-firebird
npm run build && cd examples/browser && npm install && npm run build && npm test   # the browser example in headless Chromium (npx playwright install chromium first)
```

Integration tests create a throw-away database at `/var/lib/firebird/data/drizzle-test-<pid>.fdb` on the server. Override with `FIREBIRD_HOST`, `FIREBIRD_PORT`, `FIREBIRD_DATABASE`, `FIREBIRD_USER`, `FIREBIRD_PASSWORD`.

### Releasing

Bump the version, tag and publish a GitHub release; the [Publish to npm](.github/workflows/publish.yml) workflow then publishes the package:

```sh
npm version 0.12.0 --no-git-tag-version && git commit -am "chore: release 0.12.0" && git push
git tag -a v0.12.0 -m v0.12.0 && git push origin v0.12.0
gh release create v0.12.0 --notes-file notes.md   # add --prerelease for a "next" release
```

The workflow checks that the tag matches `package.json`, builds, runs the tests on firebird-wasm, and publishes with npm trusted publishing and provenance. It skips versions already on npm. To publish an older tag, run it by hand: `gh workflow run publish.yml -f tag=v0.11.0`.

## License

MIT
